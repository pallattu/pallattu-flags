# Pallattu Flags

A self-hosted, cloud-agnostic feature toggling platform built on the OpenFeature specification (including OFREP) with zero-runtime-dependency core SDKs.

Designed for teams that want to run feature flag infrastructure inside their own cloud accounts (AWS, GCP, Azure, or on-prem) without third-party SaaS lock-in, heavy runtime dependency trees, or user attribute data leaving their network.

## Core Design Goals

- **Self-hosted and cloud-agnostic**: Run the control plane and evaluation server anywhere as a standard container with SQLite for local or small setups and PostgreSQL for multi-replica deployments.
- **OpenFeature and OFREP compliant**: Implements the OpenFeature specification and the OpenFeature Remote Evaluation Protocol (`/ofrep/v1`) alongside thin provider adapters.
- **Zero-runtime-dependency cores**: Core libraries for Java (`pallattu-flags-core`) and TypeScript/JavaScript (`@pallattu/flags`, `@pallattu/flags-web`) use only language standard libraries and platform APIs.
- **Safe client/server separation**: Backend SDKs (Spring Boot, Node.js) sync rulesets and evaluate locally in memory. Frontend SDKs (React, Angular) receive pre-evaluated flag values so internal targeting rules never leak to the browser.
- **Deterministic cross-language evaluation**: All SDKs share a versioned flag schema, hashing specification, and golden conformance test suite.

## Quick Start (`@pallattu/flags`)

```ts
import { PallattuFlagsClient } from "@pallattu/flags";

const client = new PallattuFlagsClient({
  initialDocument: {
    schemaVersion: "1.0",
    revision: "rev-1",
    flags: {
      "new-checkout": {
        type: "boolean",
        state: "ENABLED",
        variants: { on: true, off: false },
        defaultVariant: "off",
        rules: [
          {
            conditions: [{ attribute: "plan", operator: "eq", value: "pro" }],
            variant: "on"
          }
        ]
      }
    }
  }
});

await client.ready();
const enabled = client.getBooleanValue("new-checkout", false, {
  targetingKey: "user-123",
  plan: "pro"
});
```

## Milestone Status

- **F1 (Completed):** Flag Schema v1 (`spec/v1/flags-document.schema.json`), MurmurHash3 bucketing spec (`spec/v1/bucketing.md`), data-plane protocol (`spec/v1/protocol.md`), and golden conformance suite (`spec/v1/conformance/cases.json`).
- **F2 (Completed):** Zero-dependency TypeScript core engine and sync client (`@pallattu/flags` in `packages/core`).
- See [BACKLOG.md](BACKLOG.md) for the full roadmap (`F1` through `F10`).

## Planned Monorepo Layout

- `spec/` - Versioned flag and targeting JSON schema, deterministic bucketing specification, and cross-language conformance test suite.
- `server/` - Self-hosted control plane, ruleset sync API (HTTP + SSE), and OFREP (`/ofrep/v1`) evaluation API.
- `ui/` - Admin web interface for projects, environments, flags, targeting rules, and audit logs.
- `packages/` - TypeScript and JavaScript libraries:
  - `@pallattu/flags` (zero-dependency core for Node.js, Bun, Deno, and edge runtimes)
  - `@pallattu/flags-web` (zero-dependency browser core)
  - `@pallattu/flags-openfeature-server` (OpenFeature server provider)
  - `@pallattu/flags-openfeature-web` (OpenFeature web provider)
  - `@pallattu/flags-react` (React hooks and provider helpers)
  - `@pallattu/flags-angular` (Angular signals, directives, and route guards)
- `java/` - Java 17+ and Spring Boot modules under `dev.pallattu`:
  - `pallattu-flags-core` (zero-dependency Java evaluation and sync core)
  - `pallattu-flags-openfeature` (OpenFeature Java provider)
  - `pallattu-flags-spring-boot-starter` (Spring Boot auto-configuration, Actuator health, Micrometer metrics, and context resolution)
- `deploy/` - Dockerfiles, Docker Compose, Helm charts, and starter deployment templates for AWS, GCP, and Kubernetes.

## License

MIT License. See [LICENSE](LICENSE) for details.
