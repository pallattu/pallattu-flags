import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertValidFlagsDocument, type FlagsDocument } from "@pallattu/flags";
import type {
  ApiKeyRecord,
  ApiKeyType,
  AuditEntry,
  CreatedApiKey,
  Environment,
  Project,
} from "../types.js";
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
