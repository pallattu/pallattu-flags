import {
  computeBucket,
  FlagEvaluator,
  murmurHash3_32,
  type EvaluationContext,
  type FlagsDocument,
} from "@pallattu/flags";
import { generateJava, generateTypeScript } from "@pallattu/flags-codegen";
import { DOC_GUIDES } from "./docs-content.js";

function createInitialDemoDoc(): FlagsDocument {
  return {
    schemaVersion: "1.0",
    revision: "demo-rev-1",
    updatedAt: "2026-12-15T00:00:00Z",
    segments: {
      "internal-staff": {
        conditions: [{ attribute: "email", operator: "endsWith", value: "@pallattu.dev" }],
      },
      "enterprise-pro": {
        conditions: [
          { attribute: "plan", operator: "in", value: ["pro", "enterprise"] },
        ],
      },
    },
    flags: {
      "new-checkout": {
        type: "boolean",
        state: "ENABLED",
        variants: { on: true, off: false },
        defaultVariant: "off",
        metadata: { owner: "checkout-team" },
        rules: [
          {
            id: "staff-always-on",
            segments: ["internal-staff"],
            variant: "on",
          },
          {
            id: "gradual-rollout",
            rollout: {
              salt: "new-checkout",
              allocations: [
                { variant: "on", weight: 50000 },
                { variant: "off", weight: 50000 },
              ],
            },
          },
        ],
      },
      "ai-assistant": {
        type: "boolean",
        state: "ENABLED",
        variants: { on: true, off: false },
        defaultVariant: "off",
        rules: [
          {
            id: "pro-segment",
            segments: ["enterprise-pro"],
            variant: "on",
          },
        ],
      },
      "pricing-tier": {
        type: "string",
        state: "ENABLED",
        variants: {
          standard: "standard-grid",
          enterprise: "custom-sla",
          mobileBeta: "mobile-compact",
        },
        defaultVariant: "standard",
        rules: [
          {
            conditions: [{ attribute: "appVersion", operator: "semverGte", value: "2.4.0" }],
            variant: "mobileBeta",
          },
          {
            conditions: [{ attribute: "plan", operator: "eq", value: "enterprise" }],
            variant: "enterprise",
          },
        ],
      },
      "theme-config": {
        type: "object",
        state: "ENABLED",
        variants: {
          classic: { density: "comfortable", accent: "#1d4ed8" },
          compact: { density: "compact", accent: "#0ea5e9" },
        },
        defaultVariant: "classic",
        rules: [
          {
            segments: ["enterprise-pro"],
            variant: "compact",
          },
        ],
      },
      "legacy-api": {
        type: "boolean",
        state: "DISABLED",
        variants: { on: true, off: false },
        defaultVariant: "on",
        disabledVariant: "off",
      },
      "express-checkout": {
        type: "boolean",
        state: "ENABLED",
        variants: { on: true, off: false },
        defaultVariant: "on",
        disabledVariant: "off",
        prerequisites: [{ flagKey: "new-checkout", variant: "on" }],
      },
    },
  };
}

const CONTEXT_PRESETS: Array<{ label: string; context: EvaluationContext }> = [
  {
    label: "Enterprise Pro",
    context: { targetingKey: "user-1", plan: "enterprise", email: "alice@acme.com", appVersion: "2.1.0" },
  },
  {
    label: "Internal Staff",
    context: { targetingKey: "user-99", plan: "free", email: "jacob@pallattu.dev", appVersion: "2.0.0" },
  },
  {
    label: "Mobile v2.4",
    context: { targetingKey: "user-2", plan: "free", email: "bob@example.com", appVersion: "2.4.2" },
  },
  {
    label: "Anonymous",
    context: {},
  },
];

let demoDoc: FlagsDocument = createInitialDemoDoc();
let currentContext: EvaluationContext = { ...CONTEXT_PRESETS[0].context };
let wireView: "ofrep" | "sync" = "ofrep";
let codegenLang: "ts" | "java" = "ts";
let activeDocId = DOC_GUIDES[0].id;
let revCounter = 1;

