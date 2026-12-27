import { create } from "zustand";

/** `check`: it joins and checks the answer. `continue`: it takes over from an agent that can't go on. */
export type SecondAgentPurpose = "check" | "continue";

/**
 * Which thread's "Add a second agent" dialog is open, by scoped thread key.
 * Apart from the dialog, so the sidebar's list can open it without loading it.
 * `isOnScreen` is the dialog's own word for it: it waits while another thread
 * is showing.
 */
export const useSecondAgentDialogStore = create<{
  readonly threadKey: string | null;
  readonly purpose: SecondAgentPurpose;
  readonly isOnScreen: boolean;
  readonly open: (threadKey: string, purpose?: SecondAgentPurpose) => void;
  readonly close: () => void;
}>((set) => ({
  threadKey: null,
  purpose: "check",
  isOnScreen: false,
  open: (threadKey, purpose = "check") => set({ threadKey, purpose }),
  close: () => set({ threadKey: null }),
}));
