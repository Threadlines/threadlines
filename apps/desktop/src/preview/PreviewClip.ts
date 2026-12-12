// @effect-diagnostics globalTimers:off - CDP callbacks and renderer polling share this deadline.
import type { WebContents } from "electron";

/** Keep only the latest paint while the renderer is encoding the preceding one. */
export function createPreviewClip(contents: WebContents, token: string, onClose: () => void) {
  let latest = "";
  let pending: ((frame: string) => void) | undefined;
  let stopped = false;
  let nextPaint = 0;
  let requestedRepaint = false;
  let lastPoll = Date.now();
  const heartbeat = setInterval(() => {
    if (Date.now() - lastPoll > 10_000) return stop();
    if (pending && nextPaint === 0 && !requestedRepaint) {
      // After a screenshot and reload, a hidden page can report visible but send
      // no frames. One capture wakes the compositor. Only live frames enter the clip.
      requestedRepaint = true;
      void contents.capturePage().catch(() => {});
    }
    pending?.("");
  }, 1000);

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(heartbeat);
    onClose();
    pending?.("");
    contents.off("destroyed", stop);
    if (!contents.isDestroyed() && contents.debugger.isAttached()) {
      void contents.debugger.sendCommand("Page.stopScreencast").catch(() => {});
    }
  }
  contents.once("destroyed", stop);

  return {
    token,
    stop,
    paint(params: Record<string, unknown>) {
      void contents.debugger
        .sendCommand("Page.screencastFrameAck", { sessionId: params.sessionId })
        .catch(stop);
      const now = performance.now();
      if (now < nextPaint || typeof params.data !== "string") return;
      nextPaint = Math.max(now, nextPaint + 1000 / 30);
      if (pending) pending(params.data);
      else latest = params.data;
    },
    async next() {
      lastPoll = Date.now();
      if (pending || stopped) throw new Error("Recording interrupted.");
      if (latest) {
        const frame = latest;
        latest = "";
        return frame;
      }
      return new Promise<string>((resolve) => {
        pending = (frame) => {
          pending = undefined;
          resolve(frame);
        };
      });
    },
  };
}
