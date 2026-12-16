import {
  buildCacheKey,
  getDefaultStorage,
  loadCachedFlags,
  saveCachedFlags,
} from "./storage.js";
import type {
  OfrepFlagEntry,
  PallattuWebClientOptions,
  StorageLike,
  WebClientEvent,
  WebClientEventListener,
  WebErrorCode,
  WebEvaluationContext,
  WebEvaluationDetails,
  WebEvaluationReason,
  WebSyncMode,
} from "./types.js";

function normalizeFlags(
  input: OfrepFlagEntry[] | Record<string, OfrepFlagEntry> | undefined
): Record<string, OfrepFlagEntry> {
  if (!input) {
    return {};
  }
  if (Array.isArray(input)) {
    const map: Record<string, OfrepFlagEntry> = {};
    for (const item of input) {
      if (item && typeof item.key === "string") {
        map[item.key] = item;
      }
    }
    return map;
  }
  return { ...input };
}

function matchesType(kind: "boolean" | "string" | "number" | "object", val: unknown): boolean {
  switch (kind) {
    case "boolean":
      return typeof val === "boolean";
    case "string":
      return typeof val === "string";
    case "number":
      return typeof val === "number" && Number.isFinite(val);
    case "object":
      return typeof val === "object" && val !== null;
  }
}

function normalizeReason(raw: string | undefined, fallback: WebEvaluationReason): WebEvaluationReason {
  if (
    raw === "STATIC" ||
    raw === "DEFAULT" ||
    raw === "TARGETING_MATCH" ||
    raw === "SPLIT" ||
    raw === "DISABLED" ||
    raw === "CACHED" ||
    raw === "ERROR"
  ) {
    return raw;
  }
  return fallback;
}

/**
 * Zero-dependency browser client targeting OFREP (/ofrep/v1) with synchronous
 * localStorage hydration, ETag conditional polling, and SSE invalidation.
 */
export class PallattuWebClient {
  private readonly serverUrl?: string;
  private readonly apiKey?: string;
  private readonly syncMode: WebSyncMode;
  private readonly pollIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly cachePrefix: string | false;
  private readonly storage: StorageLike | null;
  private readonly fetchFn: typeof globalThis.fetch;

  private context: WebEvaluationContext;
  private flags: Record<string, OfrepFlagEntry> = {};
  private etag: string | null = null;
  private hasLoaded = false;
  private started = false;
  private closed = false;
  private readyResolved = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private sseAbort: AbortController | null = null;
  private sseAttempts = 0;
  private overrides = new Map<string, unknown>();

  private readonly readyPromise: Promise<void>;
  private resolveReady!: () => void;

  private readonly listeners = {
    ready: new Set<WebClientEventListener<"ready">>(),
    change: new Set<WebClientEventListener<"change">>(),
    error: new Set<WebClientEventListener<"error">>(),
  };

  constructor(options: PallattuWebClientOptions = {}) {
    this.serverUrl = options.serverUrl?.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.context = options.context ? { ...options.context } : {};
    this.syncMode = options.syncMode ?? (this.serverUrl ? "polling" : "manual");
    this.pollIntervalMs = options.pollIntervalMs ?? 30_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5_000;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1_000;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 30_000;
    this.cachePrefix = options.cacheKey === undefined ? "pallattu_flags_v1" : options.cacheKey;
    this.storage = options.storage === undefined ? getDefaultStorage() : options.storage;
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);

