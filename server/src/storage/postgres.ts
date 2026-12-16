import { createHash, randomBytes, randomUUID } from "node:crypto";
import { assertValidFlagsDocument, type FlagsDocument } from "@pallattu/flags";
import type {
  ApiKeyRecord,
  ApiKeyType,
  AuditChainVerification,
  AuditEntry,
  AuditFilter,
  ChangeRequestDiff,
  ChangeRequestRecord,
  ChangeRequestStatus,
  CreatedApiKey,
  CreatedWebhook,
  Environment,
  FlagTelemetrySummary,
  Project,
  RevisionRecord,
  ScheduledChangeRecord,
  ScheduledChangeStatus,
  TelemetryBatchItem,
  WebhookDeliveryRecord,
  WebhookRecord,
} from "../types.js";
import {
  buildAuditWhereSql,
  buildDocumentAuditDetails,
  buildTelemetrySummary,
  computeAuditEntryHash,
  computeChangeRequestDiff,
  normalizeAuditFilter,
  validateWebhookUrl,
  verifyAuditRows,
} from "./helpers.js";
import type { ChangeNotificationHandler, StorageAdapter } from "./interface.js";

interface PgClientLike {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number }>;
  connect(): Promise<void>;
  end(): Promise<void>;
  on(event: string, listener: (msg: { channel: string; payload?: string }) => void): void;
}

interface PgPoolLike {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number }>;
  end(): Promise<void>;
}

