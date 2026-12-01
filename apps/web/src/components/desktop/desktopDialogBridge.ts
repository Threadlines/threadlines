import type {
  DesktopPreviewAuthPromptDismiss,
  DesktopPreviewAuthPromptRequest,
  DesktopQuitConfirmationRequest,
  DesktopSshPasswordPromptRequest,
} from "@threadlines/contracts";

/**
 * Buffers early Electron IPC dialog requests (`onQuitConfirmationRequested`,
 * `onSshPasswordPrompt`, and `onPreviewAuthPrompt`) while the lazy
 * `DesktopRootDialogs` chunk is loading, so a saved SSH connection, an early
 * HTTP-authenticated page, or a reload during "Move and quit" can never drop a
 * request before the dialog mounts.
 */
type QuitConfirmationListener = (request: DesktopQuitConfirmationRequest | null) => void;
type SshPromptListener = (request: DesktopSshPasswordPromptRequest) => void;
type PreviewAuthPromptListener = (request: DesktopPreviewAuthPromptRequest) => void;
type PreviewAuthDismissListener = (event: DesktopPreviewAuthPromptDismiss) => void;

let quitBridgeActive = false;
let bufferedQuitRequest: {
  hasValue: boolean;
  value: DesktopQuitConfirmationRequest | null;
} = { hasValue: false, value: null };
let quitConsumer: QuitConfirmationListener | null = null;

let sshBridgeActive = false;
let bufferedSshQueue: readonly DesktopSshPasswordPromptRequest[] = [];
const sshConsumers = new Set<SshPromptListener>();

let previewAuthBridgeActive = false;
let bufferedPreviewAuthQueue: readonly DesktopPreviewAuthPromptRequest[] = [];
const activePreviewAuthById = new Map<string, DesktopPreviewAuthPromptRequest>();
const previewAuthConsumers = new Set<PreviewAuthPromptListener>();
const previewAuthDismissConsumers = new Set<PreviewAuthDismissListener>();

/**
 * Subscribes synchronously to Electron's quit, SSH password, and browser HTTP
 * auth prompt bridges once the authenticated root shell mounts. Returns a
 * cleanup that detaches all listeners and clears any buffered requests.
 */
export function attachDesktopDialogBridgeListeners(): () => void {
  const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
  if (!bridge) {
    return () => undefined;
  }

  let disposeQuit: (() => void) | undefined;
  if (bridge.onQuitConfirmationRequested) {
    quitBridgeActive = true;
    bufferedQuitRequest = { hasValue: false, value: null };
    disposeQuit = bridge.onQuitConfirmationRequested((next) => {
      bufferedQuitRequest = { hasValue: true, value: next };
      quitConsumer?.(next);
    });
  }

  let disposeSsh: (() => void) | undefined;
  if (bridge.onSshPasswordPrompt) {
    sshBridgeActive = true;
    bufferedSshQueue = [];
    disposeSsh = bridge.onSshPasswordPrompt((request) => {
      if (bufferedSshQueue.some((existing) => existing.requestId === request.requestId)) {
        return;
      }
      bufferedSshQueue = [...bufferedSshQueue, request];
      for (const consumer of sshConsumers) {
        consumer(request);
      }
    });
  }

  let disposePreviewAuth: (() => void) | undefined;
  let disposePreviewAuthDismiss: (() => void) | undefined;
  if (bridge.onPreviewAuthPrompt) {
    previewAuthBridgeActive = true;
    bufferedPreviewAuthQueue = [];
    activePreviewAuthById.clear();
    disposePreviewAuth = bridge.onPreviewAuthPrompt((request) => {
      activePreviewAuthById.set(request.requestId, request);
      if (bufferedPreviewAuthQueue.some((existing) => existing.requestId === request.requestId)) {
        return;
      }
      bufferedPreviewAuthQueue = [...bufferedPreviewAuthQueue, request];
      for (const consumer of previewAuthConsumers) {
        consumer(request);
      }
    });
    disposePreviewAuthDismiss = bridge.onPreviewAuthPromptDismiss?.((event) => {
      activePreviewAuthById.delete(event.requestId);
      bufferedPreviewAuthQueue = bufferedPreviewAuthQueue.filter(
        (item) => item.requestId !== event.requestId,
      );
      for (const consumer of previewAuthDismissConsumers) {
        consumer(event);
      }
    });
  }

  return () => {
    disposeQuit?.();
    disposeSsh?.();
    disposePreviewAuth?.();
    disposePreviewAuthDismiss?.();
    quitBridgeActive = false;
    bufferedQuitRequest = { hasValue: false, value: null };
    quitConsumer = null;
    sshBridgeActive = false;
    bufferedSshQueue = [];
    sshConsumers.clear();
    previewAuthBridgeActive = false;
    bufferedPreviewAuthQueue = [];
    activePreviewAuthById.clear();
    previewAuthConsumers.clear();
    previewAuthDismissConsumers.clear();
  };
}

/**
 * Subscribes `QuitConfirmationDialog` to quit requests. When the root host is
 * active, replays any request buffered while the dialog chunk was loading;
 * otherwise attaches directly to `window.desktopBridge` for standalone mounts.
 */
