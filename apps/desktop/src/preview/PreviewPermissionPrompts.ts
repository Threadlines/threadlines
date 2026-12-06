/**
 * User-approved loopback-only permission prompts for the in-app browser.
 *
 * Only `media` (camera/microphone), `geolocation`, and `fullscreen` on loopback
 * origins (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`, `0.0.0.0`) ever
 * reach a prompt. Public sites, LAN/tailnet peers, and every other capability
 * stay denied without prompting.
 *
 * Camera (`media:video`) and microphone (`media:audio`) are tracked and
 * prompted independently so approving one never silently grants the other.
 * Session-scoped "Allow for site" grants are kept in memory per
 * `(projectScope, origin, capability)` and cleared when the app closes.
 */

import type {
  DesktopPreviewPermissionPromptDismiss,
  DesktopPreviewPermissionPromptRequest,
  DesktopPreviewPermissionPromptResolutionInput,
  DesktopPreviewPromptablePermission,
} from "@threadlines/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { BrowserWindow, systemPreferences, type WebContents } from "electron";
import { randomUUID } from "node:crypto";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { isAppWindow } from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import {
  isLoopbackPromptablePermission,
  isPreviewPermissionAllowed,
  normalizedOriginOf,
} from "./previewPermissions.ts";
import * as PreviewScopes from "./PreviewScopes.ts";

export interface PreviewPermissionPromptsShape {
  readonly checkPermission: (
    contents: WebContents | null,
    permission: string,
    requestingOrigin: string,
    details?: { readonly mediaType?: "audio" | "video" | "unknown" | undefined },
  ) => boolean;
  readonly requestPermission: (
    contents: WebContents | null,
    permission: string,
    callback: (granted: boolean) => void,
    details: {
      readonly requestingUrl?: string | undefined;
      readonly mediaTypes?: ReadonlyArray<"audio" | "video"> | undefined;
    },
  ) => void;
  readonly resolve: (input: DesktopPreviewPermissionPromptResolutionInput) => Effect.Effect<void>;
}

export class PreviewPermissionPrompts extends Context.Service<
  PreviewPermissionPrompts,
  PreviewPermissionPromptsShape
>()("@threadlines/desktop/preview/PreviewPermissionPrompts") {}

type PermissionCallback = (granted: boolean) => void;
type MediaType = "audio" | "video";

interface PendingPermissionPrompt {
  readonly requestId: string;
  readonly coalesceKey: string;
  readonly memoryKeys: ReadonlyArray<string>;
  readonly permission: DesktopPreviewPromptablePermission;
  readonly mediaTypes: ReadonlyArray<MediaType>;
  readonly callbacks: PermissionCallback[];
  readonly targetWindow: Electron.BrowserWindow;
  readonly cleanup: () => void;
}

export interface PreviewPermissionPromptControllerDeps {
  readonly scopeOf: (contents: WebContents) => string | null;
  readonly resolveTargetWindow: (contents: WebContents) => Electron.BrowserWindow | null;
  readonly sendPrompt: (
    window: Electron.BrowserWindow,
    request: DesktopPreviewPermissionPromptRequest,
  ) => void;
  readonly sendDismiss: (
    window: Electron.BrowserWindow,
    dismiss: DesktopPreviewPermissionPromptDismiss,
  ) => void;
  readonly ensureOsAccess: (
    permission: DesktopPreviewPromptablePermission,
    mediaTypes: ReadonlyArray<MediaType>,
  ) => Promise<boolean>;
  readonly createRequestId?: () => string;
}

export interface PreviewPermissionPromptController {
  readonly checkPermission: PreviewPermissionPromptsShape["checkPermission"];
  readonly requestPermission: PreviewPermissionPromptsShape["requestPermission"];
  readonly resolve: (input: DesktopPreviewPermissionPromptResolutionInput) => void;
  readonly cancelAll: () => void;
}

function normalizeMediaTypes(mediaTypes: ReadonlyArray<string> | undefined): MediaType[] {
  if (mediaTypes === undefined || mediaTypes.length === 0) return [];
  const out: MediaType[] = [];
  if (mediaTypes.includes("audio")) out.push("audio");
  if (mediaTypes.includes("video")) out.push("video");
  return out;
}