interface PgModuleLike {
  Pool: new (opts: { connectionString: string }) => PgPoolLike;
  Client: new (opts: { connectionString: string }) => PgClientLike;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function nextRevision(): string {
  return `rev-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

function makeEmptyDocument(revision: string, updatedAt: string): FlagsDocument {
  return {
    schemaVersion: "1.0",
    revision,
    updatedAt,
    segments: {},
    flags: {},
  };
}

/**
 * PostgreSQL storage adapter with LISTEN/NOTIFY multi-replica change fan-out.
 * Dynamically imports optional "pg" driver when STORAGE_TYPE=postgres is used.
 */
export class PostgresStorage implements StorageAdapter {
  private readonly connectionString: string;
  private pool!: PgPoolLike;
  private pgMod!: PgModuleLike;

  constructor(connectionString: string) {
    this.connectionString = connectionString;
  }

  async init(): Promise<void> {
    const modName = "pg";
    const imported = (await import(modName)) as PgModuleLike & { default?: PgModuleLike };
    this.pgMod = imported.Pool ? imported : (imported.default as PgModuleLike);
    this.pool = new this.pgMod.Pool({ connectionString: this.connectionString });

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS environments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        name TEXT NOT NULL,
        revision TEXT NOT NULL,
        require_approval BOOLEAN NOT NULL DEFAULT FALSE,
        document_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, key)
      );

      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('server', 'client')),
        prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id BIGSERIAL PRIMARY KEY,
        environment_id TEXT,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        details_json TEXT NOT NULL,
        prev_hash TEXT NOT NULL DEFAULT '',
        entry_hash TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS environment_revisions (
        id BIGSERIAL PRIMARY KEY,
        environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
        revision TEXT NOT NULL,
        document_json TEXT NOT NULL,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS change_requests (
        id TEXT PRIMARY KEY,
        environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        proposed_document_json TEXT NOT NULL,
        diff_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('open', 'approved', 'rejected')),
        created_by TEXT NOT NULL,
        reviewed_by TEXT,
        created_at TEXT NOT NULL,
        reviewed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS flag_telemetry (
        environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
        flag_key TEXT NOT NULL,
        variant TEXT NOT NULL,
        eval_count BIGINT NOT NULL DEFAULT 0,
        last_evaluated_at TEXT NOT NULL,
        PRIMARY KEY (environment_id, flag_key, variant)
      );

      CREATE TABLE IF NOT EXISTS webhooks (
        id TEXT PRIMARY KEY,
        environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        secret TEXT NOT NULL,
        events_json TEXT NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id BIGSERIAL PRIMARY KEY,
        webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
        event TEXT NOT NULL,
        status_code INTEGER,
        success BOOLEAN NOT NULL,
        attempt INTEGER NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS scheduled_changes (
        id TEXT PRIMARY KEY,
        environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        proposed_document_json TEXT NOT NULL,
        execute_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'executed', 'cancelled', 'failed')),
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        executed_at TEXT,
        error TEXT
      );

      ALTER TABLE environments ADD COLUMN IF NOT EXISTS require_approval BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS prev_hash TEXT NOT NULL DEFAULT '';
      ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS entry_hash TEXT NOT NULL DEFAULT '';
    `);
  }

  async close(): Promise<void> {
    await this.pool?.end();
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  async ensureBootstrap(): Promise<{ project: Project; environments: Environment[] }> {
    const existing = await this.listProjects();
    if (existing.length > 0) {
      const project = existing[0];
      return { project, environments: await this.listEnvironments(project.id) };
    }
    const project = await this.createProject({
      id: "default",
      name: "Default Project",
      description: "Initial Pallattu Flags project",
    });
    const dev = await this.createEnvironment({
      id: "default-dev",
      projectId: project.id,
      key: "development",
      name: "Development",
    });
    const prod = await this.createEnvironment({
      id: "default-prod",
      projectId: project.id,
      key: "production",
      name: "Production",
    });
    return { project, environments: [dev, prod] };
  }

  async listProjects(): Promise<Project[]> {
    const { rows } = await this.pool.query(
      "SELECT id, name, description, created_at FROM projects ORDER BY created_at ASC"
    );
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description),
      createdAt: String(r.created_at),
    }));
  }

  async createProject(input: {
    id?: string;
    name: string;
    description?: string;
  }): Promise<Project> {
    const id = input.id && input.id.trim().length > 0 ? input.id.trim() : randomUUID();
    const createdAt = new Date().toISOString();
    const description = input.description ?? "";
    await this.pool.query(
      "INSERT INTO projects (id, name, description, created_at) VALUES ($1, $2, $3, $4)",
      [id, input.name, description, createdAt]
    );
    return { id, name: input.name, description, createdAt };
  }

  async listEnvironments(projectId: string): Promise<Environment[]> {
    const { rows } = await this.pool.query(
      "SELECT id, project_id, key, name, revision, require_approval, document_json, updated_at FROM environments WHERE project_id = $1 ORDER BY key ASC",
      [projectId]
    );
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      key: String(r.key),
      name: String(r.name),
      revision: String(r.revision),
      requireApproval: Boolean(r.require_approval),
      document: JSON.parse(String(r.document_json)) as FlagsDocument,
      updatedAt: String(r.updated_at),
    }));
  }

  async getEnvironment(environmentId: string): Promise<Environment | null> {
    const { rows } = await this.pool.query(
      "SELECT id, project_id, key, name, revision, require_approval, document_json, updated_at FROM environments WHERE id = $1",
      [environmentId]
    );
    if (rows.length === 0) {
      return null;
    }
    const r = rows[0];
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      key: String(r.key),
      name: String(r.name),
      revision: String(r.revision),
      requireApproval: Boolean(r.require_approval),
      document: JSON.parse(String(r.document_json)) as FlagsDocument,
      updatedAt: String(r.updated_at),
    };
  }

  async createEnvironment(input: {
    id?: string;
    projectId: string;
    key: string;
    name: string;
    requireApproval?: boolean;
  }): Promise<Environment> {
    const id = input.id && input.id.trim().length > 0 ? input.id.trim() : randomUUID();
    const updatedAt = new Date().toISOString();
    const revision = nextRevision();
    const requireApproval = Boolean(input.requireApproval);
    const document = makeEmptyDocument(revision, updatedAt);
    await this.pool.query(
      "INSERT INTO environments (id, project_id, key, name, revision, require_approval, document_json, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [
        id,
        input.projectId,
        input.key,
        input.name,
        revision,
        requireApproval,
        JSON.stringify(document),
        updatedAt,
      ]
    );
    await this.pool.query(
      "INSERT INTO environment_revisions (environment_id, revision, document_json, actor, created_at) VALUES ($1, $2, $3, $4, $5)",
      [id, revision, JSON.stringify(document), "system", updatedAt]
    );
    return {
      id,
      projectId: input.projectId,
      key: input.key,
      name: input.name,
      revision,
      requireApproval,
      document,
      updatedAt,
    };
  }

  async updateEnvironmentSettings(
    environmentId: string,
    settings: { requireApproval: boolean },
    actor = "admin"
  ): Promise<Environment> {
    const updatedAt = new Date().toISOString();
    const res = await this.pool.query(
      "UPDATE environments SET require_approval = $1, updated_at = $2 WHERE id = $3",
      [settings.requireApproval, updatedAt, environmentId]
    );
    if ((res.rowCount ?? 0) === 0) {
      throw new Error(`Environment "${environmentId}" not found.`);
    }
    await this.recordAudit({
      environmentId,
      actor,
      action: "environment.settings",
      target: environmentId,
      details: { requireApproval: settings.requireApproval },
    });
    const env = await this.getEnvironment(environmentId);
    if (!env) {
      throw new Error(`Environment "${environmentId}" not found.`);
    }
    return env;
  }

  async saveEnvironmentDocument(
    environmentId: string,
    document: FlagsDocument,
    actor = "admin",
    action = "document.update",
    target = environmentId
  ): Promise<Environment> {
    const prevEnv = await this.getEnvironment(environmentId);
    if (!prevEnv) {
      throw new Error(`Environment "${environmentId}" not found.`);
    }
    const updatedAt = new Date().toISOString();
    const revision = nextRevision();
    const nextDoc: FlagsDocument = assertValidFlagsDocument({
      ...document,
      schemaVersion: "1.0",
      revision,
      updatedAt,
    });

    await this.pool.query(
      "UPDATE environments SET revision = $1, document_json = $2, updated_at = $3 WHERE id = $4",
      [revision, JSON.stringify(nextDoc), updatedAt, environmentId]
    );

    await this.pool.query(
      "INSERT INTO environment_revisions (environment_id, revision, document_json, actor, created_at) VALUES ($1, $2, $3, $4, $5)",
      [environmentId, revision, JSON.stringify(nextDoc), actor, updatedAt]
    );

    await this.recordAudit({
      environmentId,
      actor,
      action,
      target,
      details: buildDocumentAuditDetails(prevEnv.document, nextDoc, action, target, revision),
    });

    await this.pool.query("SELECT pg_notify('pallattu_flags_changes', $1)", [
      JSON.stringify({ environmentId, revision }),
    ]);

    const env = await this.getEnvironment(environmentId);
    if (!env) {
      throw new Error(`Environment "${environmentId}" not found after save.`);
    }
    return env;
  }

  async listRevisions(environmentId: string, limit = 30): Promise<RevisionRecord[]> {
    const safeLimit = Math.max(1, Math.min(100, limit));
    const { rows } = await this.pool.query(
      "SELECT id, environment_id, revision, document_json, actor, created_at FROM environment_revisions WHERE environment_id = $1 ORDER BY id DESC LIMIT $2",
      [environmentId, safeLimit]
    );
    return rows.map((r) => ({
      id: Number(r.id),
      environmentId: String(r.environment_id),
      revision: String(r.revision),
      document: JSON.parse(String(r.document_json)) as FlagsDocument,
      actor: String(r.actor),
      createdAt: String(r.created_at),
    }));
  }

  async getRevision(environmentId: string, revision: string): Promise<RevisionRecord | null> {
    const { rows } = await this.pool.query(
      "SELECT id, environment_id, revision, document_json, actor, created_at FROM environment_revisions WHERE environment_id = $1 AND revision = $2 ORDER BY id DESC LIMIT 1",
      [environmentId, revision]
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      id: Number(r.id),
      environmentId: String(r.environment_id),
      revision: String(r.revision),
      document: JSON.parse(String(r.document_json)) as FlagsDocument,
      actor: String(r.actor),
      createdAt: String(r.created_at),
    };
  }

  async listChangeRequests(environmentId: string): Promise<ChangeRequestRecord[]> {
    const { rows } = await this.pool.query(
      "SELECT id, environment_id, title, proposed_document_json, diff_json, status, created_by, reviewed_by, created_at, reviewed_at FROM change_requests WHERE environment_id = $1 ORDER BY created_at DESC",
      [environmentId]
    );
    return rows.map((r) => ({
      id: String(r.id),
      environmentId: String(r.environment_id),
      title: String(r.title),
      proposedDocument: JSON.parse(String(r.proposed_document_json)) as FlagsDocument,
      diff: JSON.parse(String(r.diff_json)) as ChangeRequestDiff,
      status: String(r.status) as ChangeRequestStatus,
      createdBy: String(r.created_by),
      reviewedBy: r.reviewed_by ? String(r.reviewed_by) : null,
      createdAt: String(r.created_at),
      reviewedAt: r.reviewed_at ? String(r.reviewed_at) : null,
    }));
  }

  async createChangeRequest(input: {
    environmentId: string;
    title: string;
    proposedDocument: FlagsDocument;
    createdBy: string;
  }): Promise<ChangeRequestRecord> {
    const env = await this.getEnvironment(input.environmentId);
    if (!env) {
      throw new Error(`Environment "${input.environmentId}" not found.`);
    }
    const validated = assertValidFlagsDocument(input.proposedDocument);
    const diff = computeChangeRequestDiff(env.document, validated);
    const id = randomUUID();
    const createdAt = new Date().toISOString();

    await this.pool.query(
      "INSERT INTO change_requests (id, environment_id, title, proposed_document_json, diff_json, status, created_by, reviewed_by, created_at, reviewed_at) VALUES ($1, $2, $3, $4, $5, 'open', $6, NULL, $7, NULL)",
      [
        id,
        input.environmentId,
        input.title,
        JSON.stringify(validated),
        JSON.stringify(diff),
        input.createdBy,
        createdAt,
      ]
    );

    await this.recordAudit({
      environmentId: input.environmentId,
      actor: input.createdBy,
      action: "changerequest.create",
      target: id,
      details: { title: input.title, diff },
    });

    return {
      id,
      environmentId: input.environmentId,
      title: input.title,
      proposedDocument: validated,
      diff,
      status: "open",
      createdBy: input.createdBy,
      reviewedBy: null,
      createdAt,
      reviewedAt: null,
    };
  }

  async reviewChangeRequest(input: {
    environmentId: string;
    changeRequestId: string;
    decision: Extract<ChangeRequestStatus, "approved" | "rejected">;
    reviewedBy: string;
  }): Promise<{ changeRequest: ChangeRequestRecord; environment?: Environment }> {
    const { rows } = await this.pool.query(
      "SELECT id, environment_id, title, proposed_document_json, diff_json, status, created_by, reviewed_by, created_at, reviewed_at FROM change_requests WHERE id = $1 AND environment_id = $2",
      [input.changeRequestId, input.environmentId]
    );
    if (rows.length === 0) {
      throw new Error(`Change request "${input.changeRequestId}" not found.`);
    }
    const row = rows[0];
    if (String(row.status) !== "open") {
      throw new Error(`Change request "${input.changeRequestId}" is already ${row.status}.`);
    }

    const env = await this.getEnvironment(input.environmentId);
    if (
      input.decision === "approved" &&
      env?.requireApproval &&
      String(row.created_by) === input.reviewedBy
    ) {
      throw new Error(
        "4-eyes approval violation: change request author cannot approve their own proposal."
      );
    }

    const reviewedAt = new Date().toISOString();
    const proposed = JSON.parse(String(row.proposed_document_json)) as FlagsDocument;
    let updatedEnv: Environment | undefined;

    if (input.decision === "approved") {
      updatedEnv = await this.saveEnvironmentDocument(
        input.environmentId,
        proposed,
        input.reviewedBy,
        "changerequest.approve",
        input.changeRequestId
      );
    } else {
      await this.recordAudit({
        environmentId: input.environmentId,
        actor: input.reviewedBy,
        action: "changerequest.reject",
        target: input.changeRequestId,
        details: { title: String(row.title) },
      });
    }

    await this.pool.query(
      "UPDATE change_requests SET status = $1, reviewed_by = $2, reviewed_at = $3 WHERE id = $4",
      [input.decision, input.reviewedBy, reviewedAt, input.changeRequestId]
    );

    return {
      changeRequest: {
        id: String(row.id),
        environmentId: String(row.environment_id),
        title: String(row.title),
        proposedDocument: proposed,
        diff: JSON.parse(String(row.diff_json)) as ChangeRequestDiff,
        status: input.decision,
        createdBy: String(row.created_by),
        reviewedBy: input.reviewedBy,
        createdAt: String(row.created_at),
        reviewedAt,
      },
      environment: updatedEnv,
    };
  }

  async recordEvaluations(environmentId: string, items: TelemetryBatchItem[]): Promise<void> {
    if (items.length === 0) return;
    const now = new Date().toISOString();
    for (const item of items) {
      const count = typeof item.count === "number" && item.count > 0 ? Math.floor(item.count) : 1;
      await this.pool.query(
        `INSERT INTO flag_telemetry (environment_id, flag_key, variant, eval_count, last_evaluated_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (environment_id, flag_key, variant)
         DO UPDATE SET eval_count = flag_telemetry.eval_count + EXCLUDED.eval_count, last_evaluated_at = EXCLUDED.last_evaluated_at`,
        [environmentId, item.flagKey, item.variant || "none", count, now]
      );
    }
  }

  async getTelemetry(environmentId: string, staleDays = 30): Promise<FlagTelemetrySummary[]> {
    const env = await this.getEnvironment(environmentId);
    if (!env) {
      throw new Error(`Environment "${environmentId}" not found.`);
    }
    const { rows } = await this.pool.query(
      "SELECT flag_key, variant, eval_count, last_evaluated_at FROM flag_telemetry WHERE environment_id = $1",
      [environmentId]
    );
    return buildTelemetrySummary(
      env.document,
      rows.map((r) => ({
        flagKey: String(r.flag_key),
        variant: String(r.variant),
        count: Number(r.eval_count),
        lastEvaluatedAt: String(r.last_evaluated_at),
      })),
      staleDays
    );
  }

  async listApiKeys(environmentId: string): Promise<ApiKeyRecord[]> {
    const { rows } = await this.pool.query(
      "SELECT id, environment_id, name, type, prefix, created_at, revoked_at FROM api_keys WHERE environment_id = $1 ORDER BY created_at DESC",
      [environmentId]
    );
    return rows.map((r) => ({
      id: String(r.id),
      environmentId: String(r.environment_id),
      name: String(r.name),
      type: String(r.type) as ApiKeyType,
      prefix: String(r.prefix),
      createdAt: String(r.created_at),
      revokedAt: r.revoked_at ? String(r.revoked_at) : null,
    }));
  }

  async createApiKey(input: {
    environmentId: string;
    name: string;
    type: ApiKeyType;
    actor?: string;
  }): Promise<CreatedApiKey> {
    const id = randomUUID();
    const tokenPrefix = input.type === "server" ? "srv" : "cli";
    const secret = `${tokenPrefix}_${randomBytes(18).toString("hex")}`;
    const prefix = secret.slice(0, 12);
    const keyHash = sha256(secret);
    const createdAt = new Date().toISOString();
    await this.pool.query(
      "INSERT INTO api_keys (id, environment_id, name, type, prefix, key_hash, created_at, revoked_at) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL)",
      [id, input.environmentId, input.name, input.type, prefix, keyHash, createdAt]
    );
    await this.recordAudit({
      environmentId: input.environmentId,
      actor: input.actor ?? "admin",
      action: "apikey.create",
      target: id,
      details: { name: input.name, type: input.type, prefix },
    });
    return {
      id,
      environmentId: input.environmentId,
      name: input.name,
      type: input.type,
      prefix,
      createdAt,
      revokedAt: null,
      secret,
    };
  }

  async revokeApiKey(
    environmentId: string,
    keyId: string,
    actor = "admin"
  ): Promise<boolean> {
    const revokedAt = new Date().toISOString();
    const res = await this.pool.query(
      "UPDATE api_keys SET revoked_at = $1 WHERE id = $2 AND environment_id = $3 AND revoked_at IS NULL",
      [revokedAt, keyId, environmentId]
    );
    if ((res.rowCount ?? 0) > 0) {
      await this.recordAudit({
        environmentId,
        actor,
        action: "apikey.revoke",
        target: keyId,
      });
      return true;
    }
    return false;
  }

  async resolveApiKey(rawSecret: string): Promise<ApiKeyRecord | null> {
    if (!rawSecret) {
      return null;
    }
    const { rows } = await this.pool.query(
      "SELECT id, environment_id, name, type, prefix, created_at, revoked_at FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL",
      [sha256(rawSecret)]
    );
    if (rows.length === 0) {
      return null;
    }
    const r = rows[0];
    return {
      id: String(r.id),
      environmentId: String(r.environment_id),
      name: String(r.name),
      type: String(r.type) as ApiKeyType,
      prefix: String(r.prefix),
      createdAt: String(r.created_at),
      revokedAt: null,
    };
  }

  async recordAudit(entry: {
    environmentId: string | null;
    actor: string;
    action: string;
    target: string;
    details?: Record<string, unknown>;
  }): Promise<void> {
    const latestRes = await this.pool.query(
      "SELECT entry_hash FROM audit_logs ORDER BY id DESC LIMIT 1"
    );
    const prevHash = latestRes.rows.length > 0 ? String(latestRes.rows[0].entry_hash ?? "") : "";
    const detailsJson = JSON.stringify(entry.details ?? {});
    const createdAt = new Date().toISOString();
    const entryHash = computeAuditEntryHash({
      prevHash,
      environmentId: entry.environmentId,
      actor: entry.actor,
      action: entry.action,
      target: entry.target,
      detailsJson,
      createdAt,
    });
    await this.pool.query(
      "INSERT INTO audit_logs (environment_id, actor, action, target, details_json, prev_hash, entry_hash, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [
        entry.environmentId,
        entry.actor,
        entry.action,
        entry.target,
        detailsJson,
        prevHash,
        entryHash,
        createdAt,
      ]
    );
  }

  async listAudit(
    filterOrEnvironmentId?: string | AuditFilter,
    limit = 50
  ): Promise<AuditEntry[]> {
    const filter = normalizeAuditFilter(filterOrEnvironmentId, limit);
    const { whereSql, params } = buildAuditWhereSql(filter, true);
    const limitParam = `$${params.length}`;
    const { rows } = await this.pool.query(
      `SELECT id, environment_id, actor, action, target, details_json, prev_hash, entry_hash, created_at FROM audit_logs ${whereSql} ORDER BY id DESC LIMIT ${limitParam}`,
      params
    );

    return rows.map((r) => ({
      id: Number(r.id),
      environmentId: r.environment_id ? String(r.environment_id) : null,
      actor: String(r.actor),
      action: String(r.action),
      target: String(r.target),
      details: JSON.parse(String(r.details_json)) as Record<string, unknown>,
      prevHash: String(r.prev_hash ?? ""),
      entryHash: String(r.entry_hash ?? ""),
      createdAt: String(r.created_at),
    }));
  }

  async verifyAuditChain(): Promise<AuditChainVerification> {
    const { rows } = await this.pool.query(
      "SELECT id, environment_id, actor, action, target, details_json, prev_hash, entry_hash, created_at FROM audit_logs ORDER BY id ASC"
    );
    return verifyAuditRows(
      rows.map((r) => ({
        id: Number(r.id),
        environmentId: r.environment_id ? String(r.environment_id) : null,
        actor: String(r.actor),
        action: String(r.action),
        target: String(r.target),
        detailsJson: String(r.details_json),
        prevHash: String(r.prev_hash ?? ""),
        entryHash: String(r.entry_hash ?? ""),
        createdAt: String(r.created_at),
      }))
    );
  }

  async listWebhooks(environmentId: string): Promise<WebhookRecord[]> {
    const list = await this.listWebhooksWithSecrets(environmentId);
    return list.map(({ secret: _secret, ...rest }) => rest);
  }

  async listWebhooksWithSecrets(environmentId: string): Promise<CreatedWebhook[]> {
    const { rows } = await this.pool.query(
      "SELECT id, environment_id, name, url, secret, events_json, enabled, created_at FROM webhooks WHERE environment_id = $1 ORDER BY created_at DESC",
      [environmentId]
    );
    return rows.map((r) => {
      const secret = String(r.secret);
      return {
        id: String(r.id),
        environmentId: String(r.environment_id),
        name: String(r.name),
        url: String(r.url),
        events: JSON.parse(String(r.events_json)) as string[],
        enabled: Boolean(r.enabled),
        hasSecret: secret.length > 0,
        createdAt: String(r.created_at),
        secret,
      };
    });
  }

  async createWebhook(input: {
    environmentId: string;
    name: string;
    url: string;
    events?: string[];
    secret?: string;
    actor?: string;
  }): Promise<CreatedWebhook> {
    const url = validateWebhookUrl(input.url);
    const id = randomUUID();
    const secret =
      input.secret && input.secret.trim().length > 0
        ? input.secret.trim()
        : `whsec_${randomBytes(24).toString("hex")}`;
    const events = Array.isArray(input.events) && input.events.length > 0 ? input.events : ["*"];
    const createdAt = new Date().toISOString();

    await this.pool.query(
      "INSERT INTO webhooks (id, environment_id, name, url, secret, events_json, enabled, created_at) VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7)",
      [id, input.environmentId, input.name, url, secret, JSON.stringify(events), createdAt]
    );

    await this.recordAudit({
      environmentId: input.environmentId,
      actor: input.actor ?? "admin",
      action: "webhook.create",
      target: id,
      details: { name: input.name, url, events },
    });

    return {
      id,
      environmentId: input.environmentId,
      name: input.name,
      url,
      events,
      enabled: true,
      hasSecret: true,
      createdAt,
      secret,
    };
  }

  async deleteWebhook(
    environmentId: string,
    webhookId: string,
    actor = "admin"
  ): Promise<boolean> {
    const res = await this.pool.query(
      "DELETE FROM webhooks WHERE id = $1 AND environment_id = $2",
      [webhookId, environmentId]
    );
    if ((res.rowCount ?? 0) > 0) {
      await this.recordAudit({
        environmentId,
        actor,
        action: "webhook.delete",
        target: webhookId,
      });
      return true;
    }
    return false;
  }

  async recordWebhookDelivery(
    entry: Omit<WebhookDeliveryRecord, "id" | "createdAt">
  ): Promise<WebhookDeliveryRecord> {
    const createdAt = new Date().toISOString();
    const { rows } = await this.pool.query(
      "INSERT INTO webhook_deliveries (webhook_id, event, status_code, success, attempt, error, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
      [entry.webhookId, entry.event, entry.statusCode, entry.success, entry.attempt, entry.error, createdAt]
    );
    return {
      id: Number(rows[0]?.id ?? 0),
      ...entry,
      createdAt,
    };
  }

  async listWebhookDeliveries(
    webhookId: string,
    limit = 30
  ): Promise<WebhookDeliveryRecord[]> {
    const safeLimit = Math.max(1, Math.min(100, limit));
    const { rows } = await this.pool.query(
      "SELECT id, webhook_id, event, status_code, success, attempt, error, created_at FROM webhook_deliveries WHERE webhook_id = $1 ORDER BY id DESC LIMIT $2",
      [webhookId, safeLimit]
    );
    return rows.map((r) => ({
      id: Number(r.id),
      webhookId: String(r.webhook_id),
      event: String(r.event),
      statusCode: r.status_code !== null && r.status_code !== undefined ? Number(r.status_code) : null,
      success: Boolean(r.success),
      attempt: Number(r.attempt),
      error: r.error ? String(r.error) : null,
      createdAt: String(r.created_at),
    }));
  }

  async listScheduledChanges(environmentId: string): Promise<ScheduledChangeRecord[]> {
    const { rows } = await this.pool.query(
      "SELECT id, environment_id, title, proposed_document_json, execute_at, status, created_by, created_at, executed_at, error FROM scheduled_changes WHERE environment_id = $1 ORDER BY execute_at ASC",
      [environmentId]
    );
    return rows.map((r) => ({
      id: String(r.id),
      environmentId: String(r.environment_id),
      title: String(r.title),
      proposedDocument: JSON.parse(String(r.proposed_document_json)) as FlagsDocument,
      executeAt: String(r.execute_at),
      status: String(r.status) as ScheduledChangeStatus,
      createdBy: String(r.created_by),
      createdAt: String(r.created_at),
      executedAt: r.executed_at ? String(r.executed_at) : null,
      error: r.error ? String(r.error) : null,
    }));
  }

  async createScheduledChange(input: {
    environmentId: string;
    title: string;
    proposedDocument: FlagsDocument;
    executeAt: string;
    createdBy: string;
  }): Promise<ScheduledChangeRecord> {
    const executeMs = Date.parse(input.executeAt);
    if (!Number.isFinite(executeMs)) {
      throw new Error("executeAt must be a valid ISO-8601 timestamp.");
    }
    const executeAt = new Date(executeMs).toISOString();
    const validated = assertValidFlagsDocument(input.proposedDocument);
    const id = randomUUID();
    const createdAt = new Date().toISOString();

    await this.pool.query(
      "INSERT INTO scheduled_changes (id, environment_id, title, proposed_document_json, execute_at, status, created_by, created_at) VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7)",
      [
        id,
        input.environmentId,
        input.title,
        JSON.stringify(validated),
        executeAt,
        input.createdBy,
        createdAt,
      ]
    );

    await this.recordAudit({
      environmentId: input.environmentId,
      actor: input.createdBy,
      action: "schedule.create",
      target: id,
      details: { title: input.title, executeAt },
    });

    return {
      id,
      environmentId: input.environmentId,
      title: input.title,
      proposedDocument: validated,
      executeAt,
      status: "pending",
      createdBy: input.createdBy,
      createdAt,
      executedAt: null,
      error: null,
    };
  }

  async cancelScheduledChange(
    environmentId: string,
    scheduleId: string,
    actor = "admin"
  ): Promise<boolean> {
    const res = await this.pool.query(
      "UPDATE scheduled_changes SET status = 'cancelled' WHERE id = $1 AND environment_id = $2 AND status = 'pending'",
      [scheduleId, environmentId]
    );
    if ((res.rowCount ?? 0) > 0) {
      await this.recordAudit({
        environmentId,
        actor,
        action: "schedule.cancel",
        target: scheduleId,
      });
      return true;
    }
    return false;
  }

  async executeDueScheduledChanges(
    nowIso = new Date().toISOString()
  ): Promise<Array<{ schedule: ScheduledChangeRecord; environment?: Environment }>> {
    const { rows } = await this.pool.query(
      "SELECT id, environment_id, title, proposed_document_json, execute_at, status, created_by, created_at, executed_at, error FROM scheduled_changes WHERE status = 'pending' AND execute_at <= $1 ORDER BY execute_at ASC",
      [nowIso]
    );
    const results: Array<{ schedule: ScheduledChangeRecord; environment?: Environment }> = [];
    for (const r of rows) {
      const id = String(r.id);
      const envId = String(r.environment_id);
      const executedAt = new Date().toISOString();
      const proposed = JSON.parse(String(r.proposed_document_json)) as FlagsDocument;
      try {
        const env = await this.saveEnvironmentDocument(
          envId,
          proposed,
          `schedule:${String(r.created_by)}`,
          "schedule.execute",
          id
        );
        await this.pool.query(
          "UPDATE scheduled_changes SET status = 'executed', executed_at = $1 WHERE id = $2",
          [executedAt, id]
        );
        results.push({
          schedule: {
            id,
            environmentId: envId,
            title: String(r.title),
            proposedDocument: proposed,
            executeAt: String(r.execute_at),
            status: "executed",
            createdBy: String(r.created_by),
            createdAt: String(r.created_at),
            executedAt,
            error: null,
          },
          environment: env,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.pool.query(
          "UPDATE scheduled_changes SET status = 'failed', executed_at = $1, error = $2 WHERE id = $3",
          [executedAt, msg, id]
        );
        results.push({
          schedule: {
            id,
            environmentId: envId,
            title: String(r.title),
            proposedDocument: proposed,
            executeAt: String(r.execute_at),
            status: "failed",
            createdBy: String(r.created_by),
            createdAt: String(r.created_at),
            executedAt,
            error: msg,
          },
        });
      }
    }
    return results;
  }

  async subscribeChanges(
    handler: ChangeNotificationHandler
  ): Promise<() => Promise<void>> {
    const client = new this.pgMod.Client({ connectionString: this.connectionString });
    await client.connect();
    await client.query("LISTEN pallattu_flags_changes");
    client.on("notification", (msg) => {
      if (msg.channel === "pallattu_flags_changes" && msg.payload) {
        try {
          const parsed = JSON.parse(msg.payload) as {
            environmentId: string;
            revision: string;
          };
          handler(parsed.environmentId, parsed.revision);
        } catch {
          // Ignore malformed payloads
        }
      }
    });
    return async () => {
      await client.end();
    };
  }
}
