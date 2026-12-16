# Release Evidence & Benchmarks

Generated on Node.js v22.23.2 (darwin/arm64) via `npm run verify:bench`.

## Compiled Bundle Sizes (ESM dist/)

| Package | Version | Files | Raw Size | Gzip Size (level 9) | Runtime Deps (listed) |
| :--- | :--- | ---: | ---: | ---: | ---: |
| `@pallattu/flags` | `0.1.0` | 7 | 40.58 KB (41551 B) | 8.14 KB (8338 B) | 0 |
| `@pallattu/flags-web` | `0.1.0` | 4 | 14.14 KB (14482 B) | 3.48 KB (3568 B) | 0 |
| `@pallattu/flags-openfeature-server` | `0.1.0` | 2 | 3.31 KB (3388 B) | 0.96 KB (987 B) | 1 |
| `@pallattu/flags-openfeature-web` | `0.1.0` | 2 | 3.43 KB (3517 B) | 1.01 KB (1034 B) | 1 |
| `@pallattu/flags-react` | `0.1.0` | 1 | 2.11 KB (2158 B) | 0.65 KB (665 B) | 1 |
| `@pallattu/flags-angular` | `0.1.0` | 1 | 5.70 KB (5840 B) | 1.65 KB (1687 B) | 1 |
| `@pallattu/flags-cli` | `0.1.0` | 5 | 16.01 KB (16397 B) | 3.85 KB (3947 B) | 1 |

Note: Workspace monorepo dependencies (such as `@pallattu/flags`) are counted if declared under `dependencies`; `@pallattu/flags` and `@pallattu/flags-web` carry 0 external third-party runtime dependencies.

## Local FlagEvaluator Performance (100,000 iterations after 5,000 warmup)

| Benchmark Case | Iterations | Total Time | Throughput | p50 Latency | p95 Latency | p99 Latency |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| Static boolean evaluation | 100,000 | 6.9 ms | 14,513,700 ops/s | 0.04 us | 0.04 us | 0.21 us |
| Segment + nested path + semver targeting | 100,000 | 26.1 ms | 3,835,447 ops/s | 0.21 us | 0.25 us | 0.46 us |
| MurmurHash3 percentage rollout (100k buckets) | 100,000 | 27.9 ms | 3,587,809 ops/s | 0.21 us | 0.29 us | 0.42 us |
