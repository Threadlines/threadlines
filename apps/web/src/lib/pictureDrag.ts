/**
 * Dragging a picture out of Threadlines or between its threads. The browser's
 * own image drag carries it, so a folder, another app or another window takes
 * it like any picture. Alongside goes where it came from and its name, which
 * is what Threadlines itself reads when it lands.
 */
import { dataUrlToBlob } from "./pictureBytes";

const PICTURE_DRAG_TYPE = "application/x-threadlines-picture";
/** Long enough for another window to read a picture dropped on it. */
const DRAGGED_COPY_LIFETIME_MS = 60_000;

/** A picture on screen: where its bytes are, and what to call it. */
export interface Picture {
  readonly src: string;
  readonly name: string;
}

interface DraggedPicture extends Picture {
  /** The message box it is already attached in, for a draft's own picture. */
  readonly draftKey?: string | undefined;
}

/** What a drop brought, read while its event still lets it be. */
export interface DroppedFiles {
  readonly files: readonly File[];
  readonly picture: DraggedPicture | null;
}

/** Whether a drag brings something a message can carry. */
export const dragBringsFiles = (transfer: DataTransfer) =>
  transfer.types.includes("Files") || transfer.types.includes(PICTURE_DRAG_TYPE);

/** Spread on an `<img>`: lets it be dragged to another thread, window or app. */
export function pictureDragProps(picture: DraggedPicture) {
  return {
    draggable: true,
    onDragStart: (event: React.DragEvent<HTMLImageElement>) => {
      // An inline picture can be megabytes of text; the drag carries an address instead.
      const inline = picture.src.startsWith("data:") ? dataUrlToBlob(picture.src) : null;
      const src = inline === null ? picture.src : URL.createObjectURL(inline);
      event.dataTransfer.setData(PICTURE_DRAG_TYPE, JSON.stringify({ ...picture, src }));
      // Let go over nothing that takes it, a browser would open the picture in
      // place of the app.
      const keepPage = (over: DragEvent) => {
        if (over.defaultPrevented) return;
        over.preventDefault();
        if (over.dataTransfer) over.dataTransfer.dropEffect = "none";
      };
      window.addEventListener("dragover", keepPage);
      window.addEventListener("drop", keepPage);
      window.addEventListener(
        "dragend",
        () => {
          window.removeEventListener("dragover", keepPage);
          window.removeEventListener("drop", keepPage);
          if (inline !== null) {
            window.setTimeout(() => URL.revokeObjectURL(src), DRAGGED_COPY_LIFETIME_MS);
          }
        },
        { once: true },
      );
    },
  };
}

/** Reads a drop. Call it in the drop event itself: the browser empties it afterwards. */
export function readDroppedFiles(transfer: DataTransfer): DroppedFiles {
  const files = Array.from(transfer.files);
  try {
    const picture = JSON.parse(transfer.getData(PICTURE_DRAG_TYPE)) as Partial<DraggedPicture>;
    if (typeof picture?.src === "string" && typeof picture.name === "string") {
      return { files, picture: picture as DraggedPicture };
    }
  } catch {
    // Files from outside, with no picture of ours.
  }
  return { files, picture: null };
}

const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/svg+xml": "svg",
  "image/x-icon": "ico",
};

/** A picture's name as a file name: an agent's alt text has no ending of its own. */
function pictureFileName(name: string, mimeType: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\s]+/g, " ").trim() || "picture";
  if (/\.[a-z0-9]{2,5}$/i.test(cleaned)) return cleaned;
  return `${cleaned}.${IMAGE_EXTENSIONS[mimeType] ?? mimeType.slice("image/".length)}`;
}

/** The picture's bytes under its name; throws when they can't be read. */
export async function loadPictureFile(picture: Picture): Promise<File> {
  const response = await fetch(picture.src);
  if (!response.ok) throw new Error(`Couldn't load the picture (HTTP ${response.status}).`);
  const blob = await response.blob();
  if (!blob.type.startsWith("image/")) throw new Error("That URL isn't a picture.");
  return new File([blob], pictureFileName(picture.name, blob.type), { type: blob.type });
}

/**
 * The files a drop brought. The browser's own copy of a picture stands in when
 * its address can't be read again, as with one on another site.
 */
export async function loadDroppedFiles(dropped: DroppedFiles): Promise<readonly File[]> {
  if (dropped.picture === null) return dropped.files;
  try {
    return [await loadPictureFile(dropped.picture)];
  } catch (error) {
    if (dropped.files.length > 0) return dropped.files;
    throw error;
  }
}
