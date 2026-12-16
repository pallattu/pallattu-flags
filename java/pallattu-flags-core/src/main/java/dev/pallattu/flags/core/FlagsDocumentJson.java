package dev.pallattu.flags.core;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

/**
 * Parses and validates FlagsDocument v1 JSON payloads using SimpleJson.
 */
public final class FlagsDocumentJson {

  private FlagsDocumentJson() {}

  public static FlagsDocument parse(String json) {
    Map<String, Object> raw = SimpleJson.parseObject(json);
    return fromMap(raw);
  }

  @SuppressWarnings("unchecked")
  public static FlagsDocument fromMap(Map<String, Object> raw) {
    ValidationResult validation = FlagsDocumentValidator.validate(raw);
    if (!validation.valid()) {
      String summary = validation.issues().stream()
          .map(i -> i.path() + ": " + i.message())
          .collect(Collectors.joining("; "));
      throw new IllegalArgumentException("Invalid FlagsDocument: " + summary);
    }

    String schemaVersion = (String) raw.get("schemaVersion");
    String revision = (String) raw.get("revision");
    String updatedAt = raw.get("updatedAt") instanceof String s ? s : null;

    Map<String, Segment> segments = new LinkedHashMap<>();
    if (raw.get("segments") instanceof Map<?, ?> rawSegments) {
      for (Map.Entry<?, ?> entry : rawSegments.entrySet()) {
        Map<String, Object> segMap = (Map<String, Object>) entry.getValue();
        List<Condition> conditions = parseConditions((List<?>) segMap.get("conditions"));
        segments.put(String.valueOf(entry.getKey()), new Segment(conditions));
      }
    }

    Map<String, FlagDefinition> flags = new LinkedHashMap<>();
    Map<String, Object> rawFlags = (Map<String, Object>) raw.get("flags");
    for (Map.Entry<String, Object> entry : rawFlags.entrySet()) {
      Map<String, Object> f = (Map<String, Object>) entry.getValue();
      FlagType type = FlagType.fromWireName((String) f.get("type"));
      FlagState state = FlagState.fromWireName((String) f.get("state"));
      Map<String, Object> variants = (Map<String, Object>) f.get("variants");
      String defaultVariant = (String) f.get("defaultVariant");
      String disabledVariant = f.get("disabledVariant") instanceof String s ? s : null;
      Map<String, Object> metadata = f.get("metadata") instanceof Map<?, ?> m
          ? (Map<String, Object>) m
          : Map.of();
      List<TargetingRule> rules = parseRules((List<?>) f.get("rules"));
      List<FlagPrerequisite> prerequisites = parsePrerequisites((List<?>) f.get("prerequisites"));

      flags.put(entry.getKey(), new FlagDefinition(
          type, state, variants, defaultVariant, disabledVariant, metadata, rules, prerequisites
      ));
    }

    return new FlagsDocument(schemaVersion, revision, updatedAt, segments, flags);
  }

  @SuppressWarnings("unchecked")
  private static List<FlagPrerequisite> parsePrerequisites(List<?> rawPrereqs) {
    if (rawPrereqs == null) {
      return List.of();
    }
    List<FlagPrerequisite> list = new ArrayList<>();
    for (Object item : rawPrereqs) {
      Map<String, Object> p = (Map<String, Object>) item;
      list.add(new FlagPrerequisite(
          (String) p.get("flagKey"),
          (String) p.get("variant")
      ));
    }
    return list;
  }

  @SuppressWarnings("unchecked")
  private static List<TargetingRule> parseRules(List<?> rawRules) {
    if (rawRules == null) {
      return List.of();
    }
    List<TargetingRule> rules = new ArrayList<>();
    for (Object item : rawRules) {
      Map<String, Object> r = (Map<String, Object>) item;
      String id = r.get("id") instanceof String s ? s : null;
      List<String> segments = new ArrayList<>();
      if (r.get("segments") instanceof List<?> segList) {
        for (Object s : segList) {
          segments.add(String.valueOf(s));
        }
      }
      List<Condition> conditions = parseConditions((List<?>) r.get("conditions"));
      String variant = r.get("variant") instanceof String s ? s : null;
      Rollout rollout = parseRollout((Map<String, Object>) r.get("rollout"));
      rules.add(new TargetingRule(id, segments, conditions, variant, rollout));
    }
    return rules;
  }

  @SuppressWarnings("unchecked")
  private static Rollout parseRollout(Map<String, Object> rawRollout) {
    if (rawRollout == null) {
      return null;
    }
    String salt = rawRollout.get("salt") instanceof String s ? s : null;
    String bucketBy = rawRollout.get("bucketBy") instanceof String s ? s : null;
    List<RolloutAllocation> allocations = new ArrayList<>();
    List<?> rawAllocs = (List<?>) rawRollout.get("allocations");
    for (Object item : rawAllocs) {
      Map<String, Object> a = (Map<String, Object>) item;
      allocations.add(new RolloutAllocation(
          (String) a.get("variant"),
          ((Number) a.get("weight")).intValue()
      ));
    }
    return new Rollout(salt, bucketBy, allocations);
  }

  @SuppressWarnings("unchecked")
  private static List<Condition> parseConditions(List<?> rawConditions) {
    if (rawConditions == null) {
      return List.of();
    }
    List<Condition> conditions = new ArrayList<>();
    for (Object item : rawConditions) {
      Map<String, Object> c = (Map<String, Object>) item;
      conditions.add(new Condition(
          (String) c.get("attribute"),
          Operator.fromWireName((String) c.get("operator")),
          c.get("value")
      ));
    }
    return conditions;
  }
}
