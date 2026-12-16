# Deterministic Bucketing Specification (v1)

Every Pallattu Flags SDK (TypeScript, Java, and any future language) must implement identical hashing and rollout bucketing so a user evaluates to the same variant across backend services and frontend clients.

## 1. Hash Algorithm

- **Algorithm:** MurmurHash3 x86 32-bit (`MurmurHash3_x86_32`)
- **Seed:** `0` (`0x00000000`)
- **Encoding:** UTF-8 bytes of the input string
- **Output representation:** Unsigned 32-bit integer in `[0, 4294967295]`
  - TypeScript/JavaScript: `hash >>> 0`
  - Java: `Integer.remainderUnsigned(hash, 100_000)` (or `Integer.toUnsignedLong(hash)`)

### Canonical MurmurHash3 x86 32-bit Reference Vectors (seed = 0)

| Input (UTF-8) | Unsigned Hex | Unsigned Decimal |
| --- | --- | --- |
| `""` | `0x00000000` | `0` |
| `"hello"` | `0x248bfa47` | `613153351` |
| `"The quick brown fox jumps over the lazy dog"` | `0x2e4ff723` | `776992547` |

## 2. Bucket Input String

For a flag key `flagKey` and a `Rollout` configuration:

1. `salt`: Use `rollout.salt` if it is a non-empty string; otherwise default to `flagKey`.
2. `bucketBy`: Attribute path used to extract the bucketing key from `EvaluationContext`. Defaults to `"targetingKey"`.
3. Resolve `rawBucketKey` from `EvaluationContext` using `bucketBy`:
   - First check literal top-level key `context[bucketBy]`.
   - Otherwise resolve dot-separated nested path (for example `user.org.id`).
   - If the resolved value is `undefined`, `null`, or cannot be converted to a non-empty string (accepted primitives: `string`, `number`, `boolean`), the rollout does **not** match and rule evaluation continues to the next rule (or falls through to `defaultVariant`).
4. Construct the hash input string:

```text
"${salt}:${bucketKey}"
```

## 3. Bucket Computation & Allocation Selection

1. Compute `hash = murmurHash3_32("${salt}:${bucketKey}", 0)`.
2. Compute `bucket = (hash >>> 0) % 100000`, yielding an integer in `[0, 99999]`.
   - `1` weight unit equals `0.001%` (`1000` = `1%`, `50000` = `50%`, `100000` = `100%`).
3. Iterate `rollout.allocations` in array order, maintaining `cumulative = 0`:
   - `cumulative += allocation.weight`
   - If `bucket < cumulative`, select `allocation.variant` with reason `"SPLIT"`.
4. If the total allocation weights sum to less than `100000` and `bucket >= totalWeight`, the rollout does not match and evaluation falls through to the next rule or `defaultVariant`.
