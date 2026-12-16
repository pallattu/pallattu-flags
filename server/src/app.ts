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
import type { StorageAdapter } from "./storage/interface.js";
import type {
  AdminRole,
  ApiKeyRecord,
  ApiKeyType,
  Environment,
  ServerConfig,
  TelemetryBatchItem,
} from "./types.js";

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
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("Access-Control-Expose-Headers", "ETag");
  };

  const tokenMap = new Map<string, AdminRole>();
  if (config.adminTokens) {
    for (const [token, role] of Object.entries(config.adminTokens)) {
      if (token && (role === "viewer" || role === "editor" || role === "admin")) {
        tokenMap.set(token, role);
      }
    }
  }
  if (config.adminToken) {
    tokenMap.set(config.adminToken, "admin");
  }

  const oidcVerifier = config.oidc ? new OidcVerifier(config.oidc) : null;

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

  const publishEnvironment = (env: Environment): void => {
    bus.publish(env);
    writeSnapshot(env);
  };

  const requireAdminRole = async (
    req: IncomingMessage,
    res: ServerResponse,
    minRole: AdminRole
  ): Promise<{ role: AdminRole; actor: string; authMode: "dev" | "token" | "oidc" } | null> => {
    if (tokenMap.size === 0 && !oidcVerifier) {
      return { role: "admin", actor: "local-dev", authMode: "dev" };
    }
    const token = extractBearerToken(req);
    if (!token) {
      sendJson(res, 401, { error: "Unauthorized" });
      return null;
    }

    const staticRole = tokenMap.get(token);
    if (staticRole) {
      if (ROLE_RANK[staticRole] < ROLE_RANK[minRole]) {
        sendJson(res, 403, { error: `Requires ${minRole} role (current: ${staticRole}).` });
        return null;
      }
      return { role: staticRole, actor: staticRole, authMode: "token" };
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

      // Admin API
      if (pathname.startsWith("/api/v1/admin/")) {
        recordedRoute = "/api/v1/admin";

        if (method === "GET" && pathname === "/api/v1/admin/whoami") {
          const auth = await requireAdminRole(req, res, "viewer");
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
            if (!(await requireAdminRole(req, res, "viewer"))) return;
            sendJson(res, 200, {
              environments: await storage.listEnvironments(projectId),
            });
            return;
          }
          if (method === "POST") {
            if (!(await requireAdminRole(req, res, "admin"))) return;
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

        const envDocMatch = /^\/api\/v1\/admin\/environments\/([^/]+)\/document$/.exec(
          pathname
        );
        if (envDocMatch) {
          const envId = decodeURIComponent(envDocMatch[1]);
          if (method === "GET") {
            if (!(await requireAdminRole(req, res, "viewer"))) return;
            const env = await storage.getEnvironment(envId);
            if (!env) {
              sendJson(res, 404, { error: "Environment not found." });
              return;
            }
            sendJson(res, 200, { environment: env });
            return;
          }
          if (method === "PUT") {
            const auth = await requireAdminRole(req, res, "admin");
            if (!auth) return;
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
            publishEnvironment(updated);
            sendJson(res, 200, { environment: updated });
            return;
          }
        }

        const flagUpsertMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/flags\/([^/]+)$/.exec(pathname);
        if (flagUpsertMatch) {
          const auth = await requireAdminRole(req, res, "editor");
          if (!auth) return;
          const envId = decodeURIComponent(flagUpsertMatch[1]);
          const flagKey = decodeURIComponent(flagUpsertMatch[2]);
          const env = await storage.getEnvironment(envId);
          if (!env) {
            sendJson(res, 404, { error: "Environment not found." });
            return;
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
            publishEnvironment(updated);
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
            publishEnvironment(updated);
            sendJson(res, 200, { environment: updated });
            return;
          }
        }

        const segMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/segments\/([^/]+)$/.exec(pathname);
        if (segMatch) {
          const auth = await requireAdminRole(req, res, "editor");
          if (!auth) return;
          const envId = decodeURIComponent(segMatch[1]);
          const segKey = decodeURIComponent(segMatch[2]);
          const env = await storage.getEnvironment(envId);
          if (!env) {
            sendJson(res, 404, { error: "Environment not found." });
            return;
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
            publishEnvironment(updated);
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
            publishEnvironment(updated);
            sendJson(res, 200, { environment: updated });
            return;
          }
        }

        const keysMatch = /^\/api\/v1\/admin\/environments\/([^/]+)\/keys$/.exec(
          pathname
        );
        if (keysMatch) {
          const auth = await requireAdminRole(req, res, "admin");
          if (!auth) return;
          const envId = decodeURIComponent(keysMatch[1]);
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
          const auth = await requireAdminRole(req, res, "admin");
          if (!auth) return;
          const envId = decodeURIComponent(keyDeleteMatch[1]);
          const keyId = decodeURIComponent(keyDeleteMatch[2]);
          const revoked = await storage.revokeApiKey(envId, keyId, auth.actor);
          sendJson(res, revoked ? 200 : 404, { revoked });
          return;
        }

        const evalPlaygroundMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/evaluate$/.exec(pathname);
        if (method === "POST" && evalPlaygroundMatch) {
          if (!(await requireAdminRole(req, res, "viewer"))) return;
          const envId = decodeURIComponent(evalPlaygroundMatch[1]);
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
          if (!(await requireAdminRole(req, res, "viewer"))) return;
          const envId = decodeURIComponent(revisionsMatch[1]);
          const limit = Number(url.searchParams.get("limit") ?? "30");
          sendJson(res, 200, {
            revisions: await storage.listRevisions(envId, Number.isFinite(limit) ? limit : 30),
          });
          return;
        }

        const rollbackMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/rollback$/.exec(pathname);
        if (method === "POST" && rollbackMatch) {
          const auth = await requireAdminRole(req, res, "admin");
          if (!auth) return;
          const envId = decodeURIComponent(rollbackMatch[1]);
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
          publishEnvironment(updated);
          sendJson(res, 200, { environment: updated });
          return;
        }

        const crsMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/change-requests$/.exec(pathname);
        if (crsMatch) {
          const envId = decodeURIComponent(crsMatch[1]);
          if (method === "GET") {
            if (!(await requireAdminRole(req, res, "viewer"))) return;
            sendJson(res, 200, { changeRequests: await storage.listChangeRequests(envId) });
            return;
          }
          if (method === "POST") {
            const auth = await requireAdminRole(req, res, "editor");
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
            sendJson(res, 201, { changeRequest: cr });
            return;
          }
        }

        const crReviewMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/change-requests\/([^/]+)\/(approve|reject)$/.exec(
            pathname
          );
        if (method === "POST" && crReviewMatch) {
          const auth = await requireAdminRole(req, res, "admin");
          if (!auth) return;
          const envId = decodeURIComponent(crReviewMatch[1]);
          const crId = decodeURIComponent(crReviewMatch[2]);
          const decision = crReviewMatch[3] === "approve" ? "approved" : "rejected";
          const result = await storage.reviewChangeRequest({
            environmentId: envId,
            changeRequestId: crId,
            decision,
            reviewedBy: auth.actor,
          });
          if (result.environment) {
            publishEnvironment(result.environment);
          }
          sendJson(res, 200, result);
          return;
        }

        const telemetryMatch =
          /^\/api\/v1\/admin\/environments\/([^/]+)\/telemetry$/.exec(pathname);
        if (method === "GET" && telemetryMatch) {
          if (!(await requireAdminRole(req, res, "viewer"))) return;
          const envId = decodeURIComponent(telemetryMatch[1]);
          const staleDays = Number(url.searchParams.get("staleDays") ?? "30");
          sendJson(res, 200, {
            telemetry: await storage.getTelemetry(
              envId,
              Number.isFinite(staleDays) ? staleDays : 30
            ),
          });
          return;
        }

        if (method === "GET" && pathname === "/api/v1/admin/audit") {
          if (!(await requireAdminRole(req, res, "viewer"))) return;
          const envId = url.searchParams.get("environmentId") ?? undefined;
          const limit = Number(url.searchParams.get("limit") ?? "50");
          sendJson(res, 200, {
            entries: await storage.listAudit(envId, Number.isFinite(limit) ? limit : 50),
          });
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
