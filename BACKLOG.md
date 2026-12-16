# Pallattu Flags Roadmap

Self-hosted, cloud-agnostic OpenFeature platform with zero-runtime-dependency core SDKs for Java/Spring Boot, Node.js, React, and Angular.

- [x] **F1: Flag Schema v1, Bucketing Spec, OFREP Contract & Golden Conformance Suite (`spec/`)**
  - Defined [spec/v1/flags-document.schema.json](spec/v1/flags-document.schema.json) (Draft 2020-12) covering `boolean`, `string`, `number`, and `object` flags, reusable segments, targeting rules, 19 comparison operators, and percentage rollouts.
  - Specified deterministic MurmurHash3 x86 32-bit bucketing ([spec/v1/bucketing.md](spec/v1/bucketing.md)) and documented the Server Sync (HTTP + SSE) and OFREP (`/ofrep/v1`) data-plane contracts ([spec/v1/protocol.md](spec/v1/protocol.md)).
  - Created a 33-case golden conformance test suite ([spec/v1/conformance/cases.json](spec/v1/conformance/cases.json)) covering flag types, disabled states, error codes, operators, segments, nested/literal context resolution, and deterministic rollouts.
- [x] **F2: Zero-Dependency TypeScript Core Engine & Sync Client (`@pallattu/flags`)**
  - Implemented pure-TS MurmurHash3 x86 32-bit hashing (`hash.ts`), SemVer 2.0.0 comparator (`semver.ts`), strict `FlagsDocument` v1 validator with explicit field paths (`validator.ts`), `FlagEvaluator` (`evaluator.ts`), and `PallattuFlagsClient` (`client.ts`) supporting static, HTTP polling (`ETag`/`304`), and SSE streaming with exponential backoff.
  - Verified `"dependencies": {}` in [packages/core/package.json](packages/core/package.json), zero `node:*` imports in `packages/core/src/`, clean `tsc` ESM + `.d.ts` output, and 43/43 passing Vitest tests (`hash.test.ts`, `validator.test.ts`, `client.test.ts`, and 34 assertions in `conformance.test.ts`).
- [x] **F3: Zero-Dependency Browser Client (`@pallattu/flags-web`)**
  - Implemented `PallattuWebClient` (`packages/web`) targeting OFREP (`/ofrep/v1/evaluate/flags` and `/ofrep/v1/stream`) with synchronous `localStorage` cache hydration, `ETag`/`304` conditional polling, `setContext` live re-evaluation, and SSE invalidation with exponential backoff.
  - Verified `"dependencies": {}`, zero `node:*` imports in `src/`, under 5 KB gzipped compiled output, and 4/4 tests in `packages/web/test/web-client.test.ts`.
- [x] **F4: OpenFeature TypeScript Providers & Framework SDKs**
  - Built `@pallattu/flags-openfeature-server` (`PallattuServerProvider`) and `@pallattu/flags-openfeature-web` (`PallattuWebProvider`) wrapping the zero-dependency cores and forwarding configuration-change and error events.
  - Built `@pallattu/flags-react` (`FlagsProvider` and `useSyncExternalStore`-based hooks) and `@pallattu/flags-angular` (`provideFeatureFlags`, reactive `Signal` injectors, `createFeatureFlagGuard`, and standalone `FeatureFlagDirective`); verified with `npm run typecheck && npm run build && npm test` (9 suites, 51/51 tests passed).
- [x] **F5: Zero-Dependency Java 17+ Core Engine & Conformance Parity (`java/pallattu-flags-core`)**
  - Implemented pure-JDK 17+ `SimpleJson`, `MurmurHash3`, `Semver`, immutable records/enums, `FlagsDocumentValidator`, `FlagsDocumentJson`, `FlagEvaluator`, and `PallattuFlagsClient` using `java.net.http.HttpClient` for static, HTTP polling (`ETag`/`304`), and SSE streaming synchronization.
  - Verified zero third-party runtime dependencies in [java/pallattu-flags-core/pom.xml](java/pallattu-flags-core/pom.xml) and 41/41 passing JUnit 5 tests (`MurmurHash3Test`, `FlagsDocumentValidatorTest`, `PallattuFlagsClientTest`, and 34 assertions in `ConformanceTest`) via `./mvnw -B verify`.
- [x] **F6: OpenFeature Java Provider & Spring Boot Starter**
  - Built `java/pallattu-flags-openfeature` (`PallattuOpenFeatureProvider` implementing `EventProvider` with configuration-change and error event forwarding).
  - Built `java/pallattu-flags-spring-boot-starter` (`PallattuFlagsProperties`, `PallattuFlagsAutoConfiguration`, `@FeatureGate` + `FeatureGateAspect`, `PallattuFlagsHealthIndicator`, `PallattuFlagsMetricsHook`, and `SpringSecurityContextResolver`); verified across all 4 reactor modules via `./mvnw -B verify`.
- [x] **F7: Self-Hosted Control Plane, Ruleset Sync (HTTP/SSE) & OFREP API (`server/`)**
  - Built `@pallattu/flags-server` (`server/`) with `SqliteStorage` (`node:sqlite` WAL mode) and `PostgresStorage` (`LISTEN/NOTIFY` multi-replica fan-out), project/environment/flag/segment CRUD, SHA-256 hashed API keys (`server` vs `client`), audit logs, `/healthz`, `/readyz`, Prometheus `/metrics`, `/api/v1/sync/*` (`ETag`/`304` + SSE `snapshot`), and `/ofrep/v1/*` (bulk/single evaluation + SSE `invalidate` without leaking raw rules).
  - Verified end-to-end integration with real `PallattuFlagsClient` and `PallattuWebClient` in `server/test/server.test.ts` (3/3 suites passing).
- [x] **F8: Self-Hosted Admin Web Console (`ui/`)**
  - Built `@pallattu/flags-ui` (`ui/`) with zero runtime dependencies, `color-scheme: light dark` + `light-dark()` tokens, native `<dialog>` modals, responsive container-query tables, XSS-safe DOM updates, and tabs for Flags, Segments, Live Evaluator, API Keys, Audit Log, and JSON Sync; verified in `ui/test/ui.test.ts`.
- [x] **F9: Type-Safe Flag Codegen CLI & GitOps Import/Export (`packages/cli`)**
  - Built `@pallattu/flags-cli` (`validate`, `generate --lang ts|java`, `diff`, `export`, and `import` commands) generating typed TypeScript clients and Java 17 flag helpers from `FlagsDocument` v1 payloads.
  - Verified generated TypeScript output with the TypeScript compiler API and live server `import`/`export` roundtrips in `packages/cli/test/cli.test.ts`.
- [x] **F10: Cloud-Agnostic Deployment Kit, CI/CD & Release Workflows (`deploy/`, `.github/workflows/`)**
  - Added multi-stage `deploy/Dockerfile`, `deploy/docker-compose.yml` (SQLite default + optional PostgreSQL 16 profile), Helm chart (`deploy/helm/pallattu-flags/`), and Terraform starters for AWS ECS Fargate (`deploy/aws/`) and Google Cloud Run (`deploy/gcp/`).
  - Added GitHub Actions CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) and tag release pipeline ([.github/workflows/release.yml](.github/workflows/release.yml)).
