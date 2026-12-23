import type { UiFlagDefinition } from "./api.js";

export const ALL_OPERATORS = [
  "eq",
  "neq",
  "in",
  "notIn",
  "contains",
  "notContains",
  "startsWith",
  "endsWith",
  "gt",
  "gte",
  "lt",
  "lte",
  "semverEq",
  "semverGt",
  "semverGte",
  "semverLt",
  "semverLte",
  "exists",
  "matches",
] as const;

export const OPERATOR_LABELS: Record<(typeof ALL_OPERATORS)[number], string> = {
  eq: "equals (eq)",
  neq: "not equals (neq)",
  in: "in list (in)",
  notIn: "not in list (notIn)",
  contains: "contains",
  notContains: "does not contain (notContains)",
  startsWith: "starts with (startsWith)",
  endsWith: "ends with (endsWith)",
  gt: "> (gt)",
  gte: ">= (gte)",
  lt: "< (lt)",
  lte: "<= (lte)",
  semverEq: "version = (semverEq)",
  semverGt: "version > (semverGt)",
  semverGte: "version >= (semverGte)",
  semverLt: "version < (semverLt)",
  semverLte: "version <= (semverLte)",
  exists: "exists",
  matches: "regex matches (matches)",
};

export function parseConditionValueForJson(operator: string, raw: string): unknown {
  return parseConditionValue(operator, raw);
}

export interface VisualVariantRow {
  key: string;
  rawValue: string;
}

export interface VisualConditionRow {
  attribute: string;
  operator: string;
  rawValue: string;
}

export interface VisualRolloutAllocation {
  variant: string;
  percent: number;
}

export interface VisualRule {
  id: string;
  segments: string[];
  conditions: VisualConditionRow[];
  mode: "variant" | "rollout";
  variant: string;
  salt: string;
  bucketBy: string;
  allocations: VisualRolloutAllocation[];
}

export interface VisualPrerequisiteRow {
  flagKey: string;
  variant: string;
}

export interface VisualFlagState {
  type: UiFlagDefinition["type"];
  state: UiFlagDefinition["state"];
  variants: VisualVariantRow[];
  defaultVariant: string;
  disabledVariant: string;
  archived: boolean;
  extraMetadata: Record<string, string | number | boolean>;
  prerequisites: VisualPrerequisiteRow[];
  rules: VisualRule[];
}

interface RawRuleShape {
  id?: string;
  segments?: string[];
  conditions?: Array<{ attribute: string; operator: string; value?: unknown }>;
  variant?: string;
  rollout?: {
    salt?: string;
    bucketBy?: string;
    allocations?: Array<{ variant: string; weight: number }>;
  };
}

function formatInputValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value);
}

function parseVariantValue(type: UiFlagDefinition["type"], raw: string): unknown {
  const trimmed = raw.trim();
  if (type === "boolean") {
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
    throw new Error(`Boolean variant value must be "true" or "false" (got "${raw}").`);
  }
  if (type === "number") {
    const num = Number(trimmed);
    if (!trimmed || !Number.isFinite(num)) {
      throw new Error(`Number variant value must be numeric (got "${raw}").`);
    }
    return num;
  }
  if (type === "object") {
    return JSON.parse(trimmed) as unknown;
  }
  return raw;
}

