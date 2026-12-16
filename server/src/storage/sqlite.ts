import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import type { StorageAdapter } from "./interface.js";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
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

function nextRevision(): string {
  return `rev-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

export class SqliteStorage implements StorageAdapter {
  private readonly dbPath: string;
  private db!: DatabaseSync;

  constructor(dbPath = "./data/pallattu-flags.sqlite") {
    this.dbPath = dbPath;
  }

  async init(): Promise<void> {
    if (this.dbPath !== ":memory:") {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    if (this.dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec("PRAGMA foreign_keys = ON;");

    this.db.exec(`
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
        require_approval INTEGER NOT NULL DEFAULT 0,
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
        id INTEGER PRIMARY KEY AUTOINCREMENT,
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
        id INTEGER PRIMARY KEY AUTOINCREMENT,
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
        eval_count INTEGER NOT NULL DEFAULT 0,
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
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
        event TEXT NOT NULL,
        status_code INTEGER,
        success INTEGER NOT NULL,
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
    `);

    this.ensureColumn("environments", "require_approval", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("audit_logs", "prev_hash", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("audit_logs", "entry_hash", "TEXT NOT NULL DEFAULT ''");
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  async close(): Promise<void> {
    this.db?.close();
  }

  async ping(): Promise<boolean> {
    try {
      const row = this.db.prepare("SELECT 1 AS ok").get() as { ok: number } | undefined;
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  async ensureBootstrap(): Promise<{ project: Project; environments: Environment[] }> {
    const existing = await this.listProjects();
    if (existing.length > 0) {
      const project = existing[0];
      const environments = await this.listEnvironments(project.id);
      return { project, environments };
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
    const rows = this.db
      .prepare("SELECT id, name, description, created_at FROM projects ORDER BY created_at ASC")
      .all() as Array<{ id: string; name: string; description: string; created_at: string }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      createdAt: r.created_at,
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
    this.db
      .prepare(
        "INSERT INTO projects (id, name, description, created_at) VALUES (?, ?, ?, ?)"
      )
      .run(id, input.name, description, createdAt);
    return { id, name: input.name, description, createdAt };
  }

  async listEnvironments(projectId: string): Promise<Environment[]> {
    const rows = this.db
      .prepare(
        "SELECT id, project_id, key, name, revision, require_approval, document_json, updated_at FROM environments WHERE project_id = ? ORDER BY key ASC"
      )
      .all(projectId) as Array<{
      id: string;
      project_id: string;
      key: string;
      name: string;
      revision: string;
      require_approval: number;
      document_json: string;
      updated_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      key: r.key,
      name: r.name,
      revision: r.revision,
      requireApproval: Boolean(r.require_approval),
      document: JSON.parse(r.document_json) as FlagsDocument,
      updatedAt: r.updated_at,
    }));
  }

  async getEnvironment(environmentId: string): Promise<Environment | null> {
    const row = this.db
      .prepare(
        "SELECT id, project_id, key, name, revision, require_approval, document_json, updated_at FROM environments WHERE id = ?"
      )
      .get(environmentId) as
      | {
          id: string;
          project_id: string;
          key: string;
          name: string;
          revision: string;
          require_approval: number;
          document_json: string;
          updated_at: string;
        }
      | undefined;
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      projectId: row.project_id,
      key: row.key,
      name: row.name,
      revision: row.revision,
      requireApproval: Boolean(row.require_approval),
      document: JSON.parse(row.document_json) as FlagsDocument,
      updatedAt: row.updated_at,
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

    this.db
      .prepare(
        "INSERT INTO environments (id, project_id, key, name, revision, require_approval, document_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        id,
        input.projectId,
        input.key,
        input.name,
        revision,
        requireApproval ? 1 : 0,
        JSON.stringify(document),
        updatedAt
      );

    this.db
      .prepare(
        "INSERT INTO environment_revisions (environment_id, revision, document_json, actor, created_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(id, revision, JSON.stringify(document), "system", updatedAt);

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
    const result = this.db
      .prepare("UPDATE environments SET require_approval = ?, updated_at = ? WHERE id = ?")
      .run(settings.requireApproval ? 1 : 0, updatedAt, environmentId);
    if (result.changes === 0) {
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

    this.db
      .prepare(
        "UPDATE environments SET revision = ?, document_json = ?, updated_at = ? WHERE id = ?"
      )
      .run(revision, JSON.stringify(nextDoc), updatedAt, environmentId);

    this.db
      .prepare(
        "INSERT INTO environment_revisions (environment_id, revision, document_json, actor, created_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(environmentId, revision, JSON.stringify(nextDoc), actor, updatedAt);

    await this.recordAudit({
      environmentId,
      actor,
      action,
      target,
      details: buildDocumentAuditDetails(prevEnv.document, nextDoc, action, target, revision),
    });

    const env = await this.getEnvironment(environmentId);
    if (!env) {
      throw new Error(`Environment "${environmentId}" not found after save.`);
    }
    return env;
  }

  async listRevisions(environmentId: string, limit = 30): Promise<RevisionRecord[]> {
    const safeLimit = Math.max(1, Math.min(100, limit));
    const rows = this.db
      .prepare(
        "SELECT id, environment_id, revision, document_json, actor, created_at FROM environment_revisions WHERE environment_id = ? ORDER BY id DESC LIMIT ?"
      )
      .all(environmentId, safeLimit) as Array<{
      id: number;
      environment_id: string;
      revision: string;
      document_json: string;
      actor: string;
      created_at: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      environmentId: r.environment_id,
      revision: r.revision,
      document: JSON.parse(r.document_json) as FlagsDocument,
      actor: r.actor,
      createdAt: r.created_at,
    }));
  }

  async getRevision(environmentId: string, revision: string): Promise<RevisionRecord | null> {
    const row = this.db
      .prepare(
        "SELECT id, environment_id, revision, document_json, actor, created_at FROM environment_revisions WHERE environment_id = ? AND revision = ? ORDER BY id DESC LIMIT 1"
      )
      .get(environmentId, revision) as
      | {
          id: number;
          environment_id: string;
          revision: string;
          document_json: string;
          actor: string;
          created_at: string;
        }
      | undefined;

    if (!row) {
      return null;
    }
    return {
      id: row.id,
      environmentId: row.environment_id,
      revision: row.revision,
      document: JSON.parse(row.document_json) as FlagsDocument,
      actor: row.actor,
      createdAt: row.created_at,
    };
  }

  async listChangeRequests(environmentId: string): Promise<ChangeRequestRecord[]> {
    const rows = this.db
      .prepare(
        "SELECT id, environment_id, title, proposed_document_json, diff_json, status, created_by, reviewed_by, created_at, reviewed_at FROM change_requests WHERE environment_id = ? ORDER BY created_at DESC"
      )
      .all(environmentId) as Array<{
      id: string;
      environment_id: string;
      title: string;
      proposed_document_json: string;
      diff_json: string;
      status: ChangeRequestStatus;
      created_by: string;
      reviewed_by: string | null;
      created_at: string;
      reviewed_at: string | null;
    }>;

    return rows.map((r) => ({
      id: r.id,
      environmentId: r.environment_id,
      title: r.title,
      proposedDocument: JSON.parse(r.proposed_document_json) as FlagsDocument,
      diff: JSON.parse(r.diff_json) as ChangeRequestDiff,
      status: r.status,
      createdBy: r.created_by,
      reviewedBy: r.reviewed_by,
      createdAt: r.created_at,
      reviewedAt: r.reviewed_at,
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

    this.db
      .prepare(
        "INSERT INTO change_requests (id, environment_id, title, proposed_document_json, diff_json, status, created_by, reviewed_by, created_at, reviewed_at) VALUES (?, ?, ?, ?, ?, 'open', ?, NULL, ?, NULL)"
      )
      .run(
        id,
        input.environmentId,
        input.title,
        JSON.stringify(validated),
        JSON.stringify(diff),
        input.createdBy,
        createdAt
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
    const row = this.db
      .prepare(
        "SELECT id, environment_id, title, proposed_document_json, diff_json, status, created_by, reviewed_by, created_at, reviewed_at FROM change_requests WHERE id = ? AND environment_id = ?"
      )
      .get(input.changeRequestId, input.environmentId) as
      | {
          id: string;
          environment_id: string;
          title: string;
          proposed_document_json: string;
          diff_json: string;
          status: ChangeRequestStatus;
          created_by: string;
          reviewed_by: string | null;
          created_at: string;
          reviewed_at: string | null;
        }
      | undefined;

    if (!row) {
      throw new Error(`Change request "${input.changeRequestId}" not found.`);
    }
    if (row.status !== "open") {
      throw new Error(`Change request "${input.changeRequestId}" is already ${row.status}.`);
    }

    const env = await this.getEnvironment(input.environmentId);
    if (
      input.decision === "approved" &&
      env?.requireApproval &&
      row.created_by === input.reviewedBy
    ) {
      throw new Error(
        "4-eyes approval violation: change request author cannot approve their own proposal."
      );
    }

    const reviewedAt = new Date().toISOString();
    const proposed = JSON.parse(row.proposed_document_json) as FlagsDocument;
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
        details: { title: row.title },
      });
    }

    this.db
      .prepare(
        "UPDATE change_requests SET status = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?"
      )
      .run(input.decision, input.reviewedBy, reviewedAt, input.changeRequestId);

    return {
      changeRequest: {
        id: row.id,
        environmentId: row.environment_id,
        title: row.title,
        proposedDocument: proposed,
        diff: JSON.parse(row.diff_json) as ChangeRequestDiff,
        status: input.decision,
        createdBy: row.created_by,
        reviewedBy: input.reviewedBy,
        createdAt: row.created_at,
        reviewedAt,
      },
      environment: updatedEnv,
    };
  }

  async recordEvaluations(environmentId: string, items: TelemetryBatchItem[]): Promise<void> {
    if (items.length === 0) {
      return;
    }
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO flag_telemetry (environment_id, flag_key, variant, eval_count, last_evaluated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (environment_id, flag_key, variant)
      DO UPDATE SET
        eval_count = flag_telemetry.eval_count + excluded.eval_count,
        last_evaluated_at = excluded.last_evaluated_at
    `);
    for (const item of items) {
      const count = typeof item.count === "number" && item.count > 0 ? Math.floor(item.count) : 1;
      stmt.run(environmentId, item.flagKey, item.variant || "none", count, now);
    }
  }

  async getTelemetry(environmentId: string, staleDays = 30): Promise<FlagTelemetrySummary[]> {
    const env = await this.getEnvironment(environmentId);
    if (!env) {
      throw new Error(`Environment "${environmentId}" not found.`);
    }
    const rows = this.db
      .prepare(
        "SELECT flag_key, variant, eval_count, last_evaluated_at FROM flag_telemetry WHERE environment_id = ?"
      )
      .all(environmentId) as Array<{
      flag_key: string;
      variant: string;
      eval_count: number;
      last_evaluated_at: string;
    }>;

    return buildTelemetrySummary(
      env.document,
      rows.map((r) => ({
        flagKey: r.flag_key,
        variant: r.variant,
        count: r.eval_count,
        lastEvaluatedAt: r.last_evaluated_at,
      })),
      staleDays
    );
  }

  async listApiKeys(environmentId: string): Promise<ApiKeyRecord[]> {
    const rows = this.db
      .prepare(
        "SELECT id, environment_id, name, type, prefix, created_at, revoked_at FROM api_keys WHERE environment_id = ? ORDER BY created_at DESC"
      )
      .all(environmentId) as Array<{
      id: string;
      environment_id: string;
      name: string;
      type: ApiKeyType;
      prefix: string;
      created_at: string;
      revoked_at: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      environmentId: r.environment_id,
      name: r.name,
      type: r.type,
      prefix: r.prefix,
      createdAt: r.created_at,
      revokedAt: r.revoked_at,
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

    this.db
      .prepare(
        "INSERT INTO api_keys (id, environment_id, name, type, prefix, key_hash, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)"
      )
      .run(id, input.environmentId, input.name, input.type, prefix, keyHash, createdAt);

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
    const res = this.db
      .prepare(
        "UPDATE api_keys SET revoked_at = ? WHERE id = ? AND environment_id = ? AND revoked_at IS NULL"
      )
      .run(revokedAt, keyId, environmentId);

    if (res.changes > 0) {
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
    const keyHash = sha256(rawSecret);
    const row = this.db
      .prepare(
        "SELECT id, environment_id, name, type, prefix, created_at, revoked_at FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL"
      )
      .get(keyHash) as
      | {
          id: string;
          environment_id: string;
          name: string;
          type: ApiKeyType;
          prefix: string;
          created_at: string;
          revoked_at: string | null;
        }
      | undefined;

    if (!row) {
      return null;
    }
    return {
      id: row.id,
      environmentId: row.environment_id,
      name: row.name,
      type: row.type,
      prefix: row.prefix,
      createdAt: row.created_at,
      revokedAt: row.revoked_at,
    };
  }

  async recordAudit(entry: {
    environmentId: string | null;
    actor: string;
    action: string;
    target: string;
    details?: Record<string, unknown>;
  }): Promise<void> {
    const latest = this.db
      .prepare("SELECT entry_hash FROM audit_logs ORDER BY id DESC LIMIT 1")
      .get() as { entry_hash?: string } | undefined;
    const prevHash = latest?.entry_hash ?? "";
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
    this.db
      .prepare(
        "INSERT INTO audit_logs (environment_id, actor, action, target, details_json, prev_hash, entry_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        entry.environmentId,
        entry.actor,
        entry.action,
        entry.target,
        detailsJson,
        prevHash,
        entryHash,
        createdAt
      );
  }

  async listAudit(
    filterOrEnvironmentId?: string | AuditFilter,
    limit = 50
  ): Promise<AuditEntry[]> {
    const filter = normalizeAuditFilter(filterOrEnvironmentId, limit);
    const { whereSql, params } = buildAuditWhereSql(filter, false);
    const sql = `SELECT id, environment_id, actor, action, target, details_json, prev_hash, entry_hash, created_at FROM audit_logs ${whereSql} ORDER BY id DESC LIMIT ?`;
    const rows = this.db
      .prepare(sql)
      .all(...(params as Array<string | number | null>)) as Array<{
      id: number;
      environment_id: string | null;
      actor: string;
      action: string;
      target: string;
      details_json: string;
      prev_hash: string;
      entry_hash: string;
      created_at: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      environmentId: r.environment_id,
      actor: r.actor,
      action: r.action,
      target: r.target,
      details: JSON.parse(r.details_json) as Record<string, unknown>,
      prevHash: r.prev_hash ?? "",
      entryHash: r.entry_hash ?? "",
      createdAt: r.created_at,
    }));
  }

  async verifyAuditChain(): Promise<AuditChainVerification> {
    const rows = this.db
      .prepare(
        "SELECT id, environment_id, actor, action, target, details_json, prev_hash, entry_hash, created_at FROM audit_logs ORDER BY id ASC"
      )
      .all() as Array<{
      id: number;
      environment_id: string | null;
      actor: string;
      action: string;
      target: string;
      details_json: string;
      prev_hash: string;
      entry_hash: string;
      created_at: string;
    }>;
    return verifyAuditRows(
      rows.map((r) => ({
        id: r.id,
        environmentId: r.environment_id,
        actor: r.actor,
        action: r.action,
        target: r.target,
        detailsJson: r.details_json,
        prevHash: r.prev_hash ?? "",
        entryHash: r.entry_hash ?? "",
        createdAt: r.created_at,
      }))
    );
  }

  async listWebhooks(environmentId: string): Promise<WebhookRecord[]> {
    const list = await this.listWebhooksWithSecrets(environmentId);
    return list.map(({ secret: _secret, ...rest }) => rest);
  }

  async listWebhooksWithSecrets(environmentId: string): Promise<CreatedWebhook[]> {
    const rows = this.db
      .prepare(
        "SELECT id, environment_id, name, url, secret, events_json, enabled, created_at FROM webhooks WHERE environment_id = ? ORDER BY created_at DESC"
      )
      .all(environmentId) as Array<{
      id: string;
      environment_id: string;
      name: string;
      url: string;
      secret: string;
      events_json: string;
      enabled: number;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      environmentId: r.environment_id,
      name: r.name,
      url: r.url,
      events: JSON.parse(r.events_json) as string[],
      enabled: Boolean(r.enabled),
      hasSecret: r.secret.length > 0,
      createdAt: r.created_at,
      secret: r.secret,
    }));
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

    this.db
      .prepare(
        "INSERT INTO webhooks (id, environment_id, name, url, secret, events_json, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)"
      )
      .run(id, input.environmentId, input.name, url, secret, JSON.stringify(events), createdAt);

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
    const res = this.db
      .prepare("DELETE FROM webhooks WHERE id = ? AND environment_id = ?")
      .run(webhookId, environmentId);
    if (res.changes > 0) {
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
    const info = this.db
      .prepare(
        "INSERT INTO webhook_deliveries (webhook_id, event, status_code, success, attempt, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        entry.webhookId,
        entry.event,
        entry.statusCode,
        entry.success ? 1 : 0,
        entry.attempt,
        entry.error,
        createdAt
      );
    return {
      id: Number(info.lastInsertRowid),
      ...entry,
      createdAt,
    };
  }

  async listWebhookDeliveries(
    webhookId: string,
    limit = 30
  ): Promise<WebhookDeliveryRecord[]> {
    const safeLimit = Math.max(1, Math.min(100, limit));
    const rows = this.db
      .prepare(
        "SELECT id, webhook_id, event, status_code, success, attempt, error, created_at FROM webhook_deliveries WHERE webhook_id = ? ORDER BY id DESC LIMIT ?"
      )
      .all(webhookId, safeLimit) as Array<{
      id: number;
      webhook_id: string;
      event: string;
      status_code: number | null;
      success: number;
      attempt: number;
      error: string | null;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      webhookId: r.webhook_id,
      event: r.event,
      statusCode: r.status_code,
      success: Boolean(r.success),
      attempt: r.attempt,
      error: r.error,
      createdAt: r.created_at,
    }));
  }

  async listScheduledChanges(environmentId: string): Promise<ScheduledChangeRecord[]> {
    const rows = this.db
      .prepare(
        "SELECT id, environment_id, title, proposed_document_json, execute_at, status, created_by, created_at, executed_at, error FROM scheduled_changes WHERE environment_id = ? ORDER BY execute_at ASC"
      )
      .all(environmentId) as Array<{
      id: string;
      environment_id: string;
      title: string;
      proposed_document_json: string;
      execute_at: string;
      status: ScheduledChangeStatus;
      created_by: string;
      created_at: string;
      executed_at: string | null;
      error: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      environmentId: r.environment_id,
      title: r.title,
      proposedDocument: JSON.parse(r.proposed_document_json) as FlagsDocument,
      executeAt: r.execute_at,
      status: r.status,
      createdBy: r.created_by,
      createdAt: r.created_at,
      executedAt: r.executed_at,
      error: r.error,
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

    this.db
      .prepare(
        "INSERT INTO scheduled_changes (id, environment_id, title, proposed_document_json, execute_at, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)"
      )
      .run(
        id,
        input.environmentId,
        input.title,
        JSON.stringify(validated),
        executeAt,
        input.createdBy,
        createdAt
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
    const res = this.db
      .prepare(
        "UPDATE scheduled_changes SET status = 'cancelled' WHERE id = ? AND environment_id = ? AND status = 'pending'"
      )
      .run(scheduleId, environmentId);
    if (res.changes > 0) {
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
    const rows = this.db
      .prepare(
        "SELECT id, environment_id, title, proposed_document_json, execute_at, status, created_by, created_at, executed_at, error FROM scheduled_changes WHERE status = 'pending' AND execute_at <= ? ORDER BY execute_at ASC"
      )
      .all(nowIso) as Array<{
      id: string;
      environment_id: string;
      title: string;
      proposed_document_json: string;
      execute_at: string;
      status: ScheduledChangeStatus;
      created_by: string;
      created_at: string;
      executed_at: string | null;
      error: string | null;
    }>;

    const results: Array<{ schedule: ScheduledChangeRecord; environment?: Environment }> = [];
    for (const r of rows) {
      const executedAt = new Date().toISOString();
      const proposed = JSON.parse(r.proposed_document_json) as FlagsDocument;
      try {
        const env = await this.saveEnvironmentDocument(
          r.environment_id,
          proposed,
          `schedule:${r.created_by}`,
          "schedule.execute",
          r.id
        );
        this.db
          .prepare("UPDATE scheduled_changes SET status = 'executed', executed_at = ? WHERE id = ?")
          .run(executedAt, r.id);
        results.push({
          schedule: {
            id: r.id,
            environmentId: r.environment_id,
            title: r.title,
            proposedDocument: proposed,
            executeAt: r.execute_at,
            status: "executed",
            createdBy: r.created_by,
            createdAt: r.created_at,
            executedAt,
            error: null,
          },
          environment: env,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.db
          .prepare("UPDATE scheduled_changes SET status = 'failed', executed_at = ?, error = ? WHERE id = ?")
          .run(executedAt, msg, r.id);
        results.push({
          schedule: {
            id: r.id,
            environmentId: r.environment_id,
            title: r.title,
            proposedDocument: proposed,
            executeAt: r.execute_at,
            status: "failed",
            createdBy: r.created_by,
            createdAt: r.created_at,
            executedAt,
            error: msg,
          },
        });
      }
    }
    return results;
  }
}
