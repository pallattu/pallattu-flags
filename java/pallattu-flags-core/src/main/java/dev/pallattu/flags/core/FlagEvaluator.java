package dev.pallattu.flags.core;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;
import java.util.regex.PatternSyntaxException;

/**
 * Deterministic local flag evaluator matching spec/v1 semantics.
 */
public final class FlagEvaluator {

  private static final int MAX_REGEX_LENGTH = 512;
  private static final Map<String, Pattern> REGEX_CACHE = new ConcurrentHashMap<>();

  private volatile FlagsDocument document;

  public FlagEvaluator(FlagsDocument document) {
    this.document = Objects.requireNonNull(document, "document must not be null");
  }

  public FlagsDocument document() {
    return document;
  }

  public void setDocument(FlagsDocument document) {
    this.document = Objects.requireNonNull(document, "document must not be null");
  }

  public EvaluationDetails<Boolean> evaluateBoolean(
      String flagKey,
      boolean defaultValue,
      EvaluationContext context
  ) {
    return evaluate(document, flagKey, FlagType.BOOLEAN, defaultValue, context);
  }

  public EvaluationDetails<String> evaluateString(
      String flagKey,
      String defaultValue,
      EvaluationContext context
  ) {
    return evaluate(document, flagKey, FlagType.STRING, defaultValue, context);
  }

  public EvaluationDetails<Double> evaluateNumber(
      String flagKey,
      double defaultValue,
      EvaluationContext context
  ) {
    return evaluate(document, flagKey, FlagType.NUMBER, defaultValue, context);
  }

  public EvaluationDetails<Integer> evaluateInteger(
      String flagKey,
      int defaultValue,
      EvaluationContext context
  ) {
    EvaluationDetails<Double> num = evaluateNumber(flagKey, defaultValue, context);
    return new EvaluationDetails<>(
        num.flagKey(),
        num.value() == null ? defaultValue : num.value().intValue(),
        num.variant(),
        num.reason(),
        num.errorCode(),
        num.errorMessage(),
        num.flagMetadata()
    );
  }

  public EvaluationDetails<Object> evaluateObject(
      String flagKey,
      Object defaultValue,
      EvaluationContext context
  ) {
    return evaluate(document, flagKey, FlagType.OBJECT, defaultValue, context);
  }

  public Map<String, EvaluationDetails<Object>> evaluateAll(EvaluationContext context) {
    FlagsDocument doc = this.document;
    Map<String, EvaluationDetails<Object>> results = new LinkedHashMap<>();
    for (Map.Entry<String, FlagDefinition> entry : doc.flags().entrySet()) {
      String key = entry.getKey();
      FlagDefinition flag = entry.getValue();
      Object defaultVal = flag.variants().get(flag.defaultVariant());
      results.put(key, evaluate(doc, key, flag.type(), defaultVal, context));
    }
    return results;
  }

  @SuppressWarnings("unchecked")
  public static <T> EvaluationDetails<T> evaluate(
      FlagsDocument doc,
      String flagKey,
      FlagType expectedType,
      T defaultValue,
      EvaluationContext context
  ) {
    return evaluateInternal(doc, flagKey, expectedType, defaultValue, context, new java.util.HashSet<>());
  }

