// @effect-diagnostics nodeBuiltinImport:off
import * as os from "node:os";
import * as path from "node:path";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";

import type { ChatAttachment } from "@threadlines/contracts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";

import { canMakeSymlinks } from "../../testUtils/symlinks.ts";
import { antigravityAttachmentDelivery } from "../antigravity/AntigravityAttachments.ts";
import {
  type AcpAttachmentBudget,
  acpAttachmentContent,
  INLINE_MEDIA_ITEM_MAX_BYTES,
  INLINE_MEDIA_MESSAGE_MAX_BYTES,
  INLINE_TEXT_MESSAGE_MAX_BYTES,
} from "./AcpPromptAttachments.ts";

const image = (sizeBytes: number): ChatAttachment => ({
  type: "image",
  id: "img-1",
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes,
});

const withDir = <A, E>(use: (dir: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "acp-attachments-"))),
    use,
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );

describe("acpAttachmentContent", () => {
  it.live.skipIf(!canMakeSymlinks)("refuses a staged file replaced by a link", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const target = path.join(dir, "secret.png");
        const staged = path.join(dir, "img-1.png");
        yield* Effect.promise(async () => {
          await writeFile(target, "secret");
          await symlink(target, staged);
        });
        const error = yield* Effect.flip(
          acpAttachmentContent({
            attachment: image(6),
            path: staged,
            delivery: "inline",
            budget: { inlineBytes: 0 },
          }),
        );
        expect(error._tag).toBe("AcpAttachmentReadError");
        // A PDF link to it is refused too, including when blob-or-link falls back to link.
        const pdf: ChatAttachment = {
          ...image(6),
          type: "file",
          kind: "pdf",
          mimeType: "application/pdf",
        };
        const linked = yield* Effect.flip(
          acpAttachmentContent({
            attachment: pdf,
            path: staged,
            delivery: "link",
            budget: { inlineBytes: 0 },
          }),
        );
        expect(linked._tag).toBe("AcpAttachmentReadError");
        const blobLinked = yield* Effect.flip(
          acpAttachmentContent({
            attachment: pdf,
            path: staged,
            delivery: "blob-or-link",
            budget: { inlineBytes: 0 },
          }),
        );
        expect(blobLinked._tag).toBe("AcpAttachmentReadError");
        const blobFallbackLinked = yield* Effect.flip(
          acpAttachmentContent({
            attachment: { ...pdf, sizeBytes: INLINE_MEDIA_ITEM_MAX_BYTES + 1 },
            path: staged,
            delivery: "blob-or-link",
            budget: { inlineBytes: 0 },
          }),
        );
        expect(blobFallbackLinked._tag).toBe("AcpAttachmentReadError");
        const videoLinked = yield* Effect.flip(
          acpAttachmentContent({
            attachment: {
              ...image(6),
              type: "file",
              kind: "other",
              name: "clip.mp4",
              mimeType: "video/mp4",
            },
            path: staged,
            delivery: "blob",
            budget: { inlineBytes: 0 },
          }),
        );
        expect(videoLinked._tag).toBe("AcpAttachmentReadError");
      }),
    ),
  );

  it.live("refuses a staged attachment path replaced by a directory link", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const outsideDir = path.join(dir, "outside");
        const staged = path.join(dir, "img-1.png");
        yield* Effect.promise(async () => {
          await mkdir(outsideDir, { recursive: true });
          await symlink(outsideDir, staged, process.platform === "win32" ? "junction" : "dir");
        });
        const error = yield* Effect.flip(
          acpAttachmentContent({
            attachment: image(6),
            path: staged,
            delivery: "inline",
            budget: { inlineBytes: 0 },
          }),
        );
        expect(error._tag).toBe("AcpAttachmentReadError");
      }),
    ),
  );

  it.live("enforces the 30 MiB inline media cap, tracks text separately, and handles blobs", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const staged = path.join(dir, "img-1.png");
        // The record says 4 bytes; the file has grown past an image's limit.
        yield* Effect.promise(() => writeFile(staged, Buffer.alloc(10 * 1024 * 1024 + 1)));
        const grown = yield* acpAttachmentContent({
          attachment: image(4),
          path: staged,
          delivery: "inline",
          budget: { inlineBytes: 0 },
        });
        expect(grown.map((block) => block.type)).toEqual(["text"]);

        // The message's 30 MiB inline media cap is charged with the real bytes.
        yield* Effect.promise(() => writeFile(staged, Buffer.alloc(3_000)));
        const budget = { inlineBytes: INLINE_MEDIA_MESSAGE_MAX_BYTES - 2_000 };
        const over = yield* acpAttachmentContent({
          attachment: image(4),
          path: staged,
          delivery: "inline",
          budget,
        });
        expect(over.map((block) => block.type)).toEqual(["text"]);
        const roomy = { inlineBytes: 0 };
        const sent = yield* acpAttachmentContent({
          attachment: image(4),
          path: staged,
          delivery: "inline",
          budget: roomy,
        });
        expect(sent.map((block) => block.type)).toEqual(["image"]);
        expect(roomy.inlineBytes).toBe(3_000);

        // Empty media files on disk never emit empty base64 payloads (rejected by agy 1.5.27).
        const emptyAudio = path.join(dir, "empty.mp3");
        yield* Effect.promise(() => writeFile(emptyAudio, Buffer.alloc(0)));
        const emptyInline = yield* acpAttachmentContent({
          attachment: {
            type: "file",
            kind: "other",
            id: "aud-empty",
            name: "empty.mp3",
            mimeType: "audio/mpeg",
            sizeBytes: 3,
          },
          path: emptyAudio,
          delivery: "inline",
          budget: { inlineBytes: 0 },
        });
        expect(emptyInline.map((block) => block.type)).toEqual(["text"]);

        // Embedded video blob charges the 30 MiB media cap and falls back to a note over budget.
        const clipPath = path.join(dir, "demo.mp4");
        const clipBytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
        yield* Effect.promise(() => writeFile(clipPath, clipBytes));
        const video: ChatAttachment = {
          type: "file",
          kind: "other",
          id: "vid-1",
          name: "demo.mp4",
          mimeType: "video/mp4",
          sizeBytes: clipBytes.byteLength,
        };
        const videoSent = yield* acpAttachmentContent({
          attachment: video,
          path: clipPath,
          delivery: "blob",
          budget: roomy,
        });
        expect(videoSent).toMatchObject([
          {
            type: "resource",
            resource: {
              mimeType: "video/mp4",
              blob: clipBytes.toString("base64"),
            },
          },
        ]);
        expect(roomy.inlineBytes).toBe(3_000 + clipBytes.byteLength);
        const videoOver = yield* acpAttachmentContent({
          attachment: video,
          path: clipPath,
          delivery: "blob",
          budget: { inlineBytes: INLINE_MEDIA_MESSAGE_MAX_BYTES },
        });
        expect(videoOver.map((block) => block.type)).toEqual(["text"]);

        // Embedded PDF (`blob-or-link`) embeds within budget and falls back to `resource_link` over budget or when empty.
        const pdfPath = path.join(dir, "spec.pdf");
        const pdfBytes = Buffer.from("%PDF-1.7\n");
        yield* Effect.promise(() => writeFile(pdfPath, pdfBytes));
        const pdf: ChatAttachment = {
          type: "file",
          kind: "pdf",
          id: "pdf-1",
          name: "spec.pdf",
          mimeType: "application/pdf",
          sizeBytes: pdfBytes.byteLength,
        };
        const pdfSent = yield* acpAttachmentContent({
          attachment: pdf,
          path: pdfPath,
          delivery: "blob-or-link",
          budget: roomy,
        });
        expect(pdfSent).toMatchObject([
          {
            type: "resource",
            resource: {
              mimeType: "application/pdf",
              blob: pdfBytes.toString("base64"),
            },
          },
        ]);
        expect(roomy.inlineBytes).toBe(3_000 + clipBytes.byteLength + pdfBytes.byteLength);
        const pdfOver = yield* acpAttachmentContent({
          attachment: pdf,
          path: pdfPath,
          delivery: "blob-or-link",
          budget: { inlineBytes: INLINE_MEDIA_MESSAGE_MAX_BYTES },
        });
        expect(pdfOver).toMatchObject([
          { type: "resource_link", name: "spec.pdf", mimeType: "application/pdf" },
        ]);

        // Embedded text is tracked separately from the 30 MiB binary media cap.
        const notes = path.join(dir, "notes.txt");
        yield* Effect.promise(() => writeFile(notes, "x".repeat(3_000)));
        const text: ChatAttachment = {
          type: "file",
          kind: "text",
          id: "txt-1",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 3_000,
        };
        const textWithFullMedia: AcpAttachmentBudget = {
          inlineBytes: INLINE_MEDIA_MESSAGE_MAX_BYTES,
        };
        const sentText = yield* acpAttachmentContent({
          attachment: text,
          path: notes,
          delivery: "text",
          budget: textWithFullMedia,
        });
        expect(sentText).toMatchObject([
          { type: "resource", resource: { mimeType: "text/plain", text: "x".repeat(3_000) } },
        ]);
        expect(textWithFullMedia.inlineBytes).toBe(INLINE_MEDIA_MESSAGE_MAX_BYTES);
        expect(textWithFullMedia.textBytes).toBe(3_000);

        const fullText = yield* acpAttachmentContent({
          attachment: text,
          path: notes,
          delivery: "text",
          budget: { inlineBytes: 0, textBytes: INLINE_TEXT_MESSAGE_MAX_BYTES - 2_000 },
        });
        expect(fullText.map((block) => block.type)).toEqual(["text"]);
      }),
    ),
  );
});

