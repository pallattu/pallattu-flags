# Changelog

All notable changes to Pallattu Flags will be documented in this file.

## [0.1.0] - 2026-12-16

Initial open-source release of the Pallattu Flags self-hosted OpenFeature platform.

### Packages & SDKs
- `@pallattu/flags`: Zero-dependency TypeScript core engine with deterministic MurmurHash3 x86 32-bit bucketing, SemVer 2.0.0 comparator, `FlagsDocument` v1 validator, local `FlagEvaluator`, and HTTP/SSE sync client.
- `@pallattu/flags-web`: Zero-dependency browser OFREP client with `localStorage` cache hydration, conditional `ETag`/`304` polling, live `setContext` evaluation, and SSE invalidation.
- `@pallattu/flags-openfeature-server` and `@pallattu/flags-openfeature-web`: OpenFeature Server and Web SDK providers forwarding configuration-change and error events.
- `@pallattu/flags-react` and `@pallattu/flags-angular`: Reactive React hooks (`useSyncExternalStore`) and Angular standalone Signals, route guards, and structural directives.
- `@pallattu/flags-cli`: Flag validation, environment diffing, GitOps import/export, and TypeScript / Java 17 code generation (`pallattu-flags`).
- Java 17+ modules (`dev.pallattu`): Zero-dependency `pallattu-flags-core`, `pallattu-flags-openfeature`, and `pallattu-flags-spring-boot-starter` (`@FeatureGate`, Actuator health indicator, Micrometer metrics, and Spring Security context resolution).

### Control Plane, Console & Deployment
- Self-hosted Node 22 control plane (`@pallattu/flags-server`) supporting SQLite (`node:sqlite` WAL) and PostgreSQL (`LISTEN/NOTIFY`), hashed server/client API keys, Prometheus `/metrics`, webhook delivery, and atomic CDN snapshot publishing.
- Enterprise governance features: pure Node 22 crypto OIDC/JWT SSO (`HS256`, `RS256`, `ES256` with OIDC discovery and JWKS caching), environment revision history with rollback, change request proposals with diffs and approvals, and evaluation telemetry with stale-flag detection.
- Accessible Admin Web Console (`@pallattu/flags-ui`) with visual rule and percentage rollout builder and Governance panel.
- Cloud-agnostic deployment kit (`deploy/`) with multi-stage Dockerfile, Docker Compose, Helm chart, AWS ECS Fargate Terraform starter, and Google Cloud Run Terraform starter.
- Interactive docs and live playground hosted at https://flags.pallattu.dev/.
