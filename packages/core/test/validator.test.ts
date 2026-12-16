import { describe, expect, it } from "vitest";
import { assertValidFlagsDocument, validateFlagsDocument } from "../src/index.js";

describe("validateFlagsDocument", () => {
  it("accepts a valid v1 FlagsDocument", () => {
    const result = validateFlagsDocument({
      schemaVersion: "1.0",
      revision: "rev-1",
      segments: {
        pro: {
          conditions: [{ attribute: "plan", operator: "eq", value: "pro" }],
        },
      },
      flags: {
        "dark-mode": {
          type: "boolean",
          state: "ENABLED",
          variants: { on: true, off: false },
          defaultVariant: "off",
          rules: [{ segments: ["pro"], variant: "on" }],
        },
      },
    });
    expect(result).toEqual({ valid: true, issues: [] });
  });

  it("reports explicit field paths for invalid documents", () => {
    const result = validateFlagsDocument({
      schemaVersion: "2.0",
      revision: "",
      flags: {
        broken: {
          type: "number",
          state: "ENABLED",
          variants: { bad: "not-a-number" },
          defaultVariant: "missing",
          rules: [
            {
              segments: ["unknown-segment"],
              conditions: [{ attribute: "x", operator: "matches", value: "[" }],
              rollout: {
                allocations: [
                  { variant: "missing-var", weight: 70000 },
                  { variant: "bad", weight: 50000 },
                ],
              },
            },
          ],
        },
      },
    });

    expect(result.valid).toBe(false);
    const paths = result.issues.map((issue) => issue.path);
    expect(paths).toContain("schemaVersion");
    expect(paths).toContain("revision");
    expect(paths).toContain("flags.broken.variants.bad");
    expect(paths).toContain("flags.broken.defaultVariant");
    expect(paths).toContain("flags.broken.rules[0].segments[0]");
    expect(paths).toContain("flags.broken.rules[0].conditions[0].value");
    expect(paths).toContain("flags.broken.rules[0].rollout.allocations[0].variant");
    expect(paths).toContain("flags.broken.rules[0].rollout.allocations");
  });

  it("throws a descriptive error from assertValidFlagsDocument", () => {
    expect(() => assertValidFlagsDocument(null)).toThrow(/Invalid FlagsDocument/);
  });

  it("rejects missing prerequisite references and prerequisite cycles", () => {
    const result = validateFlagsDocument({
      schemaVersion: "1.0",
      revision: "rev-prereq",
      flags: {
        a: {
          type: "boolean",
          state: "ENABLED",
          variants: { on: true, off: false },
          defaultVariant: "off",
          prerequisites: [{ flagKey: "b", variant: "on" }],
        },
        b: {
          type: "boolean",
          state: "ENABLED",
          variants: { on: true, off: false },
          defaultVariant: "off",
          prerequisites: [{ flagKey: "a", variant: "on" }],
        },
        c: {
          type: "boolean",
          state: "ENABLED",
          variants: { on: true, off: false },
          defaultVariant: "off",
          prerequisites: [{ flagKey: "missing-flag", variant: "on" }],
        },
      },
    });
    expect(result.valid).toBe(false);
    const paths = result.issues.map((i) => i.path);
    expect(paths).toContain("flags.c.prerequisites[0].flagKey");
    expect(paths.some((p) => p.endsWith(".prerequisites"))).toBe(true);
  });
});
