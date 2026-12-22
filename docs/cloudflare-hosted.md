# Hosted on Cloudflare Workers & D1

Run one shared Pallattu Flags control plane on Cloudflare (including the **$0/month Free plan**) to serve all of your own Spring Boot, Node.js, React, and Angular apps from a custom domain such as `https://flags-api.pallattu.dev`.

## Architecture

- **Worker + Workers Static Assets (`cloudflare/`):** Serves the Admin Web Console (`ui/public`) and all Sync, OFREP, Telemetry, and Admin APIs from the same origin.
- **Cloudflare D1 (`pallattu-flags-db`):** Stores projects, environments, scoped API keys (`srv_` / `cli_`), change requests, schedules, webhooks, telemetry, and SHA-256 hash-chained audit logs.
- **Cron Trigger (`* * * * *`):** Runs due scheduled flag changes and dispatches signed outbound webhooks automatically every minute.
- **Cloudflare Access (Zero Trust):** Protects the Admin Console (`/`, `/api/v1/admin/*`) behind your Google/email login, while leaving `/api/v1/sync/*`, `/ofrep/v1/*`, and `/healthz` open to API-key-authenticated app traffic.
- **ETag Polling Sync:** Backend SDKs poll `GET /api/v1/sync/flags` with `If-None-Match` (`ETag`) so unchanged checks return `304 Not Modified`.

## Deployment Steps

From the `cloudflare/` workspace (`cd cloudflare`):

### 1. Authenticate with Cloudflare

```sh
npx cf auth login
```

### 2. Create the D1 Database and Apply Schema

```sh
npx cf d1 create --name pallattu-flags-db
# Replace <DATABASE_UUID> with the UUID printed above:
npx cf d1 migrations apply <DATABASE_UUID> --dir ./migrations
```

Export `CLOUDFLARE_D1_ID=<DATABASE_UUID>` (or add `id: "<DATABASE_UUID>"` to `bindings.d1(...)` in `cloudflare/cloudflare.config.ts`).

### 3. Configure Allowed CORS Origins and Admin Secrets

Set `CORS_ORIGINS` (via environment variable or `cloudflare/cloudflare.config.ts`) to a comma-separated list of your own frontend domains (for example `"https://app.pallattu.dev,https://staging.pallattu.dev"`).

To also enable a CLI/CI bearer token (`ADMIN_TOKEN`), set it as a Worker secret:

```sh
npx wrangler secret put ADMIN_TOKEN --name pallattu-flags
```

(Or pass `--secrets-file secrets.json` to `npx cf deploy`.)

### 4. Automatic Deploy via GitHub Actions (Recommended)

The workflow in `.github/workflows/deploy-cloudflare.yml` builds `@pallattu/flags-cloudflare`, runs a dry-run check, applies D1 migrations (when `CLOUDFLARE_D1_ID` is set), and deploys on pushes to `main` touching `cloudflare/`, `packages/core/`, or `ui/`.

Configure these GitHub repository settings once:

- **Secrets:**
  - `CLOUDFLARE_API_TOKEN` (Workers Scripts Edit, D1 Edit, and optional Zone Routes Edit for custom domains)
  - `CLOUDFLARE_ACCOUNT_ID`
- **Variables (optional, passed to `cloudflare/cloudflare.config.ts`):**
  - `CLOUDFLARE_D1_ID`
  - `CLOUDFLARE_KV_ID`
  - `CLOUDFLARE_WORKER_DOMAIN` (for example `flags-api.pallattu.dev`)
  - `CORS_ORIGINS`
  - `CF_ACCESS_TEAM_DOMAIN`
  - `CF_ACCESS_AUD`
  - `CF_ACCESS_DEFAULT_ROLE`
  - `CF_ACCESS_ADMIN_EMAILS`
  - `CF_ACCESS_EDITOR_EMAILS`

If `CLOUDFLARE_API_TOKEN` is not set, the workflow still runs the build and dry-run check and skips the live deploy cleanly.

### 5. Manual Deploy (Optional Fallback)

```sh
npm run build -w @pallattu/flags-cloudflare
cd cloudflare && CLOUDFLARE_D1_ID=<DATABASE_UUID> CLOUDFLARE_WORKER_DOMAIN=flags-api.pallattu.dev npx cf deploy
```

> **Note:** Use a first-level subdomain like `flags-api.pallattu.dev` (not `api.flags.pallattu.dev`) so Cloudflare's free Universal SSL `*.pallattu.dev` certificate covers it automatically.

### 6. Attach a Custom Domain & Protect with Cloudflare Access

1. Either set `CLOUDFLARE_WORKER_DOMAIN=flags-api.pallattu.dev` during `cf deploy`, or in the Cloudflare dashboard open **Workers & Pages -> pallattu-flags -> Settings -> Domains & Routes** and add `flags-api.pallattu.dev`.
2. In **Cloudflare Zero Trust -> Access -> Applications**, create a self-hosted application for `flags-api.pallattu.dev` covering `/` and `/api/v1/admin/*` with your login policy, and add a Bypass rule for `/api/v1/sync/*` and `/ofrep/v1/*`.
3. Copy your **Team Domain** (for example `yourteam.cloudflareaccess.com`) and **Application Audience (AUD) Tag** into `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` in `cloudflare/cloudflare.config.ts`, then redeploy (`npx cf deploy`).

## Connecting Your Own Applications

Create one Project per application (with `development`, `staging`, and `production` environments) in the Admin Console, generate a `srv_` key for backends and a `cli_` key for browser apps, and point your SDKs at your hosted Worker URL:

### Spring Boot (`application.yml`)

```yaml
pallattu:
  flags:
    server-url: https://flags-api.pallattu.dev
    api-key: ${PALLATTU_SERVER_KEY}
    sync-mode: POLLING
    poll-interval-ms: 10000
    telemetry-enabled: true
```

### Node.js (`@pallattu/flags` or `@pallattu/flags-openfeature-server`)

```ts
import { PallattuFlagsClient } from "@pallattu/flags";

const client = new PallattuFlagsClient({
  serverUrl: "https://flags-api.pallattu.dev",
  apiKey: process.env.PALLATTU_SERVER_KEY,
  syncMode: "polling",
  pollIntervalMs: 10_000,
});

await client.ready();
```

### React (`@pallattu/flags-react`)

```tsx
<FlagsProvider
  options={{
    serverUrl: "https://flags-api.pallattu.dev",
    apiKey: import.meta.env.VITE_PALLATTU_CLIENT_KEY,
    context: { targetingKey: user.id, plan: user.plan },
    pollIntervalMs: 15_000,
  }}
>
  <App />
</FlagsProvider>
```

### Angular (`app.config.ts`)

```ts
provideFeatureFlags({
  serverUrl: "https://flags-api.pallattu.dev",
  apiKey: environment.pallattuClientKey,
  context: { targetingKey: user.id },
  pollIntervalMs: 15_000,
});
```
