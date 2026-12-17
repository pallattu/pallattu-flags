import { bindings, defineConfig, triggers } from "cf/config";

const d1Id = process.env.CLOUDFLARE_D1_ID?.trim();
const kvId = process.env.CLOUDFLARE_KV_ID?.trim();
const workerDomain = process.env.CLOUDFLARE_WORKER_DOMAIN?.trim();

export default defineConfig({
  worker: {
    name: "pallattu-flags",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-16",
    compatibilityFlags: ["nodejs_compat"],
    ...(workerDomain ? { domains: [workerDomain] } : {}),
    observability: {
      enabled: true,
      logs: {
        enabled: true,
        headSamplingRate: 1,
      },
      traces: {
        enabled: true,
        headSamplingRate: 0.1,
      },
    },
    assets: {
      runWorkerFirst: ["/api/*", "/ofrep/*", "/healthz", "/readyz"],
      htmlHandling: "auto-trailing-slash",
    },
    triggers: [triggers.scheduled({ schedule: "* * * * *" })],
    env: {
      DB: bindings.d1({
        name: "pallattu-flags-db",
        ...(d1Id ? { id: d1Id } : {}),
      }),
      ...(kvId ? { FLAGS_KV: bindings.kv({ id: kvId }) } : {}),
      ASSETS: bindings.assets(),
      CORS_ORIGINS: bindings.text(process.env.CORS_ORIGINS ?? "*"),
      CF_ACCESS_TEAM_DOMAIN: bindings.text(process.env.CF_ACCESS_TEAM_DOMAIN ?? ""),
      CF_ACCESS_AUD: bindings.text(process.env.CF_ACCESS_AUD ?? ""),
      CF_ACCESS_DEFAULT_ROLE: bindings.text(process.env.CF_ACCESS_DEFAULT_ROLE ?? "admin"),
      CF_ACCESS_ADMIN_EMAILS: bindings.text(process.env.CF_ACCESS_ADMIN_EMAILS ?? ""),
      CF_ACCESS_EDITOR_EMAILS: bindings.text(process.env.CF_ACCESS_EDITOR_EMAILS ?? ""),
    },
  },
});
