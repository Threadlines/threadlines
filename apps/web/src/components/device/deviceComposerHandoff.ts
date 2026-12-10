// @effect-diagnostics globalTimers:off - The download link's object URL is released on a plain timer.
/**
 * Attaches evidence from the Device tab or Floating Device Window straight
 * into the active thread's composer draft: screenshots, before/after pairs,
 * marked-up drawings, inspected accessibility elements, UI trees, and logs.
 *
 * Every path enforces the composer's model image capability, attachment slot
 * budget (counting drawings alongside files), byte limits, IndexedDB
 * persistence, and reload-durability verification. When persistence fails, a
 * downloadable copy is kept in the Device tab's kept-capture strip instead of
 * silently discarding the user's capture.
 */
import {
  type DeviceForegroundApp,
  type DeviceLogsResult,
  type DeviceSummary,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ScopedThreadRef,
} from "@threadlines/contracts";
import type {
  DeviceAxElement,
  DeviceAxTreeSnapshot,
  DeviceEventLogEntry,
} from "@threadlines/client-runtime/device";
import { formatDeviceAxTreeText } from "@threadlines/client-runtime/device";
import { resolveFileAttachmentType } from "@threadlines/shared/fileAttachments";

import {
  saveComposerDraftAttachments,
  saveComposerDraftDrawings,
} from "~/composerDraftAttachmentSave";
import {
  type ComposerAttachment,
  composerDraftAttachmentCount,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  ensureDraftAttachmentsHydrated,
  useComposerDraftStore,
} from "~/composerDraftStore";
import type { DrawingContextDraft } from "~/lib/drawingContext";
import {
  type PickedElementContext,
  type PickedElementContextDraft,
  pickedElementContextDedupKey,
} from "~/lib/pickedElementContext";
import { randomUUID } from "~/lib/utils";
import { composerAcceptsImages } from "../chat/composerImageSupport";
import { toastManager } from "../ui/toast";
import { keepDeviceRecording } from "./deviceRecordingHandoff";

const SAVE_ATTEMPTS = 5;
const DOWNLOAD_URL_LIFETIME_MS = 60_000;
const FALLBACK_MAX_EDGE = 1600;
const FALLBACK_JPEG_QUALITY = 0.85;

export type DeviceComposerAttachResult =
  | { readonly status: "attached"; readonly ids: ReadonlyArray<string> }
  | { readonly status: "unsaved"; readonly ids: ReadonlyArray<string> }
  | {
      readonly status: "declined";
      readonly reason:
        | "images_unsupported"
        | "attachment_limit"
        | "too_large"
        | "invalid_image"
        | "rejected";
    };

function slug(name: string): string {
  const cleaned = name.replace(/[^a-z0-9-]+/gi, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.toLowerCase() : "device";
}

function clockStamp(date = new Date()): string {
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join("");
}

/** Stable `device://` URL identifying a device (and optional foreground app) in context chips. */
export function deviceContextUrl(
  device: Pick<DeviceSummary, "platform" | "id" | "name">,
  foregroundApp?: DeviceForegroundApp | null,
): string {
  const base = `device://${device.platform}/${encodeURIComponent(device.id)}`;
  return foregroundApp?.id ? `${base}/${encodeURIComponent(foregroundApp.id)}` : base;
}

/** Converts a Blob to a base64 data URL. */
export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not read image data."));
    });
    reader.addEventListener("error", () => reject(new Error("Could not read image data.")));
    reader.readAsDataURL(blob);
  });
}

function dataUrlToBlob(dataUrl: string): Blob | null {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return null;
  const header = dataUrl.slice(0, comma);
  const payload = dataUrl.slice(comma + 1);
  if (!payload) return null;
  const match = /^data:([^;,]+);base64$/i.exec(header);
  if (!match) return null;
  try {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    const mimeType = match[1];
    return new Blob([bytes], mimeType ? { type: mimeType } : undefined);
  } catch {
    return null;
  }
}

