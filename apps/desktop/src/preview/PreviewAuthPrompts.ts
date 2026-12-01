/**
 * HTTP authentication (401 WWW-Authenticate / 407 proxy auth) and client
 * certificate prompts for the in-app browser and its sign-in pop-ups.
 *
 * Electron has no built-in HTTP Basic/Digest/NTLM login modal: without a
 * `login` listener calling `event.preventDefault()`, every auth challenge is
 * silently cancelled and the page lands on 401. Similarly, unhandled
 * `select-client-certificate` events auto-pick the first certificate without
 * asking.
 *
 * Only preview pages and adopted sign-in pop-ups (identified by
 * `PreviewScopes.scopeOf`) are handled here. Threadlines' own loopback tunnel
 * proxy auth is left to `PreviewLoopbackProxy`, and non-preview windows (such
 * as the app window and startup status window) are untouched.
 */
import type {
  DesktopPreviewAuthPromptDismiss,
  DesktopPreviewAuthPromptRequest,
  DesktopPreviewAuthPromptResolutionInput,
} from "@threadlines/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { app, BrowserWindow, type WebContents } from "electron";
import { randomUUID } from "node:crypto";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { isAppWindow } from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import { chooseClientCertificate } from "./previewClientCerts.ts";
import * as PreviewLoopbackProxy from "./PreviewLoopbackProxy.ts";
import * as PreviewPopups from "./PreviewPopups.ts";
import * as PreviewScopes from "./PreviewScopes.ts";

export interface PreviewAuthPromptsShape {
  /** Delivers the user's credentials (or null on cancel) to the pending login callback(s). */
  readonly resolve: (input: DesktopPreviewAuthPromptResolutionInput) => Effect.Effect<void>;
}

export class PreviewAuthPrompts extends Context.Service<
  PreviewAuthPrompts,
  PreviewAuthPromptsShape
>()("@threadlines/desktop/preview/PreviewAuthPrompts") {}

type LoginCallback = (username?: string, password?: string) => void;

interface PendingAuthPrompt {
  readonly requestId: string;
  readonly key: string;
  readonly callbacks: LoginCallback[];
  readonly targetWindow: Electron.BrowserWindow;
  readonly cleanup: () => void;
}

function normalizedOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin === "null" ? "" : parsed.origin.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Coalescing key for concurrent HTTP auth challenges on the same page.
 *
 * Scoped to one requesting `WebContents` plus challenger identity, scheme, and
 * (for 401 origin auth) the normalized request origin so simultaneous 401
 * subresources on one page share a single dialog, while separate tabs,
 * distinct schemes, or HTTP vs HTTPS origins never cross-send credentials.
 */
export function authChallengeCoalesceKey(
  webContentsId: number,
  authInfo: Pick<Electron.AuthInfo, "isProxy" | "scheme" | "host" | "port" | "realm">,
  requestUrl = "",
): string {
  return [
    String(webContentsId),
    authInfo.isProxy ? "proxy" : "origin",
    authInfo.isProxy ? "" : normalizedOrigin(requestUrl),
    authInfo.scheme.toLowerCase(),
    authInfo.host.toLowerCase(),
    String(authInfo.port),
    authInfo.realm,
  ].join("\0");
}

export interface PreviewAuthPromptControllerDeps {
  readonly isPreviewContents: (contents: WebContents) => boolean;
  readonly isLoopbackProxyAuth: (authInfo: Electron.AuthInfo) => boolean;
  readonly popupEntryFor: (contents: WebContents) => PreviewPopups.PreviewPopupEntry | undefined;
  readonly holdAbovePopups: PreviewPopups.PreviewPopupsShape["holdAbovePopups"];
  readonly resolveTargetWindow: (contents: WebContents) => Electron.BrowserWindow | null;
  readonly revealWindow: (window: Electron.BrowserWindow) => void;
  readonly sendPrompt: (
    window: Electron.BrowserWindow,
    request: DesktopPreviewAuthPromptRequest,
  ) => void;
  readonly sendDismiss: (
    window: Electron.BrowserWindow,
    dismiss: DesktopPreviewAuthPromptDismiss,
  ) => void;
  readonly createRequestId?: () => string;
}

