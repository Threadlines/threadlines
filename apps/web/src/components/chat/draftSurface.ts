import { create } from "zustand";
import { createContext, useContext, useEffect } from "react";
import type { ScopedProjectRef } from "@threadlines/contracts";

/**
 * Which zoom the new-thread screen is drawn at. The project zoom is a draft's
 * own route; Home is the same screen zoomed out to every project, with the
 * same composer aimed at one of them. Home provides this around its chat view;
 * a draft route provides nothing.
 */
export interface HomeDraftSurface {
  readonly kind: "home";
  /** Re-aims Home's composer at another project, staying on Home. */
  readonly onPickProject: (projectRef: ScopedProjectRef) => void;
}

export const DraftSurfaceContext = createContext<HomeDraftSurface | null>(null);

export function useHomeDraftSurface(): HomeDraftSurface | null {
  return useContext(DraftSurfaceContext);
}

/**
 * One quiet line on the new-thread screen saying how the user got there when
 * it was not their doing: the thread they were in was deleted, or a link
 * pointed at a thread that no longer exists.
 */
export interface DraftScreenNotice {
  readonly id: string;
  readonly text: string;
  /** The screen that shows it: a project's new-thread map, or Home. */
  readonly target:
    | { readonly kind: "project"; readonly projectKey: string }
    | { readonly kind: "home" };
}

interface DraftScreenNoticeState {
  readonly notice: DraftScreenNotice | null;
  readonly show: (notice: Omit<DraftScreenNotice, "id">) => void;
  readonly dismiss: (id: string) => void;
}

let nextNoticeId = 0;

export const useDraftScreenNoticeStore = create<DraftScreenNoticeState>((set) => ({
  notice: null,
  show: (notice) => {
    nextNoticeId += 1;
    set({ notice: { ...notice, id: `notice-${nextNoticeId}` } });
  },
  dismiss: (id) => set((state) => (state.notice?.id === id ? { notice: null } : state)),
}));

/** How many screens are showing each notice right now. */
const noticeViewers = new Map<string, number>();

/**
 * Keeps a notice alive while a screen shows it, and lets it go once no screen
 * does: it explains one arrival, so leaving the screen ends it. The release
 * waits a tick, so a screen that remounts in place (a strict-mode replay, a
 * layout switch) keeps it.
 */
export function useDraftScreenNoticeLifetime(noticeId: string | null): void {
  useEffect(() => {
    if (noticeId === null) return;
    noticeViewers.set(noticeId, (noticeViewers.get(noticeId) ?? 0) + 1);
    return () => {
      noticeViewers.set(noticeId, (noticeViewers.get(noticeId) ?? 1) - 1);
      setTimeout(() => {
        if ((noticeViewers.get(noticeId) ?? 0) > 0) return;
        noticeViewers.delete(noticeId);
        useDraftScreenNoticeStore.getState().dismiss(noticeId);
      }, 0);
    };
  }, [noticeId]);
}
