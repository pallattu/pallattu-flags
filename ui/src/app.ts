import {
  AdminApiClient,
  type UiAuthConfig,
  type UiEnvironment,
  type UiFlagDefinition,
  type UiFlagsDocument,
  type UiSegment,
  type UiTelemetrySummary,
} from "./api.js";
import { derivePkceChallenge, generatePkceVerifier } from "./auth.js";
import {
  ALL_OPERATORS,
  OPERATOR_LABELS,
  deserializeVisualFlag,
  parseConditionValueForJson,
  serializeVisualFlag,
  type VisualConditionRow,
  type VisualFlagState,
} from "./builder.js";

const ROLLOUT_COLORS = ["#1d4ed8", "#0d9488", "#d97706", "#7c3aed", "#db2777", "#0284c7"];
let visualSegmentConditions: VisualConditionRow[] = [];

const api = new AdminApiClient();
let currentEnv: UiEnvironment | null = null;
let projectEnvs: UiEnvironment[] = [];
let editingFlagKey: string | null = null;
let editingSegmentKey: string | null = null;
let visualFlag: VisualFlagState = deserializeVisualFlag();
let pendingDelete: (() => Promise<void>) | null = null;
let ssoAuthConfig: UiAuthConfig = { ssoEnabled: false };
let activeTab = "flags";
let loadedEnvRevisionKey = "";
const loadedTabs = new Set<string>();
let telemetryMap = new Map<string, UiTelemetrySummary>();
let pendingProposal: { flagKey: string; proposedDoc: UiFlagsDocument } | null = null;
let currentRole = "admin";
const activeToasts: HTMLElement[] = [];

async function withBusy<T>(
  btn: HTMLButtonElement | null | undefined,
  busyLabel: string,
  fn: () => Promise<T>
): Promise<T> {
  if (!btn) {
    return fn();
  }
  const orig = btn.textContent ?? "";
  btn.disabled = true;
  btn.textContent = busyLabel;
  try {
    return await fn();
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

function invalidateTabCache(): void {
  loadedTabs.clear();
  loadedEnvRevisionKey = "";
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) {
    node.textContent = text;
  }
  if (className) {
    node.className = className;
  }
  return node;
}

function labeledTd(label: string, text?: string, className?: string): HTMLTableCellElement {
  const td = el("td", text, className);
  td.dataset.label = label;
  return td;
}

function showToast(message: string, isError: boolean): void {
  const region = document.getElementById("toast-region");
  if (!region || !message) return;

  // Suppress background toasts while a modal dialog is open
  if (document.querySelector("dialog[open]")) {
    return;
  }

  const toast = el("div", undefined, `toast ${isError ? "is-error" : "is-success"}`);
  const msg = el("span", message);
  const closeBtn = el("button", "×", "toast-close");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Dismiss notification");

  const dismiss = () => {
    const idx = activeToasts.indexOf(toast);
    if (idx !== -1) activeToasts.splice(idx, 1);
    toast.remove();
  };

  closeBtn.addEventListener("click", dismiss);
  toast.append(msg, closeBtn);
  region.append(toast);
  activeToasts.push(toast);

  if (activeToasts.length > 4) {
    activeToasts.shift()?.remove();
  }

  if (!isError) {
    let timer = window.setTimeout(() => {
      if (toast.matches(":hover") || toast.contains(document.activeElement)) {
        return;
      }
      dismiss();
    }, 5000);
    toast.addEventListener("focusout", () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(dismiss, 3000);
    });
  }
}

function setStatus(message: string, isError = false): void {
  const banner = document.getElementById("status-banner");
  if (banner) {
    banner.textContent = message;
    banner.classList.toggle("error", isError);
  }
  showToast(message, isError);
}

function makePill(text: string, tone: "success" | "warning" | "danger" | "info" | "muted"): HTMLElement {
  return el("span", text, `pill is-${tone}`);
}

function formatRelativeTime(iso: string | null): HTMLElement {
  if (!iso) {
    return el("span", "Never", "usage-muted");
  }
  const timeEl = document.createElement("time");
  timeEl.dateTime = iso;
  timeEl.title = iso;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) {
    timeEl.textContent = iso;
    return timeEl;
  }
  const diffSec = Math.round((Date.now() - parsed) / 1000);
  if (diffSec < -60) {
    const futureMins = Math.round(Math.abs(diffSec) / 60);
    timeEl.textContent = futureMins < 60 ? `in ${futureMins}m` : futureMins < 1440 ? `in ${Math.round(futureMins / 60)}h` : iso.slice(0, 10);
  } else if (diffSec < 60) {
    timeEl.textContent = "just now";
  } else if (diffSec < 3600) {
    timeEl.textContent = `${Math.round(diffSec / 60)}m ago`;
  } else if (diffSec < 86400) {
    timeEl.textContent = `${Math.round(diffSec / 3600)}h ago`;
  } else if (diffSec < 86400 * 30) {
    timeEl.textContent = `${Math.round(diffSec / 86400)}d ago`;
  } else {
    timeEl.textContent = iso.slice(0, 10);
  }
  return timeEl;
}

function applyRbacUi(role: string): void {
  const canWrite = role === "editor" || role === "admin";
  const isAdmin = role === "admin";
  const editorSelectors = [
    "#new-flag-btn",
    "#new-segment-btn",
    "#apply-json-btn",
    "#promote-form button[type=\"submit\"]",
    "#create-cr-form button[type=\"submit\"]",
    "#create-schedule-form button[type=\"submit\"]",
  ];
  const adminSelectors = [
    "#new-project-btn",
    "#new-env-btn",
    "#env-require-approval-toggle",
    "#create-key-form button[type=\"submit\"]",
    "#create-webhook-form button[type=\"submit\"]",
  ];

  for (const sel of editorSelectors) {
    const elNode = document.querySelector<HTMLButtonElement | HTMLInputElement>(sel);
    if (!elNode) continue;
    elNode.disabled = !canWrite;
    elNode.title = canWrite ? "" : `Requires editor or admin role (current: ${role})`;
  }
  for (const sel of adminSelectors) {
    const elNode = document.querySelector<HTMLButtonElement | HTMLInputElement>(sel);
    if (!elNode) continue;
    elNode.disabled = !isAdmin;
    elNode.title = isAdmin ? "" : `Requires admin role (current: ${role})`;
  }
}

function setupThemeToggle(): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  const toggleBtn = document.getElementById("theme-toggle");
  if (!meta || !toggleBtn) return;

  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const updateLabel = () => {
    const effectiveDark =
      meta.content === "dark" || (meta.content !== "light" && mq.matches);
    toggleBtn.textContent = effectiveDark ? "Light" : "Dark";
    toggleBtn.setAttribute(
      "aria-label",
      effectiveDark ? "Switch to light theme" : "Switch to dark theme"
    );
  };
  updateLabel();

  toggleBtn.addEventListener("click", () => {
    const renderedDark =
      meta.content === "dark" || (meta.content !== "light" && mq.matches);
    const target = renderedDark ? "light" : "dark";
    try {
      localStorage.setItem("color-scheme", target);
    } catch {
      // Ignore storage errors
    }
    meta.content = target;
    updateLabel();
  });

  window.addEventListener("storage", (e) => {
    if (e.key === "color-scheme") {
      meta.content = e.newValue ?? "light dark";
      updateLabel();
    }
  });
  mq.addEventListener("change", updateLabel);
}

function installLightDismissFallback(): void {
  if ("closedBy" in HTMLDialogElement.prototype) {
    return;
  }
  const outside = (e: PointerEvent, dialog: HTMLDialogElement) => {
    const r = dialog.getBoundingClientRect();
    return (
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    );
  };
  for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener("pointerup", (e) => {
      if (pressedOutside && outside(e, dialog)) {
        dialog.close();
      }
    });
  }
}

interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel: string;
  tone?: "danger" | "primary";
}

function setDialogError(id: string, message: string): void {
  const errEl = document.getElementById(id);
  if (!errEl) return;
  errEl.textContent = message;
  errEl.hidden = !message;
}

function askConfirm(options: ConfirmOptions, onConfirm: () => Promise<void>): void {
  const dialog = document.getElementById("confirm-dialog") as HTMLDialogElement;
  const titleEl = document.getElementById("confirm-dialog-title");
  const msgEl = document.getElementById("confirm-dialog-message");
  const confirmBtn = document.getElementById("confirm-dialog-btn") as HTMLButtonElement | null;
  if (titleEl) titleEl.textContent = options.title;
  if (msgEl) msgEl.textContent = options.message;
  if (confirmBtn) {
    confirmBtn.textContent = options.confirmLabel;
    const tone = options.tone ?? "danger";
    confirmBtn.classList.toggle("danger", tone === "danger");
    confirmBtn.classList.toggle("primary", tone === "primary");
  }
  pendingDelete = onConfirm;
  dialog.showModal();
}

function isProductionEnv(env: UiEnvironment | null): boolean {
  return env?.key === "production" || env?.key === "prod";
}

function copyText(text: string, triggerBtn: HTMLButtonElement): void {
  const orig = triggerBtn.textContent ?? "Copy";
  void navigator.clipboard?.writeText(text).then(
    () => {
      triggerBtn.textContent = "Copied";
      setTimeout(() => {
        triggerBtn.textContent = orig;
      }, 1500);
    },
    () => {
      setStatus("Could not access clipboard. Copy the value manually.", true);
    }
  );
}

function renderEmptyRow(
  colSpan: number,
  title: string,
  hint: string,
  action?: { label: string; onClick: () => void }
): HTMLTableRowElement {
  const tr = document.createElement("tr");
  const td = document.createElement("td");
  td.colSpan = colSpan;
  td.className = "empty-state";
  td.append(el("strong", title), el("p", hint));
  if (action) {
    const btn = el("button", action.label, "btn small primary");
    btn.type = "button";
    btn.addEventListener("click", action.onClick);
    td.append(btn);
  }
  tr.append(td);
  return tr;
}

