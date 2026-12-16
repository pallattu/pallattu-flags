package dev.pallattu.flags.core;

import java.util.List;

public record ValidationResult(boolean valid, List<ValidationIssue> issues) {
  public ValidationResult {
    issues = issues == null ? List.of() : List.copyOf(issues);
  }
}
