import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { extname, normalize, resolve } from "node:path";
import {
  FlagEvaluator,
  validateFlagsDocument,
  type EvaluationContext,
  type FlagDefinition,
  type FlagsDocument,
  type Segment,
} from "@pallattu/flags";
import { OidcVerifier } from "./auth/oidc.js";
import { MetricsRegistry } from "./metrics.js";
import { EnvironmentChangeBus } from "./pubsub.js";
import { formatAuditCsv } from "./storage/helpers.js";
import type { StorageAdapter } from "./storage/interface.js";
import type {
  AdminRole,
  ApiKeyRecord,
  ApiKeyType,
  Environment,
  ScopedAdminGrant,
  ServerConfig,
  TelemetryBatchItem,
} from "./types.js";
import { WebhookDispatcher } from "./webhooks.js";

const ROLE_RANK: Record<AdminRole, number> = {
  viewer: 1,
  editor: 2,
  admin: 3,
};

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

export interface ServerApp {
  server: Server;
  bus: EnvironmentChangeBus;
  metrics: MetricsRegistry;
  listen(port?: number, host?: string): Promise<{ port: number; url: string }>;
  close(): Promise<void>;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(payload);
}

function extractBearerToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const xApiKey = req.headers["x-api-key"];
  if (typeof xApiKey === "string" && xApiKey.trim().length > 0) {
    return xApiKey.trim();
  }
  return null;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalSize = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalSize += buf.byteLength;
    if (totalSize > 2 * 1024 * 1024) {
      throw new Error("Request payload exceeds 2 MB limit.");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw) as unknown;
}

