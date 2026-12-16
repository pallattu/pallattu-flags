package dev.pallattu.flags.core;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Immutable evaluation context with top-level and nested dot-path attribute lookup.
 */
public final class EvaluationContext {

  private static final EvaluationContext EMPTY = new EvaluationContext(null, Map.of());

  private final String targetingKey;
  private final Map<String, Object> attributes;

  public EvaluationContext(String targetingKey, Map<String, Object> attributes) {
    this.targetingKey = targetingKey;
    Map<String, Object> copy = new LinkedHashMap<>();
    if (attributes != null) {
      copy.putAll(attributes);
    }
    if (targetingKey != null && !copy.containsKey("targetingKey")) {
      copy.put("targetingKey", targetingKey);
    }
    this.attributes = Collections.unmodifiableMap(copy);
  }

  public static EvaluationContext empty() {
    return EMPTY;
  }

  public static EvaluationContext of(Map<String, Object> attributes) {
    if (attributes == null || attributes.isEmpty()) {
      return EMPTY;
    }
    Object rawKey = attributes.get("targetingKey");
    String key = rawKey instanceof String s ? s : null;
    return new EvaluationContext(key, attributes);
  }

  public static Builder builder() {
    return new Builder();
  }

  public String targetingKey() {
    return targetingKey;
  }

  public Map<String, Object> attributes() {
    return attributes;
  }

  public Object resolveAttribute(String attribute) {
    if (attribute == null || attribute.isEmpty()) {
      return null;
    }
    if (attributes.containsKey(attribute)) {
      return attributes.get(attribute);
    }
    String[] parts = attribute.split("\\.");
    Object current = attributes;
    for (String part : parts) {
      if (!(current instanceof Map<?, ?> map) || !map.containsKey(part)) {
        return null;
      }
      current = map.get(part);
    }
    return current;
  }

  public static final class Builder {
    private String targetingKey;
    private final Map<String, Object> attributes = new LinkedHashMap<>();

    public Builder targetingKey(String targetingKey) {
      this.targetingKey = targetingKey;
      return this;
    }

    public Builder put(String key, Object value) {
      this.attributes.put(key, value);
      return this;
    }

    public Builder putAll(Map<String, Object> values) {
      if (values != null) {
        this.attributes.putAll(values);
      }
      return this;
    }

    public EvaluationContext build() {
      return new EvaluationContext(targetingKey, attributes);
    }
  }
}
