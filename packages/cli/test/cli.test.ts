import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { FlagsDocument } from "@pallattu/flags";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { createServerApp, SqliteStorage, type ServerApp } from "../../../server/dist/index.js";
import { runCli } from "../src/index.js";

const docV1: FlagsDocument = {
  schemaVersion: "1.0",
  revision: "rev-1",
  segments: {
    pro: { conditions: [{ attribute: "plan", operator: "eq", value: "pro" }] },
  },
  flags: {
    "new-checkout": {
      type: "boolean",
      state: "ENABLED",
      variants: { on: true, off: false },
      defaultVariant: "off",
    },
    "hero-title": {
      type: "string",
      state: "ENABLED",
      variants: { std: "Welcome", vip: "Hello VIP" },
      defaultVariant: "std",
    },
    "max-items": {
      type: "number",
      state: "ENABLED",
      variants: { base: 25 },
      defaultVariant: "base",
    },
  },
};

describe("@pallattu/flags-cli", () => {
  const tempDirs: string[] = [];
  const servers: ServerApp[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "pallattu-flags-cli-"));
    tempDirs.push(dir);
    return dir;
  }

  it("validates documents and diffs two flag snapshots", async () => {
    const dir = makeTempDir();
    const leftPath = join(dir, "left.json");
    const rightPath = join(dir, "right.json");
    const badPath = join(dir, "bad.json");

    writeFileSync(leftPath, JSON.stringify(docV1));
    writeFileSync(
      rightPath,
      JSON.stringify({
        ...docV1,
        flags: {
          ...docV1.flags,
          "hero-title": {
            ...docV1.flags["hero-title"],
            defaultVariant: "vip",
          },
          "added-flag": {
            type: "boolean",
            state: "ENABLED",
            variants: { on: true },
            defaultVariant: "on",
          },
        },
      })
    );
    writeFileSync(badPath, JSON.stringify({ schemaVersion: "2.0" }));

    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (l: string) => out.push(l),
      stderr: (l: string) => err.push(l),
    };

    expect(await runCli(["validate", leftPath], io)).toBe(0);
    expect(await runCli(["validate", badPath], io)).toBe(1);
    expect(err.length).toBeGreaterThan(0);

    out.length = 0;
    expect(await runCli(["diff", leftPath, rightPath, "--json"], io)).toBe(0);
    const diff = JSON.parse(out.join("\n")) as {
      addedFlags: string[];
      modifiedFlags: string[];
      hasChanges: boolean;
    };
    expect(diff.hasChanges).toBe(true);
    expect(diff.addedFlags).toEqual(["added-flag"]);
    expect(diff.modifiedFlags).toEqual(["hero-title"]);
  });

  it("generates type-checkable TypeScript and Java 17 code", async () => {
    const dir = makeTempDir();
    const inputPath = join(dir, "flags.json");
    const tsOut = join(dir, "generated-flags.ts");
    const javaOut = join(dir, "TypedFlags.java");
    writeFileSync(inputPath, JSON.stringify(docV1));

    const io = { stdout: () => {}, stderr: () => {} };
    expect(await runCli(["generate", "--lang", "ts", "--input", inputPath, "--out", tsOut], io)).toBe(0);
    expect(
      await runCli(
        [
          "generate",
          "--lang",
          "java",
          "--input",
          inputPath,
          "--out",
          javaOut,
          "--package",
          "com.example.flags",
          "--class",
          "AppFlags",
        ],
        io
      )
    ).toBe(0);

    const program = ts.createProgram([tsOut], {
      noEmit: true,
      strict: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      skipLibCheck: true,
      baseUrl: resolve("."),
      paths: {
        "@pallattu/flags": [resolve("packages/core/dist/index.d.ts")],
      },
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    expect(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);

    const javaSource = readFileSync(javaOut, "utf8");
    expect(javaSource).toContain("package com.example.flags;");
    expect(javaSource).toContain("public final class AppFlags");
    expect(javaSource).toContain("isNewCheckout(PallattuFlagsClient client, EvaluationContext context)");
  });

  it("imports and exports FlagsDocument against a live server", async () => {
    const storage = new SqliteStorage(":memory:");
    await storage.init();
    const bootstrap = await storage.ensureBootstrap();
    const app = createServerApp(storage, {
      adminToken: "cli_adm",
      keepaliveIntervalMs: 0,
    });
    servers.push(app);
    const { url } = await app.listen(0, "127.0.0.1");
    const devId = bootstrap.environments[0].id;

    const dir = makeTempDir();
    const inPath = join(dir, "import.json");
    const outPath = join(dir, "export.json");
    writeFileSync(inPath, JSON.stringify(docV1));

    const io = { stdout: () => {}, stderr: () => {} };
    expect(
      await runCli(
        ["import", "--server", url, "--env", devId, "--input", inPath, "--token", "cli_adm"],
        io
      )
    ).toBe(0);
    expect(
      await runCli(
        ["export", "--server", url, "--env", devId, "--out", outPath, "--token", "cli_adm"],
        io
      )
    ).toBe(0);

    const exported = JSON.parse(readFileSync(outPath, "utf8")) as FlagsDocument;
    expect(exported.flags["new-checkout"]?.type).toBe("boolean");
    expect(exported.flags["hero-title"]?.defaultVariant).toBe("std");
  });
});
