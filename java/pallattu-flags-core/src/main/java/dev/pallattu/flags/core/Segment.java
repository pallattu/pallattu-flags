package dev.pallattu.flags.core;

import java.util.List;

public record Segment(List<Condition> conditions) {
  public Segment {
    conditions = conditions == null ? List.of() : List.copyOf(conditions);
  }
}
