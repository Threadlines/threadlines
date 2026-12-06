/**
 * Passive isolated-world DOM event observer for browser flow recording.
 *
 * Runs inside a dedicated CDP isolated world (`FLOW_RECORDER_WORLD_NAME`) so
 * page scripts cannot tamper with or spoof the binding, and authenticates every
 * event with a per-recording random token. Input values are never sent verbatim:
 * sensitive fields emit `[redacted]` and regular text fields emit only character
 * count metadata.
 */

import type { DesktopPreviewFlowEvent } from "@threadlines/contracts";

export const FLOW_RECORDER_WORLD_NAME = "threadlines-flow-recorder";
export const FLOW_RECORDER_BINDING = "__threadlinesFlowEvent";
export const MAX_FLOW_EVENTS = 250;

const SENSITIVE_FIELD_PATTERN =
  /pass(?:word|phrase|code)?|secret|token|api[_-]?key|auth|bearer|ssn|social|card|cc[-_]?|cvv|cvc|otp|one[-_]?time|pin\b|credit/i;

export function isSensitiveFieldMeta(input: {
  readonly type?: string | undefined;
  readonly name?: string | undefined;
  readonly id?: string | undefined;
  readonly autocomplete?: string | undefined;
  readonly label?: string | undefined;
}): boolean {
  const type = (input.type ?? "").toLowerCase();
  if (type === "password") return true;
  const combined = [input.name, input.id, input.autocomplete, input.label]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ");
  return SENSITIVE_FIELD_PATTERN.test(combined);
}

export interface ParsedFlowEvent {
  readonly kind: "click" | "input" | "submit";
  readonly selector?: string | undefined;
  readonly role?: string | undefined;
  readonly label?: string | undefined;
  readonly text?: string | undefined;
  readonly valueSummary?: string | undefined;
}

function clampString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (trimmed === "") return undefined;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

/** Validates and normalizes an event payload sent over `FLOW_RECORDER_BINDING`. */
export function parseFlowRecorderPayload(
  raw: string,
  expectedToken: string,
): ParsedFlowEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.token !== "string" || record.token !== expectedToken) return null;
  const kind = record.kind;
  if (kind !== "click" && kind !== "input" && kind !== "submit") return null;

  const selector = clampString(record.selector, 200);
  const role = clampString(record.role, 40);
  const label = clampString(record.label, 120);
  const text = clampString(record.text, 80);
  const valueSummary = clampString(record.valueSummary, 80);

  return {
    kind,
    ...(selector !== undefined ? { selector } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(valueSummary !== undefined ? { valueSummary } : {}),
  };
}

export function toFlowEvent(
  parsed: ParsedFlowEvent,
  atMs: number,
  url: string,
): DesktopPreviewFlowEvent {
  return {
    atMs: Math.max(0, Math.round(atMs)),
    kind: parsed.kind,
    url,
    ...(parsed.selector !== undefined ? { selector: parsed.selector } : {}),
    ...(parsed.role !== undefined ? { role: parsed.role } : {}),
    ...(parsed.label !== undefined ? { label: parsed.label } : {}),
    ...(parsed.text !== undefined ? { text: parsed.text } : {}),
    ...(parsed.valueSummary !== undefined ? { valueSummary: parsed.valueSummary } : {}),
  };
}

export const FLOW_RECORDER_TEARDOWN_SCRIPT = `(() => {
  try {
    if (typeof globalThis.__threadlinesFlowCleanup === "function") {
      globalThis.__threadlinesFlowCleanup();
      delete globalThis.__threadlinesFlowCleanup;
    }
  } catch {}
})();`;

