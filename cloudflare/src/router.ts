import {
  FlagEvaluator,
  validateFlagsDocument,
  type EvaluationContext,
  type FlagDefinition,
  type FlagsDocument,
  type Segment,
} from "@pallattu/flags";
import { verifyCloudflareAccessJwt } from "./access.js";
import { sha256Hex, timingSafeEqualStrings } from "./crypto.js";
import { D1Storage } from "./d1-storage.js";
import { formatAuditCsv } from "./helpers.js";
import type {
  AdminRole,
  ApiKeyRecord,
  ApiKeyType,
  Environment,
  ScopedAdminGrant,
  TelemetryBatchItem,
  WorkerEnv,
} from "./types.js";
import { WorkerWebhookDispatcher } from "./webhooks.js";

const ROLE_RANK: Record<AdminRole, number> = {
  viewer: 1,
  editor: 2,
  admin: 3,
};

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface RouterOptions {
  fetchFn?: typeof globalThis.fetch;
  webhookRetryDelayMs?: number;
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey && xApiKey.trim().length > 0) {
    return xApiKey.trim();
  }
  return null;
}

async function readJsonBody(request: Request): Promise<unknown> {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) {
    throw new Error("Request payload exceeds 2 MB limit.");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }
  return JSON.parse(trimmed) as unknown;
}

function parseEtagMatch(request: Request, currentEtag: string): boolean {
  const raw = request.headers.get("if-none-match");
  if (!raw) {
    return false;
  }
  const normalized = raw.replace(/^W\//, "").replace(/^"|"$/g, "").trim();
  return normalized === currentEtag;
}

async function computeOfrepEtag(
  revision: string,
  context: EvaluationContext | undefined
): Promise<string> {
  const hash = (await sha256Hex(`${revision}:${JSON.stringify(context ?? {})}`)).slice(0, 16);
  return `${revision}-${hash}`;
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildCorsHeaders(request: Request, env: WorkerEnv): Record<string, string> {
  const configured = (env.CORS_ORIGINS ?? "*").trim() || "*";
  const headers: Record<string, string> = {
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, If-None-Match, X-API-Key, Cf-Access-Jwt-Assertion",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Expose-Headers": "ETag",
  };

  if (configured === "*") {
    headers["Access-Control-Allow-Origin"] = "*";
    return headers;
  }

  headers.Vary = "Origin";
  const requestOrigin = request.headers.get("origin");
  if (requestOrigin) {
    const allowed = parseCsvList(configured);
    if (allowed.includes(requestOrigin)) {
      headers["Access-Control-Allow-Origin"] = requestOrigin;
    }
  }
  return headers;
}

function applyCors(response: Response, request: Request, env: WorkerEnv): Response {
  const corsHeaders = buildCorsHeaders(request, env);
  const nextHeaders = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders)) {
    nextHeaders.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: nextHeaders,
  });
}

function isValidRole(r: unknown): r is AdminRole {
  return r === "viewer" || r === "editor" || r === "admin";
}

function buildTokenGrants(env: WorkerEnv): Array<{ token: string; grant: ScopedAdminGrant }> {
  const entries: Array<{ token: string; grant: ScopedAdminGrant }> = [];
  if (env.ADMIN_TOKENS) {
    try {
      const parsed = JSON.parse(env.ADMIN_TOKENS) as Record<string, unknown>;
      for (const [token, grant] of Object.entries(parsed)) {
        if (!token) continue;
        if (isValidRole(grant)) {
          entries.push({ token, grant: { role: grant } });
        } else if (grant && typeof grant === "object" && isValidRole((grant as ScopedAdminGrant).role)) {
          entries.push({ token, grant: grant as ScopedAdminGrant });
        }
      }
    } catch {
      console.error(JSON.stringify({ message: "Ignoring invalid ADMIN_TOKENS JSON" }));
    }
  }
  if (env.ADMIN_TOKEN) {
    entries.push({ token: env.ADMIN_TOKEN, grant: { role: "admin" } });
  }
  return entries;
}

async function resolveScopedGrantRole(
  storage: D1Storage,
  grant: ScopedAdminGrant,
  scope?: { projectId?: string; environmentId?: string }
): Promise<AdminRole> {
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
}

async function ensureSchemaAndBootstrap(storage: D1Storage): Promise<void> {
  try {
    const existing = await storage.listProjects();
    if (existing.length === 0) {
      await storage.ensureBootstrap();
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("no such table")) {
      await storage.init();
      await storage.ensureBootstrap();
      return;
    }
    throw err;
  }
}

export async function handleWorkerScheduled(
  controller: ScheduledController,
  env: WorkerEnv,
  ctx: ExecutionContext,
  options: RouterOptions = {}
): Promise<void> {
  const storage = new D1Storage(env.DB, env.FLAGS_KV);
  const webhooks = new WorkerWebhookDispatcher(
    storage,
    options.webhookRetryDelayMs ?? 250,
    options.fetchFn
  );
  const nowIso = new Date(controller.scheduledTime || Date.now()).toISOString();

  try {
    const executed = await storage.executeDueScheduledChanges(nowIso);
    for (const item of executed) {
      if (item.environment) {
        const dispatchPromise = webhooks.dispatch(item.environment.id, "schedule.executed", {
          revision: item.environment.revision,
          scheduleId: item.schedule.id,
          title: item.schedule.title,
        });
        ctx.waitUntil(dispatchPromise);
      }
    }
    console.log(
      JSON.stringify({
        message: "scheduled check completed",
        nowIso,
        executedCount: executed.length,
      })
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ message: "scheduled execution failed", error: message }));
  }
}

