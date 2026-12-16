import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  evaluateFlag,
  validateFlagsDocument,
  type EvaluationContext,
  type EvaluationDetails,
  type FlagsDocument,
  type FlagType,
} from "../src/index.js";

interface ConformanceCase {
  name: string;
  flagKey: string;
  flagType: FlagType;
  defaultValue: unknown;
  context?: EvaluationContext;
  expected: EvaluationDetails<unknown>;
}

interface ConformanceSuite {
  schemaVersion: string;
  document: FlagsDocument;
  cases: ConformanceCase[];
}

const currentDir = dirname(fileURLToPath(import.meta.url));
const suitePath = resolve(currentDir, "../../../spec/v1/conformance/cases.json");
const suite = JSON.parse(readFileSync(suitePath, "utf8")) as ConformanceSuite;

describe("v1 golden conformance suite", () => {
  it("validates the conformance FlagsDocument", () => {
    const validation = validateFlagsDocument(suite.document);
    expect(validation).toEqual({ valid: true, issues: [] });
  });

  for (const testCase of suite.cases) {
    it(testCase.name, () => {
      const actual = evaluateFlag(
        suite.document,
        testCase.flagKey,
        testCase.flagType,
        testCase.defaultValue,
        testCase.context
      );

      expect(actual.flagKey).toBe(testCase.expected.flagKey);
      expect(actual.value).toEqual(testCase.expected.value);
      expect(actual.reason).toBe(testCase.expected.reason);

      if (testCase.expected.variant !== undefined) {
        expect(actual.variant).toBe(testCase.expected.variant);
      } else {
        expect(actual.variant).toBeUndefined();
      }

      if (testCase.expected.errorCode !== undefined) {
        expect(actual.errorCode).toBe(testCase.expected.errorCode);
      } else {
        expect(actual.errorCode).toBeUndefined();
      }

      if (testCase.expected.flagMetadata !== undefined) {
        expect(actual.flagMetadata).toEqual(testCase.expected.flagMetadata);
      }
    });
  }
});