function dataUrlByteSize(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  const payload = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

/** Scales and JPEG-compresses an oversized screenshot so it fits under the image byte cap. */
async function compressImageBlob(blob: Blob, maxEdge = FALLBACK_MAX_EDGE): Promise<Blob | null> {
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", FALLBACK_JPEG_QUALITY),
    );
  } catch {
    return null;
  }
}

async function prepareImageFile(blob: Blob, baseName: string): Promise<File | null> {
  if (blob.size <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
    const mimeType = blob.type === "image/jpeg" ? "image/jpeg" : "image/png";
    const ext = mimeType === "image/jpeg" ? "jpg" : "png";
    return new File([blob], `${baseName}.${ext}`, { type: mimeType });
  }
  const compressed = await compressImageBlob(blob);
  if (compressed && compressed.size <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
    return new File([compressed], `${baseName}.jpg`, { type: "image/jpeg" });
  }
  return null;
}

async function prepareBoundedDrawingDataUrl(
  imageDataUrl: string,
): Promise<
  | { readonly ok: true; readonly dataUrl: string }
  | { readonly ok: false; readonly reason: "invalid_image" | "too_large" }
> {
  const blob = dataUrlToBlob(imageDataUrl);
  if (!blob) return { ok: false, reason: "invalid_image" };
  if (dataUrlByteSize(imageDataUrl) <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
    return { ok: true, dataUrl: imageDataUrl };
  }
  const compressed = await compressImageBlob(blob);
  if (!compressed || compressed.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
    return { ok: false, reason: "too_large" };
  }
  const dataUrl = await blobToDataUrl(compressed).catch(() => null);
  return dataUrl ? { ok: true, dataUrl } : { ok: false, reason: "too_large" };
}

function freeSlots(threadRef: ScopedThreadRef): number {
  const taken = composerDraftAttachmentCount(
    useComposerDraftStore.getState().getComposerDraft(threadRef),
  );
  return Math.max(0, PROVIDER_SEND_TURN_MAX_ATTACHMENTS - taken);
}

async function persistAttachmentsAndCheckDurability(
  threadRef: ScopedThreadRef,
  threadKey: string,
  incoming: ReadonlyArray<ComposerAttachment>,
  label: string,
): Promise<{ readonly unsaved: ReadonlyArray<ComposerAttachment> }> {
  for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt += 1) {
    try {
      if ((await saveComposerDraftAttachments(threadRef)) === "saved") break;
    } catch {
      break;
    }
  }
  const now = useComposerDraftStore.getState().getComposerDraft(threadRef);
  const unsavedIds = new Set(now?.nonPersistedAttachmentIds ?? []);
  const persistedIds = new Set(
    (now?.persistedAttachments ?? [])
      .filter((attachment) => !unsavedIds.has(attachment.id))
      .map((attachment) => attachment.id),
  );
  const presentIds = new Set((now?.attachments ?? []).map((attachment) => attachment.id));
  const unsaved = incoming.filter(
    (attachment) => presentIds.has(attachment.id) && !persistedIds.has(attachment.id),
  );
  if (unsaved.length > 0) {
    keepDeviceRecording(
      threadKey,
      unsaved.map((attachment) => ({ blob: attachment.file, fileName: attachment.name })),
      `The draft cannot keep ${label} through a reload.`,
    );
    toastManager.add({
      type: "warning",
      title: `${label[0]!.toUpperCase()}${label.slice(1)} added, not saved through a reload`,
      description:
        "Browser storage could not save it. You can still download a copy from the Device tab.",
    });
  }
  return { unsaved };
}

