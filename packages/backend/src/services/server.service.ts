import path from 'path';
import crypto from 'crypto';
import type {
  ServerConfig,
  Server,
  ServerResponse,
  ServerLogsResponse,
  CreateServerRequest,
  UpdateServerRequest,
  ServerStatus,
  Template,
  UpdateStage
} from '@garcon/shared';
import { config } from '../config/index.js';
import { createChildLogger } from '../utils/logger.js';
import {
  NotFoundError,
  ValidationError,
  ServerStateError,
  ConflictError
} from '../utils/errors.js';
import {
  pathExists,
  isDirectory,
  copyDirectory,
  deleteDirectory,
  readYaml,
  writeYaml,
  listDirectories
} from './file-manager.service.js';
import { dockerProvider } from './docker-execution.provider.js';
import { nativeProvider } from './native-execution.provider.js';
import { templateService } from './template.service.js';
import { backupService } from './backup.service.js';
import { websocketService } from './websocket.service.js';
import type { ExecutionProvider, ProcessStatus } from './execution-provider.js';

const logger = createChildLogger('server-service');

const GARCON_CONFIG_FILE = '.garcon.yaml';
const SERVER_ORDER_FILE = 'server-order.yaml';

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 50);
}

function generateShortId(): string {
  return crypto.randomBytes(5).toString('hex');
}

function generateServerId(name: string): string {
  const slug = slugify(name);
  const shortId = generateShortId();
  return `${slug}-${shortId}`;
}

interface ServerState {
  config: ServerConfig;
  status: ServerStatus;
  startedAt?: string;
  updateStage: UpdateStage;
  updateBackupTimestamp?: string;
}

export class ServerService {
  private servers: Map<string, ServerState> = new Map();
  private pendingImports = new Map<string, number>();
  private orderFilePath: string;

  constructor() {
    this.orderFilePath = path.join(config.paths.dataDir, SERVER_ORDER_FILE);
  }

  async initialize(): Promise<void> {
    await this.loadServers();

    // Register for process exit events on both providers
    dockerProvider.onProcessExit((serverId, exitCode) => {
      this.handleProcessExit(serverId, exitCode);
    });
    nativeProvider.onProcessExit((serverId, exitCode) => {
      this.handleProcessExit(serverId, exitCode);
    });

    // Start monitoring events on both providers
    await dockerProvider.startEventMonitoring();
    await nativeProvider.startEventMonitoring();
  }

  private handleProcessExit(serverId: string, exitCode?: number): void {
    const state = this.servers.get(serverId);
    if (!state) return;

    // Only update if we thought the server was running
    if (state.status === 'running' || state.status === 'starting') {
      logger.info({ serverId, exitCode }, 'Server stopped unexpectedly');
      // Set status to 'error' to indicate unexpected crash - container kept for debugging
      state.status = 'error';
      state.startedAt = undefined;
      websocketService.broadcastServerStatus(serverId, 'error');
    }
  }

  getReferencedTemplateIds(): ReadonlySet<string> {
    const ids = new Set(this.pendingImports.keys());
    for (const { config: { templateId } } of this.servers.values()) {
      ids.add(templateId);
    }
    return ids;
  }

  private getProvider(template: Template): ExecutionProvider {
    return template.executionMode === 'native' ? nativeProvider : dockerProvider;
  }

  private requireServerTemplate(templateId: string): Template {
    const template = templateService.getTemplateSync(templateId);
    if (!template) {
      throw new ServerStateError(`Template '${templateId}' is missing. Restore its original file and restart Garcon to recover this server.`);
    }
    return template;
  }

