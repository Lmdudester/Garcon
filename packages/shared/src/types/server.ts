import { z } from 'zod';

export const ServerStatusSchema = z.enum([
  'stopped',
  'starting',
  'running',
  'stopping',
  'error',
  'updating'
]);

export type ServerStatus = z.infer<typeof ServerStatusSchema>;

export const UpdateStageSchema = z.enum([
  'none',
  'initiated',
  'ready_to_apply',
  'applying'
]);

export type UpdateStage = z.infer<typeof UpdateStageSchema>;

export const ServerConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(100),
  description: z.string().max(250).optional(),
  templateId: z.string(),
  sourcePath: z.string(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  ports: z.array(z.object({
    host: z.number().int().min(1).max(65535),
    container: z.number().int().min(1).max(65535),
    protocol: z.enum(['tcp', 'udp']).default('tcp'),
    userFacing: z.boolean().optional()
  })).default([]),
  memory: z.string().optional(),
  cpuLimit: z.number().optional(),
  updateStage: UpdateStageSchema.default('none'),
  restartAfterMaintenance: z.boolean().default(false)
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

export const ServerSchema = z.object({
  config: ServerConfigSchema,
  status: ServerStatusSchema,
  containerId: z.string().optional(),
  startedAt: z.string().datetime().optional(),
  updateStage: UpdateStageSchema.default('none'),
  updateBackupTimestamp: z.string().optional()
});

export type Server = z.infer<typeof ServerSchema>;

export const CreateServerRequestSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(250).optional(),
  sourcePath: z.string().min(1),
  templateId: z.string().min(1),
  ports: z.array(z.object({
    host: z.number().int().min(1).max(65535),
    container: z.number().int().min(1).max(65535),
    protocol: z.enum(['tcp', 'udp']).default('tcp'),
    userFacing: z.boolean().optional()
  })).optional(),
  memory: z.string().optional(),
  cpuLimit: z.number().optional(),
  restartAfterMaintenance: z.boolean().optional()
});

export type CreateServerRequest = z.infer<typeof CreateServerRequestSchema>;

export const ServerResponseSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string().max(250).optional(),
  templateId: z.string(),
  templateName: z.string().optional(),
  executionMode: z.enum(['docker', 'native']).optional(),
  status: ServerStatusSchema,
  startedAt: z.string().datetime().optional(),
  uptime: z.number().optional(),
  ports: z.array(z.object({
    host: z.number(),
    container: z.number(),
    protocol: z.enum(['tcp', 'udp']),
    userFacing: z.boolean().optional()
  })),
  updateStage: UpdateStageSchema,
  sourcePath: z.string(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  restartAfterMaintenance: z.boolean()
});

export type ServerResponse = z.infer<typeof ServerResponseSchema>;

export interface ServerLogsResponse {
  logs: string;
  lineLimit: number;
}

export const UpdateServerRequestSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  description: z.string().max(250).optional(),
  restartAfterMaintenance: z.boolean().optional(),
});

export type UpdateServerRequest = z.infer<typeof UpdateServerRequestSchema>;
