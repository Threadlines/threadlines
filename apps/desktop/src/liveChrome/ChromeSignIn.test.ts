import type * as Electron from "electron";
import { describe, expect, it } from "vite-plus/test";

import { CdpError } from "./CdpClient.ts";
import {
  ChromeSignIn,
  type ChromeConnection,
  type ChromeSignInOptions,
  type ChromeSignInTab,
} from "./ChromeSignIn.ts";
import type { ChromeDiscoveryEntry } from "./chromeDiscovery.ts";
import { pageAfterSignIn, pageToSignInOn } from "./chromeSignInPages.ts";

const TAB = 7;
const THREADLINES = new Set(["https://mac.tail1234.ts.net:8443", "http://127.0.0.1:3773"]);

const ready = (id: "chrome" | "brave", label: string): ChromeDiscoveryEntry => ({
  id,
  label,
  status: "ready",
  port: 9222,
  wsPath: "/devtools/browser/x",
  wsUrl: "ws://127.0.0.1:9222/devtools/browser/x",
  activePortPath: "/port",
});

const chromeCookie = (name: string, domain: string, extra: Record<string, unknown> = {}) => ({
  name,
  value: `${name}-value`,
  domain,
  path: "/",
  expires: -1,
  session: true,
  httpOnly: true,
  secure: true,
  ...extra,
});

/** A panel tab, the user's Chrome, and everything that passed between them. */
function setup(options: {
  readonly page?: string;
  readonly chromeCookies?: ReadonlyArray<unknown>;
  readonly browsers?: ReadonlyArray<ChromeDiscoveryEntry>;
  readonly connect?: ChromeSignInOptions["connect"];
}) {
  const written: Electron.CookiesSetDetails[] = [];
  const sent: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  const connected: string[] = [];
  let closeTab = () => {};
  const chrome = {
    url: null as string | null,
    tabOpen: true,
    open: true,
    beforeCookies: () => {},
  };
  const panel = { beforeWrite: () => {}, flush: async () => {} };
  const connection: ChromeConnection = {
    isOpen: () => chrome.open,
    close: () => {
      chrome.open = false;
    },
    send: async <T>(method: string, params?: Record<string, unknown>) => {
      sent.push({ method, params });
      if (!chrome.open) throw new CdpError("CDP_DISCONNECTED", "closed");
      if (method === "Target.createTarget") {
        chrome.url = String(params?.url);
        return { targetId: "tab" } as T;
      }
      if (method === "Target.getTargetInfo") {
        if (!chrome.tabOpen) throw new CdpError("CDP_COMMAND_ERROR", "No target");
        return { targetInfo: { url: chrome.url, browserContextId: "work-profile" } } as T;
      }
      if (method === "Storage.getCookies") {
        chrome.beforeCookies();
        return { cookies: options.chromeCookies ?? [] } as T;
      }
      return {} as T;
    },
  };
  const tab: ChromeSignInTab = {
    history: () => ({ urls: [options.page ?? "https://github.com/login"], activeIndex: 0 }),
    cookies: {
      set: async (cookie) => {
        panel.beforeWrite();
        written.push(cookie);
      },
      flushStore: () => panel.flush(),
    },
    onClosed: (listener) => {
      closeTab = listener;
      return () => {};
    },
  };
  const signIn = new ChromeSignIn({
    findTab: (id) => (id === TAB ? tab : null),
    findBrowsers: () => options.browsers ?? [ready("chrome", "Google Chrome")],
    connect: async (browser, signal) => {
      connected.push(browser.id);
      return options.connect?.(browser, signal) ?? connection;
    },
    threadlinesOrigins: async () => THREADLINES,
  });
  return {
    signIn,
    chrome,
    panel,
    connection,
    written,
    sent,
    connected,
    closeTab: () => closeTab(),
  };
}