  private async loadServers(): Promise<void> {
    const serverDirs = await listDirectories(config.paths.serversDir);

    for (const serverId of serverDirs) {
      try {
        const serverPath = path.join(config.paths.serversDir, serverId);
        const configPath = path.join(serverPath, GARCON_CONFIG_FILE);

        if (await pathExists(configPath)) {
          const serverConfig = await readYaml<ServerConfig>(configPath);
          const { templateId } = serverConfig;
          const template = templateService.getTemplateSync(templateId);

          let processStatus: ProcessStatus = { exists: false, running: false };
          if (template) {
            try {
              processStatus = await this.getProvider(template).getProcessStatus(serverId);
            } catch (error) {
              logger.warn({ error, serverId }, 'Could not check process status, assuming stopped');
            }
          } else {
            logger.warn({ serverId, templateId }, 'Skipping process status lookup because the template is missing');
          }

          let status: ServerStatus = 'stopped';
          let startedAt: string | undefined;
          const updateStage = serverConfig.updateStage || 'none';

          if (processStatus.running) {
            status = 'running';
            startedAt = new Date().toISOString();
          } else if (updateStage !== 'none') {
            // Server has an update in progress
            status = 'updating';
          }

          this.servers.set(serverId, {
            config: serverConfig,
            status,
            startedAt,
            updateStage
          });

          logger.debug({ serverId }, 'Loaded server');
        }
      } catch (error) {
        logger.error({ error, serverId }, 'Failed to load server');
      }
    }

    logger.info({ count: this.servers.size }, 'Servers loaded');
  }

  async listServers(): Promise<ServerResponse[]> {
    const responses: ServerResponse[] = [];

    for (const [id, state] of this.servers) {
      const template = templateService.getTemplateSync(state.config.templateId);
      responses.push(this.toResponse(id, state, template));
    }

    const order = await this.loadServerOrder();
    if (order.length > 0) {
      const orderMap = new Map(order.map((id, index) => [id, index]));
      responses.sort((a, b) => {
        const aIdx = orderMap.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const bIdx = orderMap.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        return aIdx - bIdx;
      });
    }

    return responses;
  }

  async getServer(id: string): Promise<ServerResponse> {
    const state = this.servers.get(id);
    if (!state) {
      throw new NotFoundError('Server', id);
    }

    const template = templateService.getTemplateSync(state.config.templateId);
    return this.toResponse(id, state, template);
  }

  async getServerLogs(id: string): Promise<ServerLogsResponse> {
    const state = this.servers.get(id);
    if (!state) {
      throw new NotFoundError('Server', id);
    }

    const template = this.requireServerTemplate(state.config.templateId);
    if (template.executionMode !== 'docker') {
      throw new ServerStateError('Docker logs are only available for Docker servers.');
    }
    if (state.status !== 'running') {
      throw new ServerStateError('Start the server to view its Docker logs.');
    }

    return dockerProvider.getLogs(id);
  }

  async importServer(request: CreateServerRequest): Promise<ServerResponse> {
    // sourcePath is the folder name within the import directory
    const folderName = request.sourcePath;

    // Prevent path traversal attacks
    if (folderName.includes('..') || path.isAbsolute(folderName)) {
      throw new ValidationError('Invalid folder name');
    }

    // Construct full path within the import directory
    const sourcePath = path.join(config.paths.importDir, folderName);

    const { templateId } = request;
    const template = templateService.getTemplateSync(templateId);
    if (!template) {
      throw new NotFoundError('Template', templateId);
    }

    this.pendingImports.set(templateId, (this.pendingImports.get(templateId) ?? 0) + 1);
    try {
      if (!(await pathExists(sourcePath))) {
        throw new ValidationError(`Folder '${folderName}' not found in import directory`);
      }
      if (!(await isDirectory(sourcePath))) {
        throw new ValidationError(`'${folderName}' is not a directory`);
      }
      return await this.importWithTemplate(request, template, sourcePath);
    } finally {
      const count = this.pendingImports.get(templateId) ?? 0;
      if (count > 1) {
        this.pendingImports.set(templateId, count - 1);
      } else {
        this.pendingImports.delete(templateId);
      }
    }
  }

