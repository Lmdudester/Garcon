import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import cors from '@fastify/cors';
import { ServerConfigSchema, TemplateSchema } from '@garcon/shared';
import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../middleware/error-handler.js';
import { dockerProvider } from '../services/docker-execution.provider.js';
import * as files from '../services/file-manager.service.js';
import { nativeProvider } from '../services/native-execution.provider.js';
import { serverService } from '../services/server.service.js';
import { templateService } from '../services/template.service.js';
import { serverRoutes } from './server.routes.js';

const { getContainer, inspect, dial } = vi.hoisted(() => ({
  getContainer: vi.fn(),
  inspect: vi.fn(),
  dial: vi.fn()
}));

vi.mock('dockerode', () => ({
  default: class {
    getContainer = getContainer;
    modem = { dial };
  }
}));

function frame(streamType: number, content: string) {
  const bytes = Buffer.from(content);
  const header = Buffer.alloc(8);
  header.writeUInt8(streamType);
  header.writeUInt32BE(bytes.length, 4);
  return Buffer.concat([header, bytes]);
}

describe('Docker log snapshot API', () => {
  const app = Fastify();
  const origin = 'https://another.example';
  const managedId = 'running-docker';
  const containerId = 'verified-container-id';
  const labels = { 'garcon.managed': 'true', 'garcon.serverId': managedId };

  function setContainer({ running = true, tty = false, containerLabels = labels } = {}) {
    inspect.mockResolvedValue({
      Id: containerId,
      Config: { Labels: containerLabels, Tty: tty },
      State: { Running: running }
    });
  }

  function getLogs(id = managedId) {
    return app.inject({ method: 'GET', url: `/api/servers/${id}/logs`, headers: { origin } });
  }

  beforeAll(async () => {
    const dockerTemplate = TemplateSchema.parse({
      id: 'docker', name: 'Docker', docker: { baseImage: 'example:test' }, execution: {}
    });
    const nativeTemplate = TemplateSchema.parse({
      id: 'native', name: 'Native', executionMode: 'native', execution: { executable: 'example' }
    });
    vi.spyOn(templateService, 'getTemplateSync').mockImplementation(id => id === 'native' ? nativeTemplate : dockerTemplate);
    vi.spyOn(files, 'listDirectories').mockResolvedValue([managedId, 'stopped-docker', 'running-native']);
    vi.spyOn(files, 'pathExists').mockImplementation(async file => path.basename(file) === '.garcon.yaml');
    vi.spyOn(files, 'readYaml').mockImplementation(async <T>(file: string) => {
      const id = path.basename(path.dirname(file));
      return ServerConfigSchema.parse({
        id,
        name: id,
        templateId: id === 'running-native' ? 'native' : 'docker',
        sourcePath: id,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }) as T;
    });
    vi.spyOn(dockerProvider, 'getProcessStatus').mockImplementation(async id => ({ exists: true, running: id === managedId }));
    vi.spyOn(nativeProvider, 'getProcessStatus').mockResolvedValue({ exists: true, running: true });
    vi.spyOn(dockerProvider, 'startEventMonitoring').mockResolvedValue(undefined);
    vi.spyOn(nativeProvider, 'startEventMonitoring').mockResolvedValue(undefined);
    await serverService.initialize();

    await app.register(cors, { origin: true, credentials: true });
    app.setErrorHandler(errorHandler);
    await app.register(serverRoutes, { prefix: '/api' });
  });

  beforeEach(() => {
    getContainer.mockReset().mockReturnValue({ inspect });
    inspect.mockReset();
    dial.mockReset();
    setContainer();
  });

  afterAll(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  it('returns recent stdout and stderr in delivery order and disables caching and cross-origin reads', async () => {
    const bytes = Buffer.concat([frame(1, 'Starting…\n'), frame(2, '\x1b[31mCrash\x1b[0m\n'), frame(1, 'Wrapper still running\n')]);
    dial.mockImplementation((_options, callback) => callback(null, Readable.from([bytes.subarray(0, 5), bytes.subarray(5)])));

    const response = await getLogs();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ logs: 'Starting…\nCrash\nWrapper still running\n', lineLimit: 1000 });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers).not.toHaveProperty('access-control-allow-origin');
    expect(response.headers).not.toHaveProperty('access-control-allow-credentials');
    expect(getContainer).toHaveBeenCalledWith(`garcon-${managedId}`);
    expect(dial).toHaveBeenCalledWith(expect.objectContaining({
      path: `/containers/${containerId}/logs?`,
      method: 'GET',
      isStream: true,
      options: { stdout: true, stderr: true, tail: 1000, follow: false }
    }), expect.any(Function));
  });

  it('includes provider metadata on server responses even when a server is stopped', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/servers', headers: { origin } });
    expect(response.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: managedId, executionMode: 'docker', status: 'running' }),
      expect.objectContaining({ id: 'stopped-docker', executionMode: 'docker', status: 'stopped' }),
      expect.objectContaining({ id: 'running-native', executionMode: 'native', status: 'running' })
    ]));
    expect(response.headers['access-control-allow-origin']).toBe(origin);
  });

  it('returns an empty snapshot when Docker has no output', async () => {
    dial.mockImplementation((_options, callback) => callback(null, Readable.from([])));
    expect((await getLogs()).json()).toEqual({ logs: '', lineLimit: 1000 });
  });

  it('keeps raw TTY output intact when it looks like JSON', async () => {
    setContainer({ tty: true });
    const log = '{"message":"échec"}\n';
    dial.mockImplementation((_options, callback) => callback(null, Readable.from([Buffer.from(log)])));
    expect((await getLogs()).json()).toEqual({ logs: log, lineLimit: 1000 });
  });

  it.each([
    ['unknown', 404, 'NOT_FOUND'],
    ['stopped-docker', 400, 'SERVER_STATE_ERROR'],
    ['running-native', 400, 'SERVER_STATE_ERROR']
  ])('rejects requests for %s before contacting Docker', async (id, status, code) => {
    const response = await getLogs(id);
    expect(response.statusCode).toBe(status);
    expect(response.json().error).toBe(code);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers).not.toHaveProperty('access-control-allow-origin');
    expect(getContainer).not.toHaveBeenCalled();
  });

  it('rejects an unrelated or stopped container before reading output', async () => {
    setContainer({ containerLabels: { ...labels, 'garcon.serverId': 'other' } });
    expect((await getLogs()).json().error).toBe('SERVER_STATE_ERROR');

    setContainer({ running: false });
    expect((await getLogs()).json().error).toBe('SERVER_STATE_ERROR');
    expect(dial).not.toHaveBeenCalled();
  });

  it('reports a container removed between inspection and the log request', async () => {
    dial.mockImplementation((_options, callback) => callback(Object.assign(new Error('not found'), { statusCode: 404 })));
    expect((await getLogs()).json().error).toBe('SERVER_STATE_ERROR');
  });

  it.each([frame(1, 'truncated').subarray(0, 9), frame(3, 'private driver error')])('rejects invalid Docker log frames', async bytes => {
    dial.mockImplementation((_options, callback) => callback(null, Readable.from([bytes])));
    const response = await getLogs();
    expect(response.statusCode).toBe(500);
    expect(response.json().error).toBe('DOCKER_ERROR');
    expect(response.payload).not.toContain('private driver error');
  });

  it('stops reading when the snapshot exceeds the byte limit', async () => {
    const stream = new PassThrough();
    dial.mockImplementation((_options, callback) => {
      callback(null, stream);
      stream.write(Buffer.alloc(8 * 1024 * 1024 + 1));
    });
    const response = await getLogs();
    expect(response.json().message).toContain('exceeds 8 MiB');
    expect(stream.destroyed).toBe(true);
  });

  it('cancels a stalled Docker response when the deadline is reached', async () => {
    const stream = new PassThrough();
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
    dial.mockImplementation((_options, callback) => {
      callback(null, stream);
      setImmediate(() => controller.abort());
    });
    const response = await getLogs();
    expect(timeout).toHaveBeenCalledWith(15_000);
    timeout.mockRestore();
    expect(response.json().message).toContain('took too long');
    expect(stream.destroyed).toBe(true);
  });
});
