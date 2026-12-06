// @effect-diagnostics globalTimers:off - Browser recording code: capture sampling and MediaRecorder, no Effect runtime.

import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@threadlines/contracts";
import { create } from "zustand";

import {
  DEVICE_RECORDING_MAX_MS,
  DEVICE_RECORDING_VIDEO_BITS_PER_SECOND,
  DEVICE_RECORDING_VIDEO_MAX_BYTES,
} from "../device/deviceRecorder";
import { pickBrowserKeyframes } from "./browserRecording.logic";

export interface ActiveBrowserRecordingEntry {
  readonly token: number;
  readonly tabId: string;
  readonly webContentsId: number;
  readonly startedAt: number;
  readonly recorder: BrowserFlowMediaRecorder | null;
  readonly status: "starting" | "recording" | "stopping";
}

interface ActiveBrowserRecordingStoreState {
  readonly byThreadKey: Readonly<Record<string, ActiveBrowserRecordingEntry>>;
}

let nextRecordingToken = 0;

/**
 * App-wide active browser flow recordings keyed by `threadKey`. Keeping them
 * outside `BrowserPanel` state preserves active recordings across thread
 * switches and cancels any pending desktop start cleanly if discarded mid-flight.
 */
export const useActiveBrowserRecordingStore = create<ActiveBrowserRecordingStoreState>(() => ({
  byThreadKey: {},
}));

export function beginBrowserRecordingStart(
  threadKey: string,
  tabId: string,
  webContentsId: number,
): number | null {
  const existing = useActiveBrowserRecordingStore.getState().byThreadKey[threadKey];
  if (existing !== undefined) return null;
  nextRecordingToken += 1;
  const token = nextRecordingToken;
  useActiveBrowserRecordingStore.setState((state) => ({
    byThreadKey: {
      ...state.byThreadKey,
      [threadKey]: {
        token,
        tabId,
        webContentsId,
        startedAt: Date.now(),
        recorder: null,
        status: "starting",
      },
    },
  }));
  return token;
}

export function activateBrowserRecording(
  threadKey: string,
  token: number,
  recorder: BrowserFlowMediaRecorder,
): boolean {
  const current = useActiveBrowserRecordingStore.getState().byThreadKey[threadKey];
  if (current === undefined || current.token !== token || current.status !== "starting") {
    recorder.discard();
    return false;
  }
  useActiveBrowserRecordingStore.setState((state) => ({
    byThreadKey: {
      ...state.byThreadKey,
      [threadKey]: {
        ...current,
        startedAt: Date.now(),
        recorder,
        status: "recording",
      },
    },
  }));
  return true;
}

export function markBrowserRecordingStopping(
  threadKey: string,
): ActiveBrowserRecordingEntry | null {
  const current = useActiveBrowserRecordingStore.getState().byThreadKey[threadKey];
  if (current === undefined || current.status !== "recording") return null;
  const next: ActiveBrowserRecordingEntry = { ...current, status: "stopping" };
  useActiveBrowserRecordingStore.setState((state) => ({
    byThreadKey: { ...state.byThreadKey, [threadKey]: next },
  }));
  return next;
}

export function clearBrowserRecording(threadKey: string, token?: number): void {
  const current = useActiveBrowserRecordingStore.getState().byThreadKey[threadKey];
  if (current === undefined) return;
  if (token !== undefined && current.token !== token) return;
  useActiveBrowserRecordingStore.setState((state) => {
    const { [threadKey]: _removed, ...rest } = state.byThreadKey;
    return { byThreadKey: rest };
  });
}

export function discardBrowserRecordingForThread(threadKey: string, tabId?: string): void {
  const current = useActiveBrowserRecordingStore.getState().byThreadKey[threadKey];
  if (current === undefined) return;
  if (tabId !== undefined && current.tabId !== tabId) return;
  clearBrowserRecording(threadKey, current.token);
  current.recorder?.discard();
  void window.desktopBridge
    ?.previewStopFlowRecording?.({ webContentsId: current.webContentsId })
    .catch(() => {});
}

