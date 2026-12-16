import { describe, expect, it } from "vitest";
import { PallattuFlagsClient, type FlagsDocument } from "../src/index.js";

function makeDoc(revision: string, enabled: boolean): FlagsDocument {
  return {
    schemaVersion: "1.0",
    revision,
    flags: {
      "new-checkout": {
        type: "boolean",
        state: "ENABLED",
        variants: { on: true, off: false },
        defaultVariant: enabled ? "on" : "off",
      },
    },
  };
}

describe("PallattuFlagsClient", () => {
  it("evaluates flags immediately in static mode", async () => {
    const client = new PallattuFlagsClient({
      initialDocument: makeDoc("rev-static", true),
    });

    await client.ready();
    expect(client.getBooleanValue("new-checkout", false)).toBe(true);
    expect(client.getSnapshot()?.revision).toBe("rev-static");

    const changes: string[] = [];
    client.on("change", ({ current }) => changes.push(current.revision));
    client.updateDocument(makeDoc("rev-static-2", false));

    expect(changes).toEqual(["rev-static-2"]);
    expect(client.getBooleanValue("new-checkout", true)).toBe(false);
    client.close();
  });

  it("supports HTTP polling with ETag 304 and preserves cache on errors", async () => {
    let callCount = 0;
    const seenHeaders: Array<HeadersInit | undefined> = [];

    const mockFetch: typeof fetch = async (_input, init) => {
      callCount += 1;
      seenHeaders.push(init?.headers);

      if (callCount === 1) {
        const doc = makeDoc("rev-1", true);
        return new Response(JSON.stringify(doc), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            ETag: '"rev-1"',
          },
        });
      }
      if (callCount === 2) {
        return new Response(null, { status: 304 });
      }
      return new Response("upstream failure", { status: 500 });
    };

    const errors: Error[] = [];
    const client = new PallattuFlagsClient({
      serverUrl: "https://flags.internal",
      apiKey: "srv_test_123",
      syncMode: "polling",
      autoStart: false,
      fetch: mockFetch,
    });
    client.on("error", (err) => errors.push(err));

    const firstUpdated = await client.refresh();
    expect(firstUpdated).toBe(true);
    expect(client.getBooleanValue("new-checkout", false)).toBe(true);

    const secondUpdated = await client.refresh();
    expect(secondUpdated).toBe(false);
    expect(seenHeaders[1]).toMatchObject({
      Authorization: "Bearer srv_test_123",
      "If-None-Match": '"rev-1"',
    });

    const thirdUpdated = await client.refresh();
    expect(thirdUpdated).toBe(false);
    expect(errors).toHaveLength(1);
    expect(client.getBooleanValue("new-checkout", false)).toBe(true);
    client.close();
  });

  it("applies live snapshot updates from SSE streams", async () => {
    const encoder = new TextEncoder();
    const doc1 = makeDoc("rev-sse-1", false);
    const doc2 = makeDoc("rev-sse-2", true);

    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const mockFetch: typeof fetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          controller.enqueue(
            encoder.encode(`event: snapshot\nid: rev-sse-1\ndata: ${JSON.stringify(doc1)}\n\n`)
          );
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    const client = new PallattuFlagsClient({
      serverUrl: "https://flags.internal",
      apiKey: "srv_sse",
      syncMode: "sse",
      fetch: mockFetch,
    });

    await client.ready();
    expect(client.getBooleanValue("new-checkout", true)).toBe(false);

    const updatedPromise = new Promise<void>((resolve) => {
      client.on("change", ({ current }) => {
        if (current.revision === "rev-sse-2") {
          resolve();
        }
      });
    });

    streamController!.enqueue(
      encoder.encode(`: keepalive\n\nevent: snapshot\nid: rev-sse-2\ndata: ${JSON.stringify(doc2)}\n\n`)
    );
    await updatedPromise;

    expect(client.getBooleanValue("new-checkout", false)).toBe(true);
    client.close();
  });

  it("batches evaluation telemetry and requeues on failed upload", async () => {
    const batches: Array<{ evaluations: Array<{ flagKey: string; variant: string; count: number }> }> = [];
    let shouldFail = true;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/v1/sync/telemetry")) {
        if (shouldFail) {
          return new Response("down", { status: 503 });
        }
        batches.push(JSON.parse(String(init?.body)) as (typeof batches)[number]);
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      }
      return new Response(null, { status: 404 });
    };

    const client = new PallattuFlagsClient({
      serverUrl: "https://flags.internal",
      apiKey: "srv_tel_1",
      syncMode: "static",
      initialDocument: makeDoc("rev-tel", true),
      telemetry: { enabled: true, flushIntervalMs: 0, maxBatchSize: 50 },
      fetch: mockFetch,
    });

    client.getBooleanValue("new-checkout", false);
    client.getBooleanValue("new-checkout", false);

    // First attempt fails and requeues counts
    expect(await client.flushTelemetry()).toBe(false);
    expect(batches).toHaveLength(0);

    // Second attempt succeeds with preserved count = 2
    shouldFail = false;
    expect(await client.flushTelemetry()).toBe(true);
    expect(batches).toHaveLength(1);
    expect(batches[0].evaluations).toEqual([
      { flagKey: "new-checkout", variant: "on", count: 2 },
    ]);
    client.close();
  });
});