export interface PreviewAuthPromptController {
  readonly handleLogin: (
    event: Electron.Event,
    contents: WebContents | null,
    details: Electron.AuthenticationResponseDetails,
    authInfo: Electron.AuthInfo,
    callback: LoginCallback,
  ) => void;
  readonly resolve: (input: DesktopPreviewAuthPromptResolutionInput) => void;
  readonly cancelAll: () => void;
}

/**
 * Pure controller behind `PreviewAuthPrompts` so unit tests can exercise
 * coalescing, navigation/destroy/reload cancellation, and popup parentage
 * without needing a running Electron process.
 */
export function makePreviewAuthPromptController(
  deps: PreviewAuthPromptControllerDeps,
): PreviewAuthPromptController {
  const pendingById = new Map<string, PendingAuthPrompt>();
  const pendingByKey = new Map<string, PendingAuthPrompt>();
  const createRequestId = deps.createRequestId ?? randomUUID;

  const settle = (
    entry: PendingAuthPrompt,
    credentials: { readonly username: string; readonly password: string } | null,
    notifyRendererDismiss: boolean,
  ) => {
    if (pendingById.get(entry.requestId) !== entry) return;
    pendingById.delete(entry.requestId);
    if (pendingByKey.get(entry.key) === entry) {
      pendingByKey.delete(entry.key);
    }
    entry.cleanup();
    if (notifyRendererDismiss && !entry.targetWindow.isDestroyed()) {
      deps.sendDismiss(entry.targetWindow, { requestId: entry.requestId });
    }
    for (const cb of entry.callbacks) {
      try {
        if (credentials === null) {
          cb();
        } else {
          cb(credentials.username, credentials.password);
        }
      } catch {
        // Ignore a callback whose underlying request already closed.
      }
    }
  };

  const handleLogin: PreviewAuthPromptController["handleLogin"] = (
    event,
    contents,
    details,
    authInfo,
    callback,
  ) => {
    if (event.defaultPrevented) return;
    if (deps.isLoopbackProxyAuth(authInfo)) return;
    if (contents === null || contents.isDestroyed() || !deps.isPreviewContents(contents)) return;

    event.preventDefault();

    const key = authChallengeCoalesceKey(contents.id, authInfo, details.url);
    const existing = pendingByKey.get(key);
    if (existing !== undefined) {
      existing.callbacks.push(callback);
      return;
    }

    const popupEntry = deps.popupEntryFor(contents);
    const targetWindow =
      popupEntry !== undefined && !popupEntry.parent.isDestroyed()
        ? popupEntry.parent
        : deps.resolveTargetWindow(contents);
    if (targetWindow === null || targetWindow.isDestroyed()) {
      callback();
      return;
    }

    const requestId = createRequestId();
    const releasePopupHold = deps.holdAbovePopups(targetWindow, popupEntry?.popup ?? null);

    let entry: PendingAuthPrompt;
    const cancelStale = () => settle(entry, null, true);
    const onPageNavigation = (navDetails: {
      readonly isMainFrame: boolean;
      readonly isSameDocument: boolean;
    }) => {
      if (navDetails.isMainFrame && !navDetails.isSameDocument) {
        cancelStale();
      }
    };

    const cleanup = () => {
      if (!contents.isDestroyed()) {
        contents.removeListener("destroyed", cancelStale);
        contents.removeListener("render-process-gone", cancelStale);
        contents.removeListener("did-start-navigation", onPageNavigation);
      }
      if (!targetWindow.isDestroyed()) {
        targetWindow.removeListener("closed", cancelStale);
        if (!targetWindow.webContents.isDestroyed()) {
          targetWindow.webContents.removeListener("did-navigate", cancelStale);
          targetWindow.webContents.removeListener("render-process-gone", cancelStale);
        }
      }
      releasePopupHold();
    };

    entry = {
      requestId,
      key,
      callbacks: [callback],
      targetWindow,
      cleanup,
    };

    pendingById.set(requestId, entry);
    pendingByKey.set(key, entry);

    contents.once("destroyed", cancelStale);
    contents.on("render-process-gone", cancelStale);
    contents.on("did-start-navigation", onPageNavigation);
    targetWindow.once("closed", cancelStale);
    targetWindow.webContents.on("did-navigate", cancelStale);
    targetWindow.webContents.on("render-process-gone", cancelStale);

    const request: DesktopPreviewAuthPromptRequest = {
      requestId,
      webContentsId: contents.id,
      ...(popupEntry === undefined ? {} : { openerWebContentsId: popupEntry.openerWebContentsId }),
      url: details.url,
      host: authInfo.host,
      port: authInfo.port,
      realm: authInfo.realm,
      scheme: authInfo.scheme,
      isProxy: authInfo.isProxy,
      firstAuthAttempt: details.firstAuthAttempt,
    };

    try {
      deps.revealWindow(targetWindow);
      deps.sendPrompt(targetWindow, request);
    } catch {
      settle(entry, null, false);
    }
  };

  return {
    handleLogin,
    resolve: (input) => {
      const entry = pendingById.get(input.requestId);
      if (entry === undefined) return;
      settle(entry, input.credentials, false);
    },
    cancelAll: () => {
      for (const entry of Array.from(pendingById.values())) {
        settle(entry, null, true);
      }
    },
  };
}