    this.readyPromise = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });

    if (options.initialFlags !== undefined) {
      this.flags = normalizeFlags(options.initialFlags);
      this.hasLoaded = true;
    } else {
      const cached = loadCachedFlags(this.storage, this.currentCacheKey());
      if (cached) {
        this.flags = cached.flags;
        this.etag = cached.etag ?? null;
        this.hasLoaded = true;
      }
    }

    if (this.syncMode === "manual" || !this.serverUrl) {
      this.markReady();
    } else if (options.autoStart !== false) {
      this.start();
    }
  }

  ready(): Promise<void> {
    return this.readyPromise;
  }

  start(): void {
    if (this.started || this.closed || this.syncMode === "manual" || !this.serverUrl) {
      return;
    }
    this.started = true;
    if (this.syncMode === "polling") {
      void this.runPollingCycle();
    } else if (this.syncMode === "sse") {
      void this.refresh();
      void this.runSseLoop();
    }
  }

  close(): void {
    this.closed = true;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.sseAbort) {
      this.sseAbort.abort();
      this.sseAbort = null;
    }
    this.markReady();
  }

  getContext(): WebEvaluationContext {
    return { ...this.context };
  }

  /** Replaces evaluation context and triggers a fresh OFREP fetch if serverUrl is set. */
  async setContext(nextContext: WebEvaluationContext): Promise<boolean> {
    this.context = { ...nextContext };
    this.etag = null;
    const cached = loadCachedFlags(this.storage, this.currentCacheKey());
    if (cached) {
      this.applyFlags(cached.flags, cached.etag ?? null, false);
    }
    if (!this.serverUrl) {
      return false;
    }
    return this.refresh();
  }

  /** Replaces flags locally without a network request (useful for SSR hydration or tests). */
  setFlags(flags: OfrepFlagEntry[] | Record<string, OfrepFlagEntry>): void {
    this.applyFlags(normalizeFlags(flags), null, true);
    this.markReady();
  }

  getAllFlags(): Record<string, OfrepFlagEntry> {
    return { ...this.flags };
  }

  /** Fetches evaluated flags for the current context via POST /ofrep/v1/evaluate/flags. */
  async refresh(): Promise<boolean> {
    if (!this.serverUrl) {
      return false;
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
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
      const response = await this.fetchFn(`${this.serverUrl}/ofrep/v1/evaluate/flags`, {
        method: "POST",
        headers,
        body: JSON.stringify({ context: this.context }),
        signal: controller.signal,
      });

      if (response.status === 304) {
        return false;
      }
      if (!response.ok) {
        throw new Error(`OFREP evaluation failed with HTTP ${response.status}`);
      }

      const payload = (await response.json()) as { flags?: OfrepFlagEntry[] };
      const nextFlags = normalizeFlags(payload.flags ?? []);
      const nextEtag = response.headers.get("etag")?.replace(/^"|"$/g, "") ?? null;
      this.applyFlags(nextFlags, nextEtag, true);
      return true;
    } catch (err) {
      this.emitError(err instanceof Error ? err : new Error(String(err)));
      return false;
    } finally {
      clearTimeout(timeoutId);
      this.markReady();
    }
  }

  on<E extends WebClientEvent>(event: E, listener: WebClientEventListener<E>): () => void {
    const bucket = this.listeners[event] as Set<WebClientEventListener<E>>;
    bucket.add(listener);
    return () => {
      bucket.delete(listener);
    };
  }

  evaluateBoolean(flagKey: string, defaultValue: boolean): WebEvaluationDetails<boolean> {
    return this.resolve(flagKey, "boolean", defaultValue);
  }

  evaluateString(flagKey: string, defaultValue: string): WebEvaluationDetails<string> {
    return this.resolve(flagKey, "string", defaultValue);
  }

  evaluateNumber(flagKey: string, defaultValue: number): WebEvaluationDetails<number> {
    return this.resolve(flagKey, "number", defaultValue);
  }

  evaluateObject<T extends Record<string, unknown> | unknown[]>(
    flagKey: string,
    defaultValue: T
  ): WebEvaluationDetails<T> {
    return this.resolve(flagKey, "object", defaultValue);
  }

  getBooleanValue(flagKey: string, defaultValue: boolean): boolean {
    return this.evaluateBoolean(flagKey, defaultValue).value;
  }

  getStringValue(flagKey: string, defaultValue: string): string {
    return this.evaluateString(flagKey, defaultValue).value;
  }

  getNumberValue(flagKey: string, defaultValue: number): number {
    return this.evaluateNumber(flagKey, defaultValue).value;
  }

  getObjectValue<T extends Record<string, unknown> | unknown[]>(
    flagKey: string,
    defaultValue: T
  ): T {
    return this.evaluateObject(flagKey, defaultValue).value;
  }

  setOverride(flagKey: string, value: unknown): void {
    this.overrides.set(flagKey, value);
    this.notifyChange(this.flags);
  }

  clearOverride(flagKey: string): void {
    if (this.overrides.delete(flagKey)) {
      this.notifyChange(this.flags);
    }
  }

  clearAllOverrides(): void {
    if (this.overrides.size > 0) {
      this.overrides.clear();
      this.notifyChange(this.flags);
    }
  }

  getOverrides(): Record<string, unknown> {
    return Object.fromEntries(this.overrides.entries());
  }

  applyUrlOverrides(
    search: string = typeof window !== "undefined" ? window.location.search : "",
    prefix = "pf_flag_"
  ): number {
    if (!search) {
      return 0;
    }
    const params = new URLSearchParams(search);
    let count = 0;
    for (const [k, raw] of params.entries()) {
      if (!k.startsWith(prefix)) continue;
      const flagKey = k.slice(prefix.length);
      if (!flagKey) continue;
      let parsed: unknown = raw;
      if (raw === "true") parsed = true;
      else if (raw === "false") parsed = false;
      else if (raw !== "" && /^-?\d+(\.\d+)?$/.test(raw)) parsed = Number(raw);
      else if (raw.startsWith("{") || raw.startsWith("[")) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = raw;
        }
      }
      this.overrides.set(flagKey, parsed);
      count += 1;
    }
    if (count > 0) {
      this.notifyChange(this.flags);
    }
    return count;
  }

  private notifyChange(previous: Record<string, OfrepFlagEntry>): void {
    for (const listener of this.listeners.change) {
      listener({ previous, current: this.flags });
    }
  }

  private resolve<T>(
    flagKey: string,
    expectedType: "boolean" | "string" | "number" | "object",
    defaultValue: T
  ): WebEvaluationDetails<T> {
    if (this.overrides.has(flagKey)) {
      const overrideVal = this.overrides.get(flagKey);
      if (!matchesType(expectedType, overrideVal)) {
        return {
          flagKey,
          value: defaultValue,
          reason: "ERROR",
          errorCode: "TYPE_MISMATCH",
        };
      }
      return {
        flagKey,
        value: overrideVal as T,
        variant: "override",
        reason: "STATIC",
      };
    }

    const entry = Object.prototype.hasOwnProperty.call(this.flags, flagKey)
      ? this.flags[flagKey]
      : undefined;

    if (!entry) {
      return {
        flagKey,
        value: defaultValue,
        reason: "ERROR",
        errorCode: this.hasLoaded ? "FLAG_NOT_FOUND" : "PROVIDER_NOT_READY",
      };
    }

    if (entry.errorCode) {
      return {
        flagKey,
        value: defaultValue,
        reason: "ERROR",
        errorCode: entry.errorCode as WebErrorCode,
        errorMessage: entry.errorDetails,
      };
    }

    if (!matchesType(expectedType, entry.value)) {
      return {
        flagKey,
        value: defaultValue,
        reason: "ERROR",
        errorCode: "TYPE_MISMATCH",
      };
    }

    return {
      flagKey,
      value: entry.value as T,
      variant: entry.variant,
      reason: normalizeReason(entry.reason, "DEFAULT"),
      flagMetadata: entry.metadata ? { ...entry.metadata } : undefined,
    };
  }

  private currentCacheKey(): string | null {
    if (this.cachePrefix === false) {
      return null;
    }
    return buildCacheKey(this.cachePrefix, this.serverUrl, this.context);
  }

  private applyFlags(
    nextFlags: Record<string, OfrepFlagEntry>,
    nextEtag: string | null,
    persist: boolean
  ): void {
    const previous = this.flags;
    this.flags = nextFlags;
    this.etag = nextEtag;
    this.hasLoaded = true;
    if (persist) {
      saveCachedFlags(this.storage, this.currentCacheKey(), {
        etag: nextEtag ?? undefined,
        flags: nextFlags,
      });
    }
    for (const listener of this.listeners.change) {
      listener({ previous, current: nextFlags });
    }
  }

  private markReady(): void {
    if (!this.readyResolved) {
      this.readyResolved = true;
      this.resolveReady();
      const snapshot = this.getAllFlags();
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
      const headers: Record<string, string> = { Accept: "text/event-stream" };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }

      try {
        const response = await this.fetchFn(`${this.serverUrl}/ofrep/v1/stream`, {
          method: "GET",
          headers,
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          throw new Error(`OFREP stream failed with HTTP ${response.status}`);
        }
        this.sseAttempts = 0;
        await this.consumeSse(response.body);
      } catch (err) {
        if (!this.closed) {
          this.emitError(err instanceof Error ? err : new Error(String(err)));
        }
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

  private async consumeSse(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "message";

    try {
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx).replace(/\r$/, "");
          buffer = buffer.slice(idx + 1);
          if (line === "") {
            if (eventName === "invalidate" || eventName === "snapshot") {
              await this.refresh();
            }
            eventName = "message";
          } else if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          }
          idx = buffer.indexOf("\n");
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}
