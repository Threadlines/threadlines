/**
 * A tool step's picture kept as a file: what the step's payload holds in
 * place of the bytes.
 *
 * An image block's `source` becomes the reference itself, and a generated
 * image's `result` string becomes `storedResult` (see chatMedia's
 * storeToolPictures and inlineToolPictures, which swap one for the other).
 * The server serves the bytes under the reference's `id`, by the same route
 * and RPC as message attachments. A client that can't read references says
 * nothing (`acceptsStoredPictures`) and gets the bytes in place, as before.
 *
 * @module storedPictures
 */

/** What a payload holds instead of a picture's bytes. */
export interface StoredPictureRef {
  readonly type: "stored";
  readonly id: string;
  readonly media_type: string;
  /** The file's size in bytes. */
  readonly size: number;
  /** In pixels, when the file's header says. */
  readonly width?: number;
  readonly height?: number;
}

const PICTURE_ID_PREFIX = "pic-";
/** `pic-<thread folder>-<uuid>`. No message attachment's id starts with `pic-`
 *  followed by a thread folder and a uuid: theirs starts with the thread's own. */
const PICTURE_ID_PATTERN =
  /^pic-([a-z0-9_]+(?:-[a-z0-9_]+)*)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;

export function makePictureId(threadFolder: string, uuid: string): string {
  return `${PICTURE_ID_PREFIX}${threadFolder}-${uuid}`;
}

/** The thread folder and file name behind a picture's id; null for any other id. */
export function parsePictureId(
  id: string,
): { readonly threadFolder: string; readonly uuid: string } | null {
  const match = PICTURE_ID_PATTERN.exec(id);
  return match ? { threadFolder: match[1]!, uuid: match[2]! } : null;
}

const isPixelCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** `value` as a reference, or null when it isn't a whole one. */
export function readStoredPictureRef(value: unknown): StoredPictureRef | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (
    record.type !== "stored" ||
    typeof record.id !== "string" ||
    parsePictureId(record.id) === null ||
    typeof record.media_type !== "string" ||
    !/^image\/[a-z0-9.+-]+$/u.test(record.media_type) ||
    typeof record.size !== "number" ||
    !Number.isSafeInteger(record.size) ||
    record.size < 0
  ) {
    return null;
  }
  return {
    type: "stored",
    id: record.id,
    media_type: record.media_type,
    size: record.size,
    ...(isPixelCount(record.width) && isPixelCount(record.height)
      ? { width: record.width, height: record.height }
      : {}),
  };
}
