import type { ApplicationConfig } from "@angular/core";
import { provideRouter } from "@angular/router";
import { provideFeatureFlags } from "@pallattu/flags-angular";
import { routes } from "./app.routes.js";

export const appConfig: ApplicationConfig = {
  providers: [
    provideRouter(routes),
    provideFeatureFlags({
      serverUrl: "http://localhost:8080",
      apiKey: "cli_your_client_key",
      context: { targetingKey: "user-123", plan: "pro" },
      syncMode: "sse",
    }),
  ],
};
