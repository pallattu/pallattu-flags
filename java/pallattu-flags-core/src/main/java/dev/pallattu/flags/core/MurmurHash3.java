package dev.pallattu.flags.core;

import java.nio.charset.StandardCharsets;

/**
 * Deterministic MurmurHash3 x86 32-bit implementation matching spec/v1/bucketing.md.
 */
public final class MurmurHash3 {

  private MurmurHash3() {}

  public static int hash32(String input, int seed) {
    byte[] bytes = input.getBytes(StandardCharsets.UTF_8);
    int length = bytes.length;
    int c1 = 0xcc9e2d51;
    int c2 = 0x1b873593;

    int h1 = seed;
    int roundedEnd = length & ~0x03;

    for (int i = 0; i < roundedEnd; i += 4) {
      int k1 = (bytes[i] & 0xff)
          | ((bytes[i + 1] & 0xff) << 8)
          | ((bytes[i + 2] & 0xff) << 16)
          | ((bytes[i + 3] & 0xff) << 24);

      k1 *= c1;
      k1 = (k1 << 15) | (k1 >>> 17);
      k1 *= c2;

      h1 ^= k1;
      h1 = (h1 << 13) | (h1 >>> 19);
      h1 = h1 * 5 + 0xe6546b64;
    }

    int k1 = 0;
    switch (length & 0x03) {
      case 3:
        k1 ^= (bytes[roundedEnd + 2] & 0xff) << 16;
      case 2:
        k1 ^= (bytes[roundedEnd + 1] & 0xff) << 8;
      case 1:
        k1 ^= (bytes[roundedEnd] & 0xff);
        k1 *= c1;
        k1 = (k1 << 15) | (k1 >>> 17);
        k1 *= c2;
        h1 ^= k1;
      default:
        break;
    }

    h1 ^= length;
    h1 ^= h1 >>> 16;
    h1 *= 0x85ebca6b;
    h1 ^= h1 >>> 13;
    h1 *= 0xc2b2ae35;
    h1 ^= h1 >>> 16;

    return h1;
  }

  public static int computeBucket(String salt, String key) {
    int hash = hash32(salt + ":" + key, 0);
    return Integer.remainderUnsigned(hash, 100_000);
  }
}
