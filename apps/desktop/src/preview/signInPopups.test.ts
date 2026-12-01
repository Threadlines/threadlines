import { describe, expect, it, vi } from "vite-plus/test";
import type * as Electron from "electron";

import {
  buildPostLoadOptions,
  isSignInPopupRequest,
  setUpSignInPopup,
  signInPopupWindowOptions,
  type SignInPopupAnswer,
  type SignInPopupCertificateRefusal,
  type SignInPopupHost,
} from "./signInPopups.ts";

describe("isSignInPopupRequest", () => {
  it("opens real pop-ups for sign-in flows while keeping ordinary links as tabs", () => {
    const popup = { disposition: "new-window", features: "width=500,height=600" };
    expect(isSignInPopupRequest({ ...popup, url: "https://accounts.example.com/o/auth" })).toBe(
      true,
    );
    // Opened blank (or empty URL) and pointed at the provider once the library knows where.
    expect(isSignInPopupRequest({ ...popup, url: "about:blank" })).toBe(true);
    expect(isSignInPopupRequest({ ...popup, url: "" })).toBe(true);
    expect(
      isSignInPopupRequest({ disposition: "foreground-tab", features: "", url: "about:blank" }),
    ).toBe(true);
    expect(isSignInPopupRequest({ disposition: "foreground-tab", features: "", url: "" })).toBe(
      true,
    );
    expect(isSignInPopupRequest({ ...popup, url: "javascript:alert(1)" })).toBe(false);

    // Featureless named window (e.g. window.open(url, "login")).
    expect(
      isSignInPopupRequest({
        disposition: "foreground-tab",
        features: "",
        frameName: "login",
        url: "https://sso.example.com/auth",
      }),
    ).toBe(true);

    // Non-noopener features on foreground-tab (e.g. scrollbars=yes, noopener=no).
    expect(
      isSignInPopupRequest({
        disposition: "foreground-tab",
        features: "scrollbars=yes,resizable=yes",
        url: "https://sso.example.com/auth",
      }),
    ).toBe(true);
    expect(
      isSignInPopupRequest({
        disposition: "foreground-tab",
        features: "noopener=no",
        url: "https://sso.example.com/auth",
      }),
    ).toBe(true);
    // Explicit noopener severs window.opener, so it stays a panel tab.
    expect(
      isSignInPopupRequest({
        disposition: "foreground-tab",
        features: "noopener,noreferrer",
        url: "https://docs.example.com/",
      }),
    ).toBe(false);

    // Form POST to a new window (e.g. SAML / OIDC form_post) needs a real window to keep its body.
    expect(
      isSignInPopupRequest({
        disposition: "foreground-tab",
        features: "",
        url: "https://idp.example.com/saml",
        postBody: {
          contentType: "application/x-www-form-urlencoded",
          data: [{ type: "rawData", bytes: Buffer.from("SAMLRequest=abc") }],
        },
      }),
    ).toBe(true);

    // Ordinary Shift-click, target="_blank", and background-tab links stay panel tabs.
    expect(
      isSignInPopupRequest({ disposition: "new-window", features: "", url: "https://a.test/" }),
    ).toBe(false);
    expect(
      isSignInPopupRequest({
        disposition: "foreground-tab",
        features: "",
        frameName: "_blank",
        url: "https://a.test/",
      }),
    ).toBe(false);
    expect(
      isSignInPopupRequest({
        disposition: "background-tab",
        features: "",
        frameName: "login",
        url: "https://a.test/",
      }),
    ).toBe(false);
  });
});

describe("buildPostLoadOptions", () => {
  it("preserves POST data and Content-Type header, including multipart boundary", () => {
    const data: Electron.PostBody["data"] = [{ type: "rawData", bytes: Buffer.from("a=1") }];
    expect(
      buildPostLoadOptions({
        contentType: "application/x-www-form-urlencoded",
        data,
      }),
    ).toEqual({
      postData: data,
      extraHeaders: "Content-Type: application/x-www-form-urlencoded",
    });
    expect(
      buildPostLoadOptions({
        contentType: "multipart/form-data",
        boundary: "----boundary",
        data,
      }),
    ).toEqual({
      postData: data,
      extraHeaders: "Content-Type: multipart/form-data; boundary=----boundary",
    });
    // Rejects CR/LF injection in contentType.
    expect(
      buildPostLoadOptions({
        contentType: "text/plain\r\nX-Injected: 1",
        data,
      }),
    ).toEqual({ postData: data });
  });
});

