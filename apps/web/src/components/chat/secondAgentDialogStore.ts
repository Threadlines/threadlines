import { create } from "zustand";

/**
 * Which thread's "Add a second agent" dialog is open, by scoped thread key.
 * Apart from the dialog, so the sidebar's list can open it without loading it.
 * `isOnScreen` is the dialog's own word for it: it waits while another thread
 * is showing.
 */
export const useSecondAgentDialogStore = create<{
  readonly threadKey: string | null;
  readonly isOnScreen: boolean;
  readonly open: (threadKey: string) => void;
  readonly close: () => void;
}>((set) => ({
  threadKey: null,
  isOnScreen: false,
  open: (threadKey) => set({ threadKey }),
  close: () => set({ threadKey: null }),
}));
