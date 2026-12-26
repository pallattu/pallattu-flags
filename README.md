# Pallattu Flags

A self-hosted, cloud-agnostic feature toggling platform built on the OpenFeature specification (including OFREP) with zero-runtime-dependency core SDKs.

[Live Docs & Interactive Playground](https://flags.pallattu.dev/) | [Cloudflare Hosted Setup](docs/cloudflare-hosted.md) | [Integration Recipes](docs/recipes.md) | [Roadmap](BACKLOG.md) | [Spec v1](spec/v1/protocol.md)

Designed for teams that want to run feature flag infrastructure inside their own cloud accounts (AWS, GCP, Azure, or on-prem) without third-party SaaS lock-in, heavy runtime dependency trees, or user attribute data leaving their network.

## Core Design Goals

- **Self-hosted and cloud-agnostic**: Run the control plane and evaluation server anywhere as a single container with SQLite for local or small setups and PostgreSQL (`LISTEN/NOTIFY`) for multi-replica deployments.
- **OpenFeature and OFREP compliant**: Implements the OpenFeature specification and the OpenFeature Remote Evaluation Protocol (`/ofrep/v1`) alongside thin provider adapters.
- **Zero-runtime-dependency cores**: Core libraries for Java (`pallattu-flags-core`) and TypeScript/JavaScript (`@pallattu/flags`, `@pallattu/flags-web`) use only language standard libraries and platform APIs.
- **Safe client/server separation**: Backend SDKs (Spring Boot, Node.js) sync rulesets and evaluate locally in memory. Frontend SDKs (React, Angular) receive pre-evaluated flag values so internal targeting rules never leak to the browser.
- **Deterministic cross-language evaluation**: All SDKs share a versioned flag schema, MurmurHash3 x86 32-bit bucketing specification, and golden conformance test suite (`spec/v1/conformance/cases.json`).

## Quickstarts

### 1. Run the Self-Hosted Control Plane & Admin UI (Docker)

```sh
docker compose -f deploy/docker-compose.yml up --build
```

Open `http://localhost:8080` for the Admin Web Console (visual rule builder, percentage rollout sliders, live evaluator, API keys, and audit logs), or use `--profile postgres` to run with PostgreSQL 16.

Environment options for production:
- `ADMIN_TOKEN` (single admin token) or `ADMIN_TOKENS='{"tok_v":"viewer","tok_e":"editor","tok_a":"admin"}'` for RBAC
- `SNAPSHOT_OUT_DIR=/var/www/snapshots` to atomically emit static `<envId>.json` + `.sha256` bundles for CDN distribution

### 2. Node.js / Edge (`@pallattu/flags` or `@pallattu/flags-openfeature-server`)

```ts
import { PallattuFlagsClient } from "@pallattu/flags";

const client = new PallattuFlagsClient({
  serverUrl: "https://flags.internal",
  apiKey: process.env.PALLATTU_SERVER_KEY,
  syncMode: "sse"
});

await client.ready();
const enabled = client.getBooleanValue("new-checkout", false, {
  targetingKey: "user-123",
  plan: "pro"
});
```

### 3. Spring Boot (`dev.pallattu:pallattu-flags-spring-boot-starter`)

```yaml
pallattu:
  flags:
    server-url: https://flags.internal
    api-key: ${PALLATTU_SERVER_KEY}
    sync-mode: SSE
```

Inject OpenFeature's `Client` or guard beans/methods with `@FeatureGate("new-checkout")`.

### 4. React & Angular (`@pallattu/flags-react`, `@pallattu/flags-angular`, `@pallattu/flags-web`)

- **React:** Wrap your app in `<FlagsProvider options={{ serverUrl, apiKey, context }}>` and read reactive values with `useBooleanFlag`, `useStringFlag`, `useNumberFlag`, or `useObjectFlag`.
- **Angular:** Register `provideFeatureFlags({ serverUrl, apiKey, context })` in `app.config.ts`, read reactive signals via `injectBooleanFlag`, guard routes with `createFeatureFlagGuard`, and toggle templates with `*featureFlag`.

### 5. Type-Safe Codegen & GitOps CLI (`@pallattu/flags-cli`)

```sh
npx pallattu-flags validate flags.json
npx pallattu-flags generate --lang ts --input flags.json --out src/flags.generated.ts
npx pallattu-flags generate --lang java --input flags.json --out TypedFlags.java
npx pallattu-flags diff dev.json prod.json
```

## Example Projects (`examples/`)

| Example | Stack | Location |
| --- | --- | --- |
| Spring Boot Web + Actuator + `@FeatureGate` | Java 17+, Spring Boot 3.4 | [examples/spring-boot-app](examples/spring-boot-app) |
| Node.js HTTP API + OpenFeature Server | Node 22+, `@pallattu/flags-openfeature-server` | [examples/node-api](examples/node-api) |
| React SPA + OFREP SSE | React 19, `@pallattu/flags-react` | [examples/react-app](examples/react-app) |
| Angular Standalone + Signals + Route Guard | Angular 19+, `@pallattu/flags-angular` | [examples/angular-app](examples/angular-app) |

## Docs & Playground Development

```sh
npm run dev         # Start local Vite docs + interactive playground
npm run build:demo  # Build static site to dist-demo/
```

## Repository Layout

- `spec/` - Flag Schema v1 (`spec/v1/flags-document.schema.json`, including `prerequisites`), MurmurHash3 bucketing spec, API protocol docs, and golden conformance suite.
- `server/` - Self-hosted control plane, ruleset sync API (`/api/v1/sync/*`), OFREP (`/ofrep/v1/*`), SQLite + PostgreSQL storage (verified against Postgres 16 in CI), scoped RBAC + OIDC/JWT SSO + browser PKCE auth config (`/api/v1/auth/config`), protected environments & 4-eyes enforcement, tamper-evident hash-chained audit logs (search, CSV/NDJSON export, `/audit/verify`), signed outbound webhooks (`X-Pallattu-Signature` + delivery logs), revision history & rollback, Change Request approvals, scheduled flag changes, environment promotion, evaluation telemetry / stale detection, static snapshot export, and Prometheus `/metrics`.
- `ui/` - Zero-dependency accessible Admin Web Console with visual rule/rollout/prerequisite builder, flag archival toggle, Audit search/verify/CSV export, OIDC PKCE SSO login, and Governance tab (Protected Env toggle, Environment Promotion, Change Requests, Revisions/Rollback, Telemetry, Scheduled Changes, Webhooks).
- `site/` & `index.html` - Interactive docs and live playground site deployed to GitHub Pages (https://flags.pallattu.dev/).
- `cloudflare/` - Hosted control plane package for Cloudflare Workers + D1 (`D1Storage`, Workers Static Assets for the Admin Console, Cron Trigger scheduled changes, Cloudflare Access JWT auth, and multi-origin CORS allowlisting; see [docs/cloudflare-hosted.md](docs/cloudflare-hosted.md)).
- `docs/` - Integration recipes ([docs/recipes.md](docs/recipes.md)), Cloudflare hosted guide ([docs/cloudflare-hosted.md](docs/cloudflare-hosted.md)), and benchmark evidence ([docs/release-evidence.md](docs/release-evidence.md)).
- `examples/` - Minimal starter projects for Spring Boot, Node.js, React, and Angular.
- `packages/` - TypeScript/JavaScript packages (`@pallattu/flags` with opt-in batched telemetry, `@pallattu/flags-web` with QA/dev URL overrides, `@pallattu/flags-openfeature-server`, `@pallattu/flags-openfeature-web`, `@pallattu/flags-react`, `@pallattu/flags-angular`, `@pallattu/flags-cli`).
- `java/` - Java 17+ Maven modules under `dev.pallattu` (`pallattu-flags-core` with prerequisites & telemetry batching, `pallattu-flags-openfeature`, `pallattu-flags-spring-boot-starter`).
- `deploy/` - Multi-stage `Dockerfile`, `docker-compose.yml`, Helm chart (`deploy/helm/pallattu-flags`), AWS ECS Fargate (`deploy/aws`), and GCP Cloud Run (`deploy/gcp`).

See [BACKLOG.md](BACKLOG.md) for the full milestone summary (`F1` through `F26`) and [CHANGELOG.md](CHANGELOG.md) for release notes.

## Verification

```sh
npm run build && npm run typecheck && npm test && npm run build:demo
npm run verify:bench
npm run test:e2e
cd java && ./mvnw -B verify
```

## License

MIT License. See [LICENSE](LICENSE) for details.

## Hosted service, privacy, and self-hosted responsibilities

Pallattu Flags is a personal, noncommercial open-source project operated by Jacob George (not a registered legal entity), licensed under MIT and provided **"AS IS"** without warranty or SLA.

- **Hosted control plane (`flags-api.pallattu.dev`):** Protected by Cloudflare Access for administrative actions; Cloudflare processes standard network metadata and D1 stores flag definitions and audit metadata. Do not include raw personally identifiable information (PII), credentials, or regulated data in `/ofrep/v1` evaluation or targeting contexts.
- **Self-hosted deployments (`server/`, `deploy/`):** Deploying operators act as the service operator and data controller responsible for TLS, authentication, API key rotation, backups, uptime, and privacy compliance.

## Accessibility

See the [accessibility statement](ACCESSIBILITY.md) for our accessibility target and how to report barriers.
