import { OpenFeature } from "@openfeature/web-sdk";
import { describe, expect, it } from "vitest";
import { PallattuWebProvider } from "../src/index.js";

describe("PallattuWebProvider", () => {
  it("resolves flags and handles context changes through @openfeature/web-sdk", async () => {
    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { context?: { tier?: string } };
      const isVip = body.context?.tier === "vip";
      return new Response(
        JSON.stringify({
          flags: [
            {
              key: "vip-badge",
              value: isVip,
              variant: isVip ? "on" : "off",
              reason: "TARGETING_MATCH",
            },
            {
              key: "welcome-copy",
              value: isVip ? "Welcome VIP" : "Welcome",
              variant: isVip ? "vip" : "std",
              reason: "TARGETING_MATCH",
            },
          ],
        }),
        { status: 200 }
      );
    };

    const provider = new PallattuWebProvider({
      serverUrl: "https://flags.example",
      syncMode: "manual",
      cacheKey: false,
      fetch: mockFetch,
    });

    await OpenFeature.setContext("web-test", { targetingKey: "u-1", tier: "free" });
    await OpenFeature.setProviderAndWait("web-test", provider);
    const client = OpenFeature.getClient("web-test");

    expect(client.getBooleanValue("vip-badge", true)).toBe(false);
    expect(client.getStringValue("welcome-copy", "Hi")).toBe("Welcome");

    await OpenFeature.setContext("web-test", { targetingKey: "u-1", tier: "vip" });
    expect(client.getBooleanValue("vip-badge", false)).toBe(true);
    expect(client.getStringValue("welcome-copy", "Hi")).toBe("Welcome VIP");

    await OpenFeature.close();
  });
});
