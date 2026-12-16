package dev.pallattu.flags.core;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

public record FlagDefinition(
    FlagType type,
    FlagState state,
    Map<String, Object> variants,
    String defaultVariant,
    String disabledVariant,
    Map<String, Object> metadata,
    List<TargetingRule> rules
) {
  public FlagDefinition {
    variants = variants == null
        ? Map.of()
        : Collections.unmodifiableMap(new LinkedHashMap<>(variants));
    metadata = metadata == null
        ? Map.of()
        : Collections.unmodifiableMap(new LinkedHashMap<>(metadata));
    rules = rules == null ? List.of() : List.copyOf(rules);
  }
}
