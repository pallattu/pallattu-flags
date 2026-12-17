import { signWebhookPayload } from "./crypto.js";
import type { D1Storage } from "./d1-storage.js";
import type { CreatedWebhook, WebhookDeliveryRecord } from "./types.js";

/**
 * Signed outbound webhook dispatcher backed by Web Crypto and D1 delivery logs.
 */
export class WorkerWebhookDispatcher {
  private readonly storage: D1Storage;
  private readonly retryDelayMs: number;
  private readonly fetchFn: typeof globalThis.fetch;

  constructor(
    storage: D1Storage,
    retryDelayMs = 250,
    fetchFn: typeof globalThis.fetch = globalThis.fetch.bind(globalThis)
  ) {
    this.storage = storage;
    this.retryDelayMs = Math.max(0, retryDelayMs);
    this.fetchFn = fetchFn;
  }

  async dispatch(
    environmentId: string,
    event: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    const webhooks = await this.storage.listWebhooksWithSecrets(environmentId);
    const matching = webhooks.filter(
      (wh) =>
        wh.enabled &&
        (wh.events.length === 0 || wh.events.includes("*") || wh.events.includes(event))
    );
    if (matching.length === 0) {
      return;
    }

    await Promise.allSettled(
      matching.map((wh) => this.deliverWithRetry(wh, event, payload))
    );
  }

  async sendTest(environmentId: string, webhookId: string): Promise<WebhookDeliveryRecord> {
    const webhooks = await this.storage.listWebhooksWithSecrets(environmentId);
    const match = webhooks.find((wh) => wh.id === webhookId);
    if (!match) {
      throw new Error(`Webhook "${webhookId}" not found.`);
    }
    return this.deliverWithRetry(match, "webhook.test", {
      environmentId,
      webhookId,
      message: "Pallattu Flags webhook test delivery",
    });
  }

  private async deliverWithRetry(
    webhook: CreatedWebhook,
    event: string,
    payload: Record<string, unknown>
  ): Promise<WebhookDeliveryRecord> {
    const maxAttempts = 3;
    const deliveryId = crypto.randomUUID();
    const rawBody = JSON.stringify({
      id: deliveryId,
      event,
      environmentId: webhook.environmentId,
      timestamp: new Date().toISOString(),
      payload,
    });

    let lastRecord!: WebhookDeliveryRecord;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = await signWebhookPayload(webhook.secret, timestamp, rawBody);
      let statusCode: number | null = null;
      let success = false;
      let errorMsg: string | null = null;

      try {
        const res = await this.fetchFn(webhook.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Pallattu-Event": event,
            "X-Pallattu-Timestamp": timestamp,
            "X-Pallattu-Delivery": deliveryId,
            "X-Pallattu-Signature": signature,
          },
          body: rawBody,
          signal: AbortSignal.timeout(5000),
        });
        statusCode = res.status;
        success = res.ok;
        if (!res.ok) {
          errorMsg = `HTTP ${res.status}`;
        }
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
      }

      lastRecord = await this.storage.recordWebhookDelivery({
        webhookId: webhook.id,
        event,
        statusCode,
        success,
        attempt,
        error: errorMsg,
      });

      const retriable =
        !success && (statusCode === null || statusCode >= 500 || statusCode === 429);
      if (success || !retriable || attempt === maxAttempts) {
        return lastRecord;
      }

      if (this.retryDelayMs > 0) {
        await new Promise<void>((r) => setTimeout(r, this.retryDelayMs * attempt));
      }
    }

    return lastRecord;
  }
}
