/** Supported primitive and structured flag value types. */
export type FlagType = "boolean" | "string" | "number" | "object";

/** Lifecycle state of a flag definition. */
export type FlagState = "ENABLED" | "DISABLED";

/** Supported condition comparison operators. */
export type Operator =
  | "eq"
  | "neq"
  | "in"
  | "notIn"
  | "contains"
  | "notContains"
  | "startsWith"
  | "endsWith"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "semverEq"
  | "semverGt"
  | "semverGte"
  | "semverLt"
  | "semverLte"
  | "exists"
  | "matches";

/** JSON-compatible primitive or nested structure used in evaluation contexts. */
export type ContextValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | ContextValue[]
  | { [key: string]: ContextValue };

/** Evaluation context passed when resolving a flag. */
export interface EvaluationContext {
  targetingKey?: string;
  [key: string]: ContextValue;
}

/** Single attribute condition within a segment or targeting rule. */
export interface Condition {
  attribute: string;
  operator: Operator;
  value?: unknown;
}

/** Reusable named set of conditions evaluated with logical AND. */
export interface Segment {
  conditions: Condition[];
}

/** Weighted variant allocation for percentage rollouts (0 to 100000). */
export interface RolloutAllocation {
  variant: string;
  weight: number;
}

/** Deterministic rollout configuration using MurmurHash3 x86 32-bit bucketing. */
export interface Rollout {
  salt?: string;
  bucketBy?: string;
  allocations: RolloutAllocation[];
}

/** Targeting rule evaluated in order; first matching rule wins. */
export interface TargetingRule {
  id?: string;
  segments?: string[];
  conditions?: Condition[];
  variant?: string;
  rollout?: Rollout;
}

/** Key-value metadata attached to a flag definition. */
export type FlagMetadata = Record<string, string | number | boolean>;

/** Prerequisite flag and required variant that must hold before rules run. */
export interface FlagPrerequisite {
  flagKey: string;
  variant: string;
}

/** Complete definition of a single feature flag. */
export interface FlagDefinition {
  type: FlagType;
  state: FlagState;
  variants: Record<string, unknown>;
  defaultVariant: string;
  disabledVariant?: string;
  metadata?: FlagMetadata;
  prerequisites?: FlagPrerequisite[];
  rules?: TargetingRule[];
}

/** Versioned ruleset document shared by the control plane and server SDKs. */
export interface FlagsDocument {
  schemaVersion: "1.0";
  revision: string;
  updatedAt?: string;
  segments?: Record<string, Segment>;
  flags: Record<string, FlagDefinition>;
}

/** OpenFeature-aligned resolution reason. */
export type EvaluationReason =
  | "STATIC"
  | "DEFAULT"
  | "TARGETING_MATCH"
  | "SPLIT"
  | "DISABLED"
  | "ERROR";

/** OpenFeature-aligned error codes. */
export type ErrorCode =
  | "PROVIDER_NOT_READY"
  | "FLAG_NOT_FOUND"
  | "PARSE_ERROR"
  | "TYPE_MISMATCH"
  | "GENERAL";

/** Detailed flag evaluation result. */
export interface EvaluationDetails<T> {
  flagKey: string;
  value: T;
  variant?: string;
  reason: EvaluationReason;
  errorCode?: ErrorCode;
  errorMessage?: string;
  flagMetadata?: FlagMetadata;
}

/** Validation issue with an explicit field path. */
export interface ValidationIssue {
  path: string;
  message: string;
}

/** Result returned by validateFlagsDocument. */
export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
}
