import { FlagEvaluator } from "./evaluator.js";
import type {
  EvaluationContext,
  EvaluationDetails,
  FlagsDocument,
} from "./types.js";
import { assertValidFlagsDocument } from "./validator.js";

/** Transport mode used by PallattuFlagsClient to obtain rulesets. */
export type SyncMode = "static" | "polling" | "sse";

/** Events emitted by PallattuFlagsClient. */
export type ClientEvent = "ready" | "change" | "error";

export interface ClientEventPayloads {
  ready: FlagsDocument | null;
  change: { previous: FlagsDocument | null; current: FlagsDocument };
  error: Error;
}

export type ClientEventListener<E extends ClientEvent> = (
  payload: ClientEventPayloads[E]
) => void;

export interface TelemetryOptions {
  /** Enable batched evaluation telemetry uploads to POST /api/v1/sync/telemetry. */
  enabled?: boolean;
  /** Periodic flush interval in milliseconds. Defaults to 30000. */
  flushIntervalMs?: number;
  /** Flush early once total buffered evaluation count reaches this threshold. Defaults to 100. */
  maxBatchSize?: number;
}

export interface PallattuFlagsClientOptions {
  /** Optional initial or offline ruleset document. */
  initialDocument?: FlagsDocument;
  /** Base URL of the Pallattu Flags server (e.g., https://flags.internal). */
  serverUrl?: string;
  /** Server API key sent as a Bearer token. */
  apiKey?: string;
  /** Sync mode: "static", "polling", or "sse". Defaults to "polling" when serverUrl is set. */
  syncMode?: SyncMode;
  /** Interval in milliseconds for polling mode. Defaults to 30000. */
  pollIntervalMs?: number;
  /** HTTP request timeout in milliseconds. Defaults to 5000. */
  requestTimeoutMs?: number;
  /** Base reconnect delay in milliseconds for SSE mode. Defaults to 1000. */
  reconnectBaseDelayMs?: number;
  /** Maximum reconnect delay in milliseconds for SSE mode. Defaults to 30000. */
  reconnectMaxDelayMs?: number;
  /** Custom fetch implementation for tests or specialized runtimes. */
  fetch?: typeof globalThis.fetch;
  /** Start background syncing on construction when syncMode is not "static". Defaults to true. */
  autoStart?: boolean;
  /** Optional batched evaluation telemetry reporting to the control plane. */
  telemetry?: boolean | TelemetryOptions;
}

/**
 * Zero-dependency universal feature flag client supporting static, HTTP polling,
 * and Server-Sent Events (SSE) synchronization with stale-cache resilience.
 */
export class PallattuFlagsClient {
  private readonly serverUrl?: string;
  private readonly apiKey?: string;
  private readonly syncMode: SyncMode;
  private readonly pollIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly telemetryEnabled: boolean;
  private readonly telemetryFlushIntervalMs: number;
  private readonly telemetryMaxBatchSize: number;

  private evaluator: FlagEvaluator | null = null;
  private etag: string | null = null;
  private started = false;
  private closed = false;
  private readyResolved = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private telemetryTimer: ReturnType<typeof setTimeout> | null = null;
  private telemetryCounts = new Map<string, number>();
  private telemetryTotal = 0;
  private sseAbort: AbortController | null = null;
  private sseAttempts = 0;

  private readyPromise: Promise<void>;
  private resolveReady!: () => void;

  private readonly listeners: {
    ready: Set<ClientEventListener<"ready">>;
    change: Set<ClientEventListener<"change">>;
    error: Set<ClientEventListener<"error">>;
  } = {
    ready: new Set(),
    change: new Set(),
    error: new Set(),
  };

  constructor(options: PallattuFlagsClientOptions = {}) {
    this.serverUrl = options.serverUrl?.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.syncMode = options.syncMode ?? (this.serverUrl ? "polling" : "static");
    this.pollIntervalMs = options.pollIntervalMs ?? 30_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5_000;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1_000;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 30_000;
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);

    const telOpt = typeof options.telemetry === "object" ? options.telemetry : undefined;
    this.telemetryEnabled =
      options.telemetry === true || (telOpt !== undefined && telOpt.enabled !== false);
    this.telemetryFlushIntervalMs = telOpt?.flushIntervalMs ?? 30_000;
    this.telemetryMaxBatchSize = telOpt?.maxBatchSize ?? 100;

