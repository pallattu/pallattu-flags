import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  assertValidFlagsDocument,
  validateFlagsDocument,
  type FlagsDocument,
} from "@pallattu/flags";
import { generateJava, generateTypeScript } from "./codegen.js";
import { diffDocuments } from "./diff.js";

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  fetchFn?: typeof globalThis.fetch;
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags.set(key, next);
          i += 1;
        } else {
          flags.set(key, true);
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function stringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const val = flags.get(name);
  return typeof val === "string" ? val : undefined;
}

function readJsonFile(filePath: string): unknown {
  return JSON.parse(readFileSync(resolve(filePath), "utf8")) as unknown;
}

function writeOutput(outPath: string | undefined, content: string, io: CliIo): void {
  if (outPath) {
    const abs = resolve(outPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
    io.stdout(`Wrote ${outPath}`);
  } else {
    io.stdout(content);
  }
}

async function fetchEnvironmentDocument(
  serverUrl: string,
  envId: string,
  token: string | undefined,
  fetchFn: typeof globalThis.fetch
): Promise<FlagsDocument> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetchFn(
    `${serverUrl.replace(/\/+$/, "")}/api/v1/admin/environments/${encodeURIComponent(envId)}/document`,
    { headers }
  );
  if (!res.ok) {
    throw new Error(`Export failed with HTTP ${res.status}`);
  }
  const body = (await res.json()) as { environment: { document: FlagsDocument } };
  return assertValidFlagsDocument(body.environment.document);
}

const HELP_TEXT = `pallattu-flags CLI

Usage:
  pallattu-flags validate <file>
  pallattu-flags generate --lang <ts|java> (--input <file> | --server <url> --env <id>) [--out <file>] [--package <pkg>] [--class <cls>]
  pallattu-flags diff <leftFile> <rightFile> [--json]
  pallattu-flags export --server <url> --env <id> [--token <token>] [--out <file>]
  pallattu-flags import --server <url> --env <id> --input <file> [--token <token>]
`;

export async function runCli(argv: string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const command = positionals[0];

  if (!command || flags.has("help") || command === "help") {
    io.stdout(HELP_TEXT);
    return 0;
  }

  const fetchFn = io.fetchFn ?? globalThis.fetch.bind(globalThis);

  try {
    if (command === "validate") {
      const file = positionals[1] ?? stringFlag(flags, "input");
      if (!file) {
        io.stderr("Missing file path for validate.");
        return 1;
      }
      const parsed = readJsonFile(file);
      const res = validateFlagsDocument(parsed);
      if (!res.valid) {
        for (const issue of res.issues) {
          io.stderr(`${issue.path}: ${issue.message}`);
        }
        return 1;
      }
      io.stdout(`Valid FlagsDocument v1 (${file}).`);
      return 0;
    }

    if (command === "generate") {
      const lang = stringFlag(flags, "lang") ?? "ts";
      const input = stringFlag(flags, "input");
      const server = stringFlag(flags, "server");
      const env = stringFlag(flags, "env");
      const token = stringFlag(flags, "token");
      const out = stringFlag(flags, "out");

      let doc: FlagsDocument;
      if (input) {
        doc = assertValidFlagsDocument(readJsonFile(input));
      } else if (server && env) {
        doc = await fetchEnvironmentDocument(server, env, token, fetchFn);
      } else {
        io.stderr("generate requires --input <file> or --server <url> --env <id>.");
        return 1;
      }

      if (lang === "ts") {
        writeOutput(out, generateTypeScript(doc), io);
        return 0;
      }
      if (lang === "java") {
        writeOutput(
          out,
          generateJava(doc, {
            packageName: stringFlag(flags, "package"),
            className: stringFlag(flags, "class"),
          }),
          io
        );
        return 0;
      }
      io.stderr(`Unsupported --lang "${lang}". Use ts or java.`);
      return 1;
    }

    if (command === "diff") {
      const leftFile = positionals[1];
      const rightFile = positionals[2];
      if (!leftFile || !rightFile) {
        io.stderr("diff requires <leftFile> <rightFile>.");
        return 1;
      }
      const left = assertValidFlagsDocument(readJsonFile(leftFile));
      const right = assertValidFlagsDocument(readJsonFile(rightFile));
      const diff = diffDocuments(left, right);
      if (flags.has("json")) {
        io.stdout(JSON.stringify(diff, null, 2));
      } else if (!diff.hasChanges) {
        io.stdout("No flag or segment differences.");
      } else {
        io.stdout(
          [
            `Flags added: ${diff.addedFlags.join(", ") || "none"}`,
            `Flags removed: ${diff.removedFlags.join(", ") || "none"}`,
            `Flags modified: ${diff.modifiedFlags.join(", ") || "none"}`,
            `Segments added: ${diff.addedSegments.join(", ") || "none"}`,
            `Segments removed: ${diff.removedSegments.join(", ") || "none"}`,
            `Segments modified: ${diff.modifiedSegments.join(", ") || "none"}`,
          ].join("\n")
        );
      }
      return 0;
    }

    if (command === "export") {
      const server = stringFlag(flags, "server");
      const env = stringFlag(flags, "env");
      const token = stringFlag(flags, "token");
      const out = stringFlag(flags, "out");
      if (!server || !env) {
        io.stderr("export requires --server <url> --env <id>.");
        return 1;
      }
      const doc = await fetchEnvironmentDocument(server, env, token, fetchFn);
      writeOutput(out, `${JSON.stringify(doc, null, 2)}\n`, io);
      return 0;
    }

    if (command === "import") {
      const server = stringFlag(flags, "server");
      const env = stringFlag(flags, "env");
      const input = stringFlag(flags, "input") ?? positionals[1];
      const token = stringFlag(flags, "token");
      if (!server || !env || !input) {
        io.stderr("import requires --server <url> --env <id> --input <file>.");
        return 1;
      }
      const doc = assertValidFlagsDocument(readJsonFile(input));
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
      };
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      const res = await fetchFn(
        `${server.replace(/\/+$/, "")}/api/v1/admin/environments/${encodeURIComponent(env)}/document`,
        {
          method: "PUT",
          headers,
          body: JSON.stringify(doc),
        }
      );
      if (!res.ok) {
        const body = await res.text();
        io.stderr(`Import failed with HTTP ${res.status}: ${body}`);
        return 1;
      }
      io.stdout(`Imported FlagsDocument into environment "${env}".`);
      return 0;
    }

    io.stderr(`Unknown command "${command}".`);
    return 1;
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
