/** Offers one native recovery question per lost main page, with explicit retries after failure. */
import type * as Electron from "electron";

/** Only the app can identify its current backend and decide whether shutdown has started. */
interface RecoveryHost {
  readonly available: () => boolean;
  readonly backendHome: () => Promise<string | undefined>;
  readonly ask: (
    options: Electron.MessageBoxOptions,
    signal: AbortSignal,
  ) => Promise<Electron.MessageBoxReturnValue>;
  readonly failed: (stage: "prompt" | "load") => void;
}

/** A failed navigation may leave Chromium showing a live error page. */
type Question = { kind: "exit"; details: Electron.RenderProcessGoneDetails } | { kind: "retry" };

/** Include only the process status. A navigation error can contain a private URL. */
function message(question: Question): Electron.MessageBoxOptions {
  const cancel = { defaultId: 0, cancelId: 0, noLink: true };
  if (question.kind === "retry") {
    return {
      ...cancel,
      type: "error",
      message: "Threadlines couldn't reload this window.",
      detail: "You can retry when the server is ready. Cancel leaves the window as it is.",
      buttons: ["Cancel", "Retry"],
    };
  }
  const { reason, exitCode } = question.details;
  return {
    ...cancel,
    type: "warning",
    message: "The Threadlines window stopped working.",
    detail:
      "Reloading this window leaves the server running. Unsaved edits may have been lost." +
      `\n\nElectron reported ${reason} (exit code ${exitCode}).`,
    buttons: ["Cancel", "Reload Window"],
  };
}

/** Bind only to the app window. An embedded page exit must never reload the host. */
export function bindMainWindowRecovery(window: Electron.BrowserWindow, host: RecoveryHost): void {
  const contents = window.webContents;
  let loaded = false;
  let paused = false;
  let pending: Question | undefined;
  let active: AbortController | undefined;
  let loading = false;
  let expectedHome: string | undefined;

  // While hidden, keep the question but revoke the old answer. Never interrupt an accepted load.
  const pause = () => {
    paused = true;
    if (!loading) active?.abort();
  };
  const withdraw = () => {
    pending = undefined;
    expectedHome = undefined;
    active?.abort();
  };
  window.on("hide", pause);
  window.on("minimize", pause);
  window.on("closed", withdraw);
  contents.on("did-start-navigation", (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    // Only the one navigation we requested can leave a retryable error page.
    if (expectedHome !== undefined && details.url === expectedHome) {
      expectedHome = undefined;
      return;
    }
    withdraw();
  });
  contents.on("did-finish-load", () => {
    // Chromium may finish an error page before or after rejecting loadURL.
    if ((loading && pending) || pending?.kind === "retry") return;
    withdraw();
    loaded = true;
  });

  const eligible = (question: Question) =>
    !paused &&
    !window.isDestroyed() &&
    !contents.isDestroyed() &&
    window.isVisible() &&
    !window.isMinimized() &&
    (question.kind === "retry" || contents.isCrashed()) &&
    !contents.isLoadingMainFrame() &&
    host.available();

  const offer = async () => {
    const question = pending;
    if (active || !question || !eligible(question) || !window.isFocused()) return;
    const attempt = new AbortController();
    active = attempt;
    let stage: "prompt" | "load" = "prompt";
    try {
      const { response } = await host.ask(message(question), attempt.signal);
      if (attempt.signal.aborted) return;
      if (response !== 1 || !eligible(question)) {
        pending = undefined;
        return;
      }

      // Resolve the current root again for each attempt. Never replay a page or a form.
      stage = "load";
      const home = await host.backendHome();
      if (attempt.signal.aborted) return;
      if (!eligible(question)) {
        pending = undefined;
        return;
      }
      if (home === undefined) {
        pending = { kind: "retry" };
        return;
      }
      expectedHome = home;
      loading = true;
      await window.loadURL(home);
      if (!attempt.signal.aborted) {
        pending = undefined;
        loaded = true;
      }
    } catch {
      if (!attempt.signal.aborted) {
        host.failed(stage);
        pending = stage === "load" ? { kind: "retry" } : undefined;
      }
    } finally {
      active = undefined;
      expectedHome = undefined;
      loading = false;
      // A fast restore may have happened while the old dialog was still closing.
      if (pending) void offer();
    }
  };

  const resume = () => {
    paused = false;
    void offer();
  };
  window.on("focus", resume);
  window.on("restore", resume);
  window.on("show", resume);
  contents.on("did-stop-loading", offer);
  contents.on("render-process-gone", (_event, details) => {
    if (!loaded) return;
    loaded = false;
    if (
      !["crashed", "abnormal-exit", "killed", "oom", "memory-eviction"].includes(details.reason)
    ) {
      return;
    }
    pending = { kind: "exit", details };
    void offer();
  });
}
