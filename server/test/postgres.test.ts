import { afterEach, describe, expect, it } from "vitest";
import { PostgresStorage } from "../src/index.js";

const pgUrl = process.env.TEST_POSTGRES_URL;

describe.skipIf(!pgUrl)("PostgresStorage integration", () => {
  const storages: PostgresStorage[] = [];

  afterEach(async () => {
    while (storages.length > 0) {
      await storages.pop()?.close();
    }
  });

  it("persists governance, webhooks, schedules, telemetry, audit chain, and LISTEN/NOTIFY", async () => {
    const storage = new PostgresStorage(pgUrl!);
    storages.push(storage);
    await storage.init();
    expect(await storage.ping()).toBe(true);

    const bootstrap = await storage.ensureBootstrap();
    const devEnv = bootstrap.environments[0];
    const prodEnv = bootstrap.environments[1];

    const notifications: Array<{ environmentId: string; revision: string }> = [];
    const unsubscribe = await storage.subscribeChanges(async (environmentId, revision) => {
      notifications.push({ environmentId, revision });
    });

    try {
      const saved = await storage.saveEnvironmentDocument(
        devEnv.id,
        {
          schemaVersion: "1.0",
          revision: "pg-init",
          flags: {
            "pg-flag": {
              type: "boolean",
              state: "ENABLED",
              variants: { on: true, off: false },
              defaultVariant: "on",
            },
          },
        },
        "pg-tester",
        "flag.upsert",
        "pg-flag"
      );

      // Wait briefly for LISTEN/NOTIFY delivery
      for (let i = 0; i < 20 && notifications.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(notifications.some((n) => n.environmentId === devEnv.id && n.revision === saved.revision)).toBe(true);

      // Tamper-evident audit chain & before/after diff
      const auditCheck = await storage.verifyAuditChain();
      expect(auditCheck.valid).toBe(true);
      expect(auditCheck.checked).toBeGreaterThanOrEqual(1);

      const filteredAudit = await storage.listAudit({
        environmentId: devEnv.id,
        action: "flag.upsert",
        target: "pg-flag",
      });
      expect(filteredAudit[0]?.entryHash).toMatch(/^[a-f0-9]{64}$/);
      expect((filteredAudit[0]?.details.after as { defaultVariant?: string })?.defaultVariant).toBe("on");

      // Protected environment + 4-eyes CR review
      const lockedProd = await storage.updateEnvironmentSettings(
        prodEnv.id,
        { requireApproval: true },
        "pg-admin"
      );
      expect(lockedProd.requireApproval).toBe(true);

      const cr = await storage.createChangeRequest({
        environmentId: prodEnv.id,
        title: "PG CR",
        proposedDocument: {
          schemaVersion: "1.0",
          revision: "pg-cr",
          flags: {
            "prod-pg": {
              type: "boolean",
              state: "ENABLED",
              variants: { on: true, off: false },
              defaultVariant: "on",
            },
          },
        },
        createdBy: "alice@pallattu.dev",
      });

      await expect(
        storage.reviewChangeRequest({
          environmentId: prodEnv.id,
          changeRequestId: cr.id,
          decision: "approved",
          reviewedBy: "alice@pallattu.dev",
        })
      ).rejects.toThrow(/4-eyes/);

      const approved = await storage.reviewChangeRequest({
        environmentId: prodEnv.id,
        changeRequestId: cr.id,
        decision: "approved",
        reviewedBy: "bob@pallattu.dev",
      });
      expect(approved.changeRequest.status).toBe("approved");
      expect(approved.environment?.document.flags["prod-pg"]).toBeDefined();

      // Webhooks & deliveries
      const webhook = await storage.createWebhook({
        environmentId: devEnv.id,
        name: "pg-hook",
        url: "https://example.invalid/pg",
        actor: "pg-admin",
      });
      expect(webhook.secret).toMatch(/^whsec_/);

      await storage.recordWebhookDelivery({
        webhookId: webhook.id,
        event: "flag.upserted",
        statusCode: 200,
        success: true,
        attempt: 1,
        error: null,
      });
      const deliveries = await storage.listWebhookDeliveries(webhook.id);
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0].success).toBe(true);

      // Scheduled changes
      const sched = await storage.createScheduledChange({
        environmentId: devEnv.id,
        title: "PG Schedule",
        executeAt: new Date(Date.now() - 1000).toISOString(),
        proposedDocument: {
          schemaVersion: "1.0",
          revision: "pg-sched",
          flags: {
            "pg-flag": {
              type: "boolean",
              state: "DISABLED",
              variants: { on: true, off: false },
              defaultVariant: "on",
              disabledVariant: "off",
            },
          },
        },
        createdBy: "pg-admin",
      });
      expect(sched.status).toBe("pending");

      const due = await storage.executeDueScheduledChanges();
      expect(due.some((d) => d.schedule.id === sched.id && d.schedule.status === "executed")).toBe(true);

      // Telemetry
      await storage.recordEvaluations(devEnv.id, [{ flagKey: "pg-flag", variant: "off", count: 7 }]);
      const telemetry = await storage.getTelemetry(devEnv.id, 30);
      const entry = telemetry.find((t) => t.flagKey === "pg-flag");
      expect(entry?.totalEvaluations).toBe(7);
      expect(entry?.stale).toBe(false);
    } finally {
      await unsubscribe();
    }
  });
});
