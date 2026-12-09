// @effect-diagnostics nodeBuiltinImport:off -- node:url links a staged file; node:fs reads it without following a link.
/**
 * How an attachment reaches an ACP agent as prompt content. By default an
 * image goes inline and any other file goes as a note naming its staged path
 * (`buildFileAttachmentNote`), which works for every agent. An agent that
 * reads more natively says so per attachment (`AcpProviderDescriptor.
 * attachmentDelivery`), and the ways here are plain ACP content blocks:
 *
 * - `inline`: an image or audio block with the bytes.
 * - `blob`: an embedded binary `resource` (video, PDF, or audio), falling back
 *   to a note when it doesn't fit.
 * - `blob-or-link`: an embedded binary `resource`, falling back to a
 *   `resource_link` when it doesn't fit.
 * - `link`: a `resource_link` to the staged file (ACP's baseline block).
 * - `text`: an embedded text `resource`, decoded as UTF-8, or UTF-16 when the
 *   file starts with its byte order mark.
 *
 * Anything that doesn't fit its way (too big, empty, not text after all) falls
 * back to its fallback block, so a file always reaches the agent one way or
 * another.
 *
 * @module provider/acp/AcpPromptAttachments
 */
import { type ChatAttachment, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/schema";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import { pathToFileURL } from "node:url";

import {
  buildFileAttachmentNote,
  INLINE_TEXT_ATTACHMENT_MAX_BYTES,
} from "../fileAttachmentPrompt.ts";

/** How one attachment travels (see the module comment). */
export type AcpAttachmentDelivery = "inline" | "blob" | "blob-or-link" | "link" | "text" | "note";

/** The most bytes one audio, video, or PDF attachment may send inline (matches `agy acp` 1.5.27). */
export const INLINE_MEDIA_ITEM_MAX_BYTES = 20 * 1024 * 1024;
/** The most binary media bytes one message sends inline (matches `agy acp` 1.5.27's 30 MiB cap). */
export const INLINE_MEDIA_MESSAGE_MAX_BYTES = 30 * 1024 * 1024;
/** The most embedded text bytes one message sends inline (separate from the binary media cap). */
export const INLINE_TEXT_MESSAGE_MAX_BYTES = 10 * 1024 * 1024;

/** A MIME type without its parameters (`text/plain; charset=utf-8` is `text/plain`). */
export function bareMimeType(mimeType: string): string {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

/** What one message has sent inline so far. */
export interface AcpAttachmentBudget {
  /** Binary media bytes sent inline (images, audio, and embedded binary resources). */
  inlineBytes: number;
  /** Embedded text bytes sent inline (tracked separately from the 30 MiB media cap). */
  textBytes?: number;
}

/**
 * Text as the file holds it: UTF-16 with its byte order mark, else UTF-8.
 * `undefined` for bytes that aren't valid text in that encoding, or hold a NUL.
 */
export function decodeAttachmentText(bytes: Uint8Array): string | undefined {
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? "utf-16le"
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? "utf-16be"
        : "utf-8";
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return text.includes("\0") ? undefined : text;
  } catch {
    return undefined;
  }
}

const note = (attachment: ChatAttachment, path: string): EffectAcpSchema.ContentBlock => ({
  type: "text",
  text: buildFileAttachmentNote(attachment, path),
});

/** A staged attachment that couldn't be read, or isn't a regular file. */
export class AcpAttachmentReadError extends Schema.TaggedError<AcpAttachmentReadError>()(
  "AcpAttachmentReadError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const isAttachmentReadError = Schema.is(AcpAttachmentReadError);

const notAFile = (name: string) =>
  new AcpAttachmentReadError({ message: `Attachment '${name}' is not a regular file.` });

/** The limit one attachment sent this way may reach, before the message's own. */
function deliveryLimit(
  delivery: "inline" | "blob" | "blob-or-link" | "text",
  mimeType: string,
): number {
  if (delivery === "text") return INLINE_TEXT_ATTACHMENT_MAX_BYTES;
  if (delivery === "blob" || delivery === "blob-or-link") return INLINE_MEDIA_ITEM_MAX_BYTES;
  return mimeType.startsWith("audio/")
    ? INLINE_MEDIA_ITEM_MAX_BYTES
    : PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;
}

/**
 * The staged file's bytes, read through one handle: never through a link,
 * only a regular file, and no more than `maxBytes` whatever its record or
 * its size says (it may have grown). `too-big` past the cap. Fails when the
 * staged file isn't a regular file or can't be read.
 */
const readStaged = (path: string, name: string, maxBytes: number) =>
  Effect.tryPromise({
    try: async (): Promise<Uint8Array | "too-big"> => {
      // Check lstat up front too: Windows has no O_NOFOLLOW, so open() alone
      // would follow a symlink to a regular file.
      const linkStat = await NodeFSP.lstat(path);
      if (!linkStat.isFile()) throw notAFile(name);
      const handle = await NodeFSP.open(
        path,
        NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0),
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw notAFile(name);
        if (linkStat.ino !== 0 && (stat.dev !== linkStat.dev || stat.ino !== linkStat.ino)) {
          throw notAFile(name);
        }
        if (stat.size > maxBytes) return "too-big";
        // Size the buffer from stat.size + 1 so small attachments don't allocate
        // maxBytes + 1 (10-20 MiB), while still growing up to maxBytes + 1 to
        // catch a file that grew past maxBytes since stat.
        const limit = maxBytes + 1;
        let buffer = Buffer.allocUnsafe(Math.min(limit, Math.max(1, stat.size + 1)));
        let total = 0;
        while (total < limit) {
          if (total === buffer.length) {
            const nextCapacity = Math.min(limit, Math.max(buffer.length * 2, total + 4096));
            const next = Buffer.allocUnsafe(nextCapacity);
            buffer.copy(next, 0, 0, total);
            buffer = next;
          }
          const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
          if (bytesRead === 0) break;
          total += bytesRead;
        }
        return total > maxBytes ? "too-big" : buffer.subarray(0, total);
      } finally {
        await handle.close();
      }
    },
    catch: (cause) =>
      isAttachmentReadError(cause)
        ? cause
        : new AcpAttachmentReadError({ message: `Could not read attachment '${name}'.`, cause }),
  });

/** Whether the staged file is a regular file, not a link, for a link to it. */
const isStagedFile = (path: string) =>
  Effect.promise(() =>
    NodeFSP.lstat(path).then(
      (info) => info.isFile(),
      () => false,
    ),
  );

/**
 * The content blocks for one attachment, sent the way `delivery` says, or
 * as its fallback (`resource_link` for `blob-or-link`, else its note) when it
 * doesn't fit that way. Binary media bytes sent inline are charged to the
 * message's media budget as read, not as recorded; embedded text is budgeted
 * separately so it never eats into the agent's binary media cap. Fails only
 * when the staged file can't be read, or isn't a regular file.
 */
export const acpAttachmentContent = (input: {
  readonly attachment: ChatAttachment;
  readonly path: string;
  readonly delivery: AcpAttachmentDelivery;
  readonly budget: AcpAttachmentBudget;
}) =>
  Effect.gen(function* () {
    const { attachment, path, delivery, budget } = input;
    const rawBareMime = bareMimeType(attachment.mimeType);
    const mimeType =
      rawBareMime ||
      (attachment.type === "file" && attachment.kind === "pdf" ? "application/pdf" : "");
    const makeLink = () =>
      Effect.gen(function* () {
        if (!(yield* isStagedFile(path))) {
          return yield* notAFile(attachment.name);
        }
        return [
          {
            type: "resource_link",
            uri: pathToFileURL(path).href,
            name: attachment.name,
            mimeType,
            size: attachment.sizeBytes,
          },
        ] satisfies ReadonlyArray<EffectAcpSchema.ContentBlock>;
      });

    if (delivery === "note") return [note(attachment, path)];
    if (delivery === "link") return yield* makeLink();

    if (delivery === "text") {
      const usedTextBytes = budget.textBytes ?? 0;
      const cap = Math.min(
        deliveryLimit("text", mimeType),
        INLINE_TEXT_MESSAGE_MAX_BYTES - usedTextBytes,
      );
      if (cap <= 0 || attachment.sizeBytes > cap) return [note(attachment, path)];
      const bytes = yield* readStaged(path, attachment.name, cap);
      if (bytes === "too-big") return [note(attachment, path)];
      const text = decodeAttachmentText(bytes);
      if (text === undefined) return [note(attachment, path)];
      budget.textBytes = usedTextBytes + bytes.byteLength;
      return [
        {
          type: "resource",
          resource: { uri: pathToFileURL(path).href, mimeType, text },
        },
      ] satisfies ReadonlyArray<EffectAcpSchema.ContentBlock>;
    }

    const fallback = () =>
      delivery === "blob-or-link" ? makeLink() : Effect.succeed([note(attachment, path)]);
    const cap = Math.min(
      deliveryLimit(delivery, mimeType),
      INLINE_MEDIA_MESSAGE_MAX_BYTES - budget.inlineBytes,
    );
    // A record already past the cap is never read.
    if (cap <= 0 || attachment.sizeBytes > cap) return yield* fallback();
    const bytes = yield* readStaged(path, attachment.name, cap);
    if (bytes === "too-big" || bytes.byteLength === 0) return yield* fallback();
    budget.inlineBytes += bytes.byteLength;
    const data = Buffer.from(bytes).toString("base64");
    if (delivery === "blob" || delivery === "blob-or-link") {
      return [
        {
          type: "resource",
          resource: {
            uri: pathToFileURL(path).href,
            mimeType: mimeType || attachment.mimeType,
            blob: data,
          },
        },
      ] satisfies ReadonlyArray<EffectAcpSchema.ContentBlock>;
    }
    return [
      mimeType.startsWith("audio/")
        ? { type: "audio", data, mimeType }
        : { type: "image", data, mimeType: mimeType || attachment.mimeType },
    ] satisfies ReadonlyArray<EffectAcpSchema.ContentBlock>;
  });
