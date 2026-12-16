package dev.pallattu.flags.core;

import java.util.List;

public record TargetingRule(
    String id,
    List<String> segments,
    List<Condition> conditions,
    String variant,
    Rollout rollout
) {
  public TargetingRule {
    segments = segments == null ? List.of() : List.copyOf(segments);
    conditions = conditions == null ? List.of() : List.copyOf(conditions);
  }
}
