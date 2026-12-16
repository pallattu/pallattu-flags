import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServerApp } from "./app.js";
import type { StorageAdapter } from "./storage/interface.js";
import { PostgresStorage } from "./storage/postgres.js";
import { SqliteStorage } from "./storage/sqlite.js";

export { createServerApp } from "./app.js";
export type { ServerApp } from "./app.js";
export { EnvironmentChangeBus } from "./pubsub.js";
export { MetricsRegistry } from "./metrics.js";
export type { StorageAdapter } from "./storage/interface.js";
export { SqliteStorage } from "./storage/sqlite.js";
export { PostgresStorage } from "./storage/postgres.js";
export { OidcVerifier } from "./auth/oidc.js";
export type { VerifiedOidcIdentity } from "./auth/oidc.js";
export { WebhookDispatcher, signWebhookPayload } from "./webhooks.js";
export type {
  AdminRole,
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
  OidcConfig,
  Project,
  RevisionRecord,
  ScheduledChangeRecord,
  ScheduledChangeStatus,
  ScopedAdminGrant,
  ServerConfig,
  TelemetryBatchItem,
  WebhookDeliveryRecord,
  WebhookRecord,
} from "./types.js";

function resolveDefaultUiDir(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidate = resolve(here, "../../ui/public");
  return existsSync(candidate) ? candidate : undefined;
}

export async function startServerFromEnv(): Promise<void> {
  const storageType = process.env.STORAGE_TYPE ?? "sqlite";
  const storage: StorageAdapter =
    storageType === "postgres"
      ? new PostgresStorage(
          process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/pallattu_flags"
        )
      : new SqliteStorage(process.env.SQLITE_PATH ?? "./data/pallattu-flags.sqlite");

  await storage.init();
  const bootstrap = await storage.ensureBootstrap();

  const port = Number(process.env.PORT ?? "8080");
  const host = process.env.HOST ?? "0.0.0.0";
  let adminTokens: Record<string, "viewer" | "editor" | "admin" | import("./types.js").ScopedAdminGrant> | undefined;
  if (process.env.ADMIN_TOKENS) {
    try {
      adminTokens = JSON.parse(process.env.ADMIN_TOKENS) as typeof adminTokens;
    } catch {
      console.warn("Ignoring invalid ADMIN_TOKENS JSON.");
    }
  }

  const oidc =
    process.env.OIDC_ISSUER ||
    process.env.OIDC_JWKS_URI ||
    process.env.OIDC_HS256_SECRET ||
    process.env.OIDC_CLIENT_ID
      ? {
          issuer: process.env.OIDC_ISSUER,
          audience: process.env.OIDC_AUDIENCE,
          jwksUri: process.env.OIDC_JWKS_URI,
          hmacSecret: process.env.OIDC_HS256_SECRET,
          roleClaim: process.env.OIDC_ROLE_CLAIM,
          adminGroups: process.env.OIDC_ADMIN_GROUPS
            ? process.env.OIDC_ADMIN_GROUPS.split(",").map((s) => s.trim()).filter(Boolean)
            : undefined,
          editorGroups: process.env.OIDC_EDITOR_GROUPS
            ? process.env.OIDC_EDITOR_GROUPS.split(",").map((s) => s.trim()).filter(Boolean)
            : undefined,
          clientId: process.env.OIDC_CLIENT_ID,
          authorizationEndpoint: process.env.OIDC_AUTH_ENDPOINT,
          tokenEndpoint: process.env.OIDC_TOKEN_ENDPOINT,
          scopes: process.env.OIDC_SCOPES,
        }
      : undefined;

  const app = createServerApp(storage, {
    port,
    host,
    adminToken: process.env.ADMIN_TOKEN,
    adminTokens,
    oidc,
    snapshotOutDir: process.env.SNAPSHOT_OUT_DIR,
    uiDir: process.env.UI_DIR ?? resolveDefaultUiDir(),
    corsOrigin: process.env.CORS_ORIGIN ?? "*",
  });

  const info = await app.listen(port, host);
  console.log(
    `Pallattu Flags server listening on ${info.url} (project=${bootstrap.project.id}, storage=${storageType})`
  );

  const shutdown = () => {
    void app.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isEntrypoint =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  void startServerFromEnv();
}
