package dev.pallattu.flags.core;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class MurmurHash3Test {

  @Test
  void matchesCanonicalVectors() {
    assertEquals(0x00000000, MurmurHash3.hash32("", 0));
    assertEquals(0x248bfa47, MurmurHash3.hash32("hello", 0));
    assertEquals(0x2e4ff723, MurmurHash3.hash32("The quick brown fox jumps over the lazy dog", 0));
  }

  @Test
  void matchesRolloutBucketsFromSpec() {
    assertEquals(30574, MurmurHash3.computeBucket("rollout-50-50", "user-1"));
    assertEquals(58660, MurmurHash3.computeBucket("rollout-50-50", "user-2"));
    assertEquals(6803, MurmurHash3.computeBucket("custom-exp-2026", "acct-15"));
    assertEquals(73960, MurmurHash3.computeBucket("custom-exp-2026", "acct-1"));
  }

  @Test
  void producesBalancedBuckets() {
    int belowHalf = 0;
    for (int i = 0; i < 2000; i++) {
      int bucket = MurmurHash3.computeBucket("exp-balance", "user-" + i);
      assertTrue(bucket >= 0 && bucket < 100_000);
      if (bucket < 50_000) {
        belowHalf++;
      }
    }
    assertTrue(belowHalf > 900 && belowHalf < 1100);
  }
}