function renderFlags(env: UiEnvironment): void {
  const tbody = document.getElementById("flags-tbody");
  if (!tbody) return;
  const showArchived =
    (document.getElementById("show-archived-toggle") as HTMLInputElement | null)?.checked ?? true;
  const searchQuery =
    (document.getElementById("flag-search-input") as HTMLInputElement | null)?.value
      .trim()
      .toLowerCase() ?? "";
  const stateFilter =
    (document.getElementById("flag-state-filter") as HTMLSelectElement | null)?.value ?? "all";
  const allEntries = Object.entries(env.document.flags);
  const rows: HTMLTableRowElement[] = [];

  for (const [key, flag] of allEntries) {
    const isArchived = flag.metadata?.archived === true;
    const tel = telemetryMap.get(key);
    if (!showArchived && isArchived) {
      continue;
    }
    if (searchQuery && !key.toLowerCase().includes(searchQuery)) {
      continue;
    }
    if (stateFilter === "ENABLED" && flag.state !== "ENABLED") {
      continue;
    }
    if (stateFilter === "DISABLED" && flag.state !== "DISABLED") {
      continue;
    }
    if (stateFilter === "STALE" && !tel?.stale) {
      continue;
    }
    const tr = document.createElement("tr");
    const keyCell = document.createElement("th");
    const keyWrap = el("span", undefined, "key-cell-inner");
    keyWrap.append(el("span", key));
    const copyKeyBtn = el("button", "Copy", "btn small copy-inline-btn");
    copyKeyBtn.type = "button";
    copyKeyBtn.setAttribute("aria-label", `Copy flag key ${key}`);
    copyKeyBtn.addEventListener("click", () => copyText(key, copyKeyBtn));
    keyWrap.append(copyKeyBtn);
    if (isArchived) {
      keyWrap.append(el("span", "ARCHIVED", "badge"));
    }
    keyCell.append(keyWrap);
    const usageTd = labeledTd("Usage");
    if (tel) {
      if (tel.stale) {
        usageTd.append(makePill("STALE", "warning"));
      } else {
        usageTd.textContent = `${tel.totalEvaluations} eval(s)`;
      }
    } else {
      usageTd.append(el("span", "No data", "usage-muted"));
    }

    const typeTd = labeledTd("Type");
    typeTd.append(makePill(flag.type, "muted"));

    const stateTd = labeledTd("State");
    const switchWrap = el("span", undefined, "state-switch-wrap");
    const switchInput = document.createElement("input");
    switchInput.type = "checkbox";
    switchInput.className = "flag-switch";
    switchInput.setAttribute("switch", "");
    switchInput.setAttribute("role", "switch");
    switchInput.checked = flag.state === "ENABLED";
    switchInput.setAttribute("aria-checked", String(switchInput.checked));
    switchInput.setAttribute("aria-label", `Toggle flag ${key}`);
    const canWrite = currentRole === "editor" || currentRole === "admin";
    switchInput.disabled = !canWrite;
    switchInput.addEventListener("change", () => {
      switchInput.checked = flag.state === "ENABLED";
      void toggleFlagState(key, flag);
    });
    switchWrap.append(
      switchInput,
      makePill(flag.state, flag.state === "ENABLED" ? "success" : "muted")
    );
    stateTd.append(switchWrap);

    tr.append(
      keyCell,
      typeTd,
      stateTd,
      labeledTd("Default Variant", `${flag.defaultVariant} (${JSON.stringify(flag.variants[flag.defaultVariant])})`),
      labeledTd("Rules", String(flag.rules?.length ?? 0)),
      usageTd
    );

    const actionsTd = labeledTd("Actions", undefined, "actions-cell");
    const editBtn = el("button", "Edit", "btn small");
    editBtn.type = "button";
    editBtn.addEventListener("click", () => openFlagDialog(key, flag));

    const delBtn = el("button", "Delete", "btn small danger");
    delBtn.type = "button";
    delBtn.disabled = !canWrite;
    delBtn.addEventListener("click", () => {
      askConfirm(
        {
          title: "Confirm Deletion",
          message: `Delete flag "${key}"?`,
          confirmLabel: "Delete",
          tone: "danger",
        },
        async () => {
          currentEnv = await api.deleteFlag(env.id, key);
          renderEnvironment(currentEnv);
          setStatus(`Deleted flag "${key}".`);
        }
      );
    });

    actionsTd.append(editBtn, delBtn);
    tr.append(actionsTd);
    rows.push(tr);
  }

  if (rows.length === 0) {
    if (allEntries.length === 0) {
      rows.push(
        renderEmptyRow(
          7,
          `No flags in ${env.name} yet`,
          "Create your first feature flag to start rolling out changes safely.",
          { label: "New Flag", onClick: () => openFlagDialog() }
        )
      );
    } else {
      rows.push(
        renderEmptyRow(
          7,
          "No flags match your filters",
          "Try adjusting your search query or state filter.",
          {
            label: "Clear filters",
            onClick: () => {
              const s = document.getElementById("flag-search-input") as HTMLInputElement | null;
              const f = document.getElementById("flag-state-filter") as HTMLSelectElement | null;
              const a = document.getElementById("show-archived-toggle") as HTMLInputElement | null;
              if (s) s.value = "";
              if (f) f.value = "all";
              if (a) a.checked = true;
              renderFlags(env);
            },
          }
        )
      );
    }
  }

  tbody.replaceChildren(...rows);
}

function renderSegments(env: UiEnvironment): void {
  const tbody = document.getElementById("segments-tbody");
  if (!tbody) return;
  const rows: HTMLTableRowElement[] = [];

  for (const [key, seg] of Object.entries(env.document.segments ?? {})) {
    const tr = document.createElement("tr");
    tr.append(el("th", key), labeledTd("Conditions", `${seg.conditions.length} condition(s)`));

    const actionsTd = labeledTd("Actions", undefined, "actions-cell");
    const editBtn = el("button", "Edit", "btn small");
    editBtn.type = "button";
    editBtn.addEventListener("click", () => openSegmentDialog(key, seg));

    const delBtn = el("button", "Delete", "btn small danger");
    delBtn.type = "button";
    delBtn.addEventListener("click", () => {
      askConfirm(
        {
          title: "Confirm Deletion",
          message: `Delete segment "${key}"?`,
          confirmLabel: "Delete",
          tone: "danger",
        },
        async () => {
          currentEnv = await api.deleteSegment(env.id, key);
          renderEnvironment(currentEnv);
          setStatus(`Deleted segment "${key}".`);
        }
      );
    });

    actionsTd.append(editBtn, delBtn);
    tr.append(actionsTd);
    rows.push(tr);
  }

  if (rows.length === 0) {
    rows.push(
      renderEmptyRow(
        3,
        "No reusable segments yet",
        "Group user targeting conditions once and reuse them across multiple flags.",
        { label: "New Segment", onClick: () => openSegmentDialog() }
      )
    );
  }

  tbody.replaceChildren(...rows);
}

function renderEnvironment(env: UiEnvironment): void {
  const badge = document.getElementById("revision-badge");
  if (badge) badge.textContent = `rev: ${env.revision}`;

  const isProd = isProductionEnv(env);
  const isProtected = Boolean(env.requireApproval);
  document.body.dataset.envTier = isProd ? "production" : "standard";
  document.body.dataset.envProtected = isProtected ? "true" : "false";
  const protBadge = document.getElementById("env-protection-badge");
  if (protBadge) {
    protBadge.hidden = !isProtected;
    protBadge.textContent = "Protected (4-eyes)";
  }

  const jsonEditor = document.getElementById("doc-json-editor") as HTMLTextAreaElement | null;
  if (jsonEditor) {
    jsonEditor.value = JSON.stringify(env.document, null, 2);
  }

  renderFlags(env);
  renderSegments(env);
}

async function applyFlagToggle(key: string, flag: UiFlagDefinition): Promise<void> {
  if (!currentEnv) return;
  const nextState = flag.state === "ENABLED" ? "DISABLED" : "ENABLED";
  currentEnv = await api.upsertFlag(currentEnv.id, key, { ...flag, state: nextState });
  renderEnvironment(currentEnv);
  setStatus(`Flag "${key}" is now ${nextState}.`);
}

async function toggleFlagState(key: string, flag: UiFlagDefinition): Promise<void> {
  if (!currentEnv) return;
  const nextState = flag.state === "ENABLED" ? "DISABLED" : "ENABLED";
  const actionLabel = nextState === "DISABLED" ? "Disable Flag" : "Enable Flag";
  if (isProductionEnv(currentEnv) && !currentEnv.requireApproval) {
    askConfirm(
      {
        title: "Update Production Flag",
        message: `${nextState === "DISABLED" ? "Disable" : "Enable"} flag "${key}" in ${currentEnv.name}?`,
        confirmLabel: actionLabel,
        tone: "danger",
      },
      async () => {
        await applyFlagToggle(key, flag);
      }
    );
    return;
  }
  try {
    await applyFlagToggle(key, flag);
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), true);
  }
}

function syncJsonPreview(): void {
  const preview = document.getElementById("flag-json-preview");
  if (!preview) return;
  try {
    preview.textContent = JSON.stringify(serializeVisualFlag(visualFlag), null, 2);
  } catch (err) {
    preview.textContent = err instanceof Error ? err.message : String(err);
  }
}

function syncVariantSelectors(): void {
  const defaultSel = document.getElementById("flag-default-input") as HTMLSelectElement | null;
  const disabledSel = document.getElementById("flag-disabled-input") as HTMLSelectElement | null;
  const keys = visualFlag.variants.map((v) => v.key.trim()).filter((k) => k.length > 0);

  if (defaultSel) {
    defaultSel.replaceChildren(
      ...keys.map((k) => {
        const opt = document.createElement("option");
        opt.value = k;
        opt.textContent = k;
        return opt;
      })
    );
    if (!keys.includes(visualFlag.defaultVariant) && keys.length > 0) {
      visualFlag.defaultVariant = keys[0];
    }
    defaultSel.value = visualFlag.defaultVariant;
  }

  if (disabledSel) {
    const emptyOpt = document.createElement("option");
    emptyOpt.value = "";
    emptyOpt.textContent = "(use defaultVariant)";
    disabledSel.replaceChildren(
      emptyOpt,
      ...keys.map((k) => {
        const opt = document.createElement("option");
        opt.value = k;
        opt.textContent = k;
        return opt;
      })
    );
    disabledSel.value = keys.includes(visualFlag.disabledVariant)
      ? visualFlag.disabledVariant
      : "";
  }
}

function renderVisualBuilder(): void {
  const variantsBox = document.getElementById("variants-builder");
  if (variantsBox) {
    const rows = visualFlag.variants.map((row, idx) => {
      const div = el("div", undefined, "builder-row");
      const keyInput = document.createElement("input");
      keyInput.type = "text";
      keyInput.value = row.key;
      keyInput.placeholder = "variant key";
      keyInput.setAttribute("aria-label", `Variant ${idx + 1} key`);
      keyInput.addEventListener("input", () => {
        row.key = keyInput.value;
        syncVariantSelectors();
        renderVisualRules();
        syncJsonPreview();
      });

      let valControl: HTMLElement;
      if (visualFlag.type === "boolean") {
        const valSel = document.createElement("select");
        valSel.setAttribute("aria-label", `Variant ${idx + 1} value`);
        for (const optVal of ["true", "false"]) {
          const opt = document.createElement("option");
          opt.value = optVal;
          opt.textContent = optVal;
          valSel.append(opt);
        }
        valSel.value = row.rawValue === "true" ? "true" : "false";
        row.rawValue = valSel.value;
        valSel.addEventListener("change", () => {
          row.rawValue = valSel.value;
          syncJsonPreview();
        });
        valControl = valSel;
      } else {
        const valInput = document.createElement("input");
        valInput.type = "text";
        valInput.value = row.rawValue;
        valInput.placeholder = visualFlag.type === "object" ? '{"key":"value"}' : "value";
        valInput.setAttribute("aria-label", `Variant ${idx + 1} value`);
        valInput.addEventListener("input", () => {
          row.rawValue = valInput.value;
          syncJsonPreview();
        });
        valControl = valInput;
      }

      const removeBtn = el("button", "Remove", "btn small danger");
      removeBtn.type = "button";
      removeBtn.disabled = visualFlag.variants.length <= 1;
      removeBtn.addEventListener("click", () => {
        visualFlag.variants.splice(idx, 1);
        renderVisualBuilder();
      });

      div.append(keyInput, valControl, removeBtn);
      return div;
    });
    variantsBox.replaceChildren(...rows);
  }

  syncVariantSelectors();
  renderVisualPrerequisites();
  renderVisualRules();
  syncJsonPreview();
}

