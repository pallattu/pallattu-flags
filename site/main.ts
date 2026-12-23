import {
  computeBucket,
  FlagEvaluator,
  murmurHash3_32,
  type EvaluationContext,
  type FlagsDocument,
} from "@pallattu/flags";
import { generateJava, generateTypeScript } from "@pallattu/flags-codegen";
import { DOC_GUIDES } from "./docs-content.js";
import { renderHighlightedCode } from "./highlight.js";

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
let activePresetLabel = CONTEXT_PRESETS[0].label;
let prevEvalValues = new Map<string, string>();
let revCounter = 1;
let switchTabFn: ((tabId: string, focusTab?: boolean, updateHash?: boolean) => void) | null = null;
let renderDocGuideFn: ((id: string, updateHash?: boolean) => void) | null = null;

const TAB_TO_HASH: Record<string, string> = {
  "tab-overview": "overview",
  "tab-playground": "playground",
  "tab-bucketing": "bucketing",
  "tab-codegen": "codegen",
  "tab-docs": "docs",
};

const HASH_TO_TAB: Record<string, string> = {
  overview: "tab-overview",
  playground: "tab-playground",
  bucketing: "tab-bucketing",
  codegen: "tab-codegen",
  docs: "tab-docs",
};

function copyToClipboard(text: string, btn: HTMLElement | null, idleLabel: string): void {
  if (!btn) return;
  void navigator.clipboard?.writeText(text).then(() => {
    btn.textContent = "Copied";
    setTimeout(() => {
      btn.textContent = idleLabel;
    }, 1500);
  });
}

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

  const activateTab = (tabId: string, focusTab = false, updateHash = true) => {
    let matchedTab: HTMLButtonElement | undefined;
    for (const t of tabs) {
      const active = t.id === tabId;
      t.setAttribute("aria-selected", String(active));
      t.tabIndex = active ? 0 : -1;
      if (active) matchedTab = t;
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
    if (matchedTab) {
      matchedTab.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (focusTab) matchedTab.focus();
    }
    if (updateHash) {
      const route = TAB_TO_HASH[tabId] ?? "overview";
      const nextHash = route === "docs" ? `#docs/${activeDocId}` : `#${route}`;
      if (window.location.hash !== nextHash) {
        window.history.pushState(null, "", nextHash);
      }
    }
  };
  switchTabFn = activateTab;

  tabs.forEach((tab, idx) => {
    tab.tabIndex = tab.getAttribute("aria-selected") === "true" ? 0 : -1;
    tab.addEventListener("click", () => {
      activateTab(tab.id);
    });
    tab.addEventListener("keydown", (event) => {
      let nextIdx = idx;
      if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
      else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (event.key === "Home") nextIdx = 0;
      else if (event.key === "End") nextIdx = tabs.length - 1;
      else return;
      event.preventDefault();
      activateTab(tabs[nextIdx].id, true);
    });
  });

  for (const cta of document.querySelectorAll<HTMLElement>("[data-goto-tab]")) {
    cta.addEventListener("click", () => {
      const targetTab = cta.dataset.gotoTab;
      if (!targetTab) return;
      activateTab(targetTab);
      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      window.scrollTo({ top: 0, behavior: reducedMotion ? "auto" : "smooth" });
    });
  }
}

