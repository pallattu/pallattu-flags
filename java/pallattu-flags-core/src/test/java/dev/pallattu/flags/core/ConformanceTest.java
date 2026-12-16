package dev.pallattu.flags.core;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;

class ConformanceTest {

  private static Path resolveSuitePath() {
    Path candidate = Path.of("../../spec/v1/conformance/cases.json");
    if (Files.exists(candidate)) {
      return candidate;
    }
    return Path.of("spec/v1/conformance/cases.json");
  }

  @SuppressWarnings("unchecked")
  private static Map<String, Object> loadSuite() throws Exception {
    String raw = Files.readString(resolveSuitePath());
    return SimpleJson.parseObject(raw);
  }

  @Test
  void validatesConformanceDocument() throws Exception {
    Map<String, Object> suite = loadSuite();
    ValidationResult res = FlagsDocumentValidator.validate(suite.get("document"));
    assertTrue(res.valid(), () -> "Expected valid document, got: " + res.issues());
  }

  @TestFactory
  @SuppressWarnings("unchecked")
  Stream<DynamicTest> executesAllGoldenConformanceCases() throws Exception {
    Map<String, Object> suite = loadSuite();
    FlagsDocument doc = FlagsDocumentJson.fromMap((Map<String, Object>) suite.get("document"));
    List<Map<String, Object>> cases = (List<Map<String, Object>>) suite.get("cases");
    List<DynamicTest> tests = new ArrayList<>();

    for (Map<String, Object> testCase : cases) {
      String name = (String) testCase.get("name");
      tests.add(DynamicTest.dynamicTest(name, () -> runCase(doc, testCase)));
    }
    return tests.stream();
  }

  @SuppressWarnings("unchecked")
  private static void runCase(FlagsDocument doc, Map<String, Object> testCase) {
    String flagKey = (String) testCase.get("flagKey");
    FlagType flagType = FlagType.fromWireName((String) testCase.get("flagType"));
    Object defaultValue = testCase.get("defaultValue");
    EvaluationContext ctx = EvaluationContext.of((Map<String, Object>) testCase.get("context"));
    Map<String, Object> expected = (Map<String, Object>) testCase.get("expected");

    Object normalizedDefault = flagType == FlagType.NUMBER && defaultValue instanceof Number n
        ? n.doubleValue()
        : defaultValue;

    EvaluationDetails<?> actual = FlagEvaluator.evaluate(doc, flagKey, flagType, normalizedDefault, ctx);

    assertEquals(expected.get("flagKey"), actual.flagKey());
    assertEquals(expected.get("reason"), actual.reason().name());

    Object expectedValue = expected.get("value");
    if (expectedValue instanceof Number n && actual.value() instanceof Number a) {
      assertEquals(n.doubleValue(), a.doubleValue(), 1e-9);
    } else {
      assertEquals(expectedValue, actual.value());
    }

    if (expected.containsKey("variant")) {
      assertEquals(expected.get("variant"), actual.variant());
    } else {
      assertNull(actual.variant());
    }

    if (expected.containsKey("errorCode")) {
      assertEquals(expected.get("errorCode"), actual.errorCode() == null ? null : actual.errorCode().name());
    } else {
      assertNull(actual.errorCode());
    }

    if (expected.get("flagMetadata") instanceof Map<?, ?> expectedMeta) {
      for (Map.Entry<?, ?> entry : expectedMeta.entrySet()) {
        Object actualMetaVal = actual.flagMetadata().get(String.valueOf(entry.getKey()));
        if (entry.getValue() instanceof Number en && actualMetaVal instanceof Number an) {
          assertEquals(en.doubleValue(), an.doubleValue(), 1e-9);
        } else {
          assertEquals(entry.getValue(), actualMetaVal);
        }
      }
    }
  }
}
