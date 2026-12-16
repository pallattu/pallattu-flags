import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
    `);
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
        "SELECT id, project_id, key, name, revision, document_json, updated_at FROM environments WHERE project_id = ? ORDER BY key ASC"
      )
      .all(projectId) as Array<{
      id: string;
      project_id: string;
      key: string;
      name: string;
      revision: string;
      document_json: string;
      updated_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      key: r.key,
      name: r.name,
      revision: r.revision,
      document: JSON.parse(r.document_json) as FlagsDocument,
      updatedAt: r.updated_at,
    }));
  }

  async getEnvironment(environmentId: string): Promise<Environment | null> {
    const row = this.db
      .prepare(
        "SELECT id, project_id, key, name, revision, document_json, updated_at FROM environments WHERE id = ?"
      )
      .get(environmentId) as
      | {
          id: string;
          project_id: string;
          key: string;
          name: string;
          revision: string;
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
      document: JSON.parse(row.document_json) as FlagsDocument,
      updatedAt: row.updated_at,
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

    this.db
      .prepare(
        "INSERT INTO environments (id, project_id, key, name, revision, document_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        id,
        input.projectId,
        input.key,
        input.name,
        revision,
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

    const result = this.db
      .prepare(
        "UPDATE environments SET revision = ?, document_json = ?, updated_at = ? WHERE id = ?"
      )
      .run(revision, JSON.stringify(nextDoc), updatedAt, environmentId);

    if (result.changes === 0) {
      throw new Error(`Environment "${environmentId}" not found.`);
    }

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
      details: {
        revision,
        flagCount: Object.keys(nextDoc.flags).length,
      },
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
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO audit_logs (environment_id, actor, action, target, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(
        entry.environmentId,
        entry.actor,
        entry.action,
        entry.target,
        JSON.stringify(entry.details ?? {}),
        createdAt
      );
  }

  async listAudit(environmentId?: string, limit = 50): Promise<AuditEntry[]> {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const rows = (
      environmentId
        ? this.db
            .prepare(
              "SELECT id, environment_id, actor, action, target, details_json, created_at FROM audit_logs WHERE environment_id = ? ORDER BY id DESC LIMIT ?"
            )
            .all(environmentId, safeLimit)
        : this.db
            .prepare(
              "SELECT id, environment_id, actor, action, target, details_json, created_at FROM audit_logs ORDER BY id DESC LIMIT ?"
            )
            .all(safeLimit)
    ) as Array<{
      id: number;
      environment_id: string | null;
      actor: string;
      action: string;
      target: string;
      details_json: string;
      created_at: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      environmentId: r.environment_id,
      actor: r.actor,
      action: r.action,
      target: r.target,
      details: JSON.parse(r.details_json) as Record<string, unknown>,
      createdAt: r.created_at,
    }));
  }
}