  @SuppressWarnings("unchecked")
  private static <T> EvaluationDetails<T> evaluateInternal(
      FlagsDocument doc,
      String flagKey,
      FlagType expectedType,
      T defaultValue,
      EvaluationContext context,
      java.util.Set<String> visited
  ) {
    EvaluationContext ctx = context == null ? EvaluationContext.empty() : context;
    FlagDefinition flag = doc.flags().get(flagKey);
    if (flag == null) {
      return new EvaluationDetails<>(
          flagKey,
          defaultValue,
          null,
          EvaluationReason.ERROR,
          ErrorCode.FLAG_NOT_FOUND,
          "Flag \"" + flagKey + "\" not found.",
          Map.of()
      );
    }

    if (flag.type() != expectedType) {
      return new EvaluationDetails<>(
          flagKey,
          defaultValue,
          null,
          EvaluationReason.ERROR,
          ErrorCode.TYPE_MISMATCH,
          "Flag \"" + flagKey + "\" has type \"" + flag.type().wireName()
              + "\", expected \"" + expectedType.wireName() + "\".",
          flag.metadata()
      );
    }

    if (flag.state() == FlagState.DISABLED) {
      String variantName = flag.disabledVariant() != null
          ? flag.disabledVariant()
          : flag.defaultVariant();
      return resolveVariant(flagKey, flag, variantName, EvaluationReason.DISABLED, expectedType, defaultValue);
    }

    List<FlagPrerequisite> prereqs = flag.prerequisites();
    if (prereqs != null && !prereqs.isEmpty()) {
      java.util.Set<String> nextVisited = new java.util.HashSet<>(visited);
      nextVisited.add(flagKey);

      for (FlagPrerequisite prereq : prereqs) {
        if (nextVisited.contains(prereq.flagKey())) {
          return new EvaluationDetails<>(
              flagKey,
              defaultValue,
              null,
              EvaluationReason.ERROR,
              ErrorCode.PARSE_ERROR,
              "Prerequisite cycle detected at \"" + prereq.flagKey() + "\".",
              flag.metadata()
          );
        }

        FlagDefinition prereqFlag = doc.flags().get(prereq.flagKey());
        if (prereqFlag == null || prereqFlag.state() != FlagState.ENABLED) {
          String disabledVariant = flag.disabledVariant() != null
              ? flag.disabledVariant()
              : flag.defaultVariant();
          return resolveVariant(
              flagKey, flag, disabledVariant, EvaluationReason.DISABLED, expectedType, defaultValue
          );
        }

        Object prereqDefault = prereqFlag.variants().get(prereqFlag.defaultVariant());
        EvaluationDetails<Object> prereqRes = evaluateInternal(
            doc, prereq.flagKey(), prereqFlag.type(), prereqDefault, ctx, nextVisited
        );

        if (prereqRes.reason() == EvaluationReason.ERROR
            && prereqRes.errorCode() == ErrorCode.PARSE_ERROR
            && prereqRes.errorMessage() != null
            && prereqRes.errorMessage().contains("Prerequisite cycle")) {
          return new EvaluationDetails<>(
              flagKey,
              defaultValue,
              null,
              EvaluationReason.ERROR,
              ErrorCode.PARSE_ERROR,
              prereqRes.errorMessage(),
              flag.metadata()
          );
        }

        if (prereqRes.reason() == EvaluationReason.ERROR
            || !Objects.equals(prereqRes.variant(), prereq.variant())) {
          String disabledVariant = flag.disabledVariant() != null
              ? flag.disabledVariant()
              : flag.defaultVariant();
          return resolveVariant(
              flagKey, flag, disabledVariant, EvaluationReason.DISABLED, expectedType, defaultValue
          );
        }
      }
    }

    List<TargetingRule> rules = flag.rules();
    for (TargetingRule rule : rules) {
      if (!ruleMatchesContext(rule, doc, ctx)) {
        continue;
      }
      if (rule.variant() != null) {
        return resolveVariant(
            flagKey, flag, rule.variant(), EvaluationReason.TARGETING_MATCH, expectedType, defaultValue
        );
      }
      if (rule.rollout() != null) {
        String splitVariant = resolveRolloutVariant(flagKey, rule.rollout(), ctx);
        if (splitVariant != null) {
          return resolveVariant(
              flagKey, flag, splitVariant, EvaluationReason.SPLIT, expectedType, defaultValue
          );
        }
      }
    }

    EvaluationReason reason = rules.isEmpty() ? EvaluationReason.STATIC : EvaluationReason.DEFAULT;
    return resolveVariant(flagKey, flag, flag.defaultVariant(), reason, expectedType, defaultValue);
  }

  @SuppressWarnings("unchecked")
  private static <T> EvaluationDetails<T> resolveVariant(
      String flagKey,
      FlagDefinition flag,
      String variantName,
      EvaluationReason reason,
      FlagType expectedType,
      T defaultValue
  ) {
    if (!flag.variants().containsKey(variantName)) {
      return new EvaluationDetails<>(
          flagKey,
          defaultValue,
          null,
          EvaluationReason.ERROR,
          ErrorCode.PARSE_ERROR,
          "Variant \"" + variantName + "\" not found on flag \"" + flagKey + "\".",
          flag.metadata()
      );
    }
    Object raw = flag.variants().get(variantName);
    if (!FlagsDocumentValidator.matchesFlagType(expectedType, raw)) {
      return new EvaluationDetails<>(
          flagKey,
          defaultValue,
          null,
          EvaluationReason.ERROR,
          ErrorCode.TYPE_MISMATCH,
          "Flag \"" + flagKey + "\" variant \"" + variantName + "\" is not a " + expectedType.wireName() + ".",
          flag.metadata()
      );
    }

    Object normalized = expectedType == FlagType.NUMBER && raw instanceof Number n
        ? n.doubleValue()
        : raw;

    return new EvaluationDetails<>(
        flagKey,
        (T) normalized,
        variantName,
        reason,
        null,
        null,
        flag.metadata()
    );
  }

  private static boolean ruleMatchesContext(
      TargetingRule rule,
      FlagsDocument doc,
      EvaluationContext ctx
  ) {
    for (String segName : rule.segments()) {
      Segment segment = doc.segments().get(segName);
      if (segment == null) {
        return false;
      }
      for (Condition cond : segment.conditions()) {
        if (!evaluateCondition(cond, ctx)) {
          return false;
        }
      }
    }
    for (Condition cond : rule.conditions()) {
      if (!evaluateCondition(cond, ctx)) {
        return false;
      }
    }
    return true;
  }

