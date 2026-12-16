import { computeBucket } from "./hash.js";
import { compareSemver } from "./semver.js";
import type {
  Condition,
  EvaluationContext,
  EvaluationDetails,
  EvaluationReason,
  FlagDefinition,
  FlagMetadata,
  FlagsDocument,
  FlagType,
  TargetingRule,
} from "./types.js";

const MAX_REGEX_LENGTH = 512;
const regexCache = new Map<string, RegExp | null>();

function getCompiledRegex(pattern: string): RegExp | null {
  if (pattern.length > MAX_REGEX_LENGTH) {
    return null;
  }
  if (regexCache.has(pattern)) {
    return regexCache.get(pattern) ?? null;
  }
  try {
    const compiled = new RegExp(pattern);
    if (regexCache.size >= 256) {
      regexCache.clear();
    }
    regexCache.set(pattern, compiled);
    return compiled;
  } catch {
    regexCache.set(pattern, null);
    return null;
  }
}

/** Resolves a top-level literal key first, then a dot-separated nested path. */
export function resolveAttribute(
  context: EvaluationContext | undefined | null,
  attribute: string
): unknown {
  if (!context || typeof context !== "object") {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(context, attribute)) {
    return context[attribute];
  }
  const parts = attribute.split(".");
  let current: unknown = context;
  for (const part of parts) {
    if (
      current === null ||
      current === undefined ||
      typeof current !== "object" ||
      Array.isArray(current)
    ) {
      return undefined;
    }
    const record = current as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(record, part)) {
      return undefined;
    }
    current = record[part];
  }
  return current;
}

function matchesExpectedType(flagType: FlagType, value: unknown): boolean {
  switch (flagType) {
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "object":
      return typeof value === "object" && value !== null;
  }
}

function evaluateCondition(
  condition: Condition,
  context: EvaluationContext | undefined
): boolean {
  const actual = resolveAttribute(context, condition.attribute);
  const target = condition.value;

  if (condition.operator === "exists") {
    const isPresent = actual !== undefined && actual !== null;
    return target === false ? !isPresent : isPresent;
  }

  if (actual === undefined || actual === null) {
    return false;
  }

  switch (condition.operator) {
    case "eq":
      return actual === target;
    case "neq":
      return actual !== target;
    case "in":
      return Array.isArray(target) && target.includes(actual);
    case "notIn":
      return Array.isArray(target) && !target.includes(actual);
    case "contains":
      if (typeof actual === "string" && typeof target === "string") {
        return actual.includes(target);
      }
      if (Array.isArray(actual)) {
        return actual.includes(target);
      }
      return false;
    case "notContains":
      if (typeof actual === "string" && typeof target === "string") {
        return !actual.includes(target);
      }
      if (Array.isArray(actual)) {
        return !actual.includes(target);
      }
      return false;
    case "startsWith":
      return (
        typeof actual === "string" &&
        typeof target === "string" &&
        actual.startsWith(target)
      );
    case "endsWith":
      return (
        typeof actual === "string" &&
        typeof target === "string" &&
        actual.endsWith(target)
      );
    case "gt":
      return (
        typeof actual === "number" &&
        typeof target === "number" &&
        Number.isFinite(actual) &&
        Number.isFinite(target) &&
        actual > target
      );
    case "gte":
      return (
        typeof actual === "number" &&
        typeof target === "number" &&
        Number.isFinite(actual) &&
        Number.isFinite(target) &&
        actual >= target
      );
    case "lt":
      return (
        typeof actual === "number" &&
        typeof target === "number" &&
        Number.isFinite(actual) &&
        Number.isFinite(target) &&
        actual < target
      );
    case "lte":
      return (
        typeof actual === "number" &&
        typeof target === "number" &&
        Number.isFinite(actual) &&
        Number.isFinite(target) &&
        actual <= target
      );
    case "semverEq":
    case "semverGt":
    case "semverGte":
    case "semverLt":
    case "semverLte": {
      if (typeof actual !== "string" || typeof target !== "string") {
        return false;
      }
      const cmp = compareSemver(actual, target);
      if (cmp === null) {
        return false;
      }
      if (condition.operator === "semverEq") return cmp === 0;
      if (condition.operator === "semverGt") return cmp > 0;
      if (condition.operator === "semverGte") return cmp >= 0;
      if (condition.operator === "semverLt") return cmp < 0;
      return cmp <= 0;
    }
    case "matches": {
      if (typeof actual !== "string" || typeof target !== "string") {
        return false;
      }
      const regex = getCompiledRegex(target);
      return regex !== null && regex.test(actual);
    }
    default:
      return false;
  }
}

