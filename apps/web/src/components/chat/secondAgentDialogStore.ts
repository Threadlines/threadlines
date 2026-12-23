import { create } from "zustand";

/**
 * Which thread's "Add a second agent" dialog is open, by scoped thread key.
 * Apart from the dialog, so the sidebar's list can open it without loading it.
 */
export const useSecondAgentDialogStore = create<{
  readonly threadKey: string | null;
  readonly open: (threadKey: string) => void;
  readonly close: () => void;
}>((set) => ({
  threadKey: null,
  open: (threadKey) => set({ threadKey }),
  close: () => set({ threadKey: null }),
}));
