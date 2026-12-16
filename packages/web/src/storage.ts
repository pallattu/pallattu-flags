import type { OfrepFlagEntry, StorageLike, WebEvaluationContext } from "./types.js";

interface StoredSnapshot {
  etag?: string;
  flags: Record<string, OfrepFlagEntry>;
}

export function getDefaultStorage(): StorageLike | null {
  try {
    const candidate = (globalThis as { localStorage?: StorageLike }).localStorage;
    return candidate ?? null;
  } catch {
    return null;
  }
}

export function buildCacheKey(
  prefix: string,
  serverUrl: string | undefined,
  context: WebEvaluationContext
): string {
  const target = typeof context.targetingKey === "string" ? context.targetingKey : "anon";
  return `${prefix}:${serverUrl ?? "local"}:${target}`;
}

export function loadCachedFlags(
  storage: StorageLike | null,
  key: string | null
): StoredSnapshot | null {
  if (!storage || !key) {
    return null;
  }
  try {
    const raw = storage.getItem(key);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as StoredSnapshot).flags === "object" &&
      (parsed as StoredSnapshot).flags !== null
    ) {
      return parsed as StoredSnapshot;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveCachedFlags(
  storage: StorageLike | null,
  key: string | null,
  snapshot: StoredSnapshot
): void {
  if (!storage || !key) {
    return;
  }
  try {
    storage.setItem(key, JSON.stringify(snapshot));
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}