describe("ChromeSignIn", () => {
  it("copies the site's cookies from the profile its tab opened in, and no others", async () => {
    const { signIn, chrome, written, sent } = setup({
      chromeCookies: [
        chromeCookie("user_session", "github.com"),
        chromeCookie("prefs", ".github.com", { secure: false, httpOnly: false }),
        chromeCookie("gist", "gist.github.com"),
        chromeCookie("embedded", "github.com", { partitionKeyOpaque: true }),
        chromeCookie("bank", "bank.example"),
        chromeCookie("lookalike", "notgithub.com"),
        chromeCookie("tenant", "someone.github.io"),
      ],
    });
    expect(await signIn.start(TAB)).toEqual({
      status: "waiting",
      site: "github.com",
      browserLabel: "Google Chrome",
    });
    // Attaching would put the sign-in page under remote control.
    expect(sent.map((call) => call.method)).not.toContain("Target.attachToTarget");
    chrome.url = "https://github.com/dashboard#feed";
    expect(await signIn.finish(TAB)).toEqual({
      status: "copied",
      site: "github.com",
      browserLabel: "Google Chrome",
      url: "https://github.com/dashboard",
      skipped: 1,
    });
    expect(sent.at(-1)).toEqual({
      method: "Storage.getCookies",
      params: { browserContextId: "work-profile" },
    });
    expect(written.map((cookie) => [cookie.name, cookie.domain])).toEqual([
      // No domain: a host-only cookie stays one.
      ["user_session", undefined],
      ["prefs", "github.com"],
      ["gist", undefined],
    ]);
    expect(chrome.open).toBe(false);
    expect(await signIn.finish(TAB)).toEqual({ status: "ended" });
  });

  it("copies another site only once the user has agreed to that site", async () => {
    const { signIn, chrome, written } = setup({
      chromeCookies: [chromeCookie("sid", "github.com"), chromeCookie("sid", "other.example")],
    });
    await signIn.start(TAB);
    chrome.url = "https://other.example/home";
    const question = { status: "other-site", site: "other.example", expectedSite: "github.com" };
    expect(await signIn.finish(TAB)).toEqual(question);
    expect(await signIn.finish(TAB, "github.com")).toEqual(question);
    expect(written).toEqual([]);
    // That site it is, even if Chrome has gone back in the meantime.
    chrome.url = "https://github.com/dashboard";
    expect(await signIn.finish(TAB, "other.example")).toMatchObject({
      status: "copied",
      site: "other.example",
      url: "https://other.example/home",
    });
    expect(written.map((cookie) => cookie.url)).toEqual(["https://other.example/"]);
  });

  it("keeps waiting when Chrome has nothing for the site", async () => {
    const { signIn, chrome, written } = setup({ chromeCookies: [chromeCookie("x", "a.example")] });
    await signIn.start(TAB);
    expect(await signIn.finish(TAB)).toEqual({ status: "nothing-to-copy", site: "github.com" });
    expect(written).toEqual([]);
    expect(chrome.open).toBe(true);
  });

  it("writes nothing once it is cancelled, replaced or its tab is closed", async () => {
    for (const stop of [
      (flow: ReturnType<typeof setup>) => flow.signIn.cancel(TAB),
      (flow: ReturnType<typeof setup>) => void flow.signIn.start(TAB).catch(() => undefined),
      (flow: ReturnType<typeof setup>) => flow.closeTab(),
    ]) {
      const flow = setup({ chromeCookies: [chromeCookie("sid", "github.com")] });
      await flow.signIn.start(TAB);
      flow.chrome.beforeCookies = () => stop(flow);
      expect(await flow.signIn.finish(TAB)).toEqual({ status: "ended" });
      expect(flow.written).toEqual([]);
      expect(flow.chrome.open).toBe(false);
    }
  });

  it("never leaves half a sign-in behind once it has begun writing one", async () => {
    const { signIn, panel, written } = setup({
      chromeCookies: [chromeCookie("sid", "github.com"), chromeCookie("csrf", "github.com")],
    });
    await signIn.start(TAB);
    panel.beforeWrite = () => signIn.cancel(TAB);
    panel.flush = () => Promise.reject(new Error("disk full"));
    expect(await signIn.finish(TAB)).toMatchObject({ status: "copied", skipped: 0 });
    expect(written.map((cookie) => cookie.name)).toEqual(["sid", "csrf"]);
  });

  it("still copies after the Chrome tab is closed, but not after Chrome is", async () => {
    const { signIn, chrome, written } = setup({
      chromeCookies: [chromeCookie("sid", "github.com")],
    });
    await signIn.start(TAB);
    chrome.tabOpen = false;
    expect(await signIn.finish(TAB)).toMatchObject({
      status: "copied",
      url: "https://github.com/login",
    });
    expect(written).toHaveLength(1);

    const closed = setup({ chromeCookies: [chromeCookie("sid", "github.com")] });
    await closed.signIn.start(TAB);
    closed.chrome.open = false;
    expect(await closed.signIn.finish(TAB)).toEqual({ status: "ended" });
    expect(closed.written).toEqual([]);
  });

  it("never reaches Threadlines or a local server", async () => {
    for (const page of [
      "https://app.threadlines.dev/",
      "https://mac.tail1234.ts.net:8443/",
      "http://localhost:5173/",
      "file:///etc/passwd",
    ]) {
      const { signIn, connected } = setup({ page });
      expect(await signIn.start(TAB)).toEqual({ status: "unsupported" });
      expect(connected).toEqual([]);
    }

    // Cookies ignore ports, so another page on Threadlines' host has its too.
    const neighbor = setup({
      page: "https://mac.tail1234.ts.net/",
      chromeCookies: [chromeCookie("threadlines_session", "mac.tail1234.ts.net")],
    });
    await neighbor.signIn.start(TAB);
    expect(await neighbor.signIn.finish(TAB)).toMatchObject({ status: "nothing-to-copy" });
    expect(neighbor.written).toEqual([]);

    const moved = setup({});
    await moved.signIn.start(TAB);
    moved.chrome.url = "https://app.threadlines.dev/";
    expect(await moved.signIn.finish(TAB, "threadlines.dev")).toMatchObject({
      status: "unsupported-page",
    });
  });

  it("goes past a closed browser's leftovers, and says when none is open or allowed", async () => {
    const browsers = [ready("chrome", "Google Chrome"), ready("brave", "Brave")];
    const refuse = (code: string) => async () => {
      throw new CdpError(code, code);
    };
    const other = setup({ browsers });
    const stale = setup({
      browsers,
      connect: async (browser) =>
        browser.id === "chrome" ? refuse("CHROME_NOT_LISTENING")() : other.connection,
    });
    expect(await stale.signIn.start(TAB)).toMatchObject({ browserLabel: "Brave" });

    const closed = setup({ browsers, connect: refuse("CHROME_NOT_LISTENING") });
    expect(await closed.signIn.start(TAB)).toEqual({
      status: "not-running",
      browserLabel: "Google Chrome",
    });

    const denied = setup({ browsers, connect: refuse("CHROME_CONSENT_DENIED") });
    expect(await denied.signIn.start(TAB)).toEqual({
      status: "not-allowed",
      browserLabel: "Google Chrome",
    });
    expect(denied.connected).toEqual(["chrome"]);
  });
});

