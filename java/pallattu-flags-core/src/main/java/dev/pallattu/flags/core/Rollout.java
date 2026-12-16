package dev.pallattu.flags.core;

import java.util.List;

public record Rollout(String salt, String bucketBy, List<RolloutAllocation> allocations) {
  public Rollout {
    allocations = allocations == null ? List.of() : List.copyOf(allocations);
  }
}
