interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const NUMERIC_ID = /^(0|[1-9]\d*)$/;

/** Parses a SemVer 2.0.0 string, returning null when invalid. */
export function parseSemver(value: string): ParsedSemver | null {
  const match = SEMVER_PATTERN.exec(value.trim());
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/**
 * Compares two SemVer 2.0.0 strings.
 * Returns -1 if a < b, 0 if a == b, 1 if a > b, or null if either is invalid.
 */
export function compareSemver(a: string, b: string): number | null {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) {
    return null;
  }

  if (left.major !== right.major) {
    return left.major < right.major ? -1 : 1;
  }
  if (left.minor !== right.minor) {
    return left.minor < right.minor ? -1 : 1;
  }
  if (left.patch !== right.patch) {
    return left.patch < right.patch ? -1 : 1;
  }

  const leftPre = left.prerelease;
  const rightPre = right.prerelease;

  if (leftPre.length === 0 && rightPre.length === 0) {
    return 0;
  }
  if (leftPre.length === 0) {
    return 1;
  }
  if (rightPre.length === 0) {
    return -1;
  }

  const limit = Math.min(leftPre.length, rightPre.length);
  for (let i = 0; i < limit; i += 1) {
    const lId = leftPre[i];
    const rId = rightPre[i];
    if (lId === rId) {
      continue;
    }

    const lNum = NUMERIC_ID.test(lId);
    const rNum = NUMERIC_ID.test(rId);

    if (lNum && rNum) {
      const lVal = Number(lId);
      const rVal = Number(rId);
      return lVal < rVal ? -1 : 1;
    }
    if (lNum !== rNum) {
      return lNum ? -1 : 1;
    }
    return lId < rId ? -1 : 1;
  }

  if (leftPre.length === rightPre.length) {
    return 0;
  }
  return leftPre.length < rightPre.length ? -1 : 1;
}
