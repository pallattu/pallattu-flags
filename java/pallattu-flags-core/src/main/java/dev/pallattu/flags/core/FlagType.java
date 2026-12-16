package dev.pallattu.flags.core;

public enum FlagType {
  BOOLEAN("boolean"),
  STRING("string"),
  NUMBER("number"),
  OBJECT("object");

  private final String wireName;

  FlagType(String wireName) {
    this.wireName = wireName;
  }

  public String wireName() {
    return wireName;
  }

  public static FlagType fromWireName(String raw) {
    for (FlagType value : values()) {
      if (value.wireName.equals(raw)) {
        return value;
      }
    }
    return null;
  }
}