function bumpRevision(): void {
  revCounter += 1;
  demoDoc = {
    ...demoDoc,
    revision: `demo-rev-${revCounter}`,
  };
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function setupThemeToggle(): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  const toggleBtn = document.getElementById("theme-toggle");
  if (!meta || !toggleBtn) return;

  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const updateButtonLabel = () => {
    const effectiveDark =
      meta.content === "dark" || (meta.content !== "light" && mq.matches);
    toggleBtn.textContent = effectiveDark ? "Light Mode" : "Dark Mode";
  };
  updateButtonLabel();

  toggleBtn.addEventListener("click", () => {
    const renderedDark =
      meta.content === "dark" || (meta.content !== "light" && mq.matches);
    const target = renderedDark ? "light" : "dark";
    const systemPref = mq.matches ? "dark" : "light";
    try {
      if (target === systemPref) {
        localStorage.removeItem("color-scheme");
        meta.content = "light dark";
      } else {
        localStorage.setItem("color-scheme", target);
        meta.content = target;
      }
    } catch {
      meta.content = target;
    }
    updateButtonLabel();
  });

  window.addEventListener("storage", (e) => {
    if (e.key === "color-scheme") {
      meta.content = e.newValue ?? "light dark";
      updateButtonLabel();
    }
  });
  mq.addEventListener("change", updateButtonLabel);
}

function setupTabs(): void {
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const panels = Array.from(document.querySelectorAll<HTMLElement>('[role="tabpanel"]'));

  const selectTab = (tabId: string) => {
    for (const t of tabs) {
      const active = t.id === tabId;
      t.setAttribute("aria-selected", String(active));
    }
    for (const p of panels) {
      const active = p.getAttribute("aria-labelledby") === tabId;
      p.hidden = !active;
      if (active) {
        p.setAttribute("tabindex", "0");
      } else {
        p.removeAttribute("tabindex");
      }
    }
  };

  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      selectTab(tab.id);
      tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }
}

function renderFlagControls(): void {
  const container = document.getElementById("flag-controls-list");
  if (!container) return;

  const cards = Object.entries(demoDoc.flags).map(([key, flag]) => {
    const card = el("div", undefined, "flag-control-card");
    const top = el("div", undefined, "flag-control-top");
    const title = el("strong", key);
    const stateBtn = el(
      "button",
      flag.state,
      flag.state === "ENABLED" ? "btn small primary" : "btn small"
    );
    stateBtn.type = "button";
    stateBtn.addEventListener("click", () => {
      flag.state = flag.state === "ENABLED" ? "DISABLED" : "ENABLED";
      bumpRevision();
      renderFlagControls();
      renderPlaygroundResults();
      renderCodegen();
    });
    top.append(title, stateBtn);
    card.append(top);

    const rolloutRule = flag.rules?.find((r) => r.rollout);
    if (rolloutRule?.rollout) {
      const allocs = rolloutRule.rollout.allocations;
      const onAlloc = allocs[0];
      const offAlloc = allocs[1];
      const pct = Math.round(onAlloc.weight / 1000);
      const row = el("label", undefined, "stack");
      const label = el("span", `Rollout (${onAlloc.variant}): ${pct}%`);
      const slider = document.createElement("input");
      slider.type = "range";
      slider.min = "0";
      slider.max = "100";
      slider.value = String(pct);
      slider.addEventListener("input", () => {
        const nextPct = Number(slider.value);
        onAlloc.weight = nextPct * 1000;
        if (offAlloc) {
          offAlloc.weight = (100 - nextPct) * 1000;
        }
        label.textContent = `Rollout (${onAlloc.variant}): ${nextPct}%`;
        bumpRevision();
        renderPlaygroundResults();
        renderCodegen();
      });
      row.append(label, slider);
      card.append(row);
    }

    return card;
  });

  container.replaceChildren(...cards);
}

function renderPlaygroundResults(): void {
  const evaluator = new FlagEvaluator(demoDoc);
  const results = evaluator.evaluateAll(currentContext);

  const revBadge = document.getElementById("eval-revision");
  if (revBadge) revBadge.textContent = `rev: ${demoDoc.revision}`;

  const tbody = document.getElementById("playground-results-tbody");
  if (tbody) {
    const rows = Object.values(results).map((d) => {
      const tr = document.createElement("tr");
      tr.append(
        el("th", d.flagKey),
        el("td", JSON.stringify(d.value)),
        el("td", d.variant ?? "-"),
        el("td", d.reason)
      );
      return tr;
    });
    tbody.replaceChildren(...rows);
  }

  const note = document.getElementById("payload-boundary-note");
  const wirePre = document.getElementById("playground-wire-json");
  if (wirePre && note) {
    if (wireView === "ofrep") {
      note.textContent =
        "Browser apps (React/Angular) receive only resolved flag values via POST /ofrep/v1/evaluate/flags. Targeting rules and segments never leave the server.";
      const ofrepPayload = {
        flags: Object.values(results).map((d) => ({
          key: d.flagKey,
          value: d.value,
          variant: d.variant,
          reason: d.reason,
          ...(d.flagMetadata ? { metadata: d.flagMetadata } : {}),
        })),
      };
      wirePre.textContent = JSON.stringify(ofrepPayload, null, 2);
    } else {
      note.textContent =
        "Backend services (Spring Boot / Node.js) receive the full FlagsDocument v1 via GET /api/v1/sync/flags and evaluate in memory.";
      wirePre.textContent = JSON.stringify(demoDoc, null, 2);
    }
  }
}

