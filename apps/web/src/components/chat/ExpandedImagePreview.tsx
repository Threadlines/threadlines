import { create } from "zustand";

import type { PendingPicture } from "../markup/pictureDrawingTarget";

export interface ExpandedImageItem {
  /** The picture, when the caller already holds it. */
  src?: string | undefined;
  /**
   * Fetches the picture when the viewer comes to it, for a list too heavy to
   * load whole (the Media tab's pictures). Resolves to null when it can't be
   * read. Used when `src` is absent.
   */
  load?: (() => Promise<string | null>) | undefined;
  name: string;
  /** Where the picture is on the agent's machine, so a drawing on it can say which file it shows. */
  path?: string | undefined;
  /** Set for a picture still in the message box: a drawing on it takes its place there. */
  pending?: PendingPicture | undefined;
  /** A line under the name: what changed it, and where. */
  detail?: string | undefined;
  /**
   * The same picture before a change. Present, the viewer offers Before and
   * After; resolving to null reads as "no earlier version".
   */
  before?: { readonly load: () => Promise<string | null> } | undefined;
  /** Which side the viewer opens on, when the item has a `before`. */
  startOn?: "before" | "after" | undefined;
  /** Rings the pencil as the picture opens, when the picture is there to try drawing on. */
  pointOutDrawing?: boolean | undefined;
}

export interface ExpandedImagePreview {
  images: ExpandedImageItem[];
  index: number;
}

/**
 * The viewer's list for a set of pictures, open at `selectedImageId`. A
 * picture with neither its bytes nor a way to load them is left out.
 */
export function buildExpandedImagePreview(
  images: ReadonlyArray<{
    id: string;
    name: string;
    previewUrl?: string | undefined;
    load?: ExpandedImageItem["load"];
    path?: string | undefined;
    pending?: PendingPicture | undefined;
  }>,
  selectedImageId: string,
): ExpandedImagePreview | null {
  const previewableImages = images.flatMap((image) =>
    image.previewUrl || image.load
      ? [
          {
            id: image.id,
            item: {
              ...(image.previewUrl ? { src: image.previewUrl } : { load: image.load }),
              name: image.name,
              ...(image.path !== undefined ? { path: image.path } : {}),
              ...(image.pending !== undefined ? { pending: image.pending } : {}),
            },
          },
        ]
      : [],
  );
  if (previewableImages.length === 0) {
    return null;
  }
  const selectedIndex = previewableImages.findIndex((image) => image.id === selectedImageId);
  if (selectedIndex < 0) {
    return null;
  }
  return {
    images: previewableImages.map((image) => image.item),
    index: selectedIndex,
  };
}

// The picture the full-screen viewer shows, if any, and how many viewer
// hosts are mounted (ExpandedImageViewerHost, once, in the app's root).
const useExpandedImageStore = create<{ readonly preview: ExpandedImagePreview | null }>(() => ({
  preview: null,
}));
let mountedHosts = 0;

/**
 * Opens the full-screen viewer from anywhere: a picture can be rendered far
 * below anything that could own the dialog (a chat markdown thumbnail inside a
 * subagent excerpt, a pull request description, a page's frame), and
 * prop-drilling an opener through every renderer in between buys nothing.
 * False when no viewer host is mounted.
 */
export function openExpandedImagePreview(preview: ExpandedImagePreview): boolean {
  if (mountedHosts === 0) {
    return false;
  }
  useExpandedImageStore.setState({ preview });
  return true;
}

export function closeExpandedImagePreview(): void {
  useExpandedImageStore.setState({ preview: null });
}

/** The picture the viewer shows; read by the viewer host. */
export const useExpandedImagePreview = () => useExpandedImageStore((state) => state.preview);

/** Whether the open full-screen viewer currently holds any `blob:` preview URL. */
export const useExpandedImageUsesBlobUrl = () =>
  useExpandedImageStore(
    (state) =>
      state.preview?.images.some((image) => image.src?.startsWith("blob:") === true) ?? false,
  );

/** Marks a viewer host mounted; the returned function marks it gone. */
export function registerExpandedImageHost(): () => void {
  mountedHosts += 1;
  return () => {
    mountedHosts -= 1;
    if (mountedHosts === 0) closeExpandedImagePreview();
  };
}
