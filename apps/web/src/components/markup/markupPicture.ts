import { blobToDataUrl } from "~/lib/pictureBytes";
import type { MarkupPicture } from "./PictureMarkup";

/** The longest edge drawn on: past it, phones refuse the canvas. */
const MAX_EDGE = 4096;
/** A vector picture has no pixels of its own, so it is drawn at a readable size. */
const VECTOR_EDGE = 1600;

/**
 * A picture from the viewer, ready to draw on. One from another site is
 * fetched first: a canvas that holds a picture the page may not read cannot be
 * saved. Throws when the picture can't be read.
 */
export async function loadMarkupPicture(src: string): Promise<MarkupPicture> {
  let readable = src;
  if (!src.startsWith("data:") && !src.startsWith("blob:")) {
    const response = await fetch(src);
    if (!response.ok) throw new Error(`The picture could not be loaded (${response.status}).`);
    readable = await blobToDataUrl(await response.blob());
  }
  const image = new Image();
  image.src = readable;
  await image.decode();
  const edge = Math.max(image.naturalWidth, image.naturalHeight);
  if (edge === 0) throw new Error("The picture has no size.");
  const vector = readable.startsWith("data:image/svg+xml");
  const scale = vector ? Math.max(1, VECTOR_EDGE / edge) : 1;
  const fitted = Math.min(scale, MAX_EDGE / edge);
  return {
    src: readable,
    width: Math.round(image.naturalWidth * fitted),
    height: Math.round(image.naturalHeight * fitted),
  };
}
