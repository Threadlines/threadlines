/**
 * "Sign in with Chrome": the user signs in to a site in their own Chrome, where
 * their passkeys work, and that one site's cookies are copied into the in-app
 * browser tab they came from.
 *
 * Only the app's own window starts or finishes this. It deliberately shares
 * nothing with the Chrome control agents have (`DesktopLiveChrome`): it opens
 * a connection of its own, which Chrome asks the user about, holds it only
 * while one sign-in is under way, and never attaches to the tab.
 *
 * Chrome can only list every cookie in the profile, so the rest are dropped
 * as the list arrives. No cookie's name or value is logged or leaves the main
 * process.
 */
import type {
  DesktopPreviewChromeSignInFinishResult,
  DesktopPreviewChromeSignInStartResult,
} from "@threadlines/contracts";
import type * as Electron from "electron";

import { convertChromeCookies } from "../preview/cookieImport.ts";
import { CdpError } from "./CdpClient.ts";
import type { ChromeDiscoveryEntry } from "./chromeDiscovery.ts";
import {
  cookiesOfSite,
  pageAfterSignIn,
  pageToSignInOn,
  signInSiteOf,
} from "./chromeSignInPages.ts";

/** How long a sign-in may take before the connection to Chrome is dropped. */
const SIGN_IN_TIMEOUT_MS = 15 * 60_000;

/** The in-app browser tab a sign-in is for. */
export interface ChromeSignInTab {
  readonly history: () => { readonly urls: ReadonlyArray<string>; readonly activeIndex: number };
  readonly cookies: Pick<Electron.Cookies, "set" | "flushStore">;
  /** Calls back once when the tab closes. */
  readonly onClosed: (listener: () => void) => () => void;
}

/** The part of `CdpClient` this uses. */
export interface ChromeConnection {
  readonly send: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
  readonly isOpen: () => boolean;
  readonly close: () => void;
}

export interface ChromeSignInOptions {
  readonly findTab: (webContentsId: number) => ChromeSignInTab | null;
  readonly findBrowsers: () => ReadonlyArray<ChromeDiscoveryEntry>;
  readonly connect: (browser: ReadyBrowser, signal: AbortSignal) => Promise<ChromeConnection>;
  readonly threadlinesOrigins: () => Promise<ReadonlySet<string>>;
}

type ReadyBrowser = Extract<ChromeDiscoveryEntry, { readonly status: "ready" }>;

interface SignIn {
  readonly webContentsId: number;
  readonly tab: ChromeSignInTab;
  readonly abort: AbortController;
  readonly stopWatchingTab: () => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  chrome: OpenChromeTab | undefined;
}

interface OpenChromeTab {
  readonly connection: ChromeConnection;
  readonly browserLabel: string;
  readonly targetId: string;
  /** The Chrome profile the tab opened in, whose cookies the sign-in lands in. */
  readonly browserContextId: string | undefined;
  readonly site: string;
  readonly url: string;
  /** Another site the user was asked about, and the page Chrome was on there. */
  asked?: { readonly site: string; readonly url: string };
}

interface TargetInfo {
  readonly targetInfo?: { readonly url?: string; readonly browserContextId?: string };
}

/** The port file outlives the browser, and its port can go to another program. */
const NOT_RUNNING_CODES = new Set([
  "CHROME_NOT_LISTENING",
  "CDP_INVALID_HANDSHAKE",
  "CDP_UPGRADE_REJECTED",
]);

export class ChromeSignIn {
  private current: SignIn | undefined;
  private readonly options: ChromeSignInOptions;

  constructor(options: ChromeSignInOptions) {
    this.options = options;
  }

  /** Opens the tab's page in Chrome. A sign-in already under way gives way. */
  async start(webContentsId: number): Promise<DesktopPreviewChromeSignInStartResult> {
    this.end();
    const tab = this.options.findTab(webContentsId);
    if (tab === null) return { status: "unsupported" };
    const signIn: SignIn = {
      webContentsId,
      tab,
      abort: new AbortController(),
      stopWatchingTab: tab.onClosed(() => this.end(signIn)),
      timer: undefined,
      chrome: undefined,
    };
    this.current = signIn;
    try {
      const result = await this.openInChrome(signIn);
      if (result.status !== "waiting") this.end(signIn);
      return this.current === signIn || result.status !== "waiting"
        ? result
        : { status: "cancelled" };
    } catch (error) {
      const cancelled = signIn.abort.signal.aborted;
      this.end(signIn);
      if (cancelled) return { status: "cancelled" };
      throw error;
    }
  }

