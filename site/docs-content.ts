export interface DocGuide {
  id: string;
  title: string;
  summary: string;
  highlights: string[];
  code: string;
  notes: string[];
}

export const DOC_GUIDES: DocGuide[] = [
  {
    id: "spring-boot",
    title: "Spring Boot Starter",
    summary: "Auto-configuration, OpenFeature Client injection, Actuator health, Micrometer metrics, and @FeatureGate.",
    highlights: ["dev.pallattu:pallattu-flags-spring-boot-starter", "Java 17+", "Spring Boot 3.4+"],
    code: `# application.yml
pallattu:
  flags:
    server-url: https://flags.internal
    api-key: \${PALLATTU_SERVER_KEY}
    sync-mode: SSE
    telemetry-enabled: true

// Service usage
@Service
public class CheckoutService {
  private final Client openFeature;

  public CheckoutService(Client openFeature) {
    this.openFeature = openFeature;
  }

  @FeatureGate("new-checkout")
  public OrderResult submitOrder(OrderRequest req) {
    ImmutableContext ctx = new ImmutableContext(req.userId(), Map.of("plan", new Value(req.plan())));
    boolean express = openFeature.getBooleanValue("express-pay", false, ctx);
    return process(req, express);
  }
}`,
    notes: [
      "Zero third-party runtime dependencies in pallattu-flags-core (uses JDK HttpClient and SimpleJson).",
      "Automatic Actuator HealthIndicator reports loaded revision and flag count.",
      "SpringSecurityContextResolver maps authenticated Principal and roles automatically."
    ]
  },
  {
    id: "java-core",
    title: "Java 17 Zero-Dependency Core",
    summary: "Standalone pure-JDK evaluation engine with HTTP/ETag polling and SSE streaming.",
    highlights: ["dev.pallattu:pallattu-flags-core", "Zero Dependencies", "Conformance Verified"],
    code: `try (PallattuFlagsClient client = PallattuFlagsClient.builder()
    .serverUrl("https://flags.internal")
    .apiKey(System.getenv("PALLATTU_SERVER_KEY"))
    .syncMode(PallattuFlagsClient.SyncMode.SSE)
    .build()) {
  client.ready().get();

  EvaluationContext ctx = EvaluationContext.builder()
      .targetingKey("user-42")
      .put("plan", "enterprise")
      .build();

  boolean enabled = client.getBooleanValue("new-checkout", false, ctx);
}`,
    notes: [
      "Passes 100% of spec/v1/conformance/cases.json shared with TypeScript.",
      "Maintains atomic in-memory snapshots and retains last valid snapshot if the server is unreachable."
    ]
  },
  {
    id: "node-server",
    title: "Node.js & OpenFeature Server",
    summary: "Universal TypeScript core (@pallattu/flags) plus OpenFeature server provider.",
    highlights: ["@pallattu/flags", "@pallattu/flags-openfeature-server", "Node / Bun / Deno / Edge"],
    code: `import { OpenFeature } from "@openfeature/server-sdk";
import { PallattuServerProvider } from "@pallattu/flags-openfeature-server";

await OpenFeature.setProviderAndWait(
  new PallattuServerProvider({
    serverUrl: process.env.PALLATTU_SERVER_URL,
    apiKey: process.env.PALLATTU_SERVER_KEY,
    syncMode: "sse",
    telemetry: { enabled: true }
  })
);

const flags = OpenFeature.getClient();
const enabled = await flags.getBooleanValue("new-checkout", false, {
  targetingKey: "user-123",
  plan: "pro"
});`,
    notes: [
      "@pallattu/flags has zero runtime dependencies and zero node:* imports.",
      "Supports static initialDocument mode for unit tests and edge environments."
    ]
  },
  {
    id: "react",
    title: "React & OFREP Browser SDK",
    summary: "Reactive hooks built on useSyncExternalStore backed by @pallattu/flags-web (< 5 KB gzipped).",
    highlights: ["@pallattu/flags-react", "@pallattu/flags-web", "React 18+"],
    code: `import { FlagsProvider, useBooleanFlag, useStringFlag } from "@pallattu/flags-react";

export function App() {
  return (
    <FlagsProvider
      options={{
        serverUrl: "https://flags.example.com",
        apiKey: "cli_public_key",
        context: { targetingKey: "user-123", plan: "pro" },
        syncMode: "sse"
      }}
    >
      <CheckoutView />
    </FlagsProvider>
  );
}

function CheckoutView() {
  const express = useBooleanFlag("new-checkout", false);
  const label = useStringFlag("pricing-tier", "standard");
  return <div>{express ? "Express" : "Classic"} ({label})</div>;
}`,
    notes: [
      "Evaluates flags remotely via POST /ofrep/v1/evaluate/flags so targeting rules never reach browser DevTools.",
      "Hydrates synchronously from localStorage cache to prevent render flicker.",
      "Supports QA/dev overrides via webClient.setOverride() and webClient.applyUrlOverrides()."
    ]
  },
  {
    id: "angular",
    title: "Angular Signals, Directive & Guard",
    summary: "Standalone Angular provider with APP_INITIALIZER, Signals, *featureFlag, and route guards.",
    highlights: ["@pallattu/flags-angular", "Angular 17+", "Signals"],
    code: `// app.config.ts
export const appConfig: ApplicationConfig = {
  providers: [
    provideFeatureFlags({
      serverUrl: "https://flags.example.com",
      apiKey: "cli_public_key",
      context: { targetingKey: "user-123", plan: "pro" },
      syncMode: "sse"
    })
  ]
};

// app.routes.ts
export const routes = [
  {
    path: "beta",
    canActivate: [createFeatureFlagGuard("beta-portal", { redirectTo: "/" })],
    component: BetaComponent
  }
];

// component.ts
readonly betaEnabled = injectBooleanFlag("beta-portal", false);`,
    notes: [
      "APP_INITIALIZER awaits initial OFREP fetch before initial route activation.",
      "FeatureFlagDirective (*featureFlag) updates automatically on live SSE invalidations."
    ]
  },
  {
    id: "self-hosting",
    title: "Self-Hosting (Docker, Postgres, K8s)",
    summary: "Single container with SQLite default, PostgreSQL LISTEN/NOTIFY HA, RBAC, and static CDN snapshots.",
    highlights: ["Docker Compose", "Helm Chart", "AWS ECS & GCP Cloud Run"],
    code: `# Quick local run
docker compose -f deploy/docker-compose.yml up --build

# Production multi-replica with PostgreSQL + RBAC + static snapshots
STORAGE_TYPE=postgres \\
DATABASE_URL=postgres://postgres:postgres@db:5432/pallattu_flags \\
ADMIN_TOKENS='{"tok_view":"viewer","tok_edit":"editor","tok_adm":"admin"}' \\
SNAPSHOT_OUT_DIR=/var/www/snapshots \\
node server/dist/index.js`,
    notes: [
      "Exposes /healthz, /readyz, and Prometheus /metrics out of the box.",
      "Helm chart and Terraform starters live under deploy/helm, deploy/aws, and deploy/gcp."
    ]
  },
  {
    id: "cloudflare-hosted",
    title: "Hosted on Cloudflare (Workers + D1)",
    summary: "Run one shared control plane on Cloudflare Workers, D1, Static Assets, Cron Triggers, and Cloudflare Access on the $0/month Free plan.",
    highlights: ["Workers + D1", "Cloudflare Access", "ETag Polling", "Cron Schedules"],
    code: `# 1. Log in, create D1 database, and apply migrations
cd cloudflare
npx cf auth login
npx cf d1 create --name pallattu-flags-db
npx cf d1 migrations apply <DATABASE_UUID> --dir ./migrations

# 2. Deploy Worker + Admin Console static assets
CLOUDFLARE_D1_ID=<DATABASE_UUID> CLOUDFLARE_WORKER_DOMAIN=flags-api.pallattu.dev npx cf deploy

# 3. Connect your Spring Boot & Node.js apps (polling + ETag)
# Spring Boot: sync-mode: POLLING
const client = new PallattuFlagsClient({
  serverUrl: "https://flags-api.pallattu.dev",
  apiKey: process.env.PALLATTU_SERVER_KEY,
  syncMode: "polling",
  pollIntervalMs: 10_000,
});`,
    notes: [
      "Protect / and /api/v1/admin/* with Cloudflare Access; bypass Access for /api/v1/sync/* and /ofrep/v1/* (API key auth).",
      "Configure CORS_ORIGINS in cloudflare.config.ts to restrict OFREP browser requests to your own frontend domains.",
      "See docs/cloudflare-hosted.md for the full setup checklist."
    ]
  },
  {
    id: "governance",
    title: "Governance, Auditing & Webhooks",
    summary: "Protected environments (4-eyes), tamper-evident audit chains, signed webhooks, scheduled changes, and OIDC PKCE.",
    highlights: ["SHA-256 Audit Chain", "HMAC Webhooks", "Scoped RBAC", "OIDC PKCE SSO"],
    code: `# Multi-environment scoped RBAC + OIDC PKCE SSO
ADMIN_TOKENS='{"tok_dev":{"role":"viewer","environments":{"default-dev":"editor"}}}' \\
OIDC_ISSUER=https://idp.example.com \\
OIDC_CLIENT_ID=pallattu-console \\
node server/dist/index.js

# Protect production (blocks direct PUT with 409 and rejects self-approval with 403)
curl -X PATCH https://flags.internal/api/v1/admin/environments/default-prod/settings \\
  -H "Authorization: Bearer tok_adm" \\
  -d '{"requireApproval":true}'

# Verify tamper-evident audit hash chain and export CSV
curl https://flags.internal/api/v1/admin/audit/verify
curl "https://flags.internal/api/v1/admin/audit?format=csv"`,
    notes: [
      "Every mutation records before/after diffs chained by prevHash and entryHash.",
      "Webhooks sign payloads with HMAC-SHA256 in X-Pallattu-Signature and record delivery attempts.",
      "Flag prerequisites and timed scheduled changes sync to both TypeScript and Java cores."
    ]
  }
];
