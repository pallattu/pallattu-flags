package dev.pallattu.flags.core;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.List;
import org.junit.jupiter.api.Test;

class FlagsDocumentValidatorTest {

  @Test
  void acceptsValidDocument() {
    Object parsed = SimpleJson.parse("""
        {
          "schemaVersion": "1.0",
          "revision": "rev-1",
          "flags": {
            "dark-mode": {
              "type": "boolean",
              "state": "ENABLED",
              "variants": { "on": true, "off": false },
              "defaultVariant": "off"
            }
          }
        }
        """);
    ValidationResult result = FlagsDocumentValidator.validate(parsed);
    assertTrue(result.valid());
  }

  @Test
  void reportsExplicitFieldPathsOnInvalidDocument() {
    Object parsed = SimpleJson.parse("""
        {
          "schemaVersion": "2.0",
          "revision": "",
          "flags": {
            "broken": {
              "type": "number",
              "state": "ENABLED",
              "variants": { "bad": "oops" },
              "defaultVariant": "missing",
              "rules": [
                {
                  "segments": ["unknown-seg"],
                  "conditions": [{ "attribute": "x", "operator": "matches", "value": "[" }],
                  "rollout": {
                    "allocations": [
                      { "variant": "missing-v", "weight": 70000 },
                      { "variant": "bad", "weight": 50000 }
                    ]
                  }
                }
              ]
            }
          }
        }
        """);

    ValidationResult result = FlagsDocumentValidator.validate(parsed);
    assertFalse(result.valid());
    List<String> paths = result.issues().stream().map(ValidationIssue::path).toList();
    assertTrue(paths.contains("schemaVersion"));
    assertTrue(paths.contains("revision"));
    assertTrue(paths.contains("flags.broken.variants.bad"));
    assertTrue(paths.contains("flags.broken.defaultVariant"));
    assertTrue(paths.contains("flags.broken.rules[0].segments[0]"));
    assertTrue(paths.contains("flags.broken.rules[0].conditions[0].value"));
    assertTrue(paths.contains("flags.broken.rules[0].rollout.allocations[0].variant"));
    assertTrue(paths.contains("flags.broken.rules[0].rollout.allocations"));
  }

  @Test
  void rejectsMissingPrerequisiteAndCycles() {
    Object parsed = SimpleJson.parse("""
        {
          "schemaVersion": "1.0",
          "revision": "rev-cycle",
          "flags": {
            "a": {
              "type": "boolean",
              "state": "ENABLED",
              "variants": { "on": true, "off": false },
              "defaultVariant": "off",
              "prerequisites": [{ "flagKey": "b", "variant": "on" }]
            },
            "b": {
              "type": "boolean",
              "state": "ENABLED",
              "variants": { "on": true, "off": false },
              "defaultVariant": "off",
              "prerequisites": [{ "flagKey": "a", "variant": "on" }]
            },
            "c": {
              "type": "boolean",
              "state": "ENABLED",
              "variants": { "on": true, "off": false },
              "defaultVariant": "off",
              "prerequisites": [{ "flagKey": "missing-flag", "variant": "on" }]
            }
          }
        }
        """);

    ValidationResult result = FlagsDocumentValidator.validate(parsed);
    assertFalse(result.valid());
    List<String> paths = result.issues().stream().map(ValidationIssue::path).toList();
    assertTrue(paths.contains("flags.c.prerequisites[0].flagKey"));
    assertTrue(paths.stream().anyMatch(p -> p.endsWith(".prerequisites")));
  }
}