function renderVisualPrerequisites(): void {
  const prereqBox = document.getElementById("prerequisites-builder");
  if (!prereqBox) return;

  const envFlags = currentEnv?.document.flags ?? {};
  const availableFlagKeys = Object.keys(envFlags).filter((k) => k !== editingFlagKey);

  const rows = visualFlag.prerequisites.map((prereq, idx) => {
    const div = el("div", undefined, "builder-row");
    const flagSel = document.createElement("select");
    flagSel.setAttribute("aria-label", `Prerequisite ${idx + 1} flag key`);
    const flagOptions = [...availableFlagKeys];
    if (prereq.flagKey && !flagOptions.includes(prereq.flagKey)) {
      flagOptions.unshift(prereq.flagKey);
    }
    if (flagOptions.length === 0) {
      const emptyOpt = document.createElement("option");
      emptyOpt.value = "";
      emptyOpt.textContent = "(no other flags)";
      flagSel.append(emptyOpt);
    } else {
      for (const fk of flagOptions) {
        const opt = document.createElement("option");
        opt.value = fk;
        opt.textContent = fk;
        flagSel.append(opt);
      }
      if (!prereq.flagKey) {
        prereq.flagKey = flagOptions[0];
      }
    }
    flagSel.value = prereq.flagKey;

    const varSel = document.createElement("select");
    varSel.setAttribute("aria-label", `Prerequisite ${idx + 1} required variant`);
    const populateVariants = (fk: string) => {
      const targetDef = envFlags[fk];
      const vKeys = targetDef ? Object.keys(targetDef.variants) : [];
      if (prereq.variant && !vKeys.includes(prereq.variant)) {
        vKeys.unshift(prereq.variant);
      }
      if (vKeys.length === 0) {
        const opt = document.createElement("option");
        opt.value = "on";
        opt.textContent = "on";
        varSel.replaceChildren(opt);
      } else {
        varSel.replaceChildren(
          ...vKeys.map((vk) => {
            const opt = document.createElement("option");
            opt.value = vk;
            opt.textContent = vk;
            return opt;
          })
        );
        if (!vKeys.includes(prereq.variant)) {
          prereq.variant = vKeys[0];
        }
      }
      varSel.value = prereq.variant;
    };
    populateVariants(prereq.flagKey);

    flagSel.addEventListener("change", () => {
      prereq.flagKey = flagSel.value;
      const targetDef = envFlags[prereq.flagKey];
      const firstVar = targetDef ? Object.keys(targetDef.variants)[0] : "on";
      prereq.variant = firstVar ?? "on";
      populateVariants(prereq.flagKey);
      syncJsonPreview();
    });

    varSel.addEventListener("change", () => {
      prereq.variant = varSel.value;
      syncJsonPreview();
    });

    const removeBtn = el("button", "Remove", "btn small danger");
    removeBtn.type = "button";
    removeBtn.addEventListener("click", () => {
      visualFlag.prerequisites.splice(idx, 1);
      renderVisualPrerequisites();
      syncJsonPreview();
    });

    div.append(flagSel, varSel, removeBtn);
    return div;
  });

  prereqBox.replaceChildren(...rows);
}

function renderConditionValueControl(
  cond: VisualConditionRow,
  onChange: () => void,
  labelPrefix = "Condition"
): HTMLElement {
  if (cond.operator === "exists") {
    const sel = document.createElement("select");
    sel.setAttribute("aria-label", `${labelPrefix} value`);
    for (const val of ["true", "false"]) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = val;
      sel.append(opt);
    }
    sel.value = cond.rawValue === "false" ? "false" : "true";
    cond.rawValue = sel.value;
    sel.addEventListener("change", () => {
      cond.rawValue = sel.value;
      onChange();
    });
    return sel;
  }
  const valInput = document.createElement("input");
  valInput.type = "text";
  valInput.value = cond.rawValue;
  valInput.setAttribute("aria-label", `${labelPrefix} value`);
  valInput.placeholder =
    cond.operator === "in" || cond.operator === "notIn" ? "a, b, c" : "value";
  valInput.addEventListener("input", () => {
    cond.rawValue = valInput.value;
    onChange();
  });
  return valInput;
}

function syncSegmentJsonFromBuilder(): void {
  const textarea = document.getElementById("segment-conditions-input") as HTMLTextAreaElement | null;
  if (!textarea) return;
  try {
    const list = visualSegmentConditions
      .filter((c) => c.attribute.trim().length > 0)
      .map((c) => ({
        attribute: c.attribute.trim(),
        operator: c.operator,
        value: parseConditionValueForJson(c.operator, c.rawValue),
      }));
    textarea.value = JSON.stringify(list, null, 2);
  } catch {
    // Keep existing text until input is valid
  }
}

function renderSegmentConditionsBuilder(): void {
  const box = document.getElementById("segment-conditions-builder");
  if (!box) return;
  const rows = visualSegmentConditions.map((cond, idx) => {
    const cRow = el("div", undefined, "cond-row");
    const attrInput = document.createElement("input");
    attrInput.type = "text";
    attrInput.value = cond.attribute;
    attrInput.placeholder = "attribute (e.g. plan)";
    attrInput.setAttribute("aria-label", `Segment condition ${idx + 1} attribute`);
    attrInput.addEventListener("input", () => {
      cond.attribute = attrInput.value;
      syncSegmentJsonFromBuilder();
    });

    const opSel = document.createElement("select");
    opSel.setAttribute("aria-label", `Segment condition ${idx + 1} operator`);
    for (const op of ALL_OPERATORS) {
      const opt = document.createElement("option");
      opt.value = op;
      opt.textContent = OPERATOR_LABELS[op];
      opSel.append(opt);
    }
    opSel.value = cond.operator;
    opSel.addEventListener("change", () => {
      cond.operator = opSel.value;
      renderSegmentConditionsBuilder();
      syncSegmentJsonFromBuilder();
    });

    const valControl = renderConditionValueControl(cond, syncSegmentJsonFromBuilder, `Segment condition ${idx + 1}`);

    const remBtn = el("button", "x", "btn small danger");
    remBtn.type = "button";
    remBtn.addEventListener("click", () => {
      visualSegmentConditions.splice(idx, 1);
      renderSegmentConditionsBuilder();
      syncSegmentJsonFromBuilder();
    });

    cRow.append(attrInput, opSel, valControl, remBtn);
    return cRow;
  });
  box.replaceChildren(...rows);
}