  private async importWithTemplate(
    request: CreateServerRequest,
    template: Template,
    sourcePath: string
  ): Promise<ServerResponse> {
    if (template.requiredFiles) {
      for (const requiredFile of template.requiredFiles) {
        const filePath = path.join(sourcePath, requiredFile);
        if (!(await pathExists(filePath))) {
          throw new ValidationError(
            `Required file '${requiredFile}' not found in source folder`
          );
        }
      }
    }

    const serverId = generateServerId(request.name);
    const serverPath = path.join(config.paths.serversDir, serverId);

    await copyDirectory(sourcePath, serverPath);
    logger.info({ serverId, sourcePath }, 'Server files copied');

    const defaultPorts = template.defaultPorts?.map((p, index) => ({
      host: p.container + index,
      container: p.container,
      protocol: p.protocol
    })) || [];

    const serverConfig: ServerConfig = {
      id: serverId,
      name: request.name,
      description: request.description,
      templateId: request.templateId,
      sourcePath,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ports: request.ports || defaultPorts,
      updateStage: 'none',
      memory: request.memory,
      cpuLimit: request.cpuLimit,
      restartAfterMaintenance: request.restartAfterMaintenance ?? false
    };

    const configPath = path.join(serverPath, GARCON_CONFIG_FILE);
    await writeYaml(configPath, serverConfig);

    const state: ServerState = {
      config: serverConfig,
      status: 'stopped',
      updateStage: 'none'
    };

    this.servers.set(serverId, state);

    const currentOrder = await this.loadServerOrder();
    currentOrder.push(serverId);
    await this.saveServerOrder(currentOrder);

    websocketService.broadcastServerUpdate(serverId, 'created');

    logger.info({ serverId, name: request.name }, 'Server imported');

    return this.toResponse(serverId, state, template);
  }

  async deleteServer(id: string): Promise<void> {
    const state = this.servers.get(id);
    if (!state) {
      throw new NotFoundError('Server', id);
    }

    const template = this.requireServerTemplate(state.config.templateId);
    if (state.status === 'running') {
      throw new ServerStateError('Cannot delete a running server. Stop it first.');
    }

    const provider = this.getProvider(template);
    await provider.removeProcess(id);

    const serverPath = path.join(config.paths.serversDir, id);
    await deleteDirectory(serverPath);

    this.servers.delete(id);

    const currentOrder = await this.loadServerOrder();
    await this.saveServerOrder(currentOrder.filter(oid => oid !== id));

    websocketService.broadcastServerUpdate(id, 'deleted');

    logger.info({ serverId: id }, 'Server deleted');
  }

  async updateServer(id: string, request: UpdateServerRequest): Promise<ServerResponse> {
    const state = this.servers.get(id);
    if (!state) {
      throw new NotFoundError('Server', id);
    }

    let updated = false;

    if (request.name !== undefined && request.name !== state.config.name) {
      state.config.name = request.name;
      updated = true;
    }

    if (request.description !== undefined && request.description !== state.config.description) {
      state.config.description = request.description;
      updated = true;
    }

    if (request.restartAfterMaintenance !== undefined && request.restartAfterMaintenance !== state.config.restartAfterMaintenance) {
      state.config.restartAfterMaintenance = request.restartAfterMaintenance;
      updated = true;
    }

    if (updated) {
      state.config.updatedAt = new Date().toISOString();

      const serverPath = path.join(config.paths.serversDir, id);
      const configPath = path.join(serverPath, GARCON_CONFIG_FILE);
      await writeYaml(configPath, state.config);

      websocketService.broadcastServerUpdate(id, 'updated');

      logger.info({ serverId: id, name: state.config.name }, 'Server updated');
    }

    const template = templateService.getTemplateSync(state.config.templateId);
    return this.toResponse(id, state, template);
  }

