import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
    expect(await whoamiViewer.json()).toEqual({ role: "viewer" });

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
});