describe("pageToSignInOn", () => {
  const google =
    "https://accounts.google.com/v3/signin/identifier?client_id=1&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback";
  it.each([
    ["the page itself", ["https://github.com/login"], "https://github.com/login"],
    [
      "the app that handed off to a sign-in page",
      ["https://app.example.com/login", google],
      "https://app.example.com/login",
    ],
    ["where the hand-off returns to, opened directly", [google], "https://app.example.com/"],
    [
      "the Google app behind Google's own sign-in page",
      ["https://mail.google.com/mail", "https://accounts.google.com/v3/signin/identifier"],
      "https://mail.google.com/mail",
    ],
    [
      "Google's front page, opened directly",
      ["https://accounts.google.com/v3/signin/identifier?dsh=1"],
      "https://accounts.google.com/",
    ],
    [
      "the Google app its sign-in page goes on to, not an unrelated page before it",
      [
        "https://docs.python.org/",
        "https://accounts.google.com/v3/signin/identifier?service=mail&continue=https%3A%2F%2Fmail.google.com%2Fmail%2F",
      ],
      "https://mail.google.com/mail/",
    ],
    [
      "where the hand-off returns to, after a local server",
      ["https://docs.python.org/", "http://localhost:3000/", google],
      "https://app.example.com/",
    ],
    ["nothing on a blank tab", ["about:blank"], null],
  ])("opens %s", (_name, history, expected) => {
    expect(pageToSignInOn(history, history.length - 1)).toBe(expected);
  });

  it("does not take a one-time answer back to the panel", () => {
    expect(pageAfterSignIn("https://app.example.com/callback?code=abc&state=1")).toBe(
      "https://app.example.com/",
    );
  });
});
