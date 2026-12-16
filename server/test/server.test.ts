import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PallattuFlagsClient } from "@pallattu/flags";
import { PallattuWebClient } from "@pallattu/flags-web";
import { afterEach, describe, expect, it } from "vitest";
import { createServerApp, SqliteStorage, type ServerApp } from "../src/index.js";

describe("Pallattu Flags self-hosted server", () => {
  const running: ServerApp[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (running.length > 0) {
      const app = running.pop();
      if (app) {
        await app.close();
      }
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function startTestServer(adminToken?: string) {
    const storage = new SqliteStorage(":memory:");
    await storage.init();
    const bootstrap = await storage.ensureBootstrap();
    const app = createServerApp(storage, {
      adminToken,
      keepaliveIntervalMs: 0,
    });
    running.push(app);
    const { url } = await app.listen(0, "127.0.0.1");
    return { app, storage, url, devEnv: bootstrap.environments[0] };
  }

  it("serves health, readiness, admin CRUD, key scoping, audit logs, and metrics", async () => {
    const { url, devEnv } = await startTestServer("adm_secret");

    const health = await fetch(`${url}/healthz`);
    expect(health.status).toBe(200);
    const ready = await fetch(`${url}/readyz`);
    expect(ready.status).toBe(200);

    const unauthAdmin = await fetch(`${url}/api/v1/admin/projects`);
    expect(unauthAdmin.status).toBe(401);

    const projectsRes = await fetch(`${url}/api/v1/admin/projects`, {
      headers: { Authorization: "Bearer adm_secret" },
    });
    expect(projectsRes.status).toBe(200);
    const projectsBody = (await projectsRes.json()) as { projects: Array<{ id: string }> };
    expect(projectsBody.projects.some((p) => p.id === "default")).toBe(true);

    const invalidFlagRes = await fetch(
      `${url}/api/v1/admin/environments/${devEnv.id}/flags/broken`,
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer adm_secret",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          type: "boolean",
          state: "ENABLED",
          variants: { on: "wrong-type" },
          defaultVariant: "on",
        }),
      }
    );
    expect(invalidFlagRes.status).toBe(400);

    const upsertRes = await fetch(
      `${url}/api/v1/admin/environments/${devEnv.id}/flags/new-search`,
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer adm_secret",
          "Content-Type": "application/json",
        },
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
      }
    );
    expect(upsertRes.status).toBe(200);

    const clientKeyRes = await fetch(
      `${url}/api/v1/admin/environments/${devEnv.id}/keys`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer adm_secret",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "browser", type: "client" }),
      }
    );
    expect(clientKeyRes.status).toBe(201);
    const clientKeyBody = (await clientKeyRes.json()) as { key: { secret: string; id: string } };

    // Client key must not access raw server ruleset sync endpoint
    const forbiddenSync = await fetch(`${url}/api/v1/sync/flags`, {
      headers: { Authorization: `Bearer ${clientKeyBody.key.secret}` },
    });
    expect(forbiddenSync.status).toBe(403);

    const auditRes = await fetch(`${url}/api/v1/admin/audit?environmentId=${devEnv.id}`, {
      headers: { Authorization: "Bearer adm_secret" },
    });
    const auditBody = (await auditRes.json()) as { entries: Array<{ action: string }> };
    expect(auditBody.entries.some((e) => e.action === "flag.upsert")).toBe(true);

    const metricsRes = await fetch(`${url}/metrics`);
    const metricsText = await metricsRes.text();
    expect(metricsText).toContain("pallattu_flags_http_requests_total");
  });

  it("integrates end-to-end with @pallattu/flags over HTTP polling and SSE", async () => {
    const { url, storage, devEnv } = await startTestServer();
    const serverKey = await storage.createApiKey({
      environmentId: devEnv.id,
      name: "spring-backend",
      type: "server",
    });

    await fetch(`${url}/api/v1/admin/environments/${devEnv.id}/flags/checkout-v2`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "boolean",
        state: "ENABLED",
        variants: { on: true, off: false },
        defaultVariant: "off",
      }),
    });

    const sdkClient = new PallattuFlagsClient({
      serverUrl: url,
      apiKey: serverKey.secret,
      syncMode: "sse",
    });

    await sdkClient.ready();
    expect(sdkClient.getBooleanValue("checkout-v2", true)).toBe(false);

    // Polling refresh should hit 304 since revision did not change
    expect(await sdkClient.refresh()).toBe(false);

    const updated = new Promise<void>((resolve) => {
      sdkClient.on("change", ({ current }) => {
        if (current.flags["checkout-v2"]?.defaultVariant === "on") {
          resolve();
        }
      });
    });

    await fetch(`${url}/api/v1/admin/environments/${devEnv.id}/flags/checkout-v2`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "boolean",
        state: "ENABLED",
        variants: { on: true, off: false },
        defaultVariant: "on",
      }),
    });

    await updated;
    expect(sdkClient.getBooleanValue("checkout-v2", false)).toBe(true);
    sdkClient.close();
  });

  it("integrates end-to-end with @pallattu/flags-web over OFREP without leaking rules", async () => {
    const { url, storage, devEnv } = await startTestServer();
    const clientKey = await storage.createApiKey({
      environmentId: devEnv.id,
      name: "web-spa",
      type: "client",
    });

    await fetch(`${url}/api/v1/admin/environments/${devEnv.id}/flags/secret-beta`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "string",
        state: "ENABLED",
        variants: { vip: "vip-view", std: "std-view" },
        defaultVariant: "std",
        rules: [
          {
            conditions: [{ attribute: "email", operator: "endsWith", value: "@internal.dev" }],
            variant: "vip",
          },
        ],
      }),
    });

    // Verify raw OFREP JSON never contains targeting rules or internal emails
    const rawOfrep = await fetch(`${url}/ofrep/v1/evaluate/flags`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${clientKey.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ context: { targetingKey: "u-1", email: "user@example.com" } }),
    });
    const rawText = await rawOfrep.text();
    expect(rawText).not.toContain("@internal.dev");
    expect(rawText).not.toContain("rules");

    const singleMissing = await fetch(`${url}/ofrep/v1/evaluate/flags/nonexistent`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${clientKey.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ context: {} }),
    });
    expect(singleMissing.status).toBe(404);

    const webClient = new PallattuWebClient({
      serverUrl: url,
      apiKey: clientKey.secret,
      context: { targetingKey: "u-1", email: "alice@internal.dev" },
      syncMode: "sse",
      cacheKey: false,
    });

    await webClient.ready();
    expect(webClient.getStringValue("secret-beta", "err")).toBe("vip-view");

    const changed = new Promise<void>((resolve) => {
      webClient.on("change", ({ current }) => {
        if (current["secret-beta"]?.value === "updated-vip") {
          resolve();
        }
      });
    });

    await fetch(`${url}/api/v1/admin/environments/${devEnv.id}/flags/secret-beta`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "string",
        state: "ENABLED",
        variants: { vip: "updated-vip", std: "std-view" },
        defaultVariant: "std",
        rules: [
          {
            conditions: [{ attribute: "email", operator: "endsWith", value: "@internal.dev" }],
            variant: "vip",
          },
        ],
      }),
    });

    await changed;
    expect(webClient.getStringValue("secret-beta", "err")).toBe("updated-vip");
    webClient.close();
  });

  it("enforces viewer/editor/admin RBAC roles and publishes static CDN snapshots", async () => {
    const snapDir = mkdtempSync(join(tmpdir(), "pallattu-flags-snaps-"));
    tempDirs.push(snapDir);

    const storage = new SqliteStorage(":memory:");
    await storage.init();
    const bootstrap = await storage.ensureBootstrap();
    const devEnv = bootstrap.environments[0];
    const app = createServerApp(storage, {
      adminTokens: {
        tok_viewer: "viewer",
        tok_editor: "editor",
        tok_admin: "admin",
      },
      snapshotOutDir: snapDir,
      keepaliveIntervalMs: 0,
    });
    running.push(app);
    const { url } = await app.listen(0, "127.0.0.1");

    const whoamiViewer = await fetch(`${url}/api/v1/admin/whoami`, {
      headers: { Authorization: "Bearer tok_viewer" },
    });
    expect(whoamiViewer.status).toBe(200);
    expect(await whoamiViewer.json()).toEqual({
      role: "viewer",
      actor: "viewer",
      authMode: "token",
    });

    // Viewer cannot mutate flags (403)
    const viewerEdit = await fetch(
      `${url}/api/v1/admin/environments/${devEnv.id}/flags/test-flag`,
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer tok_viewer",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          type: "boolean",
          state: "ENABLED",
          variants: { on: true, off: false },
          defaultVariant: "on",
        }),
      }
    );
    expect(viewerEdit.status).toBe(403);

    // Editor can mutate flags (200) but cannot create API keys (403)
    const editorEdit = await fetch(
      `${url}/api/v1/admin/environments/${devEnv.id}/flags/test-flag`,
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer tok_editor",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          type: "boolean",
          state: "ENABLED",
          variants: { on: true, off: false },
          defaultVariant: "on",
        }),
      }
    );
    expect(editorEdit.status).toBe(200);

    const editorCreateKey = await fetch(
      `${url}/api/v1/admin/environments/${devEnv.id}/keys`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer tok_editor",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "forbidden", type: "client" }),
      }
    );
    expect(editorCreateKey.status).toBe(403);

    // Admin can create API keys (201)
    const adminCreateKey = await fetch(
      `${url}/api/v1/admin/environments/${devEnv.id}/keys`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer tok_admin",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "allowed", type: "client" }),
      }
    );
    expect(adminCreateKey.status).toBe(201);

    // Static snapshot and sha256 digest written atomically
    const snapJson = readFileSync(join(snapDir, `${devEnv.id}.json`), "utf8");
    const snapSha = readFileSync(join(snapDir, `${devEnv.id}.sha256`), "utf8");
    expect(JSON.parse(snapJson).flags["test-flag"].defaultVariant).toBe("on");
    expect(snapSha).toMatch(/^[a-f0-9]{64}\s+/);
  });

  it("supports OIDC RS256/HS256 JWTs, change requests, rollback, and stale telemetry", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pubJwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };

    const jwksServer: Server = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/.well-known/openid-configuration") {
        const addr = jwksServer.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        res.end(
          JSON.stringify({
            issuer: `http://127.0.0.1:${port}`,
            jwks_uri: `http://127.0.0.1:${port}/jwks.json`,
          })
        );
      } else {
        res.end(JSON.stringify({ keys: [pubJwk] }));
      }
    });

    await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
    const jwksPort = (jwksServer.address() as { port: number }).port;
    const issuer = `http://127.0.0.1:${jwksPort}`;

    const makeRs256Jwt = (claims: Record<string, unknown>) => {
      const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" })).toString(
        "base64url"
      );
      const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
      const signer = createSign("SHA256");
      signer.update(`${h}.${p}`);
      const sig = signer.sign(privateKey).toString("base64url");
      return `${h}.${p}.${sig}`;
    };

    const makeHs256Jwt = (claims: Record<string, unknown>, secret: string) => {
      const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
      const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
      const sig = createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
      return `${h}.${p}.${sig}`;
    };

    try {
      const storage = new SqliteStorage(":memory:");
      await storage.init();
      const bootstrap = await storage.ensureBootstrap();
      const prodEnv = bootstrap.environments[1];
      const app = createServerApp(storage, {
        oidc: {
          issuer,
          audience: "pallattu-flags",
          hmacSecret: "shared-hs256-secret",
          roleClaim: "groups",
          adminGroups: ["platform-admins"],
          editorGroups: ["feature-editors"],
        },
        keepaliveIntervalMs: 0,
      });
      running.push(app);
      const { url } = await app.listen(0, "127.0.0.1");

      const now = Math.floor(Date.now() / 1000);
      const editorToken = makeRs256Jwt({
        iss: issuer,
        aud: "pallattu-flags",
        sub: "u-editor",
        email: "dev@pallattu.dev",
        groups: ["feature-editors"],
        exp: now + 300,
      });
      const adminToken = makeHs256Jwt(
        {
          iss: issuer,
          aud: "pallattu-flags",
          sub: "u-admin",
          email: "lead@pallattu.dev",
          groups: ["platform-admins"],
          exp: now + 300,
        },
        "shared-hs256-secret"
      );

      // Editor creates a flag directly, establishing revision #2
      const putFlag = await fetch(
        `${url}/api/v1/admin/environments/${prodEnv.id}/flags/active-flag`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${editorToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            type: "boolean",
            state: "ENABLED",
            variants: { on: true, off: false },
            defaultVariant: "off",
          }),
        }
      );
      expect(putFlag.status).toBe(200);
      const revAfterCreate = ((await putFlag.json()) as { environment: { revision: string } })
        .environment.revision;

      // Editor submits Change Request adding a second unused flag and flipping active-flag to "on"
      const crCreate = await fetch(
        `${url}/api/v1/admin/environments/${prodEnv.id}/change-requests`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${editorToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            title: "Enable active-flag and add stale-flag",
            document: {
              schemaVersion: "1.0",
              revision: "proposed",
              flags: {
                "active-flag": {
                  type: "boolean",
                  state: "ENABLED",
                  variants: { on: true, off: false },
                  defaultVariant: "on",
                },
                "stale-flag": {
                  type: "boolean",
                  state: "DISABLED",
                  variants: { on: true, off: false },
                  defaultVariant: "off",
                },
              },
            },
          }),
        }
      );
      expect(crCreate.status).toBe(201);
      const crBody = (await crCreate.json()) as {
        changeRequest: { id: string; diff: { addedFlags: string[]; modifiedFlags: string[] } };
      };
      expect(crBody.changeRequest.diff.addedFlags).toEqual(["stale-flag"]);
      expect(crBody.changeRequest.diff.modifiedFlags).toEqual(["active-flag"]);

      // Editor cannot approve their own change request (403)
      const forbiddenApprove = await fetch(
        `${url}/api/v1/admin/environments/${prodEnv.id}/change-requests/${crBody.changeRequest.id}/approve`,
        { method: "POST", headers: { Authorization: `Bearer ${editorToken}` } }
      );
      expect(forbiddenApprove.status).toBe(403);

      // Admin approves change request (200)
      const approved = await fetch(
        `${url}/api/v1/admin/environments/${prodEnv.id}/change-requests/${crBody.changeRequest.id}/approve`,
        { method: "POST", headers: { Authorization: `Bearer ${adminToken}` } }
      );
      expect(approved.status).toBe(200);

      // Verify telemetry via server key + OFREP + stale detection
      const srvKeyRes = await fetch(
        `${url}/api/v1/admin/environments/${prodEnv.id}/keys`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name: "telemetry-srv", type: "server" }),
        }
      );
      const srvKey = ((await srvKeyRes.json()) as { key: { secret: string } }).key.secret;

      const telIngest = await fetch(`${url}/api/v1/sync/telemetry`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${srvKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          evaluations: [{ flagKey: "active-flag", variant: "on", count: 42 }],
        }),
      });
      expect(telIngest.status).toBe(202);

      const telRes = await fetch(
        `${url}/api/v1/admin/environments/${prodEnv.id}/telemetry?staleDays=30`,
        { headers: { Authorization: `Bearer ${editorToken}` } }
      );
      const telData = (await telRes.json()) as {
        telemetry: Array<{ flagKey: string; totalEvaluations: number; stale: boolean }>;
      };
      const activeEntry = telData.telemetry.find((t) => t.flagKey === "active-flag");
      const staleEntry = telData.telemetry.find((t) => t.flagKey === "stale-flag");
      expect(activeEntry?.totalEvaluations).toBe(42);
      expect(activeEntry?.stale).toBe(false);
      expect(staleEntry?.totalEvaluations).toBe(0);
      expect(staleEntry?.stale).toBe(true);

      // Rollback to revAfterCreate removes stale-flag and restores active-flag defaultVariant="off"
      const rollbackRes = await fetch(
        `${url}/api/v1/admin/environments/${prodEnv.id}/rollback`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ revision: revAfterCreate }),
        }
      );
      expect(rollbackRes.status).toBe(200);
      const rolledDoc = ((await rollbackRes.json()) as {
        environment: { document: { flags: Record<string, { defaultVariant: string }> } };
      }).environment.document;
      expect(rolledDoc.flags["stale-flag"]).toBeUndefined();
      expect(rolledDoc.flags["active-flag"]?.defaultVariant).toBe("off");

      // Audit log records OIDC actor email
      const auditRes = await fetch(
        `${url}/api/v1/admin/audit?environmentId=${prodEnv.id}`,
        { headers: { Authorization: `Bearer ${editorToken}` } }
      );
      const auditEntries = ((await auditRes.json()) as {
        entries: Array<{ actor: string; action: string }>;
      }).entries;
      expect(auditEntries.some((e) => e.actor === "lead@pallattu.dev" && e.action === "document.rollback")).toBe(true);
    } finally {
      await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
    }
  });
});
