import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createServerApp, SqliteStorage, type ServerApp } from "../../server/dist/index.js";
import { AdminApiClient } from "../src/api.js";

const here = dirname(fileURLToPath(import.meta.url));
const uiPublicDir = resolve(here, "../public");

describe("Admin Web Console (ui/)", () => {
  const apps: ServerApp[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
  });

  it("compiles JS assets and includes semantic HTML, light-dark CSS, and native dialogs", () => {
    const html = readFileSync(resolve(uiPublicDir, "index.html"), "utf8");
    const css = readFileSync(resolve(uiPublicDir, "styles.css"), "utf8");
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(html).toContain("<dialog ");
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain("aria-modal");
    expect(css).toContain("color-scheme: light dark;");
    expect(css).toContain("overscroll-behavior: contain;");
    expect(existsSync(resolve(uiPublicDir, "js/app.js"))).toBe(true);
    expect(existsSync(resolve(uiPublicDir, "js/api.js"))).toBe(true);
  });

  it("serves UI assets from server and drives AdminApiClient workflows", async () => {
    const storage = new SqliteStorage(":memory:");
    await storage.init();
    await storage.ensureBootstrap();
    const app = createServerApp(storage, {
      uiDir: uiPublicDir,
      keepaliveIntervalMs: 0,
    });
    apps.push(app);
    const { url } = await app.listen(0, "127.0.0.1");

    const indexRes = await fetch(`${url}/`);
    expect(indexRes.status).toBe(200);
    expect(await indexRes.text()).toContain("Pallattu Flags Console");

    const jsRes = await fetch(`${url}/js/app.js`);
    expect(jsRes.status).toBe(200);

    const api = new AdminApiClient(url);
    const projects = await api.listProjects();
    expect(projects[0]?.id).toBe("default");
    const envs = await api.listEnvironments("default");
    const dev = envs.find((e) => e.key === "development")!;

    await api.upsertFlag(dev.id, "ui-banner", {
      type: "boolean",
      state: "ENABLED",
      variants: { on: true, off: false },
      defaultVariant: "on",
    });

    const evaluated = await api.evaluateAll(dev.id, { targetingKey: "u-1" });
    expect(evaluated["ui-banner"]?.value).toBe(true);
  });
});
