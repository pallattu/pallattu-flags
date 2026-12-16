package dev.pallattu.flags.core;

public enum Operator {
  EQ("eq"),
  NEQ("neq"),
  IN("in"),
  NOT_IN("notIn"),
  CONTAINS("contains"),
  NOT_CONTAINS("notContains"),
  STARTS_WITH("startsWith"),
  ENDS_WITH("endsWith"),
  GT("gt"),
  GTE("gte"),
  LT("lt"),
  LTE("lte"),
  SEMVER_EQ("semverEq"),
  SEMVER_GT("semverGt"),
  SEMVER_GTE("semverGte"),
  SEMVER_LT("semverLt"),
  SEMVER_LTE("semverLte"),
  EXISTS("exists"),
  MATCHES("matches");

  private final String wireName;

  Operator(String wireName) {
    this.wireName = wireName;
  }

  public String wireName() {
    return wireName;
  }

  public static Operator fromWireName(String raw) {
    for (Operator op : values()) {
      if (op.wireName.equals(raw)) {
        return op;
      }
    }
    return null;
  }
}
