import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type DesktopPreviewFlowRecordingResult,
  type ScopedThreadRef,
} from "@threadlines/contracts";
import { create } from "zustand";

import { saveComposerDraftAttachments } from "~/composerDraftAttachmentSave";
import {
  type ComposerAttachment,
  composerDraftAttachmentCount,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  ensureDraftAttachmentsHydrated,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { randomUUID } from "~/lib/utils";
import { composerAcceptsImages } from "../chat/composerImageSupport";
import type { BrowserMediaRecordingResult } from "./browserRecorder";
import { formatBrowserRecordingMarkdown, pickBrowserKeyframes } from "./browserRecording.logic";

const MAX_ATTACHED_KEYFRAMES = 4;
const SAVE_ATTEMPTS = 5;

export interface BrowserRecordingHandoffSummary {
  readonly steps: number;
  readonly frames: number;
  readonly video: boolean;
  readonly logAttached: boolean;
  readonly unsaved: number;
}

export interface KeptBrowserRecording {
  readonly id: string;
  readonly files: ReadonlyArray<{ readonly fileName: string; readonly url: string }>;
  readonly message: string;
}

const NO_KEPT: ReadonlyArray<KeptBrowserRecording> = [];

export const useKeptBrowserRecordings = create<
  Readonly<Record<string, ReadonlyArray<KeptBrowserRecording>>>
>(() => ({}));

export function keepBrowserRecording(
  threadKey: string,
  files: ReadonlyArray<{ readonly blob: Blob; readonly fileName: string }>,
  message: string,
): void {
  const kept: KeptBrowserRecording = {
    id: randomUUID(),
    files: files.map((file) => ({
      fileName: file.fileName,
      url: URL.createObjectURL(file.blob),
    })),
    message,
  };
  useKeptBrowserRecordings.setState((state) => ({
    [threadKey]: [...(state[threadKey] ?? NO_KEPT), kept],
  }));
}

export function dismissKeptBrowserRecording(threadKey: string, id: string): void {
  const current = useKeptBrowserRecordings.getState()[threadKey] ?? NO_KEPT;
  const kept = current.find((entry) => entry.id === id);
  if (!kept) return;
  for (const file of kept.files) URL.revokeObjectURL(file.url);
  const rest = current.filter((entry) => entry.id !== id);
  useKeptBrowserRecordings.setState((state) => {
    const { [threadKey]: _removed, ...others } = state;
    return rest.length > 0 ? { ...others, [threadKey]: rest } : others;
  }, true);
}

function stamp(date: Date): string {
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join("");
}

function slugHost(url: string): string {
  try {
    return new URL(url).host.replace(/[^a-zA-Z0-9.-]+/g, "-") || "page";
  } catch {
    return "page";
  }
}

/**
 * Attaches a finished browser flow recording (Markdown repro log, video, and
 * keyframe screenshots) to the thread's composer draft and persists it. Falls
 * back to keeping oversized/unsaved videos for download in the browser panel.
 */
export async function handOffBrowserRecording(input: {
  readonly threadKey: string;
  readonly threadRef: ScopedThreadRef;
  readonly flow: DesktopPreviewFlowRecordingResult;
  readonly media: BrowserMediaRecordingResult;
}): Promise<BrowserRecordingHandoffSummary> {
  const { threadKey, threadRef, flow, media } = input;
  await ensureDraftAttachmentsHydrated(threadRef);

  const taken = composerDraftAttachmentCount(
    useComposerDraftStore.getState().getComposerDraft(threadRef),
  );
  const free = Math.max(0, PROVIDER_SEND_TURN_MAX_ATTACHMENTS - taken);
  const hostSlug = slugHost(flow.initialUrl);
  const suffix = stamp(new Date());

  // Reserve 1 slot for the Markdown step log, 1 for the video (if attachable),
  // and fill up to MAX_ATTACHED_KEYFRAMES with remaining slots if model takes images.
  const logSlot = free > 0 ? 1 : 0;
  const attachableVideo = media.video && !media.video.tooBig ? media.video : null;
  const videoSlot = attachableVideo !== null && free - logSlot > 0 ? 1 : 0;
  const acceptsImages = composerAcceptsImages(threadKey);
  const keyframeBudget = acceptsImages
    ? Math.min(MAX_ATTACHED_KEYFRAMES, Math.max(0, free - logSlot - videoSlot))
    : 0;

  const pickedIndices = pickBrowserKeyframes(media.frames.length, keyframeBudget);
  const imageAttachments: ComposerImageAttachment[] = [];
  let frameOrder = 0;
  for (let i = 0; i < media.frames.length; i += 1) {
    if (!pickedIndices.has(i)) continue;
    const blob = media.frames[i]!;
    if (blob.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) continue;
    frameOrder += 1;
    const ext = blob.type === "image/png" ? "png" : "jpg";
    const name = `browser-frame-${String(frameOrder).padStart(2, "0")}-${suffix}.${ext}`;
    const file = new File([blob], name, { type: blob.type || "image/jpeg" });
    imageAttachments.push({
      type: "image",
      id: randomUUID(),
      name,
      mimeType: file.type,
      sizeBytes: file.size,
      previewUrl: URL.createObjectURL(file),
      file,
    });
  }

  const videoExt = media.video?.mimeType === "video/mp4" ? "mp4" : "webm";
  const videoName = `browser-flow-${hostSlug}-${suffix}.${videoExt}`;
  const videoAttachment: ComposerFileAttachment | null =
    attachableVideo !== null && videoSlot === 1
      ? {
          type: "file",
          kind: "other",
          id: randomUUID(),
          name: videoName,
          mimeType: attachableVideo.mimeType,
          sizeBytes: attachableVideo.blob.size,
          file: new File([attachableVideo.blob], videoName, { type: attachableVideo.mimeType }),
        }
      : null;

  const durationMs = Math.max(flow.durationMs, media.durationMs);
  const markdown = formatBrowserRecordingMarkdown({
    result: flow,
    durationMs,
    videoName: videoAttachment !== null ? videoName : null,
    keyframeNames: imageAttachments.map((img) => img.name),
    endedEarly: media.endedEarly,
    videoMissing: media.videoMissing,
  });

  const logName = `browser-flow-${hostSlug}-${suffix}.md`;
  const logBlob = new Blob([markdown], { type: "text/markdown" });
  const logAttachment: ComposerFileAttachment | null =
    logSlot === 1
      ? {
          type: "file",
          kind: "text",
          id: randomUUID(),
          name: logName,
          mimeType: "text/markdown",
          sizeBytes: logBlob.size,
          file: new File([logBlob], logName, { type: "text/markdown" }),
        }
      : null;

  const incoming: ComposerAttachment[] = [
    ...(logAttachment !== null ? [logAttachment] : []),
    ...(videoAttachment !== null ? [videoAttachment] : []),
    ...imageAttachments,
  ];

  let accepted = new Set<string>();
  try {
    if (incoming.length > 0) {
      useComposerDraftStore.getState().addAttachments(threadRef, incoming);
    }
    accepted = new Set(
      (useComposerDraftStore.getState().getComposerDraft(threadRef)?.attachments ?? []).map(
        (attachment) => attachment.id,
      ),
    );
  } catch {
    accepted = new Set();
  }

  for (const img of imageAttachments) {
    if (!accepted.has(img.id)) URL.revokeObjectURL(img.previewUrl);
  }

  const logAttached = logAttachment !== null && accepted.has(logAttachment.id);
  const videoAttached = videoAttachment !== null && accepted.has(videoAttachment.id);
  const acceptedFrames = imageAttachments.filter((img) => accepted.has(img.id)).length;

  const keptUnattached: Array<{ readonly blob: Blob; readonly fileName: string }> = [];
  if (!logAttached) {
    keptUnattached.push({ blob: logBlob, fileName: logName });
  }
  if (media.video !== null && !videoAttached) {
    keptUnattached.push({ blob: media.video.blob, fileName: videoName });
  }
  if (keptUnattached.length > 0) {
    const message =
      !logAttached && media.video !== null && !videoAttached
        ? "The composer draft was full; download the step log and video below."
        : !logAttached
          ? "The composer draft was full; download the recorded step log below."
          : media.video?.tooBig
            ? "The recorded video exceeded the 10 MB attachment limit."
            : "The draft had no free slot for the recorded video.";
    keepBrowserRecording(threadKey, keptUnattached, message);
  }

  let unsavedCount = 0;
  const ours = incoming.filter((attachment) => accepted.has(attachment.id));
  if (ours.length > 0) {
    for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt += 1) {
      try {
        if ((await saveComposerDraftAttachments(threadRef)) === "saved") break;
      } catch {
        break;
      }
    }
    const now = useComposerDraftStore.getState().getComposerDraft(threadRef);
    const unsaved = new Set(now?.nonPersistedAttachmentIds ?? []);
    const persisted = new Set(
      (now?.persistedAttachments ?? [])
        .filter((attachment) => !unsaved.has(attachment.id))
        .map((attachment) => attachment.id),
    );
    const present = new Set((now?.attachments ?? []).map((attachment) => attachment.id));
    const lost = ours.filter(
      (attachment) => present.has(attachment.id) && !persisted.has(attachment.id),
    );
    unsavedCount = lost.length;
    if (lost.length > 0) {
      keepBrowserRecording(
        threadKey,
        lost.map((attachment) => ({ blob: attachment.file, fileName: attachment.name })),
        "Some recording files could not be persisted in the draft.",
      );
    }
  }

  return {
    steps: flow.events.length,
    frames: acceptedFrames,
    video: videoAttached,
    logAttached,
    unsaved: unsavedCount,
  };
}
