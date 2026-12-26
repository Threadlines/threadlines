/**
 * Putting a thread under another one from its menu, where a phone has no drag:
 * a searchable list of the threads it can go under. Entry points ask through
 * openThreadPlaceDialog; the host mounted once at the root shows it. Its body
 * is a chunk of its own (ThreadPlaceDialogContent.tsx).
 */
import type { ScopedThreadRef } from "@threadlines/contracts";
import { Suspense } from "react";
import { create } from "zustand";

import { lazyWithPreload } from "../lib/lazyWithPreload";

const ThreadPlaceDialogContent = lazyWithPreload(() =>
  import("./ThreadPlaceDialogContent").then((module) => module.ThreadPlaceDialogContent),
);

/** Fetches the dialog's body ahead of its first open. */
export const preloadThreadPlaceDialog = ThreadPlaceDialogContent.preload;

export interface ThreadPlaceDialogRequest {
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
}

const useThreadPlaceDialogStore = create<{ request: ThreadPlaceDialogRequest | null }>(() => ({
  request: null,
}));

export function openThreadPlaceDialog(threadRef: ScopedThreadRef, title: string): void {
  useThreadPlaceDialogStore.setState({ request: { threadRef, title } });
}

export function closeThreadPlaceDialog(): void {
  useThreadPlaceDialogStore.setState({ request: null });
}

/** Mounted once at the root; shows whatever openThreadPlaceDialog asks. */
export function ThreadPlaceDialogHost() {
  const request = useThreadPlaceDialogStore((state) => state.request);
  return request === null ? null : (
    <Suspense fallback={null}>
      <ThreadPlaceDialogContent.Component request={request} />
    </Suspense>
  );
}