describe("antigravityAttachmentDelivery", () => {
  const initWithVersion = (version?: string) =>
    version !== undefined ? { agentInfo: { name: "agy", version } } : undefined;
  const fullCaps = { image: true, audio: true, embeddedContext: true };

  it("gates embedded PDF and video blobs on Antigravity 1.5.27+ and supports GIF inline", () => {
    const gif: ChatAttachment = {
      type: "image",
      id: "gif-1",
      name: "anim.gif",
      mimeType: "image/gif",
      sizeBytes: 12,
    };
    const svg: ChatAttachment = {
      type: "image",
      id: "svg-1",
      name: "logo.svg",
      mimeType: "image/svg+xml",
      sizeBytes: 12,
    };
    const pdf: ChatAttachment = {
      type: "file",
      kind: "pdf",
      id: "pdf-1",
      name: "spec.pdf",
      mimeType: "application/pdf",
      sizeBytes: 9,
    };
    const video: ChatAttachment = {
      type: "file",
      kind: "other",
      id: "vid-1",
      name: "demo.mp4",
      mimeType: "video/mp4",
      sizeBytes: 16,
    };
    const audio: ChatAttachment = {
      type: "file",
      kind: "other",
      id: "aud-1",
      name: "clip.opus",
      mimeType: "audio/opus",
      sizeBytes: 16,
    };
    const text: ChatAttachment = { ...pdf, kind: "text", mimeType: "text/plain" };

    // Images (including GIF) follow promptCapabilities.image.
    expect(antigravityAttachmentDelivery(gif, fullCaps, initWithVersion("1.5.27"))).toBe("inline");
    expect(antigravityAttachmentDelivery(gif, { image: false }, initWithVersion("1.5.27"))).toBe(
      "note",
    );
    expect(antigravityAttachmentDelivery(svg, fullCaps, initWithVersion("1.5.27"))).toBe("note");

    // Audio follows promptCapabilities.audio.
    expect(antigravityAttachmentDelivery(audio, fullCaps, initWithVersion("1.5.27"))).toBe(
      "inline",
    );
    expect(antigravityAttachmentDelivery(audio, { audio: false }, initWithVersion("1.5.26"))).toBe(
      "note",
    );

    // 1.5.27+ embeds PDFs (with link fallback) and videos when embeddedContext is advertised.
    expect(antigravityAttachmentDelivery(pdf, fullCaps, initWithVersion("1.5.27"))).toBe(
      "blob-or-link",
    );
    expect(antigravityAttachmentDelivery(video, fullCaps, initWithVersion("1.5.27"))).toBe("blob");
    expect(
      antigravityAttachmentDelivery(pdf, { embeddedContext: false }, initWithVersion("1.5.27")),
    ).toBe("link");
    expect(
      antigravityAttachmentDelivery(video, { embeddedContext: false }, initWithVersion("1.5.27")),
    ).toBe("note");

    // Older versions and unknown versions keep PDFs as links and videos as path notes.
    expect(antigravityAttachmentDelivery(pdf, {})).toBe("link");
    expect(antigravityAttachmentDelivery(pdf, { embeddedContext: false })).toBe("link");
    expect(antigravityAttachmentDelivery(pdf, fullCaps, initWithVersion("1.5.26"))).toBe("link");
    expect(antigravityAttachmentDelivery(pdf, fullCaps, initWithVersion("1.5.27-rc1"))).toBe(
      "link",
    );
    expect(antigravityAttachmentDelivery(video, fullCaps, initWithVersion("1.5.26"))).toBe("note");
    expect(antigravityAttachmentDelivery(video, fullCaps)).toBe("note");

    // Embedded text still needs embeddedContext.
    expect(antigravityAttachmentDelivery(text, { embeddedContext: false })).toBe("note");
    expect(antigravityAttachmentDelivery(text, fullCaps, initWithVersion("1.5.26"))).toBe("text");
  });
});