export function subscribeQuitConfirmation(listener: QuitConfirmationListener): () => void {
  if (!quitBridgeActive) {
    const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
    if (!bridge?.onQuitConfirmationRequested) {
      return () => undefined;
    }
    return bridge.onQuitConfirmationRequested(listener);
  }

  quitConsumer = listener;
  if (bufferedQuitRequest.hasValue) {
    listener(bufferedQuitRequest.value);
  }
  return () => {
    if (quitConsumer === listener) {
      quitConsumer = null;
    }
  };
}

/** Clears the buffered quit request once the dialog has settled it. */
export function clearBufferedQuitConfirmation(): void {
  bufferedQuitRequest = { hasValue: false, value: null };
}

/**
 * Subscribes `SshPasswordPromptDialog` to SSH password prompts. When the root
 * host is active, replays every request buffered while the dialog chunk was
 * loading; otherwise attaches directly to `window.desktopBridge`.
 */
export function subscribeSshPasswordPrompt(listener: SshPromptListener): () => void {
  if (!sshBridgeActive) {
    const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
    if (!bridge?.onSshPasswordPrompt) {
      return () => undefined;
    }
    return bridge.onSshPasswordPrompt(listener);
  }

  sshConsumers.add(listener);
  for (const request of bufferedSshQueue) {
    listener(request);
  }
  return () => {
    sshConsumers.delete(listener);
  };
}

/** Removes a resolved, cancelled, or dismissed SSH prompt from the shared buffer. */
export function removeBufferedSshPasswordPrompt(requestId: string): void {
  if (!sshBridgeActive) return;
  bufferedSshQueue = bufferedSshQueue.filter((item) => item.requestId !== requestId);
}

/**
 * Subscribes `PreviewAuthPromptDialog` to HTTP auth challenges. When the root
 * host is active, replays every request buffered while the dialog chunk was
 * loading; otherwise attaches directly to `window.desktopBridge`.
 */
export function subscribePreviewAuthPrompt(listener: PreviewAuthPromptListener): () => void {
  if (!previewAuthBridgeActive) {
    const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
    if (!bridge?.onPreviewAuthPrompt) {
      return () => undefined;
    }
    return bridge.onPreviewAuthPrompt((request) => {
      activePreviewAuthById.set(request.requestId, request);
      listener(request);
    });
  }

  previewAuthConsumers.add(listener);
  for (const request of bufferedPreviewAuthQueue) {
    listener(request);
  }
  return () => {
    previewAuthConsumers.delete(listener);
  };
}

/** Subscribes `PreviewAuthPromptDialog` to main-side cancellations of pending HTTP auth prompts. */
export function subscribePreviewAuthPromptDismiss(
  listener: PreviewAuthDismissListener,
): () => void {
  if (!previewAuthBridgeActive) {
    const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
    if (!bridge?.onPreviewAuthPromptDismiss) {
      return () => undefined;
    }
    return bridge.onPreviewAuthPromptDismiss((event) => {
      activePreviewAuthById.delete(event.requestId);
      listener(event);
    });
  }

  previewAuthDismissConsumers.add(listener);
  return () => {
    previewAuthDismissConsumers.delete(listener);
  };
}

/** Removes a resolved, cancelled, or dismissed HTTP auth prompt from the shared buffer. */
export function removeBufferedPreviewAuthPrompt(requestId: string): void {
  activePreviewAuthById.delete(requestId);
  if (!previewAuthBridgeActive) return;
  bufferedPreviewAuthQueue = bufferedPreviewAuthQueue.filter(
    (item) => item.requestId !== requestId,
  );
}

/**
 * Whether an in-app browser tab (or a sign-in pop-up it opened) currently has
 * an HTTP auth prompt waiting on the user, so the background lifecycle keeps
 * the tab awake and in memory.
 */
export function hasPendingPreviewAuthPrompt(webContentsId: number | null): boolean {
  if (webContentsId === null) return false;
  for (const request of activePreviewAuthById.values()) {
    if (request.webContentsId === webContentsId || request.openerWebContentsId === webContentsId) {
      return true;
    }
  }
  return false;
}

/**
 * Fails open if the lazy `DesktopRootDialogs` chunk cannot load: cancels any
 * buffered quit, SSH, or browser HTTP auth prompt so the main process never
 * hangs waiting on a dialog that cannot mount.
 */
export function cancelBufferedDesktopDialogRequests(): void {
  const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
  if (bufferedQuitRequest.hasValue && bufferedQuitRequest.value !== null) {
    bufferedQuitRequest = { hasValue: false, value: null };
    void bridge?.resolveQuitConfirmation?.(false).catch(() => undefined);
  }
  if (bufferedSshQueue.length > 0) {
    const queued = bufferedSshQueue;
    bufferedSshQueue = [];
    for (const item of queued) {
      void bridge?.resolveSshPasswordPrompt?.(item.requestId, null).catch(() => undefined);
    }
  }
  if (bufferedPreviewAuthQueue.length > 0) {
    const queued = bufferedPreviewAuthQueue;
    bufferedPreviewAuthQueue = [];
    for (const item of queued) {
      activePreviewAuthById.delete(item.requestId);
      void bridge
        ?.resolvePreviewAuthPrompt?.({ requestId: item.requestId, credentials: null })
        .catch(() => undefined);
    }
  }
}