function ruleMatchesContext(
  rule: TargetingRule,
  document: FlagsDocument,
  context: EvaluationContext | undefined
): boolean {
  if (rule.segments && rule.segments.length > 0) {
    for (const segName of rule.segments) {
      const segment = document.segments?.[segName];
      if (!segment) {
        return false;
      }
      for (const cond of segment.conditions) {
        if (!evaluateCondition(cond, context)) {
          return false;
        }
      }
    }
  }

  if (rule.conditions && rule.conditions.length > 0) {
    for (const cond of rule.conditions) {
      if (!evaluateCondition(cond, context)) {
        return false;
      }
    }
  }

  return true;
}

function resolveRolloutVariant(
  flagKey: string,
  rule: TargetingRule,
  context: EvaluationContext | undefined
): string | null {
  const rollout = rule.rollout;
  if (!rollout) {
    return null;
  }
  const bucketBy =
    rollout.bucketBy && rollout.bucketBy.length > 0 ? rollout.bucketBy : "targetingKey";
  const rawKey = resolveAttribute(context, bucketBy);
  if (
    typeof rawKey !== "string" &&
    typeof rawKey !== "number" &&
    typeof rawKey !== "boolean"
  ) {
    return null;
  }
  const keyStr = String(rawKey);
  if (keyStr.length === 0) {
    return null;
  }

  const salt = rollout.salt && rollout.salt.length > 0 ? rollout.salt : flagKey;
  const bucket = computeBucket(salt, keyStr);

  let cumulative = 0;
  for (const allocation of rollout.allocations) {
    cumulative += allocation.weight;
    if (bucket < cumulative) {
      return allocation.variant;
    }
  }
  return null;
}

function attachMetadata<T>(
  details: EvaluationDetails<T>,
  metadata: FlagMetadata | undefined
): EvaluationDetails<T> {
  if (metadata && Object.keys(metadata).length > 0) {
    return { ...details, flagMetadata: { ...metadata } };
  }
  return details;
}

function resolveVariant<T>(
  flagKey: string,
  flag: FlagDefinition,
  variantName: string,
  reason: EvaluationReason,
  expectedType: FlagType,
  defaultValue: T
): EvaluationDetails<T> {
  if (!Object.prototype.hasOwnProperty.call(flag.variants, variantName)) {
    return attachMetadata(
      {
        flagKey,
        value: defaultValue,
        reason: "ERROR",
        errorCode: "PARSE_ERROR",
        errorMessage: `Variant "${variantName}" not found on flag "${flagKey}".`,
      },
      flag.metadata
    );
  }
  const rawValue = flag.variants[variantName];
  if (!matchesExpectedType(expectedType, rawValue)) {
    return attachMetadata(
      {
        flagKey,
        value: defaultValue,
        reason: "ERROR",
        errorCode: "TYPE_MISMATCH",
        errorMessage: `Flag "${flagKey}" variant "${variantName}" is not a ${expectedType}.`,
      },
      flag.metadata
    );
  }
  return attachMetadata(
    {
      flagKey,
      value: rawValue as T,
      variant: variantName,
      reason,
    },
    flag.metadata
  );
}