  private async openInChrome(signIn: SignIn): Promise<DesktopPreviewChromeSignInStartResult> {
    const { urls, activeIndex } = signIn.tab.history();
    const url = pageToSignInOn(urls, activeIndex);
    const site = url === null ? null : signInSiteOf(url, await this.options.threadlinesOrigins());
    if (url === null || site === null) return { status: "unsupported" };

    const browsers = this.options.findBrowsers();
    const ready = browsers.filter((browser) => browser.status === "ready");
    if (ready.length === 0) return setupNeeded(browsers);

    for (const browser of ready) {
      let connection: ChromeConnection;
      try {
        connection = await this.options.connect(browser, signIn.abort.signal);
      } catch (error) {
        const code = error instanceof CdpError ? error.code : "";
        if (NOT_RUNNING_CODES.has(code)) continue;
        if (code === "CHROME_CONSENT_DENIED" || code === "CHROME_CONSENT_TIMEOUT") {
          return { status: "not-allowed", browserLabel: browser.label };
        }
        throw error;
      }
      if (signIn.abort.signal.aborted) {
        connection.close();
        return { status: "cancelled" };
      }
      try {
        const { targetId } = await connection.send<{ targetId: string }>("Target.createTarget", {
          url,
          background: false,
        });
        const [info] = await Promise.all([
          connection.send<TargetInfo>("Target.getTargetInfo", { targetId }),
          // The tab is open either way; the user can switch to it by hand.
          connection.send("Target.activateTarget", { targetId }).catch(() => undefined),
        ]);
        if (signIn.abort.signal.aborted) {
          connection.close();
          return { status: "cancelled" };
        }
        signIn.chrome = {
          connection,
          browserLabel: browser.label,
          targetId,
          browserContextId: info.targetInfo?.browserContextId,
          site,
          url,
        };
        signIn.timer = setTimeout(() => this.end(signIn), SIGN_IN_TIMEOUT_MS);
        signIn.timer.unref?.();
        return { status: "waiting", site, browserLabel: browser.label };
      } catch (error) {
        connection.close();
        throw error;
      }
    }
    return { status: "not-running", browserLabel: ready[0]!.label };
  }

  /**
   * Copies the sign-in. When Chrome has moved on to another site, that site is
   * copied only once the user has agreed to it by name (`confirmedSite`).
   */
  async finish(
    webContentsId: number,
    confirmedSite?: string,
  ): Promise<DesktopPreviewChromeSignInFinishResult> {
    const signIn = this.current;
    const chrome = signIn?.chrome;
    if (signIn === undefined || chrome === undefined || signIn.webContentsId !== webContentsId) {
      return { status: "ended" };
    }
    if (!chrome.connection.isOpen()) {
      this.end(signIn);
      return { status: "ended" };
    }
    try {
      const threadlinesOrigins = await this.options.threadlinesOrigins();
      // A closed tab still leaves its sign-in behind in the profile.
      const nowOn = await chrome.connection
        .send<TargetInfo>("Target.getTargetInfo", { targetId: chrome.targetId })
        .then(
          (info) => info.targetInfo?.url ?? "",
          (error: unknown) => {
            if (chrome.connection.isOpen()) return chrome.url;
            throw error;
          },
        );
      const siteNow = signInSiteOf(nowOn, threadlinesOrigins);
      // Agreeing to a site copies that one, wherever the tab has gone since.
      const agreed =
        confirmedSite !== undefined &&
        confirmedSite !== siteNow &&
        confirmedSite === chrome.asked?.site
          ? chrome.asked
          : undefined;
      const url = agreed?.url ?? nowOn;
      const site = agreed?.site ?? siteNow;
      if (site === null) return { status: "unsupported-page", site: chrome.site };
      if (site !== chrome.site && site !== confirmedSite) {
        chrome.asked = { site, url };
        return { status: "other-site", site, expectedSite: chrome.site };
      }

      const listed = await chrome.connection.send<{ cookies?: ReadonlyArray<unknown> }>(
        "Storage.getCookies",
        chrome.browserContextId === undefined ? {} : { browserContextId: chrome.browserContextId },
      );
      const found = convertChromeCookies(
        cookiesOfSite(listed.cookies ?? [], site, threadlinesOrigins),
      );
      // Cancelled, or the tab closed, while Chrome was answering.
      if (this.current !== signIn) return { status: "ended" };
      if (found.cookies.length === 0) return { status: "nothing-to-copy", site };

      // From here it runs to the end, which takes milliseconds. Stopping partway
      // would leave the panel with half of this sign-in and half of its old one.
      let copied = 0;
      for (const cookie of found.cookies) {
        try {
          await signIn.tab.cookies.set(cookie);
          copied += 1;
        } catch {
          // One the panel refuses. The count below says so.
        }
      }
      if (copied === 0) return { status: "nothing-to-copy", site };
      // The panel has them already. This only hurries them to disk.
      await signIn.tab.cookies.flushStore().catch(() => undefined);
      this.end(signIn);
      return {
        status: "copied",
        site,
        browserLabel: chrome.browserLabel,
        url: pageAfterSignIn(url),
        skipped: found.skipped + found.cookies.length - copied,
      };
    } catch (error) {
      if (this.current === signIn && chrome.connection.isOpen()) throw error;
      this.end(signIn);
      return { status: "ended" };
    }
  }

  cancel(webContentsId: number): void {
    if (this.current?.webContentsId === webContentsId) this.end();
  }

  /** Drops the connection to Chrome. The tab stays open there. */
  end(signIn: SignIn | undefined = this.current): void {
    if (signIn === undefined) return;
    if (this.current === signIn) this.current = undefined;
    clearTimeout(signIn.timer);
    signIn.stopWatchingTab();
    signIn.abort.abort();
    signIn.chrome?.connection.close();
  }
}

/** What to do first, for the browser the user most likely means. */
function setupNeeded(
  browsers: ReadonlyArray<ChromeDiscoveryEntry>,
): DesktopPreviewChromeSignInStartResult {
  const installed = browsers.find((browser) => browser.status !== "not_installed");
  if (installed === undefined) return { status: "no-browser" };
  return {
    status: installed.status === "permission_denied" ? "folder-blocked" : "debugging-off",
    browserId: installed.id,
    browserLabel: installed.label,
  };
}
