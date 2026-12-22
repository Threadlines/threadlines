/**
 * The message box a drawing on a picture goes to. The picture viewer opens
 * from anywhere in the app, far from the composer, so the mounted composer
 * says here that it is there; with none (a page with no chat), the viewer
 * offers no pen.
 */
import { create } from "zustand";

/** A picture still in the message box. A drawing on it takes its place. */
export interface PendingPicture {
  readonly kind: "attachment" | "drawing";
  readonly id: string;
  /** The note a drawing already has. */
  readonly note?: string | undefined;
}

export interface PictureDrawing {
  readonly imageDataUrl: string;
  readonly note: string | null;
  /** `pictureDrawingUrl` of the picture drawn on. */
  readonly url: string;
  readonly replaces?: PendingPicture | undefined;
}

export interface PictureDrawingTarget {
  /** Whether a drawing would be taken now; says why not in a toast. */
  readonly canAttach: (replaces: PendingPicture | undefined) => boolean;
  /** False when the drawing was refused, which a toast explains. */
  readonly attach: (drawing: PictureDrawing) => boolean;
}

const useTargets = create<{ readonly targets: ReadonlyArray<PictureDrawingTarget> }>(() => ({
  targets: [],
}));

/** Offers a composer as the target while it is mounted; the returned function withdraws it. */
export function registerPictureDrawingTarget(target: PictureDrawingTarget): () => void {
  useTargets.setState((state) => ({ targets: [...state.targets, target] }));
  return () =>
    useTargets.setState((state) => ({
      targets: state.targets.filter((entry) => entry !== target),
    }));
}

export const usePictureDrawingTarget = (): PictureDrawingTarget | null =>
  useTargets((state) => state.targets.at(-1) ?? null);