function evaluateFlagInternal<T>(
  document: FlagsDocument,
  flagKey: string,
  expectedType: FlagType,
  defaultValue: T,
  context: EvaluationContext | undefined,
  visited: Set<string>
): EvaluationDetails<T> {
  const flag = Object.prototype.hasOwnProperty.call(document.flags, flagKey)
    ? document.flags[flagKey]
    : undefined;

  if (!flag) {
    return {
      flagKey,
      value: defaultValue,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
      errorMessage: `Flag "${flagKey}" not found.`,
    };
  }

  if (flag.type !== expectedType) {
    return attachMetadata(
      {
        flagKey,
        value: defaultValue,
        reason: "ERROR",
        errorCode: "TYPE_MISMATCH",
        errorMessage: `Flag "${flagKey}" has type "${flag.type}", expected "${expectedType}".`,
      },
      flag.metadata
    );
  }

  if (flag.state === "DISABLED") {
    const disabledVariant = flag.disabledVariant ?? flag.defaultVariant;
    return resolveVariant(
      flagKey,
      flag,
      disabledVariant,
      "DISABLED",
      expectedType,
      defaultValue
    );
  }

  const prerequisites = flag.prerequisites ?? [];
  if (prerequisites.length > 0) {
    const nextVisited = new Set(visited);
    nextVisited.add(flagKey);

    for (const prereq of prerequisites) {
      if (nextVisited.has(prereq.flagKey)) {
        return attachMetadata(
          {
            flagKey,
            value: defaultValue,
            reason: "ERROR",
            errorCode: "PARSE_ERROR",
            errorMessage: `Prerequisite cycle detected at "${prereq.flagKey}".`,
          },
          flag.metadata
        );
      }

      const prereqFlag = Object.prototype.hasOwnProperty.call(document.flags, prereq.flagKey)
        ? document.flags[prereq.flagKey]
        : undefined;
      if (!prereqFlag || prereqFlag.state !== "ENABLED") {
        const disabledVariant = flag.disabledVariant ?? flag.defaultVariant;
        return resolveVariant(
          flagKey,
          flag,
          disabledVariant,
          "DISABLED",
          expectedType,
          defaultValue
        );
      }

      const prereqDefault = prereqFlag.variants[prereqFlag.defaultVariant];
      const prereqRes = evaluateFlagInternal(
        document,
        prereq.flagKey,
        prereqFlag.type,
        prereqDefault,
        context,
        nextVisited
      );

      if (
        prereqRes.reason === "ERROR" &&
        prereqRes.errorCode === "PARSE_ERROR" &&
        prereqRes.errorMessage?.includes("Prerequisite cycle")
      ) {
        return attachMetadata(
          {
            flagKey,
            value: defaultValue,
            reason: "ERROR",
            errorCode: "PARSE_ERROR",
            errorMessage: prereqRes.errorMessage,
          },
          flag.metadata
        );
      }

      if (prereqRes.reason === "ERROR" || prereqRes.variant !== prereq.variant) {
        const disabledVariant = flag.disabledVariant ?? flag.defaultVariant;
        return resolveVariant(
          flagKey,
          flag,
          disabledVariant,
          "DISABLED",
          expectedType,
          defaultValue
        );
      }
    }
  }

  const rules = flag.rules ?? [];
  for (const rule of rules) {
    if (!ruleMatchesContext(rule, document, context)) {
      continue;
    }
    if (rule.variant !== undefined) {
      return resolveVariant(
        flagKey,
        flag,
        rule.variant,
        "TARGETING_MATCH",
        expectedType,
        defaultValue
      );
    }
    if (rule.rollout) {
      const splitVariant = resolveRolloutVariant(flagKey, rule, context);
      if (splitVariant !== null) {
        return resolveVariant(
          flagKey,
          flag,
          splitVariant,
          "SPLIT",
          expectedType,
          defaultValue
        );
      }
    }
  }

  const fallbackReason: EvaluationReason = rules.length === 0 ? "STATIC" : "DEFAULT";
  return resolveVariant(
    flagKey,
    flag,
    flag.defaultVariant,
    fallbackReason,
    expectedType,
    defaultValue
  );
}

/** Evaluates a single flag against a FlagsDocument v1 snapshot. */
export function evaluateFlag<T>(
  document: FlagsDocument,
  flagKey: string,
  expectedType: FlagType,
  defaultValue: T,
  context?: EvaluationContext
): EvaluationDetails<T> {
  return evaluateFlagInternal(
    document,
    flagKey,
    expectedType,
    defaultValue,
    context,
    new Set()
  );
}

/** Stateful local evaluator wrapping a FlagsDocument v1 ruleset. */
export class FlagEvaluator {
  private document: FlagsDocument;

  constructor(document: FlagsDocument) {
    this.document = document;
  }

  /** Returns the current ruleset document. */
  getDocument(): FlagsDocument {
    return this.document;
  }

  /** Replaces the active ruleset document atomically. */
  setDocument(document: FlagsDocument): void {
    this.document = document;
  }

  evaluateBoolean(
    flagKey: string,
    defaultValue: boolean,
    context?: EvaluationContext
  ): EvaluationDetails<boolean> {
    return evaluateFlag(this.document, flagKey, "boolean", defaultValue, context);
  }

  evaluateString(
    flagKey: string,
    defaultValue: string,
    context?: EvaluationContext
  ): EvaluationDetails<string> {
    return evaluateFlag(this.document, flagKey, "string", defaultValue, context);
  }

  evaluateNumber(
    flagKey: string,
    defaultValue: number,
    context?: EvaluationContext
  ): EvaluationDetails<number> {
    return evaluateFlag(this.document, flagKey, "number", defaultValue, context);
  }

  evaluateObject<T extends Record<string, unknown> | unknown[]>(
    flagKey: string,
    defaultValue: T,
    context?: EvaluationContext
  ): EvaluationDetails<T> {
    return evaluateFlag(this.document, flagKey, "object", defaultValue, context);
  }

  /** Evaluates every flag in the document for a given context. */
  evaluateAll(context?: EvaluationContext): Record<string, EvaluationDetails<unknown>> {
    const results: Record<string, EvaluationDetails<unknown>> = {};
    for (const [key, flag] of Object.entries(this.document.flags)) {
      const defaultVal = flag.variants[flag.defaultVariant];
      results[key] = evaluateFlag(this.document, key, flag.type, defaultVal, context);
    }
    return results;
  }
}
