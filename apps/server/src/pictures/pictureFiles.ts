// @effect-diagnostics nodeBuiltinImport:off
/**
 * The files tool steps' pictures are kept in
 * (docs/design/picture-storage.md):
 * `<attachments>/pictures/<thread folder>/<uuid>.<ext>`, where the uuid is the
 * start of the bytes' SHA-256. The same picture in one thread is one file.
 *
 * Plain functions, because the server and the process that moves old pictures
 * both write here.
 *
 * @module pictureFiles
 */
import { createHash, randomUUID } from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import {
  makePictureId,
  parsePictureId,
  type StoredPictureRef,
} from "@threadlines/shared/storedPictures";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import { detectRasterImageMimeType } from "../imageMime.ts";
import { renameFolder } from "../vcs/clearedWorktrees.ts";
import { readPictureSize } from "./pictureSize.ts";

/** A smaller picture stays in the row: a file each would cost more than it saves. */
export const PICTURE_FILE_MIN_BYTES = 12 * 1024;

/** The formats kept as files. SVG isn't one: it is text that can carry scripts. */
const EXTENSION_BY_MEDIA_TYPE = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
  "image/bmp": ".bmp",
} as const;
type PictureMediaType = keyof typeof EXTENSION_BY_MEDIA_TYPE;

const PICTURE_FILE_PATTERN =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:png|jpg|webp|gif|avif|bmp)$/u;

export const picturesDirOf = (attachmentsDir: string) => NodePath.join(attachmentsDir, "pictures");