function renderVisualRules(): void {
  const rulesBox = document.getElementById("rules-builder");
  if (!rulesBox) return;

  const availableSegments = Object.keys(currentEnv?.document.segments ?? {});
  const variantKeys = visualFlag.variants.map((v) => v.key.trim()).filter((k) => k.length > 0);

  const cards = visualFlag.rules.map((rule, ruleIdx) => {
    const card = el("div", undefined, "rule-card");

    const topRow = el("div", undefined, "builder-header");
    const modeSelect = document.createElement("select");
    modeSelect.setAttribute("aria-label", `Rule ${ruleIdx + 1} serving mode`);
    const optVar = document.createElement("option");
    optVar.value = "variant";
    optVar.textContent = "Fixed Variant";
    const optRoll = document.createElement("option");
    optRoll.value = "rollout";
    optRoll.textContent = "Percentage Rollout";
    modeSelect.append(optVar, optRoll);
    modeSelect.value = rule.mode;
    modeSelect.addEventListener("change", () => {
      rule.mode = modeSelect.value as "variant" | "rollout";
      if (rule.mode === "rollout" && rule.allocations.length === 0) {
        rule.allocations = variantKeys.map((vk, idx) => ({
          variant: vk,
          percent: idx === 0 ? 50 : 0,
        }));
      }
      renderVisualRules();
      syncJsonPreview();
    });

    const orderBtns = el("div", undefined, "rule-order-btns");
    const upBtn = el("button", "↑", "btn small");
    upBtn.type = "button";
    upBtn.disabled = ruleIdx === 0;
    upBtn.title = "Move rule up";
    upBtn.addEventListener("click", () => {
      const [moved] = visualFlag.rules.splice(ruleIdx, 1);
      visualFlag.rules.splice(ruleIdx - 1, 0, moved);
      renderVisualRules();
      syncJsonPreview();
    });
    const downBtn = el("button", "↓", "btn small");
    downBtn.type = "button";
    downBtn.disabled = ruleIdx === visualFlag.rules.length - 1;
    downBtn.title = "Move rule down";
    downBtn.addEventListener("click", () => {
      const [moved] = visualFlag.rules.splice(ruleIdx, 1);
      visualFlag.rules.splice(ruleIdx + 1, 0, moved);
      renderVisualRules();
      syncJsonPreview();
    });

    const delRuleBtn = el("button", "Delete Rule", "btn small danger");
    delRuleBtn.type = "button";
    delRuleBtn.addEventListener("click", () => {
      visualFlag.rules.splice(ruleIdx, 1);
      renderVisualRules();
      syncJsonPreview();
    });
    orderBtns.append(upBtn, downBtn, delRuleBtn);

    topRow.append(el("span", `Rule #${ruleIdx + 1}`), modeSelect, orderBtns);
    card.append(topRow);

    if (availableSegments.length > 0) {
      const segWrap = el("div", undefined, "segment-chips");
      segWrap.append(el("span", "Segments:"));
      for (const segName of availableSegments) {
        const label = document.createElement("label");
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = rule.segments.includes(segName);
        cb.addEventListener("change", () => {
          if (cb.checked) {
            if (!rule.segments.includes(segName)) rule.segments.push(segName);
          } else {
            rule.segments = rule.segments.filter((s) => s !== segName);
          }
          syncJsonPreview();
        });
        label.append(cb, document.createTextNode(` ${segName}`));
        segWrap.append(label);
      }
      card.append(segWrap);
    }

    const condHeader = el("div", undefined, "builder-header");
    condHeader.append(el("span", "Conditions"));
    const addCondBtn = el("button", "Add Condition", "btn small");
    addCondBtn.type = "button";
    addCondBtn.addEventListener("click", () => {
      rule.conditions.push({ attribute: "plan", operator: "eq", rawValue: "pro" });
      renderVisualRules();
      syncJsonPreview();
    });
    condHeader.append(addCondBtn);
    card.append(condHeader);

    for (let condIdx = 0; condIdx < rule.conditions.length; condIdx += 1) {
      const cond = rule.conditions[condIdx];
      const cRow = el("div", undefined, "cond-row");
      const attrInput = document.createElement("input");
      attrInput.type = "text";
      attrInput.value = cond.attribute;
      attrInput.placeholder = "attribute (e.g. user.plan)";
      attrInput.setAttribute("aria-label", `Rule ${ruleIdx + 1} condition ${condIdx + 1} attribute`);
      attrInput.addEventListener("input", () => {
        cond.attribute = attrInput.value;
        syncJsonPreview();
      });

      const opSel = document.createElement("select");
      opSel.setAttribute("aria-label", `Rule ${ruleIdx + 1} condition ${condIdx + 1} operator`);
      for (const op of ALL_OPERATORS) {
        const opt = document.createElement("option");
        opt.value = op;
        opt.textContent = OPERATOR_LABELS[op];
        opSel.append(opt);
      }
      opSel.value = cond.operator;
      opSel.addEventListener("change", () => {
        cond.operator = opSel.value;
        renderVisualRules();
        syncJsonPreview();
      });

      const valControl = renderConditionValueControl(cond, syncJsonPreview, `Rule ${ruleIdx + 1} condition ${condIdx + 1}`);

      const remCondBtn = el("button", "x", "btn small danger");
      remCondBtn.type = "button";
      remCondBtn.addEventListener("click", () => {
        rule.conditions.splice(condIdx, 1);
        renderVisualRules();
        syncJsonPreview();
      });

      cRow.append(attrInput, opSel, valControl, remCondBtn);
      card.append(cRow);
    }

    if (rule.mode === "variant") {
      const varRow = el("div", undefined, "builder-row");
      const targetSel = document.createElement("select");
      targetSel.setAttribute("aria-label", `Rule ${ruleIdx + 1} served variant`);
      for (const vk of variantKeys) {
        const opt = document.createElement("option");
        opt.value = vk;
        opt.textContent = vk;
        targetSel.append(opt);
      }
      if (!variantKeys.includes(rule.variant) && variantKeys.length > 0) {
        rule.variant = variantKeys[0];
      }
      targetSel.value = rule.variant;
      targetSel.addEventListener("change", () => {
        rule.variant = targetSel.value;
        syncJsonPreview();
      });
      varRow.append(el("span", "Serve Variant"), targetSel);
      card.append(varRow);
    } else {
      const rolloutHeader = el("div", undefined, "rollout-header");
      const rolloutInfo = el("span");
      const evenBtn = el("button", "Distribute Evenly", "btn small");
      evenBtn.type = "button";
      evenBtn.addEventListener("click", () => {
        const count = rule.allocations.length;
        if (count === 0) return;
        const base = Math.floor((100 / count) * 10) / 10;
        let rem = Math.round((100 - base * count) * 10) / 10;
        rule.allocations.forEach((a, i) => {
          a.percent = i === 0 ? Math.round((base + rem) * 10) / 10 : base;
        });
        renderVisualRules();
        syncJsonPreview();
      });
      rolloutHeader.append(rolloutInfo, evenBtn);
      card.append(rolloutHeader);

      const bar = el("div", undefined, "rollout-bar");
      const updateRolloutSummary = () => {
        const nextTotal = Math.round(
          rule.allocations.reduce((sum, a) => sum + a.percent, 0) * 10
        ) / 10;
        const over = nextTotal > 100;
        rolloutInfo.textContent = over
          ? `Allocations total ${nextTotal}% (exceeds 100% max)`
          : `Allocations (total: ${nextTotal}% / 100% max)`;
        rolloutInfo.classList.toggle("rollout-error", over);
        bar.replaceChildren(
          ...rule.allocations
            .filter((a) => a.percent > 0)
            .map((a, idx) => {
              const seg = el("div", undefined, "rollout-segment");
              seg.style.width = `${Math.min(100, a.percent)}%`;
              seg.style.background = ROLLOUT_COLORS[idx % ROLLOUT_COLORS.length];
              seg.title = `${a.variant}: ${a.percent}%`;
              return seg;
            })
        );
      };
      card.append(bar);

      for (const alloc of rule.allocations) {
        const rRow = el("div", undefined, "rollout-row");
        const slider = document.createElement("input");
        slider.type = "range";
        slider.min = "0";
        slider.max = "100";
        slider.step = "0.5";
        slider.value = String(alloc.percent);
        slider.setAttribute("aria-label", `Rule ${ruleIdx + 1} ${alloc.variant} rollout slider`);

        const numInput = document.createElement("input");
        numInput.type = "number";
        numInput.min = "0";
        numInput.max = "100";
        numInput.step = "0.5";
        numInput.value = String(alloc.percent);
        numInput.setAttribute("aria-label", `Rule ${ruleIdx + 1} ${alloc.variant} rollout percentage`);

        const syncVal = (val: number) => {
          const clamped = Number.isFinite(val) ? Math.max(0, Math.min(100, val)) : 0;
          alloc.percent = clamped;
          slider.value = String(clamped);
          numInput.value = String(clamped);
          updateRolloutSummary();
          syncJsonPreview();
        };
        slider.addEventListener("input", () => syncVal(Number(slider.value)));
        numInput.addEventListener("input", () => syncVal(Number(numInput.value)));

        rRow.append(el("span", alloc.variant), slider, numInput);
        card.append(rRow);
      }
      updateRolloutSummary();

      const bucketDetails = el("details", undefined, "bucketing-details");
      bucketDetails.append(el("summary", "Bucketing options (salt, bucketBy)"));
      const bucketGrid = el("div", undefined, "row-2 bucketing-grid");
      const saltLabel = el("label", undefined, "stack");
      saltLabel.append(el("span", "Salt (optional)"));
      const saltInput = document.createElement("input");
      saltInput.type = "text";
      saltInput.value = rule.salt;
      saltInput.placeholder = "defaults to flagKey";
      saltInput.addEventListener("input", () => {
        rule.salt = saltInput.value;
        syncJsonPreview();
      });
      saltLabel.append(saltInput);

      const byLabel = el("label", undefined, "stack");
      byLabel.append(el("span", "Bucket By (optional)"));
      const byInput = document.createElement("input");
      byInput.type = "text";
      byInput.value = rule.bucketBy;
      byInput.placeholder = "defaults to targetingKey";
      byInput.addEventListener("input", () => {
        rule.bucketBy = byInput.value;
        syncJsonPreview();
      });
      byLabel.append(byInput);
      bucketGrid.append(saltLabel, byLabel);
      bucketDetails.append(bucketGrid);
      card.append(bucketDetails);
    }

    return card;
  });

  rulesBox.replaceChildren(...cards);
}

function openFlagDialog(key?: string, existing?: UiFlagDefinition): void {
  editingFlagKey = key ?? null;
  const dialog = document.getElementById("flag-dialog") as HTMLDialogElement;
  const keyInput = document.getElementById("flag-key-input") as HTMLInputElement;
  const typeInput = document.getElementById("flag-type-input") as HTMLSelectElement;
  const stateInput = document.getElementById("flag-state-input") as HTMLSelectElement;
  const archivedInput = document.getElementById("flag-archived-input") as HTMLInputElement | null;

  visualFlag = deserializeVisualFlag(existing);
  keyInput.value = key ?? "";
  keyInput.readOnly = Boolean(key);
  typeInput.value = visualFlag.type;
  stateInput.value = visualFlag.state;
  if (archivedInput) {
    archivedInput.checked = visualFlag.archived;
  }

  const protectedNote = document.getElementById("flag-protected-note");
  const proposeBtn = document.getElementById("flag-propose-cr-btn") as HTMLButtonElement | null;
  const saveBtn = document.getElementById("flag-save-btn") as HTMLButtonElement | null;
  const isProtected = Boolean(currentEnv?.requireApproval);
  if (protectedNote) {
    protectedNote.hidden = !isProtected;
  }
  if (proposeBtn && saveBtn) {
    proposeBtn.classList.toggle("primary", isProtected);
    saveBtn.classList.toggle("primary", !isProtected);
  }

  renderVisualBuilder();
  setDialogError("flag-dialog-error", "");
  dialog.showModal();
}

function summarizeFlagDelta(
  flagKey: string,
  prev: UiFlagDefinition | undefined,
  next: UiFlagDefinition
): string {
  if (!prev) {
    return `+ Added flag "${flagKey}" (${next.type}, ${next.state}, default: ${next.defaultVariant}, rules: ${next.rules?.length ?? 0})`;
  }
  const lines: string[] = [`~ Modified flag "${flagKey}":`];
  if (prev.state !== next.state) {
    lines.push(`  state: ${prev.state} -> ${next.state}`);
  }
  if (prev.defaultVariant !== next.defaultVariant) {
    lines.push(`  defaultVariant: ${prev.defaultVariant} -> ${next.defaultVariant}`);
  }
  const prevRules = prev.rules?.length ?? 0;
  const nextRules = next.rules?.length ?? 0;
  if (prevRules !== nextRules || JSON.stringify(prev.rules ?? []) !== JSON.stringify(next.rules ?? [])) {
    lines.push(`  rules: ${prevRules} -> ${nextRules}`);
  }
  if (JSON.stringify(prev.variants) !== JSON.stringify(next.variants)) {
    lines.push(`  variants updated (${Object.keys(next.variants).join(", ")})`);
  }
  if (lines.length === 1) {
    lines.push("  metadata/prerequisites updated");
  }
  return lines.join("\n");
}

function openProposalDialogFromFlag(): void {
  if (!currentEnv) return;
  try {
    const key = (document.getElementById("flag-key-input") as HTMLInputElement).value.trim();
    const flagKey = editingFlagKey ?? key;
    if (!flagKey) {
      throw new Error("Flag key is required.");
    }
    const nextFlag = serializeVisualFlag(visualFlag);
    const prevFlag = currentEnv.document.flags[flagKey];
    const proposedDoc: UiFlagsDocument = {
      ...currentEnv.document,
      flags: {
        ...currentEnv.document.flags,
        [flagKey]: nextFlag,
      },
    };
    pendingProposal = { flagKey, proposedDoc };

    const diffEl = document.getElementById("proposal-diff-summary");
    if (diffEl) {
      diffEl.textContent = summarizeFlagDelta(flagKey, prevFlag, nextFlag);
    }
    const titleInput = document.getElementById("proposal-title-input") as HTMLInputElement | null;
    if (titleInput) {
      titleInput.value = `${prevFlag ? "Update" : "Add"} ${flagKey}`;
    }
    const modeSel = document.getElementById("proposal-mode-select") as HTMLSelectElement | null;
    if (modeSel) {
      modeSel.value = "cr";
    }
    const atGroup = document.getElementById("proposal-at-group");
    if (atGroup) {
      atGroup.hidden = true;
    }
    setDialogError("proposal-dialog-error", "");
    (document.getElementById("proposal-dialog") as HTMLDialogElement | null)?.showModal();
  } catch (err) {
    setDialogError("flag-dialog-error", err instanceof Error ? err.message : String(err));
  }
}

