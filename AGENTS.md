# AGENTS.md

Architectural boundaries, dependency constraints, and workflow rules for `pallattu/pallattu-flags`.

## Repository Layout

- `spec/` - Versioned flag/rule JSON schema, deterministic bucketing spec, API protocol docs, and golden conformance test vectors shared by Java and TypeScript SDKs.
- `server/` - Self-hosted control plane, ruleset sync API (HTTP + SSE), and OFREP (`/ofrep/v1`) evaluation API.
- `ui/` - Admin web console for managing projects, environments, flags, targeting rules, API keys, and audit logs.
- `packages/` - TypeScript/JavaScript monorepo packages published under `@pallattu/*`:
  - `@pallattu/flags` (`packages/core`)
  - `@pallattu/flags-web` (`packages/web`)
  - `@pallattu/flags-openfeature-server` (`packages/openfeature-server`)
  - `@pallattu/flags-openfeature-web` (`packages/openfeature-web`)
  - `@pallattu/flags-react` (`packages/react`)
  - `@pallattu/flags-angular` (`packages/angular`)
  - `@pallattu/flags-cli` (`packages/cli`)
- `java/` - Maven multi-module build under `groupId: dev.pallattu` (Java 17+):
  - `pallattu-flags-core`
  - `pallattu-flags-openfeature`
  - `pallattu-flags-spring-boot-starter`
- `deploy/` - Container definitions, `docker-compose.yml`, Helm charts, and starter cloud manifests (AWS, GCP, Kubernetes).

## Module Boundaries & Dependency Policy

- **Zero third-party runtime dependencies in cores:** `@pallattu/flags`, `@pallattu/flags-web`, and `pallattu-flags-core` must keep `"dependencies": {}` (and zero third-party Maven runtime dependencies in Java). Use standard platform APIs only (`fetch`, `TextEncoder`, Web Streams, `java.net.http.HttpClient`, JDK 17+ standard library).
- **Universal core runtime:** Keep `packages/core/src` free of Node-only imports (`node:fs`, `node:crypto`, `node:http`) so `@pallattu/flags` runs identically across Node 18+, Bun, Deno, browsers, and edge runtimes.
- **One-way internal dependencies:** OpenFeature providers (`@pallattu/flags-openfeature-server`, `@pallattu/flags-openfeature-web`, `pallattu-flags-openfeature`) and framework packages (`@pallattu/flags-react`, `@pallattu/flags-angular`, `pallattu-flags-spring-boot-starter`) wrap the core libraries and must never duplicate evaluation logic or create reverse dependencies.
- **Cross-language conformance parity:** Every change to flag schema, operators, or MurmurHash3 x86 32-bit bucketing in `spec/v1/` must update `spec/v1/conformance/cases.json` and pass across both TypeScript and Java implementations.
- **Client vs. server security boundary:** Server SDKs sync rulesets and evaluate locally in memory. Browser SDKs must evaluate via OFREP or pre-evaluated client endpoints so raw targeting rules, internal segments, and user attributes never reach browser clients.
- **Resilience defaults:** SDKs must support static/offline documents, stale snapshot fallback, and code-level defaults so control-plane outages never degrade host applications.

## Package & Publishing Conventions

- **GitHub Organization:** `pallattu` (`https://github.com/pallattu/pallattu-flags`)
- **npm scope:** `@pallattu` (prefix packages with `flags-` to avoid collisions with `pallattu-deck` packages such as `@pallattu/react` and `@pallattu/angular`)
- **Maven coordinates:** `groupId` `dev.pallattu`, `artifactId` `pallattu-flags-*`, Java 17+ (`maven.compiler.release=17`)
- **License:** MIT (`Copyright (c) 2026 Jacob George`)

## Verification & Workflow

- Before committing TypeScript changes, run `npm run typecheck && npm run build && npm test`.
- Once `java/` is initialized, run `./mvnw -B verify` before committing Java changes.
- Update `BACKLOG.md` and `README.md` as milestones ship.
- Keep all prose, comments, and commit messages plain and concise without em dashes.

## Legal, Privacy, Security, and Release Governance

Cross-reference central governance standards in `pallattu/pallattu-governance` (private repository).

- **Assess impact on feature changes:** Whenever introducing or modifying features that affect data collection, logs, cookies, OAuth/auth, AI or external APIs, third-party dependencies, bundled fonts/icons/assets, hosted endpoints, UI legal copy, or network/system privileges, assess the privacy, security, licensing, and legal implications before merging.
- **Brand and operator accuracy:** Keep brand separation between **Pallattu** (`pallattu.dev`, open-source software and technology projects) and **Kootayma** (`kootayma.com`, Christian community applications). Both are personal, noncommercial initiatives operated by Jacob George, not registered legal entities (never describe either as an LLC, corporation, or registered nonprofit).
- **Strict constraints:** Preserve existing licenses and copyright notices verbatim. Do not introduce monetization, advertisements, or donations. Do not introduce inaccurate privacy claims. Verify legal and privacy documentation for accuracy against runtime behavior before publishing.
- **Pre-release verification:** Before cutting a release or deploying user-facing changes, verify legal, privacy, security, and licensing documentation against `RELEASE-CHECKLIST.md` in `pallattu/pallattu-governance`.
- **Repository note:** Preserve MIT licensing and zero-dependency core guarantees. Check hosted `cloudflare/` routes and `/ofrep/v1` privacy wording whenever changing auth, audit logs, or context evaluation.
