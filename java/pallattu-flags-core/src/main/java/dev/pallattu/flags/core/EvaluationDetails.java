package dev.pallattu.flags.core;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

public record EvaluationDetails<T>(
    String flagKey,
    T value,
    String variant,
    EvaluationReason reason,
    ErrorCode errorCode,
    String errorMessage,
    Map<String, Object> flagMetadata
) {
  public EvaluationDetails {
    flagMetadata = flagMetadata == null || flagMetadata.isEmpty()
        ? Map.of()
        : Collections.unmodifiableMap(new LinkedHashMap<>(flagMetadata));
  }
}
