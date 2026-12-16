import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { FlagEvaluator } from "../packages/core/dist/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

const WORKSPACES = [
  { name: "@pallattu/flags", dir: "packages/core" },
  { name: "@pallattu/flags-web", dir: "packages/web" },
  { name: "@pallattu/flags-openfeature-server", dir: "packages/openfeature-server" },
  { name: "@pallattu/flags-openfeature-web", dir: "packages/openfeature-web" },
  { name: "@pallattu/flags-react", dir: "packages/react" },
  { name: "@pallattu/flags-angular", dir: "packages/angular" },
  { name: "@pallattu/flags-cli", dir: "packages/cli" },
];

function collectJsFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      files.push(...collectJsFiles(full));
    } else if (entry.endsWith(".js")) {
      files.push(full);
    }
  }
  return files;
}

function measurePackages() {
  return WORKSPACES.map((ws) => {
    const pkgJson = JSON.parse(readFileSync(join(rootDir, ws.dir, "package.json"), "utf8"));
    const runtimeDeps = Object.keys(pkgJson.dependencies ?? {});
    const distDir = join(rootDir, ws.dir, "dist");
    const files = collectJsFiles(distDir);
    let rawBytes = 0;
    const concatenated = [];
    for (const file of files) {
      const buf = readFileSync(file);
      rawBytes += buf.length;
      concatenated.push(buf);
    }
    const gzipBytes = gzipSync(Buffer.concat(concatenated), { level: 9 }).length;
    return {
      name: ws.name,
      version: pkgJson.version,
      fileCount: files.length,
      rawBytes,
      gzipBytes,
      runtimeDepsCount: runtimeDeps.length,
    };
  });
}

function runBenchCase(name, iterations, fn) {
  for (let i = 0; i < 5_000; i++) {
    fn(i);
  }

  const samplesNs = new Float64Array(iterations);
  const suiteStart = process.hrtime.bigint();
  for (let i = 0; i < iterations; i++) {
    const t0 = process.hrtime.bigint();
    fn(i);
    const t1 = process.hrtime.bigint();
    samplesNs[i] = Number(t1 - t0);
  }
  const suiteEnd = process.hrtime.bigint();

  const sorted = Array.from(samplesNs).sort((a, b) => a - b);
  const totalMs = Number(suiteEnd - suiteStart) / 1_000_000;
  const opsPerSec = Math.round((iterations / totalMs) * 1_000);
  const p50Us = sorted[Math.floor(iterations * 0.5)] / 1_000;
  const p95Us = sorted[Math.floor(iterations * 0.95)] / 1_000;
  const p99Us = sorted[Math.floor(iterations * 0.99)] / 1_000;

  return { name, iterations, totalMs, opsPerSec, p50Us, p95Us, p99Us };
}

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(2)} KB`;
}

function formatUs(us) {
  return `${us.toFixed(2)} us`;
}

const packageStats = measurePackages();

const benchDoc = {
  schemaVersion: "1.0",
  revision: "bench-rev-1",
  segments: {
    beta_enterprise: {
      conditions: [
        { attribute: "user.tier", operator: "in", value: ["enterprise", "pro"] },
        { attribute: "app.version", operator: "semverGte", value: "2.1.0" },
      ],
    },
  },
  flags: {
    static_banner: {
      type: "boolean",
      state: "ENABLED",
      variants: { on: true, off: false },
      defaultVariant: "on",
    },
    targeted_checkout: {
      type: "string",
      state: "ENABLED",
      variants: { v2: "checkout-v2", legacy: "checkout-v1" },
      defaultVariant: "legacy",
      rules: [
        {
          id: "rule-enterprise",
          segments: ["beta_enterprise"],
          conditions: [{ attribute: "country", operator: "neq", value: "XX" }],
          variant: "v2",
        },
      ],
    },
    gradual_pricing: {
      type: "number",
      state: "ENABLED",
      variants: { control: 19, promo: 15 },
      defaultVariant: "control",
      rules: [
        {
          id: "rollout-50",
          rollout: {
            salt: "pricing-q4",
            bucketBy: "targetingKey",
            allocations: [
              { variant: "promo", weight: 50_000 },
              { variant: "control", weight: 50_000 },
            ],
          },
        },
      ],
    },
  },
};

const evaluator = new FlagEvaluator(benchDoc);
const ctx = {
  targetingKey: "user-4821",
  country: "US",
  user: { tier: "enterprise" },
  app: { version: "2.4.0" },
};

const ITERATIONS = 100_000;
const benchResults = [
  runBenchCase("Static boolean evaluation", ITERATIONS, () => {
    evaluator.evaluateBoolean("static_banner", false, ctx);
  }),
  runBenchCase("Segment + nested path + semver targeting", ITERATIONS, () => {
    evaluator.evaluateString("targeted_checkout", "checkout-v1", ctx);
  }),
  runBenchCase("MurmurHash3 percentage rollout (100k buckets)", ITERATIONS, (i) => {
    evaluator.evaluateNumber("gradual_pricing", 19, { targetingKey: `user-${i % 1024}` });
  }),
];

const reportLines = [
  "# Release Evidence & Benchmarks",
  "",
  `Generated on Node.js ${process.version} (${process.platform}/${process.arch}) via \`npm run verify:bench\`.`,
  "",
  "## Compiled Bundle Sizes (ESM dist/)",
  "",
  "| Package | Version | Files | Raw Size | Gzip Size (level 9) | Runtime Deps (listed) |",
  "| :--- | :--- | ---: | ---: | ---: | ---: |",
  ...packageStats.map(
    (s) =>
      `| \`${s.name}\` | \`${s.version}\` | ${s.fileCount} | ${formatKb(s.rawBytes)} (${s.rawBytes} B) | ${formatKb(s.gzipBytes)} (${s.gzipBytes} B) | ${s.runtimeDepsCount} |`,
  ),
  "",
  `Note: Workspace monorepo dependencies (such as \`@pallattu/flags\`) are counted if declared under \`dependencies\`; \`@pallattu/flags\` and \`@pallattu/flags-web\` carry 0 external third-party runtime dependencies.`,
  "",
  "## Local FlagEvaluator Performance (100,000 iterations after 5,000 warmup)",
  "",
  "| Benchmark Case | Iterations | Total Time | Throughput | p50 Latency | p95 Latency | p99 Latency |",
  "| :--- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ...benchResults.map(
    (r) =>
      `| ${r.name} | ${r.iterations.toLocaleString("en-US")} | ${r.totalMs.toFixed(1)} ms | ${r.opsPerSec.toLocaleString("en-US")} ops/s | ${formatUs(r.p50Us)} | ${formatUs(r.p95Us)} | ${formatUs(r.p99Us)} |`,
  ),
  "",
];

const docsDir = join(rootDir, "docs");
mkdirSync(docsDir, { recursive: true });
const outPath = join(docsDir, "release-evidence.md");
writeFileSync(outPath, reportLines.join("\n"), "utf8");

console.log(reportLines.join("\n"));
console.log(`Wrote benchmark evidence to ${outPath}`);
