-- Initial D1 schema for Pallattu Flags hosted control plane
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

CREATE INDEX IF NOT EXISTS idx_audit_logs_env_id ON audit_logs(environment_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_env_revisions_env_id ON environment_revisions(environment_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_schedules_due ON scheduled_changes(status, execute_at);
