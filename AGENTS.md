# AGENTS.md

Guidelines, layout, and guardrails for `pallattu/pallattu-flags`.

## Repository Layout

- `spec/` - Versioned flag/rule JSON schema, deterministic bucketing spec, and golden conformance test vectors shared by Java and TypeScript SDKs.
- `server/` - Self-hosted control plane, ruleset sync API (HTTP + SSE), and OFREP (`/ofrep/v1`) evaluation API.
- `ui/` - Admin web console for managing projects, environments, flags, rules, API keys, and audit logs.
- `packages/` - TypeScript/JavaScript monorepo packages published under `@pallattu/*`:
  - `@pallattu/flags`
  - `@pallattu/flags-web`
  - `@pallattu/flags-openfeature-server`
  - `@pallattu/flags-openfeature-web`
  - `@pallattu/flags-react`
  - `@pallattu/flags-angular`
- `java/` - Maven multi-module build under `groupId: dev.pallattu` (Java 17+):
  - `pallattu-flags-core`
  - `pallattu-flags-openfeature`
  - `pallattu-flags-spring-boot-starter`
- `deploy/` - Container definitions, `docker-compose.yml`, Helm charts, and cloud starter manifests (AWS, GCP, Kubernetes).

## Architectural Guardrails

1. **Zero runtime dependencies in cores**:
   - `@pallattu/flags`, `@pallattu/flags-web`, and `pallattu-flags-core` must have zero third-party runtime dependencies.
   - Use standard platform APIs (`fetch`, Web Streams, `java.net.http.HttpClient`, standard library primitives).
2. **Thin OpenFeature and framework layers**:
   - OpenFeature providers (`@pallattu/flags-openfeature-server`, `@pallattu/flags-openfeature-web`, `pallattu-flags-openfeature`) and framework integrations (`@pallattu/flags-react`, `@pallattu/flags-angular`, `pallattu-flags-spring-boot-starter`) wrap the core libraries rather than duplicating evaluation logic.
3. **Cross-language conformance**:
   - Every change to evaluation semantics, operators, or bucketing hashing must update `spec/` conformance tests and pass across both TypeScript and Java implementations.
4. **Client vs. server security boundary**:
   - Server SDKs evaluate full targeting rulesets locally in memory.
   - Browser/client SDKs must evaluate via OFREP or pre-evaluated client endpoints so raw targeting rules, internal segments, and user identifiers are never exposed to browsers.
5. **Resilience defaults**:
   - SDKs must support local/offline configuration, stale cache fallback, and code-level default values so flag server outages never disrupt host applications.

## Package & Publishing Conventions

- **GitHub Organization**: `pallattu` (`https://github.com/pallattu/pallattu-flags`)
- **npm scope**: `@pallattu` (prefix packages with `flags-` to avoid collisions with `pallattu-deck` packages such as `@pallattu/react` and `@pallattu/angular`)
- **Maven coordinates**: `groupId` `dev.pallattu`, `artifactId` `pallattu-flags-*`, Java 17+ (`maven.compiler.release=17`)
- **License**: MIT (`Copyright (c) 2026 Jacob George`)
- **Commit style**: Clear, concise imperative commit messages describing the change directly.
