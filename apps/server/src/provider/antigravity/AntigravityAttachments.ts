/**
 * How each attachment reaches Antigravity (`AcpProviderDescriptor.attachmentDelivery`).
 *
 * `agy acp` reads images inline, audio inline when `promptCapabilities.audio`
 * is advertised (1.5.27+), text files embedded as text (1.5.13+), and on
 * 1.5.27+ embedded binary `resource` blocks for videos and PDFs (falling back
 * to `resource_link` for PDFs and a path note for videos when too large or on
 * older builds). Everything else, and anything the agent's `initialize` answer
 * doesn't offer, goes as a note naming the staged file for the agent to open,
 * as for every ACP agent. MIME parameters (`; charset=utf-8`) are dropped
 * before deciding.
 *
 * @module provider/antigravity/AntigravityAttachments
 */
import type { ChatAttachment } from "@threadlines/contracts";
import type * as EffectAcpSchema from "effect-acp/schema";

import { type AcpAttachmentDelivery, bareMimeType } from "../acp/AcpPromptAttachments.ts";
import { antigravitySupportsEmbeddedMediaVersion } from "./AntigravityRelease.ts";

const IMAGE_MIME_TYPES = new Set([
  "image/bmp",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const AUDIO_MIME_TYPES = new Set([
  "audio/aac",
  "audio/aiff",
  "audio/flac",
  "audio/mp3",
  "audio/mpeg",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/ogg",
  "audio/opus",
  "audio/wav",
  "audio/wave",
  "audio/x-wav",
  "audio/webm",
]);
const VIDEO_MIME_TYPES = new Set([
  "video/3gpp",
  "video/avi",
  "video/mov",
  "video/mp4",
  "video/mpeg",
  "video/mpg",
  "video/ogg",
  "video/quicktime",
  "video/webm",
  "video/wmv",
  "video/x-flv",
  "video/x-matroska",
  "video/x-ms-wmv",
  "video/x-msvideo",
]);
/** Application types that hold text, beyond `text/*`. */
const TEXT_APPLICATION_MIME_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/javascript",
  "application/typescript",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/x-sh",
]);

/**
 * Text the server stored as some other kind: a UTF-16 file reads as binary
 * to the server's UTF-8 check, so it arrives as `other` with its text type.
 * The core decodes it (with its byte order mark) or falls back to the note.
 */
const isTextType = (mimeType: string) =>
  mimeType.startsWith("text/") || TEXT_APPLICATION_MIME_TYPES.has(mimeType);

export function antigravityAttachmentDelivery(
  attachment: ChatAttachment,
  capabilities: EffectAcpSchema.PromptCapabilities | null | undefined,
  initializeResult?: Pick<EffectAcpSchema.InitializeResponse, "agentInfo"> | null | undefined,
): AcpAttachmentDelivery {
  const mimeType = bareMimeType(attachment.mimeType);
  if (attachment.type === "image") {
    return IMAGE_MIME_TYPES.has(mimeType) && capabilities?.image === true ? "inline" : "note";
  }
  if (AUDIO_MIME_TYPES.has(mimeType)) return capabilities?.audio === true ? "inline" : "note";
  const supportsEmbeddedMedia =
    capabilities?.embeddedContext === true &&
    antigravitySupportsEmbeddedMediaVersion(initializeResult?.agentInfo?.version);
  // 1.5.27+ accepts embedded PDF blobs directly in multimodal prompts; older
  // builds and oversized PDFs keep `resource_link`, which every ACP agent reads.
  if (attachment.kind === "pdf" || mimeType === "application/pdf") {
    return supportsEmbeddedMedia ? "blob-or-link" : "link";
  }
  if (capabilities?.embeddedContext !== true) return "note";
  if (attachment.kind === "text" || isTextType(mimeType)) return "text";
  if (VIDEO_MIME_TYPES.has(mimeType)) return supportsEmbeddedMedia ? "blob" : "note";
  return "note";
}