function setupPlayground(): void {
  const presetsEl = document.getElementById("context-presets");
  const ctxTextarea = document.getElementById("playground-context") as HTMLTextAreaElement | null;
  const ctxError = document.getElementById("playground-context-error");

  if (ctxTextarea) {
    ctxTextarea.value = JSON.stringify(currentContext, null, 2);
    ctxTextarea.addEventListener("input", () => {
      try {
        const parsed = JSON.parse(ctxTextarea.value) as EvaluationContext;
        currentContext = parsed;
        if (ctxError) ctxError.textContent = "";
        renderPlaygroundResults();
      } catch (err) {
        if (ctxError) {
          ctxError.textContent = err instanceof Error ? err.message : "Invalid JSON";
        }
      }
    });
  }

  if (presetsEl) {
    const buttons = CONTEXT_PRESETS.map((preset) => {
      const btn = el("button", preset.label, "btn small");
      btn.type = "button";
      btn.addEventListener("click", () => {
        currentContext = { ...preset.context };
        if (ctxTextarea) {
          ctxTextarea.value = JSON.stringify(currentContext, null, 2);
        }
        if (ctxError) ctxError.textContent = "";
        renderPlaygroundResults();
      });
      return btn;
    });
    presetsEl.replaceChildren(...buttons);
  }

  const ofrepBtn = document.getElementById("view-ofrep-btn");
  const syncBtn = document.getElementById("view-sync-btn");
  ofrepBtn?.addEventListener("click", () => {
    wireView = "ofrep";
    ofrepBtn.classList.add("primary");
    syncBtn?.classList.remove("primary");
    renderPlaygroundResults();
  });
  syncBtn?.addEventListener("click", () => {
    wireView = "sync";
    syncBtn.classList.add("primary");
    ofrepBtn?.classList.remove("primary");
    renderPlaygroundResults();
  });

  document.getElementById("reset-demo-btn")?.addEventListener("click", () => {
    demoDoc = createInitialDemoDoc();
    currentContext = { ...CONTEXT_PRESETS[0].context };
    if (ctxTextarea) ctxTextarea.value = JSON.stringify(currentContext, null, 2);
    if (ctxError) ctxError.textContent = "";
    renderFlagControls();
    renderPlaygroundResults();
    renderCodegen();
  });

  renderFlagControls();
  renderPlaygroundResults();
}

function setupBucketingSimulator(): void {
  const saltInput = document.getElementById("hash-salt-input") as HTMLInputElement | null;
  const keyInput = document.getElementById("hash-key-input") as HTMLInputElement | null;
  const pctSlider = document.getElementById("hash-pct-slider") as HTMLInputElement | null;
  const pctLabel = document.getElementById("hash-pct-label");
  const out = document.getElementById("hash-output");
  const mcOut = document.getElementById("montecarlo-output");

  const renderHash = () => {
    if (!saltInput || !keyInput || !pctSlider || !out) return;
    const salt = saltInput.value;
    const key = keyInput.value;
    const pct = Number(pctSlider.value);
    if (pctLabel) pctLabel.textContent = `${pct}%`;

    const digest = murmurHash3_32(`${salt}:${key}`, 0);
    const bucket = computeBucket(salt, key);
    const cutoff = pct * 1000;
    const matched = bucket < cutoff;

    const metrics = [
      { label: "Hash Input", val: `${salt}:${key}` },
      { label: "MurmurHash3 Hex", val: `0x${digest.toString(16).padStart(8, "0")}` },
      { label: "Bucket (0..99999)", val: String(bucket) },
      { label: `In ${pct}% Rollout?`, val: matched ? "YES (SPLIT)" : "NO (FALLBACK)" },
    ];

    out.replaceChildren(
      ...metrics.map((m) => {
        const box = el("div", undefined, "metric-box");
        box.append(el("span", m.label, "label"), el("span", m.val, "val"));
        return box;
      })
    );
  };

  const runMonteCarlo = () => {
    if (!saltInput || !pctSlider || !mcOut) return;
    const salt = saltInput.value || "exp";
    const pct = Number(pctSlider.value);
    const cutoff = pct * 1000;
    const total = 10_000;
    let hits = 0;
    for (let i = 0; i < total; i += 1) {
      if (computeBucket(salt, `sim-user-${i}`) < cutoff) {
        hits += 1;
      }
    }
    const hitPct = ((hits / total) * 100).toFixed(2);
    const missPct = (((total - hits) / total) * 100).toFixed(2);

    const makeBar = (title: string, widthPct: string) => {
      const wrap = el("div");
      wrap.append(el("div", title));
      const track = el("div", undefined, "bar-track");
      const fill = el("div", undefined, "bar-fill");
      fill.style.width = widthPct;
      track.append(fill);
      wrap.append(track);
      return wrap;
    };

    mcOut.replaceChildren(
      makeBar(`Treatment (${hits} / ${total} = ${hitPct}%)`, `${hitPct}%`),
      makeBar(`Control / Default (${total - hits} / ${total} = ${missPct}%)`, `${missPct}%`)
    );
  };

  saltInput?.addEventListener("input", renderHash);
  keyInput?.addEventListener("input", renderHash);
  pctSlider?.addEventListener("input", () => {
    renderHash();
    runMonteCarlo();
  });
  document.getElementById("run-montecarlo-btn")?.addEventListener("click", runMonteCarlo);

  renderHash();
  runMonteCarlo();
}

