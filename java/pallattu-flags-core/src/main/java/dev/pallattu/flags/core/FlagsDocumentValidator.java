package dev.pallattu.flags.core;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.regex.PatternSyntaxException;

/**
 * Validates raw parsed JSON maps or FlagsDocument objects against the v1 schema.
 */
public final class FlagsDocumentValidator {

  private static final int MAX_REGEX_LENGTH = 512;

  private FlagsDocumentValidator() {}

  public static ValidationResult validate(Object rawDoc) {
    List<ValidationIssue> issues = new ArrayList<>();
    if (!(rawDoc instanceof Map<?, ?> doc)) {
      issues.add(new ValidationIssue("$", "Document must be a JSON object."));
      return new ValidationResult(false, issues);
    }

    if (!"1.0".equals(doc.get("schemaVersion"))) {
      issues.add(new ValidationIssue("schemaVersion", "schemaVersion must be \"1.0\"."));
    }

    Object rev = doc.get("revision");
    if (!(rev instanceof String revStr) || revStr.isEmpty()) {
      issues.add(new ValidationIssue("revision", "revision must be a non-empty string."));
    }

    Set<String> segmentNames = new LinkedHashSet<>();
    Object rawSegments = doc.get("segments");
    if (rawSegments != null) {
      if (!(rawSegments instanceof Map<?, ?> segMap)) {
        issues.add(new ValidationIssue("segments", "segments must be an object map."));
      } else {
        for (Map.Entry<?, ?> entry : segMap.entrySet()) {
          String segName = String.valueOf(entry.getKey());
          segmentNames.add(segName);
          String segPath = "segments." + segName;
          if (!(entry.getValue() instanceof Map<?, ?> segVal)
              || !(segVal.get("conditions") instanceof List<?> condList)) {
            issues.add(new ValidationIssue(segPath + ".conditions", "Segment must define a conditions array."));
            continue;
          }
          for (int i = 0; i < condList.size(); i++) {
            validateCondition(condList.get(i), segPath + ".conditions[" + i + "]", issues);
          }
        }
      }
    }

    Object rawFlags = doc.get("flags");
    if (!(rawFlags instanceof Map<?, ?> flagsMap)) {
      issues.add(new ValidationIssue("flags", "flags must be an object map."));
      return new ValidationResult(issues.isEmpty(), issues);
    }

    Map<String, List<String>> prereqEdges = new LinkedHashMap<>();
    for (Map.Entry<?, ?> entry : flagsMap.entrySet()) {
      String flagKey = String.valueOf(entry.getKey());
      String flagPath = "flags." + flagKey;
      if (!(entry.getValue() instanceof Map<?, ?> flagVal)) {
        issues.add(new ValidationIssue(flagPath, "Flag definition must be an object."));
        continue;
      }

      Object rawType = flagVal.get("type");
      FlagType flagType = rawType instanceof String s ? FlagType.fromWireName(s) : null;
      if (flagType == null) {
        issues.add(new ValidationIssue(flagPath + ".type", "Invalid flag type \"" + rawType + "\"."));
      }

      Object rawState = flagVal.get("state");
      FlagState flagState = rawState instanceof String s ? FlagState.fromWireName(s) : null;
      if (flagState == null) {
        issues.add(new ValidationIssue(flagPath + ".state", "state must be \"ENABLED\" or \"DISABLED\"."));
      }

      Set<String> variantKeys = new LinkedHashSet<>();
      Object rawVariants = flagVal.get("variants");
      if (!(rawVariants instanceof Map<?, ?> variantsMap) || variantsMap.isEmpty()) {
        issues.add(new ValidationIssue(flagPath + ".variants", "variants must be a non-empty object map."));
      } else {
        for (Map.Entry<?, ?> varEntry : variantsMap.entrySet()) {
          String varKey = String.valueOf(varEntry.getKey());
          variantKeys.add(varKey);
          if (flagType != null && !matchesFlagType(flagType, varEntry.getValue())) {
            issues.add(new ValidationIssue(
                flagPath + ".variants." + varKey,
                "Variant value does not match flag type \"" + flagType.wireName() + "\"."
            ));
          }
        }
      }

      Object rawDefaultVariant = flagVal.get("defaultVariant");
      if (!(rawDefaultVariant instanceof String defVar) || defVar.isEmpty()) {
        issues.add(new ValidationIssue(flagPath + ".defaultVariant", "defaultVariant must be a non-empty string."));
      } else if (!variantKeys.contains(defVar)) {
        issues.add(new ValidationIssue(
            flagPath + ".defaultVariant",
            "defaultVariant \"" + defVar + "\" does not exist in variants."
        ));
      }

      Object rawDisabledVariant = flagVal.get("disabledVariant");
      if (rawDisabledVariant != null) {
        if (!(rawDisabledVariant instanceof String disVar) || !variantKeys.contains(disVar)) {
          issues.add(new ValidationIssue(
              flagPath + ".disabledVariant",
              "disabledVariant \"" + rawDisabledVariant + "\" does not exist in variants."
          ));
        }
      }

      Object rawMetadata = flagVal.get("metadata");
      if (rawMetadata != null) {
        if (!(rawMetadata instanceof Map<?, ?> metaMap)) {
          issues.add(new ValidationIssue(flagPath + ".metadata", "metadata must be an object."));
        } else {
          for (Map.Entry<?, ?> metaEntry : metaMap.entrySet()) {
            Object val = metaEntry.getValue();
            if (!(val instanceof String || val instanceof Number || val instanceof Boolean)) {
              issues.add(new ValidationIssue(
                  flagPath + ".metadata." + metaEntry.getKey(),
                  "metadata values must be string, number, or boolean."
              ));
            }
          }
        }
      }

      Object rawPrereqs = flagVal.get("prerequisites");
      if (rawPrereqs != null) {
        if (!(rawPrereqs instanceof List<?> prereqList)) {
          issues.add(new ValidationIssue(flagPath + ".prerequisites", "prerequisites must be an array."));
        } else {
          List<String> deps = new ArrayList<>();
          for (int i = 0; i < prereqList.size(); i++) {
            String prereqPath = flagPath + ".prerequisites[" + i + "]";
            Object rawP = prereqList.get(i);
            if (!(rawP instanceof Map<?, ?> pMap)) {
              issues.add(new ValidationIssue(prereqPath, "Prerequisite must be an object."));
              continue;
            }
            Object pKey = pMap.get("flagKey");
            if (!(pKey instanceof String ks) || ks.isEmpty()) {
              issues.add(new ValidationIssue(prereqPath + ".flagKey", "Prerequisite flagKey must be a non-empty string."));
            } else if (!flagsMap.containsKey(ks)) {
              issues.add(new ValidationIssue(prereqPath + ".flagKey", "Referenced prerequisite flag \"" + ks + "\" does not exist."));
            } else {
              deps.add(ks);
            }
            Object pVar = pMap.get("variant");
            if (!(pVar instanceof String vs) || vs.isEmpty()) {
              issues.add(new ValidationIssue(prereqPath + ".variant", "Prerequisite variant must be a non-empty string."));
            }
          }
          if (!deps.isEmpty()) {
            prereqEdges.put(flagKey, deps);
          }
        }
      }

      Object rawRules = flagVal.get("rules");
      if (rawRules != null) {
        if (!(rawRules instanceof List<?> rulesList)) {
          issues.add(new ValidationIssue(flagPath + ".rules", "rules must be an array."));
          continue;
        }
        for (int i = 0; i < rulesList.size(); i++) {
          validateRule(rulesList.get(i), flagPath + ".rules[" + i + "]", variantKeys, segmentNames, issues);
        }
      }
    }

    Map<String, Integer> visitState = new LinkedHashMap<>();
    for (String fk : prereqEdges.keySet()) {
      if (!Integer.valueOf(2).equals(visitState.get(fk)) && hasPrereqCycle(fk, prereqEdges, visitState)) {
        issues.add(new ValidationIssue(
            "flags." + fk + ".prerequisites",
            "Prerequisite cycle detected involving flag \"" + fk + "\"."
        ));
      }
    }

    return new ValidationResult(issues.isEmpty(), issues);
  }

