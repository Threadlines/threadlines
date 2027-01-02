import type {
  ChromeBrowserId,
  DesktopPreviewChromeSignInFinishResult,
  DesktopPreviewPasskeyTrouble,
} from "@threadlines/contracts";
import { create } from "zustand";

/**
 * Where "Sign in with Chrome" stands for one tab. A step with a `host` is about
 * the page that was on it, and is not shown once the tab has gone elsewhere.
 */
export type ChromeSignInStep =
  /** A passkey failed, and this is offered instead. */
  | { readonly step: "offered"; readonly host: string; readonly site: string }
  | { readonly step: "connecting" }
  | {
      readonly step: "waiting";
      readonly site: string;
      readonly browserLabel: string;
      /** Why the last try copied nothing. */
      readonly missed?: "nothing-to-copy" | "unsupported-page";
      readonly copying?: boolean;
    }
  | {
      readonly step: "other-site";
      readonly site: string;
      readonly expectedSite: string;
      readonly browserLabel: string;
      readonly copying?: boolean;
    }
  | {
      readonly step: "setup";
      readonly host: string;
      readonly problem: "debugging-off" | "folder-blocked";
      readonly browserId: ChromeBrowserId;
      readonly browserLabel: string;
    }
  | {
      readonly step: "stopped";
      readonly host: string;
      readonly problem: "not-running" | "not-allowed";
      readonly browserLabel: string;
    }
  | {
      readonly step: "stopped";
      readonly host: string;
      readonly problem: "no-browser" | "unsupported" | "ended" | "failed";
    };

export type CopiedChromeSignIn = Extract<
  DesktopPreviewChromeSignInFinishResult,
  { readonly status: "copied" }
>;

interface ChromeSignInStoreState {
  /** By the tab's page id, so a bar survives a thread switch and never lands on another tab. */
  readonly steps: Readonly<Record<number, ChromeSignInStep>>;
  readonly declinedSites: ReadonlySet<string>;
  readonly start: (webContentsId: number, host: string) => Promise<void>;
  /** Resolves with what was copied, or null when the bar has more to say. */
  readonly copy: (
    webContentsId: number,
    host: string,
    confirmedSite?: string,
  ) => Promise<CopiedChromeSignIn | null>;
  /** Takes the bar away, and with it the connection to Chrome. */
  readonly close: (webContentsId: number) => void;
  readonly notePasskeyTrouble: (trouble: DesktopPreviewPasskeyTrouble) => void;
  readonly reset: () => void;
}

export const useChromeSignInStore = create<ChromeSignInStoreState>((set, get) => {
  const put = (webContentsId: number, next: ChromeSignInStep | null) =>
    set((state) => {
      const { [webContentsId]: _previous, ...others } = state.steps;
      return { steps: next === null ? others : { ...others, [webContentsId]: next } };
    });

  return {
    steps: {},
    declinedSites: new Set(),
    start: async (webContentsId, host) => {
      const begin = window.desktopBridge?.previewStartChromeSignIn;
      if (begin === undefined) return;
      const connecting: ChromeSignInStep = { step: "connecting" };
      // The desktop runs one at a time: starting here ends the one elsewhere.
      set((state) => ({
        steps: {
          ...Object.fromEntries(
            Object.entries(state.steps).filter(([, step]) => step.step === "offered"),
          ),
          [webContentsId]: connecting,
        },
      }));
      const result = await begin({ webContentsId }).catch(() => ({ status: "failed" }) as const);
      // Cancelled, or started again, while the browser was being asked.
      if (get().steps[webContentsId] !== connecting) return;
      switch (result.status) {
        case "waiting":
          put(webContentsId, {
            step: "waiting",
            site: result.site,
            browserLabel: result.browserLabel,
          });
          return;
        case "debugging-off":
        case "folder-blocked":
          put(webContentsId, {
            step: "setup",
            host,
            problem: result.status,
            browserId: result.browserId,
            browserLabel: result.browserLabel,
          });
          return;
        case "not-running":
        case "not-allowed":
          put(webContentsId, {
            step: "stopped",
            host,
            problem: result.status,
            browserLabel: result.browserLabel,
          });
          return;
        case "cancelled":
          put(webContentsId, null);
          return;
        default:
          put(webContentsId, { step: "stopped", host, problem: result.status });
      }
    },
    copy: async (webContentsId, host, confirmedSite) => {
      const finish = window.desktopBridge?.previewFinishChromeSignIn;
      const before = get().steps[webContentsId];
      if (
        finish === undefined ||
        (before?.step !== "waiting" && before?.step !== "other-site") ||
        before.copying === true
      ) {
        return null;
      }
      const copying: ChromeSignInStep = { ...before, copying: true };
      put(webContentsId, copying);
      const result = await finish({
        webContentsId,
        ...(confirmedSite === undefined ? {} : { confirmedSite }),
      }).catch(() => ({ status: "failed" }) as const);
      const closed = get().steps[webContentsId] !== copying;
      if (result.status === "copied") {
        if (!closed) put(webContentsId, null);
        return result;
      }
      if (closed) return null;
      const { browserLabel } = before;
      switch (result.status) {
        case "other-site":
          put(webContentsId, {
            step: "other-site",
            site: result.site,
            expectedSite: result.expectedSite,
            browserLabel,
          });
          break;
        case "nothing-to-copy":
        case "unsupported-page":
          put(webContentsId, {
            step: "waiting",
            site: result.site,
            browserLabel,
            missed: result.status,
          });
          break;
        default:
          put(webContentsId, { step: "stopped", host, problem: result.status });
      }
      return null;
    },
    close: (webContentsId) => {
      const current = get().steps[webContentsId];
      if (current === undefined) return;
      put(webContentsId, null);
      if (current.step === "offered") {
        set((state) => ({ declinedSites: new Set([...state.declinedSites, current.site]) }));
        return;
      }
      void window.desktopBridge?.previewCancelChromeSignIn?.({ webContentsId }).catch(() => {});
    },
    notePasskeyTrouble: ({ webContentsId, host, site, stuck }) => {
      const current = get().steps[webContentsId];
      // One about a page the tab has left is out of sight, and gives way.
      const isShown = current !== undefined && (!("host" in current) || current.host === host);
      if (isShown && current.step !== "offered") return;
      if (!stuck) {
        if (current !== undefined) put(webContentsId, null);
        return;
      }
      if (get().declinedSites.has(site)) return;
      put(webContentsId, { step: "offered", host, site });
    },
    reset: () => set({ steps: {}, declinedSites: new Set() }),
  };
});

/** Hears about failed passkeys for as long as the app is open (`BrowserHostLayer`). */
export function subscribeToPasskeyTrouble(): () => void {
  return (
    window.desktopBridge?.onPreviewPasskeyTrouble?.(
      useChromeSignInStore.getState().notePasskeyTrouble,
    ) ?? (() => {})
  );
}
