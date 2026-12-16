import { OpenFeature, ProviderEvents } from "@openfeature/server-sdk";
import { PallattuFlagsClient, type FlagsDocument } from "@pallattu/flags";
import { describe, expect, it } from "vitest";
import { PallattuServerProvider } from "../src/index.js";

const doc: FlagsDocument = {
  schemaVersion: "1.0",
  revision: "rev-of-1",
  flags: {
    "new-checkout": {
      type: "boolean",
      state: "ENABLED",
      variants: { on: true, off: false },
      defaultVariant: "off",
      rules: [
        {
          conditions: [{ attribute: "plan", operator: "eq", value: "pro" }],
          variant: "on",
        },
      ],
    },
    greeting: {
      type: "string",
      state: "ENABLED",
      variants: { hello: "Hello" },
      defaultVariant: "hello",
    },
    retries: {
      type: "number",
      state: "ENABLED",
      variants: { three: 3 },
      defaultVariant: "three",
    },
    theme: {
      type: "object",
      state: "ENABLED",
      variants: { base: { mode: "dark" } },
      defaultVariant: "base",
    },
  },
};

describe("PallattuServerProvider", () => {
  it("resolves flags through @openfeature/server-sdk and emits config change events", async () => {
    const core = new PallattuFlagsClient({ initialDocument: doc });
    const provider = new PallattuServerProvider(core);

    const changed: string[][] = [];
    provider.events.addHandler(ProviderEvents.ConfigurationChanged, (details) => {
      if (details?.flagsChanged) {
        changed.push(details.flagsChanged);
      }
    });

    await OpenFeature.setProviderAndWait("server-test", provider);
    const client = OpenFeature.getClient("server-test");

    expect(
      await client.getBooleanValue("new-checkout", false, {
        targetingKey: "u-1",
        plan: "pro",
      })
    ).toBe(true);
    expect(await client.getStringValue("greeting", "Hi")).toBe("Hello");
    expect(await client.getNumberValue("retries", 1)).toBe(3);
    expect(await client.getObjectValue("theme", {})).toEqual({ mode: "dark" });

    core.updateDocument({
      ...doc,
      revision: "rev-of-2",
    });
    expect(changed).toHaveLength(1);
    expect(changed[0]).toContain("new-checkout");

    await OpenFeature.close();
  });
});
