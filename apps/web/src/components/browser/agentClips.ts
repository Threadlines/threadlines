// @effect-diagnostics globalTimers:off - Browser MediaRecorder and transfer lifetimes.
import { randomUUID } from "~/lib/utils";
import {
  BROWSER_CLIP_CHUNK_BYTES,
  BROWSER_CLIP_MAX_BYTES,
  type DesktopBridge,
  type PreviewAutomationRequest,
} from "@threadlines/contracts";

const formats = ["video/mp4;codecs=avc1.640033", "video/webm;codecs=vp9", "video/webm"];

function owner(request: PreviewAutomationRequest) {
  return JSON.stringify([request.threadId, request.agentId]);
}

async function draw(canvas: HTMLCanvasElement, jpeg: string) {
  const binary = atob(jpeg);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  // Not an <img>: its decode() can wait on this page's own drawing, which stops
  // behind the lock screen while the recorded tab goes on.
  const image = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
  if (!canvas.width) {
    canvas.width = Math.ceil(image.width / 2) * 2;
    canvas.height = Math.ceil(image.height / 2) * 2;
  }
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Could not draw the recording.");
  const scale = Math.min(canvas.width / image.width, canvas.height / image.height);
  const w = image.width * scale;
  const h = image.height * scale;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
  image.close();
}

function capture(
  clip: NonNullable<DesktopBridge["previewClip"]>,
  webContentsId: number,
  controlEpoch: number,
  onFinish: () => void,
  discard: () => void,
) {
  const token = randomUUID();
  const canvas = document.createElement("canvas");
  canvas.width = 0;
  const parts: Blob[] = [];
  let size = 0;
  let truncated = false;
  let ended = false;
  let idle: ReturnType<typeof setTimeout> | undefined;
  function touch() {
    clearTimeout(idle);
    if (!ended) idle = setTimeout(() => truncate(false), 180_000);
  }
  let recorder: MediaRecorder | undefined;
  let done: Promise<void> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const mimeType = formats.find((type) => MediaRecorder.isTypeSupported(type)) ?? "";
  if (!mimeType) throw new Error("This desktop cannot encode video.");
  const command = (action: "start" | "frame" | "stop") =>
    clip({ webContentsId, token, controlEpoch, action });

  function finish() {
    if (ended) return;
    ended = true;
    clearTimeout(idle);
    onFinish();
    void command("stop").catch(() => {});
    if (recorder && recorder.state !== "inactive") recorder.stop();
    recorder?.stream.getTracks().forEach((track) => track.stop());
  }
  function cancel() {
    clearTimeout(expiry);
    finish();
    discard();
  }
  let full = false;
  function truncate(sizeLimit: boolean) {
    full = sizeLimit;
    truncated = true;
    finish();
    expiry = setTimeout(cancel, 600_000);
  }
  async function pump() {
    for (;;) {
      const frame = await command("frame");
      if (ended) break;
      if (frame) await draw(canvas, frame);
      else canvas.getContext("2d")?.drawImage(canvas, 0, 0);
      if (ended) break;
    }
  }
  async function start() {
    touch();
    await command("start");
    for (let i = 0; i < 6 && !canvas.width; i++) {
      if (ended) break;
      const first = await command("frame");
      if (first) await draw(canvas, first);
    }
    if (ended || !canvas.width) throw new Error("No browser frames arrived.");
    const stream = canvas.captureStream(30);
    try {
      // Chromium flushes MP4 at keyframes. Bound each fragment so the size
      // limit can retain a playable prefix instead of just the MP4 header.
      const options = {
        mimeType,
        videoBitsPerSecond: 4_000_000,
        videoKeyFrameIntervalDuration: 1000,
      };
      recorder = new MediaRecorder(stream, options);
      done = new Promise<void>((resolve) =>
        recorder?.addEventListener("stop", () => resolve(), { once: true }),
      );
      recorder.addEventListener("error", cancel);
      recorder.addEventListener("dataavailable", ({ data }) => {
        if (!data.size || full) return;
        if (size + data.size > BROWSER_CLIP_MAX_BYTES) {
          clearTimeout(expiry);
          truncate(true);
          return;
        }
        parts.push(data);
        size += data.size;
      });
      recorder.start(500);
      // A static tab may not paint again after the first frame.
      (stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack).requestFrame();
      void pump().catch(() => {
        if (!ended) cancel();
      });
    } catch (cause) {
      stream.getTracks().forEach((track) => track.stop());
      throw cause;
    }
  }
  async function stop() {
    finish();
    await done;
    clearTimeout(expiry);
    if (!size || (full && parts.length === 1 && mimeType.startsWith("video/mp4")))
      throw new Error("The browser recording was empty.");
    const extension = mimeType.startsWith("video/mp4") ? "mp4" : "webm";
    return { blob: new Blob(parts, { type: "video/" + extension }), extension, truncated };
  }
  return { start, stop, cancel, touch };
}

