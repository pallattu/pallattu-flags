import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { PallattuWebClient, type StorageLike } from "../src/index.js";

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, val) => {
      store.set(key, val);
    },
  };
}

describe("PallattuWebClient", () => {
  it("hydrates from localStorage cache, fetches OFREP bulk endpoint, and handles 304/500", async () => {
    const storage = createMemoryStorage();
    storage.setItem(
      "pallattu_flags_v1:https://flags.example:user-1",
      JSON.stringify({
        etag: "rev-0",
        flags: {
          "beta-ui": { key: "beta-ui", value: false, variant: "off", reason: "CACHED" },
        },
      })
    );

    let call = 0;
    const seenHeaders: Array<HeadersInit | undefined> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      call += 1;
      seenHeaders.push(init?.headers);
      if (call === 1) {
        return new Response(
          JSON.stringify({
            flags: [
              { key: "beta-ui", value: true, variant: "on", reason: "TARGETING_MATCH" },
              { key: "theme", value: "ocean", variant: "ocean", reason: "STATIC" },
            ],
          }),
          { status: 200, headers: { ETag: '"rev-1"' } }
        );
      }
      if (call === 2) {
        return new Response(null, { status: 304 });
      }
      return new Response("down", { status: 500 });
    };

    const client = new PallattuWebClient({
      serverUrl: "https://flags.example",
      apiKey: "cli_123",
      context: { targetingKey: "user-1", plan: "pro" },
      syncMode: "polling",
      autoStart: false,
      storage,
      fetch: mockFetch,
    });

    // Hydrated synchronously from cache before any network call
    expect(client.getBooleanValue("beta-ui", true)).toBe(false);

    expect(await client.refresh()).toBe(true);
    expect(seenHeaders[0]).toMatchObject({
      Authorization: "Bearer cli_123",
      "If-None-Match": '"rev-0"',
    });
    expect(client.getBooleanValue("beta-ui", false)).toBe(true);
    expect(client.getStringValue("theme", "light")).toBe("ocean");

    expect(await client.refresh()).toBe(false);
    expect(seenHeaders[1]).toMatchObject({ "If-None-Match": '"rev-1"' });

    const errors: Error[] = [];
    client.on("error", (err) => errors.push(err));
    expect(await client.refresh()).toBe(false);
    expect(errors).toHaveLength(1);
    expect(client.getBooleanValue("beta-ui", false)).toBe(true);
    client.close();
  });

  it("updates context via setContext and notifies change listeners", async () => {
    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { context?: { role?: string } };
      const isAdmin = body.context?.role === "admin";
      return new Response(
        JSON.stringify({
          flags: [
            {
              key: "admin-panel",
              value: isAdmin,
              variant: isAdmin ? "on" : "off",
              reason: "TARGETING_MATCH",
            },
          ],
        }),
        { status: 200 }
      );
    };

    const client = new PallattuWebClient({
      serverUrl: "https://flags.example",
      context: { targetingKey: "u-1", role: "member" },
      syncMode: "manual",
      cacheKey: false,
      fetch: mockFetch,
    });

    await client.refresh();
    expect(client.getBooleanValue("admin-panel", true)).toBe(false);

    let changedCount = 0;
    client.on("change", () => {
      changedCount += 1;
    });

    await client.setContext({ targetingKey: "u-1", role: "admin" });
    expect(changedCount).toBe(1);
    expect(client.getBooleanValue("admin-panel", false)).toBe(true);
    client.close();
  });

  it("refreshes flags on SSE invalidate events", async () => {
    const encoder = new TextEncoder();
    let evalCount = 0;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/ofrep/v1/stream")) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      evalCount += 1;
      return new Response(
        JSON.stringify({
          flags: [
            {
              key: "banner",
              value: evalCount > 1 ? "v2" : "v1",
              variant: evalCount > 1 ? "v2" : "v1",
              reason: "STATIC",
            },
          ],
        }),
        { status: 200 }
      );
    };

    const client = new PallattuWebClient({
      serverUrl: "https://flags.example",
      syncMode: "sse",
      cacheKey: false,
      fetch: mockFetch,
    });

    await client.ready();
    expect(client.getStringValue("banner", "none")).toBe("v1");

    const updated = new Promise<void>((resolve) => {
      client.on("change", ({ current }) => {
        if (current.banner?.value === "v2") {
          resolve();
        }
      });
    });

    streamController!.enqueue(encoder.encode("event: invalidate\ndata: {}\n\n"));
    await updated;
    expect(client.getStringValue("banner", "none")).toBe("v2");
    client.close();
  });

  it("stays under 5 KB gzipped in compiled output", () => {
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const distDir = resolve(currentDir, "../dist");
    const jsFiles = readdirSync(distDir).filter((f) => f.endsWith(".js"));
    const combined = Buffer.concat(jsFiles.map((f) => readFileSync(resolve(distDir, f))));
    const gzipped = gzipSync(combined);
    expect(gzipped.byteLength).toBeLessThan(5 * 1024);
  });

  it("supports local QA overrides and URL query overrides", () => {
    const client = new PallattuWebClient({
      syncMode: "static",
      cacheKey: false,
      initialFlags: {
        "new-nav": { key: "new-nav", value: false, variant: "off", reason: "STATIC" },
      },
    });

    expect(client.getBooleanValue("new-nav", false)).toBe(false);
    client.setOverride("new-nav", true);
    expect(client.getBooleanValue("new-nav", false)).toBe(true);
    expect(client.getOverrides()).toEqual({ "new-nav": true });

    const applied = client.applyUrlOverrides("?pf_flag_theme=dark&pf_flag_limit=25");
    expect(applied).toBe(2);
    expect(client.getStringValue("theme", "light")).toBe("dark");
    expect(client.getNumberValue("limit", 10)).toBe(25);

    client.clearOverride("new-nav");
    expect(client.getBooleanValue("new-nav", false)).toBe(false);
    client.clearAllOverrides();
    expect(client.getOverrides()).toEqual({});
    client.close();
  });
});
