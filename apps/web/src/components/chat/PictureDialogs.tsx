/**
 * What a picture's menu asks next: which thread to add it to, or whether to
 * remove it. Entry points ask through openPictureDialog; the host mounted once
 * at the root shows it. Its body is a chunk of its own (PictureDialogsContent.tsx).
 */
import { lazy, Suspense } from "react";
import { create } from "zustand";

import type { Picture } from "../../lib/pictureDrag";

const PictureDialogsContent = lazy(() => import("./PictureDialogsContent"));

export type PictureDialogRequest =
  | { readonly kind: "share"; readonly picture: Picture; readonly fromThreadKey: string | null }
  | { readonly kind: "remove"; readonly removal: PictureRemoval };

/** Taking a picture out of a message that was already sent. */
export interface PictureRemoval {
  /** Who has seen it, as the sentence starts: "Claude", or "The agents" in a room. */
  readonly seenBy: string;
  readonly severalAgents: boolean;
  readonly remove: () => Promise<void>;
}

const usePictureDialogStore = create<{ request: PictureDialogRequest | null }>(() => ({
  request: null,
}));

export function openPictureDialog(request: PictureDialogRequest): void {
  usePictureDialogStore.setState({ request });
}

export function closePictureDialog(): void {
  usePictureDialogStore.setState({ request: null });
}

/** Mounted once at the root; shows whatever openPictureDialog asks. */
export function PictureDialogsHost() {
  const request = usePictureDialogStore((state) => state.request);
  return request === null ? null : (
    <Suspense fallback={null}>
      <PictureDialogsContent request={request} />
    </Suspense>
  );
}
