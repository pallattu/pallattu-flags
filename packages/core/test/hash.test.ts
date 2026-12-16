import { describe, expect, it } from "vitest";
import { computeBucket, murmurHash3_32 } from "../src/index.js";

describe("murmurHash3_32", () => {
  it("matches canonical MurmurHash3 x86 32-bit vectors (seed 0)", () => {
    expect(murmurHash3_32("")).toBe(0x00000000);
    expect(murmurHash3_32("hello")).toBe(0x248bfa47);
    expect(murmurHash3_32("The quick brown fox jumps over the lazy dog")).toBe(
      0x2e4ff723
    );
  });

  it("handles multibyte UTF-8 characters deterministically", () => {
    const first = murmurHash3_32("user-🚀-東京");
    const second = murmurHash3_32("user-🚀-東京");
    expect(first).toBe(second);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThanOrEqual(0xffffffff);
  });

  it("produces balanced buckets across [0, 100000)", () => {
    let belowHalf = 0;
    const total = 2000;
    for (let i = 0; i < total; i += 1) {
      const bucket = computeBucket("exp-balance", `user-${i}`);
      expect(bucket).toBeGreaterThanOrEqual(0);
      expect(bucket).toBeLessThan(100_000);
      if (bucket < 50_000) {
        belowHalf += 1;
      }
    }
    expect(belowHalf).toBeGreaterThan(900);
    expect(belowHalf).toBeLessThan(1100);
  });
});
