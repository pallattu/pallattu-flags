package dev.pallattu.flags.core;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * SemVer 2.0.0 comparator matching the TypeScript core implementation.
 */
public final class Semver {

  private static final Pattern SEMVER_PATTERN = Pattern.compile(
      "^v?(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$"
  );
  private static final Pattern NUMERIC_ID = Pattern.compile("^(0|[1-9]\\d*)$");

  private Semver() {}

  private record Parsed(int major, int minor, int patch, String[] prerelease) {}

  private static Parsed parse(String value) {
    if (value == null) {
      return null;
    }
    Matcher m = SEMVER_PATTERN.matcher(value.trim());
    if (!m.matches()) {
      return null;
    }
    int major = Integer.parseInt(m.group(1));
    int minor = Integer.parseInt(m.group(2));
    int patch = Integer.parseInt(m.group(3));
    String pre = m.group(4);
    String[] parts = pre == null || pre.isEmpty() ? new String[0] : pre.split("\\.");
    return new Parsed(major, minor, patch, parts);
  }

  public static Integer compare(String a, String b) {
    Parsed left = parse(a);
    Parsed right = parse(b);
    if (left == null || right == null) {
      return null;
    }
    if (left.major != right.major) {
      return Integer.compare(left.major, right.major);
    }
    if (left.minor != right.minor) {
      return Integer.compare(left.minor, right.minor);
    }
    if (left.patch != right.patch) {
      return Integer.compare(left.patch, right.patch);
    }

    String[] lp = left.prerelease;
    String[] rp = right.prerelease;
    if (lp.length == 0 && rp.length == 0) {
      return 0;
    }
    if (lp.length == 0) {
      return 1;
    }
    if (rp.length == 0) {
      return -1;
    }

    int limit = Math.min(lp.length, rp.length);
    for (int i = 0; i < limit; i++) {
      String li = lp[i];
      String ri = rp[i];
      if (li.equals(ri)) {
        continue;
      }
      boolean ln = NUMERIC_ID.matcher(li).matches();
      boolean rn = NUMERIC_ID.matcher(ri).matches();
      if (ln && rn) {
        return Long.compare(Long.parseLong(li), Long.parseLong(ri));
      }
      if (ln != rn) {
        return ln ? -1 : 1;
      }
      return li.compareTo(ri) < 0 ? -1 : 1;
    }
    return Integer.compare(lp.length, rp.length);
  }
}
