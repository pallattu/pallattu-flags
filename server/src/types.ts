import type { FlagsDocument } from "@pallattu/flags";

export type ApiKeyType = "server" | "client";

export type AdminRole = "viewer" | "editor" | "admin";

export interface ScopedAdminGrant {
  role: AdminRole;
  projects?: Record<string, AdminRole>;
  environments?: Record<string, AdminRole>;
}

export interface OidcConfig {
  issuer?: string;
  audience?: string;
  jwksUri?: string;
  hmacSecret?: string;
  roleClaim?: string;
  adminGroups?: string[];
  editorGroups?: string[];
  clientId?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  scopes?: string;
}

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
  requireApproval: boolean;
  document: FlagsDocument;
  updatedAt: string;
}

export interface RevisionRecord {
  id: number;
  environmentId: string;
  revision: string;
  document: FlagsDocument;
  actor: string;
  createdAt: string;
}

export interface ChangeRequestDiff {
  addedFlags: string[];
  removedFlags: string[];
  modifiedFlags: string[];
  addedSegments: string[];
  removedSegments: string[];
  modifiedSegments: string[];
}

export type ChangeRequestStatus = "open" | "approved" | "rejected";

export interface ChangeRequestRecord {
  id: string;
  environmentId: string;
  title: string;
  proposedDocument: FlagsDocument;
  diff: ChangeRequestDiff;
  status: ChangeRequestStatus;
  createdBy: string;
  reviewedBy: string | null;
  createdAt: string;
  reviewedAt: string | null;
}

export interface TelemetryBatchItem {
  flagKey: string;
  variant: string;
  count?: number;
}

export interface FlagTelemetrySummary {
  flagKey: string;
  totalEvaluations: number;
  variants: Record<string, number>;
  lastEvaluatedAt: string | null;
  stale: boolean;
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
  prevHash: string;
  entryHash: string;
  createdAt: string;
}

export interface AuditFilter {
  environmentId?: string;
  actor?: string;
  action?: string;
  target?: string;
  from?: string;
  to?: string;
  beforeId?: number;
  limit?: number;
}

export interface AuditChainVerification {
  valid: boolean;
  checked: number;
  brokenAtId?: number;
}

export interface WebhookRecord {
  id: string;
  environmentId: string;
  name: string;
  url: string;
  events: string[];
  enabled: boolean;
  hasSecret: boolean;
  createdAt: string;
}

export interface CreatedWebhook extends WebhookRecord {
  secret: string;
}

export interface WebhookDeliveryRecord {
  id: number;
  webhookId: string;
  event: string;
  statusCode: number | null;
  success: boolean;
  attempt: number;
  error: string | null;
  createdAt: string;
}

export type ScheduledChangeStatus = "pending" | "executed" | "cancelled" | "failed";

export interface ScheduledChangeRecord {
  id: string;
  environmentId: string;
  title: string;
  proposedDocument: FlagsDocument;
  executeAt: string;
  status: ScheduledChangeStatus;
  createdBy: string;
  createdAt: string;
  executedAt: string | null;
  error: string | null;
}

export interface ServerConfig {
  host?: string;
  port?: number;
  adminToken?: string;
  adminTokens?: Record<string, AdminRole | ScopedAdminGrant>;
  oidc?: OidcConfig;
  snapshotOutDir?: string;
  uiDir?: string;
  corsOrigin?: string;
  keepaliveIntervalMs?: number;
  schedulePollIntervalMs?: number;
  webhookRetryDelayMs?: number;
}
