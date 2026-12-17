import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "pallattu-flags",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-16",
    compatibilityFlags: ["nodejs_compat"],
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
      DB: bindings.d1({ name: "pallattu-flags-db" }),
      ASSETS: bindings.assets(),
      CORS_ORIGINS: bindings.text("*"),
      CF_ACCESS_TEAM_DOMAIN: bindings.text(""),
      CF_ACCESS_AUD: bindings.text(""),
      CF_ACCESS_DEFAULT_ROLE: bindings.text("admin"),
      CF_ACCESS_ADMIN_EMAILS: bindings.text(""),
      CF_ACCESS_EDITOR_EMAILS: bindings.text(""),
    },
  },
});
