import { createHash } from "node:crypto";
import type { FlagsDocument } from "@pallattu/flags";
import type {
  AuditChainVerification,
  AuditEntry,
  AuditFilter,
  ChangeRequestDiff,
  FlagTelemetrySummary,
} from "../types.js";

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

export function buildDocumentAuditDetails(
  previous: FlagsDocument | undefined,
  next: FlagsDocument,
  action: string,
  target: string,
  revision: string
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    revision,
    flagCount: Object.keys(next.flags).length,
  };
  if (!previous) {
    return base;
  }
  base.diff = computeChangeRequestDiff(previous, next);
  if (action.startsWith("flag.")) {
    base.before = previous.flags[target] ?? null;
    base.after = next.flags[target] ?? null;
  } else if (action.startsWith("segment.")) {
    base.before = (previous.segments ?? {})[target] ?? null;
    base.after = (next.segments ?? {})[target] ?? null;
  }
  return base;
}

export function computeAuditEntryHash(input: {
  prevHash: string;
  environmentId: string | null;
  actor: string;
  action: string;
  target: string;
  detailsJson: string;
  createdAt: string;
}): string {
  const material = [
    input.prevHash,
    input.environmentId ?? "",
    input.actor,
    input.action,
    input.target,
    input.detailsJson,
    input.createdAt,
  ].join("\n");
  return createHash("sha256").update(material).digest("hex");
}

export function verifyAuditRows(
  rows: Array<{
    id: number;
    environmentId: string | null;
    actor: string;
    action: string;
    target: string;
    detailsJson: string;
    prevHash: string;
    entryHash: string;
    createdAt: string;
  }>
): AuditChainVerification {
  let expectedPrev = "";
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (i > 0 && row.prevHash !== expectedPrev) {
      return { valid: false, checked: i + 1, brokenAtId: row.id };
    }
    const recomputed = computeAuditEntryHash({
      prevHash: row.prevHash,
      environmentId: row.environmentId,
      actor: row.actor,
      action: row.action,
      target: row.target,
      detailsJson: row.detailsJson,
      createdAt: row.createdAt,
    });
    if (row.entryHash !== recomputed) {
      return { valid: false, checked: i + 1, brokenAtId: row.id };
    }
    expectedPrev = row.entryHash;
  }
  return { valid: true, checked: rows.length };
}

function csvCell(val: unknown): string {
  const s = val === null || val === undefined ? "" : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function formatAuditCsv(entries: AuditEntry[]): string {
  const header = "id,createdAt,environmentId,actor,action,target,entryHash,details";
  const lines = entries.map((e) =>
    [
      csvCell(e.id),
      csvCell(e.createdAt),
      csvCell(e.environmentId ?? ""),
      csvCell(e.actor),
      csvCell(e.action),
      csvCell(e.target),
      csvCell(e.entryHash),
      csvCell(JSON.stringify(e.details)),
    ].join(",")
  );
  return `${[header, ...lines].join("\n")}\n`;
}

export function normalizeAuditFilter(
  filterOrEnvId?: string | AuditFilter,
  limitArg = 50
): AuditFilter & { limit: number } {
  if (typeof filterOrEnvId === "string" || filterOrEnvId === undefined) {
    return {
      environmentId: filterOrEnvId,
      limit: Math.max(1, Math.min(200, limitArg)),
    };
  }
  return {
    ...filterOrEnvId,
    limit: Math.max(1, Math.min(200, filterOrEnvId.limit ?? limitArg)),
  };
}

export function buildAuditWhereSql(
  filter: AuditFilter & { limit: number },
  pgStyle: boolean
): { whereSql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const p = (val: unknown): string => {
    params.push(val);
    return pgStyle ? `$${params.length}` : "?";
  };

  if (filter.environmentId) {
    clauses.push(`environment_id = ${p(filter.environmentId)}`);
  }
  if (filter.actor) {
    clauses.push(`actor = ${p(filter.actor)}`);
  }
  if (filter.action) {
    clauses.push(`action = ${p(filter.action)}`);
  }
  if (filter.target) {
    clauses.push(`target = ${p(filter.target)}`);
  }
  if (filter.from) {
    clauses.push(`created_at >= ${p(filter.from)}`);
  }
  if (filter.to) {
    clauses.push(`created_at <= ${p(filter.to)}`);
  }
  if (typeof filter.beforeId === "number" && Number.isFinite(filter.beforeId)) {
    clauses.push(`id < ${p(filter.beforeId)}`);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  params.push(filter.limit);
  return { whereSql, params };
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

export function validateWebhookUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Webhook url must use http:// or https://.");
  }
  return parsed.toString();
}
