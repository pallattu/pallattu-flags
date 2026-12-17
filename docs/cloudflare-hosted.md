# Hosted on Cloudflare Workers & D1

Run one shared Pallattu Flags control plane on Cloudflare (including the **$0/month Free plan**) to serve all of your own Spring Boot, Node.js, React, and Angular apps from a custom domain such as `https://api.flags.pallattu.dev`.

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
npx cf d1 create pallattu-flags-db
npm run db:migrate:remote -w @pallattu/flags-cloudflare
```

If `npx cf d1 create` prints a new database UUID, set it in `cloudflare/cloudflare.config.ts` (`bindings.d1({ name: "pallattu-flags-db", id: "<DATABASE_UUID>" })`).

### 3. Configure Allowed CORS Origins and Admin Secrets

In `cloudflare/cloudflare.config.ts`, set `CORS_ORIGINS` to a comma-separated list of your own frontend domains (for example `"https://app.pallattu.dev,https://staging.pallattu.dev"`).

To also enable a CLI/CI bearer token (`ADMIN_TOKEN`), set it as a Worker secret:

```sh
npx wrangler secret put ADMIN_TOKEN --name pallattu-flags
```

(Or pass `--secrets-file secrets.json` to `npx cf deploy`.)

### 4. Deploy the Worker and Admin Console

```sh
npm run build -w @pallattu/flags-cloudflare
cd cloudflare && npx cf deploy
```

### 5. Attach a Custom Domain & Protect with Cloudflare Access

1. In the Cloudflare dashboard, open **Workers & Pages -> pallattu-flags -> Settings -> Domains & Routes** and add your custom domain (for example `api.flags.pallattu.dev`).
2. In **Cloudflare Zero Trust -> Access -> Applications**, create a self-hosted application for `api.flags.pallattu.dev` covering `/` and `/api/v1/admin/*` with your login policy, and add a Bypass rule for `/api/v1/sync/*` and `/ofrep/v1/*`.
3. Copy your **Team Domain** (for example `yourteam.cloudflareaccess.com`) and **Application Audience (AUD) Tag** into `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` in `cloudflare/cloudflare.config.ts`, then redeploy (`npx cf deploy`).

## Connecting Your Own Applications

Create one Project per application (with `development`, `staging`, and `production` environments) in the Admin Console, generate a `srv_` key for backends and a `cli_` key for browser apps, and point your SDKs at your hosted Worker URL:

### Spring Boot (`application.yml`)

```yaml
pallattu:
  flags:
    server-url: https://api.flags.pallattu.dev
    api-key: ${PALLATTU_SERVER_KEY}
    sync-mode: POLLING
    poll-interval-ms: 10000
    telemetry-enabled: true
```

### Node.js (`@pallattu/flags` or `@pallattu/flags-openfeature-server`)

```ts
import { PallattuFlagsClient } from "@pallattu/flags";

const client = new PallattuFlagsClient({
  serverUrl: "https://api.flags.pallattu.dev",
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
    serverUrl: "https://api.flags.pallattu.dev",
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
  serverUrl: "https://api.flags.pallattu.dev",
  apiKey: environment.pallattuClientKey,
  context: { targetingKey: user.id },
  pollIntervalMs: 15_000,
});
```
