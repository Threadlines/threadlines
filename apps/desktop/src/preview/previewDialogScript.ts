/**
 * Main-world script and payload parser for intercepting JavaScript dialogs
 * (`alert`, `confirm`, `prompt`) in preview `<webview>` guests via CDP.
 *
 * Electron 45 does not override Chromium's
 * `JavaScriptDialogManager::HandleJavaScriptDialog`, so CDP
 * `Page.handleJavaScriptDialog` cannot close Electron's native
 * `dialog.showMessageBox` modal. Preview guests also strip `preload` so
 * untrusted pages have no `ipcRenderer` bridge. Wrapping `window.alert`,
 * `window.confirm`, and `window.prompt` via `Page.addScriptToEvaluateOnNewDocument`
 * and `Runtime.addBinding` keeps native dialogs working for human clicks in a
 * visible tab while suppressing native modals completely on hidden and
 * agent-driven tabs.
 *
 * All mutable policy state (`intercept`, `armed`, `notify`, `queue`) stays
 * inside a closure and is accessible only through a symbol-keyed controller
 * gated by a per-guest random token, so untrusted page scripts cannot disable
 * interception or read armed prompt text even via `Object.getOwnPropertySymbols`.
 * Same-origin child frames authenticate to `window.top`'s controller with the
 * same token so a single armed one-shot response cannot authorize two
 * synchronous calls across frames.
 *
 * It also carries the passkey watcher (`previewPasskeyWatch.ts`), which needs
 * the same place in every document and frame and reports the same way.
 */
import type { PreviewAutomationDialogType } from "@threadlines/contracts";

import { PASSKEY_WATCH_SOURCE } from "./previewPasskeyWatch.ts";

export const PREVIEW_DIALOG_BINDING = "__threadlinesPreviewDialog";
export const MAX_PREVIEW_DIALOG_EVENTS = 50;
export const MAX_PREVIEW_DIALOG_MESSAGE_CHARS = 2_000;
export const MAX_PREVIEW_DIALOG_PROMPT_CHARS = 1_000;

export interface ArmedPreviewDialogResponse {
  readonly accept: boolean;
  readonly promptText?: string | undefined;
}

export interface PreviewDialogPageConfig {
  /** Per-guest unguessable secret that authenticates controller calls. */
  readonly token: string;
  readonly intercept: boolean;
  readonly armed: ArmedPreviewDialogResponse | null;
}

export interface ParsedPreviewDialogPayload {
  readonly type: Exclude<PreviewAutomationDialogType, "beforeunload">;
  readonly message: string;
  readonly defaultPrompt?: string | undefined;
  readonly accepted: boolean;
  readonly promptText?: string | undefined;
  readonly consumedArmed: boolean;
}

