import { createServer } from "node:http";
import { OpenFeature } from "@openfeature/server-sdk";
import { PallattuServerProvider } from "@pallattu/flags-openfeature-server";

const serverUrl = process.env.PALLATTU_SERVER_URL;
const apiKey = process.env.PALLATTU_SERVER_KEY;

const provider = new PallattuServerProvider(
  serverUrl
    ? { serverUrl, apiKey, syncMode: "sse" }
    : {
        initialDocument: {
          schemaVersion: "1.0",
          revision: "node-demo-1",
          flags: {
            "new-pricing": {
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
          },
        },
      }
);

await OpenFeature.setProviderAndWait(provider);
const client = OpenFeature.getClient();

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const plan = url.searchParams.get("plan") ?? "free";
  const userId = url.searchParams.get("userId") ?? "anon";

  const enabled = await client.getBooleanValue("new-pricing", false, {
    targetingKey: userId,
    plan,
  });

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ userId, plan, newPricing: enabled }));
});

server.listen(3001, () => {
  console.log("Node API example listening on http://localhost:3001");
});