  private static boolean hasPrereqCycle(
      String flagKey,
      Map<String, List<String>> edges,
      Map<String, Integer> visitState
  ) {
    int state = visitState.getOrDefault(flagKey, 0);
    if (state == 1) {
      return true;
    }
    if (state == 2) {
      return false;
    }
    visitState.put(flagKey, 1);
    for (String dep : edges.getOrDefault(flagKey, List.of())) {
      if (hasPrereqCycle(dep, edges, visitState)) {
        return true;
      }
    }
    visitState.put(flagKey, 2);
    return false;
  }

  private static void validateRule(
      Object rawRule,
      String rulePath,
      Set<String> variantKeys,
      Set<String> segmentNames,
      List<ValidationIssue> issues
  ) {
    if (!(rawRule instanceof Map<?, ?> rule)) {
      issues.add(new ValidationIssue(rulePath, "Rule must be an object."));
      return;
    }

    boolean hasVariant = rule.containsKey("variant") && rule.get("variant") != null;
    boolean hasRollout = rule.containsKey("rollout") && rule.get("rollout") != null;
    if (hasVariant == hasRollout) {
      issues.add(new ValidationIssue(rulePath, "Rule must specify exactly one of variant or rollout."));
    }

    if (hasVariant) {
      Object v = rule.get("variant");
      if (!(v instanceof String vs) || !variantKeys.contains(vs)) {
        issues.add(new ValidationIssue(
            rulePath + ".variant",
            "Rule variant \"" + v + "\" does not exist in variants."
        ));
      }
    }

    if (hasRollout) {
      String rolloutPath = rulePath + ".rollout";
      Object rawRollout = rule.get("rollout");
      if (!(rawRollout instanceof Map<?, ?> rolloutMap)) {
        issues.add(new ValidationIssue(rolloutPath, "rollout must be an object."));
      } else if (!(rolloutMap.get("allocations") instanceof List<?> allocs) || allocs.isEmpty()) {
        issues.add(new ValidationIssue(rolloutPath + ".allocations", "rollout.allocations must be a non-empty array."));
      } else {
        long totalWeight = 0;
        for (int i = 0; i < allocs.size(); i++) {
          String allocPath = rolloutPath + ".allocations[" + i + "]";
          Object rawAlloc = allocs.get(i);
          if (!(rawAlloc instanceof Map<?, ?> allocMap)) {
            issues.add(new ValidationIssue(allocPath, "Allocation must be an object."));
            continue;
          }
          Object allocVariant = allocMap.get("variant");
          if (!(allocVariant instanceof String vs) || !variantKeys.contains(vs)) {
            issues.add(new ValidationIssue(
                allocPath + ".variant",
                "Allocation variant \"" + allocVariant + "\" does not exist in variants."
            ));
          }
          Object rawWeight = allocMap.get("weight");
          if (!(rawWeight instanceof Number num)
              || isNonInteger(num)
              || num.longValue() < 0
              || num.longValue() > 100_000) {
            issues.add(new ValidationIssue(
                allocPath + ".weight",
                "Allocation weight must be an integer between 0 and 100000."
            ));
          } else {
            totalWeight += num.longValue();
          }
        }
        if (totalWeight > 100_000) {
          issues.add(new ValidationIssue(
              rolloutPath + ".allocations",
              "Total rollout weight (" + totalWeight + ") exceeds 100000."
          ));
        }
      }
    }

    Object rawSegs = rule.get("segments");
    if (rawSegs != null) {
      if (!(rawSegs instanceof List<?> segList)) {
        issues.add(new ValidationIssue(rulePath + ".segments", "segments must be an array of segment names."));
      } else {
        for (int i = 0; i < segList.size(); i++) {
          Object segName = segList.get(i);
          if (!(segName instanceof String s) || !segmentNames.contains(s)) {
            issues.add(new ValidationIssue(
                rulePath + ".segments[" + i + "]",
                "Referenced segment \"" + segName + "\" is not defined."
            ));
          }
        }
      }
    }

    Object rawConds = rule.get("conditions");
    if (rawConds != null) {
      if (!(rawConds instanceof List<?> condList)) {
        issues.add(new ValidationIssue(rulePath + ".conditions", "conditions must be an array."));
      } else {
        for (int i = 0; i < condList.size(); i++) {
          validateCondition(condList.get(i), rulePath + ".conditions[" + i + "]", issues);
        }
      }
    }
  }