function truncate(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars - 1)}…`;
}

/**
 * Parses and bounds a JSON payload emitted by `PREVIEW_DIALOG_BINDING`.
 * Untrusted page scripts could theoretically invoke the binding before it is
 * captured, so every field is validated and length-capped here.
 */
export function parsePreviewDialogPayload(raw: string): ParsedPreviewDialogPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const type = record.type;
  if (type !== "alert" && type !== "confirm" && type !== "prompt") {
    return null;
  }
  if (typeof record.message !== "string" || typeof record.accepted !== "boolean") {
    return null;
  }
  const message = truncate(record.message, MAX_PREVIEW_DIALOG_MESSAGE_CHARS);
  const consumedArmed = record.consumedArmed === true;
  if (type === "prompt") {
    const defaultPrompt =
      typeof record.defaultPrompt === "string"
        ? truncate(record.defaultPrompt, MAX_PREVIEW_DIALOG_PROMPT_CHARS)
        : undefined;
    const promptText =
      record.accepted && typeof record.promptText === "string"
        ? truncate(record.promptText, MAX_PREVIEW_DIALOG_PROMPT_CHARS)
        : undefined;
    return {
      type,
      message,
      ...(defaultPrompt === undefined ? {} : { defaultPrompt }),
      accepted: record.accepted,
      ...(promptText === undefined ? {} : { promptText }),
      consumedArmed,
    };
  }
  return {
    type,
    message,
    accepted: record.accepted,
    consumedArmed,
  };
}

/**
 * Idempotent main-world script that installs the dialog wrapper once per
 * window (and any accessible same-origin child frames) and updates its
 * `intercept` / `armed` configuration on every run.
 */
export function buildPreviewDialogScript(config: PreviewDialogPageConfig): string {
  const binding = JSON.stringify(PREVIEW_DIALOG_BINDING);
  const token = JSON.stringify(config.token);
  const serializedConfig = JSON.stringify({
    intercept: config.intercept,
    armed:
      config.armed === null
        ? null
        : {
            accept: config.armed.accept,
            ...(config.armed.promptText === undefined
              ? {}
              : { promptText: config.armed.promptText }),
          },
  });

  return `(() => {
  const BINDING = ${binding};
  const TOKEN = ${token};
  const CFG = ${serializedConfig};
  const CTRL_SYM = Symbol.for("__threadlinesPreviewDialogCtrl");
  ${PASSKEY_WATCH_SOURCE}
  const installIn = (win) => {
    let existing;
    try {
      existing = win[CTRL_SYM];
    } catch {
      return;
    }
    const freshNotify = typeof win[BINDING] === "function" ? win[BINDING] : null;
    if (freshNotify !== null) {
      try { delete win[BINDING]; } catch {}
    }
    if (typeof existing === "function") {
      existing(TOKEN, "sync", CFG, freshNotify);
    } else {
      const nativeAlert = typeof win.alert === "function" ? win.alert.bind(win) : () => undefined;
      const nativeConfirm = typeof win.confirm === "function" ? win.confirm.bind(win) : () => false;
      const nativePrompt = typeof win.prompt === "function" ? win.prompt.bind(win) : () => null;
      let intercept = Boolean(CFG.intercept);
      let armed = CFG.armed;
      let notify = freshNotify;
      const queue = [];

      const flushQueue = () => {
        if (typeof notify !== "function" || queue.length === 0) return;
        const pending = queue.splice(0, queue.length);
        for (let i = 0; i < pending.length; i += 1) {
          try { notify(pending[i]); } catch {}
        }
      };

      const controller = (auth, action, arg1, arg2) => {
        if (auth !== TOKEN) return undefined;
        if (action === "sync") {
          intercept = Boolean(arg1.intercept);
          armed = arg1.armed;
          if (typeof arg2 === "function") {
            notify = arg2;
            flushQueue();
          }
          return true;
        }
        if (action === "shouldIntercept") {
          return intercept;
        }
        if (action === "consumeArmed") {
          const current = armed;
          armed = null;
          return current;
        }
        if (action === "report") {
          const serialized = String(arg1);
          if (typeof notify === "function") {
            try {
              notify(serialized);
              return true;
            } catch {}
          }
          queue.push(serialized);
          if (queue.length > ${MAX_PREVIEW_DIALOG_EVENTS}) {
            queue.shift();
          }
          return false;
        }
        return undefined;
      };

      try {
        Object.defineProperty(win, CTRL_SYM, {
          value: controller,
          enumerable: false,
          configurable: false,
          writable: false,
        });
      } catch {
        win[CTRL_SYM] = controller;
      }

      const activeController = () => {
        try {
          const topWin = win.top;
          if (topWin && topWin !== win && typeof topWin[CTRL_SYM] === "function") {
            return topWin[CTRL_SYM];
          }
        } catch {}
        return controller;
      };

      const report = (payload) => {
        const serialized = JSON.stringify(payload);
        if (typeof notify === "function") {
          try {
            notify(serialized);
            return;
          } catch {}
        }
        activeController()(TOKEN, "report", serialized);
      };

      watchPasskeys(win, report);

      const wrap = (name, impl) => {
        try {
          Object.defineProperty(win, name, {
            value: impl,
            configurable: true,
            writable: true,
          });
        } catch {
          try { win[name] = impl; } catch {}
        }
      };

      wrap("alert", function alert(message) {
        if (!activeController()(TOKEN, "shouldIntercept")) {
          return nativeAlert.apply(win, arguments);
        }
        const text = arguments.length === 0 ? "" : String(message);
        report({ type: "alert", message: text, accepted: true, consumedArmed: false });
        return undefined;
      });

      wrap("confirm", function confirm(message) {
        const ctrl = activeController();
        if (!ctrl(TOKEN, "shouldIntercept")) {
          return nativeConfirm.apply(win, arguments);
        }
        const text = arguments.length === 0 ? "" : String(message);
        const nextArmed = ctrl(TOKEN, "consumeArmed");
        if (nextArmed !== null && nextArmed !== undefined) {
          const accepted = Boolean(nextArmed.accept);
          report({ type: "confirm", message: text, accepted, consumedArmed: true });
          return accepted;
        }
        report({ type: "confirm", message: text, accepted: false, consumedArmed: false });
        return false;
      });

      wrap("prompt", function prompt(message, defaultPrompt) {
        const ctrl = activeController();
        if (!ctrl(TOKEN, "shouldIntercept")) {
          return nativePrompt.apply(win, arguments);
        }
        const text = arguments.length === 0 ? "" : String(message);
        const fallback =
          arguments.length < 2 || defaultPrompt === undefined ? "" : String(defaultPrompt);
        const nextArmed = ctrl(TOKEN, "consumeArmed");
        if (nextArmed !== null && nextArmed !== undefined) {
          const accepted = Boolean(nextArmed.accept);
          const promptText = accepted
            ? typeof nextArmed.promptText === "string"
              ? nextArmed.promptText
              : fallback
            : undefined;
          report({
            type: "prompt",
            message: text,
            defaultPrompt: fallback,
            accepted,
            ...(promptText === undefined ? {} : { promptText }),
            consumedArmed: true,
          });
          return accepted ? promptText : null;
        }
        report({
          type: "prompt",
          message: text,
          defaultPrompt: fallback,
          accepted: false,
          consumedArmed: false,
        });
        return null;
      });
    }
    try {
      const count = win.frames ? win.frames.length : 0;
      for (let i = 0; i < count; i += 1) {
        try {
          installIn(win.frames[i]);
        } catch {}
      }
    } catch {}
  };
  installIn(window);
})();`;
}
