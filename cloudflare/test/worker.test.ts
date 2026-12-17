import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { signWebhookPayload } from "../src/crypto.js";
import { handleWorkerFetch, handleWorkerScheduled } from "../src/router.js";
import type { WorkerEnv } from "../src/types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const migrationSql = readFileSync(resolve(__dirname, "../migrations/0001_init.sql"), "utf8");

function createMockD1(): { db: D1Database; close: () => void } {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec(migrationSql);

  const makeStatement = (sql: string, bound: SQLInputValue[] = []) => {
    const stmt: D1PreparedStatement = {
      bind(...values: unknown[]) {
        return makeStatement(sql, values as SQLInputValue[]);
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const row = sqlite.prepare(sql).get(...bound) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (colName) {
          return (row[colName] ?? null) as T | null;
        }
        return row as T;
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const info = sqlite.prepare(sql).run(...bound);
        return {
          success: true,
          meta: {
            duration: 0,
            changes: Number(info.changes),
            last_row_id: Number(info.lastInsertRowid),
            served_by: "mock-d1",
            internal_stats: undefined,
            rows_read: 0,
            rows_written: Number(info.changes),
            size_after: 0,
            changed_db: Number(info.changes) > 0,
          },
          results: [] as T[],
        };
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const rows = sqlite.prepare(sql).all(...bound) as T[];
        return {
          success: true,
          meta: {
            duration: 0,
            changes: 0,
            last_row_id: 0,
            served_by: "mock-d1",
            internal_stats: undefined,
            rows_read: rows.length,
            rows_written: 0,
            size_after: 0,
            changed_db: false,
          },
          results: rows,
        };
      },
      raw: ((options?: { columnNames?: boolean }) =>
        Promise.resolve(options?.columnNames ? ([[]] as [string[]]) : [])) as D1PreparedStatement["raw"],
    };
    return stmt;
  };

  const db = {
    prepare(query: string) {
      return makeStatement(query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const out: D1Result<T>[] = [];
      for (const s of statements) {
        out.push(await s.run<T>());
      }
      return out;
    },
    async exec(query: string) {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
    withSession() {
      throw new Error("Sessions not mocked");
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;

  return { db, close: () => sqlite.close() };
}

function createMockKv(): { kv: KVNamespace; store: Map<string, string> } {
  const store = new Map<string, string>();
  const kv = {
    async get(key: string, type?: unknown) {
      const raw = store.get(key) ?? null;
      if (raw === null) return null;
      if (type === "json") {
        return JSON.parse(raw);
      }
      return raw;
    },
    async put(key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream) {
      const text =
        typeof value === "string"
          ? value
          : value instanceof ArrayBuffer
            ? new TextDecoder().decode(value)
            : ArrayBuffer.isView(value)
              ? new TextDecoder().decode(value)
              : await new Response(value).text();
      store.set(key, text);
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list() {
      return { keys: [...store.keys()].map((name) => ({ name })), list_complete: true, cacheStatus: null };
    },
    async getWithMetadata() {
      return { value: null, metadata: null, cacheStatus: null };
    },
  } as unknown as KVNamespace;
  return { kv, store };
}

function createMockCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx: ExecutionContext = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {
      // Unused by Worker code.
    },
    props: {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    flush: async () => {
      await Promise.allSettled(pending);
      pending.length = 0;
    },
  };
}

function toBase64Url(input: ArrayBuffer | Uint8Array | string): string {
  const bytes =
    typeof input === "string"
      ? new TextEncoder().encode(input)
      : input instanceof Uint8Array
        ? input
        : new Uint8Array(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

describe("@pallattu/flags-cloudflare Worker", () => {
  const closers: Array<() => void> = [];

  afterEach(() => {
    while (closers.length > 0) {
      closers.pop()?.();
    }
  });

  function setupWorker(overrides: Partial<WorkerEnv> = {}) {
    const { db, close } = createMockD1();
    closers.push(close);
    const mockCtx = createMockCtx();
    const assetsFetched: string[] = [];
    const env: WorkerEnv = {
      DB: db,
      ASSETS: {
        fetch: async (req: RequestInfo | URL) => {
          const u = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url;
          assetsFetched.push(u);
          return new Response("<html>Admin Console</html>", {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        },
      } as unknown as Fetcher,
      CORS_ORIGINS: "*",
      ...overrides,
    };
    const call = async (
      path: string,
      init: RequestInit = {},
      fetchFn?: typeof globalThis.fetch
    ) => {
      const res = await handleWorkerFetch(
        new Request(`https://api.flags.pallattu.dev${path}`, init),
        env,
        mockCtx.ctx,
        { fetchFn, webhookRetryDelayMs: 0 }
      );
      await mockCtx.flush();
      return res;
    };
    return { env, mockCtx, assetsFetched, call };
  }

  it("supports health, bootstrap, full flag lifecycle, ETag sync, OFREP, telemetry, governance, and audit chain", async () => {
    const { call, assetsFetched } = setupWorker();

    // Health & readiness
    const readyRes = await call("/readyz");
    expect(readyRes.status).toBe(200);
    expect(await readyRes.json()).toEqual({ status: "ready" });

    // Static assets delegation
    const uiRes = await call("/");
    expect(uiRes.status).toBe(200);
    expect(await uiRes.text()).toContain("Admin Console");
    expect(assetsFetched).toHaveLength(1);

    // Bootstrap projects & environments
    const projRes = await call("/api/v1/admin/projects");
    expect(projRes.status).toBe(200);
    const projData = (await projRes.json()) as { projects: Array<{ id: string }> };
    expect(projData.projects[0].id).toBe("default");

    // Create a custom project and environment
    const newProjRes = await call("/api/v1/admin/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "campus-app", name: "Campus App" }),
    });
    expect(newProjRes.status).toBe(201);

    const newEnvRes = await call("/api/v1/admin/projects/campus-app/environments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "campus-prod", key: "production", name: "Production" }),
    });
    expect(newEnvRes.status).toBe(201);

    // Upsert a flag
    const flagRes = await call("/api/v1/admin/environments/default-dev/flags/new-checkout", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "boolean",
        state: "ENABLED",
        variants: { on: true, off: false },
        defaultVariant: "off",
        rules: [
          {
            conditions: [{ attribute: "plan", operator: "eq", value: "pro" }],
            variant: "on",
          },
        ],
      }),
    });
    expect(flagRes.status).toBe(200);

    // Create server + client API keys
    const srvKeyRes = await call("/api/v1/admin/environments/default-dev/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "backend", type: "server" }),
    });
    expect(srvKeyRes.status).toBe(201);
    const srvSecret = ((await srvKeyRes.json()) as { key: { secret: string } }).key.secret;

    const cliKeyRes = await call("/api/v1/admin/environments/default-dev/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "frontend", type: "client" }),
    });
    expect(cliKeyRes.status).toBe(201);
    const cliSecret = ((await cliKeyRes.json()) as { key: { secret: string } }).key.secret;

    // Server Sync with ETag -> 304 Not Modified
    const sync1 = await call("/api/v1/sync/flags", {
      headers: { Authorization: `Bearer ${srvSecret}` },
    });
    expect(sync1.status).toBe(200);
    const etag = sync1.headers.get("etag")!;
    expect(etag).toBeTruthy();

    const sync304 = await call("/api/v1/sync/flags", {
      headers: { Authorization: `Bearer ${srvSecret}`, "If-None-Match": etag },
    });
    expect(sync304.status).toBe(304);

    // SSE stream returns 501 polling instruction on D1 free-tier Worker
    const streamRes = await call("/api/v1/sync/stream", {
      headers: { Authorization: `Bearer ${srvSecret}` },
    });
    expect(streamRes.status).toBe(501);
    const streamErr = (await streamRes.json()) as { code: string };
    expect(streamErr.code).toBe("STREAM_UNAVAILABLE_USE_POLLING");

    // OFREP bulk + single evaluation & background telemetry
    const ofrepRes = await call("/ofrep/v1/evaluate/flags", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cliSecret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ context: { targetingKey: "u-1", plan: "pro" } }),
    });
    expect(ofrepRes.status).toBe(200);
    const ofrepEtag = ofrepRes.headers.get("etag")!;
    const ofrepJson = (await ofrepRes.json()) as {
      flags: Array<{ key: string; value: boolean; reason: string }>;
    };
    expect(ofrepJson.flags[0]).toMatchObject({
      key: "new-checkout",
      value: true,
      reason: "TARGETING_MATCH",
    });

    const ofrep304 = await call("/ofrep/v1/evaluate/flags", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cliSecret}`,
        "Content-Type": "application/json",
        "If-None-Match": ofrepEtag,
      },
      body: JSON.stringify({ context: { targetingKey: "u-1", plan: "pro" } }),
    });
    expect(ofrep304.status).toBe(304);

    const telRes = await call("/api/v1/admin/environments/default-dev/telemetry");
    const telData = (await telRes.json()) as {
      telemetry: Array<{ flagKey: string; totalEvaluations: number }>;
    };
    expect(telData.telemetry[0].totalEvaluations).toBe(1);

    // Promote to production
    const promoRes = await call("/api/v1/admin/environments/default-dev/promote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetEnvironmentId: "default-prod" }),
    });
    expect(promoRes.status).toBe(200);

    // Verify tamper-evident audit chain + CSV export
    const verifyRes = await call("/api/v1/admin/audit/verify");
    expect(verifyRes.status).toBe(200);
    expect(await verifyRes.json()).toMatchObject({ valid: true });

    const csvRes = await call("/api/v1/admin/audit?format=csv");
    expect(csvRes.status).toBe(200);
    expect(await csvRes.text()).toContain("environment.promoted");
  });

  it("enforces token RBAC, 4-eyes change requests, multi-origin CORS, and Cloudflare Access RS256 JWT", async () => {
    // Generate RSA key pair for Cloudflare Access JWT test
    const keyPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"]
    );
    const pubJwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey & {
      kid?: string;
    };
    pubJwk.kid = "cf-access-key-1";

    const buildAccessJwt = async (email: string) => {
      const now = Math.floor(Date.now() / 1000);
      const header = toBase64Url(JSON.stringify({ alg: "RS256", kid: "cf-access-key-1", typ: "JWT" }));
      const payload = toBase64Url(
        JSON.stringify({
          iss: "https://pallattu.cloudflareaccess.com",
          aud: "aud-tag-123",
          email,
          exp: now + 300,
          nbf: now - 10,
        })
      );
      const signingInput = new TextEncoder().encode(`${header}.${payload}`);
      const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, signingInput);
      return `${header}.${payload}.${toBase64Url(sig)}`;
    };

    const jwksFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://pallattu.cloudflareaccess.com/cdn-cgi/access/certs") {
        return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const { call } = setupWorker({
      CORS_ORIGINS: "https://app.pallattu.dev,https://admin.pallattu.dev",
      ADMIN_TOKENS: JSON.stringify({
        tok_viewer: "viewer",
        tok_editor: "editor",
        tok_admin: "admin",
      }),
      CF_ACCESS_TEAM_DOMAIN: "pallattu.cloudflareaccess.com",
      CF_ACCESS_AUD: "aud-tag-123",
      CF_ACCESS_DEFAULT_ROLE: "viewer",
      CF_ACCESS_ADMIN_EMAILS: "jacob@pallattu.dev",
      CF_ACCESS_EDITOR_EMAILS: "teammate@pallattu.dev",
    });

    // Multi-origin CORS allowlist checks
    const allowedOriginRes = await call("/api/v1/auth/config", {
      headers: { Origin: "https://app.pallattu.dev" },
    });
    expect(allowedOriginRes.headers.get("access-control-allow-origin")).toBe(
      "https://app.pallattu.dev"
    );
    expect(allowedOriginRes.headers.get("vary")).toBe("Origin");

    const blockedOriginRes = await call("/api/v1/auth/config", {
      headers: { Origin: "https://evil.example" },
    });
    expect(blockedOriginRes.headers.get("access-control-allow-origin")).toBeNull();
    expect(blockedOriginRes.headers.get("vary")).toBe("Origin");

    // Unauthenticated & invalid bearer token rejected
    expect((await call("/api/v1/admin/projects")).status).toBe(401);
    expect(
      (
        await call("/api/v1/admin/projects", {
          headers: { Authorization: "Bearer wrong" },
        })
      ).status
    ).toBe(401);

    // Token viewer initialized bootstrap, cannot create projects
    expect(
      (
        await call("/api/v1/admin/projects", {
          headers: { Authorization: "Bearer tok_viewer" },
        })
      ).status
    ).toBe(200);
    expect(
      (
        await call("/api/v1/admin/projects", {
          method: "POST",
          headers: {
            Authorization: "Bearer tok_viewer",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name: "Blocked" }),
        })
      ).status
    ).toBe(403);

    // Cloudflare Access JWT resolves admin & editor roles from email allowlist
    const adminJwt = await buildAccessJwt("jacob@pallattu.dev");
    const editorJwt = await buildAccessJwt("teammate@pallattu.dev");

    const whoRes = await call(
      "/api/v1/admin/whoami",
      { headers: { "Cf-Access-Jwt-Assertion": adminJwt } },
      jwksFetch
    );
    expect(whoRes.status).toBe(200);
    expect(await whoRes.json()).toMatchObject({
      role: "admin",
      actor: "jacob@pallattu.dev",
      authMode: "cloudflare-access",
    });

    // Protected env + 4-eyes change request check
    await call(
      "/api/v1/admin/environments/default-prod/settings",
      {
        method: "PATCH",
        headers: {
          "Cf-Access-Jwt-Assertion": adminJwt,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ requireApproval: true }),
      },
      jwksFetch
    );

    const crCreate = await call(
      "/api/v1/admin/environments/default-prod/change-requests",
      {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": editorJwt,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          title: "Enable dark header",
          document: {
            schemaVersion: "1.0",
            revision: "r1",
            updatedAt: "2026-12-16T00:00:00Z",
            flags: {
              "dark-header": {
                type: "boolean",
                state: "ENABLED",
                variants: { on: true, off: false },
                defaultVariant: "on",
              },
            },
          },
        }),
      },
      jwksFetch
    );
    expect(crCreate.status).toBe(201);
    const crId = ((await crCreate.json()) as { changeRequest: { id: string } }).changeRequest.id;

    // Protected env + 4-eyes self-approval rejection & teammate approval
    const selfCrCreate = await call(
      "/api/v1/admin/environments/default-prod/change-requests",
      {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": adminJwt,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          title: "Self-approved attempt",
          document: {
            schemaVersion: "1.0",
            revision: "r0",
            updatedAt: "2026-12-16T00:00:00Z",
            flags: {},
          },
        }),
      },
      jwksFetch
    );
    expect(selfCrCreate.status).toBe(201);
    const selfCrId = ((await selfCrCreate.json()) as { changeRequest: { id: string } }).changeRequest.id;
    const selfApproveBlocked = await call(
      `/api/v1/admin/environments/default-prod/change-requests/${selfCrId}/approve`,
      {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": adminJwt },
      },
      jwksFetch
    );
    expect(selfApproveBlocked.status).toBe(403);
    expect(await selfApproveBlocked.json()).toMatchObject({ code: "SELF_APPROVAL_FORBIDDEN" });

    // Teammate creates CR, admin approves it cleanly
    const peerApprove = await call(
      `/api/v1/admin/environments/default-prod/change-requests/${crId}/approve`,
      {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": adminJwt },
      },
      jwksFetch
    );
    expect(peerApprove.status).toBe(200);
  });

  it("executes due scheduled flag changes on Cron Trigger and dispatches HMAC-signed webhooks", async () => {
    const { env, mockCtx, call } = setupWorker();
    await call("/api/v1/admin/projects");

    const receivedWebhooks: Array<{ headers: Record<string, string>; rawBody: string }> = [];
    const webhookFetch: typeof globalThis.fetch = async (_input, init) => {
      const headersObj: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        headersObj[k.toLowerCase()] = v;
      });
      receivedWebhooks.push({
        headers: headersObj,
        rawBody: String(init?.body ?? ""),
      });
      return new Response("ok", { status: 200 });
    };

    const whRes = await call("/api/v1/admin/environments/default-dev/webhooks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Cron Notifier",
        url: "https://hooks.example.test/flags",
        events: ["schedule.executed"],
      }),
    });
    expect(whRes.status).toBe(201);
    const whSecret = ((await whRes.json()) as { webhook: { secret: string } }).webhook.secret;

    const schedRes = await call("/api/v1/admin/environments/default-dev/schedules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Midnight launch",
        executeAt: "2026-12-16T00:00:00Z",
        document: {
          schemaVersion: "1.0",
          revision: "s1",
          updatedAt: "2026-12-16T00:00:00Z",
          flags: {
            launched: {
              type: "boolean",
              state: "ENABLED",
              variants: { on: true, off: false },
              defaultVariant: "on",
            },
          },
        },
      }),
    });
    expect(schedRes.status).toBe(201);

    await handleWorkerScheduled(
      { cron: "* * * * *", scheduledTime: Date.parse("2026-12-16T01:00:00Z"), noRetry: () => {} },
      env,
      mockCtx.ctx,
      { fetchFn: webhookFetch, webhookRetryDelayMs: 0 }
    );
    await mockCtx.flush();

    // Flag document updated by scheduled run
    const envDocRes = await call("/api/v1/admin/environments/default-dev/document");
    const envDoc = (await envDocRes.json()) as {
      environment: { document: { flags: Record<string, unknown> } };
    };
    expect(envDoc.environment.document.flags.launched).toBeDefined();

    // Signed webhook received with valid HMAC-SHA256 signature
    expect(receivedWebhooks).toHaveLength(1);
    const wh = receivedWebhooks[0];
    expect(wh.headers["x-pallattu-event"]).toBe("schedule.executed");
    const expectedSig = await signWebhookPayload(
      whSecret,
      wh.headers["x-pallattu-timestamp"],
      wh.rawBody
    );
    expect(wh.headers["x-pallattu-signature"]).toBe(expectedSig);
  });

  it("caches environment documents and API keys in FLAGS_KV with write-through and revocation invalidation", async () => {
    const { kv, store } = createMockKv();
    const { call } = setupWorker({ FLAGS_KV: kv });

    // Bootstrap default project & environments
    await call("/api/v1/admin/projects");

    // Create a server key
    const keyRes = await call("/api/v1/admin/environments/default-prod/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "edge-server", type: "server" }),
    });
    expect(keyRes.status).toBe(201);
    const createdKey = (await keyRes.json()) as { key: { id: string; secret: string } };
    const secret = createdKey.key.secret;

    // Clear env-doc cache to simulate a cold KV edge read
    store.delete("env-doc:default-prod");

    const syncMiss = await call("/api/v1/sync/flags", {
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(syncMiss.status).toBe(200);
    expect(syncMiss.headers.get("X-Flags-Edge-Cache")).toBe("MISS");
    const etag1 = syncMiss.headers.get("ETag");

    const syncHit = await call("/api/v1/sync/flags", {
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(syncHit.status).toBe(200);
    expect(syncHit.headers.get("X-Flags-Edge-Cache")).toBe("HIT");
    expect(syncHit.headers.get("ETag")).toBe(etag1);

    // Put a flag via admin API -> should write-through to KV immediately
    const putRes = await call("/api/v1/admin/environments/default-prod/flags/ai-search-enabled", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "boolean",
        state: "ENABLED",
        variants: { on: true, off: false },
        defaultVariant: "on",
      }),
    });
    expect(putRes.status).toBe(200);

    const syncAfterWrite = await call("/api/v1/sync/flags", {
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(syncAfterWrite.status).toBe(200);
    expect(syncAfterWrite.headers.get("X-Flags-Edge-Cache")).toBe("HIT");
    const etag2 = syncAfterWrite.headers.get("ETag");
    expect(etag2).not.toBe(etag1);
    const doc = (await syncAfterWrite.json()) as { flags: Record<string, { defaultVariant: string }> };
    expect(doc.flags["ai-search-enabled"]?.defaultVariant).toBe("on");

    // Revoking the API key should immediately invalidate its KV entry
    const revokeRes = await call(
      `/api/v1/admin/environments/default-prod/keys/${createdKey.key.id}`,
      { method: "DELETE" }
    );
    expect(revokeRes.status).toBe(200);

    const syncRevoked = await call("/api/v1/sync/flags", {
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(syncRevoked.status).toBe(403);
  });
});