function openSegmentDialog(key?: string, existing?: UiSegment): void {
  editingSegmentKey = key ?? null;
  const dialog = document.getElementById("segment-dialog") as HTMLDialogElement;
  const keyInput = document.getElementById("segment-key-input") as HTMLInputElement;
  const condInput = document.getElementById("segment-conditions-input") as HTMLTextAreaElement;

  keyInput.value = key ?? "";
  keyInput.readOnly = Boolean(key);
  const initialConds = existing?.conditions ?? [
    { attribute: "plan", operator: "eq", value: "pro" },
  ];
  visualSegmentConditions = initialConds.map((c) => ({
    attribute: c.attribute ?? "",
    operator: c.operator ?? "eq",
    rawValue:
      c.value === undefined
        ? ""
        : Array.isArray(c.value)
          ? c.value.join(", ")
          : typeof c.value === "string"
            ? c.value
            : JSON.stringify(c.value),
  }));
  condInput.value = JSON.stringify(initialConds, null, 2);
  renderSegmentConditionsBuilder();

  setDialogError("segment-dialog-error", "");
  dialog.showModal();
}

function currentAuditFilter(): { actor?: string; action?: string; target?: string } {
  const actor = (document.getElementById("audit-actor-filter") as HTMLInputElement | null)?.value.trim();
  const action = (document.getElementById("audit-action-filter") as HTMLInputElement | null)?.value.trim();
  const target = (document.getElementById("audit-target-filter") as HTMLInputElement | null)?.value.trim();
  return {
    actor: actor || undefined,
    action: action || undefined,
    target: target || undefined,
  };
}

async function loadTelemetryCache(envId: string): Promise<void> {
  try {
    const telemetry = await api.getTelemetry(envId);
    telemetryMap = new Map(telemetry.map((t) => [t.flagKey, t]));
    if (currentEnv && currentEnv.id === envId) {
      renderFlags(currentEnv);
    }
  } catch {
    telemetryMap = new Map();
  }
}

async function loadKeysTab(): Promise<void> {
  if (!currentEnv) return;
  const keys = await api.listKeys(currentEnv.id);
  const keysBody = document.getElementById("keys-tbody");
  if (keysBody) {
    const rows = keys.map((k) => {
      const tr = document.createElement("tr");
      const statusTd = labeledTd("Status");
      statusTd.append(makePill(k.revokedAt ? "Revoked" : "Active", k.revokedAt ? "danger" : "success"));
      const typeTd = labeledTd("Type");
      typeTd.append(makePill(k.type, k.type === "server" ? "info" : "muted"));
      tr.append(
        el("th", k.name),
        typeTd,
        labeledTd("Prefix", `${k.prefix}...`),
        statusTd
      );
      const td = labeledTd("Actions", undefined, "actions-cell");
      if (!k.revokedAt) {
        const revokeBtn = el("button", "Revoke", "btn small danger");
        revokeBtn.type = "button";
        revokeBtn.addEventListener("click", () => {
          askConfirm(
            {
              title: "Revoke API Key",
              message: `Revoke API key "${k.name}"?`,
              confirmLabel: "Revoke",
              tone: "danger",
            },
            async () => {
              await api.revokeKey(currentEnv!.id, k.id);
              await loadKeysTab();
              setStatus(`Revoked API key "${k.name}".`);
            }
          );
        });
        td.append(revokeBtn);
      }
      tr.append(td);
      return tr;
    });
    if (rows.length === 0) {
      rows.push(renderEmptyRow(5, "No API keys yet", "Create a server or client key to connect SDKs to this environment."));
    }
    keysBody.replaceChildren(...rows);
  }
}

async function loadAuditTab(): Promise<void> {
  if (!currentEnv) return;
  const audit = await api.listAudit(currentEnv.id, currentAuditFilter());
  const auditBody = document.getElementById("audit-tbody");
  if (auditBody) {
    const rows = audit.map((entry) => {
      const tr = document.createElement("tr");
      const tsTd = labeledTd("Timestamp");
      tsTd.append(formatRelativeTime(entry.createdAt));
      const detailTd = labeledTd("Details");
      const detailKeys = Object.keys(entry.details ?? {});
      if (detailKeys.length === 0) {
        detailTd.append(el("span", "-", "usage-muted"));
      } else {
        const det = el("details", undefined, "audit-details");
        det.append(
          el("summary", `${detailKeys.length} field(s)`),
          el("pre", JSON.stringify(entry.details, null, 2))
        );
        detailTd.append(det);
      }
      tr.append(
        tsTd,
        labeledTd("Actor", entry.actor),
        labeledTd("Action", entry.action),
        labeledTd("Target", entry.target),
        detailTd
      );
      return tr;
    });
    if (rows.length === 0) {
      rows.push(renderEmptyRow(5, "No audit events found", "Changes made in this environment appear here with hash-chain verification."));
    }
    auditBody.replaceChildren(...rows);
  }
}

async function loadKeysAndAudit(): Promise<void> {
  if (!currentEnv) return;
  invalidateTabCache();
  await ensureTabLoaded(activeTab, true);
}

async function ensureTabLoaded(tab: string, force = false): Promise<void> {
  if (!currentEnv) return;
  const key = `${currentEnv.id}:${currentEnv.revision}`;
  if (loadedEnvRevisionKey !== key) {
    loadedTabs.clear();
    loadedEnvRevisionKey = key;
  }
  if (!force && loadedTabs.has(tab)) {
    return;
  }
  try {
    if (tab === "keys") {
      await loadKeysTab();
      loadedTabs.add("keys");
    } else if (tab === "audit") {
      await loadAuditTab();
      loadedTabs.add("audit");
    } else if (tab === "governance") {
      await loadGovernance();
      loadedTabs.add("governance");
    }
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), true);
  }
}

async function loadGovernance(): Promise<void> {
  if (!currentEnv) return;
  const envId = currentEnv.id;

  const protectToggle = document.getElementById("env-require-approval-toggle") as HTMLInputElement | null;
  if (protectToggle) {
    protectToggle.checked = Boolean(currentEnv.requireApproval);
  }

  const promoteSelect = document.getElementById("promote-target-select") as HTMLSelectElement | null;
  if (promoteSelect) {
    const prevTarget = promoteSelect.value;
    const candidates = projectEnvs.filter((e) => e.id !== envId);
    promoteSelect.replaceChildren(
      ...candidates.map((e) => {
        const opt = document.createElement("option");
        opt.value = e.id;
        opt.textContent = `${e.name} (${e.key})`;
        return opt;
      })
    );
    if (prevTarget && candidates.some((e) => e.id === prevTarget)) {
      promoteSelect.value = prevTarget;
    }
  }

  const [crs, revisions, telemetry, schedules, webhooks] = await Promise.all([
    api.listChangeRequests(envId),
    api.listRevisions(envId),
    api.getTelemetry(envId),
    api.listSchedules(envId),
    api.listWebhooks(envId),
  ]);
  telemetryMap = new Map(telemetry.map((t) => [t.flagKey, t]));
  if (currentEnv && currentEnv.id === envId) {
    renderFlags(currentEnv);
  }

  const crBody = document.getElementById("cr-tbody");
  if (crBody) {
    const rows = crs.map((cr) => {
      const tr = document.createElement("tr");
      const diffText = `+${cr.diff.addedFlags.length} ~${cr.diff.modifiedFlags.length} -${cr.diff.removedFlags.length} flags`;
      const statusTd = labeledTd("Status");
      statusTd.append(
        makePill(
          cr.status,
          cr.status === "approved" ? "success" : cr.status === "rejected" ? "danger" : "warning"
        )
      );
      tr.append(
        el("th", cr.title),
        labeledTd("Diff", diffText),
        statusTd,
        labeledTd("Author", cr.createdBy)
      );
      const td = labeledTd("Actions", undefined, "actions-cell");
      if (cr.status === "open") {
        const approveBtn = el("button", "Approve", "btn small primary");
        approveBtn.type = "button";
        approveBtn.addEventListener("click", () => {
          void (async () => {
            try {
              const res = await api.reviewChangeRequest(envId, cr.id, "approve");
              if (res.environment) {
                currentEnv = res.environment;
                renderEnvironment(currentEnv);
              }
              await loadKeysAndAudit();
              setStatus(`Approved change request "${cr.title}".`);
            } catch (err) {
              setStatus(err instanceof Error ? err.message : String(err), true);
            }
          })();
        });
        const rejectBtn = el("button", "Reject", "btn small danger");
        rejectBtn.type = "button";
        rejectBtn.addEventListener("click", () => {
          void (async () => {
            try {
              await api.reviewChangeRequest(envId, cr.id, "reject");
              await loadKeysAndAudit();
              setStatus(`Rejected change request "${cr.title}".`);
            } catch (err) {
              setStatus(err instanceof Error ? err.message : String(err), true);
            }
          })();
        });
        td.append(approveBtn, rejectBtn);
      }
      tr.append(td);
      return tr;
    });
    if (rows.length === 0) {
      rows.push(renderEmptyRow(5, "No change requests", "Propose a flag update from the Flag Editor or JSON Sync to start a review."));
    }
    crBody.replaceChildren(...rows);
  }

  const revBody = document.getElementById("revisions-tbody");
  if (revBody) {
    const rows = revisions.map((rev) => {
      const tr = document.createElement("tr");
      const isCurrent = currentEnv?.revision === rev.revision;
      const tsTd = labeledTd("Timestamp");
      tsTd.append(formatRelativeTime(rev.createdAt));
      tr.append(
        el("th", isCurrent ? `${rev.revision} (current)` : rev.revision),
        labeledTd("Actor", rev.actor),
        tsTd
      );
      const td = labeledTd("Actions", undefined, "actions-cell");
      if (!isCurrent) {
        const rbBtn = el("button", "Rollback", "btn small");
        rbBtn.type = "button";
        rbBtn.addEventListener("click", () => {
          askConfirm(
            {
              title: "Rollback Environment",
              message: `Rollback environment to revision "${rev.revision}"?`,
              confirmLabel: "Rollback",
              tone: "danger",
            },
            async () => {
              currentEnv = await api.rollback(envId, rev.revision);
              renderEnvironment(currentEnv);
              await loadKeysAndAudit();
              setStatus(`Rolled back to revision "${rev.revision}".`);
            }
          );
        });
        td.append(rbBtn);
      }
      tr.append(td);
      return tr;
    });
    if (rows.length === 0) {
      rows.push(renderEmptyRow(4, "No revisions recorded yet", "Snapshots are saved automatically on every environment change."));
    }
    revBody.replaceChildren(...rows);
  }

  const telBody = document.getElementById("telemetry-tbody");
  if (telBody) {
    const rows = telemetry.map((item) => {
      const tr = document.createElement("tr");
      const lastTd = labeledTd("Last Evaluated");
      lastTd.append(formatRelativeTime(item.lastEvaluatedAt));
      const statusTd = labeledTd("Status");
      statusTd.append(makePill(item.stale ? "STALE" : "ACTIVE", item.stale ? "warning" : "success"));
      tr.append(
        el("th", item.flagKey),
        labeledTd("Evaluations", String(item.totalEvaluations)),
        labeledTd("Variants", JSON.stringify(item.variants)),
        lastTd,
        statusTd
      );
      return tr;
    });
    if (rows.length === 0) {
      rows.push(renderEmptyRow(5, "No telemetry received yet", "Enable SDK telemetry batching or evaluate flags to track usage and stale flags."));
    }
    telBody.replaceChildren(...rows);
  }

  const schedBody = document.getElementById("schedules-tbody");
  if (schedBody) {
    const rows = schedules.map((s) => {
      const tr = document.createElement("tr");
      const atTd = labeledTd("Execute At");
      atTd.append(formatRelativeTime(s.executeAt));
      const statusTd = labeledTd("Status");
      statusTd.append(
        makePill(
          s.status,
          s.status === "executed"
            ? "success"
            : s.status === "failed"
              ? "danger"
              : s.status === "pending"
                ? "info"
                : "muted"
        )
      );
      tr.append(
        el("th", s.title),
        atTd,
        statusTd,
        labeledTd("Author", s.createdBy)
      );
      const td = labeledTd("Actions", undefined, "actions-cell");
      if (s.status === "pending") {
        const cancelBtn = el("button", "Cancel", "btn small danger");
        cancelBtn.type = "button";
        cancelBtn.addEventListener("click", () => {
          void (async () => {
            try {
              await api.cancelSchedule(envId, s.id);
              await loadKeysAndAudit();
              setStatus(`Cancelled scheduled change "${s.title}".`);
            } catch (err) {
              setStatus(err instanceof Error ? err.message : String(err), true);
            }
          })();
        });
        td.append(cancelBtn);
      }
      tr.append(td);
      return tr;
    });
    if (rows.length === 0) {
      rows.push(renderEmptyRow(5, "No scheduled changes", "Schedule a future flag update from the Flag Editor or the form above."));
    }
    schedBody.replaceChildren(...rows);
  }

  const whBody = document.getElementById("webhooks-tbody");
  if (whBody) {
    const rows = webhooks.map((wh) => {
      const tr = document.createElement("tr");
      tr.append(
        el("th", wh.name),
        labeledTd("URL", wh.url),
        labeledTd("Events", wh.events.join(", "))
      );
      const td = labeledTd("Actions", undefined, "actions-cell");
      const testBtn = el("button", "Test", "btn small");
      testBtn.type = "button";
      testBtn.addEventListener("click", () => {
        void (async () => {
          try {
            const delivery = await api.testWebhook(envId, wh.id);
            setStatus(
              delivery.success
                ? `Webhook "${wh.name}" test succeeded (${delivery.statusCode}).`
                : `Webhook "${wh.name}" test failed (${delivery.error ?? delivery.statusCode}).`,
              !delivery.success
            );
          } catch (err) {
            setStatus(err instanceof Error ? err.message : String(err), true);
          }
        })();
      });
      const delBtn = el("button", "Delete", "btn small danger");
      delBtn.type = "button";
      delBtn.addEventListener("click", () => {
        askConfirm(
          {
            title: "Confirm Deletion",
            message: `Delete webhook "${wh.name}"?`,
            confirmLabel: "Delete",
            tone: "danger",
          },
          async () => {
            await api.deleteWebhook(envId, wh.id);
            await loadKeysAndAudit();
            setStatus(`Deleted webhook "${wh.name}".`);
          }
        );
      });
      td.append(testBtn, delBtn);
      tr.append(td);
      return tr;
    });
    if (rows.length === 0) {
      rows.push(renderEmptyRow(4, "No webhooks configured", "Add a signed webhook endpoint to receive real-time flag change notifications."));
    }
    whBody.replaceChildren(...rows);
  }
}

