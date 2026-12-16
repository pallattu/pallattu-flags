package dev.pallattu.flags.core;

public enum FlagState {
  ENABLED,
  DISABLED;

  public static FlagState fromWireName(String raw) {
    if ("ENABLED".equals(raw)) {
      return ENABLED;
    }
    if ("DISABLED".equals(raw)) {
      return DISABLED;
    }
    return null;
  }
}