  private static String resolveRolloutVariant(
      String flagKey,
      Rollout rollout,
      EvaluationContext ctx
  ) {
    String bucketBy = rollout.bucketBy() != null && !rollout.bucketBy().isEmpty()
        ? rollout.bucketBy()
        : "targetingKey";
    Object rawKey = ctx.resolveAttribute(bucketBy);
    if (!(rawKey instanceof String || rawKey instanceof Number || rawKey instanceof Boolean)) {
      return null;
    }
    String keyStr = String.valueOf(rawKey);
    if (keyStr.isEmpty()) {
      return null;
    }
    String salt = rollout.salt() != null && !rollout.salt().isEmpty()
        ? rollout.salt()
        : flagKey;
    int bucket = MurmurHash3.computeBucket(salt, keyStr);

    int cumulative = 0;
    for (RolloutAllocation alloc : rollout.allocations()) {
      cumulative += alloc.weight();
      if (bucket < cumulative) {
        return alloc.variant();
      }
    }
    return null;
  }

  private static boolean evaluateCondition(Condition cond, EvaluationContext ctx) {
    Object actual = ctx.resolveAttribute(cond.attribute());
    Object target = cond.value();

    if (cond.operator() == Operator.EXISTS) {
      boolean isPresent = actual != null;
      return Boolean.FALSE.equals(target) ? !isPresent : isPresent;
    }

    if (actual == null) {
      return false;
    }

    return switch (cond.operator()) {
      case EQ -> valuesEqual(actual, target);
      case NEQ -> !valuesEqual(actual, target);
      case IN -> listContains(target, actual);
      case NOT_IN -> target instanceof List<?> && !listContains(target, actual);
      case CONTAINS -> containsValue(actual, target);
      case NOT_CONTAINS -> (actual instanceof String && target instanceof String && !((String) actual).contains((String) target))
          || (actual instanceof List<?> list && !listContains(list, target));
      case STARTS_WITH -> actual instanceof String a && target instanceof String t && a.startsWith(t);
      case ENDS_WITH -> actual instanceof String a && target instanceof String t && a.endsWith(t);
      case GT -> compareNumbers(actual, target) != null && compareNumbers(actual, target) > 0;
      case GTE -> compareNumbers(actual, target) != null && compareNumbers(actual, target) >= 0;
      case LT -> compareNumbers(actual, target) != null && compareNumbers(actual, target) < 0;
      case LTE -> compareNumbers(actual, target) != null && compareNumbers(actual, target) <= 0;
      case SEMVER_EQ -> compareSemver(actual, target, 0, true);
      case SEMVER_GT -> compareSemver(actual, target, 1, false);
      case SEMVER_GTE -> compareSemver(actual, target, 1, true);
      case SEMVER_LT -> compareSemver(actual, target, -1, false);
      case SEMVER_LTE -> compareSemver(actual, target, -1, true);
      case MATCHES -> actual instanceof String a && target instanceof String pat && matchesRegex(a, pat);
      case EXISTS -> false;
    };
  }

  private static boolean valuesEqual(Object a, Object b) {
    if (a instanceof Number na && b instanceof Number nb) {
      return Double.compare(na.doubleValue(), nb.doubleValue()) == 0;
    }
    return Objects.equals(a, b);
  }

  private static boolean listContains(Object listObj, Object needle) {
    if (!(listObj instanceof List<?> list)) {
      return false;
    }
    for (Object item : list) {
      if (valuesEqual(item, needle)) {
        return true;
      }
    }
    return false;
  }

  private static boolean containsValue(Object actual, Object target) {
    if (actual instanceof String a && target instanceof String t) {
      return a.contains(t);
    }
    if (actual instanceof List<?> list) {
      return listContains(list, target);
    }
    return false;
  }

  private static Integer compareNumbers(Object a, Object b) {
    if (!(a instanceof Number na) || !(b instanceof Number nb)) {
      return null;
    }
    double da = na.doubleValue();
    double db = nb.doubleValue();
    if (!Double.isFinite(da) || !Double.isFinite(db)) {
      return null;
    }
    return Double.compare(da, db);
  }

  private static boolean compareSemver(Object a, Object b, int sign, boolean allowEqual) {
    if (!(a instanceof String sa) || !(b instanceof String sb)) {
      return false;
    }
    Integer cmp = Semver.compare(sa, sb);
    if (cmp == null) {
      return false;
    }
    if (sign == 0) {
      return cmp == 0;
    }
    return sign > 0 ? (allowEqual ? cmp >= 0 : cmp > 0) : (allowEqual ? cmp <= 0 : cmp < 0);
  }

  private static boolean matchesRegex(String input, String pattern) {
    if (pattern.length() > MAX_REGEX_LENGTH) {
      return false;
    }
    Pattern compiled = REGEX_CACHE.computeIfAbsent(pattern, key -> {
      try {
        return Pattern.compile(key);
      } catch (PatternSyntaxException ex) {
        return null;
      }
    });
    return compiled != null && compiled.matcher(input).find();
  }
}
