import type {
  FlagType,
  FlagsDocument,
  Operator,
  ValidationIssue,
  ValidationResult,
} from "./types.js";

const VALID_OPERATORS = new Set<Operator>([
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
]);

const VALID_FLAG_TYPES = new Set<FlagType>(["boolean", "string", "number", "object"]);
const MAX_REGEX_LENGTH = 512;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesFlagType(type: FlagType, value: unknown): boolean {
  switch (type) {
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

function validateCondition(
  condition: unknown,
  path: string,
  issues: ValidationIssue[]
): void {
  if (!isPlainObject(condition)) {
    issues.push({ path, message: "Condition must be an object." });
    return;
  }

  if (typeof condition.attribute !== "string" || condition.attribute.length === 0) {
    issues.push({
      path: `${path}.attribute`,
      message: "Condition attribute must be a non-empty string.",
    });
  }

  if (
    typeof condition.operator !== "string" ||
    !VALID_OPERATORS.has(condition.operator as Operator)
  ) {
    issues.push({
      path: `${path}.operator`,
      message: `Unsupported operator "${String(condition.operator)}".`,
    });
    return;
  }

  if (condition.operator === "matches") {
    if (typeof condition.value !== "string") {
      issues.push({
        path: `${path}.value`,
        message: "Regex matches operator requires a string pattern.",
      });
    } else if (condition.value.length > MAX_REGEX_LENGTH) {
      issues.push({
        path: `${path}.value`,
        message: `Regex pattern exceeds ${MAX_REGEX_LENGTH} characters.`,
      });
    } else {
      try {
        new RegExp(condition.value);
      } catch {
        issues.push({
          path: `${path}.value`,
          message: "Invalid regular expression pattern.",
        });
      }
    }
  }
}

/** Validates an unknown payload against the FlagsDocument v1 contract. */
export function validateFlagsDocument(doc: unknown): ValidationResult {
  const issues: ValidationIssue[] = [];

  if (!isPlainObject(doc)) {
    return {
      valid: false,
      issues: [{ path: "$", message: "Document must be a JSON object." }],
    };
  }

  if (doc.schemaVersion !== "1.0") {
    issues.push({
      path: "schemaVersion",
      message: 'schemaVersion must be "1.0".',
    });
  }

  if (typeof doc.revision !== "string" || doc.revision.length === 0) {
    issues.push({
      path: "revision",
      message: "revision must be a non-empty string.",
    });
  }

  const segmentNames = new Set<string>();
  if (doc.segments !== undefined) {
    if (!isPlainObject(doc.segments)) {
      issues.push({
        path: "segments",
        message: "segments must be an object map.",
      });
    } else {
      for (const [segName, segVal] of Object.entries(doc.segments)) {
        segmentNames.add(segName);
        const segPath = `segments.${segName}`;
        if (!isPlainObject(segVal) || !Array.isArray(segVal.conditions)) {
          issues.push({
            path: `${segPath}.conditions`,
            message: "Segment must define a conditions array.",
          });
          continue;
        }
        segVal.conditions.forEach((cond, idx) => {
          validateCondition(cond, `${segPath}.conditions[${idx}]`, issues);
        });
      }
    }
  }

  if (!isPlainObject(doc.flags)) {
    issues.push({
      path: "flags",
      message: "flags must be an object map.",
    });
    return { valid: issues.length === 0, issues };
  }

  for (const [flagKey, flagVal] of Object.entries(doc.flags)) {
    const flagPath = `flags.${flagKey}`;
    if (!isPlainObject(flagVal)) {
      issues.push({ path: flagPath, message: "Flag definition must be an object." });
      continue;
    }

    const flagType = flagVal.type as FlagType;
    if (!VALID_FLAG_TYPES.has(flagType)) {
      issues.push({
        path: `${flagPath}.type`,
        message: `Invalid flag type "${String(flagVal.type)}".`,
      });
    }

    if (flagVal.state !== "ENABLED" && flagVal.state !== "DISABLED") {
      issues.push({
        path: `${flagPath}.state`,
        message: 'state must be "ENABLED" or "DISABLED".',
      });
    }

    const variantKeys = new Set<string>();
    if (!isPlainObject(flagVal.variants) || Object.keys(flagVal.variants).length === 0) {
      issues.push({
        path: `${flagPath}.variants`,
        message: "variants must be a non-empty object map.",
      });
    } else {
      for (const [variantKey, variantValue] of Object.entries(flagVal.variants)) {
        variantKeys.add(variantKey);
        if (VALID_FLAG_TYPES.has(flagType) && !matchesFlagType(flagType, variantValue)) {
          issues.push({
            path: `${flagPath}.variants.${variantKey}`,
            message: `Variant value does not match flag type "${flagType}".`,
          });
        }
      }
    }

    if (typeof flagVal.defaultVariant !== "string" || flagVal.defaultVariant.length === 0) {
      issues.push({
        path: `${flagPath}.defaultVariant`,
        message: "defaultVariant must be a non-empty string.",
      });
    } else if (!variantKeys.has(flagVal.defaultVariant)) {
      issues.push({
        path: `${flagPath}.defaultVariant`,
        message: `defaultVariant "${flagVal.defaultVariant}" does not exist in variants.`,
      });
    }

    if (flagVal.disabledVariant !== undefined) {
      if (
        typeof flagVal.disabledVariant !== "string" ||
        !variantKeys.has(flagVal.disabledVariant)
      ) {
        issues.push({
          path: `${flagPath}.disabledVariant`,
          message: `disabledVariant "${String(flagVal.disabledVariant)}" does not exist in variants.`,
        });
      }
    }

    if (flagVal.metadata !== undefined) {
      if (!isPlainObject(flagVal.metadata)) {
        issues.push({
          path: `${flagPath}.metadata`,
          message: "metadata must be an object.",
        });
      } else {
        for (const [metaKey, metaVal] of Object.entries(flagVal.metadata)) {
          const t = typeof metaVal;
          if (t !== "string" && t !== "number" && t !== "boolean") {
            issues.push({
              path: `${flagPath}.metadata.${metaKey}`,
              message: "metadata values must be string, number, or boolean.",
            });
          }
        }
      }
    }

    if (flagVal.rules !== undefined) {
      if (!Array.isArray(flagVal.rules)) {
        issues.push({
          path: `${flagPath}.rules`,
          message: "rules must be an array.",
        });
        continue;
      }

      flagVal.rules.forEach((rule, ruleIdx) => {
        const rulePath = `${flagPath}.rules[${ruleIdx}]`;
        if (!isPlainObject(rule)) {
          issues.push({ path: rulePath, message: "Rule must be an object." });
          return;
        }

        const hasVariant = rule.variant !== undefined;
        const hasRollout = rule.rollout !== undefined;
        if (hasVariant === hasRollout) {
          issues.push({
            path: rulePath,
            message: "Rule must specify exactly one of variant or rollout.",
          });
        }

        if (hasVariant) {
          if (typeof rule.variant !== "string" || !variantKeys.has(rule.variant)) {
            issues.push({
              path: `${rulePath}.variant`,
              message: `Rule variant "${String(rule.variant)}" does not exist in variants.`,
            });
          }
        }

        if (hasRollout) {
          const rolloutPath = `${rulePath}.rollout`;
          if (!isPlainObject(rule.rollout)) {
            issues.push({ path: rolloutPath, message: "rollout must be an object." });
          } else if (
            !Array.isArray(rule.rollout.allocations) ||
            rule.rollout.allocations.length === 0
          ) {
            issues.push({
              path: `${rolloutPath}.allocations`,
              message: "rollout.allocations must be a non-empty array.",
            });
          } else {
            let totalWeight = 0;
            rule.rollout.allocations.forEach((alloc, allocIdx) => {
              const allocPath = `${rolloutPath}.allocations[${allocIdx}]`;
              if (!isPlainObject(alloc)) {
                issues.push({ path: allocPath, message: "Allocation must be an object." });
                return;
              }
              if (typeof alloc.variant !== "string" || !variantKeys.has(alloc.variant)) {
                issues.push({
                  path: `${allocPath}.variant`,
                  message: `Allocation variant "${String(alloc.variant)}" does not exist in variants.`,
                });
              }
              if (
                typeof alloc.weight !== "number" ||
                !Number.isInteger(alloc.weight) ||
                alloc.weight < 0 ||
                alloc.weight > 100_000
              ) {
                issues.push({
                  path: `${allocPath}.weight`,
                  message: "Allocation weight must be an integer between 0 and 100000.",
                });
              } else {
                totalWeight += alloc.weight;
              }
            });
            if (totalWeight > 100_000) {
              issues.push({
                path: `${rolloutPath}.allocations`,
                message: `Total rollout weight (${totalWeight}) exceeds 100000.`,
              });
            }
          }
        }

        if (rule.segments !== undefined) {
          if (!Array.isArray(rule.segments)) {
            issues.push({
              path: `${rulePath}.segments`,
              message: "segments must be an array of segment names.",
            });
          } else {
            rule.segments.forEach((segName, segIdx) => {
              if (typeof segName !== "string" || !segmentNames.has(segName)) {
                issues.push({
                  path: `${rulePath}.segments[${segIdx}]`,
                  message: `Referenced segment "${String(segName)}" is not defined.`,
                });
              }
            });
          }
        }

        if (rule.conditions !== undefined) {
          if (!Array.isArray(rule.conditions)) {
            issues.push({
              path: `${rulePath}.conditions`,
              message: "conditions must be an array.",
            });
          } else {
            rule.conditions.forEach((cond, condIdx) => {
              validateCondition(cond, `${rulePath}.conditions[${condIdx}]`, issues);
            });
          }
        }
      });
    }
  }

  return { valid: issues.length === 0, issues };
}

/** Validates and returns a typed FlagsDocument, throwing on validation failure. */
export function assertValidFlagsDocument(doc: unknown): FlagsDocument {
  const result = validateFlagsDocument(doc);
  if (!result.valid) {
    const summary = result.issues
      .map((issue) => `${issue.path}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid FlagsDocument: ${summary}`);
  }
  return doc as FlagsDocument;
}
