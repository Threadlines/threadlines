/**
 * Renaming a thread where it has no row to type in (a general chat, the
 * command palette). The sidebar's own rows rename in place. Every other entry
 * point asks through openThreadRenameDialog; the host mounted once at the
 * root shows it. Its body is a chunk of its own (ThreadRenameDialogContent.tsx).
 */
import type { ScopedThreadRef } from "@threadlines/contracts";
import { Suspense } from "react";
import { create } from "zustand";

import { lazyWithPreload } from "../lib/lazyWithPreload";
import { Dialog } from "./ui/dialog";

const ThreadRenameDialogContent = lazyWithPreload(() =>
  import("./ThreadRenameDialogContent").then((module) => module.ThreadRenameDialogContent),
);

/** Fetches the dialog's body ahead of its first open. */
export const preloadThreadRenameDialog = ThreadRenameDialogContent.preload;

export interface ThreadRenameDialogRequest {
  /** Each ask starts fresh, even for the same thread twice. */
  readonly id: number;
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
}

const useThreadRenameDialogStore = create<{ request: ThreadRenameDialogRequest | null }>(() => ({
  request: null,
}));

/** Never reused, so a save that lands late can't close a later ask. */
let lastRequestId = 0;

/** Opens the rename dialog for a thread with its title as it is now. */
export function openThreadRenameDialog(threadRef: ScopedThreadRef, title: string): void {
  lastRequestId += 1;
  useThreadRenameDialogStore.setState({
    request: { id: lastRequestId, threadRef, title },
  });
}

/** Closes the dialog; with `requestId`, only if it still shows that ask. */
export function closeThreadRenameDialog(requestId?: number): void {
  const { request } = useThreadRenameDialogStore.getState();
  if (requestId !== undefined && request?.id !== requestId) return;
  useThreadRenameDialogStore.setState({ request: null });
}

/** Mounted once at the root; shows whatever openThreadRenameDialog asks. */
export function ThreadRenameDialogHost() {
  const request = useThreadRenameDialogStore((state) => state.request);
  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) closeThreadRenameDialog();
      }}
    >
      {request ? (
        <Suspense fallback={null}>
          <ThreadRenameDialogContent.Component key={request.id} request={request} />
        </Suspense>
      ) : null}
    </Dialog>
  );
}
