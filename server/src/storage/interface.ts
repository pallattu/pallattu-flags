import type { FlagsDocument } from "@pallattu/flags";
import type {
  ApiKeyRecord,
  ApiKeyType,
  AuditEntry,
  CreatedApiKey,
  Environment,
  Project,
} from "../types.js";

export type ChangeNotificationHandler = (environmentId: string, revision: string) => void;

export interface StorageAdapter {
  init(): Promise<void>;
  close(): Promise<void>;
  ping(): Promise<boolean>;

  ensureBootstrap(): Promise<{ project: Project; environments: Environment[] }>;

  listProjects(): Promise<Project[]>;
  createProject(input: { id?: string; name: string; description?: string }): Promise<Project>;

  listEnvironments(projectId: string): Promise<Environment[]>;
  getEnvironment(environmentId: string): Promise<Environment | null>;
  createEnvironment(input: {
    id?: string;
    projectId: string;
    key: string;
    name: string;
  }): Promise<Environment>;

  saveEnvironmentDocument(
    environmentId: string,
    document: FlagsDocument,
    actor?: string,
    action?: string,
    target?: string
  ): Promise<Environment>;

  listApiKeys(environmentId: string): Promise<ApiKeyRecord[]>;
  createApiKey(input: {
    environmentId: string;
    name: string;
    type: ApiKeyType;
    actor?: string;
  }): Promise<CreatedApiKey>;
  revokeApiKey(environmentId: string, keyId: string, actor?: string): Promise<boolean>;
  resolveApiKey(rawSecret: string): Promise<ApiKeyRecord | null>;

  recordAudit(entry: {
    environmentId: string | null;
    actor: string;
    action: string;
    target: string;
    details?: Record<string, unknown>;
  }): Promise<void>;
  listAudit(environmentId?: string, limit?: number): Promise<AuditEntry[]>;

  subscribeChanges?(handler: ChangeNotificationHandler): Promise<() => Promise<void>>;
}
