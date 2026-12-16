import "@angular/compiler";
import {
  APP_INITIALIZER,
  EnvironmentInjector,
  createEnvironmentInjector,
  runInInjectionContext,
} from "@angular/core";
import { PallattuWebClient } from "@pallattu/flags-web";
import { describe, expect, it } from "vitest";
import {
  PALLATTU_FLAGS_CLIENT,
  createFeatureFlagGuard,
  injectBooleanFlag,
  injectStringFlag,
  provideFeatureFlags,
} from "../src/index.js";

describe("@pallattu/flags-angular", () => {
  it("provides client, resolves APP_INITIALIZER, updates reactive signals, and guards routes", async () => {
    const client = new PallattuWebClient({
      syncMode: "manual",
      cacheKey: false,
      initialFlags: [
        { key: "beta-portal", value: false, reason: "STATIC" },
        { key: "title", value: "v1", reason: "STATIC" },
      ],
    });

    const parent = createEnvironmentInjector([], null as unknown as EnvironmentInjector);
    const env = createEnvironmentInjector([provideFeatureFlags(client)], parent);

    const resolvedClient = env.get(PALLATTU_FLAGS_CLIENT);
    expect(resolvedClient).toBe(client);

    const initializers = env.get(APP_INITIALIZER) as Array<() => Promise<unknown>>;
    await Promise.all(initializers.map((fn) => fn()));

    const { betaSignal, titleSignal } = runInInjectionContext(env, () => ({
      betaSignal: injectBooleanFlag("beta-portal", true),
      titleSignal: injectStringFlag("title", "default"),
    }));

    expect(betaSignal()).toBe(false);
    expect(titleSignal()).toBe("v1");

    const guard = createFeatureFlagGuard("beta-portal");
    const denied = runInInjectionContext(env, () =>
      (guard as () => boolean)()
    );
    expect(denied).toBe(false);

    client.setFlags([
      { key: "beta-portal", value: true, reason: "STATIC" },
      { key: "title", value: "v2", reason: "STATIC" },
    ]);

    expect(betaSignal()).toBe(true);
    expect(titleSignal()).toBe("v2");

    const allowed = runInInjectionContext(env, () =>
      (guard as () => boolean)()
    );
    expect(allowed).toBe(true);

    env.destroy();
    parent.destroy();
    client.close();
  });
});