  private static void validateCondition(Object rawCond, String path, List<ValidationIssue> issues) {
    if (!(rawCond instanceof Map<?, ?> cond)) {
      issues.add(new ValidationIssue(path, "Condition must be an object."));
      return;
    }

    Object attr = cond.get("attribute");
    if (!(attr instanceof String attrStr) || attrStr.isEmpty()) {
      issues.add(new ValidationIssue(path + ".attribute", "Condition attribute must be a non-empty string."));
    }

    Object opRaw = cond.get("operator");
    Operator op = opRaw instanceof String s ? Operator.fromWireName(s) : null;
    if (op == null) {
      issues.add(new ValidationIssue(path + ".operator", "Unsupported operator \"" + opRaw + "\"."));
      return;
    }

    if (op == Operator.MATCHES) {
      Object val = cond.get("value");
      if (!(val instanceof String pattern)) {
        issues.add(new ValidationIssue(path + ".value", "Regex matches operator requires a string pattern."));
      } else if (pattern.length() > MAX_REGEX_LENGTH) {
        issues.add(new ValidationIssue(path + ".value", "Regex pattern exceeds " + MAX_REGEX_LENGTH + " characters."));
      } else {
        try {
          Pattern.compile(pattern);
        } catch (PatternSyntaxException ex) {
          issues.add(new ValidationIssue(path + ".value", "Invalid regular expression pattern."));
        }
      }
    }
  }

  private static boolean isNonInteger(Number n) {
    if (n instanceof Double || n instanceof Float) {
      double d = n.doubleValue();
      return !Double.isFinite(d) || d != Math.rint(d);
    }
    return false;
  }

  static boolean matchesFlagType(FlagType type, Object value) {
    return switch (type) {
      case BOOLEAN -> value instanceof Boolean;
      case STRING -> value instanceof String;
      case NUMBER -> value instanceof Number n && Double.isFinite(n.doubleValue());
      case OBJECT -> value instanceof Map<?, ?> || value instanceof List<?>;
    };
  }
}
