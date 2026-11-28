import { addAbortSignal, Readable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import Docker from 'dockerode';
import type { ContainerInfo, ContainerCreateOptions } from 'dockerode';
import type { ServerConfig, ServerLogsResponse, Template } from '@garcon/shared';
import { config } from '../config/index.js';
import { createChildLogger } from '../utils/logger.js';
import { DockerError, ServerStateError } from '../utils/errors.js';
import type { ExecutionProvider, ProcessStatus } from './execution-provider.js';

const logger = createChildLogger('docker-provider');
const LOG_LINE_LIMIT = 1_000;
const LOG_BYTE_LIMIT = 8 * 1024 * 1024;
const LOG_TIMEOUT_MS = 15_000;
const DOCKER_FRAME_HEADER_BYTES = 8;

type ProcessExitCallback = (serverId: string, exitCode?: number) => void;

function decodeDockerLogs(bytes: Buffer, tty: boolean): string {
  if (tty) {
    return stripVTControlCharacters(bytes.toString('utf8'));
  }

  const output = Buffer.allocUnsafe(bytes.length);
  let written = 0;
  for (let offset = 0; offset < bytes.length;) {
    const start = offset + DOCKER_FRAME_HEADER_BYTES;
    if (start > bytes.length) {
      throw new DockerError('Docker returned an incomplete log frame.');
    }

    const streamType = bytes.readUInt8(offset);
    const end = start + bytes.readUInt32BE(offset + 4);
    if ((streamType !== 1 && streamType !== 2) || bytes.readUIntBE(offset + 1, 3) !== 0 || end > bytes.length) {
      throw new DockerError('Docker returned an invalid log frame.');
    }

    written += bytes.copy(output, written, start, end);
    offset = end;
  }

  return stripVTControlCharacters(output.toString('utf8', 0, written));
}

class DockerExecutionProvider implements ExecutionProvider {
  private docker: Docker;
  private containerCache: Map<string, string> = new Map();
  private exitCallbacks: ProcessExitCallback[] = [];
  private eventStream: NodeJS.ReadableStream | null = null;

  constructor() {
    this.docker = new Docker({
      socketPath: config.docker.socketPath
    });
  }

  onProcessExit(callback: ProcessExitCallback): () => void {
    this.exitCallbacks.push(callback);
    return () => {
      const index = this.exitCallbacks.indexOf(callback);
      if (index > -1) {
        this.exitCallbacks.splice(index, 1);
      }
    };
  }

  async startEventMonitoring(): Promise<void> {
    try {
      this.eventStream = await this.docker.getEvents({
        filters: {
          type: ['container'],
          event: ['die', 'stop'],
          label: ['garcon.managed=true']
        }
      });

      this.eventStream.on('data', (chunk: Buffer) => {
        try {
          const event = JSON.parse(chunk.toString());
          const serverId = event.Actor?.Attributes?.['garcon.serverId'];
          const exitCode = event.Actor?.Attributes?.exitCode
            ? parseInt(event.Actor.Attributes.exitCode, 10)
            : undefined;

          if (serverId) {
            logger.info({ serverId, event: event.Action, exitCode }, 'Container exit detected');
            for (const callback of this.exitCallbacks) {
              callback(serverId, exitCode);
            }
          }
        } catch (err) {
          logger.error({ error: err }, 'Failed to parse Docker event');
        }
      });

      this.eventStream.on('error', (err) => {
        logger.error({ error: err }, 'Docker event stream error');
      });

      logger.info('Docker event monitoring started');
    } catch (error) {
      logger.error({ error }, 'Failed to start Docker event monitoring');
    }
  }

  private getContainerName(serverId: string): string {
    return `${config.docker.containerPrefix}${serverId}`;
  }

  private getLabels(serverId: string): Record<string, string> {
    return {
      'garcon.managed': 'true',
      'garcon.serverId': serverId
    };
  }

  async checkAvailability(): Promise<boolean> {
    try {
      await this.docker.ping();
      return true;
    } catch (error) {
      logger.error({ error }, 'Docker connection failed');
      return false;
    }
  }

  async getProcessStatus(serverId: string): Promise<ProcessStatus> {
    const containerName = this.getContainerName(serverId);

    try {
      const containers = await this.docker.listContainers({
        all: true,
        filters: { name: [containerName] }
      });

      if (containers.length === 0) {
        return { exists: false, running: false };
      }

      const containerInfo = containers[0]!;
      return {
        exists: true,
        running: containerInfo.State === 'running',
        processId: containerInfo.Id
      };
    } catch (error) {
      logger.error({ error, serverId }, 'Failed to get container status');
      throw new DockerError(`Failed to get container status: ${(error as Error).message}`);
    }
  }

  async getLogs(serverId: string): Promise<ServerLogsResponse> {
    const signal = AbortSignal.timeout(LOG_TIMEOUT_MS);
    const unavailable = 'The managed Docker container is no longer available. Check the server status and try again.';

    try {
      const name = encodeURIComponent(this.getContainerName(serverId));
      const container = await this.docker.getContainer(name).inspect({ abortSignal: signal });
      const labelsMatch = Object.entries(this.getLabels(serverId)).every(
        ([key, value]) => container.Config.Labels?.[key] === value
      );
      if (!container.State.Running || !labelsMatch) {
        throw new ServerStateError(unavailable);
      }

      // Keep Docker's response as bytes and enforce the size limit as it arrives.
      const stream = await new Promise<Readable>((resolve, reject) => {
        this.docker.modem.dial({
          path: `/containers/${encodeURIComponent(container.Id)}/logs?`,
          method: 'GET',
          isStream: true,
          abortSignal: signal,
          statusCodes: { 200: true },
          options: { stdout: true, stderr: true, follow: false, tail: LOG_LINE_LIMIT }
        }, (error, response) => {
          if (error) {
            reject(error);
          } else if (response instanceof Readable) {
            resolve(response);
          } else {
            reject(new DockerError('Docker returned an unreadable log response.'));
          }
        });
      });

      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of addAbortSignal(signal, stream)) {
        size += chunk.length;
        if (size > LOG_BYTE_LIMIT) {
          throw new DockerError('The Docker log snapshot exceeds 8 MiB. View this output with docker logs on the host.');
        }
        chunks.push(chunk);
      }

      return {
        logs: decodeDockerLogs(Buffer.concat(chunks, size), container.Config.Tty),
        lineLimit: LOG_LINE_LIMIT
      };
    } catch (error) {
      if (error instanceof ServerStateError || error instanceof DockerError) {
        throw error;
      }

      const statusCode = (error as { statusCode?: number })?.statusCode;
      if (statusCode === 404) {
        throw new ServerStateError(unavailable);
      }
      if (signal.aborted) {
        throw new DockerError('Docker took too long to return the logs. Close and reopen Logs to try again.');
      }

      logger.warn({ serverId, statusCode }, 'Docker log read failed');
      throw new DockerError('Could not read the container logs. Check Docker and the container’s logging driver.');
    }
  }

  async startServer(
    serverConfig: ServerConfig,
    template: Template,
    serverDataPath: string
  ): Promise<string> {
    if (!template.docker) {
      throw new DockerError('Docker configuration is required for Docker execution mode');
    }

    const containerName = this.getContainerName(serverConfig.id);
    const labels = this.getLabels(serverConfig.id);

    const portBindings: Record<string, Array<{ HostPort: string }>> = {};
    const exposedPorts: Record<string, object> = {};

    for (const portMapping of serverConfig.ports) {
      const containerPort = `${portMapping.container}/${portMapping.protocol}`;
      exposedPorts[containerPort] = {};
      portBindings[containerPort] = [{ HostPort: String(portMapping.host) }];
    }

    const envVars: string[] = [];
    if (template.execution.requiresNonRoot) {
      envVars.push(`HOME=${template.docker.mountPath}`);
    }
    if (template.docker.environment) {
      for (const [key, value] of Object.entries(template.docker.environment)) {
        envVars.push(`${key}=${value}`);
      }
    }

    const createOptions: ContainerCreateOptions = {
      Image: template.docker.baseImage,
      name: containerName,
      Labels: labels,
      ...(template.execution.requiresNonRoot && { User: '1000:1000' }),
      ...(template.execution.command && { Cmd: ['sh', '-c', template.execution.command] }),
      ...(template.execution.command && { WorkingDir: template.docker.mountPath }),
      ExposedPorts: exposedPorts,
      HostConfig: {
        Binds: [`${serverDataPath}:${template.docker.mountPath}`],
        PortBindings: portBindings,
        RestartPolicy: { Name: 'no' }
      },
      Env: envVars
    };

    if (serverConfig.memory) {
      const memoryBytes = this.parseMemoryString(serverConfig.memory);
      if (createOptions.HostConfig) {
        createOptions.HostConfig.Memory = memoryBytes;
      }
    }

    if (serverConfig.cpuLimit) {
      if (createOptions.HostConfig) {
        createOptions.HostConfig.NanoCpus = serverConfig.cpuLimit * 1e9;
      }
    }

    try {
      const existingStatus = await this.getProcessStatus(serverConfig.id);
      if (existingStatus.exists && existingStatus.processId) {
        const container = this.docker.getContainer(existingStatus.processId);
        await container.remove({ force: true });
        logger.info({ serverId: serverConfig.id }, 'Removed existing container');
      }

      await this.ensureImage(template.docker.baseImage);

      const container = await this.docker.createContainer(createOptions);
      logger.info({ serverId: serverConfig.id, containerId: container.id }, 'Container created');

      // Start the container immediately
      await container.start();
      logger.info({ serverId: serverConfig.id }, 'Container started');

      this.containerCache.set(serverConfig.id, container.id);
      return container.id;
    } catch (error) {
      logger.error({ error, serverId: serverConfig.id }, 'Failed to create/start container');
      throw new DockerError(`Failed to start container: ${(error as Error).message}`);
    }
  }

  async stopServer(serverId: string, _template: Template, timeout?: number): Promise<void> {
    const status = await this.getProcessStatus(serverId);

    if (!status.exists || !status.processId) {
      logger.info({ serverId }, 'Container does not exist, nothing to stop');
      return;
    }

    try {
      const container = this.docker.getContainer(status.processId);

      if (status.running) {
        await container.stop({ t: timeout ?? config.docker.defaultStopTimeout });
        logger.info({ serverId }, 'Container stopped');
      }

      // Always remove the container after stopping - data is persisted outside
      await container.remove({ force: true });
      this.containerCache.delete(serverId);
      logger.info({ serverId }, 'Container removed');
    } catch (error) {
      logger.error({ error, serverId }, 'Failed to stop/remove container');
      throw new DockerError(`Failed to stop container: ${(error as Error).message}`);
    }
  }

  async removeProcess(serverId: string): Promise<void> {
    const status = await this.getProcessStatus(serverId);

    if (!status.exists || !status.processId) {
      logger.info({ serverId }, 'Container does not exist, nothing to remove');
      return;
    }

    try {
      const container = this.docker.getContainer(status.processId);
      await container.remove({ force: true });
      this.containerCache.delete(serverId);
      logger.info({ serverId }, 'Container removed');
    } catch (error) {
      logger.error({ error, serverId }, 'Failed to remove container');
      throw new DockerError(`Failed to remove container: ${(error as Error).message}`);
    }
  }

  async reconcile(): Promise<void> {
    try {
      const containers = await this.docker.listContainers({
        all: true,
        filters: { label: ['garcon.managed=true'] }
      });

      for (const containerInfo of containers) {
        const serverId = containerInfo.Labels?.['garcon.serverId'];
        if (serverId) {
          this.containerCache.set(serverId, containerInfo.Id);
          logger.debug({ serverId, containerId: containerInfo.Id }, 'Reconciled container');
        }
      }

      logger.info({ count: containers.length }, 'Container reconciliation complete');
    } catch (error) {
      logger.error({ error }, 'Failed to reconcile containers');
      throw error;
    }
  }

  async listManagedContainers(): Promise<ContainerInfo[]> {
    try {
      return await this.docker.listContainers({
        all: true,
        filters: { label: ['garcon.managed=true'] }
      });
    } catch (error) {
      logger.error({ error }, 'Failed to list managed containers');
      throw new DockerError(`Failed to list containers: ${(error as Error).message}`);
    }
  }

  async ensureImage(imageName: string): Promise<void> {
    try {
      await this.docker.getImage(imageName).inspect();
      logger.debug({ imageName }, 'Image already exists');
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) {
        logger.info({ imageName }, 'Image not found locally, pulling...');
        await this.pullImage(imageName);
      } else {
        throw error;
      }
    }
  }

  async pullImage(imageName: string): Promise<void> {
    try {
      logger.info({ imageName }, 'Pulling Docker image');
      await new Promise<void>((resolve, reject) => {
        this.docker.pull(imageName, (err: Error | null, stream: NodeJS.ReadableStream) => {
          if (err) {
            reject(err);
            return;
          }
          this.docker.modem.followProgress(stream, (err) => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          });
        });
      });
      logger.info({ imageName }, 'Docker image pulled');
    } catch (error) {
      logger.error({ error, imageName }, 'Failed to pull Docker image');
      throw new DockerError(`Failed to pull image ${imageName}: ${(error as Error).message}`);
    }
  }

  private parseMemoryString(memory: string): number {
    const match = memory.match(/^(\d+)([KMGT]?)$/i);
    if (!match) {
      return parseInt(memory, 10);
    }

    const value = parseInt(match[1]!, 10);
    const unit = match[2]?.toUpperCase() || '';

    switch (unit) {
      case 'K':
        return value * 1024;
      case 'M':
        return value * 1024 * 1024;
      case 'G':
        return value * 1024 * 1024 * 1024;
      case 'T':
        return value * 1024 * 1024 * 1024 * 1024;
      default:
        return value;
    }
  }
}

export const dockerProvider = new DockerExecutionProvider();