export function buildFlowRecorderScript(token: string): string {
  const tokenJson = JSON.stringify(token);
  const bindingJson = JSON.stringify(FLOW_RECORDER_BINDING);
  return `(() => {
  const TOKEN = ${tokenJson};
  const BINDING = ${bindingJson};
  const SENSITIVE_RE = /pass(?:word|phrase|code)?|secret|token|api[_-]?key|auth|bearer|ssn|social|card|cc[-_]?|cvv|cvc|otp|one[-_]?time|pin\\b|credit/i;

  if (typeof globalThis.__threadlinesFlowCleanup === "function") {
    try { globalThis.__threadlinesFlowCleanup(); } catch {}
  }

  const clamp = (str, max) => {
    if (typeof str !== "string") return undefined;
    const clean = str.replace(/\\s+/g, " ").trim();
    if (!clean) return undefined;
    return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
  };

  const escapeIdent = (val) => {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(val);
    }
    return String(val).replace(/[^a-zA-Z0-9_-]/g, "\\\\$&");
  };

  const selectorFor = (el) => {
    if (!(el instanceof Element)) return undefined;
    if (el.id) return "#" + escapeIdent(el.id);
    const testId = el.getAttribute("data-testid") || el.getAttribute("data-test") || el.getAttribute("data-cy");
    if (testId) return '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]';
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && depth < 4 && cur !== document.documentElement; depth++) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift("#" + escapeIdent(cur.id));
        break;
      }
      const nameAttr = cur.getAttribute("name");
      if (nameAttr && depth === 0) {
        part += '[name="' + nameAttr.replace(/"/g, '\\\\"') + '"]';
      } else if (cur.classList && cur.classList.length > 0) {
        const cls = Array.from(cur.classList).slice(0, 2).map(escapeIdent).join(".");
        if (cls) part += "." + cls;
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    return clamp(parts.join(" > "), 200);
  };

  const labelFor = (el) => {
    if (!(el instanceof Element)) return undefined;
    const aria = el.getAttribute("aria-label");
    if (aria) return clamp(aria, 120);
    if ("labels" in el && el.labels && el.labels.length > 0) {
      const text = el.labels[0]?.textContent;
      if (text) return clamp(text, 120);
    }
    const placeholder = el.getAttribute("placeholder");
    if (placeholder) return clamp(placeholder, 120);
    const title = el.getAttribute("title");
    if (title) return clamp(title, 120);
    const nameAttr = el.getAttribute("name");
    if (nameAttr) return clamp(nameAttr, 120);
    return undefined;
  };

  const isSensitive = (el, label) => {
    const type = el instanceof HTMLInputElement ? (el.type || "").toLowerCase() : "";
    if (type === "password") return true;
    const meta = [
      el.getAttribute("name") || "",
      el.id || "",
      el.getAttribute("autocomplete") || "",
      label || "",
    ].join(" ");
    return SENSITIVE_RE.test(meta);
  };

  const emit = (payload) => {
    try {
      const fn = globalThis[BINDING];
      if (typeof fn === "function") {
        fn(JSON.stringify({ token: TOKEN, ...payload }));
      }
    } catch {}
  };

  const interactiveSelector =
    'button, a, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], input, select, textarea, summary, label';

  const isEditableTextNode = (el) => {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return true;
    if (el instanceof HTMLElement && el.isContentEditable) return true;
    return el.closest('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]') !== null;
  };

  const onClick = (event) => {
    const raw = event.composedPath ? event.composedPath()[0] : event.target;
    if (!(raw instanceof Element)) return;
    const target = raw.closest(interactiveSelector) || raw;
    const label = labelFor(target);
    const sensitive = isSensitive(target, label);
    const text =
      sensitive || isEditableTextNode(target) || isEditableTextNode(raw)
        ? undefined
        : clamp(target.textContent, 80);
    emit({
      kind: "click",
      selector: selectorFor(target),
      role: clamp(target.getAttribute("role") || target.tagName.toLowerCase(), 40),
      label,
      text,
    });
  };

  const onChange = (event) => {
    const raw = event.composedPath ? event.composedPath()[0] : event.target;
    if (
      !(
        raw instanceof HTMLInputElement ||
        raw instanceof HTMLTextAreaElement ||
        raw instanceof HTMLSelectElement
      )
    ) {
      return;
    }
    const label = labelFor(raw);
    const sensitive = isSensitive(raw, label);
    let valueSummary;
    if (sensitive) {
      valueSummary = "[redacted]";
    } else if (raw instanceof HTMLInputElement && (raw.type === "checkbox" || raw.type === "radio")) {
      valueSummary = raw.checked ? "checked" : "unchecked";
    } else if (raw instanceof HTMLSelectElement) {
      const opt = raw.selectedOptions && raw.selectedOptions[0];
      valueSummary = clamp(opt ? opt.textContent || raw.value : raw.value, 60) || "(empty)";
    } else if (raw instanceof HTMLInputElement && raw.type === "file") {
      const count = raw.files ? raw.files.length : 0;
      valueSummary = count === 1 ? "1 file selected" : count + " files selected";
    } else {
      const len = typeof raw.value === "string" ? raw.value.length : 0;
      valueSummary = len === 0 ? "(cleared)" : "<" + len + " chars>";
    }
    emit({
      kind: "input",
      selector: selectorFor(raw),
      role: clamp(raw.getAttribute("role") || (raw instanceof HTMLInputElement ? raw.type || "input" : raw.tagName.toLowerCase()), 40),
      label,
      valueSummary,
    });
  };

  const onSubmit = (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    emit({
      kind: "submit",
      selector: selectorFor(form),
      role: "form",
      label: labelFor(form),
    });
  };

  document.addEventListener("click", onClick, { capture: true, passive: true });
  document.addEventListener("change", onChange, { capture: true, passive: true });
  document.addEventListener("submit", onSubmit, { capture: true, passive: true });

  globalThis.__threadlinesFlowCleanup = () => {
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("change", onChange, true);
    document.removeEventListener("submit", onSubmit, true);
  };
})();`;
}
