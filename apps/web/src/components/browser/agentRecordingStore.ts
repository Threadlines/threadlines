import { create } from "zustand";

interface AgentRecording {
  readonly tabId: string;
  readonly cancel: () => void;
}

export const useAgentRecordingStore = create<{
  byThread: Record<string, readonly AgentRecording[]>;
  register: (thread: string, tabId: string, cancel: () => void) => () => void;
}>((set) => ({
  byThread: {},
  register(thread, tabId, cancel) {
    const entry = { tabId, cancel };
    set(({ byThread }) => ({
      byThread: { ...byThread, [thread]: [...(byThread[thread] ?? []), entry] },
    }));
    return () =>
      set(({ byThread }) => {
        const next = { ...byThread };
        const remaining = next[thread]?.filter((item) => item !== entry);
        if (remaining?.length) next[thread] = remaining;
        else delete next[thread];
        return { byThread: next };
      });
  },
}));
