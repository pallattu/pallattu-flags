import type { FlagsDocument } from "@pallattu/flags";

export type ApiKeyType = "server" | "client";

export type AdminRole = "viewer" | "editor" | "admin";

export interface OidcConfig {
  issuer?: string;
  audience?: string;
  jwksUri?: string;
  hmacSecret?: string;
  roleClaim?: string;
  adminGroups?: string[];
  editorGroups?: string[];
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
  createdAt: string;
}

export interface ServerConfig {
  host?: string;
  port?: number;
  adminToken?: string;
  adminTokens?: Record<string, AdminRole>;
  oidc?: OidcConfig;
  snapshotOutDir?: string;
  uiDir?: string;
  corsOrigin?: string;
  keepaliveIntervalMs?: number;
}