const SAMPLE_INTERVAL_MS = 250;
const VIDEO_MAX_EDGE = 1280;
const VIDEO_FRAME_RATE = 4;
const MAX_HELD_KEYFRAMES = 12;
const THINNED_KEYFRAMES = 8;
const LAST_FRAME_SETTLE_MS = 120;

const VIDEO_MIME_TYPES = [
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
  "video/mp4",
] as const;

export interface BrowserRecorderVideo {
  readonly blob: Blob;
  readonly mimeType: string;
  readonly tooBig: boolean;
}

export interface BrowserMediaRecordingResult {
  readonly durationMs: number;
  readonly frames: ReadonlyArray<Blob>;
  readonly video: BrowserRecorderVideo | null;
  readonly videoMissing: string | null;
  readonly endedEarly: "time" | "size" | null;
}

export interface BrowserFlowMediaRecorder {
  readonly stop: (endedEarly?: "time" | "size") => Promise<BrowserMediaRecordingResult>;
  readonly discard: () => void;
}

function dataUrlToBlob(dataUrl: string): Blob | null {
  const comma = dataUrl.indexOf(",");
  if (comma === -1) return null;
  const header = dataUrl.slice(0, comma);
  const payload = dataUrl.slice(comma + 1);
  if (payload === "") return null;
  const match = /^data:([^;]+);base64$/i.exec(header);
  const mimeType = match?.[1] ?? "image/jpeg";
  try {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mimeType });
  } catch {
    return null;
  }
}

function decodeImage(dataUrl: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.addEventListener("load", () => resolve(img), { once: true });
    img.addEventListener("error", () => resolve(null), { once: true });
    img.src = dataUrl;
  });
}

/**
 * Samples `previewScreenshot` (backed by Electron's `capturePage({ stayHidden: false,
 * stayAwake: false })`) onto an offscreen canvas feeding `MediaRecorder`, while keeping
 * a bounded ring of keyframes. Never overlaps capture calls and cleans up all tracks on stop.
 */