    this.readyPromise = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });

    if (options.initialDocument !== undefined) {
      const valid = assertValidFlagsDocument(options.initialDocument);
      this.evaluator = new FlagEvaluator(valid);
      this.etag = valid.revision;
      this.markReady();
    } else if (this.syncMode === "static") {
      this.markReady();
    }

    if (this.syncMode !== "static" && options.autoStart !== false) {
      this.start();
    }
  }

  /** Resolves once the client has completed its initial load or sync attempt. */
  ready(): Promise<void> {
    return this.readyPromise;
  }

  /** Starts background polling or SSE streaming if configured. */
  start(): void {
    if (this.started || this.closed || this.syncMode === "static") {
      return;
    }
    if (!this.serverUrl) {
      this.emitError(new Error("serverUrl is required when syncMode is not static."));
      this.markReady();
      return;
    }
    this.started = true;

    if (this.syncMode === "polling") {
      void this.runPollingCycle();
    } else if (this.syncMode === "sse") {
      void this.runSseLoop();
    }
    if (this.telemetryEnabled && this.telemetryFlushIntervalMs > 0) {
      this.scheduleTelemetryFlush();
    }
  }

  /** Stops all background timers and active SSE streams. */
  close(): void {
    this.closed = true;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.telemetryTimer !== null) {
      clearTimeout(this.telemetryTimer);
      this.telemetryTimer = null;
    }
    if (this.sseAbort) {
      this.sseAbort.abort();
      this.sseAbort = null;
    }
    if (this.telemetryEnabled && this.telemetryCounts.size > 0 && this.serverUrl) {
      void this.flushTelemetry();
    }
    this.markReady();
  }

  /** Returns the active FlagsDocument snapshot, or null if none is loaded yet. */
  getSnapshot(): FlagsDocument | null {
    return this.evaluator ? this.evaluator.getDocument() : null;
  }

  /** Validates and applies a new FlagsDocument snapshot locally. */
  updateDocument(document: FlagsDocument): void {
    const validated = assertValidFlagsDocument(document);
    const previous = this.evaluator ? this.evaluator.getDocument() : null;

    if (this.evaluator) {
      this.evaluator.setDocument(validated);
    } else {
      this.evaluator = new FlagEvaluator(validated);
    }
    this.etag = validated.revision;

    if (!previous || previous.revision !== validated.revision) {
      for (const listener of this.listeners.change) {
        listener({ previous, current: validated });
      }
    }
  }

  /** Performs a single conditional HTTP sync against GET /api/v1/sync/flags. */
  async refresh(): Promise<boolean> {
    if (!this.serverUrl) {
      return false;
    }
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    if (this.etag) {
      headers["If-None-Match"] = `"${this.etag}"`;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const response = await this.fetchFn(`${this.serverUrl}/api/v1/sync/flags`, {
        method: "GET",
        headers,
        signal: controller.signal,
      });

      if (response.status === 304) {
        return false;
      }
      if (!response.ok) {
        throw new Error(`Sync failed with HTTP ${response.status}`);
      }

      const payload: unknown = await response.json();
      const headerEtag = response.headers.get("etag")?.replace(/^"|"$/g, "");
      this.updateDocument(payload as FlagsDocument);
      if (headerEtag) {
        this.etag = headerEtag;
      }
      return true;
    } catch (err) {
      this.emitError(err instanceof Error ? err : new Error(String(err)));
      return false;
    } finally {
      clearTimeout(timeoutId);
      this.markReady();
    }
  }

  /** Registers an event listener and returns an unsubscribe callback. */
  on<E extends ClientEvent>(
    event: E,
    listener: ClientEventListener<E>
  ): () => void {
    const bucket = this.listeners[event] as Set<ClientEventListener<E>>;
    bucket.add(listener);
    return () => {
      bucket.delete(listener);
    };
  }

  evaluateBoolean(
    flagKey: string,
    defaultValue: boolean,
    context?: EvaluationContext
  ): EvaluationDetails<boolean> {
    if (!this.evaluator) {
      return this.notReadyResult(flagKey, defaultValue);
    }
    const res = this.evaluator.evaluateBoolean(flagKey, defaultValue, context);
    this.recordTelemetryResult(res);
    return res;
  }

  evaluateString(
    flagKey: string,
    defaultValue: string,
    context?: EvaluationContext
  ): EvaluationDetails<string> {
    if (!this.evaluator) {
      return this.notReadyResult(flagKey, defaultValue);
    }
    const res = this.evaluator.evaluateString(flagKey, defaultValue, context);
    this.recordTelemetryResult(res);
    return res;
  }

  evaluateNumber(
    flagKey: string,
    defaultValue: number,
    context?: EvaluationContext
  ): EvaluationDetails<number> {
    if (!this.evaluator) {
      return this.notReadyResult(flagKey, defaultValue);
    }
    const res = this.evaluator.evaluateNumber(flagKey, defaultValue, context);
    this.recordTelemetryResult(res);
    return res;
  }

  evaluateObject<T extends Record<string, unknown> | unknown[]>(
    flagKey: string,
    defaultValue: T,
    context?: EvaluationContext
  ): EvaluationDetails<T> {
    if (!this.evaluator) {
      return this.notReadyResult(flagKey, defaultValue);
    }
    const res = this.evaluator.evaluateObject(flagKey, defaultValue, context);
    this.recordTelemetryResult(res);
    return res;
  }

  evaluateAll(context?: EvaluationContext): Record<string, EvaluationDetails<unknown>> {
    if (!this.evaluator) {
      return {};
    }
    const all = this.evaluator.evaluateAll(context);
    for (const res of Object.values(all)) {
      this.recordTelemetryResult(res);
    }
    return all;
  }

  /** Flushes buffered flag evaluation counts to POST /api/v1/sync/telemetry. */
  async flushTelemetry(): Promise<boolean> {
    if (!this.serverUrl || this.telemetryCounts.size === 0) {
      return false;
    }
    const snapshot = this.telemetryCounts;
    this.telemetryCounts = new Map();
    this.telemetryTotal = 0;

    const evaluations = Array.from(snapshot.entries()).map(([composite, count]) => {
      const sep = composite.indexOf("\0");
      return {
        flagKey: composite.slice(0, sep),
        variant: composite.slice(sep + 1),
        count,
      };
    });

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const response = await this.fetchFn(`${this.serverUrl}/api/v1/sync/telemetry`, {
        method: "POST",
        headers,
        body: JSON.stringify({ evaluations }),
        signal: controller.signal,
      });
      if (!response.ok) {
        this.restoreTelemetry(snapshot);
        return false;
      }
      return true;
    } catch {
      this.restoreTelemetry(snapshot);
      return false;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  getBooleanValue(
    flagKey: string,
    defaultValue: boolean,
    context?: EvaluationContext
  ): boolean {
    return this.evaluateBoolean(flagKey, defaultValue, context).value;
  }

  getStringValue(
    flagKey: string,
    defaultValue: string,
    context?: EvaluationContext
  ): string {
    return this.evaluateString(flagKey, defaultValue, context).value;
  }

  getNumberValue(
    flagKey: string,
    defaultValue: number,
    context?: EvaluationContext
  ): number {
    return this.evaluateNumber(flagKey, defaultValue, context).value;
  }

  getObjectValue<T extends Record<string, unknown> | unknown[]>(
    flagKey: string,
    defaultValue: T,
    context?: EvaluationContext
  ): T {
    return this.evaluateObject(flagKey, defaultValue, context).value;
  }

  private recordTelemetryResult(details: EvaluationDetails<unknown>): void {
    if (!this.telemetryEnabled || !details.variant) {
      return;
    }
    const key = `${details.flagKey}\0${details.variant}`;
    if (!this.telemetryCounts.has(key) && this.telemetryCounts.size >= 10_000) {
      return;
    }
    this.telemetryCounts.set(key, (this.telemetryCounts.get(key) ?? 0) + 1);
    this.telemetryTotal += 1;
    if (this.telemetryTotal >= this.telemetryMaxBatchSize && this.serverUrl) {
      void this.flushTelemetry();
    }
  }

  private restoreTelemetry(batch: Map<string, number>): void {
    for (const [key, count] of batch.entries()) {
      if (!this.telemetryCounts.has(key) && this.telemetryCounts.size >= 10_000) {
        continue;
      }
      this.telemetryCounts.set(key, (this.telemetryCounts.get(key) ?? 0) + count);
      this.telemetryTotal += count;
    }
  }

  private scheduleTelemetryFlush(): void {
    if (this.closed) {
      return;
    }
    this.telemetryTimer = setTimeout(() => {
      void this.flushTelemetry().finally(() => {
        if (!this.closed) {
          this.scheduleTelemetryFlush();
        }
      });
    }, this.telemetryFlushIntervalMs);
    if (typeof this.telemetryTimer === "object" && "unref" in this.telemetryTimer) {
      (this.telemetryTimer as { unref?: () => void }).unref?.();
    }
  }

  private notReadyResult<T>(flagKey: string, defaultValue: T): EvaluationDetails<T> {
    return {
      flagKey,
      value: defaultValue,
      reason: "ERROR",
      errorCode: "PROVIDER_NOT_READY",
      errorMessage: "Flags snapshot is not loaded yet.",
    };
  }

  private markReady(): void {
    if (!this.readyResolved) {
      this.readyResolved = true;
      this.resolveReady();
      const snapshot = this.getSnapshot();
      for (const listener of this.listeners.ready) {
        listener(snapshot);
      }
    }
  }

  private emitError(error: Error): void {
    for (const listener of this.listeners.error) {
      listener(error);
    }
  }

  private async runPollingCycle(): Promise<void> {
    if (this.closed) {
      return;
    }
    await this.refresh();
    if (!this.closed) {
      this.pollTimer = setTimeout(() => {
        void this.runPollingCycle();
      }, this.pollIntervalMs);
    }
  }

  private async runSseLoop(): Promise<void> {
    while (!this.closed && this.serverUrl) {
      const controller = new AbortController();
      this.sseAbort = controller;

      const headers: Record<string, string> = {
        Accept: "text/event-stream",
      };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }
      if (this.etag) {
        headers["Last-Event-ID"] = this.etag;
      }

      try {
        const response = await this.fetchFn(`${this.serverUrl}/api/v1/sync/stream`, {
          method: "GET",
          headers,
          signal: controller.signal,
        });

        if (!response.ok || !response.body) {
          throw new Error(`SSE stream failed with HTTP ${response.status}`);
        }

        this.sseAttempts = 0;
        await this.consumeSseStream(response.body);
      } catch (err) {
        if (!this.closed) {
          this.emitError(err instanceof Error ? err : new Error(String(err)));
        }
        this.markReady();
      } finally {
        this.sseAbort = null;
      }

      if (this.closed) {
        break;
      }

      const backoff = Math.min(
        this.reconnectMaxDelayMs,
        this.reconnectBaseDelayMs * 2 ** Math.min(this.sseAttempts, 10)
      );
      this.sseAttempts += 1;
      const jitter = Math.floor(Math.random() * Math.max(1, backoff * 0.25));
      await new Promise<void>((resolve) => {
        this.pollTimer = setTimeout(resolve, backoff + jitter);
      });
    }
  }

  private async consumeSseStream(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "message";
    let dataLines: string[] = [];

    const dispatchEvent = () => {
      if (dataLines.length === 0) {
        eventName = "message";
        return;
      }
      const rawData = dataLines.join("\n");
      const currentEvent = eventName;
      eventName = "message";
      dataLines = [];

      if (currentEvent === "snapshot" || currentEvent === "message") {
        try {
          const parsed: unknown = JSON.parse(rawData);
          this.updateDocument(parsed as FlagsDocument);
        } catch (err) {
          this.emitError(err instanceof Error ? err : new Error(String(err)));
        } finally {
          this.markReady();
        }
      }
    };

    try {
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });

        let newlineIndex = buffer.indexOf("\n");
        while (newlineIndex !== -1) {
          const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
          buffer = buffer.slice(newlineIndex + 1);

          if (line === "") {
            dispatchEvent();
          } else if (line.startsWith(":")) {
            // SSE comment keepalive
          } else if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }

          newlineIndex = buffer.indexOf("\n");
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}
