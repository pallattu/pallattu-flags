import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createServerApp, SqliteStorage, type ServerApp } from "../../server/dist/index.js";
import { AdminApiClient } from "../src/api.js";
import { derivePkceChallenge, generatePkceVerifier } from "../src/auth.js";
import {
  ALL_OPERATORS,
  OPERATOR_LABELS,
  deserializeVisualFlag,
  serializeVisualFlag,
} from "../src/builder.js";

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
    expect(html).toContain('id="variants-builder"');
    expect(html).toContain('id="rules-builder"');
    expect(html).toContain('id="role-badge"');
    expect(html).toContain('id="panel-governance"');
    expect(html).toContain('id="audit-verify-btn"');
    expect(html).toContain('id="env-require-approval-toggle"');
    expect(html).toContain('id="create-schedule-form"');
    expect(html).toContain('id="create-webhook-form"');
    expect(html).toContain('id="add-prereq-btn"');
    expect(html).toContain('id="flag-archived-input"');
    expect(html).toContain('id="sso-login-btn"');
    expect(html).toContain('id="flag-dialog-error"');
    expect(html).toContain('id="env-protection-badge"');
    expect(html).toContain('id="confirm-dialog-btn"');
    expect(html).toContain('id="theme-toggle"');
    expect(html).toContain('id="toast-region"');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain("<dialog ");
    expect(html.match(/<h1\b/g)?.length).toBe(1);
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain("aria-modal");
    expect(css).toContain("color-scheme: light dark;");
    expect(css).toContain("overscroll-behavior: contain;");
    expect(css).toContain("attr(data-label)");
    expect(existsSync(resolve(uiPublicDir, "js/app.js"))).toBe(true);
    expect(existsSync(resolve(uiPublicDir, "js/api.js"))).toBe(true);
    expect(existsSync(resolve(uiPublicDir, "js/builder.js"))).toBe(true);
  });

  it("roundtrips visual flag state with targeting rules and percentage rollouts", () => {
    const visual = deserializeVisualFlag({
      type: "string",
      state: "ENABLED",
      variants: { control: "v1", treatment: "v2" },
      defaultVariant: "control",
      rules: [
        {
          segments: ["beta"],
          conditions: [{ attribute: "tier", operator: "in", value: ["pro", "enterprise"] }],
          rollout: {
            allocations: [
              { variant: "control", weight: 25000 },
              { variant: "treatment", weight: 75000 },
            ],
          },
        },
      ],
    });

    expect(visual.rules[0]?.mode).toBe("rollout");
    expect(visual.rules[0]?.allocations[0]?.percent).toBe(25);
    expect(visual.rules[0]?.allocations[1]?.percent).toBe(75);

    const serialized = serializeVisualFlag(visual);
    expect(serialized.variants).toEqual({ control: "v1", treatment: "v2" });
    expect(serialized.rules).toEqual([
      {
        segments: ["beta"],
        conditions: [{ attribute: "tier", operator: "in", value: ["pro", "enterprise"] }],
        rollout: {
          allocations: [
            { variant: "control", weight: 25000 },
            { variant: "treatment", weight: 75000 },
          ],
        },
      },
    ]);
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

  it("roundtrips prerequisites and archived metadata, and derives PKCE S256 challenges", async () => {
    const visual = deserializeVisualFlag({
      type: "boolean",
      state: "ENABLED",
      variants: { on: true, off: false },
      defaultVariant: "off",
      metadata: { owner: "core", archived: true },
      prerequisites: [{ flagKey: "base-flag", variant: "on" }],
    });
    expect(visual.archived).toBe(true);
    expect(visual.prerequisites).toEqual([{ flagKey: "base-flag", variant: "on" }]);

    const serialized = serializeVisualFlag(visual);
    expect(serialized.metadata).toEqual({ owner: "core", archived: true });
    expect(serialized.prerequisites).toEqual([{ flagKey: "base-flag", variant: "on" }]);

    const verifier = generatePkceVerifier();
    expect(verifier.length).toBeGreaterThanOrEqual(40);
    const challenge = await derivePkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
    expect(challenge).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("provides human-readable labels for all operators and roundtrips rollout salt/bucketBy", () => {
    for (const op of ALL_OPERATORS) {
      expect(OPERATOR_LABELS[op]).toBeTruthy();
    }

    const visual = deserializeVisualFlag({
      type: "boolean",
      state: "ENABLED",
      variants: { on: true, off: false },
      defaultVariant: "off",
      rules: [
        {
          rollout: {
            salt: "custom-salt",
            bucketBy: "orgId",
            allocations: [{ variant: "on", weight: 12500 }],
          },
        },
      ],
    });
    expect(visual.rules[0]?.salt).toBe("custom-salt");
    expect(visual.rules[0]?.bucketBy).toBe("orgId");
    expect(visual.rules[0]?.allocations[0]?.percent).toBe(12.5);

    const serialized = serializeVisualFlag(visual);
    expect(serialized.rules).toEqual([
      {
        rollout: {
          salt: "custom-salt",
          bucketBy: "orgId",
          allocations: [{ variant: "on", weight: 12500 }],
        },
      },
    ]);
  });
});
