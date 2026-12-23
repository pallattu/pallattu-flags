import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { SqliteStorage, createServerApp, type ServerApp } from "../../server/dist/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "../..");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
};

function startStaticServer(root: string): Promise<{ server: Server; url: string }> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer((req, res) => {
      const reqPath = (req.url ?? "/").split("?")[0];
      const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
      let filePath = join(root, rel);
      if (!existsSync(filePath)) {
        filePath = join(root, "index.html");
      }
      const ext = extname(filePath);
      res.writeHead(200, { "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream" });
      res.end(readFileSync(filePath));
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Unexpected server address"));
        return;
      }
      resolvePromise({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test.describe("Pallattu Flags Platform E2E", () => {
  let tempDir: string;
  let controlPlaneApp: ServerApp | undefined;
  let controlPlaneUrl: string;
  let storage: SqliteStorage | undefined;
  let demoServer: Server | undefined;
  let demoUrl: string;

  test.beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "pallattu-e2e-"));
    storage = new SqliteStorage(join(tempDir, "e2e.sqlite"));
    await storage.init();
    await storage.ensureBootstrap();
    controlPlaneApp = createServerApp(storage, {
      uiDir: join(rootDir, "ui/public"),
      schedulePollIntervalMs: 0,
    });
    const { url } = await controlPlaneApp.listen(0, "127.0.0.1");
    controlPlaneUrl = url;

    const demo = await startStaticServer(join(rootDir, "dist-demo"));
    demoServer = demo.server;
    demoUrl = demo.url;
  });

  test.afterAll(async () => {
    if (controlPlaneApp) {
      await controlPlaneApp.close();
    } else {
      await storage?.close();
    }
    if (demoServer) {
      await new Promise<void>((res) => demoServer!.close(() => res()));
    }
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("Admin Console: flag lifecycle, rollout builder, evaluator, API keys, governance", async ({ page }) => {
    await page.goto(controlPlaneUrl);

    await expect(page.locator("#role-badge")).toContainText("role: admin");
    await expect(page.locator("#panel-flags")).toBeVisible();

    // Create a new project & extra environment via header dialogs
    await page.click("#new-project-btn");
    await expect(page.locator("#project-dialog")).toBeVisible();
    await page.fill("#project-name-input", "E2E App");
    await page.fill("#project-id-input", "e2e-app");
    await page.click('#project-form button[type="submit"][value="save"]');
    await expect(page.locator("#project-dialog")).toBeHidden();
    await expect(page.locator("#project-select")).toHaveValue("e2e-app");
    await expect(page.locator("#env-select option")).toHaveCount(2);

    await page.click("#new-env-btn");
    await expect(page.locator("#env-dialog")).toBeVisible();
    await page.fill("#env-name-input", "Staging");
    await page.fill("#env-key-input", "staging");
    await page.click('#env-form button[type="submit"][value="save"]');
    await expect(page.locator("#env-dialog")).toBeHidden();
    await expect(page.locator("#env-select option")).toHaveCount(3);

    // Switch back to default project for the remaining lifecycle checks
    await page.selectOption("#project-select", "default");
    await expect(page.locator("#env-select")).toContainText("Development");

    // Verify invalid flag save keeps dialog open with inline error
    const dialog = page.locator("#flag-dialog");
    await page.click("#new-flag-btn");
    await expect(dialog).toBeVisible();
    await page.fill("#flag-key-input", "bad-flag");
    await page.selectOption("#flag-type-input", "number");
    await page.locator("#variants-builder input").nth(1).fill("not-a-number");
    await page.click('#flag-form button[type="submit"][value="save"]');
    await expect(dialog).toBeVisible();
    await expect(page.locator("#flag-dialog-error")).toContainText("Number variant value");
    await page.click('[data-dialog-cancel="flag-dialog"]');
    await expect(dialog).toBeHidden();

    // Create a new flag with the visual rule builder
    await page.click("#new-flag-btn");
    await expect(dialog).toBeVisible();
    await expect(page.locator("#add-prereq-btn")).toBeVisible();
    await expect(page.locator("#flag-archived-input")).toBeVisible();

    await page.fill("#flag-key-input", "e2e-rollout");
    await page.click("#add-rule-btn");
    await page.click('#flag-form button[type="submit"][value="save"]');

    await expect(dialog).toBeHidden();
    await expect(page.locator("#flags-tbody")).toContainText("e2e-rollout");

    // Verify search & filter toolbar on Flags tab
    await page.fill("#flag-search-input", "does-not-exist");
    await expect(page.locator("#flags-tbody")).toContainText("No flags match your filters");
    await page.fill("#flag-search-input", "");
    await expect(page.locator("#flags-tbody")).toContainText("e2e-rollout");

    // Verify Auth dialog opens from compact header button
    await page.click("#auth-dialog-btn");
    await expect(page.locator("#auth-dialog")).toBeVisible();
    await expect(page.locator("#admin-token-input")).toBeVisible();
    await page.click('[data-dialog-cancel="auth-dialog"]');
    await expect(page.locator("#auth-dialog")).toBeHidden();

    // Live Context Evaluator tab
    await page.click('.tab-btn[data-tab="evaluator"]');
    await page.click("#run-eval-btn");
    await expect(page.locator("#eval-tbody")).toContainText("e2e-rollout");

    // API Keys tab
    await page.click('.tab-btn[data-tab="keys"]');
    await page.fill("#key-name-input", "e2e-key");
    await page.click('#create-key-form button[type="submit"]');
    await expect(page.locator("#new-key-secret-value")).toBeVisible();
    await expect(page.locator("#new-key-secret-value")).toContainText("srv_");

    // JSON Sync edit (without applying directly) -> Governance Change Request -> Approve
    await page.click('.tab-btn[data-tab="json"]');
    const rawDoc = await page.inputValue("#doc-json-editor");
    const parsedDoc = JSON.parse(rawDoc) as {
      flags: Record<string, { state: string }>;
    };
    parsedDoc.flags["e2e-rollout"].state = "DISABLED";
    await page.fill("#doc-json-editor", JSON.stringify(parsedDoc, null, 2));

    // Verify Governance subpanels and lazy load
    await page.click('.tab-btn[data-tab="governance"]');
    await expect(page.locator("#revisions-tbody tr").first()).toBeVisible();

    // Verify visual Change Request proposal flow from Flag Editor
    await page.click('.tab-btn[data-tab="flags"]');
    await page.locator("#flags-tbody tr", { hasText: "e2e-rollout" }).locator("button", { hasText: "Edit" }).click();
    await expect(dialog).toBeVisible();
    await page.click("#flag-propose-cr-btn");
    await expect(page.locator("#proposal-dialog")).toBeVisible();
    await expect(page.locator("#proposal-diff-summary")).toContainText("e2e-rollout");
    await page.click('[data-dialog-cancel="proposal-dialog"]');
    await page.click('[data-dialog-cancel="flag-dialog"]');
    await page.click('.tab-btn[data-tab="governance"]');

    // Verify parameterized confirm dialog for Rollback
    const rollbackBtn = page.locator("#revisions-tbody button", { hasText: "Rollback" }).first();
    if (await rollbackBtn.count()) {
      await rollbackBtn.click();
      await expect(page.locator("#confirm-dialog-title")).toHaveText("Rollback Environment");
      await expect(page.locator("#confirm-dialog-btn")).toHaveText("Rollback");
      await page.click('#confirm-dialog button[value="cancel"]');
    }

    await page.fill("#cr-title-input", "E2E CR");
    await page.click('#create-cr-form button[type="submit"]');

    await expect(page.locator("#cr-tbody")).toContainText("E2E CR");
    await expect(page.locator("#cr-tbody")).toContainText("open");

    await page.locator("#cr-tbody button", { hasText: "Approve" }).first().click();
    await expect(page.locator("#cr-tbody")).toContainText("approved");
    await expect(page.locator("#telemetry-tbody")).toContainText("e2e-rollout");

    // Scheduled Change, Webhook registration, Protection toggle, and Promotion
    await page.fill("#schedule-title-input", "E2E Schedule");
    await page.fill("#schedule-at-input", "2099-01-01T00:00:00Z");
    await page.click('#create-schedule-form button[type="submit"]');
    await expect(page.locator("#schedules-tbody")).toContainText("E2E Schedule");

    await page.fill("#webhook-name-input", "E2E Hook");
    await page.fill("#webhook-url-input", "https://example.invalid/webhook");
    await page.click('#create-webhook-form button[type="submit"]');
    await expect(page.locator("#webhook-secret-value")).toContainText("whsec_");
    await expect(page.locator("#webhooks-tbody")).toContainText("E2E Hook");

    await page.check("#env-require-approval-toggle");
    await expect(page.locator("#env-require-approval-toggle")).toBeChecked();

    await page.click('#promote-form button[type="submit"]');
    await expect(page.locator("#status-banner")).toContainText("Promoted flags");

    // Audit Log chain verification & filter bar
    await page.click('.tab-btn[data-tab="audit"]');
    await page.click("#audit-verify-btn");
    await expect(page.locator("#audit-verify-status")).toContainText("Audit hash chain verified");
  });

  test("Docs & Demo Site: beginner overview, live playground, MurmurHash3 simulator, codegen, theme toggle", async ({ page }) => {
    await page.goto(demoUrl);

    // Default Start Here overview panel
    await expect(page.locator("#panel-overview")).toBeVisible();
    await expect(page.locator("#panel-playground")).toBeHidden();
    await expect(page.locator("#panel-overview")).toContainText("Turn app features on or off in 1 second");

    // 5-second mini-demo interaction
    await expect(page.locator("#mini-app-preview")).toContainText("new-checkout = TRUE");
    await page.click("#mini-flag-toggle");
    await expect(page.locator("#mini-app-preview")).toContainText("new-checkout = FALSE");
    await page.click("#mini-flag-toggle");
    await page.check("#mini-beta-only-toggle");
    await expect(page.locator("#mini-app-preview")).toContainText("new-checkout = FALSE");
    await page.click("#mini-user-beta");
    await expect(page.locator("#mini-app-preview")).toContainText("new-checkout = TRUE");
    await expect(page.locator("#mini-eval-reason")).toContainText("TARGETING_MATCH");

    // Glossary accordion
    const firstGlossary = page.locator(".accordion details").first();
    await firstGlossary.locator("summary").click();
    await expect(firstGlossary).toHaveAttribute("open", "");
    await expect(firstGlossary.locator(".accordion-body")).toBeVisible();

    // Navigate from Overview CTA into Live Playground
    await page.locator('[data-goto-tab="tab-playground"]').first().click();
    await expect(page.locator("#panel-overview")).toBeHidden();
    await expect(page.locator("#panel-playground")).toBeVisible();

    await expect(page.locator("#flag-controls-list").locator("> *").first()).toBeVisible();
    await expect(page.locator("#playground-results-tbody tr").first()).toBeVisible();
    await expect(page.locator("#playground-results-tbody")).toContainText("express-checkout");

    const ofrepPayload = await page.locator("#playground-wire-json").textContent();
    await page.click("#view-sync-btn");
    await expect(page.locator("#playground-wire-json")).toContainText('"schemaVersion"');
    await page.click("#view-ofrep-btn");
    const restoredPayload = await page.locator("#playground-wire-json").textContent();
    expect(restoredPayload).toBe(ofrepPayload);

    // MurmurHash3 simulator
    await page.click("#tab-bucketing");
    await page.fill("#hash-salt-input", "new-checkout");
    await page.fill("#hash-key-input", "user-1");
    await page.click("#run-montecarlo-btn");
    await expect(page.locator("#hash-output")).not.toBeEmpty();
    await expect(page.locator("#montecarlo-output")).not.toBeEmpty();

    // Live Codegen tab
    await page.click("#tab-codegen");
    await expect(page.locator("#codegen-output")).toContainText("export");
    await page.click("#codegen-java-btn");
    await expect(page.locator("#codegen-output")).toContainText("public final class");

    // Theme toggle updates meta[name="color-scheme"]
    const metaScheme = page.locator('meta[name="color-scheme"]');
    const beforeScheme = await metaScheme.getAttribute("content");
    await page.click("#theme-toggle");
    const afterScheme = await metaScheme.getAttribute("content");
    expect(afterScheme).not.toBe(beforeScheme);

    // Hash-based deep linking to SDK guide & copy buttons
    await expect(page.locator("#overview-copy-lang-btn")).toBeAttached();
    await expect(page.locator("#playground-copy-wire-btn")).toBeAttached();
    await page.goto(`${demoUrl}#docs/react`);
    await expect(page.locator("#panel-docs")).toBeVisible();
    await expect(page.locator("#doc-title")).toContainText("React");
  });
});