export function startBrowserMediaRecorder(options: {
  readonly captureFrame: () => Promise<string | null>;
  readonly onVideoFull: () => void;
  readonly onTimeLimit: () => void;
}): BrowserFlowMediaRecorder {
  const startedAt = performance.now();
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  const heldFrames: Blob[] = [];

  let stopped = false;
  let inFlight: Promise<void> | null = null;
  let sized = false;
  let stream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let mimeType: string | null = null;
  let videoMissing: string | null = null;
  const chunks: Blob[] = [];
  let bytes = 0;
  let failed = false;
  let full = false;
  let recorderFinished: Promise<void> | null = null;

  const ensureRecorderStarted = () => {
    if (recorder !== null || videoMissing !== null) return;
    if (
      typeof MediaRecorder === "undefined" ||
      typeof canvas.captureStream !== "function" ||
      context === null
    ) {
      videoMissing = "this browser cannot record video";
      return;
    }
    const supported = VIDEO_MIME_TYPES.find((candidate) =>
      MediaRecorder.isTypeSupported(candidate),
    );
    if (supported === undefined) {
      videoMissing = "no supported video codec";
      return;
    }
    mimeType = supported;
    try {
      stream = canvas.captureStream(VIDEO_FRAME_RATE);
      recorder = new MediaRecorder(stream, {
        mimeType: supported,
        videoBitsPerSecond: DEVICE_RECORDING_VIDEO_BITS_PER_SECOND,
      });
      recorderFinished = new Promise<void>((resolve) => {
        recorder?.addEventListener("stop", () => resolve(), { once: true });
      });
      recorder.addEventListener("dataavailable", (event) => {
        if (event.data.size === 0) return;
        chunks.push(event.data);
        bytes += event.data.size;
        if (bytes >= DEVICE_RECORDING_VIDEO_MAX_BYTES && !full) {
          full = true;
          if (recorder?.state === "recording") recorder.stop();
          options.onVideoFull();
        }
      });
      recorder.addEventListener("error", () => {
        failed = true;
      });
      recorder.start(1_000);
    } catch {
      if (stream !== null) {
        for (const track of stream.getTracks()) track.stop();
        stream = null;
      }
      recorder = null;
      videoMissing = "could not start MediaRecorder";
    }
  };

  const drawFrame = async (dataUrl: string) => {
    const img = await decodeImage(dataUrl);
    if (img === null || img.naturalWidth <= 0 || img.naturalHeight <= 0 || context === null) {
      return;
    }
    if (!sized) {
      sized = true;
      const scale = Math.min(1, VIDEO_MAX_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
      canvas.width = Math.max(2, Math.round((img.naturalWidth * scale) / 2) * 2);
      canvas.height = Math.max(2, Math.round((img.naturalHeight * scale) / 2) * 2);
      ensureRecorderStarted();
    }
    const fit = Math.min(canvas.width / img.naturalWidth, canvas.height / img.naturalHeight);
    const width = img.naturalWidth * fit;
    const height = img.naturalHeight * fit;
    context.fillStyle = "#000";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(img, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
  };

  const pushKeyframe = (blob: Blob) => {
    heldFrames.push(blob);
    if (heldFrames.length <= MAX_HELD_KEYFRAMES) return;
    const kept = pickBrowserKeyframes(heldFrames.length, THINNED_KEYFRAMES);
    const next = heldFrames.filter((_entry, index) => kept.has(index));
    heldFrames.length = 0;
    heldFrames.push(...next);
  };

  let sampleCount = 0;
  const sampleOnce = () => {
    if (stopped || inFlight !== null) return;
    inFlight = options
      .captureFrame()
      .then(async (dataUrl) => {
        if (stopped || dataUrl === null) return;
        await drawFrame(dataUrl);
        // Save a keyframe on the first capture and roughly once per second.
        if (sampleCount === 0 || sampleCount % 4 === 0) {
          const blob = dataUrlToBlob(dataUrl);
          if (blob !== null) pushKeyframe(blob);
        }
        sampleCount += 1;
      })
      .catch(() => {})
      .finally(() => {
        inFlight = null;
      });
  };

  sampleOnce();
  const sampleTimer = setInterval(sampleOnce, SAMPLE_INTERVAL_MS);
  const maxTimer = setTimeout(() => {
    if (!stopped) options.onTimeLimit();
  }, DEVICE_RECORDING_MAX_MS);

  const stopTracks = () => {
    if (stream !== null) {
      for (const track of stream.getTracks()) track.stop();
      stream = null;
    }
  };

  return {
    stop: async (endedEarly) => {
      stopped = true;
      clearInterval(sampleTimer);
      clearTimeout(maxTimer);
      const durationMs = Math.max(0, performance.now() - startedAt);
      if (inFlight !== null) {
        await inFlight.catch(() => {});
      }
      // Capture one final frame so the end state is always present.
      const finalDataUrl = await options.captureFrame().catch(() => null);
      if (finalDataUrl !== null) {
        await drawFrame(finalDataUrl);
        const finalBlob = dataUrlToBlob(finalDataUrl);
        if (finalBlob !== null) pushKeyframe(finalBlob);
      }

      let video: BrowserRecorderVideo | null = null;
      if (recorder !== null && mimeType !== null) {
        if (recorder.state === "recording") {
          await new Promise((resolve) => setTimeout(resolve, LAST_FRAME_SETTLE_MS));
        }
        if (recorder.state !== "inactive") {
          recorder.stop();
        }
        if (recorderFinished !== null) {
          await recorderFinished;
        }
        stopTracks();
        if (!failed && bytes > 0) {
          const type = mimeType.split(";", 1)[0]!;
          const blob = new Blob(chunks, { type });
          video = {
            blob,
            mimeType: type,
            tooBig: blob.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES,
          };
        } else if (videoMissing === null) {
          videoMissing = "could not encode recorded video";
        }
      } else {
        stopTracks();
        if (videoMissing === null) {
          videoMissing = "no frames were captured";
        }
      }

      return {
        durationMs,
        frames: [...heldFrames],
        video,
        videoMissing: video === null ? videoMissing : null,
        endedEarly: endedEarly ?? null,
      };
    },
    discard: () => {
      stopped = true;
      clearInterval(sampleTimer);
      clearTimeout(maxTimer);
      if (recorder !== null && recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {}
      }
      stopTracks();
    },
  };
}