/** The id of the picture a file in a thread's folder holds; null for any other file. */
export function pictureIdOfFile(threadFolder: string, fileName: string): string | null {
  const match = PICTURE_FILE_PATTERN.exec(fileName);
  return match ? makePictureId(threadFolder, match[1]!) : null;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A picture ready to be written, and the reference that will stand for it. */
export interface PictureToStore {
  readonly ref: StoredPictureRef;
  readonly bytes: Buffer;
  readonly hash: string;
}

/**
 * Reads one picture out of a step. Null leaves it in the row: too small, not a
 * format kept as a file, or base64 that would not come back the same.
 */
export function pictureToStore(threadFolder: string, base64: string): PictureToStore | null {
  if (base64.length < (PICTURE_FILE_MIN_BYTES * 4) / 3) return null;
  const bytes = Buffer.from(base64, "base64");
  if (bytes.byteLength < PICTURE_FILE_MIN_BYTES) return null;
  const mediaType = detectRasterImageMimeType(bytes) as PictureMediaType | null;
  if (mediaType === null || !Object.hasOwn(EXTENSION_BY_MEDIA_TYPE, mediaType)) return null;
  if (bytes.toString("base64") !== base64) return null;
  const hash = sha256(bytes);
  const uuid = [
    hash.slice(0, 8),
    hash.slice(8, 12),
    hash.slice(12, 16),
    hash.slice(16, 20),
    hash.slice(20, 32),
  ].join("-");
  return {
    ref: {
      type: "stored",
      id: makePictureId(threadFolder, uuid),
      media_type: mediaType,
      size: bytes.byteLength,
      ...readPictureSize(bytes, mediaType),
    },
    bytes,
    hash,
  };
}

const codeOf = (cause: unknown) => (cause as NodeJS.ErrnoException | undefined)?.code;

/** Makes a finished rename, or a new folder, survive a power cut. Fails when it can't. */
async function flushRename(file: string): Promise<void> {
  // Windows can't open a folder to flush it. Flushing the renamed file writes
  // the drive's log up to and including the rename.
  const handle =
    process.platform === "win32"
      ? await NodeFs.open(file, "r+")
      : await NodeFs.open(NodePath.dirname(file), "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Folders that are on disk, so only a thread's first picture waits for that. */
const flushedFolders = new Set<string>();

/** Creates a thread's folder, on disk before anything in it matters. */
async function makePictureFolder(attachmentsDir: string, folder: string): Promise<void> {
  const first = await NodeFs.mkdir(folder, { recursive: true });
  if (process.platform === "win32") return;
  if (first !== undefined) flushedFolders.delete(folder);
  if (flushedFolders.has(folder)) return;
  // Every new folder is an entry in the one above it. One that was there may
  // come from a write that failed to flush it, or hasn't yet.
  const pictures = picturesDirOf(attachmentsDir);
  const top = first !== undefined && first.length < pictures.length ? first : pictures;
  for (let made = folder; ; made = NodePath.dirname(made)) {
    await flushRename(made);
    if (made === top) break;
  }
  flushedFolders.add(folder);
}

const holds = async (file: string, hash: string) => sha256(await NodeFs.readFile(file)) === hash;

/**
 * Writes one picture, and returns only once its file is on disk, whole, and
 * read back with the same hash. Fails otherwise, and the bytes must then stay
 * where they are. A file already there is used when it holds the same bytes;
 * true when there was none.
 */
export async function writePictureFile(
  attachmentsDir: string,
  picture: PictureToStore,
): Promise<boolean> {
  const file = pictureFilePath(attachmentsDir, picture.ref);
  try {
    if (await holds(file, picture.hash)) {
      // Whoever wrote it may have stopped before its rename was flushed.
      await flushRename(file);
      return false;
    }
    throw new Error("A picture's file holds other bytes than its name says.");
  } catch (cause) {
    if (codeOf(cause) !== "ENOENT") throw cause;
  }
  const next = `${file}.${randomUUID()}.tmp`;
  const writeNext = () =>
    NodeFs.writeFile(next, picture.bytes, { mode: 0o600, flag: "wx", flush: true });
  try {
    await makePictureFolder(attachmentsDir, NodePath.dirname(file));
    await writeNext().catch(async (cause: unknown) => {
      if (codeOf(cause) !== "ENOENT") throw cause;
      // The sweep removed the folder, empty, in between.
      await makePictureFolder(attachmentsDir, NodePath.dirname(file));
      await writeNext();
    });
    await renameFolder(next, file);
  } catch (cause) {
    await NodeFs.rm(next, { force: true }).catch(() => undefined);
    throw cause;
  }
  await flushRename(file);
  if (!(await holds(file, picture.hash))) {
    throw new Error("A picture's file didn't read back as it was written.");
  }
  return true;
}

function pictureFilePath(attachmentsDir: string, ref: StoredPictureRef): string {
  const place = parsePictureId(ref.id);
  if (place === null) throw new Error("Not a picture's id.");
  return NodePath.join(
    picturesDirOf(attachmentsDir),
    place.threadFolder,
    `${place.uuid}${EXTENSION_BY_MEDIA_TYPE[ref.media_type as PictureMediaType]}`,
  );
}

/** The file behind a picture's id, or null when there is none. */
export async function findPictureFile(attachmentsDir: string, id: string): Promise<string | null> {
  const place = parsePictureId(id);
  if (place === null) return null;
  const folder = NodePath.join(picturesDirOf(attachmentsDir), place.threadFolder);
  for (const extension of Object.values(EXTENSION_BY_MEDIA_TYPE)) {
    const file = NodePath.join(folder, `${place.uuid}${extension}`);
    const info = await NodeFs.lstat(file).catch(() => null);
    if (info?.isFile()) return file;
  }
  return null;
}

/**
 * The file behind any id the attachment route and RPC serve. A picture's id
 * says where its file is; the search for other attachments blocks, and ends in
 * a listing of the whole folder when there is none.
 */
export async function findAttachmentFile(
  attachmentsDir: string,
  attachmentId: string,
): Promise<string | null> {
  return parsePictureId(attachmentId) === null
    ? resolveAttachmentPathById({ attachmentsDir, attachmentId })
    : findPictureFile(attachmentsDir, attachmentId);
}

/** A picture's bytes, or null when its file is gone or can't be read. */
export async function readPictureFile(attachmentsDir: string, id: string): Promise<Buffer | null> {
  const file = await findPictureFile(attachmentsDir, id);
  return file === null ? null : NodeFs.readFile(file).catch(() => null);
}
