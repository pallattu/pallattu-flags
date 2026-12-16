/** Context attributes sent to OFREP evaluation endpoints. */
export type WebContextValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | WebContextValue[]
  | { [key: string]: WebContextValue };

export interface WebEvaluationContext {
  targetingKey?: string;
  [key: string]: WebContextValue;
}

export type WebFlagMetadata = Record<string, string | number | boolean>;

export type WebEvaluationReason =
  | "STATIC"
  | "DEFAULT"
  | "TARGETING_MATCH"
  | "SPLIT"
  | "DISABLED"
  | "CACHED"
  | "ERROR";

export type WebErrorCode =
  | "PROVIDER_NOT_READY"
  | "FLAG_NOT_FOUND"
  | "PARSE_ERROR"
  | "TYPE_MISMATCH"
  | "GENERAL";

/** Single evaluated flag entry returned by POST /ofrep/v1/evaluate/flags. */
export interface OfrepFlagEntry<T = unknown> {
  key: string;
  value: T;
  variant?: string;
  reason?: string;
  metadata?: WebFlagMetadata;
  errorCode?: string;
  errorDetails?: string;
}

export interface WebEvaluationDetails<T> {
  flagKey: string;
  value: T;
  variant?: string;
  reason: WebEvaluationReason;
  errorCode?: WebErrorCode;
  errorMessage?: string;
  flagMetadata?: WebFlagMetadata;
}

export type WebSyncMode = "polling" | "sse" | "manual";

export type WebClientEvent = "ready" | "change" | "error";

export interface WebClientEventPayloads {
  ready: Record<string, OfrepFlagEntry>;
  change: {
    previous: Record<string, OfrepFlagEntry>;
    current: Record<string, OfrepFlagEntry>;
  };
  error: Error;
}

export type WebClientEventListener<E extends WebClientEvent> = (
  payload: WebClientEventPayloads[E]
) => void;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface PallattuWebClientOptions {
  /** Base URL of the Pallattu Flags server. */
  serverUrl?: string;
  /** Client API key sent as Bearer token. */
  apiKey?: string;
  /** Initial evaluation context. */
  context?: WebEvaluationContext;
  /** Optional preloaded flag entries (e.g. from SSR). */
  initialFlags?: OfrepFlagEntry[] | Record<string, OfrepFlagEntry>;
  /** Sync mode: "polling", "sse", or "manual". Defaults to "polling" when serverUrl is set. */
  syncMode?: WebSyncMode;
  /** Polling interval in milliseconds. Defaults to 30000. */
  pollIntervalMs?: number;
  /** Request timeout in milliseconds. Defaults to 5000. */
  requestTimeoutMs?: number;
  /** Base SSE reconnect delay in milliseconds. Defaults to 1000. */
  reconnectBaseDelayMs?: number;
  /** Max SSE reconnect delay in milliseconds. Defaults to 30000. */
  reconnectMaxDelayMs?: number;
  /** Storage key prefix or false to disable localStorage caching. */
  cacheKey?: string | false;
  /** Optional storage override for SSR or tests. */
  storage?: StorageLike | null;
  /** Custom fetch implementation for tests or custom runtimes. */
  fetch?: typeof globalThis.fetch;
  /** Auto-start syncing when serverUrl is provided. Defaults to true. */
  autoStart?: boolean;
}
