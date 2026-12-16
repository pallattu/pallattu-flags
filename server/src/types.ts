import type { FlagsDocument } from "@pallattu/flags";

export type ApiKeyType = "server" | "client";

export type AdminRole = "viewer" | "editor" | "admin";

export interface Project {
  id: string;
  name: string;
  description: string;
  createdAt: string;
}

export interface Environment {
  id: string;
  projectId: string;
  key: string;
  name: string;
  revision: string;
  document: FlagsDocument;
  updatedAt: string;
}

export interface ApiKeyRecord {
  id: string;
  environmentId: string;
  name: string;
  type: ApiKeyType;
  prefix: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface CreatedApiKey extends ApiKeyRecord {
  secret: string;
}

export interface AuditEntry {
  id: number;
  environmentId: string | null;
  actor: string;
  action: string;
  target: string;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface ServerConfig {
  host?: string;
  port?: number;
  adminToken?: string;
  adminTokens?: Record<string, AdminRole>;
  snapshotOutDir?: string;
  uiDir?: string;
  corsOrigin?: string;
  keepaliveIntervalMs?: number;
}
