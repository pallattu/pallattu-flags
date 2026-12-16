const textEncoder = new TextEncoder();

/**
 * Computes an unsigned 32-bit MurmurHash3 (x86_32) digest over UTF-8 bytes.
 */
export function murmurHash3_32(input: string, seed = 0): number {
  const bytes = textEncoder.encode(input);
  const length = bytes.length;
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;

  let h1 = seed >>> 0;
  const roundedEnd = length & ~0x03;

  for (let i = 0; i < roundedEnd; i += 4) {
    let k1 =
      (bytes[i] & 0xff) |
      ((bytes[i + 1] & 0xff) << 8) |
      ((bytes[i + 2] & 0xff) << 16) |
      ((bytes[i + 3] & 0xff) << 24);

    k1 = Math.imul(k1, c1);
    k1 = (k1 << 15) | (k1 >>> 17);
    k1 = Math.imul(k1, c2);

    h1 ^= k1;
    h1 = (h1 << 13) | (h1 >>> 19);
    h1 = (Math.imul(h1, 5) + 0xe6546b64) | 0;
  }

  let k1 = 0;
  switch (length & 0x03) {
    case 3:
      k1 ^= (bytes[roundedEnd + 2] & 0xff) << 16;
    // falls through
    case 2:
      k1 ^= (bytes[roundedEnd + 1] & 0xff) << 8;
    // falls through
    case 1:
      k1 ^= bytes[roundedEnd] & 0xff;
      k1 = Math.imul(k1, c1);
      k1 = (k1 << 15) | (k1 >>> 17);
      k1 = Math.imul(k1, c2);
      h1 ^= k1;
  }

  h1 ^= length;
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h1 = Math.imul(h1, 0xc2b2ae35);
  h1 ^= h1 >>> 16;

  return h1 >>> 0;
}

/**
 * Computes a deterministic rollout bucket in [0, 99999] from a salt and key.
 */
export function computeBucket(salt: string, key: string): number {
  return murmurHash3_32(`${salt}:${key}`, 0) % 100_000;
}
