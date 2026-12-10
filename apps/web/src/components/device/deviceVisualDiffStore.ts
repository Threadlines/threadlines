/**
 * Runtime-only pinned Before captures for the Device tab and Floating Device
 * Window, shared so docking or floating preserves the pinned frame.
 */
import { create } from "zustand";

import type { PinnedBeforeCapture } from "../browser/BrowserVisualDiff";

const MAX_PINNED_DEVICE_CAPTURES = 6;

interface DeviceVisualDiffStoreState {
  pinnedByKey: Record<string, PinnedBeforeCapture>;
  pinBefore: (key: string, capture: PinnedBeforeCapture) => void;
  clearBefore: (key: string) => void;
  clearThread: (threadKey: string) => void;
}

export const useDeviceVisualDiffStore = create<DeviceVisualDiffStoreState>((set) => ({
  pinnedByKey: {},
  pinBefore: (key, capture) =>
    set((state) => {
      const next = { ...state.pinnedByKey };
      delete next[key];
      const entries = Object.entries(next);
      while (entries.length >= MAX_PINNED_DEVICE_CAPTURES) {
        entries.shift();
      }
      entries.push([key, capture]);
      return { pinnedByKey: Object.fromEntries(entries) };
    }),
  clearBefore: (key) =>
    set((state) => {
      if (!(key in state.pinnedByKey)) return state;
      const { [key]: _removed, ...rest } = state.pinnedByKey;
      return { pinnedByKey: rest };
    }),
  clearThread: (threadKey) =>
    set((state) => {
      const prefix = `${threadKey}:`;
      const entries = Object.entries(state.pinnedByKey).filter(([key]) => !key.startsWith(prefix));
      if (entries.length === Object.keys(state.pinnedByKey).length) return state;
      return { pinnedByKey: Object.fromEntries(entries) };
    }),
}));

export function deviceVisualDiffKey(threadKey: string, deviceId: string): string {
  return `${threadKey}:${deviceId}`;
}