/** Downloads a device screenshot PNG to disk. */
export function downloadDeviceScreenshot(blob: Blob, deviceName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${deviceName.replace(/[^a-z0-9-]/gi, "-")}-${Date.now()}.png`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_LIFETIME_MS);
}

/** Attaches one captured device screenshot directly to the active thread's composer draft. */
export async function attachDeviceScreenshotToComposer(input: {
  readonly threadKey: string;
  readonly threadRef: ScopedThreadRef;
  readonly blob: Blob;
  readonly device: Pick<DeviceSummary, "name" | "platform">;
  readonly namePrefix?: string;
  readonly onComposerHandoff?: (() => void) | undefined;
}): Promise<DeviceComposerAttachResult> {
  const { threadKey, threadRef, blob, device } = input;
  if (!composerAcceptsImages(threadKey)) {
    toastManager.add({
      type: "error",
      title: "Selected model doesn't accept images",
    });
    return { status: "declined", reason: "images_unsupported" };
  }
  await ensureDraftAttachmentsHydrated(threadRef);
  if (freeSlots(threadRef) < 1) {
    toastManager.add({
      type: "error",
      title: `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} items per message.`,
    });
    return { status: "declined", reason: "attachment_limit" };
  }

  const baseName = `${input.namePrefix ?? slug(device.name)}-${clockStamp()}`;
  const file = await prepareImageFile(blob, baseName);
  if (!file) {
    toastManager.add({
      type: "error",
      title: "Screenshot is too large to attach",
      description: "Try saving it to disk from the menu instead.",
    });
    return { status: "declined", reason: "too_large" };
  }

  // Re-check after async image compression in case the user edited the draft meanwhile.
  if (!composerAcceptsImages(threadKey)) {
    toastManager.add({
      type: "error",
      title: "Selected model doesn't accept images",
    });
    return { status: "declined", reason: "images_unsupported" };
  }
  if (freeSlots(threadRef) < 1) {
    toastManager.add({
      type: "error",
      title: `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} items per message.`,
    });
    return { status: "declined", reason: "attachment_limit" };
  }

  const attachment: ComposerImageAttachment = {
    type: "image",
    id: randomUUID(),
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: URL.createObjectURL(file),
    file,
  };
  useComposerDraftStore.getState().addAttachments(threadRef, [attachment]);
  const accepted = (
    useComposerDraftStore.getState().getComposerDraft(threadRef)?.attachments ?? []
  ).some((entry) => entry.id === attachment.id);
  if (!accepted) {
    URL.revokeObjectURL(attachment.previewUrl);
    return { status: "declined", reason: "rejected" };
  }

  const { unsaved } = await persistAttachmentsAndCheckDurability(
    threadRef,
    threadKey,
    [attachment],
    "the screenshot",
  );
  input.onComposerHandoff?.();
  return unsaved.length > 0
    ? { status: "unsaved", ids: [attachment.id] }
    : { status: "attached", ids: [attachment.id] };
}

/** Atomically attaches a Before/After screenshot pair, reserving both slots before adding either image. */
export async function attachDeviceVisualDiffPairToComposer(input: {
  readonly threadKey: string;
  readonly threadRef: ScopedThreadRef;
  readonly beforeDataUrl: string;
  readonly afterDataUrl: string;
  readonly device: Pick<DeviceSummary, "name" | "platform">;
  readonly onComposerHandoff?: (() => void) | undefined;
}): Promise<DeviceComposerAttachResult> {
  const { threadKey, threadRef, beforeDataUrl, afterDataUrl, device } = input;
  if (!composerAcceptsImages(threadKey)) {
    toastManager.add({
      type: "error",
      title: "Selected model doesn't accept images",
    });
    return { status: "declined", reason: "images_unsupported" };
  }
  await ensureDraftAttachmentsHydrated(threadRef);
  if (freeSlots(threadRef) < 2) {
    toastManager.add({
      type: "error",
      title: `Attaching a before/after pair needs 2 free slots (max ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS}).`,
    });
    return { status: "declined", reason: "attachment_limit" };
  }

  const beforeBlob = dataUrlToBlob(beforeDataUrl);
  const afterBlob = dataUrlToBlob(afterDataUrl);
  if (!beforeBlob || !afterBlob) {
    toastManager.add({
      type: "error",
      title: "Couldn't read the before/after captures",
    });
    return { status: "declined", reason: "invalid_image" };
  }

  const base = `${slug(device.name)}-${clockStamp()}`;
  const [beforeFile, afterFile] = await Promise.all([
    prepareImageFile(beforeBlob, `before-${base}`),
    prepareImageFile(afterBlob, `after-${base}`),
  ]);
  if (!beforeFile || !afterFile) {
    toastManager.add({
      type: "error",
      title: "Before/after captures are too large to attach",
    });
    return { status: "declined", reason: "too_large" };
  }

  if (!composerAcceptsImages(threadKey)) {
    toastManager.add({
      type: "error",
      title: "Selected model doesn't accept images",
    });
    return { status: "declined", reason: "images_unsupported" };
  }
  if (freeSlots(threadRef) < 2) {
    toastManager.add({
      type: "error",
      title: `Attaching a before/after pair needs 2 free slots (max ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS}).`,
    });
    return { status: "declined", reason: "attachment_limit" };
  }

  const beforeAttachment: ComposerImageAttachment = {
    type: "image",
    id: randomUUID(),
    name: beforeFile.name,
    mimeType: beforeFile.type,
    sizeBytes: beforeFile.size,
    previewUrl: URL.createObjectURL(beforeFile),
    file: beforeFile,
  };
  const afterAttachment: ComposerImageAttachment = {
    type: "image",
    id: randomUUID(),
    name: afterFile.name,
    mimeType: afterFile.type,
    sizeBytes: afterFile.size,
    previewUrl: URL.createObjectURL(afterFile),
    file: afterFile,
  };
  useComposerDraftStore.getState().addAttachments(threadRef, [beforeAttachment, afterAttachment]);
  const currentIds = new Set(
    (useComposerDraftStore.getState().getComposerDraft(threadRef)?.attachments ?? []).map(
      (entry) => entry.id,
    ),
  );
  const incoming = [beforeAttachment, afterAttachment];
  const accepted = incoming.filter((entry) => currentIds.has(entry.id));
  for (const entry of incoming) {
    if (!currentIds.has(entry.id)) URL.revokeObjectURL(entry.previewUrl);
  }
  if (accepted.length < 2) {
    for (const entry of accepted) {
      useComposerDraftStore.getState().removeAttachment(threadRef, entry.id);
    }
    return { status: "declined", reason: "rejected" };
  }

  const { unsaved } = await persistAttachmentsAndCheckDurability(
    threadRef,
    threadKey,
    accepted,
    "the before/after screenshots",
  );
  input.onComposerHandoff?.();
  const ids = accepted.map((entry) => entry.id);
  return unsaved.length > 0 ? { status: "unsaved", ids } : { status: "attached", ids };
}

/** Attaches plain text (logs or UI hierarchy) as a `.txt` file attachment on the composer draft. */
export async function attachDeviceTextToComposer(input: {
  readonly threadKey: string;
  readonly threadRef: ScopedThreadRef;
  readonly name: string;
  readonly text: string;
  readonly label?: string;
  readonly onComposerHandoff?: (() => void) | undefined;
}): Promise<DeviceComposerAttachResult> {
  const { threadKey, threadRef, name } = input;
  await ensureDraftAttachmentsHydrated(threadRef);
  if (freeSlots(threadRef) < 1) {
    toastManager.add({
      type: "error",
      title: `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} items per message.`,
    });
    return { status: "declined", reason: "attachment_limit" };
  }

  const encoder = new TextEncoder();
  let text = input.text;
  if (encoder.encode(text).byteLength > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
    const suffix = "\n\n[truncated to fit attachment size limit]";
    const maxBytes = PROVIDER_SEND_TURN_MAX_FILE_BYTES - encoder.encode(suffix).byteLength;
    const raw = encoder.encode(text).subarray(0, Math.max(0, maxBytes));
    text = `${new TextDecoder().decode(raw)}${suffix}`;
  }

  const file = new File([text], name, { type: "text/plain" });
  const resolved = resolveFileAttachmentType({ mimeType: file.type, fileName: file.name });
  const attachment: ComposerFileAttachment = {
    type: "file",
    kind: resolved?.kind ?? "text",
    id: randomUUID(),
    name: file.name,
    mimeType: "text/plain",
    sizeBytes: file.size,
    file,
  };

  useComposerDraftStore.getState().addAttachments(threadRef, [attachment]);
  const accepted = (
    useComposerDraftStore.getState().getComposerDraft(threadRef)?.attachments ?? []
  ).some((entry) => entry.id === attachment.id);
  if (!accepted) {
    return { status: "declined", reason: "rejected" };
  }

  const { unsaved } = await persistAttachmentsAndCheckDurability(
    threadRef,
    threadKey,
    [attachment],
    input.label ?? "the file",
  );
  input.onComposerHandoff?.();
  return unsaved.length > 0
    ? { status: "unsaved", ids: [attachment.id] }
    : { status: "attached", ids: [attachment.id] };
}

/** Converts an inspected accessibility element on a device into a composer `PickedElementContext`. */
export function deviceAxElementToPickedContext(input: {
  readonly device: Pick<DeviceSummary, "id" | "platform" | "name">;
  readonly element: DeviceAxElement;
  readonly foregroundApp?: DeviceForegroundApp | null;
  readonly screenSize?: { readonly width: number; readonly height: number } | null;
  readonly note?: string | null;
}): PickedElementContext {
  const { device, element, foregroundApp, screenSize } = input;
  const trimmedNote = input.note?.trim() ?? "";
  const width = Math.round(
    element.bounds?.width ?? (screenSize ? element.width * screenSize.width : element.width * 1000),
  );
  const height = Math.round(
    element.bounds?.height ??
      (screenSize ? element.height * screenSize.height : element.height * 1000),
  );
  const pctX = Math.round(element.x * 100);
  const pctY = Math.round(element.y * 100);
  const role = element.role.trim() || null;
  const label = element.label.trim() || null;
  const labelSuffix = label ? `[label=${JSON.stringify(label)}]` : "";
  const posSuffix = `@(${pctX}%,${pctY}%)`;
  const selector = element.resourceId
    ? `${device.platform}:${element.resourceId}${labelSuffix}${posSuffix}`
    : `${device.platform}:${role ?? "element"}${labelSuffix}${posSuffix}`;
  const text =
    element.text?.trim() ||
    (element.contentDescription?.trim() && element.contentDescription.trim() !== label
      ? element.contentDescription.trim()
      : null);

  return {
    note: trimmedNote.length > 0 ? trimmedNote : null,
    styleChanges: [],
    tagName: role ?? "element",
    role,
    name: label,
    selector,
    text,
    width: Math.max(0, width),
    height: Math.max(0, height),
    url: deviceContextUrl(device, foregroundApp),
    ...(element.resourceId ? { testId: element.resourceId } : {}),
    ...(element.className ? { className: element.className } : {}),
  };
}

/** Attaches an inspected device UI element as a picked-element chip on the composer draft. */
export function attachDeviceElementToComposer(input: {
  readonly threadRef: ScopedThreadRef;
  readonly device: Pick<DeviceSummary, "id" | "platform" | "name">;
  readonly element: DeviceAxElement;
  readonly foregroundApp?: DeviceForegroundApp | null;
  readonly screenSize?: { readonly width: number; readonly height: number } | null;
  readonly note?: string | null;
  readonly onComposerHandoff?: (() => void) | undefined;
}): { readonly status: "attached"; readonly id: string } {
  const context = deviceAxElementToPickedContext(input);
  const store = useComposerDraftStore.getState();
  const existing = store.getComposerDraft(input.threadRef)?.pickedElementContexts ?? [];
  const nextKey = pickedElementContextDedupKey(context);
  const duplicate = existing.find((entry) => pickedElementContextDedupKey(entry) === nextKey);
  if (duplicate) {
    input.onComposerHandoff?.();
    return { status: "attached", id: duplicate.id };
  }
  const draft: PickedElementContextDraft = {
    ...context,
    id: randomUUID(),
    threadId: input.threadRef.threadId,
    createdAt: new Date().toISOString(),
  };
  store.setPickedElementContexts(input.threadRef, [...existing, draft]);
  input.onComposerHandoff?.();
  return { status: "attached", id: draft.id };
}

/**
 * Attaches an annotated/marked-up device screenshot as a durable `DrawingContextDraft`
 * (image persisted in IndexedDB, metadata synced in localStorage).
 */
export async function attachDeviceDrawingToComposer(input: {
  readonly threadKey: string;
  readonly threadRef: ScopedThreadRef;
  readonly device: Pick<DeviceSummary, "id" | "platform" | "name">;
  readonly imageDataUrl: string;
  readonly foregroundApp?: DeviceForegroundApp | null;
  readonly note?: string | null;
  readonly circledElements?: ReadonlyArray<DeviceAxElement>;
  readonly screenSize?: { readonly width: number; readonly height: number } | null;
  readonly onComposerHandoff?: (() => void) | undefined;
}): Promise<DeviceComposerAttachResult> {
  const { threadKey, threadRef, device } = input;
  if (!composerAcceptsImages(threadKey)) {
    toastManager.add({
      type: "error",
      title: "Selected model doesn't accept images",
    });
    return { status: "declined", reason: "images_unsupported" };
  }
  await ensureDraftAttachmentsHydrated(threadRef);
  if (freeSlots(threadRef) < 1) {
    toastManager.add({
      type: "error",
      title: `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} items per message.`,
    });
    return { status: "declined", reason: "attachment_limit" };
  }

  const bounded = await prepareBoundedDrawingDataUrl(input.imageDataUrl);
  if (!bounded.ok) {
    toastManager.add({
      type: "error",
      title: "Annotated screenshot could not be attached",
      description:
        bounded.reason === "invalid_image"
          ? "The annotated image could not be read."
          : "The image exceeded the size limit.",
    });
    return { status: "declined", reason: bounded.reason };
  }
  const boundedDataUrl = bounded.dataUrl;

  if (!composerAcceptsImages(threadKey)) {
    toastManager.add({
      type: "error",
      title: "Selected model doesn't accept images",
    });
    return { status: "declined", reason: "images_unsupported" };
  }
  if (freeSlots(threadRef) < 1) {
    toastManager.add({
      type: "error",
      title: `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} items per message.`,
    });
    return { status: "declined", reason: "attachment_limit" };
  }

  const trimmedNote = input.note?.trim() ?? "";
  const elements = (input.circledElements ?? []).map((element) =>
    deviceAxElementToPickedContext({
      device,
      element,
      ...(input.foregroundApp !== undefined ? { foregroundApp: input.foregroundApp } : {}),
      ...(input.screenSize !== undefined ? { screenSize: input.screenSize } : {}),
    }),
  );
  const drawing: DrawingContextDraft = {
    id: randomUUID(),
    threadId: threadRef.threadId,
    createdAt: new Date().toISOString(),
    note: trimmedNote.length > 0 ? trimmedNote : null,
    imageDataUrl: boundedDataUrl,
    url: deviceContextUrl(device, input.foregroundApp),
    elements,
  };
  const store = useComposerDraftStore.getState();
  const current = store.getComposerDraft(threadRef)?.drawingContexts ?? [];
  store.setDrawingContexts(threadRef, [...current, drawing]);

  for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt += 1) {
    try {
      if ((await saveComposerDraftDrawings(threadRef)) === "saved") break;
    } catch {
      break;
    }
  }
  const now = useComposerDraftStore.getState().getComposerDraft(threadRef);
  const unsavedIds = new Set(now?.nonPersistedDrawingContextIds ?? []);
  const persistedIds = new Set(
    (now?.persistedDrawingContexts ?? [])
      .filter((entry) => !unsavedIds.has(entry.id))
      .map((entry) => entry.id),
  );
  const presentIds = new Set((now?.drawingContexts ?? []).map((entry) => entry.id));
  const durablySaved = presentIds.has(drawing.id) && persistedIds.has(drawing.id);

  if (!durablySaved) {
    const fallbackBlob = dataUrlToBlob(boundedDataUrl);
    if (fallbackBlob) {
      const ext = fallbackBlob.type === "image/jpeg" ? "jpg" : "png";
      keepDeviceRecording(
        threadKey,
        [{ blob: fallbackBlob, fileName: `markup-${slug(device.name)}-${clockStamp()}.${ext}` }],
        "The draft cannot keep the marked-up screenshot through a reload.",
      );
    }
    toastManager.add({
      type: "warning",
      title: "Markup added, not saved through a reload",
      description:
        "Browser storage could not save it. You can download a copy from the Device tab.",
    });
    input.onComposerHandoff?.();
    return { status: "unsaved", ids: [drawing.id] };
  }

  input.onComposerHandoff?.();
  return { status: "attached", ids: [drawing.id] };
}

/** Formats a `DeviceLogsResult` into a clean text file for chat attachment. */
export function formatDeviceLogsForAttachment(
  result: DeviceLogsResult,
  device: Pick<DeviceSummary, "name" | "version" | "platform">,
): { readonly name: string; readonly text: string } {
  const headerParts = [
    `${device.name} (${device.version})`,
    `source=${result.source}`,
    result.foregroundApp ? `foreground=${result.foregroundApp.id}` : null,
    `${result.entries.length} entries${result.truncated ? " (truncated)" : ""}`,
  ].filter(Boolean);
  const lines = [headerParts.join(" · ")];
  if (result.filterNote) lines.push(result.filterNote);
  if (result.entries.length > 0) lines.push("");
  for (const entry of result.entries) {
    const scope = [entry.process, entry.tag].filter(Boolean).join("/");
    const pid = entry.pid !== undefined ? `[${entry.pid}]` : "";
    lines.push(
      `${entry.timestamp} ${entry.level.toUpperCase().padEnd(5)} ${scope}${pid}: ${entry.message}`,
    );
  }
  return {
    name: `${slug(device.name)}-logs-${clockStamp()}.txt`,
    text: lines.join("\n"),
  };
}

/** Formats iOS `DeviceEventLog` entries into a clean text file for chat attachment. */
export function formatDeviceEventLogForAttachment(
  entries: ReadonlyArray<DeviceEventLogEntry>,
  device: Pick<DeviceSummary, "name" | "version">,
): { readonly name: string; readonly text: string } {
  const lines = [`${device.name} (${device.version}) · ${entries.length} simulator events`, ""];
  for (const entry of entries) {
    const kind = entry.kind ? `[${entry.kind}] ` : "";
    lines.push(`${entry.timestamp} ${kind}${entry.summary}`);
  }
  return {
    name: `${slug(device.name)}-events-${clockStamp()}.txt`,
    text: lines.join("\n"),
  };
}

/** Formats a full `DeviceAxTreeSnapshot` into a clean `.txt` attachment. */
export function formatDeviceAxTreeForAttachment(
  snapshot: DeviceAxTreeSnapshot,
  device: Pick<DeviceSummary, "name" | "version" | "platform">,
  foregroundApp?: DeviceForegroundApp | null,
): { readonly name: string; readonly text: string } {
  return {
    name: `${slug(device.name)}-ui-tree-${clockStamp()}.txt`,
    text: formatDeviceAxTreeText(snapshot, {
      deviceName: device.name,
      platform: device.platform,
      version: device.version,
      appId: foregroundApp?.id ?? null,
    }),
  };
}
