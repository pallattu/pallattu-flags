# Changelog

All notable changes to Pallattu Flags will be documented in this file.

## [0.2.0] - 2026-12-16

Enterprise auditing, lifecycle automation, scoped access control, and browser developer experience release.

### Added
- **Rich Auditing & Protected Environments (`F19`):** Before/after diffs in `audit_logs`, SHA-256 hash chaining (`prevHash`/`entryHash`) with `GET /api/v1/admin/audit/verify`, multi-field filtering (`actor`, `action`, `target`, date range, cursor), CSV & NDJSON export, per-environment `requireApproval` protection locks (`409 APPROVAL_REQUIRED`), and 4-eyes non-self-approval enforcement (`403`).
- **Signed Outbound Webhooks (`F20`):** `WebhookDispatcher` delivering HMAC-SHA256 signed JSON events (`X-Pallattu-Signature`) with 3-attempt retries, delivery history logs, test pings, and Admin Console controls.
- **Automatic SDK Telemetry Batching (`F21`):** Opt-in batched evaluation telemetry uploads to `POST /api/v1/sync/telemetry` with failure requeuing in `@pallattu/flags`, Java `pallattu-flags-core`, and `pallattu-flags-spring-boot-starter`.
- **Flag Prerequisites, Scheduled Changes & Environment Promotion (`F22`):** Cross-SDK `prerequisites` validation/cycle detection/evaluation in TypeScript & Java 17 (with golden conformance cases), timed scheduled flag changes with background & manual due execution, and multi-environment flag promotion (automatically opening Change Requests for protected environments).
- **Real PostgreSQL 16 CI Suite (`F23`):** Postgres 16 container integration test suite in CI covering `PostgresStorage` governance, webhooks, schedules, telemetry, audit chain verification, and `LISTEN/NOTIFY`.
- **Scoped RBAC & Browser OIDC PKCE SSO (`F24`):** Per-project and per-environment role grants in `ADMIN_TOKENS`, `GET /api/v1/auth/config` discovery, and Admin Console PKCE "Sign in with SSO" authentication flow.
- **Visual Prerequisite Editor, Flag Archival & Web Dev Overrides (`F25`):** Visual prerequisites builder and archive metadata toggles in the Admin Console flag dialog, plus `setOverride`/`clearOverride`/`applyUrlOverrides` in `@pallattu/flags-web`.
- **Docs & Playground Refresh (`F26`):** Interactive prerequisite cascade demo and updated governance/telemetry guides at https://flags.pallattu.dev/.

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
- Self-hosted Node 22 control plane (`@pallattu/flags-server`) supporting SQLite (`node:sqlite` WAL) and PostgreSQL (`LISTEN/NOTIFY`), hashed server/client API keys, Prometheus `/metrics`, and atomic CDN snapshot publishing.
- Enterprise governance features: pure Node 22 crypto OIDC/JWT SSO (`HS256`, `RS256`, `ES256` with OIDC discovery and JWKS caching), environment revision history with rollback, change request proposals with diffs and approvals, and evaluation telemetry with stale-flag detection.
- Accessible Admin Web Console (`@pallattu/flags-ui`) with visual rule and percentage rollout builder and Governance panel.
- Cloud-agnostic deployment kit (`deploy/`) with multi-stage Dockerfile, Docker Compose, Helm chart, AWS ECS Fargate Terraform starter, and Google Cloud Run Terraform starter.
- Interactive docs and live playground hosted at https://flags.pallattu.dev/.