function parseConditionValue(operator: string, raw: string): unknown {
  const trimmed = raw.trim();
  if (operator === "exists") {
    return trimmed !== "false";
  }
  if (operator === "in" || operator === "notIn") {
    if (trimmed.startsWith("[")) {
      return JSON.parse(trimmed) as unknown[];
    }
    return trimmed
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }
  if (operator === "gt" || operator === "gte" || operator === "lt" || operator === "lte") {
    const num = Number(trimmed);
    if (!Number.isFinite(num)) {
      throw new Error(`Numeric operator "${operator}" requires a finite number.`);
    }
    return num;
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed !== "" && /^-?\d+(\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  return raw;
}

export function deserializeVisualFlag(flag?: UiFlagDefinition): VisualFlagState {
  if (!flag) {
    return {
      type: "boolean",
      state: "ENABLED",
      variants: [
        { key: "on", rawValue: "true" },
        { key: "off", rawValue: "false" },
      ],
      defaultVariant: "off",
      disabledVariant: "",
      archived: false,
      extraMetadata: {},
      prerequisites: [],
      rules: [],
    };
  }

  const extraMetadata: Record<string, string | number | boolean> = {};
  for (const [mk, mv] of Object.entries(flag.metadata ?? {})) {
    if (mk !== "archived") {
      extraMetadata[mk] = mv;
    }
  }
  const archived = flag.metadata?.archived === true;
  const prerequisites: VisualPrerequisiteRow[] = (flag.prerequisites ?? []).map((p) => ({
    flagKey: p.flagKey,
    variant: p.variant,
  }));

  const variants: VisualVariantRow[] = Object.entries(flag.variants).map(([key, val]) => ({
    key,
    rawValue: flag.type === "object" ? JSON.stringify(val) : String(val),
  }));

  const variantKeys = variants.map((v) => v.key);
  const firstVariant = variantKeys[0] ?? "";

  const rules: VisualRule[] = ((flag.rules ?? []) as RawRuleShape[]).map((r) => {
    const isRollout = Boolean(r.rollout);
    return {
      id: r.id ?? "",
      segments: Array.isArray(r.segments) ? [...r.segments] : [],
      conditions: Array.isArray(r.conditions)
        ? r.conditions.map((c) => ({
            attribute: c.attribute ?? "",
            operator: c.operator ?? "eq",
            rawValue:
              c.value === undefined
                ? ""
                : Array.isArray(c.value)
                  ? c.value.join(", ")
                  : formatInputValue(c.value),
          }))
        : [],
      mode: isRollout ? "rollout" : "variant",
      variant: r.variant ?? firstVariant,
      salt: r.rollout?.salt ?? "",
      bucketBy: r.rollout?.bucketBy ?? "",
      allocations: Array.isArray(r.rollout?.allocations)
        ? r.rollout!.allocations!.map((a) => ({
            variant: a.variant,
            percent: Math.round((a.weight / 1000) * 10) / 10,
          }))
        : variantKeys.map((vk, idx) => ({
            variant: vk,
            percent: idx === 0 ? 50 : 0,
          })),
    };
  });

  return {
    type: flag.type,
    state: flag.state,
    variants,
    defaultVariant: flag.defaultVariant,
    disabledVariant: flag.disabledVariant ?? "",
    archived,
    extraMetadata,
    prerequisites,
    rules,
  };
}

export function serializeVisualFlag(visual: VisualFlagState): UiFlagDefinition {
  const variants: Record<string, unknown> = {};
  for (const row of visual.variants) {
    const k = row.key.trim();
    if (!k) continue;
    variants[k] = parseVariantValue(visual.type, row.rawValue);
  }

  const rules: RawRuleShape[] = visual.rules.map((r) => {
    const rule: RawRuleShape = {};
    if (r.id.trim()) {
      rule.id = r.id.trim();
    }
    if (r.segments.length > 0) {
      rule.segments = [...r.segments];
    }
    const nonEmptyConditions = r.conditions
      .filter((c) => c.attribute.trim().length > 0)
      .map((c) => ({
        attribute: c.attribute.trim(),
        operator: c.operator,
        value: parseConditionValue(c.operator, c.rawValue),
      }));
    if (nonEmptyConditions.length > 0) {
      rule.conditions = nonEmptyConditions;
    }

    if (r.mode === "rollout") {
      const allocations = r.allocations
        .filter((a) => a.variant.trim().length > 0 && a.percent > 0)
        .map((a) => ({
          variant: a.variant.trim(),
          weight: Math.round(a.percent * 1000),
        }));
      rule.rollout = {
        ...(r.salt.trim() ? { salt: r.salt.trim() } : {}),
        ...(r.bucketBy.trim() ? { bucketBy: r.bucketBy.trim() } : {}),
        allocations,
      };
    } else {
      rule.variant = r.variant;
    }

    return rule;
  });

  const metadata: Record<string, string | number | boolean> = {
    ...visual.extraMetadata,
    ...(visual.archived ? { archived: true } : {}),
  };
  const prerequisites = visual.prerequisites
    .map((p) => ({ flagKey: p.flagKey.trim(), variant: p.variant.trim() }))
    .filter((p) => p.flagKey.length > 0 && p.variant.length > 0);

  return {
    type: visual.type,
    state: visual.state,
    variants,
    defaultVariant: visual.defaultVariant.trim(),
    ...(visual.disabledVariant.trim()
      ? { disabledVariant: visual.disabledVariant.trim() }
      : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...(prerequisites.length > 0 ? { prerequisites } : {}),
    rules,
  };
}