function renderCodegen(): void {
  const output = document.getElementById("codegen-output");
  if (!output) return;
  output.textContent =
    codegenLang === "ts"
      ? generateTypeScript(demoDoc)
      : generateJava(demoDoc, {
          packageName: "com.example.flags",
          className: "AppFlags",
        });
}

function setupCodegen(): void {
  const tsBtn = document.getElementById("codegen-ts-btn");
  const javaBtn = document.getElementById("codegen-java-btn");
  const copyBtn = document.getElementById("codegen-copy-btn");

  tsBtn?.addEventListener("click", () => {
    codegenLang = "ts";
    tsBtn.classList.add("primary");
    javaBtn?.classList.remove("primary");
    renderCodegen();
  });
  javaBtn?.addEventListener("click", () => {
    codegenLang = "java";
    javaBtn.classList.add("primary");
    tsBtn?.classList.remove("primary");
    renderCodegen();
  });
  copyBtn?.addEventListener("click", () => {
    const code = document.getElementById("codegen-output")?.textContent ?? "";
    void navigator.clipboard?.writeText(code).then(() => {
      copyBtn.textContent = "Copied";
      setTimeout(() => {
        copyBtn.textContent = "Copy Code";
      }, 1500);
    });
  });

  renderCodegen();
}

function setupDocs(): void {
  const nav = document.getElementById("docs-nav-list");
  const titleEl = document.getElementById("doc-title");
  const summaryEl = document.getElementById("doc-summary");
  const highlightsEl = document.getElementById("doc-highlights");
  const codeEl = document.getElementById("doc-code");
  const notesEl = document.getElementById("doc-notes");
  const copyBtn = document.getElementById("doc-copy-btn");

  const renderGuide = (id: string) => {
    activeDocId = id;
    const guide = DOC_GUIDES.find((g) => g.id === id) ?? DOC_GUIDES[0];

    if (nav) {
      nav.replaceChildren(
        ...DOC_GUIDES.map((g) => {
          const btn = el(
            "button",
            g.title,
            g.id === activeDocId ? "btn small primary" : "btn small"
          );
          btn.type = "button";
          btn.addEventListener("click", () => renderGuide(g.id));
          return btn;
        })
      );
    }

    if (titleEl) titleEl.textContent = guide.title;
    if (summaryEl) summaryEl.textContent = guide.summary;
    if (highlightsEl) {
      highlightsEl.replaceChildren(
        ...guide.highlights.map((h) => el("span", h, "pill"))
      );
    }
    if (codeEl) codeEl.textContent = guide.code;
    if (notesEl) {
      notesEl.replaceChildren(
        ...guide.notes.map((n) => el("div", `• ${n}`))
      );
    }
  };

  copyBtn?.addEventListener("click", () => {
    const text = codeEl?.textContent ?? "";
    void navigator.clipboard?.writeText(text).then(() => {
      copyBtn.textContent = "Copied";
      setTimeout(() => {
        copyBtn.textContent = "Copy Snippet";
      }, 1500);
    });
  });

  renderGuide(activeDocId);
}

setupThemeToggle();
setupTabs();
setupPlayground();
setupBucketingSimulator();
setupCodegen();
setupDocs();
