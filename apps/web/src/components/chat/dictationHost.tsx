/**
 * How note fields reach the composer's dictation. `ChatComposer` owns the one
 * session and publishes it here; the fields that share it live in the timeline,
 * beside the composer, and in the composer's attached notes.
 *
 * A store rather than a context value, so the recording timer re-renders the
 * note fields and not the timeline.
 *
 * @module dictationHost
 */
import type { EnvironmentId, ResolvedKeybindingsConfig } from "@threadlines/contracts";
import { createContext, type ReactNode, useContext, useState } from "react";

import type { DictationSession } from "../../dictation/useDictation";

export const DICTATION_IN_USE_REASON = "Dictation is in use in another field";

export interface DictationHostSnapshot {
  readonly session: DictationSession;
  readonly environmentId: EnvironmentId;
  /** Why no field can dictate right now, whatever the composer itself is blocked on. */
  readonly disabledReason: string | null;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly terminalOpen: boolean;
  readonly modelPickerOpen: boolean;
}

export type DictationHost = ReturnType<typeof createDictationHost>;

function createDictationHost() {
  let snapshot: DictationHostSnapshot | null = null;
  const listeners = new Set<() => void>();
  const notes = new Set<() => boolean>();
  return {
    publish: (next: DictationHostSnapshot) => {
      snapshot = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    addNote: (hasFocus: () => boolean) => {
      notes.add(hasFocus);
      return () => void notes.delete(hasFocus);
    },
    noteHasFocus: () => [...notes].some((hasFocus) => hasFocus()),
  };
}

const DictationHostContext = createContext<DictationHost | null>(null);

export function DictationHostProvider({ children }: { children: ReactNode }) {
  const [host] = useState(createDictationHost);
  return <DictationHostContext value={host}>{children}</DictationHostContext>;
}

export function useDictationHost(): DictationHost | null {
  return useContext(DictationHostContext);
}
