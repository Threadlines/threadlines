/**
 * Notices a page's passkey request failing, so the panel can offer "Sign in
 * with Chrome".
 *
 * The in-app browser only reaches passkeys made in it (see
 * `previewPasskeys.ts`), and the page is told nothing more than "not allowed".
 * So the request itself is watched, in the page, by a wrapper that passes it on
 * unchanged. A page can fake a failure; all that does is show the offer.
 */
import type { DesktopPreviewPasskeyTrouble } from "@threadlines/contracts";
import type * as Electron from "electron";

import { signInSiteOfTab } from "../liveChrome/chromeSignInPages.ts";

export const PASSKEY_WATCH_BINDING = "__threadlinesPasskeyWatch";

/**
 * How long a request may go unanswered first. Waiting for a security key shows
 * nothing at all here, except on Windows, which has a window of its own for it.
 */
const SLOW_PASSKEY_MS = process.platform === "win32" ? 0 : 5_000;

/**
 * Main-world source defining `watchPasskeys(win, report)`. Requests a page
 * makes without the user asking (autofill, a silent check) are left alone: they
 * fail as a matter of course. The Proxy keeps the method looking native to
 * sign-in pages that check.
 */
export const PASSKEY_WATCH_SOURCE = `const watchPasskeys = (win, report) => {
    try {
      const proto = win.CredentialsContainer && win.CredentialsContainer.prototype;
      const native = proto && proto.get;
      if (typeof native !== "function") return;
      const SLOW_MS = ${SLOW_PASSKEY_MS};
      const call = win.Reflect.apply;
      const then = win.Promise.prototype.then;
      const startTimer = win.setTimeout;
      const stopTimer = win.clearTimeout;
      const watch = (options, request) => {
        if (!options || !options.publicKey || options.uiMode === "immediate") return request;
        const mediation = options.mediation;
        if (mediation && mediation !== "optional" && mediation !== "required") return request;
        let reported = false;
        const say = (stuck) => {
          if (stuck === reported) return;
          reported = stuck;
          try { report({ type: "passkey", stuck }); } catch {}
        };
        const timer =
          SLOW_MS > 0 ? call(startTimer, win, [() => say(true), SLOW_MS]) : undefined;
        const settle = (failed) => {
          call(stopTimer, win, [timer]);
          say(failed);
        };
        // The page gets this promise, not the one it follows: a page that leaves
        // a failure unhandled must still hear about it.
        return call(then, request, [
          (value) => {
            settle(false);
            return value;
          },
          (error) => {
            settle(Boolean(error) && error.name === "NotAllowedError");
            throw error;
          },
        ]);
      };
      const get = new win.Proxy(native, {
        apply(target, self, args) {
          const request = call(target, self, args);
          try { return watch(args[0], request); } catch { return request; }
        },
      });
      Object.defineProperty(proto, "get", {
        value: get,
        configurable: true,
        enumerable: true,
        writable: true,
      });
    } catch {}
  };`;

/** Whether the page's passkey request is stuck, or null when `raw` is not such a report. */
export function parsePasskeyWatchPayload(raw: string): { readonly stuck: boolean } | null {
  try {
    const parsed = JSON.parse(raw) as { type?: unknown; stuck?: unknown } | null;
    return parsed?.type === "passkey" && typeof parsed.stuck === "boolean"
      ? { stuck: parsed.stuck }
      : null;
  } catch {
    return null;
  }
}

/** What to tell the panel about a tab's passkey request, or null on a page it cannot help with. */
export function passkeyTroubleOf(
  tab: Electron.WebContents,
  stuck: boolean,
): DesktopPreviewPasskeyTrouble | null {
  const site = signInSiteOfTab(tab.navigationHistory);
  return site === null
    ? null
    : { webContentsId: tab.id, host: new URL(tab.getURL()).hostname, site, stuck };
}

const POPUP_SCRIPT = `(() => {
  const BINDING = ${JSON.stringify(PASSKEY_WATCH_BINDING)};
  const KEY = Symbol.for(BINDING);
  const notify = typeof window[BINDING] === "function" ? window[BINDING] : null;
  if (notify) { try { delete window[BINDING]; } catch {} }
  const known = window[KEY];
  if (known) {
    if (notify) known(notify);
    return;
  }
  ${PASSKEY_WATCH_SOURCE}
  let send = notify;
  const held = [];
  Object.defineProperty(window, KEY, {
    value: (next) => {
      send = next;
      for (const text of held.splice(0)) send(text);
    },
  });
  watchPasskeys(window, (payload) => {
    const text = JSON.stringify(payload);
    if (send) send(text);
    else if (held.length < 10) held.push(text);
  });
})();`;

/**
 * Watches a sign-in pop-up, whose debugger `presentIdentityInWindow` already
 * attached. Panel tabs are watched by `PreviewAutomation`, along with their
 * dialogs.
 */
export function watchPopupPasskeys(
  contents: Electron.WebContents,
  onPasskey: (stuck: boolean) => void,
): void {
  const target = contents.debugger;
  if (!target.isAttached()) return;
  const send = (method: string, params: Record<string, unknown> = {}) =>
    target.sendCommand(method, params).catch(() => undefined);
  // A binding lasts as long as the document it was added to.
  const bind = async () => {
    await send("Runtime.addBinding", { name: PASSKEY_WATCH_BINDING });
    await send("Runtime.evaluate", { expression: POPUP_SCRIPT });
  };
  target.on("message", (_event, method, params: { name?: unknown; payload?: unknown }) => {
    if (method !== "Runtime.bindingCalled" || params.name !== PASSKEY_WATCH_BINDING) return;
    const payload = parsePasskeyWatchPayload(String(params.payload ?? ""));
    if (payload !== null) onPasskey(payload.stuck);
  });
  contents.on("did-navigate", () => void bind());
  void send("Page.enable");
  void send("Page.addScriptToEvaluateOnNewDocument", { source: POPUP_SCRIPT });
  void bind();
}
