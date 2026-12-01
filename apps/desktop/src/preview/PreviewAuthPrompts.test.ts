import type {
  DesktopPreviewAuthPromptDismiss,
  DesktopPreviewAuthPromptRequest,
} from "@threadlines/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import type * as Electron from "electron";

vi.mock("electron", () => ({
  app: {
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
  },
  dialog: {
    showMessageBox: vi.fn(),
  },
  session: {
    defaultSession: {},
  },
}));

import { authChallengeCoalesceKey, makePreviewAuthPromptController } from "./PreviewAuthPrompts.ts";
import { makePreviewPopupRegistry } from "./PreviewPopups.ts";

function makeFakeEmitter() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
    }),
    once: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      const wrapped = (...args: unknown[]) => {
        listeners.get(event)?.delete(wrapped);
        fn(...args);
      };
      const set = listeners.get(event) ?? new Set();
      set.add(wrapped);
      listeners.set(event, set);
    }),
    removeListener: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(fn);
    }),
    emit: (event: string, ...args: unknown[]) => {
      const set = listeners.get(event);
      if (set === undefined) return;
      for (const fn of Array.from(set)) {
        fn(...args);
      }
    },
  };
}

function makeFakeWebContents(id: number) {
  const emitter = makeFakeEmitter();
  let destroyed = false;
  return {
    id,
    isDestroyed: () => destroyed,
    destroy: () => {
      destroyed = true;
      emitter.emit("destroyed");
    },
    ...emitter,
  };
}

function makeFakeWindow(contentsId = 1) {
  const emitter = makeFakeEmitter();
  const webContents = makeFakeWebContents(contentsId);
  let destroyed = false;
  let parent: Electron.BrowserWindow | null = null;
  const win = {
    webContents,
    isDestroyed: () => destroyed,
    focus: vi.fn(),
    show: vi.fn(),
    setParentWindow: vi.fn((next: Electron.BrowserWindow | null) => {
      parent = next;
    }),
    getParentWindow: () => parent,
    closeWindow: () => {
      destroyed = true;
      emitter.emit("closed");
    },
    ...emitter,
  };
  return win;
}

function makeLoginEvent() {
  const event = {
    defaultPrevented: false,
    preventDefault: vi.fn(() => {
      event.defaultPrevented = true;
    }),
  };
  return event;
}

const basicAuthInfo: Electron.AuthInfo = {
  isProxy: false,
  scheme: "basic",
  host: "staging.example.com",
  port: 443,
  realm: "Staging Area",
};

const basicDetails: Electron.AuthenticationResponseDetails = {
  url: "https://staging.example.com/dashboard",
  pid: 123,
  isRequestForNavigation: true,
  firstAuthAttempt: true,
};