function parseEtagMatch(req: IncomingMessage, currentEtag: string): boolean {
  const raw = req.headers["if-none-match"];
  if (typeof raw !== "string") {
    return false;
  }
  const normalized = raw.replace(/^W\//, "").replace(/^"|"$/g, "").trim();
  return normalized === currentEtag;
}

function computeOfrepEtag(revision: string, context: EvaluationContext | undefined): string {
  const hash = createHash("sha256")
    .update(revision)
    .update(":")
    .update(JSON.stringify(context ?? {}))
    .digest("hex")
    .slice(0, 16);
  return `${revision}-${hash}`;
}

export function createServerApp(
  storage: StorageAdapter,
  config: ServerConfig = {}
): ServerApp {
  const bus = new EnvironmentChangeBus(config.keepaliveIntervalMs ?? 20_000);
  const metrics = new MetricsRegistry();
  const corsOrigin = config.corsOrigin ?? "*";

  let unsubscribeStorage: (() => Promise<void>) | null = null;
  if (storage.subscribeChanges) {
    void storage
      .subscribeChanges(async (environmentId) => {
        const env = await storage.getEnvironment(environmentId);
        if (env) {
          bus.publish(env);
        }
      })
      .then((unsub) => {
        unsubscribeStorage = unsub;
      })
      .catch(() => {
        // Subscription setup errors should not crash startup.
      });
  }

  const applyCors = (res: ServerResponse): void => {
    res.setHeader("Access-Control-Allow-Origin", corsOrigin);
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Authorization, Content-Type, If-None-Match, X-API-Key"
    );
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Expose-Headers", "ETag");
  };

  const webhooks = new WebhookDispatcher(storage, config.webhookRetryDelayMs ?? 500);

  const ensureDirectMutationAllowed = (env: Environment, res: ServerResponse): boolean => {
    if (env.requireApproval) {
      sendJson(res, 409, {
        error: "Environment requires change request approval.",
        code: "APPROVAL_REQUIRED",
      });
      return false;
    }
    return true;
  };

  const tokenMap = new Map<string, ScopedAdminGrant>();
  const isValidRole = (r: unknown): r is AdminRole =>
    r === "viewer" || r === "editor" || r === "admin";
  if (config.adminTokens) {
    for (const [token, grant] of Object.entries(config.adminTokens)) {
      if (!token) continue;
      if (isValidRole(grant)) {
        tokenMap.set(token, { role: grant });
      } else if (grant && typeof grant === "object" && isValidRole(grant.role)) {
        tokenMap.set(token, grant);
      }
    }
  }
  if (config.adminToken) {
    tokenMap.set(config.adminToken, { role: "admin" });
  }

  const oidcVerifier = config.oidc ? new OidcVerifier(config.oidc) : null;
  let cachedAuthEndpoints: { authorizationEndpoint?: string; tokenEndpoint?: string } | null =
    null;

  const writeSnapshot = (env: Environment): void => {
    if (!config.snapshotOutDir) {
      return;
    }
    const dir = resolve(config.snapshotOutDir);
    mkdirSync(dir, { recursive: true });
    const safeId = env.id.replace(/[^a-zA-Z0-9._-]/g, "_");
    const jsonPayload = `${JSON.stringify(env.document, null, 2)}\n`;
    const digest = createHash("sha256").update(jsonPayload).digest("hex");
    const jsonTarget = resolve(dir, `${safeId}.json`);
    const jsonTmp = resolve(dir, `${safeId}.json.tmp`);
    writeFileSync(jsonTmp, jsonPayload, "utf8");
    renameSync(jsonTmp, jsonTarget);

    const shaTarget = resolve(dir, `${safeId}.sha256`);
    const shaTmp = resolve(dir, `${safeId}.sha256.tmp`);
    writeFileSync(shaTmp, `${digest}  ${safeId}.json\n`, "utf8");
    renameSync(shaTmp, shaTarget);
  };

  const publishEnvironment = (
    env: Environment,
    webhookEvent?: { event: string; payload: Record<string, unknown> }
  ): void => {
    bus.publish(env);
    writeSnapshot(env);
    if (webhookEvent) {
      void webhooks.dispatch(env.id, webhookEvent.event, {
        revision: env.revision,
        ...webhookEvent.payload,
      });
    }
  };

  let runningSchedules = false;
  const runDueSchedules = async (nowIso?: string) => {
    if (runningSchedules) {
      return [];
    }
    runningSchedules = true;
    try {
      const executed = await storage.executeDueScheduledChanges(nowIso);
      for (const item of executed) {
        if (item.environment) {
          publishEnvironment(item.environment, {
            event: "schedule.executed",
            payload: { scheduleId: item.schedule.id, title: item.schedule.title },
          });
        }
      }
      return executed;
    } finally {
      runningSchedules = false;
    }
  };

  const scheduleIntervalMs = config.schedulePollIntervalMs ?? 5000;
  let scheduleTimer: ReturnType<typeof setInterval> | null = null;
  if (scheduleIntervalMs > 0) {
    scheduleTimer = setInterval(() => {
      void runDueSchedules().catch(() => {
        // Periodic schedule checks should not crash the process.
      });
    }, scheduleIntervalMs);
    if (typeof scheduleTimer === "object" && "unref" in scheduleTimer) {
      scheduleTimer.unref();
    }
  }

  const resolveScopedGrantRole = async (
    grant: ScopedAdminGrant,
    scope?: { projectId?: string; environmentId?: string }
  ): Promise<AdminRole> => {
    if (scope?.environmentId && (grant.environments || grant.projects)) {
      const byEnvId = grant.environments?.[scope.environmentId];
      if (byEnvId) return byEnvId;
      const envObj = await storage.getEnvironment(scope.environmentId);
      if (envObj) {
        const byEnvKey = grant.environments?.[envObj.key];
        if (byEnvKey) return byEnvKey;
        const byProj = grant.projects?.[envObj.projectId];
        if (byProj) return byProj;
      }
    }
    if (scope?.projectId && grant.projects?.[scope.projectId]) {
      return grant.projects[scope.projectId];
    }
    return grant.role;
  };

  const requireAdminRole = async (
    req: IncomingMessage,
    res: ServerResponse,
    minRole: AdminRole,
    scope?: { projectId?: string; environmentId?: string }
  ): Promise<{
    role: AdminRole;
    actor: string;
    authMode: "dev" | "token" | "oidc";
    scopes?: { projects?: Record<string, AdminRole>; environments?: Record<string, AdminRole> };
  } | null> => {
    if (tokenMap.size === 0 && !oidcVerifier) {
      return { role: "admin", actor: "local-dev", authMode: "dev" };
    }
    const token = extractBearerToken(req);
    if (!token) {
      sendJson(res, 401, { error: "Unauthorized" });
      return null;
    }

    const staticGrant = tokenMap.get(token);
    if (staticGrant) {
      const effectiveRole = await resolveScopedGrantRole(staticGrant, scope);
      if (ROLE_RANK[effectiveRole] < ROLE_RANK[minRole]) {
        sendJson(res, 403, { error: `Requires ${minRole} role (current: ${effectiveRole}).` });
        return null;
      }
      return {
        role: effectiveRole,
        actor: staticGrant.role,
        authMode: "token",
        ...(staticGrant.projects || staticGrant.environments
          ? {
              scopes: {
                ...(staticGrant.projects ? { projects: staticGrant.projects } : {}),
                ...(staticGrant.environments ? { environments: staticGrant.environments } : {}),
              },
            }
          : {}),
      };
    }

    if (oidcVerifier && oidcVerifier.looksLikeJwt(token)) {
      try {
        const verified = await oidcVerifier.verify(token);
        if (ROLE_RANK[verified.role] < ROLE_RANK[minRole]) {
          sendJson(res, 403, {
            error: `Requires ${minRole} role (current: ${verified.role}).`,
          });
          return null;
        }
        return { role: verified.role, actor: verified.actor, authMode: "oidc" };
      } catch {
        sendJson(res, 401, { error: "Unauthorized" });
        return null;
      }
    }

    sendJson(res, 401, { error: "Unauthorized" });
    return null;
  };

  const authenticateApiKey = async (
    req: IncomingMessage,
    res: ServerResponse,
    allowedTypes: ApiKeyType[]
  ): Promise<{ key: ApiKeyRecord; environment: Environment } | null> => {
    const token = extractBearerToken(req);
    if (!token) {
      sendJson(res, 401, { error: "Missing API key." });
      return null;
    }
    const record = await storage.resolveApiKey(token);
    if (!record || !allowedTypes.includes(record.type)) {
      sendJson(res, 403, { error: "Invalid or unauthorized API key." });
      return null;
    }
    const env = await storage.getEnvironment(record.environmentId);
    if (!env) {
      sendJson(res, 404, { error: "Environment not found." });
      return null;
    }
    return { key: record, environment: env };
  };

  const tryServeStatic = (pathname: string, res: ServerResponse): boolean => {
    if (!config.uiDir) {
      return false;
    }
    const baseDir = resolve(config.uiDir);
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const candidate = normalize(resolve(baseDir, rel));
    if (!candidate.startsWith(baseDir) || !existsSync(candidate)) {
      return false;
    }
    const st = statSync(candidate);
    if (!st.isFile()) {
      return false;
    }
    const ext = extname(candidate);
    res.writeHead(200, {
      "Content-Type": CONTENT_TYPES[ext] ?? "application/octet-stream",
    });
    res.end(readFileSync(candidate));
    return true;
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;
    let recordedRoute = "other";

    if (pathname.startsWith("/ofrep/") || pathname.startsWith("/api/v1/admin/")) {
      applyCors(res);
      if (method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }
    }

    const origWriteHead = res.writeHead.bind(res);
    res.writeHead = ((statusCode: number, ...rest: unknown[]) => {
      metrics.recordHttpRequest(recordedRoute, statusCode);
      return (origWriteHead as (...args: unknown[]) => ServerResponse)(statusCode, ...rest);
    }) as typeof res.writeHead;

    try {
      if (method === "GET" && pathname === "/healthz") {
        recordedRoute = "/healthz";
        sendJson(res, 200, { status: "ok" });
        return;
      }

      if (method === "GET" && pathname === "/readyz") {
        recordedRoute = "/readyz";
        const ok = await storage.ping();
        sendJson(res, ok ? 200 : 503, { status: ok ? "ready" : "unavailable" });
        return;
      }

      if (method === "GET" && pathname === "/metrics") {
        recordedRoute = "/metrics";
        res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
        res.end(metrics.renderPrometheus(bus.connectionCount()));
        return;
      }

      // Server Ruleset Sync API
      if (method === "GET" && pathname === "/api/v1/sync/flags") {
        recordedRoute = "/api/v1/sync/flags";
        const auth = await authenticateApiKey(req, res, ["server"]);
        if (!auth) return;
        const { environment } = auth;
        if (parseEtagMatch(req, environment.revision)) {
          res.writeHead(304, { ETag: `"${environment.revision}"` });
          res.end();
          return;
        }
        sendJson(res, 200, environment.document, {
          ETag: `"${environment.revision}"`,
          "Cache-Control": "no-cache",
        });
        return;
      }

      if (method === "GET" && pathname === "/api/v1/sync/stream") {
        recordedRoute = "/api/v1/sync/stream";
        const auth = await authenticateApiKey(req, res, ["server"]);
        if (!auth) return;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const remove = bus.addSyncSubscriber(auth.environment, res);
        req.on("close", remove);
        return;
      }

      if (method === "POST" && pathname === "/api/v1/sync/telemetry") {
        recordedRoute = "/api/v1/sync/telemetry";
        const auth = await authenticateApiKey(req, res, ["server"]);
        if (!auth) return;
        const body = (await readJsonBody(req)) as { evaluations?: TelemetryBatchItem[] };
        if (!Array.isArray(body.evaluations)) {
          sendJson(res, 400, { error: "evaluations array is required." });
          return;
        }
        await storage.recordEvaluations(auth.environment.id, body.evaluations);
        sendJson(res, 202, { accepted: body.evaluations.length });
        return;
      }

      // OFREP v1 API (Client & Server keys)
      if (method === "POST" && pathname === "/ofrep/v1/evaluate/flags") {
        recordedRoute = "/ofrep/v1/evaluate/flags";
        const auth = await authenticateApiKey(req, res, ["client", "server"]);
        if (!auth) return;
        let body: { context?: EvaluationContext };
        try {
          body = (await readJsonBody(req)) as { context?: EvaluationContext };
        } catch {
          sendJson(res, 400, { errorCode: "PARSE_ERROR", errorDetails: "Invalid JSON body." });
          return;
        }
        const etag = computeOfrepEtag(auth.environment.revision, body.context);
        if (parseEtagMatch(req, etag)) {
          res.writeHead(304, { ETag: `"${etag}"` });
          res.end();
          return;
        }

        const evaluator = new FlagEvaluator(auth.environment.document);
        const evaluated = evaluator.evaluateAll(body.context);
        const flags = Object.values(evaluated).map((d) => ({
          key: d.flagKey,
          value: d.value,
          variant: d.variant,
          reason: d.reason,
          ...(d.flagMetadata ? { metadata: d.flagMetadata } : {}),
        }));
        metrics.recordOfrepEvaluations(flags.length);
        await storage.recordEvaluations(
          auth.environment.id,
          flags.map((f) => ({ flagKey: f.key, variant: f.variant ?? "none", count: 1 }))
        );
        sendJson(
          res,
          200,
          { flags },
          {
            ETag: `"${etag}"`,
            "Cache-Control": "no-cache",
          }
        );
        return;
      }

      const ofrepSingleMatch = /^\/ofrep\/v1\/evaluate\/flags\/([^/]+)$/.exec(pathname);
      if (method === "POST" && ofrepSingleMatch) {
        recordedRoute = "/ofrep/v1/evaluate/flags/:key";
        const auth = await authenticateApiKey(req, res, ["client", "server"]);
        if (!auth) return;
        const flagKey = decodeURIComponent(ofrepSingleMatch[1]);
        let body: { context?: EvaluationContext };
        try {
          body = (await readJsonBody(req)) as { context?: EvaluationContext };
        } catch {
          sendJson(res, 400, { errorCode: "PARSE_ERROR", errorDetails: "Invalid JSON body." });
          return;
        }

        const doc = auth.environment.document;
        const flag = doc.flags[flagKey];
        if (!flag) {
          sendJson(res, 404, {
            key: flagKey,
            errorCode: "FLAG_NOT_FOUND",
            errorDetails: `Flag "${flagKey}" not found.`,
          });
          return;
        }

        const evaluator = new FlagEvaluator(doc);
        const all = evaluator.evaluateAll(body.context);
        const d = all[flagKey];
        metrics.recordOfrepEvaluations(1);
        await storage.recordEvaluations(auth.environment.id, [
          { flagKey: d.flagKey, variant: d.variant ?? "none", count: 1 },
        ]);
        sendJson(res, 200, {
          key: d.flagKey,
          value: d.value,
          variant: d.variant,
          reason: d.reason,
          ...(d.flagMetadata ? { metadata: d.flagMetadata } : {}),
        });
        return;
      }

      if (method === "GET" && pathname === "/ofrep/v1/stream") {
        recordedRoute = "/ofrep/v1/stream";
        const auth = await authenticateApiKey(req, res, ["client", "server"]);
        if (!auth) return;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const remove = bus.addOfrepSubscriber(auth.environment.id, res);
        req.on("close", remove);
        return;
      }

      if (method === "GET" && pathname === "/api/v1/auth/config") {
        recordedRoute = "/api/v1/auth/config";
        const oidc = config.oidc;
        if (!oidc?.clientId || (!oidc.authorizationEndpoint && !oidc.issuer)) {
          sendJson(res, 200, { ssoEnabled: false });
          return;
        }
        let authorizationEndpoint = oidc.authorizationEndpoint;
        let tokenEndpoint = oidc.tokenEndpoint;
        if ((!authorizationEndpoint || !tokenEndpoint) && oidc.issuer) {
          if (!cachedAuthEndpoints) {
            try {
              const issuerBase = oidc.issuer.replace(/\/+$/, "");
              const discRes = await fetch(`${issuerBase}/.well-known/openid-configuration`);
              if (discRes.ok) {
                const disc = (await discRes.json()) as {
                  authorization_endpoint?: string;
                  token_endpoint?: string;
                };
                cachedAuthEndpoints = {
                  authorizationEndpoint: disc.authorization_endpoint,
                  tokenEndpoint: disc.token_endpoint,
                };
              }
            } catch {
              cachedAuthEndpoints = {};
            }
          }
          authorizationEndpoint = authorizationEndpoint ?? cachedAuthEndpoints?.authorizationEndpoint;
          tokenEndpoint = tokenEndpoint ?? cachedAuthEndpoints?.tokenEndpoint;
        }
        if (!authorizationEndpoint) {
          sendJson(res, 200, { ssoEnabled: false });
          return;
        }
        sendJson(res, 200, {
          ssoEnabled: true,
          clientId: oidc.clientId,
          authorizationEndpoint,
          tokenEndpoint,
          scopes: oidc.scopes ?? "openid profile email",
        });
        return;
      }

      // Admin API
      if (pathname.startsWith("/api/v1/admin/")) {
        recordedRoute = "/api/v1/admin";

        if (method === "GET" && pathname === "/api/v1/admin/whoami") {
          const auth = await requireAdminRole(req, res, "viewer", {
            projectId: url.searchParams.get("projectId") ?? undefined,
            environmentId: url.searchParams.get("environmentId") ?? undefined,
          });
          if (!auth) return;
          sendJson(res, 200, auth);
          return;
        }

        if (method === "GET" && pathname === "/api/v1/admin/projects") {
          if (!(await requireAdminRole(req, res, "viewer"))) return;
          sendJson(res, 200, { projects: await storage.listProjects() });
          return;
        }

        if (method === "POST" && pathname === "/api/v1/admin/projects") {
          if (!(await requireAdminRole(req, res, "admin"))) return;
          const body = (await readJsonBody(req)) as {
            id?: string;
            name?: string;
            description?: string;
          };
          if (!body.name || typeof body.name !== "string") {
            sendJson(res, 400, { error: "Project name is required." });
            return;
          }
          const project = await storage.createProject({
            id: body.id,
            name: body.name,
            description: body.description,
          });
          sendJson(res, 201, { project });
          return;
        }

        const projEnvsMatch = /^\/api\/v1\/admin\/projects\/([^/]+)\/environments$/.exec(
          pathname
        );
        if (projEnvsMatch) {
          const projectId = decodeURIComponent(projEnvsMatch[1]);
          if (method === "GET") {
            if (!(await requireAdminRole(req, res, "viewer", { projectId }))) return;
            sendJson(res, 200, {
              environments: await storage.listEnvironments(projectId),
            });
            return;
          }
          if (method === "POST") {
            if (!(await requireAdminRole(req, res, "admin", { projectId }))) return;
            const body = (await readJsonBody(req)) as {
              id?: string;
              key?: string;
              name?: string;
            };
            if (!body.key || !body.name) {
              sendJson(res, 400, { error: "Environment key and name are required." });
              return;
            }
            const environment = await storage.createEnvironment({
              id: body.id,
              projectId,
              key: body.key,
              name: body.name,
            });
            sendJson(res, 201, { environment });
            return;
          }
        }

        const envSettingsMatch = /^\/api\/v1\/admin\/environments\/([^/]+)\/settings$/.exec(
          pathname
        );
        if (method === "PATCH" && envSettingsMatch) {
          const envId = decodeURIComponent(envSettingsMatch[1]);
          const auth = await requireAdminRole(req, res, "admin", { environmentId: envId });
          if (!auth) return;
          const body = (await readJsonBody(req)) as { requireApproval?: unknown };
          if (typeof body.requireApproval !== "boolean") {
            sendJson(res, 400, { error: "requireApproval boolean is required." });
            return;
          }
          const updated = await storage.updateEnvironmentSettings(
            envId,
            { requireApproval: body.requireApproval },
            auth.actor
          );
          sendJson(res, 200, { environment: updated });
          return;
        }

        const envDocMatch = /^\/api\/v1\/admin\/environments\/([^/]+)\/document$/.exec(
          pathname
        );
        if (envDocMatch) {
          const envId = decodeURIComponent(envDocMatch[1]);
          if (method === "GET") {
            if (!(await requireAdminRole(req, res, "viewer", { environmentId: envId }))) return;
            const env = await storage.getEnvironment(envId);
            if (!env) {
              sendJson(res, 404, { error: "Environment not found." });
              return;
            }
            sendJson(res, 200, { environment: env });
            return;
          }
          if (method === "PUT") {
            const auth = await requireAdminRole(req, res, "admin", { environmentId: envId });
            if (!auth) return;
            const existing = await storage.getEnvironment(envId);
            if (!existing) {
              sendJson(res, 404, { error: "Environment not found." });
              return;
            }
            if (!ensureDirectMutationAllowed(existing, res)) return;
            const body = (await readJsonBody(req)) as FlagsDocument;
            const validation = validateFlagsDocument(body);
            if (!validation.valid) {
              sendJson(res, 400, {
                error: "Invalid FlagsDocument.",
                issues: validation.issues,
              });
              return;
            }
            const updated = await storage.saveEnvironmentDocument(
              envId,
              body,
              auth.actor,
              "document.replace",
              envId
            );
            publishEnvironment(updated, {
              event: "document.updated",
              payload: { actor: auth.actor },
            });
            sendJson(res, 200, { environment: updated });
            return;
          }
        }

        const flagUpsertMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/flags\/([^/]+)$/.exec(pathname);
        if (flagUpsertMatch) {
          const envId = decodeURIComponent(flagUpsertMatch[1]);
          const flagKey = decodeURIComponent(flagUpsertMatch[2]);
          const auth = await requireAdminRole(req, res, "editor", { environmentId: envId });
          if (!auth) return;
          const env = await storage.getEnvironment(envId);
          if (!env) {
            sendJson(res, 404, { error: "Environment not found." });
            return;
          }
          if (method === "PUT" || method === "DELETE") {
            if (!ensureDirectMutationAllowed(env, res)) return;
          }

          if (method === "PUT") {
            const flagDef = (await readJsonBody(req)) as FlagDefinition;
            const nextDoc: FlagsDocument = {
              ...env.document,
              flags: {
                ...env.document.flags,
                [flagKey]: flagDef,
              },
            };
            const validation = validateFlagsDocument(nextDoc);
            if (!validation.valid) {
              sendJson(res, 400, {
                error: "Invalid flag definition.",
                issues: validation.issues,
              });
              return;
            }
            const updated = await storage.saveEnvironmentDocument(
              envId,
              nextDoc,
              auth.actor,
              "flag.upsert",
              flagKey
            );
            publishEnvironment(updated, {
              event: "flag.upserted",
              payload: { flagKey, actor: auth.actor },
            });
            sendJson(res, 200, { environment: updated });
            return;
          }

          if (method === "DELETE") {
            const nextFlags = { ...env.document.flags };
            delete nextFlags[flagKey];
            const nextDoc: FlagsDocument = {
              ...env.document,
              flags: nextFlags,
            };
            const updated = await storage.saveEnvironmentDocument(
              envId,
              nextDoc,
              auth.actor,
              "flag.delete",
              flagKey
            );
            publishEnvironment(updated, {
              event: "flag.deleted",
              payload: { flagKey, actor: auth.actor },
            });
            sendJson(res, 200, { environment: updated });
            return;
          }
        }

        const segMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/segments\/([^/]+)$/.exec(pathname);
        if (segMatch) {
          const envId = decodeURIComponent(segMatch[1]);
          const segKey = decodeURIComponent(segMatch[2]);
          const auth = await requireAdminRole(req, res, "editor", { environmentId: envId });
          if (!auth) return;
          const env = await storage.getEnvironment(envId);
          if (!env) {
            sendJson(res, 404, { error: "Environment not found." });
            return;
          }
          if (method === "PUT" || method === "DELETE") {
            if (!ensureDirectMutationAllowed(env, res)) return;
          }

          if (method === "PUT") {
            const segment = (await readJsonBody(req)) as Segment;
            const nextDoc: FlagsDocument = {
              ...env.document,
              segments: {
                ...(env.document.segments ?? {}),
                [segKey]: segment,
              },
            };
            const validation = validateFlagsDocument(nextDoc);
            if (!validation.valid) {
              sendJson(res, 400, {
                error: "Invalid segment definition.",
                issues: validation.issues,
              });
              return;
            }
            const updated = await storage.saveEnvironmentDocument(
              envId,
              nextDoc,
              auth.actor,
              "segment.upsert",
              segKey
            );
            publishEnvironment(updated, {
              event: "segment.upserted",
              payload: { segmentKey: segKey, actor: auth.actor },
            });
            sendJson(res, 200, { environment: updated });
            return;
          }

          if (method === "DELETE") {
            const nextSegments = { ...(env.document.segments ?? {}) };
            delete nextSegments[segKey];
            const nextDoc: FlagsDocument = {
              ...env.document,
              segments: nextSegments,
            };
            const validation = validateFlagsDocument(nextDoc);
            if (!validation.valid) {
              sendJson(res, 400, {
                error: "Segment is still referenced by one or more flags.",
                issues: validation.issues,
              });
              return;
            }
            const updated = await storage.saveEnvironmentDocument(
              envId,
              nextDoc,
              auth.actor,
              "segment.delete",
              segKey
            );
            publishEnvironment(updated, {
              event: "segment.deleted",
              payload: { segmentKey: segKey, actor: auth.actor },
            });
            sendJson(res, 200, { environment: updated });
            return;
          }
        }

        const keysMatch = /^\/api\/v1\/admin\/environments\/([^/]+)\/keys$/.exec(
          pathname
        );
        if (keysMatch) {
          const envId = decodeURIComponent(keysMatch[1]);
          const auth = await requireAdminRole(req, res, "admin", { environmentId: envId });
          if (!auth) return;
          if (method === "GET") {
            sendJson(res, 200, { keys: await storage.listApiKeys(envId) });
            return;
          }
          if (method === "POST") {
            const body = (await readJsonBody(req)) as {
              name?: string;
              type?: ApiKeyType;
            };
            if (!body.name || (body.type !== "server" && body.type !== "client")) {
              sendJson(res, 400, { error: 'name and type ("server" | "client") are required.' });
              return;
            }
            const created = await storage.createApiKey({
              environmentId: envId,
              name: body.name,
              type: body.type,
              actor: auth.actor,
            });
            sendJson(res, 201, { key: created });
            return;
          }
        }

        const keyDeleteMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/keys\/([^/]+)$/.exec(pathname);
        if (method === "DELETE" && keyDeleteMatch) {
          const envId = decodeURIComponent(keyDeleteMatch[1]);
          const keyId = decodeURIComponent(keyDeleteMatch[2]);
          const auth = await requireAdminRole(req, res, "admin", { environmentId: envId });
          if (!auth) return;
          const revoked = await storage.revokeApiKey(envId, keyId, auth.actor);
          sendJson(res, revoked ? 200 : 404, { revoked });
          return;
        }

        const evalPlaygroundMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/evaluate$/.exec(pathname);
        if (method === "POST" && evalPlaygroundMatch) {
          const envId = decodeURIComponent(evalPlaygroundMatch[1]);
          if (!(await requireAdminRole(req, res, "viewer", { environmentId: envId }))) return;
          const env = await storage.getEnvironment(envId);
          if (!env) {
            sendJson(res, 404, { error: "Environment not found." });
            return;
          }
          const body = (await readJsonBody(req)) as { context?: EvaluationContext };
          const evaluator = new FlagEvaluator(env.document);
          sendJson(res, 200, {
            revision: env.revision,
            results: evaluator.evaluateAll(body.context),
          });
          return;
        }

        const revisionsMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/revisions$/.exec(pathname);
        if (method === "GET" && revisionsMatch) {
          const envId = decodeURIComponent(revisionsMatch[1]);
          if (!(await requireAdminRole(req, res, "viewer", { environmentId: envId }))) return;
          const limit = Number(url.searchParams.get("limit") ?? "30");
          sendJson(res, 200, {
            revisions: await storage.listRevisions(envId, Number.isFinite(limit) ? limit : 30),
          });
          return;
        }

        const rollbackMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/rollback$/.exec(pathname);
        if (method === "POST" && rollbackMatch) {
          const envId = decodeURIComponent(rollbackMatch[1]);
          const auth = await requireAdminRole(req, res, "admin", { environmentId: envId });
          if (!auth) return;
          const existing = await storage.getEnvironment(envId);
          if (!existing) {
            sendJson(res, 404, { error: "Environment not found." });
            return;
          }
          if (!ensureDirectMutationAllowed(existing, res)) return;
          const body = (await readJsonBody(req)) as { revision?: string };
          if (!body.revision) {
            sendJson(res, 400, { error: "revision is required." });
            return;
          }
          const targetRev = await storage.getRevision(envId, body.revision);
          if (!targetRev) {
            sendJson(res, 404, { error: `Revision "${body.revision}" not found.` });
            return;
          }
          const updated = await storage.saveEnvironmentDocument(
            envId,
            targetRev.document,
            auth.actor,
            "document.rollback",
            body.revision
          );
          publishEnvironment(updated, {
            event: "environment.rolled_back",
            payload: { targetRevision: body.revision, actor: auth.actor },
          });
          sendJson(res, 200, { environment: updated });
          return;
        }

        const crsMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/change-requests$/.exec(pathname);
        if (crsMatch) {
          const envId = decodeURIComponent(crsMatch[1]);
          if (method === "GET") {
            if (!(await requireAdminRole(req, res, "viewer", { environmentId: envId }))) return;
            sendJson(res, 200, { changeRequests: await storage.listChangeRequests(envId) });
            return;
          }
          if (method === "POST") {
            const auth = await requireAdminRole(req, res, "editor", { environmentId: envId });
            if (!auth) return;
            const body = (await readJsonBody(req)) as {
              title?: string;
              document?: FlagsDocument;
            };
            if (!body.title || !body.document) {
              sendJson(res, 400, { error: "title and document are required." });
              return;
            }
            const validation = validateFlagsDocument(body.document);
            if (!validation.valid) {
              sendJson(res, 400, {
                error: "Invalid FlagsDocument.",
                issues: validation.issues,
              });
              return;
            }
            const cr = await storage.createChangeRequest({
              environmentId: envId,
              title: body.title,
              proposedDocument: body.document,
              createdBy: auth.actor,
            });
            void webhooks.dispatch(envId, "change_request.created", {
              changeRequestId: cr.id,
              title: cr.title,
              createdBy: cr.createdBy,
            });
            sendJson(res, 201, { changeRequest: cr });
            return;
          }
        }

        const crReviewMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/change-requests\/([^/]+)\/(approve|reject)$/.exec(
            pathname
          );
        if (method === "POST" && crReviewMatch) {
          const envId = decodeURIComponent(crReviewMatch[1]);
          const crId = decodeURIComponent(crReviewMatch[2]);
          const auth = await requireAdminRole(req, res, "admin", { environmentId: envId });
          if (!auth) return;
          const decision = crReviewMatch[3] === "approve" ? "approved" : "rejected";
          try {
            const result = await storage.reviewChangeRequest({
              environmentId: envId,
              changeRequestId: crId,
              decision,
              reviewedBy: auth.actor,
            });
            if (result.environment) {
              publishEnvironment(result.environment, {
                event: "change_request.approved",
                payload: { changeRequestId: crId, reviewedBy: auth.actor },
              });
            } else {
              void webhooks.dispatch(envId, "change_request.rejected", {
                changeRequestId: crId,
                reviewedBy: auth.actor,
              });
            }
            sendJson(res, 200, result);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes("4-eyes")) {
              sendJson(res, 403, { error: msg, code: "SELF_APPROVAL_FORBIDDEN" });
              return;
            }
            throw err;
          }
          return;
        }

        const webhooksListMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/webhooks$/.exec(pathname);
        if (webhooksListMatch) {
          const envId = decodeURIComponent(webhooksListMatch[1]);
          if (method === "GET") {
            if (!(await requireAdminRole(req, res, "viewer", { environmentId: envId }))) return;
            sendJson(res, 200, { webhooks: await storage.listWebhooks(envId) });
            return;
          }
          if (method === "POST") {
            const auth = await requireAdminRole(req, res, "admin", { environmentId: envId });
            if (!auth) return;
            const body = (await readJsonBody(req)) as {
              name?: string;
              url?: string;
              events?: string[];
              secret?: string;
            };
            if (!body.name || !body.url) {
              sendJson(res, 400, { error: "Webhook name and url are required." });
              return;
            }
            const webhook = await storage.createWebhook({
              environmentId: envId,
              name: body.name,
              url: body.url,
              events: body.events,
              secret: body.secret,
              actor: auth.actor,
            });
            sendJson(res, 201, { webhook });
            return;
          }
        }

        const webhookDeleteMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/webhooks\/([^/]+)$/.exec(pathname);
        if (method === "DELETE" && webhookDeleteMatch) {
          const envId = decodeURIComponent(webhookDeleteMatch[1]);
          const webhookId = decodeURIComponent(webhookDeleteMatch[2]);
          const auth = await requireAdminRole(req, res, "admin", { environmentId: envId });
          if (!auth) return;
          const deleted = await storage.deleteWebhook(envId, webhookId, auth.actor);
          sendJson(
            res,
            deleted ? 200 : 404,
            deleted ? { deleted: true } : { error: "Webhook not found." }
          );
          return;
        }

        const webhookTestMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/webhooks\/([^/]+)\/test$/.exec(pathname);
        if (method === "POST" && webhookTestMatch) {
          const envId = decodeURIComponent(webhookTestMatch[1]);
          const webhookId = decodeURIComponent(webhookTestMatch[2]);
          if (!(await requireAdminRole(req, res, "editor", { environmentId: envId }))) return;
          const delivery = await webhooks.sendTest(envId, webhookId);
          sendJson(res, 200, { delivery });
          return;
        }

        const webhookDeliveriesMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/webhooks\/([^/]+)\/deliveries$/.exec(
            pathname
          );
        if (method === "GET" && webhookDeliveriesMatch) {
          const envId = decodeURIComponent(webhookDeliveriesMatch[1]);
          const webhookId = decodeURIComponent(webhookDeliveriesMatch[2]);
          if (!(await requireAdminRole(req, res, "viewer", { environmentId: envId }))) return;
          const limit = Number(url.searchParams.get("limit") ?? "30");
          sendJson(res, 200, {
            deliveries: await storage.listWebhookDeliveries(
              webhookId,
              Number.isFinite(limit) ? limit : 30
            ),
          });
          return;
        }

        const schedulesRunDueMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/schedules\/run-due$/.exec(pathname);
        if (method === "POST" && schedulesRunDueMatch) {
          const envId = decodeURIComponent(schedulesRunDueMatch[1]);
          if (!(await requireAdminRole(req, res, "admin", { environmentId: envId }))) return;
          const body = (await readJsonBody(req)) as { now?: string };
          const executed = await runDueSchedules(body.now);
          sendJson(res, 200, { executed });
          return;
        }

        const schedulesMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/schedules$/.exec(pathname);
        if (schedulesMatch) {
          const envId = decodeURIComponent(schedulesMatch[1]);
          if (method === "GET") {
            if (!(await requireAdminRole(req, res, "viewer", { environmentId: envId }))) return;
            sendJson(res, 200, { schedules: await storage.listScheduledChanges(envId) });
            return;
          }
          if (method === "POST") {
            const auth = await requireAdminRole(req, res, "editor", { environmentId: envId });
            if (!auth) return;
            const body = (await readJsonBody(req)) as {
              title?: string;
              document?: FlagsDocument;
              proposedDocument?: FlagsDocument;
              executeAt?: string;
            };
            const doc = body.proposedDocument ?? body.document;
            if (!body.title || !doc || !body.executeAt) {
              sendJson(res, 400, { error: "title, document, and executeAt are required." });
              return;
            }
            const validation = validateFlagsDocument(doc);
            if (!validation.valid) {
              sendJson(res, 400, {
                error: "Invalid FlagsDocument.",
                issues: validation.issues,
              });
              return;
            }
            const schedule = await storage.createScheduledChange({
              environmentId: envId,
              title: body.title,
              proposedDocument: doc,
              executeAt: body.executeAt,
              createdBy: auth.actor,
            });
            sendJson(res, 201, { schedule });
            return;
          }
        }

        const scheduleDeleteMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/schedules\/([^/]+)$/.exec(pathname);
        if (method === "DELETE" && scheduleDeleteMatch) {
          const envId = decodeURIComponent(scheduleDeleteMatch[1]);
          const scheduleId = decodeURIComponent(scheduleDeleteMatch[2]);
          const auth = await requireAdminRole(req, res, "editor", { environmentId: envId });
          if (!auth) return;
          const cancelled = await storage.cancelScheduledChange(envId, scheduleId, auth.actor);
          sendJson(
            res,
            cancelled ? 200 : 404,
            cancelled ? { cancelled: true } : { error: "Pending schedule not found." }
          );
          return;
        }

        const promoteMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/promote$/.exec(pathname);
        if (method === "POST" && promoteMatch) {
          const sourceEnvId = decodeURIComponent(promoteMatch[1]);
          if (!(await requireAdminRole(req, res, "viewer", { environmentId: sourceEnvId }))) return;
          const body = (await readJsonBody(req)) as {
            targetEnvironmentId?: string;
            flagKeys?: string[];
            title?: string;
          };
          if (!body.targetEnvironmentId) {
            sendJson(res, 400, { error: "targetEnvironmentId is required." });
            return;
          }
          const auth = await requireAdminRole(req, res, "editor", {
            environmentId: body.targetEnvironmentId,
          });
          if (!auth) return;
          const sourceEnv = await storage.getEnvironment(sourceEnvId);
          const targetEnv = await storage.getEnvironment(body.targetEnvironmentId);
          if (!sourceEnv || !targetEnv) {
            sendJson(res, 404, { error: "Source or target environment not found." });
            return;
          }
          const keys =
            Array.isArray(body.flagKeys) && body.flagKeys.length > 0
              ? body.flagKeys
              : Object.keys(sourceEnv.document.flags);
          const nextFlags: Record<string, FlagDefinition> = { ...targetEnv.document.flags };
          const nextSegments: Record<string, Segment> = { ...(targetEnv.document.segments ?? {}) };
          for (const key of keys) {
            const srcFlag = sourceEnv.document.flags[key];
            if (!srcFlag) {
              sendJson(res, 400, { error: `Flag "${key}" not found in source environment.` });
              return;
            }
            nextFlags[key] = srcFlag;
            for (const rule of srcFlag.rules ?? []) {
              for (const segName of rule.segments ?? []) {
                const seg = sourceEnv.document.segments?.[segName];
                if (seg) {
                  nextSegments[segName] = seg;
                }
              }
            }
          }
          const proposedDoc: FlagsDocument = {
            ...targetEnv.document,
            segments: nextSegments,
            flags: nextFlags,
          };
          const validation = validateFlagsDocument(proposedDoc);
          if (!validation.valid) {
            sendJson(res, 400, {
              error: "Promoted document failed validation.",
              issues: validation.issues,
            });
            return;
          }
          if (targetEnv.requireApproval) {
            const cr = await storage.createChangeRequest({
              environmentId: targetEnv.id,
              title: body.title || `Promote ${keys.length} flag(s) from ${sourceEnv.key}`,
              proposedDocument: proposedDoc,
              createdBy: auth.actor,
            });
            void webhooks.dispatch(targetEnv.id, "change_request.created", {
              changeRequestId: cr.id,
              title: cr.title,
              sourceEnvironmentId: sourceEnv.id,
              createdBy: cr.createdBy,
            });
            sendJson(res, 201, { mode: "change_request", changeRequest: cr });
            return;
          }
          const updated = await storage.saveEnvironmentDocument(
            targetEnv.id,
            proposedDoc,
            auth.actor,
            "environment.promoted",
            sourceEnv.id
          );
          publishEnvironment(updated, {
            event: "environment.promoted",
            payload: { sourceEnvironmentId: sourceEnv.id, flagKeys: keys, actor: auth.actor },
          });
          sendJson(res, 200, { mode: "applied", environment: updated });
          return;
        }

        const telemetryMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/telemetry$/.exec(pathname);
        if (method === "GET" && telemetryMatch) {
          const envId = decodeURIComponent(telemetryMatch[1]);
          if (!(await requireAdminRole(req, res, "viewer", { environmentId: envId }))) return;
          const staleDays = Number(url.searchParams.get("staleDays") ?? "30");
          sendJson(res, 200, {
            telemetry: await storage.getTelemetry(
              envId,
              Number.isFinite(staleDays) ? staleDays : 30
            ),
          });
          return;
        }

        if (method === "GET" && pathname === "/api/v1/admin/audit/verify") {
          if (!(await requireAdminRole(req, res, "viewer"))) return;
          sendJson(res, 200, await storage.verifyAuditChain());
          return;
        }

        if (method === "GET" && pathname === "/api/v1/admin/audit") {
          const envParam = url.searchParams.get("environmentId") ?? undefined;
          if (!(await requireAdminRole(req, res, "viewer", { environmentId: envParam }))) return;
          const limitNum = Number(url.searchParams.get("limit") ?? "50");
          const beforeIdRaw = url.searchParams.get("beforeId");
          const beforeIdNum = beforeIdRaw ? Number(beforeIdRaw) : undefined;
          const entries = await storage.listAudit({
            environmentId: url.searchParams.get("environmentId") ?? undefined,
            actor: url.searchParams.get("actor") ?? undefined,
            action: url.searchParams.get("action") ?? undefined,
            target: url.searchParams.get("target") ?? undefined,
            from: url.searchParams.get("from") ?? undefined,
            to: url.searchParams.get("to") ?? undefined,
            beforeId:
              beforeIdNum !== undefined && Number.isFinite(beforeIdNum)
                ? beforeIdNum
                : undefined,
            limit: Number.isFinite(limitNum) ? limitNum : 50,
          });
          const format = url.searchParams.get("format") ?? "json";
          if (format === "csv") {
            res.writeHead(200, {
              "Content-Type": "text/csv; charset=utf-8",
              "Content-Disposition": 'attachment; filename="audit-log.csv"',
            });
            res.end(formatAuditCsv(entries));
            return;
          }
          if (format === "ndjson") {
            res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8" });
            res.end(entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : ""));
            return;
          }
          sendJson(res, 200, { entries });
          return;
        }
      }

      if (method === "GET" && tryServeStatic(pathname, res)) {
        recordedRoute = "/ui";
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Internal server error";
      if (!res.headersSent) {
        sendJson(res, 500, { error: message });
      }
    }
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  return {
    server,
    bus,
    metrics,
    listen(port = config.port ?? 8080, host = config.host ?? "0.0.0.0") {
      return new Promise((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(port, host, () => {
          server.removeListener("error", rejectListen);
          const addr = server.address();
          const actualPort = typeof addr === "object" && addr ? addr.port : port;
          const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;
          resolveListen({
            port: actualPort,
            url: `http://${displayHost}:${actualPort}`,
          });
        });
      });
    },
    async close() {
      if (scheduleTimer !== null) {
        clearInterval(scheduleTimer);
        scheduleTimer = null;
      }
      bus.close();
      if (unsubscribeStorage) {
        await unsubscribeStorage();
        unsubscribeStorage = null;
      }
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
      await storage.close();
    },
  };
}