export async function handleWorkerFetch(
  request: Request,
  env: WorkerEnv,
  ctx: ExecutionContext,
  options: RouterOptions = {}
): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const method = request.method.toUpperCase();
  const useCors = pathname.startsWith("/ofrep/") || pathname.startsWith("/api/");

  const wrap = (response: Response): Response =>
    useCors ? applyCors(response, request, env) : response;

  if (useCors && method === "OPTIONS") {
    return wrap(new Response(null, { status: 204 }));
  }

  const storage = new D1Storage(env.DB, env.FLAGS_KV);
  const webhooks = new WorkerWebhookDispatcher(
    storage,
    options.webhookRetryDelayMs ?? 250,
    options.fetchFn
  );
  const tokenGrants = buildTokenGrants(env);
  const accessConfigured = Boolean(
    env.CF_ACCESS_TEAM_DOMAIN?.trim() && env.CF_ACCESS_AUD?.trim()
  );

  const requireAdminRole = async (
    minRole: AdminRole,
    scope?: { projectId?: string; environmentId?: string }
  ): Promise<
    | {
        ok: true;
        auth: {
          role: AdminRole;
          actor: string;
          authMode: "dev" | "token" | "cloudflare-access";
          scopes?: { projects?: Record<string, AdminRole>; environments?: Record<string, AdminRole> };
        };
      }
    | { ok: false; response: Response }
  > => {
    if (tokenGrants.length === 0 && !accessConfigured) {
      return {
        ok: true,
        auth: { role: "admin", actor: "local-dev", authMode: "dev" },
      };
    }

    const accessJwt = request.headers.get("cf-access-jwt-assertion");
    if (accessConfigured && accessJwt) {
      try {
        const defaultRoleRaw = env.CF_ACCESS_DEFAULT_ROLE?.trim();
        const defaultRole: AdminRole = isValidRole(defaultRoleRaw) ? defaultRoleRaw : "admin";
        const verified = await verifyCloudflareAccessJwt(
          accessJwt,
          {
            teamDomain: env.CF_ACCESS_TEAM_DOMAIN!.trim(),
            aud: env.CF_ACCESS_AUD!.trim(),
            defaultRole,
            adminEmails: parseCsvList(env.CF_ACCESS_ADMIN_EMAILS),
            editorEmails: parseCsvList(env.CF_ACCESS_EDITOR_EMAILS),
          },
          options.fetchFn
        );
        if (ROLE_RANK[verified.role] < ROLE_RANK[minRole]) {
          return {
            ok: false,
            response: jsonResponse(
              { error: `Requires ${minRole} role (current: ${verified.role}).` },
              403
            ),
          };
        }
        return {
          ok: true,
          auth: {
            role: verified.role,
            actor: verified.actor,
            authMode: "cloudflare-access",
          },
        };
      } catch {
        return { ok: false, response: jsonResponse({ error: "Unauthorized" }, 401) };
      }
    }

    const token = extractBearerToken(request);
    if (!token) {
      return { ok: false, response: jsonResponse({ error: "Unauthorized" }, 401) };
    }

    let matchedGrant: ScopedAdminGrant | null = null;
    for (const candidate of tokenGrants) {
      if (await timingSafeEqualStrings(token, candidate.token)) {
        matchedGrant = candidate.grant;
        break;
      }
    }

    if (!matchedGrant) {
      return { ok: false, response: jsonResponse({ error: "Unauthorized" }, 401) };
    }

    const effectiveRole = await resolveScopedGrantRole(storage, matchedGrant, scope);
    if (ROLE_RANK[effectiveRole] < ROLE_RANK[minRole]) {
      return {
        ok: false,
        response: jsonResponse(
          { error: `Requires ${minRole} role (current: ${effectiveRole}).` },
          403
        ),
      };
    }

    return {
      ok: true,
      auth: {
        role: effectiveRole,
        actor: matchedGrant.role,
        authMode: "token",
        ...(matchedGrant.projects || matchedGrant.environments
          ? {
              scopes: {
                ...(matchedGrant.projects ? { projects: matchedGrant.projects } : {}),
                ...(matchedGrant.environments
                  ? { environments: matchedGrant.environments }
                  : {}),
              },
            }
          : {}),
      },
    };
  };

  const authenticateApiKey = async (
    allowedTypes: ApiKeyType[]
  ): Promise<
    | { ok: true; key: ApiKeyRecord; environment: Environment; cacheStatus: "HIT" | "MISS" | "BYPASS" }
    | { ok: false; response: Response }
  > => {
    const token = extractBearerToken(request);
    if (!token) {
      return { ok: false, response: jsonResponse({ error: "Missing API key." }, 401) };
    }
    const record = await storage.resolveApiKey(token);
    if (!record || !allowedTypes.includes(record.type)) {
      return {
        ok: false,
        response: jsonResponse({ error: "Invalid or unauthorized API key." }, 403),
      };
    }
    const { environment, cacheStatus } = await storage.getEnvironmentCached(record.environmentId);
    if (!environment) {
      return { ok: false, response: jsonResponse({ error: "Environment not found." }, 404) };
    }
    return { ok: true, key: record, environment, cacheStatus };
  };

  const publishEnvironment = (
    updated: Environment,
    webhookEvent?: { event: string; payload: Record<string, unknown> }
  ): void => {
    if (webhookEvent) {
      ctx.waitUntil(
        webhooks.dispatch(updated.id, webhookEvent.event, {
          revision: updated.revision,
          ...webhookEvent.payload,
        })
      );
    }
  };

  try {
    if (method === "GET" && pathname === "/healthz") {
      return wrap(jsonResponse({ status: "ok", runtime: "cloudflare-workers" }));
    }

    if (method === "GET" && pathname === "/readyz") {
      const ok = await storage.ping();
      return wrap(jsonResponse({ status: ok ? "ready" : "unavailable" }, ok ? 200 : 503));
    }

    if (method === "GET" && pathname === "/api/v1/sync/flags") {
      const auth = await authenticateApiKey(["server"]);
      if (!auth.ok) return wrap(auth.response);
      const { environment, cacheStatus } = auth;
      if (parseEtagMatch(request, environment.revision)) {
        return wrap(
          new Response(null, {
            status: 304,
            headers: {
              ETag: `"${environment.revision}"`,
              "X-Flags-Edge-Cache": cacheStatus,
            },
          })
        );
      }
      return wrap(
        jsonResponse(environment.document, 200, {
          ETag: `"${environment.revision}"`,
          "Cache-Control": "no-cache",
          "X-Flags-Edge-Cache": cacheStatus,
        })
      );
    }

    if (method === "GET" && pathname === "/api/v1/sync/stream") {
      const auth = await authenticateApiKey(["server"]);
      if (!auth.ok) return wrap(auth.response);
      return wrap(
        jsonResponse(
          {
            error:
              "SSE streaming is disabled on the D1 free-tier Worker. Configure syncMode: 'polling' (JS) or sync-mode: POLLING (Spring Boot) to sync via GET /api/v1/sync/flags with ETag.",
            code: "STREAM_UNAVAILABLE_USE_POLLING",
          },
          501
        )
      );
    }

    if (method === "POST" && pathname === "/api/v1/sync/telemetry") {
      const auth = await authenticateApiKey(["server"]);
      if (!auth.ok) return wrap(auth.response);
      const body = (await readJsonBody(request)) as { evaluations?: TelemetryBatchItem[] };
      if (!Array.isArray(body.evaluations)) {
        return wrap(jsonResponse({ error: "evaluations array is required." }, 400));
      }
      await storage.recordEvaluations(auth.environment.id, body.evaluations);
      return wrap(jsonResponse({ accepted: body.evaluations.length }, 202));
    }

    if (method === "POST" && pathname === "/ofrep/v1/evaluate/flags") {
      const auth = await authenticateApiKey(["client", "server"]);
      if (!auth.ok) return wrap(auth.response);
      let body: { context?: EvaluationContext };
      try {
        body = (await readJsonBody(request)) as { context?: EvaluationContext };
      } catch {
        return wrap(
          jsonResponse({ errorCode: "PARSE_ERROR", errorDetails: "Invalid JSON body." }, 400)
        );
      }

      const etag = await computeOfrepEtag(auth.environment.revision, body.context);
      if (parseEtagMatch(request, etag)) {
        return wrap(
          new Response(null, {
            status: 304,
            headers: {
              ETag: `"${etag}"`,
              "X-Flags-Edge-Cache": auth.cacheStatus,
            },
          })
        );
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

      ctx.waitUntil(
        storage.recordEvaluations(
          auth.environment.id,
          flags.map((f) => ({ flagKey: f.key, variant: f.variant ?? "none", count: 1 }))
        )
      );

      return wrap(
        jsonResponse(
          { flags },
          200,
          {
            ETag: `"${etag}"`,
            "Cache-Control": "no-cache",
            "X-Flags-Edge-Cache": auth.cacheStatus,
          }
        )
      );
    }

    const ofrepSingleMatch = /^\/ofrep\/v1\/evaluate\/flags\/([^/]+)$/.exec(pathname);
    if (method === "POST" && ofrepSingleMatch) {
      const auth = await authenticateApiKey(["client", "server"]);
      if (!auth.ok) return wrap(auth.response);
      const flagKey = decodeURIComponent(ofrepSingleMatch[1]);
      let body: { context?: EvaluationContext };
      try {
        body = (await readJsonBody(request)) as { context?: EvaluationContext };
      } catch {
        return wrap(
          jsonResponse({ errorCode: "PARSE_ERROR", errorDetails: "Invalid JSON body." }, 400)
        );
      }

      const doc = auth.environment.document;
      if (!doc.flags[flagKey]) {
        return wrap(
          jsonResponse(
            {
              key: flagKey,
              errorCode: "FLAG_NOT_FOUND",
              errorDetails: `Flag "${flagKey}" not found.`,
            },
            404
          )
        );
      }

      const evaluator = new FlagEvaluator(doc);
      const d = evaluator.evaluateAll(body.context)[flagKey];
      ctx.waitUntil(
        storage.recordEvaluations(auth.environment.id, [
          { flagKey: d.flagKey, variant: d.variant ?? "none", count: 1 },
        ])
      );

      return wrap(
        jsonResponse({
          key: d.flagKey,
          value: d.value,
          variant: d.variant,
          reason: d.reason,
          ...(d.flagMetadata ? { metadata: d.flagMetadata } : {}),
        })
      );
    }

    if (method === "GET" && pathname === "/ofrep/v1/stream") {
      const auth = await authenticateApiKey(["client", "server"]);
      if (!auth.ok) return wrap(auth.response);
      return wrap(
        jsonResponse(
          {
            error: "OFREP SSE streaming is disabled on the D1 free-tier Worker. Use polling.",
            code: "STREAM_UNAVAILABLE_USE_POLLING",
          },
          501
        )
      );
    }

    if (method === "GET" && pathname === "/api/v1/auth/config") {
      return wrap(
        jsonResponse({
          ssoEnabled: false,
          accessEnabled: accessConfigured,
        })
      );
    }

    if (pathname.startsWith("/api/v1/admin/")) {
      if (method === "GET" && pathname === "/api/v1/admin/whoami") {
        const res = await requireAdminRole("viewer", {
          projectId: url.searchParams.get("projectId") ?? undefined,
          environmentId: url.searchParams.get("environmentId") ?? undefined,
        });
        if (!res.ok) return wrap(res.response);
        await ensureSchemaAndBootstrap(storage);
        return wrap(jsonResponse(res.auth));
      }

      if (method === "GET" && pathname === "/api/v1/admin/projects") {
        const res = await requireAdminRole("viewer");
        if (!res.ok) return wrap(res.response);
        await ensureSchemaAndBootstrap(storage);
        return wrap(jsonResponse({ projects: await storage.listProjects() }));
      }

      if (method === "POST" && pathname === "/api/v1/admin/projects") {
        const res = await requireAdminRole("admin");
        if (!res.ok) return wrap(res.response);
        const body = (await readJsonBody(request)) as {
          id?: string;
          name?: string;
          description?: string;
        };
        if (!body.name || typeof body.name !== "string") {
          return wrap(jsonResponse({ error: "Project name is required." }, 400));
        }
        const project = await storage.createProject({
          id: body.id,
          name: body.name,
          description: body.description,
        });
        return wrap(jsonResponse({ project }, 201));
      }

      const projEnvsMatch = /^\/api\/v1\/admin\/projects\/([^/]+)\/environments$/.exec(pathname);
      if (projEnvsMatch) {
        const projectId = decodeURIComponent(projEnvsMatch[1]);
        if (method === "GET") {
          const res = await requireAdminRole("viewer", { projectId });
          if (!res.ok) return wrap(res.response);
          return wrap(jsonResponse({ environments: await storage.listEnvironments(projectId) }));
        }
        if (method === "POST") {
          const res = await requireAdminRole("admin", { projectId });
          if (!res.ok) return wrap(res.response);
          const body = (await readJsonBody(request)) as {
            id?: string;
            key?: string;
            name?: string;
          };
          if (!body.key || !body.name) {
            return wrap(jsonResponse({ error: "Environment key and name are required." }, 400));
          }
          const environment = await storage.createEnvironment({
            id: body.id,
            projectId,
            key: body.key,
            name: body.name,
          });
          return wrap(jsonResponse({ environment }, 201));
        }
      }

      const envSettingsMatch = /^\/api\/v1\/admin\/environments\/([^/]+)\/settings$/.exec(
        pathname
      );
      if (method === "PATCH" && envSettingsMatch) {
        const envId = decodeURIComponent(envSettingsMatch[1]);
        const res = await requireAdminRole("admin", { environmentId: envId });
        if (!res.ok) return wrap(res.response);
        const body = (await readJsonBody(request)) as { requireApproval?: unknown };
        if (typeof body.requireApproval !== "boolean") {
          return wrap(jsonResponse({ error: "requireApproval boolean is required." }, 400));
        }
        const updated = await storage.updateEnvironmentSettings(
          envId,
          { requireApproval: body.requireApproval },
          res.auth.actor
        );
        return wrap(jsonResponse({ environment: updated }));
      }

      const envDocMatch = /^\/api\/v1\/admin\/environments\/([^/]+)\/document$/.exec(pathname);
      if (envDocMatch) {
        const envId = decodeURIComponent(envDocMatch[1]);
        if (method === "GET") {
          const res = await requireAdminRole("viewer", { environmentId: envId });
          if (!res.ok) return wrap(res.response);
          const envObj = await storage.getEnvironment(envId);
          if (!envObj) {
            return wrap(jsonResponse({ error: "Environment not found." }, 404));
          }
          return wrap(jsonResponse({ environment: envObj }));
        }
        if (method === "PUT") {
          const res = await requireAdminRole("admin", { environmentId: envId });
          if (!res.ok) return wrap(res.response);
          const existing = await storage.getEnvironment(envId);
          if (!existing) {
            return wrap(jsonResponse({ error: "Environment not found." }, 404));
          }
          if (existing.requireApproval) {
            return wrap(
              jsonResponse(
                { error: "Environment requires change request approval.", code: "APPROVAL_REQUIRED" },
                409
              )
            );
          }
          const body = (await readJsonBody(request)) as FlagsDocument;
          const validation = validateFlagsDocument(body);
          if (!validation.valid) {
            return wrap(
              jsonResponse({ error: "Invalid FlagsDocument.", issues: validation.issues }, 400)
            );
          }
          const updated = await storage.saveEnvironmentDocument(
            envId,
            body,
            res.auth.actor,
            "document.replace",
            envId
          );
          publishEnvironment(updated, {
            event: "document.updated",
            payload: { actor: res.auth.actor },
          });
          return wrap(jsonResponse({ environment: updated }));
        }
      }

      const flagUpsertMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/flags\/([^/]+)$/.exec(pathname);
      if (flagUpsertMatch) {
        const envId = decodeURIComponent(flagUpsertMatch[1]);
        const flagKey = decodeURIComponent(flagUpsertMatch[2]);
        const res = await requireAdminRole("editor", { environmentId: envId });
        if (!res.ok) return wrap(res.response);
        const envObj = await storage.getEnvironment(envId);
        if (!envObj) {
          return wrap(jsonResponse({ error: "Environment not found." }, 404));
        }
        if ((method === "PUT" || method === "DELETE") && envObj.requireApproval) {
          return wrap(
            jsonResponse(
              { error: "Environment requires change request approval.", code: "APPROVAL_REQUIRED" },
              409
            )
          );
        }

        if (method === "PUT") {
          const flagDef = (await readJsonBody(request)) as FlagDefinition;
          const nextDoc: FlagsDocument = {
            ...envObj.document,
            flags: {
              ...envObj.document.flags,
              [flagKey]: flagDef,
            },
          };
          const validation = validateFlagsDocument(nextDoc);
          if (!validation.valid) {
            return wrap(
              jsonResponse({ error: "Invalid flag definition.", issues: validation.issues }, 400)
            );
          }
          const updated = await storage.saveEnvironmentDocument(
            envId,
            nextDoc,
            res.auth.actor,
            "flag.upsert",
            flagKey
          );
          publishEnvironment(updated, {
            event: "flag.upserted",
            payload: { flagKey, actor: res.auth.actor },
          });
          return wrap(jsonResponse({ environment: updated }));
        }

        if (method === "DELETE") {
          const nextFlags = { ...envObj.document.flags };
          delete nextFlags[flagKey];
          const updated = await storage.saveEnvironmentDocument(
            envId,
            { ...envObj.document, flags: nextFlags },
            res.auth.actor,
            "flag.delete",
            flagKey
          );
          publishEnvironment(updated, {
            event: "flag.deleted",
            payload: { flagKey, actor: res.auth.actor },
          });
          return wrap(jsonResponse({ environment: updated }));
        }
      }

      const segMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/segments\/([^/]+)$/.exec(pathname);
      if (segMatch) {
        const envId = decodeURIComponent(segMatch[1]);
        const segKey = decodeURIComponent(segMatch[2]);
        const res = await requireAdminRole("editor", { environmentId: envId });
        if (!res.ok) return wrap(res.response);
        const envObj = await storage.getEnvironment(envId);
        if (!envObj) {
          return wrap(jsonResponse({ error: "Environment not found." }, 404));
        }
        if ((method === "PUT" || method === "DELETE") && envObj.requireApproval) {
          return wrap(
            jsonResponse(
              { error: "Environment requires change request approval.", code: "APPROVAL_REQUIRED" },
              409
            )
          );
        }

        if (method === "PUT") {
          const segment = (await readJsonBody(request)) as Segment;
          const nextDoc: FlagsDocument = {
            ...envObj.document,
            segments: {
              ...(envObj.document.segments ?? {}),
              [segKey]: segment,
            },
          };
          const validation = validateFlagsDocument(nextDoc);
          if (!validation.valid) {
            return wrap(
              jsonResponse(
                { error: "Invalid segment definition.", issues: validation.issues },
                400
              )
            );
          }
          const updated = await storage.saveEnvironmentDocument(
            envId,
            nextDoc,
            res.auth.actor,
            "segment.upsert",
            segKey
          );
          publishEnvironment(updated, {
            event: "segment.upserted",
            payload: { segmentKey: segKey, actor: res.auth.actor },
          });
          return wrap(jsonResponse({ environment: updated }));
        }

        if (method === "DELETE") {
          const nextSegments = { ...(envObj.document.segments ?? {}) };
          delete nextSegments[segKey];
          const nextDoc: FlagsDocument = {
            ...envObj.document,
            segments: nextSegments,
          };
          const validation = validateFlagsDocument(nextDoc);
          if (!validation.valid) {
            return wrap(
              jsonResponse(
                {
                  error: "Segment is still referenced by one or more flags.",
                  issues: validation.issues,
                },
                400
              )
            );
          }
          const updated = await storage.saveEnvironmentDocument(
            envId,
            nextDoc,
            res.auth.actor,
            "segment.delete",
            segKey
          );
          publishEnvironment(updated, {
            event: "segment.deleted",
            payload: { segmentKey: segKey, actor: res.auth.actor },
          });
          return wrap(jsonResponse({ environment: updated }));
        }
      }

      const keysMatch = /^\/api\/v1\/admin\/environments\/([^/]+)\/keys$/.exec(pathname);
      if (keysMatch) {
        const envId = decodeURIComponent(keysMatch[1]);
        const res = await requireAdminRole("admin", { environmentId: envId });
        if (!res.ok) return wrap(res.response);
        if (method === "GET") {
          return wrap(jsonResponse({ keys: await storage.listApiKeys(envId) }));
        }
        if (method === "POST") {
          const body = (await readJsonBody(request)) as {
            name?: string;
            type?: ApiKeyType;
          };
          if (!body.name || (body.type !== "server" && body.type !== "client")) {
            return wrap(
              jsonResponse({ error: 'name and type ("server" | "client") are required.' }, 400)
            );
          }
          const created = await storage.createApiKey({
            environmentId: envId,
            name: body.name,
            type: body.type,
            actor: res.auth.actor,
          });
          return wrap(jsonResponse({ key: created }, 201));
        }
      }

      const keyDeleteMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/keys\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && keyDeleteMatch) {
        const envId = decodeURIComponent(keyDeleteMatch[1]);
        const keyId = decodeURIComponent(keyDeleteMatch[2]);
        const res = await requireAdminRole("admin", { environmentId: envId });
        if (!res.ok) return wrap(res.response);
        const revoked = await storage.revokeApiKey(envId, keyId, res.auth.actor);
        return wrap(jsonResponse({ revoked }, revoked ? 200 : 404));
      }

      const evalPlaygroundMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/evaluate$/.exec(pathname);
      if (method === "POST" && evalPlaygroundMatch) {
        const envId = decodeURIComponent(evalPlaygroundMatch[1]);
        const res = await requireAdminRole("viewer", { environmentId: envId });
        if (!res.ok) return wrap(res.response);
        const envObj = await storage.getEnvironment(envId);
        if (!envObj) {
          return wrap(jsonResponse({ error: "Environment not found." }, 404));
        }
        const body = (await readJsonBody(request)) as { context?: EvaluationContext };
        const evaluator = new FlagEvaluator(envObj.document);
        return wrap(
          jsonResponse({
            revision: envObj.revision,
            results: evaluator.evaluateAll(body.context),
          })
        );
      }

      const revisionsMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/revisions$/.exec(pathname);
      if (method === "GET" && revisionsMatch) {
        const envId = decodeURIComponent(revisionsMatch[1]);
        const res = await requireAdminRole("viewer", { environmentId: envId });
        if (!res.ok) return wrap(res.response);
        const limit = Number(url.searchParams.get("limit") ?? "30");
        return wrap(
          jsonResponse({
            revisions: await storage.listRevisions(envId, Number.isFinite(limit) ? limit : 30),
          })
        );
      }

      const rollbackMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/rollback$/.exec(pathname);
      if (method === "POST" && rollbackMatch) {
        const envId = decodeURIComponent(rollbackMatch[1]);
        const res = await requireAdminRole("admin", { environmentId: envId });
        if (!res.ok) return wrap(res.response);
        const existing = await storage.getEnvironment(envId);
        if (!existing) {
          return wrap(jsonResponse({ error: "Environment not found." }, 404));
        }
        if (existing.requireApproval) {
          return wrap(
            jsonResponse(
              { error: "Environment requires change request approval.", code: "APPROVAL_REQUIRED" },
              409
            )
          );
        }
        const body = (await readJsonBody(request)) as { revision?: string };
        if (!body.revision) {
          return wrap(jsonResponse({ error: "revision is required." }, 400));
        }
        const targetRev = await storage.getRevision(envId, body.revision);
        if (!targetRev) {
          return wrap(jsonResponse({ error: `Revision "${body.revision}" not found.` }, 404));
        }
        const updated = await storage.saveEnvironmentDocument(
          envId,
          targetRev.document,
          res.auth.actor,
          "document.rollback",
          body.revision
        );
        publishEnvironment(updated, {
          event: "environment.rolled_back",
          payload: { targetRevision: body.revision, actor: res.auth.actor },
        });
        return wrap(jsonResponse({ environment: updated }));
      }

      const crsMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/change-requests$/.exec(pathname);
      if (crsMatch) {
        const envId = decodeURIComponent(crsMatch[1]);
        if (method === "GET") {
          const res = await requireAdminRole("viewer", { environmentId: envId });
          if (!res.ok) return wrap(res.response);
          return wrap(jsonResponse({ changeRequests: await storage.listChangeRequests(envId) }));
        }
        if (method === "POST") {
          const res = await requireAdminRole("editor", { environmentId: envId });
          if (!res.ok) return wrap(res.response);
          const body = (await readJsonBody(request)) as {
            title?: string;
            document?: FlagsDocument;
          };
          if (!body.title || !body.document) {
            return wrap(jsonResponse({ error: "title and document are required." }, 400));
          }
          const validation = validateFlagsDocument(body.document);
          if (!validation.valid) {
            return wrap(
              jsonResponse({ error: "Invalid FlagsDocument.", issues: validation.issues }, 400)
            );
          }
          const cr = await storage.createChangeRequest({
            environmentId: envId,
            title: body.title,
            proposedDocument: body.document,
            createdBy: res.auth.actor,
          });
          ctx.waitUntil(
            webhooks.dispatch(envId, "change_request.created", {
              changeRequestId: cr.id,
              title: cr.title,
              createdBy: cr.createdBy,
            })
          );
          return wrap(jsonResponse({ changeRequest: cr }, 201));
        }
      }

      const crReviewMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/change-requests\/([^/]+)\/(approve|reject)$/.exec(
          pathname
        );
      if (method === "POST" && crReviewMatch) {
        const envId = decodeURIComponent(crReviewMatch[1]);
        const crId = decodeURIComponent(crReviewMatch[2]);
        const res = await requireAdminRole("admin", { environmentId: envId });
        if (!res.ok) return wrap(res.response);
        const decision = crReviewMatch[3] === "approve" ? "approved" : "rejected";
        try {
          const result = await storage.reviewChangeRequest({
            environmentId: envId,
            changeRequestId: crId,
            decision,
            reviewedBy: res.auth.actor,
          });
          if (result.environment) {
            publishEnvironment(result.environment, {
              event: "change_request.approved",
              payload: { changeRequestId: crId, reviewedBy: res.auth.actor },
            });
          } else {
            ctx.waitUntil(
              webhooks.dispatch(envId, "change_request.rejected", {
                changeRequestId: crId,
                reviewedBy: res.auth.actor,
              })
            );
          }
          return wrap(jsonResponse(result));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("4-eyes")) {
            return wrap(jsonResponse({ error: msg, code: "SELF_APPROVAL_FORBIDDEN" }, 403));
          }
          throw err;
        }
      }

      const webhooksListMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/webhooks$/.exec(pathname);
      if (webhooksListMatch) {
        const envId = decodeURIComponent(webhooksListMatch[1]);
        if (method === "GET") {
          const res = await requireAdminRole("viewer", { environmentId: envId });
          if (!res.ok) return wrap(res.response);
          return wrap(jsonResponse({ webhooks: await storage.listWebhooks(envId) }));
        }
        if (method === "POST") {
          const res = await requireAdminRole("admin", { environmentId: envId });
          if (!res.ok) return wrap(res.response);
          const body = (await readJsonBody(request)) as {
            name?: string;
            url?: string;
            events?: string[];
            secret?: string;
          };
          if (!body.name || !body.url) {
            return wrap(jsonResponse({ error: "Webhook name and url are required." }, 400));
          }
          const webhook = await storage.createWebhook({
            environmentId: envId,
            name: body.name,
            url: body.url,
            events: body.events,
            secret: body.secret,
            actor: res.auth.actor,
          });
          return wrap(jsonResponse({ webhook }, 201));
        }
      }

      const webhookDeleteMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/webhooks\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && webhookDeleteMatch) {
        const envId = decodeURIComponent(webhookDeleteMatch[1]);
        const webhookId = decodeURIComponent(webhookDeleteMatch[2]);
        const res = await requireAdminRole("admin", { environmentId: envId });
        if (!res.ok) return wrap(res.response);
        const deleted = await storage.deleteWebhook(envId, webhookId, res.auth.actor);
        return wrap(
          jsonResponse(
            deleted ? { deleted: true } : { error: "Webhook not found." },
            deleted ? 200 : 404
          )
        );
      }

      const webhookTestMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/webhooks\/([^/]+)\/test$/.exec(pathname);
      if (method === "POST" && webhookTestMatch) {
        const envId = decodeURIComponent(webhookTestMatch[1]);
        const webhookId = decodeURIComponent(webhookTestMatch[2]);
        const res = await requireAdminRole("editor", { environmentId: envId });
        if (!res.ok) return wrap(res.response);
        const delivery = await webhooks.sendTest(envId, webhookId);
        return wrap(jsonResponse({ delivery }));
      }

      const webhookDeliveriesMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/webhooks\/([^/]+)\/deliveries$/.exec(
          pathname
        );
      if (method === "GET" && webhookDeliveriesMatch) {
        const envId = decodeURIComponent(webhookDeliveriesMatch[1]);
        const webhookId = decodeURIComponent(webhookDeliveriesMatch[2]);
        const res = await requireAdminRole("viewer", { environmentId: envId });
        if (!res.ok) return wrap(res.response);
        const limit = Number(url.searchParams.get("limit") ?? "30");
        return wrap(
          jsonResponse({
            deliveries: await storage.listWebhookDeliveries(
              webhookId,
              Number.isFinite(limit) ? limit : 30
            ),
          })
        );
      }

      const schedulesRunDueMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/schedules\/run-due$/.exec(pathname);
      if (method === "POST" && schedulesRunDueMatch) {
        const envId = decodeURIComponent(schedulesRunDueMatch[1]);
        const res = await requireAdminRole("admin", { environmentId: envId });
        if (!res.ok) return wrap(res.response);
        const body = (await readJsonBody(request)) as { now?: string };
        const executed = await storage.executeDueScheduledChanges(body.now);
        for (const item of executed) {
          if (item.environment) {
            publishEnvironment(item.environment, {
              event: "schedule.executed",
              payload: { scheduleId: item.schedule.id, title: item.schedule.title },
            });
          }
        }
        return wrap(jsonResponse({ executed }));
      }

      const schedulesMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/schedules$/.exec(pathname);
      if (schedulesMatch) {
        const envId = decodeURIComponent(schedulesMatch[1]);
        if (method === "GET") {
          const res = await requireAdminRole("viewer", { environmentId: envId });
          if (!res.ok) return wrap(res.response);
          return wrap(jsonResponse({ schedules: await storage.listScheduledChanges(envId) }));
        }
        if (method === "POST") {
          const res = await requireAdminRole("editor", { environmentId: envId });
          if (!res.ok) return wrap(res.response);
          const body = (await readJsonBody(request)) as {
            title?: string;
            document?: FlagsDocument;
            proposedDocument?: FlagsDocument;
            executeAt?: string;
          };
          const doc = body.proposedDocument ?? body.document;
          if (!body.title || !doc || !body.executeAt) {
            return wrap(
              jsonResponse({ error: "title, document, and executeAt are required." }, 400)
            );
          }
          const validation = validateFlagsDocument(doc);
          if (!validation.valid) {
            return wrap(
              jsonResponse({ error: "Invalid FlagsDocument.", issues: validation.issues }, 400)
            );
          }
          const schedule = await storage.createScheduledChange({
            environmentId: envId,
            title: body.title,
            proposedDocument: doc,
            executeAt: body.executeAt,
            createdBy: res.auth.actor,
          });
          return wrap(jsonResponse({ schedule }, 201));
        }
      }

      const scheduleDeleteMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/schedules\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && scheduleDeleteMatch) {
        const envId = decodeURIComponent(scheduleDeleteMatch[1]);
        const scheduleId = decodeURIComponent(scheduleDeleteMatch[2]);
        const res = await requireAdminRole("editor", { environmentId: envId });
        if (!res.ok) return wrap(res.response);
        const cancelled = await storage.cancelScheduledChange(
          envId,
          scheduleId,
          res.auth.actor
        );
        return wrap(
          jsonResponse(
            cancelled ? { cancelled: true } : { error: "Pending schedule not found." },
            cancelled ? 200 : 404
          )
        );
      }

      const promoteMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/promote$/.exec(pathname);
      if (method === "POST" && promoteMatch) {
        const sourceEnvId = decodeURIComponent(promoteMatch[1]);
        const srcAuth = await requireAdminRole("viewer", { environmentId: sourceEnvId });
        if (!srcAuth.ok) return wrap(srcAuth.response);
        const body = (await readJsonBody(request)) as {
          targetEnvironmentId?: string;
          flagKeys?: string[];
          title?: string;
        };
        if (!body.targetEnvironmentId) {
          return wrap(jsonResponse({ error: "targetEnvironmentId is required." }, 400));
        }
        const targetAuth = await requireAdminRole("editor", {
          environmentId: body.targetEnvironmentId,
        });
        if (!targetAuth.ok) return wrap(targetAuth.response);
        const sourceEnv = await storage.getEnvironment(sourceEnvId);
        const targetEnv = await storage.getEnvironment(body.targetEnvironmentId);
        if (!sourceEnv || !targetEnv) {
          return wrap(jsonResponse({ error: "Source or target environment not found." }, 404));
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
            return wrap(
              jsonResponse({ error: `Flag "${key}" not found in source environment.` }, 400)
            );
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
          return wrap(
            jsonResponse(
              { error: "Promoted document failed validation.", issues: validation.issues },
              400
            )
          );
        }
        if (targetEnv.requireApproval) {
          const cr = await storage.createChangeRequest({
            environmentId: targetEnv.id,
            title: body.title || `Promote ${keys.length} flag(s) from ${sourceEnv.key}`,
            proposedDocument: proposedDoc,
            createdBy: targetAuth.auth.actor,
          });
          ctx.waitUntil(
            webhooks.dispatch(targetEnv.id, "change_request.created", {
              changeRequestId: cr.id,
              title: cr.title,
              sourceEnvironmentId: sourceEnv.id,
              createdBy: cr.createdBy,
            })
          );
          return wrap(jsonResponse({ mode: "change_request", changeRequest: cr }, 201));
        }

        const updated = await storage.saveEnvironmentDocument(
          targetEnv.id,
          proposedDoc,
          targetAuth.auth.actor,
          "environment.promoted",
          sourceEnv.id
        );
        publishEnvironment(updated, {
          event: "environment.promoted",
          payload: {
            sourceEnvironmentId: sourceEnv.id,
            flagKeys: keys,
            actor: targetAuth.auth.actor,
          },
        });
        return wrap(jsonResponse({ mode: "applied", environment: updated }));
      }

      const telemetryMatch =
        /^\/api\/v1\/admin\/environments\/([^/]+)\/telemetry$/.exec(pathname);
      if (method === "GET" && telemetryMatch) {
        const envId = decodeURIComponent(telemetryMatch[1]);
        const res = await requireAdminRole("viewer", { environmentId: envId });
        if (!res.ok) return wrap(res.response);
        const staleDays = Number(url.searchParams.get("staleDays") ?? "30");
        return wrap(
          jsonResponse({
            telemetry: await storage.getTelemetry(
              envId,
              Number.isFinite(staleDays) ? staleDays : 30
            ),
          })
        );
      }

      if (method === "GET" && pathname === "/api/v1/admin/audit/verify") {
        const res = await requireAdminRole("viewer");
        if (!res.ok) return wrap(res.response);
        return wrap(jsonResponse(await storage.verifyAuditChain()));
      }

      if (method === "GET" && pathname === "/api/v1/admin/audit") {
        const envParam = url.searchParams.get("environmentId") ?? undefined;
        const res = await requireAdminRole("viewer", { environmentId: envParam });
        if (!res.ok) return wrap(res.response);
        const limitNum = Number(url.searchParams.get("limit") ?? "50");
        const beforeIdRaw = url.searchParams.get("beforeId");
        const beforeIdNum = beforeIdRaw ? Number(beforeIdRaw) : undefined;
        const entries = await storage.listAudit({
          environmentId: envParam,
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
          return wrap(
            new Response(formatAuditCsv(entries), {
              status: 200,
              headers: {
                "Content-Type": "text/csv; charset=utf-8",
                "Content-Disposition": 'attachment; filename="audit-log.csv"',
              },
            })
          );
        }
        if (format === "ndjson") {
          return wrap(
            new Response(
              entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : ""),
              {
                status: 200,
                headers: { "Content-Type": "application/x-ndjson; charset=utf-8" },
              }
            )
          );
        }
        return wrap(jsonResponse({ entries }));
      }
    }

    if ((method === "GET" || method === "HEAD") && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return wrap(jsonResponse({ error: "Not found" }, 404));
  } catch (err) {
    const message = err instanceof Error ? err.message : "Internal server error";
    console.error(
      JSON.stringify({
        message: "unhandled worker error",
        method,
        path: pathname,
        error: message,
      })
    );
    return wrap(jsonResponse({ error: message }, 500));
  }
}
