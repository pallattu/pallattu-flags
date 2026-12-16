import type { FlagsDocument } from "@pallattu/flags";
import type {
  ApiKeyRecord,
  ApiKeyType,
  AuditChainVerification,
  AuditEntry,
  AuditFilter,
  ChangeRequestRecord,
  ChangeRequestStatus,
  CreatedApiKey,
  CreatedWebhook,
  Environment,
  FlagTelemetrySummary,
  Project,
  RevisionRecord,
  ScheduledChangeRecord,
  TelemetryBatchItem,
  WebhookDeliveryRecord,
  WebhookRecord,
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
    requireApproval?: boolean;
  }): Promise<Environment>;
  updateEnvironmentSettings(
    environmentId: string,
    settings: { requireApproval: boolean },
    actor?: string
  ): Promise<Environment>;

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
  listAudit(filterOrEnvironmentId?: string | AuditFilter, limit?: number): Promise<AuditEntry[]>;
  verifyAuditChain(): Promise<AuditChainVerification>;

  listWebhooks(environmentId: string): Promise<WebhookRecord[]>;
  listWebhooksWithSecrets(environmentId: string): Promise<CreatedWebhook[]>;
  createWebhook(input: {
    environmentId: string;
    name: string;
    url: string;
    events?: string[];
    secret?: string;
    actor?: string;
  }): Promise<CreatedWebhook>;
  deleteWebhook(environmentId: string, webhookId: string, actor?: string): Promise<boolean>;
  recordWebhookDelivery(
    entry: Omit<WebhookDeliveryRecord, "id" | "createdAt">
  ): Promise<WebhookDeliveryRecord>;
  listWebhookDeliveries(webhookId: string, limit?: number): Promise<WebhookDeliveryRecord[]>;

  listScheduledChanges(environmentId: string): Promise<ScheduledChangeRecord[]>;
  createScheduledChange(input: {
    environmentId: string;
    title: string;
    proposedDocument: FlagsDocument;
    executeAt: string;
    createdBy: string;
  }): Promise<ScheduledChangeRecord>;
  cancelScheduledChange(environmentId: string, scheduleId: string, actor?: string): Promise<boolean>;
  executeDueScheduledChanges(
    nowIso?: string
  ): Promise<Array<{ schedule: ScheduledChangeRecord; environment?: Environment }>>;

  subscribeChanges?(handler: ChangeNotificationHandler): Promise<() => Promise<void>>;
}
