// @effect-diagnostics nodeBuiltinImport:off
import NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import {
  BROWSER_CLIP_CHUNK_BYTES,
  BROWSER_CLIP_MAX_BYTES,
  PreviewAutomationExecutionError,
  type PreviewAutomationError,
} from "@threadlines/contracts";
import { createAttachmentId } from "../attachmentStore.ts";

const metadata = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  sizeBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: BROWSER_CLIP_MAX_BYTES })),
  extension: Schema.Literals(["mp4", "webm"]),
  truncated: Schema.Boolean,
});

function failure(detail: string) {
  return new PreviewAutomationExecutionError({ operation: "recordingStop", detail });
}

/** Only the server chooses a path. Publish after all chunks have arrived. */
export const saveBrowserClip = Effect.fn("saveBrowserClip")(function* (
  attachmentsDir: string,
  threadId: string,
  result: unknown,
  read: (id: string, offset: number) => Effect.Effect<unknown, PreviewAutomationError>,
) {
  const clip = yield* Schema.decodeUnknownEffect(metadata)(result).pipe(
    Effect.mapError(() => failure("Invalid browser recording.")),
  );
  const id = createAttachmentId(threadId);
  if (!id) return yield* failure("Cannot store a recording for this thread.");
  const name = id + "." + clip.extension;
  const fileSystem = yield* FileSystem.FileSystem;
  const target = NodePath.join(attachmentsDir, name);
  const staging = target + ".partial";
  yield* Effect.gen(function* () {
    yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fileSystem.open(staging, { flag: "wx", mode: 0o600 });
        for (let offset = 0; offset < clip.sizeBytes; offset += BROWSER_CLIP_CHUNK_BYTES) {
          const data = yield* read(clip.id, offset).pipe(Effect.retry({ times: 1 }));
          const bytes = typeof data === "string" ? Buffer.from(data, "base64") : null;
          if (
            !bytes ||
            bytes.length !== Math.min(BROWSER_CLIP_CHUNK_BYTES, clip.sizeBytes - offset)
          ) {
            return yield* failure("Incomplete browser recording.");
          }
          yield* file.writeAll(bytes);
        }
      }),
    );
    yield* fileSystem.rename(staging, target);
  }).pipe(
    Effect.ensuring(fileSystem.remove(staging, { force: true }).pipe(Effect.ignore)),
    Effect.mapError((error) =>
      error._tag === "PlatformError" ? failure("Could not save the browser recording.") : error,
    ),
  );
  // Reading at EOF acknowledges the rename. A lost acknowledgment only delays cleanup.
  yield* read(clip.id, clip.sizeBytes).pipe(Effect.timeout("2 seconds"), Effect.ignore);
  return {
    markdown: "![Browser recording](/attachments/" + name + ")",
    sizeBytes: clip.sizeBytes,
    truncated: clip.truncated,
  };
});