async function updateWhoamiBadge(): Promise<void> {
  const actorInfo = document.getElementById("auth-actor-info");
  try {
    const who = await api.whoami({
      projectId: currentEnv?.projectId,
      environmentId: currentEnv?.id,
    });
    currentRole = who.role;
    applyRbacUi(currentRole);
    const roleBadge = document.getElementById("role-badge");
    if (roleBadge) roleBadge.textContent = `role: ${who.role}`;
    if (actorInfo) {
      actorInfo.textContent = `Role: ${who.role} | Actor: ${who.actor ?? "unknown"} | Mode: ${who.authMode ?? "unknown"}`;
    }
  } catch {
    currentRole = "unauthorized";
    applyRbacUi(currentRole);
    const roleBadge = document.getElementById("role-badge");
    if (roleBadge) roleBadge.textContent = "role: unauthorized";
    if (actorInfo) {
      actorInfo.textContent = "Unauthorized. Apply a valid Bearer token or sign in with SSO.";
    }
  }
}

async function selectEnvironment(envId: string): Promise<void> {
  currentEnv = await api.getEnvironment(envId);
  invalidateTabCache();
  renderEnvironment(currentEnv);
  await Promise.all([updateWhoamiBadge(), loadTelemetryCache(envId)]);
  await ensureTabLoaded(activeTab);
}

async function initSsoAuth(): Promise<void> {
  try {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const state = params.get("state");
    ssoAuthConfig = await api.getAuthConfig();

    if (
      code &&
      state &&
      state === sessionStorage.getItem("pallattu_pkce_state") &&
      ssoAuthConfig.ssoEnabled &&
      ssoAuthConfig.tokenEndpoint &&
      ssoAuthConfig.clientId
    ) {
      const verifier = sessionStorage.getItem("pallattu_pkce_verifier") ?? "";
      const redirectUri = `${window.location.origin}${window.location.pathname}`;
      const res = await fetch(ssoAuthConfig.tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: ssoAuthConfig.clientId,
          code_verifier: verifier,
        }).toString(),
      });
      if (res.ok) {
        const tokenPayload = (await res.json()) as { id_token?: string; access_token?: string };
        const token = tokenPayload.id_token ?? tokenPayload.access_token ?? "";
        if (token) {
          sessionStorage.setItem("pallattu_admin_token", token);
          const tokenInput = document.getElementById("admin-token-input") as HTMLInputElement | null;
          if (tokenInput) tokenInput.value = token;
          api.setToken(token);
        }
      }
      sessionStorage.removeItem("pallattu_pkce_state");
      sessionStorage.removeItem("pallattu_pkce_verifier");
      window.history.replaceState({}, document.title, redirectUri);
    }
  } catch {
    // Non-fatal if SSO discovery fails
  }
  updateSsoButtons();
}

function updateSsoButtons(): void {
  const loginBtn = document.getElementById("sso-login-btn") as HTMLButtonElement | null;
  const logoutBtn = document.getElementById("sso-logout-btn") as HTMLButtonElement | null;
  const hasToken = Boolean(sessionStorage.getItem("pallattu_admin_token"));
  if (loginBtn) {
    loginBtn.hidden = !ssoAuthConfig.ssoEnabled || hasToken;
  }
  if (logoutBtn) {
    logoutBtn.hidden = !ssoAuthConfig.ssoEnabled || !hasToken;
  }
}

async function refreshAll(preferredProjectId?: string, preferredEnvId?: string): Promise<void> {
  try {
    await updateWhoamiBadge();

    const projects = await api.listProjects();
    const projectSelect = document.getElementById("project-select") as HTMLSelectElement;
    const prevProjectId = preferredProjectId ?? projectSelect.value;
    projectSelect.replaceChildren(
      ...projects.map((p) => {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = p.name;
        return opt;
      })
    );
    if (prevProjectId && projects.some((p) => p.id === prevProjectId)) {
      projectSelect.value = prevProjectId;
    }

    if (projects.length === 0) {
      currentEnv = null;
      setStatus("No projects found.");
      return;
    }

    const envs = await api.listEnvironments(projectSelect.value);
    projectEnvs = envs;
    const envSelect = document.getElementById("env-select") as HTMLSelectElement;
    const prevEnvId = preferredEnvId ?? envSelect.value;
    envSelect.replaceChildren(
      ...envs.map((e) => {
        const opt = document.createElement("option");
        opt.value = e.id;
        opt.textContent = `${e.name} (${e.key})`;
        return opt;
      })
    );
    if (prevEnvId && envs.some((e) => e.id === prevEnvId)) {
      envSelect.value = prevEnvId;
    }
    if (envs.length > 0) {
      await selectEnvironment(envSelect.value);
      setStatus(`Loaded ${currentEnv?.name ?? "environment"}.`);
    } else {
      currentEnv = null;
      setStatus("No environments in this project yet. Click + to create one.");
    }
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), true);
  }
}