export const make = Effect.gen(function* PreviewAuthPromptsMake() {
  const scopes = yield* PreviewScopes.PreviewScopes;
  const loopbackProxy = yield* PreviewLoopbackProxy.PreviewLoopbackProxy;
  const popups = yield* PreviewPopups.PreviewPopups;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const context = yield* Effect.context<ElectronWindow.ElectronWindow>();
  const runSync = Effect.runSyncWith(context);

  const resolveTargetWindow = (contents: WebContents): Electron.BrowserWindow | null => {
    const embedder = contents.hostWebContents;
    if (embedder !== null && !embedder.isDestroyed()) {
      const owner = BrowserWindow.fromWebContents(embedder);
      if (owner !== null && isAppWindow(owner)) return owner;
    }
    const fallback = runSync(electronWindow.currentMainOrFirst);
    return Option.isSome(fallback) && !fallback.value.isDestroyed() ? fallback.value : null;
  };

  const controller = makePreviewAuthPromptController({
    isPreviewContents: (contents) => scopes.scopeOf(contents) !== null,
    isLoopbackProxyAuth: (authInfo) => loopbackProxy.isLoopbackProxyAuth(authInfo),
    popupEntryFor: (contents) => popups.entryForContents(contents),
    holdAbovePopups: (parent, requester) => popups.holdAbovePopups(parent, requester),
    resolveTargetWindow,
    revealWindow: (window) => {
      runSync(electronWindow.reveal(window));
    },
    sendPrompt: (window, request) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(IpcChannels.PREVIEW_AUTH_PROMPT_CHANNEL, request);
      }
    },
    sendDismiss: (window, dismiss) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(IpcChannels.PREVIEW_AUTH_PROMPT_DISMISS_CHANNEL, dismiss);
      }
    },
  });

  const onSelectClientCertificate = (
    event: Electron.Event,
    contents: WebContents | null,
    url: string,
    certificateList: Electron.Certificate[],
    callback: (certificate?: Electron.Certificate) => void,
  ) => {
    if (event.defaultPrevented) return;
    if (contents === null || contents.isDestroyed() || scopes.scopeOf(contents) === null) return;
    event.preventDefault();
    chooseClientCertificate({ url, certificates: certificateList, contents }, callback);
  };

  yield* Effect.acquireRelease(
    Effect.sync(() => {
      app.on("login", controller.handleLogin);
      app.on("select-client-certificate", onSelectClientCertificate);
    }),
    () =>
      Effect.sync(() => {
        app.removeListener("login", controller.handleLogin);
        app.removeListener("select-client-certificate", onSelectClientCertificate);
        controller.cancelAll();
      }),
  );

  return PreviewAuthPrompts.of({
    resolve: (input) => Effect.sync(() => controller.resolve(input)),
  });
});

export const layer = Layer.effect(PreviewAuthPrompts, make);
