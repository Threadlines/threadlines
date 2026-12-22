/**
 * The last storage snapshot of each computer. The report is also kept in this
 * browser, per computer: the copy on the other computer can't be reached while
 * it is offline. `removeSavedEnvironment` drops it with the computer.
 *
 * No imports from the environments runtime, which imports this.
 */
import {
  type EnvironmentId,
  StorageDrive,
  StorageReport,
  type StorageJob,
  type StorageSnapshot,
} from "@threadlines/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { create } from "zustand";

const SavedStorage = Schema.Struct({
  report: StorageReport,
  drives: Schema.Array(StorageDrive),
});
/** The last report from a computer, with the drives it had then. */
export type SavedStorage = typeof SavedStorage.Type;

const decodeSavedStorage = Schema.decodeUnknownOption(SavedStorage);

const storageKey = (id: EnvironmentId) => `fleet-storage:${id}`;

export function readSavedStorage(id: EnvironmentId): SavedStorage | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey(id)) ?? "null");
    return Option.getOrNull(decodeSavedStorage(value));
  } catch {
    return null;
  }
}

const lastWritten = new Map<EnvironmentId, string>();

function saveStorage(id: EnvironmentId, snapshot: StorageSnapshot): void {
  if (snapshot.report === null) return;
  const saved: SavedStorage = { report: snapshot.report, drives: snapshot.space.drives };
  const text = JSON.stringify(saved);
  // Scan progress arrives several times a second with the same report.
  if (lastWritten.get(id) === text) return;
  try {
    localStorage.setItem(storageKey(id), text);
    lastWritten.set(id, text);
  } catch {
    /* Full or blocked storage: the page works without the saved copy. */
  }
}

interface ComputerStorageEntry {
  readonly snapshot: StorageSnapshot | null;
  /** The stream is up, so the snapshot is current. */
  readonly live: boolean;
  /** Why the stream could not start. It keeps trying. */
  readonly error: string | null;
}

const NO_ENTRY: ComputerStorageEntry = { snapshot: null, live: false, error: null };

interface StorageStoreState {
  readonly byEnvironmentId: Readonly<Record<string, ComputerStorageEntry>>;
  readonly put: (id: EnvironmentId, snapshot: StorageSnapshot) => void;
  /** The job a `run` was answered with, until the stream brings it. */
  readonly putJob: (id: EnvironmentId, job: StorageJob) => void;
  readonly fail: (id: EnvironmentId, error: string) => void;
  readonly markStale: (id: EnvironmentId) => void;
  readonly forget: (id: EnvironmentId) => void;
}

export const useStorageStore = create<StorageStoreState>()((set) => {
  const update = (
    id: EnvironmentId,
    change: (entry: ComputerStorageEntry) => ComputerStorageEntry,
  ) =>
    set((state) => {
      const entry = state.byEnvironmentId[id] ?? NO_ENTRY;
      const next = change(entry);
      return next === entry ? state : { byEnvironmentId: { ...state.byEnvironmentId, [id]: next } };
    });
  return {
    byEnvironmentId: {},
    put: (id, snapshot) => {
      saveStorage(id, snapshot);
      update(id, () => ({ snapshot, live: true, error: null }));
    },
    putJob: (id, job) =>
      update(id, (entry) =>
        entry.snapshot === null || entry.snapshot.job?.requestId === job.requestId
          ? entry
          : { ...entry, snapshot: { ...entry.snapshot, job } },
      ),
    fail: (id, error) => update(id, (entry) => ({ ...entry, live: false, error })),
    markStale: (id) =>
      update(id, (entry) =>
        entry.live || entry.error !== null ? { ...entry, live: false, error: null } : entry,
      ),
    forget: (id) =>
      set((state) => {
        const { [id]: _forgotten, ...rest } = state.byEnvironmentId;
        return { byEnvironmentId: rest };
      }),
  };
});

/** Drops everything kept about a computer's storage, when it leaves this app. */
export function forgetComputerStorage(id: EnvironmentId): void {
  lastWritten.delete(id);
  useStorageStore.getState().forget(id);
  try {
    localStorage.removeItem(storageKey(id));
  } catch {
    /* Nothing was saved either. */
  }
}