function wireEvents(): void {
  installLightDismissFallback();
  setupThemeToggle();

  const tokenInput = document.getElementById("admin-token-input") as HTMLInputElement;
  const savedToken = sessionStorage.getItem("pallattu_admin_token") ?? "";
  tokenInput.value = savedToken;
  api.setToken(savedToken);
  const applyToken = (val: string) => {
    sessionStorage.setItem("pallattu_admin_token", val);
    api.setToken(val);
    updateSsoButtons();
    void refreshAll();
  };
  tokenInput.addEventListener("change", () => applyToken(tokenInput.value));
  document.getElementById("auth-dialog-btn")?.addEventListener("click", () => {
    (document.getElementById("auth-dialog") as HTMLDialogElement | null)?.showModal();
  });
  document.getElementById("auth-save-token-btn")?.addEventListener("click", () => {
    applyToken(tokenInput.value);
    (document.getElementById("auth-dialog") as HTMLDialogElement | null)?.close();
    setStatus("Updated authentication token.");
  });
  document.getElementById("auth-clear-token-btn")?.addEventListener("click", () => {
    tokenInput.value = "";
    applyToken("");
    setStatus("Cleared authentication token.");
  });

  document.getElementById("new-key-copy-btn")?.addEventListener("click", (e) => {
    const val = document.getElementById("new-key-secret-value")?.textContent ?? "";
    if (val) copyText(val, e.currentTarget as HTMLButtonElement);
  });
  document.getElementById("webhook-secret-copy-btn")?.addEventListener("click", (e) => {
    const val = document.getElementById("webhook-secret-value")?.textContent ?? "";
    if (val) copyText(val, e.currentTarget as HTMLButtonElement);
  });

  document.getElementById("flag-search-input")?.addEventListener("input", () => {
    if (currentEnv) renderFlags(currentEnv);
  });
  document.getElementById("flag-state-filter")?.addEventListener("change", () => {
    if (currentEnv) renderFlags(currentEnv);
  });

  document.getElementById("refresh-btn")?.addEventListener("click", () => {
    void refreshAll();
  });

  document.getElementById("project-select")?.addEventListener("change", () => {
    void refreshAll();
  });

  document.getElementById("env-select")?.addEventListener("change", (e) => {
    const target = e.target as HTMLSelectElement;
    void selectEnvironment(target.value);
  });

  const tabButtons = Array.from(document.querySelectorAll<HTMLButtonElement>(".tab-btn"));
  const activateTab = (tabBtn: HTMLButtonElement, focus = false) => {
    const tab = tabBtn.dataset.tab ?? "flags";
    activeTab = tab;
    for (const b of tabButtons) {
      const active = b.dataset.tab === tab;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", String(active));
      b.tabIndex = active ? 0 : -1;
    }
    for (const panel of document.querySelectorAll<HTMLElement>(".panel")) {
      panel.hidden = panel.id !== `panel-${tab}`;
    }
    tabBtn.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (focus) tabBtn.focus();
    void ensureTabLoaded(tab);
  };
  tabButtons.forEach((tabBtn, idx) => {
    tabBtn.addEventListener("click", () => activateTab(tabBtn));
    tabBtn.addEventListener("keydown", (event) => {
      let nextIdx = idx;
      if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabButtons.length;
      else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
      else if (event.key === "Home") nextIdx = 0;
      else if (event.key === "End") nextIdx = tabButtons.length - 1;
      else return;
      event.preventDefault();
      activateTab(tabButtons[nextIdx], true);
    });
  });

  document.getElementById("new-flag-btn")?.addEventListener("click", () => openFlagDialog());
  document.getElementById("new-segment-btn")?.addEventListener("click", () => openSegmentDialog());

  for (const cancelBtn of document.querySelectorAll<HTMLButtonElement>("[data-dialog-cancel]")) {
    cancelBtn.addEventListener("click", () => {
      const targetId = cancelBtn.dataset.dialogCancel;
      if (!targetId) return;
      const dlg = document.getElementById(targetId) as HTMLDialogElement | null;
      dlg?.close("cancel");
    });
  }

  const projectDialog = document.getElementById("project-dialog") as HTMLDialogElement | null;
  const projectForm = document.getElementById("project-form") as HTMLFormElement | null;
  document.getElementById("new-project-btn")?.addEventListener("click", () => {
    projectForm?.reset();
    setDialogError("project-dialog-error", "");
    projectDialog?.showModal();
  });
  projectForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!projectDialog) return;
    const submitBtn = projectForm.querySelector<HTMLButtonElement>('button[type="submit"][value="save"]');
    const origLabel = submitBtn?.textContent ?? "Create Project";
    void (async () => {
      setDialogError("project-dialog-error", "");
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Saving...";
      }
      try {
        const name = (document.getElementById("project-name-input") as HTMLInputElement).value.trim();
        const idRaw = (document.getElementById("project-id-input") as HTMLInputElement).value.trim();
        const description = (
          document.getElementById("project-desc-input") as HTMLInputElement
        ).value.trim();
        const createDefaults = (
          document.getElementById("project-default-envs-input") as HTMLInputElement
        ).checked;
        if (!name) {
          throw new Error("Project name is required.");
        }

        const project = await api.createProject({
          ...(idRaw ? { id: idRaw } : {}),
          name,
          ...(description ? { description } : {}),
        });
        let preferredEnvId: string | undefined;
        if (createDefaults) {
          const dev = await api.createEnvironment(project.id, {
            id: `${project.id}-dev`,
            key: "development",
            name: "Development",
          });
          await api.createEnvironment(project.id, {
            id: `${project.id}-prod`,
            key: "production",
            name: "Production",
          });
          preferredEnvId = dev.id;
        }
        projectDialog.close("save");
        await refreshAll(project.id, preferredEnvId);
        setStatus(`Created project "${project.name}".`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setDialogError("project-dialog-error", msg);
        setStatus(msg, true);
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = origLabel;
        }
      }
    })();
  });

  const envDialog = document.getElementById("env-dialog") as HTMLDialogElement | null;
  const envForm = document.getElementById("env-form") as HTMLFormElement | null;
  document.getElementById("new-env-btn")?.addEventListener("click", () => {
    envForm?.reset();
    setDialogError("env-dialog-error", "");
    envDialog?.showModal();
  });
  envForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!envDialog) return;
    const projectId = (document.getElementById("project-select") as HTMLSelectElement).value;
    if (!projectId) {
      setDialogError("env-dialog-error", "Select a project first.");
      return;
    }
    const submitBtn = envForm.querySelector<HTMLButtonElement>('button[type="submit"][value="save"]');
    const origLabel = submitBtn?.textContent ?? "Create Environment";
    void (async () => {
      setDialogError("env-dialog-error", "");
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Saving...";
      }
      try {
        const name = (document.getElementById("env-name-input") as HTMLInputElement).value.trim();
        const key = (document.getElementById("env-key-input") as HTMLInputElement).value.trim();
        if (!name || !key) {
          throw new Error("Environment name and key are required.");
        }
        const created = await api.createEnvironment(projectId, { key, name });
        envDialog.close("save");
        await refreshAll(projectId, created.id);
        setStatus(`Created environment "${created.name}".`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setDialogError("env-dialog-error", msg);
        setStatus(msg, true);
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = origLabel;
        }
      }
    })();
  });

  document.getElementById("flag-type-input")?.addEventListener("change", (e) => {
    visualFlag.type = (e.target as HTMLSelectElement).value as UiFlagDefinition["type"];
    renderVisualBuilder();
  });
  document.getElementById("flag-state-input")?.addEventListener("change", (e) => {
    visualFlag.state = (e.target as HTMLSelectElement).value as UiFlagDefinition["state"];
    syncJsonPreview();
  });
  document.getElementById("flag-default-input")?.addEventListener("change", (e) => {
    visualFlag.defaultVariant = (e.target as HTMLSelectElement).value;
    syncJsonPreview();
  });
  document.getElementById("flag-disabled-input")?.addEventListener("change", (e) => {
    visualFlag.disabledVariant = (e.target as HTMLSelectElement).value;
    syncJsonPreview();
  });
  document.getElementById("add-variant-btn")?.addEventListener("click", () => {
    visualFlag.variants.push({
      key: `variant-${visualFlag.variants.length + 1}`,
      rawValue: visualFlag.type === "boolean" ? "false" : visualFlag.type === "number" ? "0" : "value",
    });
    renderVisualBuilder();
  });
  document.getElementById("add-rule-btn")?.addEventListener("click", () => {
    const firstVar = visualFlag.variants[0]?.key ?? "";
    visualFlag.rules.push({
      id: "",
      segments: [],
      conditions: [{ attribute: "plan", operator: "eq", rawValue: "pro" }],
      mode: "variant",
      variant: firstVar,
      salt: "",
      bucketBy: "",
      allocations: visualFlag.variants.map((v, i) => ({
        variant: v.key,
        percent: i === 0 ? 50 : 0,
      })),
    });
    renderVisualRules();
    syncJsonPreview();
  });

  document.getElementById("add-segment-cond-btn")?.addEventListener("click", () => {
    visualSegmentConditions.push({ attribute: "plan", operator: "eq", rawValue: "pro" });
    renderSegmentConditionsBuilder();
    syncSegmentJsonFromBuilder();
  });

  document.getElementById("segment-conditions-input")?.addEventListener("input", () => {
    try {
      const parsed = JSON.parse(
        (document.getElementById("segment-conditions-input") as HTMLTextAreaElement).value
      ) as UiSegment["conditions"];
      if (Array.isArray(parsed)) {
        visualSegmentConditions = parsed.map((c) => ({
          attribute: c.attribute ?? "",
          operator: c.operator ?? "eq",
          rawValue:
            c.value === undefined
              ? ""
              : Array.isArray(c.value)
                ? c.value.join(", ")
                : typeof c.value === "string"
                  ? c.value
                  : JSON.stringify(c.value),
        }));
        renderSegmentConditionsBuilder();
      }
    } catch {
      // Wait for valid JSON before updating visual rows
    }
  });

  document.getElementById("schedule-at-local")?.addEventListener("change", (e) => {
    const val = (e.currentTarget as HTMLInputElement).value;
    if (!val) return;
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) {
      const isoInput = document.getElementById("schedule-at-input") as HTMLInputElement | null;
      if (isoInput) isoInput.value = d.toISOString();
    }
  });

  document.getElementById("add-prereq-btn")?.addEventListener("click", () => {
    visualFlag.prerequisites.push({ flagKey: "", variant: "on" });
    renderVisualPrerequisites();
    syncJsonPreview();
  });

  document.getElementById("flag-archived-input")?.addEventListener("change", (e) => {
    visualFlag.archived = (e.currentTarget as HTMLInputElement).checked;
    syncJsonPreview();
  });

  document.getElementById("show-archived-toggle")?.addEventListener("change", () => {
    if (currentEnv) {
      renderFlags(currentEnv);
    }
  });

  document.getElementById("sso-login-btn")?.addEventListener("click", () => {
    if (!ssoAuthConfig.ssoEnabled || !ssoAuthConfig.authorizationEndpoint || !ssoAuthConfig.clientId) {
      return;
    }
    void (async () => {
      const verifier = generatePkceVerifier();
      const challenge = await derivePkceChallenge(verifier);
      const state = generatePkceVerifier(16);
      sessionStorage.setItem("pallattu_pkce_verifier", verifier);
      sessionStorage.setItem("pallattu_pkce_state", state);
      const redirectUri = `${window.location.origin}${window.location.pathname}`;
      const authUrl = new URL(ssoAuthConfig.authorizationEndpoint!);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", ssoAuthConfig.clientId!);
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("scope", ssoAuthConfig.scopes ?? "openid profile email");
      authUrl.searchParams.set("state", state);
      authUrl.searchParams.set("code_challenge", challenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      window.location.assign(authUrl.toString());
    })();
  });

  document.getElementById("sso-logout-btn")?.addEventListener("click", () => {
    sessionStorage.removeItem("pallattu_admin_token");
    const tokenInput = document.getElementById("admin-token-input") as HTMLInputElement | null;
    if (tokenInput) tokenInput.value = "";
    api.setToken("");
    updateSsoButtons();
    void refreshAll();
  });

  document.getElementById("flag-propose-cr-btn")?.addEventListener("click", () => {
    openProposalDialogFromFlag();
  });

  document.getElementById("proposal-mode-select")?.addEventListener("change", (e) => {
    const mode = (e.currentTarget as HTMLSelectElement).value;
    const atGroup = document.getElementById("proposal-at-group");
    const atInput = document.getElementById("proposal-at-input") as HTMLInputElement | null;
    if (atGroup) atGroup.hidden = mode !== "schedule";
    if (atInput) atInput.required = mode === "schedule";
  });

  const proposalDialog = document.getElementById("proposal-dialog") as HTMLDialogElement | null;
  const proposalForm = document.getElementById("proposal-form") as HTMLFormElement | null;
  proposalForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!currentEnv || !pendingProposal || !proposalDialog) return;
    const submitBtn = document.getElementById("proposal-submit-btn") as HTMLButtonElement | null;
    void withBusy(submitBtn, "Submitting...", async () => {
      setDialogError("proposal-dialog-error", "");
      try {
        const mode = (document.getElementById("proposal-mode-select") as HTMLSelectElement).value;
        const title = (document.getElementById("proposal-title-input") as HTMLInputElement).value.trim();
        if (!title) throw new Error("Title is required.");
        if (mode === "schedule") {
          const executeAt = (document.getElementById("proposal-at-input") as HTMLInputElement).value.trim();
          if (!executeAt) throw new Error("Execute timestamp is required.");
          await api.createSchedule(currentEnv!.id, title, executeAt, pendingProposal!.proposedDoc);
          setStatus(`Scheduled change "${title}" for ${executeAt}.`);
        } else {
          await api.createChangeRequest(currentEnv!.id, title, pendingProposal!.proposedDoc);
          setStatus(`Submitted change request "${title}".`);
        }
        proposalDialog.close("save");
        (document.getElementById("flag-dialog") as HTMLDialogElement | null)?.close("cancel");
        pendingProposal = null;
        await loadKeysAndAudit();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setDialogError("proposal-dialog-error", msg);
        setStatus(msg, true);
      }
    });
  });

  const flagDialog = document.getElementById("flag-dialog") as HTMLDialogElement;
  const flagForm = document.getElementById("flag-form") as HTMLFormElement;
  flagForm.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!currentEnv) return;
    const submitBtn = flagForm.querySelector<HTMLButtonElement>('button[type="submit"][value="save"]');
    const origLabel = submitBtn?.textContent ?? "Save Flag";
    void (async () => {
      setDialogError("flag-dialog-error", "");
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Saving...";
      }
      try {
        const key = (document.getElementById("flag-key-input") as HTMLInputElement).value.trim();
        if (!key) {
          throw new Error("Flag key is required.");
        }
        const flag = serializeVisualFlag(visualFlag);
        const savedKey = editingFlagKey ?? key;
        currentEnv = await api.upsertFlag(currentEnv.id, savedKey, flag);
        flagDialog.close("save");
        renderEnvironment(currentEnv);
        await loadKeysAndAudit();
        setStatus(`Saved flag "${savedKey}".`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setDialogError("flag-dialog-error", msg);
        setStatus(msg, true);
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = origLabel;
        }
      }
    })();
  });

  const segmentDialog = document.getElementById("segment-dialog") as HTMLDialogElement;
  const segmentForm = document.getElementById("segment-form") as HTMLFormElement;
  segmentForm.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!currentEnv) return;
    const submitBtn = segmentForm.querySelector<HTMLButtonElement>('button[type="submit"][value="save"]');
    const origLabel = submitBtn?.textContent ?? "Save Segment";
    void (async () => {
      setDialogError("segment-dialog-error", "");
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Saving...";
      }
      try {
        const key = (document.getElementById("segment-key-input") as HTMLInputElement).value.trim();
        if (!key) {
          throw new Error("Segment key is required.");
        }
        const conditions = JSON.parse(
          (document.getElementById("segment-conditions-input") as HTMLTextAreaElement).value
        ) as UiSegment["conditions"];
        const savedKey = editingSegmentKey ?? key;
        currentEnv = await api.upsertSegment(currentEnv.id, savedKey, {
          conditions,
        });
        segmentDialog.close("save");
        renderEnvironment(currentEnv);
        await loadKeysAndAudit();
        setStatus(`Saved segment "${savedKey}".`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setDialogError("segment-dialog-error", msg);
        setStatus(msg, true);
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = origLabel;
        }
      }
    })();
  });

  const confirmDialog = document.getElementById("confirm-dialog") as HTMLDialogElement;
  confirmDialog.addEventListener("close", () => {
    const action = confirmDialog.returnValue;
    confirmDialog.returnValue = "";
    const fn = pendingDelete;
    pendingDelete = null;
    if (action === "confirm" && fn) {
      void fn().catch((err) =>
        setStatus(err instanceof Error ? err.message : String(err), true)
      );
    }
  });

  document.getElementById("run-eval-btn")?.addEventListener("click", () => {
    if (!currentEnv) return;
    void (async () => {
      try {
        const ctx = JSON.parse(
          (document.getElementById("eval-context-input") as HTMLTextAreaElement).value
        ) as Record<string, unknown>;
        const results = await api.evaluateAll(currentEnv!.id, ctx);
        const tbody = document.getElementById("eval-tbody");
        if (tbody) {
          const rows = Object.values(results).map((r) => {
            const tr = document.createElement("tr");
            tr.append(
              el("th", r.flagKey),
              labeledTd("Value", JSON.stringify(r.value)),
              labeledTd("Variant", r.variant ?? "-"),
              labeledTd("Reason", r.reason)
            );
            return tr;
          });
          if (rows.length === 0) {
            rows.push(renderEmptyRow(4, "No flags to evaluate", "Create a flag in this environment first."));
          }
          tbody.replaceChildren(...rows);
        }
        setStatus("Evaluated all flags.");
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });

  document.getElementById("create-key-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!currentEnv) return;
    const btn = (e.currentTarget as HTMLFormElement).querySelector<HTMLButtonElement>('button[type="submit"]');
    void withBusy(btn, "Creating...", async () => {
      try {
        const name = (document.getElementById("key-name-input") as HTMLInputElement).value.trim();
        const type = (document.getElementById("key-type-select") as HTMLSelectElement)
          .value as "server" | "client";
        const created = await api.createKey(currentEnv!.id, name, type);
        const box = document.getElementById("new-key-secret");
        const valEl = document.getElementById("new-key-secret-value");
        if (box && valEl && created.secret) {
          valEl.textContent = created.secret;
          box.hidden = false;
        }
        (document.getElementById("key-name-input") as HTMLInputElement).value = "";
        await loadKeysTab();
        setStatus(`Created ${type} key "${name}".`);
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err), true);
      }
    });
  });

  document.getElementById("create-cr-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!currentEnv) return;
    const btn = (e.currentTarget as HTMLFormElement).querySelector<HTMLButtonElement>('button[type="submit"]');
    void withBusy(btn, "Submitting...", async () => {
      try {
        const titleInput = document.getElementById("cr-title-input") as HTMLInputElement;
        const jsonEditor = document.getElementById("doc-json-editor") as HTMLTextAreaElement;
        const proposed = JSON.parse(jsonEditor.value);
        const cr = await api.createChangeRequest(currentEnv!.id, titleInput.value.trim(), proposed);
        titleInput.value = "";
        await loadKeysAndAudit();
        setStatus(`Submitted change request "${cr.title}".`);
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err), true);
      }
    });
  });

  document.getElementById("env-require-approval-toggle")?.addEventListener("change", (e) => {
    if (!currentEnv) return;
    const checked = (e.currentTarget as HTMLInputElement).checked;
    void (async () => {
      try {
        currentEnv = await api.updateEnvironmentSettings(currentEnv!.id, checked);
        await refreshAll();
        setStatus(
          checked
            ? `Enabled change request protection for "${currentEnv.name}".`
            : `Disabled change request protection for "${currentEnv.name}".`
        );
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });

  document.getElementById("promote-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!currentEnv) return;
    const targetId = (document.getElementById("promote-target-select") as HTMLSelectElement).value;
    if (!targetId) return;
    const btn = (e.currentTarget as HTMLFormElement).querySelector<HTMLButtonElement>('button[type="submit"]');
    void withBusy(btn, "Promoting...", async () => {
      try {
        const res = await api.promoteEnvironment(currentEnv!.id, targetId);
        await loadKeysAndAudit();
        setStatus(
          res.mode === "change_request"
            ? "Created promotion change request in protected target environment."
            : "Promoted flags to target environment."
        );
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err), true);
      }
    });
  });

  document.getElementById("create-schedule-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!currentEnv) return;
    const btn = (e.currentTarget as HTMLFormElement).querySelector<HTMLButtonElement>('button[type="submit"]');
    void withBusy(btn, "Scheduling...", async () => {
      try {
        const titleEl = document.getElementById("schedule-title-input") as HTMLInputElement;
        const atEl = document.getElementById("schedule-at-input") as HTMLInputElement;
        const jsonEditor = document.getElementById("doc-json-editor") as HTMLTextAreaElement;
        const doc = JSON.parse(jsonEditor.value);
        const created = await api.createSchedule(
          currentEnv!.id,
          titleEl.value.trim(),
          atEl.value.trim(),
          doc
        );
        titleEl.value = "";
        await loadKeysAndAudit();
        setStatus(`Scheduled change "${created.title}" for ${created.executeAt}.`);
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err), true);
      }
    });
  });

  document.getElementById("create-webhook-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!currentEnv) return;
    const btn = (e.currentTarget as HTMLFormElement).querySelector<HTMLButtonElement>('button[type="submit"]');
    void withBusy(btn, "Adding...", async () => {
      try {
        const nameEl = document.getElementById("webhook-name-input") as HTMLInputElement;
        const urlEl = document.getElementById("webhook-url-input") as HTMLInputElement;
        const created = await api.createWebhook(
          currentEnv!.id,
          nameEl.value.trim(),
          urlEl.value.trim()
        );
        const box = document.getElementById("webhook-secret-box");
        const valEl = document.getElementById("webhook-secret-value");
        if (box && valEl && created.secret) {
          valEl.textContent = created.secret;
          box.hidden = false;
        }
        nameEl.value = "";
        urlEl.value = "";
        await loadKeysAndAudit();
        setStatus(`Added webhook "${created.name}".`);
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err), true);
      }
    });
  });

  document.getElementById("audit-filter-btn")?.addEventListener("click", () => {
    void loadAuditTab().catch((err) =>
      setStatus(err instanceof Error ? err.message : String(err), true)
    );
  });

  document.getElementById("audit-verify-btn")?.addEventListener("click", () => {
    void (async () => {
      try {
        const res = await api.verifyAudit();
        const statusEl = document.getElementById("audit-verify-status");
        if (statusEl) {
          statusEl.hidden = false;
          statusEl.textContent = res.valid
            ? `Audit hash chain verified (${res.checked} entries intact).`
            : `Audit chain broken at entry #${res.brokenAtId ?? "?"}.`;
          statusEl.classList.toggle("error", !res.valid);
        }
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });

  document.getElementById("audit-export-csv-btn")?.addEventListener("click", () => {
    if (!currentEnv) return;
    void (async () => {
      try {
        const csv = await api.exportAuditCsv(currentEnv!.id, currentAuditFilter());
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `audit-${currentEnv!.key}.csv`;
        a.click();
        URL.revokeObjectURL(url);
        setStatus("Exported audit log CSV.");
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });

  document.getElementById("apply-json-btn")?.addEventListener("click", () => {
    if (!currentEnv) return;
    void (async () => {
      try {
        const doc = JSON.parse(
          (document.getElementById("doc-json-editor") as HTMLTextAreaElement).value
        );
        currentEnv = await api.saveDocument(currentEnv!.id, doc);
        renderEnvironment(currentEnv);
        await loadKeysAndAudit();
        setStatus("Saved FlagsDocument JSON.");
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });
}

if (typeof document !== "undefined") {
  wireEvents();
  void initSsoAuth().then(() => refreshAll());
}