function capabilityTokens(
  permission: DesktopPreviewPromptablePermission,
  mediaTypes: ReadonlyArray<MediaType>,
): ReadonlyArray<string> {
  if (permission !== "media") {
    return [permission];
  }
  // An unspecified media request may ask for both audio and video, so require
  // both capabilities rather than aliasing them onto a single coarse key.
  const effective: ReadonlyArray<MediaType> =
    mediaTypes.length > 0 ? mediaTypes : ["audio", "video"];
  return effective.map((kind) => `media:${kind}`);
}

function memoryKeyFor(scope: string, origin: string, capability: string): string {
  return `${scope}\0${origin}\0${capability}`;
}

function coalesceKeyFor(
  webContentsId: number,
  origin: string,
  permission: DesktopPreviewPromptablePermission,
  mediaTypes: ReadonlyArray<MediaType>,
): string {
  const cap = capabilityTokens(permission, mediaTypes).join("+");
  return `${webContentsId}\0${origin}\0${cap}`;
}

/**
 * Pure controller behind `PreviewPermissionPrompts` so unit tests can verify
 * loopback gating, independent mic/camera isolation, project/origin scoping,
 * coalescing, and navigation/destroy teardown without a running Electron process.
 */
export function makePreviewPermissionPromptController(
  deps: PreviewPermissionPromptControllerDeps,
): PreviewPermissionPromptController {
  const rememberedAllows = new Set<string>();
  const pendingById = new Map<string, PendingPermissionPrompt>();
  const pendingByCoalesceKey = new Map<string, PendingPermissionPrompt>();
  const createRequestId = deps.createRequestId ?? randomUUID;

  const invokeCallbacks = (callbacks: ReadonlyArray<PermissionCallback>, granted: boolean) => {
    for (const cb of callbacks) {
      try {
        cb(granted);
      } catch {
        // Ignore callbacks whose underlying request already closed.
      }
    }
  };

  const settle = (
    entry: PendingPermissionPrompt,
    granted: boolean,
    notifyRendererDismiss: boolean,
  ) => {
    if (pendingById.get(entry.requestId) !== entry) return;
    pendingById.delete(entry.requestId);
    if (pendingByCoalesceKey.get(entry.coalesceKey) === entry) {
      pendingByCoalesceKey.delete(entry.coalesceKey);
    }
    entry.cleanup();
    if (notifyRendererDismiss && !entry.targetWindow.isDestroyed()) {
      deps.sendDismiss(entry.targetWindow, { requestId: entry.requestId });
    }
    if (!granted) {
      invokeCallbacks(entry.callbacks, false);
      return;
    }
    void deps
      .ensureOsAccess(entry.permission, entry.mediaTypes)
      .then((osGranted) => invokeCallbacks(entry.callbacks, osGranted))
      .catch(() => invokeCallbacks(entry.callbacks, false));
  };

  const checkPermission: PreviewPermissionPromptController["checkPermission"] = (
    contents,
    permission,
    requestingOrigin,
    details,
  ) => {
    if (isPreviewPermissionAllowed(permission, requestingOrigin)) {
      return true;
    }
    if (!isLoopbackPromptablePermission(permission, requestingOrigin)) {
      return false;
    }
    if (contents === null || contents.isDestroyed()) {
      return false;
    }
    const scope = deps.scopeOf(contents);
    const origin = normalizedOriginOf(requestingOrigin);
    if (scope === null || origin === null) {
      return false;
    }
    const mediaTypes: MediaType[] =
      details?.mediaType === "audio" || details?.mediaType === "video" ? [details.mediaType] : [];
    const tokens = capabilityTokens(permission, mediaTypes);
    return tokens.every((token) => rememberedAllows.has(memoryKeyFor(scope, origin, token)));
  };

  const requestPermission: PreviewPermissionPromptController["requestPermission"] = (
    contents,
    permission,
    callback,
    details,
  ) => {
    if (isPreviewPermissionAllowed(permission, details.requestingUrl)) {
      callback(true);
      return;
    }
    if (!isLoopbackPromptablePermission(permission, details.requestingUrl)) {
      callback(false);
      return;
    }
    if (contents === null || contents.isDestroyed()) {
      callback(false);
      return;
    }
    const scope = deps.scopeOf(contents);
    const origin = normalizedOriginOf(details.requestingUrl);
    if (scope === null || origin === null) {
      callback(false);
      return;
    }
    const requestedMediaTypes = normalizeMediaTypes(details.mediaTypes);
    const effectiveMediaTypes: MediaType[] =
      permission === "media"
        ? requestedMediaTypes.length > 0
          ? requestedMediaTypes
          : ["audio", "video"]
        : [];
    const tokens = capabilityTokens(permission, effectiveMediaTypes);
    const allMemoryKeys = tokens.map((token) => memoryKeyFor(scope, origin, token));

    if (allMemoryKeys.every((key) => rememberedAllows.has(key))) {
      void deps
        .ensureOsAccess(permission, effectiveMediaTypes)
        .then((osGranted) => callback(osGranted))
        .catch(() => callback(false));
      return;
    }

    // Only coalesce requests with the exact same capability set so an open
    // microphone prompt can never silently absorb a camera request.
    const coalesceKey = coalesceKeyFor(contents.id, origin, permission, effectiveMediaTypes);
    const existing = pendingByCoalesceKey.get(coalesceKey);
    if (existing !== undefined) {
      existing.callbacks.push(callback);
      return;
    }

    const targetWindow = deps.resolveTargetWindow(contents);
    if (targetWindow === null || targetWindow.isDestroyed()) {
      callback(false);
      return;
    }

    const requestId = createRequestId();
    let entry: PendingPermissionPrompt;
    const cancelStale = () => settle(entry, false, true);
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
    };

    entry = {
      requestId,
      coalesceKey,
      memoryKeys: allMemoryKeys,
      permission,
      mediaTypes: effectiveMediaTypes,
      callbacks: [callback],
      targetWindow,
      cleanup,
    };

    pendingById.set(requestId, entry);
    pendingByCoalesceKey.set(coalesceKey, entry);

    contents.once("destroyed", cancelStale);
    contents.on("render-process-gone", cancelStale);
    contents.on("did-start-navigation", onPageNavigation);
    targetWindow.once("closed", cancelStale);
    targetWindow.webContents.on("did-navigate", cancelStale);
    targetWindow.webContents.on("render-process-gone", cancelStale);

    const request: DesktopPreviewPermissionPromptRequest = {
      requestId,
      webContentsId: contents.id,
      origin,
      permission,
      ...(effectiveMediaTypes.length > 0 ? { mediaTypes: effectiveMediaTypes } : {}),
    };

    try {
      deps.sendPrompt(targetWindow, request);
    } catch {
      settle(entry, false, false);
    }
  };

  return {
    checkPermission,
    requestPermission,
    resolve: (input) => {
      const entry = pendingById.get(input.requestId);
      if (entry === undefined) return;
      if (input.decision === "allow-site") {
        for (const key of entry.memoryKeys) {
          rememberedAllows.add(key);
        }
      }
      settle(entry, input.decision !== "deny", false);
    },
    cancelAll: () => {
      for (const entry of Array.from(pendingById.values())) {
        settle(entry, false, true);
      }
    },
  };
}