/** One registry per environment connection. Recording bytes never enter model context. */
export function createAgentClips(bridge: DesktopBridge) {
  const active = new Map<
    number,
    { owner: string; threadId: string | undefined; capture: ReturnType<typeof capture> }
  >();
  const saved = new Map<
    string,
    {
      owner: string;
      threadId: string | undefined;
      guest: number;
      extension: string;
      truncated: boolean;
      blob: Blob;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  function forget(id: string) {
    clearTimeout(saved.get(id)?.timer);
    saved.delete(id);
  }
  return {
    onAction(request: PreviewAutomationRequest, guest: number) {
      const entry = active.get(guest);
      if (!entry) return;
      if (entry.owner === owner(request)) entry.capture.touch();
      else if (request.operation !== "recordingStop" && request.operation !== "recordingStart")
        entry.capture.cancel();
    },
    async start(
      request: PreviewAutomationRequest,
      guest: number,
      tabId: string,
      epoch: number | undefined,
      signal?: AbortSignal,
      beginWork?: ((cancel: () => void) => Promise<() => void>) | undefined,
    ) {
      if (!bridge.previewClip || epoch === undefined)
        throw new Error("Update Threadlines desktop to record.");
      if (active.has(guest)) throw new Error("This tab is already recording.");
      let release: (() => void) | undefined;
      const endWork = () => {
        release?.();
        release = undefined;
      };
      const session = capture(bridge.previewClip, guest, epoch, endWork, () => {
        endWork();
        if (active.get(guest)?.capture === session) active.delete(guest);
      });
      active.set(guest, { owner: owner(request), threadId: request.threadId, capture: session });
      try {
        release = await beginWork?.(session.cancel);
        if (active.get(guest)?.capture !== session) throw new Error("Recording cancelled.");
        await session.start();
        signal?.throwIfAborted();
        return { tabId };
      } catch (cause) {
        session.cancel();
        throw cause;
      }
    },
    async stop(request: PreviewAutomationRequest, guest: number) {
      const entry = active.get(guest);
      if (!entry || entry.owner !== owner(request)) {
        // A retry can resume the transfer until the server acknowledges the file.
        for (const [id, previous] of [...saved].toReversed()) {
          if (previous.owner === owner(request) && previous.guest === guest) {
            return {
              id,
              extension: previous.extension,
              truncated: previous.truncated,
              sizeBytes: previous.blob.size,
            };
          }
        }
        throw new Error(
          "No recording is available. A clip stops at 50 MiB or after three idle minutes. Save it within ten minutes.",
        );
      }
      try {
        const { blob, extension, truncated } = await entry.capture.stop();
        if (active.get(guest) !== entry) throw new Error("Recording interrupted.");
        const id = randomUUID();
        saved.set(id, {
          guest,
          extension,
          truncated,
          owner: entry.owner,
          threadId: entry.threadId,
          blob,
          timer: setTimeout(() => forget(id), 120_000),
        });
        return { id, extension, truncated, sizeBytes: blob.size };
      } finally {
        entry.capture.cancel();
      }
    },
    async read(request: PreviewAutomationRequest) {
      const { id, offset } = request.input as { id: string; offset: number };
      const entry = saved.get(id);
      if (
        !entry ||
        entry.owner !== owner(request) ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > entry.blob.size
      )
        throw new Error("Recording unavailable.");
      if (offset === entry.blob.size) {
        forget(id);
        return "";
      }
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => forget(id), 120_000);
      const slice = entry.blob.slice(offset, offset + BROWSER_CLIP_CHUNK_BYTES);
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.addEventListener("load", () => resolve(String(reader.result).split(",")[1] ?? ""));
        reader.addEventListener("error", () => reject(reader.error));
        reader.readAsDataURL(slice);
      });
      return data;
    },
    discard(threadId?: string) {
      for (const entry of active.values())
        if (!threadId || entry.threadId === threadId) entry.capture.cancel();
      for (const [id, entry] of saved) if (!threadId || entry.threadId === threadId) forget(id);
    },
  };
}
