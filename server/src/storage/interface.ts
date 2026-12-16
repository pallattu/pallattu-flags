import type { FlagsDocument } from "@pallattu/flags";
import type {
  ApiKeyRecord,
  ApiKeyType,
  AuditEntry,
  ChangeRequestRecord,
  ChangeRequestStatus,
  CreatedApiKey,
  Environment,
  FlagTelemetrySummary,
  Project,
  RevisionRecord,
  TelemetryBatchItem,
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

  listRevisions(environmentId: string, limit?: number): Promise<RevisionRecord[]>;
  getRevision(environmentId: string, revision: string): Promise<RevisionRecord | null>;

  listChangeRequests(environmentId: string): Promise<ChangeRequestRecord[]>;
  createChangeRequest(input: {
    environmentId: string;
    title: string;
    proposedDocument: FlagsDocument;
    createdBy: string;
  }): Promise<ChangeRequestRecord>;
  reviewChangeRequest(input: {
    environmentId: string;
    changeRequestId: string;
    decision: Extract<ChangeRequestStatus, "approved" | "rejected">;
    reviewedBy: string;
  }): Promise<{ changeRequest: ChangeRequestRecord; environment?: Environment }>;

  recordEvaluations(environmentId: string, items: TelemetryBatchItem[]): Promise<void>;
  getTelemetry(environmentId: string, staleDays?: number): Promise<FlagTelemetrySummary[]>;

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