describe("signInPopupWindowOptions", () => {
  it("takes only the size from the page, so the frame and title always show", () => {
    const parent = {
      getBounds: () => ({ x: 100, y: 50, width: 1400, height: 900 }),
    } as Electron.BrowserWindow;

    const options = signInPopupWindowOptions(
      {
        width: 480,
        height: 20,
        x: -4000,
        y: -4000,
        frame: false,
        alwaysOnTop: true,
        titleBarStyle: "hidden",
        webPreferences: { sandbox: false, preload: "/evil.js", contextIsolation: false },
      },
      parent,
    );

    expect(options).toMatchObject({ width: 480, height: 320, x: 560, y: 340, parent });
    expect(options).not.toHaveProperty("frame");
    expect(options).not.toHaveProperty("alwaysOnTop");
    expect(options).not.toHaveProperty("titleBarStyle");
    expect(options.webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    });
    expect(options.webPreferences).not.toHaveProperty("preload");
  });
});

describe("setUpSignInPopup", () => {
  /** A pop-up window and the app around it, with each question's answer held until given. */
  function harness(initialRequest?: {
    readonly postBody?: Electron.PostBody | null;
    readonly referrer?: Electron.Referrer | null;
  }) {
    const contentsHandlers = new Map<string, (...args: unknown[]) => void>();
    let windowOpenHandler: Parameters<Electron.WebContents["setWindowOpenHandler"]>[0] = () => ({
      action: "deny",
    });
    let closedHandler = () => {};
    const contents = {
      id: 31,
      getURL: () => "about:blank",
      getTitle: () => "",
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        contentsHandlers.set(event, handler);
      }),
      setWindowOpenHandler: vi.fn((handler: typeof windowOpenHandler) => {
        windowOpenHandler = handler;
      }),
      loadURL: vi.fn(() => Promise.resolve()),
    };
    let destroyed = false;
    const popup = {
      webContents: contents,
      on: vi.fn(),
      once: vi.fn((event: string, handler: () => void) => {
        if (event === "closed") closedHandler = handler;
      }),
      isDestroyed: () => destroyed,
      destroy: vi.fn(() => {
        destroyed = true;
        closedHandler();
      }),
      setTitle: vi.fn(),
    };
    let refuse: (url: string, host: string) => void = () => {};
    let refuseCert: SignInPopupCertificateRefusal = () => {};
    const questions: Array<{
      host: string;
      signal: AbortSignal;
      answer: (answer: SignInPopupAnswer) => Promise<void>;
    }> = [];
    const certQuestions: Array<{
      host: string;
      error: string;
      signal: AbortSignal;
      answer: (trusted: boolean) => Promise<void>;
    }> = [];
    const host = {
      guard: vi.fn((_contents, onRefused, onUntrustedCertificate) => {
        refuse = onRefused;
        refuseCert = onUntrustedCertificate;
      }),
      ask: vi.fn(
        (_popup, site: string, signal: AbortSignal) =>
          new Promise<SignInPopupAnswer>((resolve) => {
            questions.push({
              host: site,
              signal,
              // Settled, then a turn for the answer to be acted on.
              answer: (answer) => {
                resolve(answer);
                return new Promise((done) => setTimeout(done, 0));
              },
            });
          }),
      ),
      askCertificate: vi.fn(
        (_popup, site: string, error: string, signal: AbortSignal) =>
          new Promise<boolean>((resolve) => {
            certQuestions.push({
              host: site,
              error,
              signal,
              answer: (trusted) => {
                resolve(trusted);
                return new Promise((done) => setTimeout(done, 0));
              },
            });
          }),
      ),
      allow: vi.fn(),
      trustCertificate: vi.fn(),
      openPopup: vi.fn((): Electron.WindowOpenHandlerResponse => ({ action: "allow" })),
      openInTab: vi.fn(),
      showContextMenu: vi.fn(),
      report: vi.fn(),
    } satisfies SignInPopupHost;
    setUpSignInPopup(
      popup as unknown as Electron.BrowserWindow,
      "https://accounts.example.com/o/auth",
      host,
      initialRequest,
    );
    return {
      popup,
      contents,
      host,
      questions,
      certQuestions,
      refuse: (url: string, site: string) => refuse(url, site),
      refuseCert: (
        url: string,
        site: string,
        fingerprint: string,
        error: string,
        decide: (trust: boolean) => void,
      ) => refuseCert(url, site, fingerprint, error, decide),
      openWindow: (details: Partial<Electron.HandlerDetails>) =>
        windowOpenHandler({
          url: "https://idp.example.com/step2",
          frameName: "",
          features: "",
          disposition: "foreground-tab",
          referrer: { url: "", policy: "default" },
          ...details,
        }),
      navigate: (url: string) =>
        contentsHandlers.get("did-start-navigation")?.({
          url,
          isMainFrame: true,
          isSameDocument: false,
        }),
    };
  }

  it("opens a refused site once the user allows it, and only that site", async () => {
    const { contents, host, questions, refuse } = harness();

    refuse("https://accounts.example.com/o/auth", "accounts.example.com");
    // The page moves on within the same site: the same question covers it.
    refuse("https://accounts.example.com/o/auth?step=2", "accounts.example.com");
    expect(questions.map((question) => question.host)).toEqual(["accounts.example.com"]);

    await questions[0]!.answer("allowSite");

    expect(host.allow).toHaveBeenCalledWith("accounts.example.com", false);
    expect(contents.loadURL).toHaveBeenCalledWith("https://accounts.example.com/o/auth?step=2");
  });

  it("replays the initial POST body and referrer after site approval instead of downgrading to GET", async () => {
    const postBody: Electron.PostBody = {
      contentType: "application/x-www-form-urlencoded",
      data: [{ type: "rawData", bytes: Buffer.from("SAMLRequest=payload") }],
    };
    const referrer: Electron.Referrer = {
      url: "https://app.example.com/login",
      policy: "strict-origin-when-cross-origin",
    };
    const { contents, questions, refuse } = harness({ postBody, referrer });

    refuse("https://accounts.example.com/o/auth", "accounts.example.com");
    await questions[0]!.answer("allowSite");

    expect(contents.loadURL).toHaveBeenCalledWith("https://accounts.example.com/o/auth", {
      postData: postBody.data,
      extraHeaders: "Content-Type: application/x-www-form-urlencoded",
      httpReferrer: referrer,
    });
  });

  it("asks again when the page moves to another site, and never loads the first", async () => {
    const { popup, contents, host, questions, refuse } = harness();

    refuse("https://accounts.example.com/o/auth", "accounts.example.com");
    refuse("https://elsewhere.test/login", "elsewhere.test");

    // The first question is taken back; an answer to it now does nothing.
    expect(questions[0]!.signal.aborted).toBe(true);
    await questions[0]!.answer("allowSite");
    expect(host.allow).not.toHaveBeenCalled();
    expect(contents.loadURL).not.toHaveBeenCalled();

    // Saying no to the site it is on now ends the sign-in.
    expect(questions[1]!.host).toBe("elsewhere.test");
    await questions[1]!.answer("decline");
    expect(popup.destroy).toHaveBeenCalled();
    expect(contents.loadURL).not.toHaveBeenCalled();
  });

  it("takes the question back when the page heads to another site, even an allowed one", async () => {
    const { contents, host, questions, refuse, navigate } = harness();

    refuse("https://accounts.example.com/o/auth", "accounts.example.com");
    navigate("http://localhost:5173/callback");

    expect(questions[0]!.signal.aborted).toBe(true);
    await questions[0]!.answer("allowSite");
    expect(host.allow).not.toHaveBeenCalled();
    expect(contents.loadURL).not.toHaveBeenCalled();
  });

  it("trusts an untrusted local certificate in-place by settling the original callback", async () => {
    const { contents, host, certQuestions, refuseCert } = harness();
    const decide = vi.fn();

    refuseCert(
      "https://auth.local/saml",
      "auth.local",
      "sha256/abc",
      "net::ERR_CERT_AUTHORITY_INVALID",
      decide,
    );
    expect(certQuestions).toHaveLength(1);

    await certQuestions[0]!.answer(true);

    expect(host.trustCertificate).toHaveBeenCalledWith("auth.local", "sha256/abc");
    expect(decide).toHaveBeenCalledWith(true);
    // Original in-flight request continues directly; loadURL is not called.
    expect(contents.loadURL).not.toHaveBeenCalled();
  });

  it("settles a pending certificate callback with false if the pop-up closes", () => {
    const { popup, certQuestions, refuseCert } = harness();
    const decide = vi.fn();

    refuseCert(
      "https://auth.local/saml",
      "auth.local",
      "sha256/abc",
      "net::ERR_CERT_AUTHORITY_INVALID",
      decide,
    );
    popup.destroy();

    expect(certQuestions[0]!.signal.aborted).toBe(true);
    expect(decide).toHaveBeenCalledWith(false);
  });

  it("delegates nested sign-in pop-ups to openPopup and ordinary links to openInTab", () => {
    const { host, openWindow } = harness();

    const nested = openWindow({
      url: "https://idp.example.com/mfa",
      disposition: "new-window",
      features: "width=420,height=560",
    });
    expect(nested).toEqual({ action: "allow" });
    expect(host.openPopup).toHaveBeenCalledTimes(1);
    expect(host.openInTab).not.toHaveBeenCalled();

    const tab = openWindow({
      url: "https://idp.example.com/help",
      disposition: "foreground-tab",
      features: "",
      frameName: "",
    });
    expect(tab).toEqual({ action: "deny" });
    expect(host.openInTab).toHaveBeenCalledWith("https://idp.example.com/help", false);
  });

  it("tells the panel when it opens and closes, and drops its question on closing", () => {
    const { popup, host, questions, refuse } = harness();
    expect(host.report).toHaveBeenCalledWith(31, "https://accounts.example.com/o/auth", true);

    refuse("https://accounts.example.com/o/auth", "accounts.example.com");
    popup.destroy();

    expect(questions[0]!.signal.aborted).toBe(true);
    expect(host.report).toHaveBeenLastCalledWith(31, "https://accounts.example.com/o/auth", false);
  });
});