function applyRouteFromHash(): void {
  const raw = window.location.hash.replace(/^#/, "").trim();
  if (!raw) return;
  const [section, sub] = raw.split("/");
  const tabId = HASH_TO_TAB[section];
  if (!tabId) return;
  if (section === "docs" && sub && DOC_GUIDES.some((g) => g.id === sub)) {
    renderDocGuideFn?.(sub, false);
  }
  switchTabFn?.(tabId, false, false);
}

const OVERVIEW_VISITORS: Array<{
  btnId: string;
  label: string;
  context: EvaluationContext;
}> = [
  {
    btnId: "mini-user-student",
    label: "Regular Student",
    context: { targetingKey: "student-101", email: "alice@state.edu", plan: "free" },
  },
  {
    btnId: "mini-user-beta",
    label: "Beta Club",
    context: { targetingKey: "student-204", email: "sam@beta.edu", plan: "free" },
  },
  {
    btnId: "mini-user-pro",
    label: "Pro Member",
    context: { targetingKey: "student-309", email: "maya@club.org", plan: "pro" },
  },
];

const QUICKSTART_SNIPPETS: Record<"js" | "java", string> = {
  js: `import { OpenFeature } from "@openfeature/server-sdk";
import { PallattuServerProvider } from "@pallattu/flags-openfeature-server";

await OpenFeature.setProviderAndWait(
  new PallattuServerProvider({ serverUrl: "http://localhost:8080", apiKey: "srv_..." })
);
const client = OpenFeature.getClient();
const showCheckout = await client.getBooleanValue("new-checkout", false, {
  targetingKey: user.id,
  email: user.email,
});`,
  java: `PallattuFlagsClient flagsClient = PallattuFlagsClient.builder()
    .serverUrl("http://localhost:8080")
    .apiKey("srv_...")
    .build();
PallattuOpenFeatureProvider provider = new PallattuOpenFeatureProvider(flagsClient, true);
OpenFeatureAPI.getInstance().setProviderAndWait(provider);

Client client = OpenFeatureAPI.getInstance().getClient();
boolean showCheckout = client.getBooleanValue("new-checkout", false, new MutableContext(userId));`,
};

function setupOverview(): void {
  const flagToggleBtn = document.getElementById("mini-flag-toggle") as HTMLButtonElement | null;
  const betaOnlyToggle = document.getElementById("mini-beta-only-toggle") as HTMLInputElement | null;
  const previewBox = document.getElementById("mini-app-preview");
  const reasonBadge = document.getElementById("mini-eval-reason");
  const codeBox = document.getElementById("mini-code-snippet");

  let flagEnabled = true;
  let betaOnly = false;
  let activeVisitorBtnId = OVERVIEW_VISITORS[0].btnId;

  const renderMiniDemo = () => {
    const visitor =
      OVERVIEW_VISITORS.find((v) => v.btnId === activeVisitorBtnId) ?? OVERVIEW_VISITORS[0];

    for (const v of OVERVIEW_VISITORS) {
      const btn = document.getElementById(v.btnId);
      if (btn) {
        btn.classList.toggle("primary", v.btnId === visitor.btnId);
      }
    }

    if (flagToggleBtn) {
      flagToggleBtn.textContent = flagEnabled ? "ON" : "OFF";
      flagToggleBtn.classList.toggle("primary", flagEnabled);
    }

    const doc: FlagsDocument = {
      schemaVersion: "1.0",
      revision: "mini-1",
      updatedAt: "2026-12-16T00:00:00Z",
      flags: {
        "new-checkout": {
          type: "boolean",
          state: flagEnabled ? "ENABLED" : "DISABLED",
          variants: { on: true, off: false },
          defaultVariant: betaOnly ? "off" : "on",
          disabledVariant: "off",
          rules: betaOnly
            ? [
                {
                  id: "beta-club-only",
                  conditions: [{ attribute: "email", operator: "endsWith", value: "@beta.edu" }],
                  variant: "on",
                },
              ]
            : undefined,
        },
      },
    };

    const details = new FlagEvaluator(doc).evaluateBoolean(
      "new-checkout",
      false,
      visitor.context
    );

    if (reasonBadge) {
      reasonBadge.textContent = `Reason: ${details.reason}`;
    }

    if (previewBox) {
      const header = el("div", undefined, "app-preview-header");
      header.append(
        el("strong", `Campus Storefront (viewing as ${visitor.label})`),
        el(
          "span",
          details.value ? "new-checkout = TRUE" : "new-checkout = FALSE",
          `app-preview-status ${details.value ? "is-on" : "is-off"}`
        )
      );

      const copy = el(
        "p",
        details.value
          ? "Showing the new 1-click Express Checkout button to this visitor."
          : "New checkout is hidden for this visitor. Falling back safely to Classic Checkout.",
        "muted-note"
      );

      const mockBtn = el(
        "button",
        details.value ? "Express Checkout (New!)" : "Standard Checkout (Classic)",
        details.value ? "btn primary" : "btn"
      );
      mockBtn.type = "button";

      previewBox.replaceChildren(header, copy, mockBtn);
    }

    if (codeBox) {
      const snippet = `const user = { targetingKey: "${visitor.context.targetingKey}", email: "${visitor.context.email}" };
const showExpress = flags.getBooleanValue("new-checkout", false, user);
// Evaluated live right now -> ${String(details.value)} (${details.reason})
return showExpress ? renderExpressCheckout() : renderClassicCheckout();`;
      renderHighlightedCode(codeBox, snippet, "ts");
    }
  };

  flagToggleBtn?.addEventListener("click", () => {
    flagEnabled = !flagEnabled;
    renderMiniDemo();
  });

  betaOnlyToggle?.addEventListener("change", () => {
    betaOnly = betaOnlyToggle.checked;
    renderMiniDemo();
  });

  for (const visitor of OVERVIEW_VISITORS) {
    document.getElementById(visitor.btnId)?.addEventListener("click", () => {
      activeVisitorBtnId = visitor.btnId;
      renderMiniDemo();
    });
  }

  renderMiniDemo();

  const dockerCopyBtn = document.getElementById("overview-copy-docker-btn");
  const dockerCode = document.getElementById("overview-docker-code");
  if (dockerCode) {
    renderHighlightedCode(dockerCode, dockerCode.textContent ?? "", "sh");
  }
  dockerCopyBtn?.addEventListener("click", () => {
    copyToClipboard(dockerCode?.textContent ?? "", dockerCopyBtn, "Copy Command");
  });

  const jsBtn = document.getElementById("overview-lang-js");
  const javaBtn = document.getElementById("overview-lang-java");
  const langCopyBtn = document.getElementById("overview-copy-lang-btn");
  const langCode = document.getElementById("overview-lang-code");

  const renderQuickstartLang = (lang: "js" | "java") => {
    if (langCode) {
      renderHighlightedCode(langCode, QUICKSTART_SNIPPETS[lang], lang === "js" ? "ts" : "java");
    }
    jsBtn?.classList.toggle("primary", lang === "js");
    javaBtn?.classList.toggle("primary", lang === "java");
  };

  jsBtn?.addEventListener("click", () => renderQuickstartLang("js"));
  javaBtn?.addEventListener("click", () => renderQuickstartLang("java"));
  langCopyBtn?.addEventListener("click", () => {
    copyToClipboard(langCode?.textContent ?? "", langCopyBtn, "Copy Code");
  });
  renderQuickstartLang("js");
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

    if (flag.prerequisites && flag.prerequisites.length > 0) {
      const reqText = flag.prerequisites
        .map((p) => `${p.flagKey} = ${p.variant}`)
        .join(", ");
      card.append(el("span", `Requires: ${reqText}`, "prereq-pill"));
    }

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
    const nextMap = new Map<string, string>();
    const rows = Object.values(results).map((d) => {
      const serialized = `${JSON.stringify(d.value)}|${d.variant ?? ""}|${d.reason}`;
      nextMap.set(d.flagKey, serialized);
      const changed = prevEvalValues.size > 0 && prevEvalValues.get(d.flagKey) !== serialized;
      const tr = document.createElement("tr");
      if (changed) {
        tr.className = "row-changed";
      }
      tr.append(
        el("th", d.flagKey),
        el("td", JSON.stringify(d.value)),
        el("td", d.variant ?? "-"),
        el("td", d.reason)
      );
      return tr;
    });
    prevEvalValues = nextMap;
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
      renderHighlightedCode(wirePre, JSON.stringify(ofrepPayload, null, 2), "json");
    } else {
      note.textContent =
        "Backend services (Spring Boot / Node.js) receive the full FlagsDocument v1 via GET /api/v1/sync/flags and evaluate in memory.";
      renderHighlightedCode(wirePre, JSON.stringify(demoDoc, null, 2), "json");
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
        activePresetLabel = "";
        updatePresetButtons();
        if (ctxError) ctxError.textContent = "";
        renderPlaygroundResults();
      } catch (err) {
        if (ctxError) {
          ctxError.textContent = err instanceof Error ? err.message : "Invalid JSON";
        }
      }
    });
  }

  const updatePresetButtons = () => {
    if (!presetsEl) return;
    for (const btn of presetsEl.querySelectorAll<HTMLButtonElement>("button")) {
      btn.classList.toggle("primary", btn.textContent === activePresetLabel);
    }
  };

  if (presetsEl) {
    const buttons = CONTEXT_PRESETS.map((preset) => {
      const btn = el(
        "button",
        preset.label,
        preset.label === activePresetLabel ? "btn small primary" : "btn small"
      );
      btn.type = "button";
      btn.addEventListener("click", () => {
        activePresetLabel = preset.label;
        currentContext = { ...preset.context };
        if (ctxTextarea) {
          ctxTextarea.value = JSON.stringify(currentContext, null, 2);
        }
        if (ctxError) ctxError.textContent = "";
        updatePresetButtons();
        renderPlaygroundResults();
      });
      return btn;
    });
    presetsEl.replaceChildren(...buttons);
  }

  const ofrepBtn = document.getElementById("view-ofrep-btn");
  const syncBtn = document.getElementById("view-sync-btn");
  const wireCopyBtn = document.getElementById("playground-copy-wire-btn");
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
  wireCopyBtn?.addEventListener("click", () => {
    copyToClipboard(
      document.getElementById("playground-wire-json")?.textContent ?? "",
      wireCopyBtn,
      "Copy JSON"
    );
  });

  document.getElementById("reset-demo-btn")?.addEventListener("click", () => {
    demoDoc = createInitialDemoDoc();
    activePresetLabel = CONTEXT_PRESETS[0].label;
    currentContext = { ...CONTEXT_PRESETS[0].context };
    if (ctxTextarea) ctxTextarea.value = JSON.stringify(currentContext, null, 2);
    if (ctxError) ctxError.textContent = "";
    updatePresetButtons();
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
      { label: "Hash Input", val: `${salt}:${key}`, cls: "val" },
      { label: "MurmurHash3 Hex", val: `0x${digest.toString(16).padStart(8, "0")}`, cls: "val" },
      { label: "Bucket (0..99999)", val: String(bucket), cls: "val" },
      {
        label: `In ${pct}% Rollout?`,
        val: matched ? "YES (SPLIT)" : "NO (FALLBACK)",
        cls: matched ? "val is-success" : "val is-muted",
      },
    ];

    out.replaceChildren(
      ...metrics.map((m) => {
        const box = el("div", undefined, "metric-box");
        box.append(el("span", m.label, "label"), el("span", m.val, m.cls));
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

    const makeBar = (title: string, widthPct: string, isControl = false) => {
      const wrap = el("div");
      wrap.append(el("div", title));
      const track = el("div", undefined, "bar-track");
      const fill = el("div", undefined, isControl ? "bar-fill is-control" : "bar-fill");
      fill.style.width = widthPct;
      track.append(fill);
      wrap.append(track);
      return wrap;
    };

    mcOut.replaceChildren(
      makeBar(`Treatment (${hits} / ${total} = ${hitPct}%)`, `${hitPct}%`, false),
      makeBar(`Control / Default (${total - hits} / ${total} = ${missPct}%)`, `${missPct}%`, true)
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
  const code =
    codegenLang === "ts"
      ? generateTypeScript(demoDoc)
      : generateJava(demoDoc, {
          packageName: "com.example.flags",
          className: "AppFlags",
        });
  renderHighlightedCode(output, code, codegenLang);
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

  const renderGuide = (id: string, updateHash = true) => {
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
    if (codeEl) {
      const lang =
        guide.id === "spring-boot" || guide.id === "java-core"
          ? "java"
          : guide.id === "self-hosting" || guide.id === "cloudflare-hosted" || guide.id === "governance"
            ? "sh"
            : "ts";
      renderHighlightedCode(codeEl, guide.code, lang);
    }
    if (notesEl) {
      notesEl.replaceChildren(
        ...guide.notes.map((n) => el("div", `• ${n}`))
      );
    }
    if (updateHash) {
      const nextHash = `#docs/${guide.id}`;
      if (window.location.hash !== nextHash) {
        window.history.pushState(null, "", nextHash);
      }
    }
  };
  renderDocGuideFn = renderGuide;

  copyBtn?.addEventListener("click", () => {
    copyToClipboard(codeEl?.textContent ?? "", copyBtn, "Copy Snippet");
  });

  renderGuide(activeDocId, false);
}

setupThemeToggle();
setupTabs();
setupOverview();
setupPlayground();
setupBucketingSimulator();
setupCodegen();
setupDocs();
applyRouteFromHash();
window.addEventListener("hashchange", applyRouteFromHash);