  async startServer(id: string): Promise<ServerResponse> {
    const state = this.servers.get(id);
    if (!state) {
      throw new NotFoundError('Server', id);
    }

    const template = this.requireServerTemplate(state.config.templateId);
    if (state.status === 'running') {
      throw new ServerStateError('Server is already running');
    }

    if (state.updateStage !== 'none') {
      throw new ServerStateError('Cannot start server while update is in progress');
    }

    this.updateStatus(id, 'starting');

    try {
      const provider = this.getProvider(template);

      // For native mode, use serversDir directly (no Docker bind mount indirection)
      // For Docker mode, use hostDataDir for bind mounts (supports Docker-in-Docker)
      const serverPath = template.executionMode === 'native'
        ? path.join(config.paths.serversDir, id)
        : path.join(config.paths.hostDataDir, 'servers', id);

      await provider.startServer(state.config, template, serverPath);

      const startedAt = new Date().toISOString();
      state.status = 'running';
      state.startedAt = startedAt;

      websocketService.broadcastServerStatus(id, 'running', startedAt);

      logger.info({ serverId: id }, 'Server started');

      return this.toResponse(id, state, template);
    } catch (error) {
      this.updateStatus(id, 'error');
      throw error;
    }
  }

  async stopServer(id: string): Promise<ServerResponse> {
    const state = this.servers.get(id);
    if (!state) {
      throw new NotFoundError('Server', id);
    }

    const template = this.requireServerTemplate(state.config.templateId);
    if (state.status !== 'running') {
      throw new ServerStateError('Server is not running');
    }

    this.updateStatus(id, 'stopping');

    try {
      const provider = this.getProvider(template);

      if (config.backup.autoBackupOnStop) {
        await backupService.createBackup(id, 'auto');
      }

      await provider.stopServer(id, template, template.execution.stopTimeout);

      state.status = 'stopped';
      state.startedAt = undefined;

      websocketService.broadcastServerStatus(id, 'stopped');

      logger.info({ serverId: id }, 'Server stopped');

      return this.toResponse(id, state, template);
    } catch (error) {
      this.updateStatus(id, 'error');
      throw error;
    }
  }

  async restartServer(id: string): Promise<ServerResponse> {
    await this.stopServer(id);
    return this.startServer(id);
  }

  async initiateUpdate(id: string): Promise<{ sourcePath: string; backupTimestamp: string; backupPath: string }> {
    const state = this.servers.get(id);
    if (!state) {
      throw new NotFoundError('Server', id);
    }

    if (state.updateStage !== 'none') {
      throw new ConflictError('Update already in progress');
    }

    if (state.status === 'running') {
      await this.stopServer(id);
    }

    const backup = await backupService.createBackup(id, 'pre-update');

    await this.saveUpdateStage(id, 'initiated');
    state.updateBackupTimestamp = backup.timestamp;
    this.updateStatus(id, 'updating');

    websocketService.broadcastServerStatus(id, 'updating', undefined, 'initiated');

    logger.info({ serverId: id, backupTimestamp: backup.timestamp }, 'Update initiated');

    return {
      sourcePath: state.config.sourcePath,
      backupTimestamp: backup.timestamp,
      backupPath: backup.filePath
    };
  }

  async applyUpdate(id: string): Promise<ServerResponse> {
    const state = this.servers.get(id);
    if (!state) {
      throw new NotFoundError('Server', id);
    }

    if (state.updateStage !== 'initiated') {
      throw new ServerStateError('No update in progress or update not ready to apply');
    }

    await this.saveUpdateStage(id, 'applying');
    websocketService.broadcastServerStatus(id, 'updating', undefined, 'applying');

    try {
      const serverPath = path.join(config.paths.serversDir, id);
      await copyDirectory(state.config.sourcePath, serverPath);

      state.config.updatedAt = new Date().toISOString();
      await this.saveUpdateStage(id, 'none');
      state.updateBackupTimestamp = undefined;
      state.status = 'stopped';

      websocketService.broadcastServerStatus(id, 'stopped', undefined, 'none');
      websocketService.broadcastServerUpdate(id, 'updated');

      logger.info({ serverId: id }, 'Update applied');

      const template = templateService.getTemplateSync(state.config.templateId);
      return this.toResponse(id, state, template);
    } catch (error) {
      await this.saveUpdateStage(id, 'initiated');
      this.updateStatus(id, 'error');
      throw error;
    }
  }

