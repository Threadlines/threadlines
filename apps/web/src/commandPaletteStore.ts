import { create } from "zustand";

import type { EnvironmentArchivedThread } from "./lib/threadSearchReactQuery";

export interface CommandPaletteThreadSearchRequest {
  /** Display name of the sidebar project the search is scoped to. */
  projectName: string;
  /** Scoped project keys of the logical project's member projects. */
  memberProjectKeys: readonly string[];
}

/** What the archive's reader needs to show a chat. */
export type ArchivedThreadTarget = Pick<
  EnvironmentArchivedThread,
  "environmentId" | "threadId" | "title" | "branch" | "message"
>;

type CommandPaletteOpenIntent =
  | ({ kind: "search-threads"; requestId: number } & CommandPaletteThreadSearchRequest)
  | { kind: "read-archived"; requestId: number; thread: ArchivedThreadTarget };

interface CommandPaletteStore {
  open: boolean;
  /**
   * Increments on every opening. Async flows that close the palette after an
   * await must capture this when they start and close via `closeIfGeneration`,
   * so a continuation that outlives its own palette session (the user closed
   * or reopened it while the request was in flight) cannot slam a palette it
   * does not own.
   */
  openGeneration: number;
  openIntent: CommandPaletteOpenIntent | null;
  setOpen: (open: boolean) => void;
  /** Closes only if the palette is still on the given open generation. */
  closeIfGeneration: (generation: number) => void;
  toggleOpen: () => void;
  openThreadSearch: (request: CommandPaletteThreadSearchRequest) => void;
  /** Opens straight on an archived chat, read-only. */
  openArchivedChat: (thread: ArchivedThreadTarget) => void;
  clearOpenIntent: () => void;
}

export const useCommandPaletteStore = create<CommandPaletteStore>((set) => ({
  open: false,
  openGeneration: 0,
  openIntent: null,
  setOpen: (open) =>
    set((state) => ({
      open,
      ...(open
        ? state.open
          ? {}
          : { openGeneration: state.openGeneration + 1 }
        : { openIntent: null }),
    })),
  closeIfGeneration: (generation) =>
    set((state) =>
      state.open && state.openGeneration === generation ? { open: false, openIntent: null } : state,
    ),
  toggleOpen: () =>
    set((state) => ({
      open: !state.open,
      ...(state.open ? { openIntent: null } : { openGeneration: state.openGeneration + 1 }),
    })),
  openThreadSearch: (request) =>
    set((state) => ({
      open: true,
      ...(state.open ? {} : { openGeneration: state.openGeneration + 1 }),
      openIntent: {
        kind: "search-threads",
        requestId: (state.openIntent?.requestId ?? 0) + 1,
        projectName: request.projectName,
        memberProjectKeys: request.memberProjectKeys,
      },
    })),
  openArchivedChat: (thread) =>
    set((state) => ({
      open: true,
      ...(state.open ? {} : { openGeneration: state.openGeneration + 1 }),
      openIntent: {
        kind: "read-archived",
        requestId: (state.openIntent?.requestId ?? 0) + 1,
        thread,
      },
    })),
  clearOpenIntent: () => set({ openIntent: null }),
}));