describe("PreviewAuthPrompts", () => {
  it("prompts for preview HTTP auth and resolves with submitted credentials", () => {
    const mainWin = makeFakeWindow(1);
    const guest = makeFakeWebContents(10);
    const prompts: DesktopPreviewAuthPromptRequest[] = [];
    const reveals = vi.fn();
    let seq = 0;

    const controller = makePreviewAuthPromptController({
      isPreviewContents: () => true,
      isLoopbackProxyAuth: () => false,
      popupEntryFor: () => undefined,
      holdAbovePopups: () => () => {},
      resolveTargetWindow: () => mainWin as unknown as Electron.BrowserWindow,
      revealWindow: reveals,
      sendPrompt: (_win, req) => prompts.push(req),
      sendDismiss: () => {},
      createRequestId: () => `req-${++seq}`,
    });

    const event = makeLoginEvent();
    const callback = vi.fn();
    controller.handleLogin(
      event as unknown as Electron.Event,
      guest as unknown as Electron.WebContents,
      basicDetails,
      basicAuthInfo,
      callback,
    );

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(reveals).toHaveBeenCalledWith(mainWin);
    expect(prompts).toEqual([
      {
        requestId: "req-1",
        webContentsId: 10,
        url: "https://staging.example.com/dashboard",
        host: "staging.example.com",
        port: 443,
        realm: "Staging Area",
        scheme: "basic",
        isProxy: false,
        firstAuthAttempt: true,
      },
    ]);

    controller.resolve({
      requestId: "req-1",
      credentials: { username: "alice", password: "secret" },
    });
    expect(callback).toHaveBeenCalledWith("alice", "secret");
  });

  it("coalesces concurrent challenges for the same page and scheme, but isolates tabs and schemes", () => {
    const mainWin = makeFakeWindow(1);
    const guestA = makeFakeWebContents(10);
    const guestB = makeFakeWebContents(11);
    const prompts: DesktopPreviewAuthPromptRequest[] = [];
    let seq = 0;

    const controller = makePreviewAuthPromptController({
      isPreviewContents: () => true,
      isLoopbackProxyAuth: () => false,
      popupEntryFor: () => undefined,
      holdAbovePopups: () => () => {},
      resolveTargetWindow: () => mainWin as unknown as Electron.BrowserWindow,
      revealWindow: () => {},
      sendPrompt: (_win, req) => prompts.push(req),
      sendDismiss: () => {},
      createRequestId: () => `req-${++seq}`,
    });

    const cb1 = vi.fn();
    const cb2 = vi.fn();
    const cbOtherTab = vi.fn();
    const cbDigest = vi.fn();

    controller.handleLogin(
      makeLoginEvent() as unknown as Electron.Event,
      guestA as unknown as Electron.WebContents,
      basicDetails,
      basicAuthInfo,
      cb1,
    );
    controller.handleLogin(
      makeLoginEvent() as unknown as Electron.Event,
      guestA as unknown as Electron.WebContents,
      { ...basicDetails, url: "https://staging.example.com/api/me", isRequestForNavigation: false },
      basicAuthInfo,
      cb2,
    );
    // Different tab must not share credentials with guestA.
    controller.handleLogin(
      makeLoginEvent() as unknown as Electron.Event,
      guestB as unknown as Electron.WebContents,
      basicDetails,
      basicAuthInfo,
      cbOtherTab,
    );
    // Different auth scheme on guestA must get its own prompt.
    controller.handleLogin(
      makeLoginEvent() as unknown as Electron.Event,
      guestA as unknown as Electron.WebContents,
      basicDetails,
      { ...basicAuthInfo, scheme: "digest" },
      cbDigest,
    );

    expect(prompts.map((p) => p.requestId)).toEqual(["req-1", "req-2", "req-3"]);

    controller.resolve({
      requestId: "req-1",
      credentials: { username: "u", password: "p" },
    });
    expect(cb1).toHaveBeenCalledWith("u", "p");
    expect(cb2).toHaveBeenCalledWith("u", "p");
    expect(cbOtherTab).not.toHaveBeenCalled();
    expect(cbDigest).not.toHaveBeenCalled();

    // Cancelling req-2 calls callback with no arguments.
    controller.resolve({ requestId: "req-2", credentials: null });
    expect(cbOtherTab).toHaveBeenCalledWith();
    expect(cbDigest).not.toHaveBeenCalled();
  });

  it("ignores loopback tunnel proxy auth, non-preview contents, and already-handled events", () => {
    const mainWin = makeFakeWindow(1);
    const startupWinContents = makeFakeWebContents(2);
    const guest = makeFakeWebContents(10);
    const sendPrompt = vi.fn();

    const controller = makePreviewAuthPromptController({
      isPreviewContents: (contents) => contents.id === 10,
      isLoopbackProxyAuth: (auth) =>
        auth.isProxy && auth.host === "127.0.0.1" && auth.port === 9999,
      popupEntryFor: () => undefined,
      holdAbovePopups: () => () => {},
      resolveTargetWindow: () => mainWin as unknown as Electron.BrowserWindow,
      revealWindow: () => {},
      sendPrompt,
      sendDismiss: () => {},
    });

    // Loopback proxy auth ignored.
    const e1 = makeLoginEvent();
    controller.handleLogin(
      e1 as unknown as Electron.Event,
      guest as unknown as Electron.WebContents,
      basicDetails,
      { isProxy: true, scheme: "basic", host: "127.0.0.1", port: 9999, realm: "" },
      vi.fn(),
    );
    expect(e1.preventDefault).not.toHaveBeenCalled();

    // Non-preview window (e.g. startup status window) ignored.
    const e2 = makeLoginEvent();
    controller.handleLogin(
      e2 as unknown as Electron.Event,
      startupWinContents as unknown as Electron.WebContents,
      basicDetails,
      basicAuthInfo,
      vi.fn(),
    );
    expect(e2.preventDefault).not.toHaveBeenCalled();

    // Null webContents ignored.
    const e3 = makeLoginEvent();
    controller.handleLogin(
      e3 as unknown as Electron.Event,
      null,
      basicDetails,
      basicAuthInfo,
      vi.fn(),
    );
    expect(e3.preventDefault).not.toHaveBeenCalled();

    // Already prevented event ignored.
    const e4 = makeLoginEvent();
    e4.defaultPrevented = true;
    controller.handleLogin(
      e4 as unknown as Electron.Event,
      guest as unknown as Electron.WebContents,
      basicDetails,
      basicAuthInfo,
      vi.fn(),
    );
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it("cancels and dismisses pending prompts on page navigation, destruction, or app renderer reload", () => {
    const mainWin = makeFakeWindow(1);
    const guest = makeFakeWebContents(10);
    const dismissed: DesktopPreviewAuthPromptDismiss[] = [];
    let seq = 0;

    const controller = makePreviewAuthPromptController({
      isPreviewContents: () => true,
      isLoopbackProxyAuth: () => false,
      popupEntryFor: () => undefined,
      holdAbovePopups: () => () => {},
      resolveTargetWindow: () => mainWin as unknown as Electron.BrowserWindow,
      revealWindow: () => {},
      sendPrompt: () => {},
      sendDismiss: (_win, d) => dismissed.push(d),
      createRequestId: () => `req-${++seq}`,
    });

    // Main-frame navigation cancels pending prompt.
    const cbNav = vi.fn();
    controller.handleLogin(
      makeLoginEvent() as unknown as Electron.Event,
      guest as unknown as Electron.WebContents,
      basicDetails,
      basicAuthInfo,
      cbNav,
    );
    guest.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(cbNav).toHaveBeenCalledWith();
    expect(dismissed).toEqual([{ requestId: "req-1" }]);

    // App renderer reload (did-navigate on main window) cancels pending prompt.
    const cbReload = vi.fn();
    controller.handleLogin(
      makeLoginEvent() as unknown as Electron.Event,
      guest as unknown as Electron.WebContents,
      basicDetails,
      basicAuthInfo,
      cbReload,
    );
    mainWin.webContents.emit("did-navigate");
    expect(cbReload).toHaveBeenCalledWith();
    expect(dismissed).toEqual([{ requestId: "req-1" }, { requestId: "req-2" }]);

    // Destroying the preview page cancels pending prompt.
    const cbDestroy = vi.fn();
    controller.handleLogin(
      makeLoginEvent() as unknown as Electron.Event,
      guest as unknown as Electron.WebContents,
      basicDetails,
      basicAuthInfo,
      cbDestroy,
    );
    guest.destroy();
    expect(cbDestroy).toHaveBeenCalledWith();
    expect(dismissed).toEqual([
      { requestId: "req-1" },
      { requestId: "req-2" },
      { requestId: "req-3" },
    ]);
  });

  it("suspends child popup parentage while an auth modal is open without dropping popup counts", () => {
    const mainWin = makeFakeWindow(1);
    const popupA = makeFakeWindow(20);
    const popupB = makeFakeWindow(21);
    const popups = makePreviewPopupRegistry();

    popups.register({
      popup: popupA as unknown as Electron.BrowserWindow,
      parent: mainWin as unknown as Electron.BrowserWindow,
      project: "proj-1",
      openerWebContentsId: 10,
    });
    popups.register({
      popup: popupB as unknown as Electron.BrowserWindow,
      parent: mainWin as unknown as Electron.BrowserWindow,
      project: "proj-1",
      openerWebContentsId: 10,
    });
    expect(popups.countForProject("proj-1")).toBe(2);

    const prompts: DesktopPreviewAuthPromptRequest[] = [];
    const controller = makePreviewAuthPromptController({
      isPreviewContents: () => true,
      isLoopbackProxyAuth: () => false,
      popupEntryFor: (contents) => popups.entryForContents(contents),
      holdAbovePopups: (parent, req) => popups.holdAbovePopups(parent, req),
      resolveTargetWindow: () => mainWin as unknown as Electron.BrowserWindow,
      revealWindow: () => {},
      sendPrompt: (_win, req) => prompts.push(req),
      sendDismiss: () => {},
      createRequestId: () => "req-popup",
    });

    const cb = vi.fn();
    controller.handleLogin(
      makeLoginEvent() as unknown as Electron.Event,
      popupA.webContents as unknown as Electron.WebContents,
      basicDetails,
      basicAuthInfo,
      cb,
    );

    // Both sibling popups detached so mainWindow's modal is uncovered, yet count stays 2.
    expect(popupA.setParentWindow).toHaveBeenLastCalledWith(null);
    expect(popupB.setParentWindow).toHaveBeenLastCalledWith(null);
    expect(popups.countForProject("proj-1")).toBe(2);
    expect(popups.isHoldingAbovePopups(mainWin as unknown as Electron.BrowserWindow)).toBe(true);
    expect(prompts[0]?.openerWebContentsId).toBe(10);

    // A popup created during the modal stays hidden until the modal closes, while still counted.
    const popupC = makeFakeWindow(22);
    popups.register({
      popup: popupC as unknown as Electron.BrowserWindow,
      parent: mainWin as unknown as Electron.BrowserWindow,
      project: "proj-1",
      openerWebContentsId: 10,
    });
    expect(popups.countForProject("proj-1")).toBe(3);
    expect(popupC.show).not.toHaveBeenCalled();

    controller.resolve({ requestId: "req-popup", credentials: { username: "a", password: "b" } });

    // Parentage restored, deferred popup shown, and requesting popup re-focused.
    expect(popups.isHoldingAbovePopups(mainWin as unknown as Electron.BrowserWindow)).toBe(false);
    expect(popupA.setParentWindow).toHaveBeenLastCalledWith(mainWin);
    expect(popupB.setParentWindow).toHaveBeenLastCalledWith(mainWin);
    expect(popupC.setParentWindow).toHaveBeenLastCalledWith(mainWin);
    expect(popupC.show).toHaveBeenCalledTimes(1);
    expect(popupA.focus).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith("a", "b");
  });

  it("differentiates proxy vs origin, scheme, and HTTP vs HTTPS origin in coalesce key", () => {
    const httpsKey = authChallengeCoalesceKey(
      10,
      { ...basicAuthInfo, port: 8080 },
      "https://staging.example.com:8080/a",
    );
    const httpKey = authChallengeCoalesceKey(
      10,
      { ...basicAuthInfo, port: 8080 },
      "http://staging.example.com:8080/a",
    );
    const proxyKey = authChallengeCoalesceKey(
      10,
      { ...basicAuthInfo, isProxy: true, port: 8080 },
      "https://staging.example.com:8080/a",
    );
    const digestKey = authChallengeCoalesceKey(
      10,
      { ...basicAuthInfo, scheme: "digest", port: 8080 },
      "https://staging.example.com:8080/a",
    );
    expect(httpsKey).not.toBe(httpKey);
    expect(httpsKey).not.toBe(proxyKey);
    expect(httpsKey).not.toBe(digestKey);
  });
});
