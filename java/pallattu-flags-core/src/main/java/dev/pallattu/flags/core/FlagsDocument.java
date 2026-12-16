package dev.pallattu.flags.core;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

public record FlagsDocument(
    String schemaVersion,
    String revision,
    String updatedAt,
    Map<String, Segment> segments,
    Map<String, FlagDefinition> flags
) {
  public FlagsDocument {
    segments = segments == null
        ? Map.of()
        : Collections.unmodifiableMap(new LinkedHashMap<>(segments));
    flags = flags == null
        ? Map.of()
        : Collections.unmodifiableMap(new LinkedHashMap<>(flags));
  }
}
