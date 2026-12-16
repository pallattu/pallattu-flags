import { createHash, randomBytes, randomUUID } from "node:crypto";
import { assertValidFlagsDocument, type FlagsDocument } from "@pallattu/flags";
import type {
  ApiKeyRecord,
  ApiKeyType,
  AuditEntry,
  ChangeRequestDiff,
  ChangeRequestRecord,
  ChangeRequestStatus,
  CreatedApiKey,
  Environment,
  FlagTelemetrySummary,
  Project,
  RevisionRecord,
  TelemetryBatchItem,
} from "../types.js";
import { buildTelemetrySummary, computeChangeRequestDiff } from "./helpers.js";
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
      "SELECT id, project_id, key, name, revision, document_json, updated_at FROM environments WHERE project_id = $1 ORDER BY key ASC",
      [projectId]
    );
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      key: String(r.key),
      name: String(r.name),
      revision: String(r.revision),
      document: JSON.parse(String(r.document_json)) as FlagsDocument,
      updatedAt: String(r.updated_at),
    }));
  }

  async getEnvironment(environmentId: string): Promise<Environment | null> {
    const { rows } = await this.pool.query(
      "SELECT id, project_id, key, name, revision, document_json, updated_at FROM environments WHERE id = $1",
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
      document: JSON.parse(String(r.document_json)) as FlagsDocument,
      updatedAt: String(r.updated_at),
    };
  }

  async createEnvironment(input: {
    id?: string;
    projectId: string;
    key: string;
    name: string;
  }): Promise<Environment> {
    const id = input.id && input.id.trim().length > 0 ? input.id.trim() : randomUUID();
    const updatedAt = new Date().toISOString();
    const revision = nextRevision();
    const document = makeEmptyDocument(revision, updatedAt);
    await this.pool.query(
      "INSERT INTO environments (id, project_id, key, name, revision, document_json, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [
        id,
        input.projectId,
        input.key,
        input.name,
        revision,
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
      document,
      updatedAt,
    };
  }

  async saveEnvironmentDocument(
    environmentId: string,
    document: FlagsDocument,
    actor = "admin",
    action = "document.update",
    target = environmentId
  ): Promise<Environment> {
    const updatedAt = new Date().toISOString();
    const revision = nextRevision();
    const nextDoc: FlagsDocument = assertValidFlagsDocument({
      ...document,
      schemaVersion: "1.0",
      revision,
      updatedAt,
    });

    const res = await this.pool.query(
      "UPDATE environments SET revision = $1, document_json = $2, updated_at = $3 WHERE id = $4",
      [revision, JSON.stringify(nextDoc), updatedAt, environmentId]
    );
    if ((res.rowCount ?? 0) === 0) {
      throw new Error(`Environment "${environmentId}" not found.`);
    }

    await this.pool.query(
      "INSERT INTO environment_revisions (environment_id, revision, document_json, actor, created_at) VALUES ($1, $2, $3, $4, $5)",
      [environmentId, revision, JSON.stringify(nextDoc), actor, updatedAt]
    );

    await this.recordAudit({
      environmentId,
      actor,
      action,
      target,
      details: { revision, flagCount: Object.keys(nextDoc.flags).length },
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
    await this.pool.query(
      "INSERT INTO audit_logs (environment_id, actor, action, target, details_json, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
      [
        entry.environmentId,
        entry.actor,
        entry.action,
        entry.target,
        JSON.stringify(entry.details ?? {}),
        new Date().toISOString(),
      ]
    );
  }

  async listAudit(environmentId?: string, limit = 50): Promise<AuditEntry[]> {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const { rows } = environmentId
      ? await this.pool.query(
          "SELECT id, environment_id, actor, action, target, details_json, created_at FROM audit_logs WHERE environment_id = $1 ORDER BY id DESC LIMIT $2",
          [environmentId, safeLimit]
        )
      : await this.pool.query(
          "SELECT id, environment_id, actor, action, target, details_json, created_at FROM audit_logs ORDER BY id DESC LIMIT $1",
          [safeLimit]
        );

    return rows.map((r) => ({
      id: Number(r.id),
      environmentId: r.environment_id ? String(r.environment_id) : null,
      actor: String(r.actor),
      action: String(r.action),
      target: String(r.target),
      details: JSON.parse(String(r.details_json)) as Record<string, unknown>,
      createdAt: String(r.created_at),
    }));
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
