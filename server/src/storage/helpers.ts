import type { FlagsDocument } from "@pallattu/flags";
import type { ChangeRequestDiff, FlagTelemetrySummary } from "../types.js";

function diffRecordKeys(
  left: Record<string, unknown>,
  right: Record<string, unknown>
): { added: string[]; removed: string[]; modified: string[] } {
  const leftKeys = new Set(Object.keys(left));
  const rightKeys = new Set(Object.keys(right));
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];

  for (const key of rightKeys) {
    if (!leftKeys.has(key)) {
      added.push(key);
    } else if (JSON.stringify(left[key]) !== JSON.stringify(right[key])) {
      modified.push(key);
    }
  }
  for (const key of leftKeys) {
    if (!rightKeys.has(key)) {
      removed.push(key);
    }
  }

  added.sort();
  removed.sort();
  modified.sort();
  return { added, removed, modified };
}

export function computeChangeRequestDiff(
  current: FlagsDocument,
  proposed: FlagsDocument
): ChangeRequestDiff {
  const flagsDiff = diffRecordKeys(current.flags, proposed.flags);
  const segDiff = diffRecordKeys(current.segments ?? {}, proposed.segments ?? {});
  return {
    addedFlags: flagsDiff.added,
    removedFlags: flagsDiff.removed,
    modifiedFlags: flagsDiff.modified,
    addedSegments: segDiff.added,
    removedSegments: segDiff.removed,
    modifiedSegments: segDiff.modified,
  };
}

export interface TelemetryRow {
  flagKey: string;
  variant: string;
  count: number;
  lastEvaluatedAt: string;
}

export function buildTelemetrySummary(
  document: FlagsDocument,
  rows: TelemetryRow[],
  staleDays = 30
): FlagTelemetrySummary[] {
  const byFlag = new Map<
    string,
    { total: number; variants: Record<string, number>; lastEvaluatedAt: string | null }
  >();

  for (const flagKey of Object.keys(document.flags)) {
    byFlag.set(flagKey, { total: 0, variants: {}, lastEvaluatedAt: null });
  }

  for (const row of rows) {
    let entry = byFlag.get(row.flagKey);
    if (!entry) {
      entry = { total: 0, variants: {}, lastEvaluatedAt: null };
      byFlag.set(row.flagKey, entry);
    }
    entry.total += row.count;
    entry.variants[row.variant] = (entry.variants[row.variant] ?? 0) + row.count;
    if (!entry.lastEvaluatedAt || row.lastEvaluatedAt > entry.lastEvaluatedAt) {
      entry.lastEvaluatedAt = row.lastEvaluatedAt;
    }
  }

  const cutoffMs = Date.now() - Math.max(0, staleDays) * 86_400_000;
  const summaries: FlagTelemetrySummary[] = [];

  for (const [flagKey, entry] of byFlag.entries()) {
    const stale =
      entry.total === 0 ||
      entry.lastEvaluatedAt === null ||
      Date.parse(entry.lastEvaluatedAt) < cutoffMs;
    summaries.push({
      flagKey,
      totalEvaluations: entry.total,
      variants: entry.variants,
      lastEvaluatedAt: entry.lastEvaluatedAt,
      stale,
    });
  }

  summaries.sort((a, b) => a.flagKey.localeCompare(b.flagKey));
  return summaries;
}