async function ensureMacMediaAccess(
  permission: DesktopPreviewPromptablePermission,
  mediaTypes: ReadonlyArray<MediaType>,
): Promise<boolean> {
  if (permission !== "media" || process.platform !== "darwin") {
    return true;
  }
  const askAudio = mediaTypes.length === 0 || mediaTypes.includes("audio");
  const askVideo = mediaTypes.length === 0 || mediaTypes.includes("video");
  try {
    if (askAudio) {
      const audioOk = await systemPreferences.askForMediaAccess("microphone");
      if (!audioOk) return false;
    }
    if (askVideo) {
      const videoOk = await systemPreferences.askForMediaAccess("camera");
      if (!videoOk) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const make = Effect.gen(function* PreviewPermissionPromptsMake() {
  const scopes = yield* PreviewScopes.PreviewScopes;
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

  const controller = makePreviewPermissionPromptController({
    scopeOf: (contents) => scopes.scopeOf(contents),
    resolveTargetWindow,
    sendPrompt: (window, request) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(IpcChannels.PREVIEW_PERMISSION_PROMPT_CHANNEL, request);
      }
    },
    sendDismiss: (window, dismiss) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(IpcChannels.PREVIEW_PERMISSION_PROMPT_DISMISS_CHANNEL, dismiss);
      }
    },
    ensureOsAccess: ensureMacMediaAccess,
  });

  yield* Effect.acquireRelease(Effect.void, () => Effect.sync(() => controller.cancelAll()));

  return PreviewPermissionPrompts.of({
    checkPermission: controller.checkPermission,
    requestPermission: controller.requestPermission,
    resolve: (input) => Effect.sync(() => controller.resolve(input)),
  });
});

export const layer = Layer.effect(PreviewPermissionPrompts, make);