  async cancelUpdate(id: string): Promise<ServerResponse> {
    const state = this.servers.get(id);
    if (!state) {
      throw new NotFoundError('Server', id);
    }

    if (state.updateStage === 'none') {
      throw new ServerStateError('No update in progress');
    }

    await this.saveUpdateStage(id, 'none');
    state.updateBackupTimestamp = undefined;
    state.status = 'stopped';

    websocketService.broadcastServerStatus(id, 'stopped', undefined, 'none');

    logger.info({ serverId: id }, 'Update cancelled');

    const template = templateService.getTemplateSync(state.config.templateId);
    return this.toResponse(id, state, template);
  }

  async acknowledgeCrash(id: string): Promise<ServerResponse> {
    const state = this.servers.get(id);
    if (!state) {
      throw new NotFoundError('Server', id);
    }

    const template = this.requireServerTemplate(state.config.templateId);
    if (state.status !== 'error') {
      throw new ServerStateError('Server is not in crashed state');
    }

    // Remove the crashed process/container (cleanup for debugging is complete)
    const provider = this.getProvider(template);
    await provider.removeProcess(id);

    state.status = 'stopped';
    state.startedAt = undefined;

    websocketService.broadcastServerStatus(id, 'stopped');

    logger.info({ serverId: id }, 'Crash acknowledged, process removed');

    return this.toResponse(id, state, template);
  }

  async reorderServers(orderedIds: string[]): Promise<void> {
    const currentIds = new Set(this.servers.keys());
    const requestedIds = new Set(orderedIds);

    if (currentIds.size !== requestedIds.size ||
        ![...currentIds].every(id => requestedIds.has(id))) {
      throw new ValidationError('Ordered IDs must match the current set of servers');
    }

    await this.saveServerOrder(orderedIds);
    logger.info('Server order updated');
  }

  getServerState(id: string): ServerState | undefined {
    return this.servers.get(id);
  }

  private async loadServerOrder(): Promise<string[]> {
    if (await pathExists(this.orderFilePath)) {
      const order = await readYaml<string[]>(this.orderFilePath);
      return order ?? [];
    }
    return [];
  }

  private async saveServerOrder(order: string[]): Promise<void> {
    await writeYaml(this.orderFilePath, order);
  }

  private updateStatus(id: string, status: ServerStatus): void {
    const state = this.servers.get(id);
    if (state) {
      state.status = status;
      websocketService.broadcastServerStatus(id, status, state.startedAt, state.updateStage);
    }
  }

  private async saveUpdateStage(id: string, updateStage: UpdateStage): Promise<void> {
    const state = this.servers.get(id);
    if (!state) return;

    state.updateStage = updateStage;
    state.config.updateStage = updateStage;

    const serverPath = path.join(config.paths.serversDir, id);
    const configPath = path.join(serverPath, GARCON_CONFIG_FILE);
    await writeYaml(configPath, state.config);
  }

  private toResponse(
    id: string,
    state: ServerState,
    template?: Template
  ): ServerResponse {
    const uptime = state.startedAt
      ? Math.floor((Date.now() - new Date(state.startedAt).getTime()) / 1000)
      : undefined;

    return {
      id,
      name: state.config.name,
      description: state.config.description,
      templateId: state.config.templateId,
      templateName: template?.name,
      executionMode: template?.executionMode,
      status: state.status,
      startedAt: state.startedAt,
      uptime,
      ports: state.config.ports,
      updateStage: state.updateStage,
      sourcePath: state.config.sourcePath,
      createdAt: state.config.createdAt,
      updatedAt: state.config.updatedAt,
      restartAfterMaintenance: state.config.restartAfterMaintenance ?? false
    };
  }
}

export const serverService = new ServerService();
