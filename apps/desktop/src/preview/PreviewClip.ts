// @effect-diagnostics globalTimers:off - CDP callbacks and renderer polling share this deadline.
import type { WebContents } from "electron";

/**
 * Draws the app's own page once, though it may be out of sight.
 *
 * Behind the lock screen, or fully covered, macOS counts the window as out of
 * sight and Chromium suspends the app's page. An agent's tab keeps drawing
 * (`setLifecycle`), but one that came up since is not in the window's picture
 * yet, and a capture of it waits for a frame that never comes. This puts it
 * there. The page still reads as hidden throughout: that is how the app knows
 * nobody is looking, and sends alerts to the phone instead.
 */
export async function drawAppPage(contents: WebContents): Promise<void> {
  try {
    const app = contents.hostWebContents;
    if (!app || app.isDestroyed()) return;
    await app.capturePage(
      { x: 0, y: 0, width: 1, height: 1 },
      { stayHidden: true, stayAwake: false },
    );
  } catch {
    // The capture this was for says what went wrong.
  }
}

/** Slower than this and the page falls back to low priority between draws, and stalls again. */
const KEEP_DRAWING_MS = 30;

/** Beats without a first frame before a recording counts as not drawing. The renderer gives up at six. */
const STARVED_BEATS = 5;

/** Keep only the latest paint while the renderer is encoding the preceding one. */
export function createPreviewClip(contents: WebContents, token: string, onClose: () => void) {
  let latest = "";
  let pending: ((frame: string) => void) | undefined;
  let stopped = false;
  let nextPaint = 0;
  let emptyBeats = 0;
  let lastPoll = Date.now();
  const heartbeat = setInterval(() => {
    if (Date.now() - lastPoll > 10_000) return stop();
    if (pending && nextPaint === 0) {
      // After a screenshot and reload, a hidden page can report visible but send
      // no frames. One capture wakes the compositor. Only live frames enter the clip.
      if (emptyBeats === 0) void contents.capturePage().catch(() => {});
      emptyBeats += 1;
    }
    pending?.("");
  }, 1000);
  // The app's page encodes the frames. Suspended, it also drops to the lowest
  // CPU priority, and on a busy computer stops for seconds at a time.
  let drawing = false;
  const keepDrawing = setInterval(() => {
    if (drawing) return;
    drawing = true;
    void drawAppPage(contents).then(() => {
      drawing = false;
    });
  }, KEEP_DRAWING_MS);

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(heartbeat);
    clearInterval(keepDrawing);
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
    /** Whether the tab has had its chance and never drew. */
    isStarved: () => nextPaint === 0 && emptyBeats >= STARVED_BEATS,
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
