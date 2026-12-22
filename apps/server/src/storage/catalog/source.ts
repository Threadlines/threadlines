// @effect-diagnostics nodeBuiltinImport:off
/**
 * What the Storage page knows about, one source per kind of thing. A source
 * says which folders to measure, turns the sizes into lines and rows, and
 * clears its own rows. It looks its folders up afresh each time, so a clear
 * never trusts a path from an older scan.
 */
import * as NodePath from "node:path";

import type { StorageItem, StorageLine } from "@threadlines/contracts";
import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";
import type * as Effect from "effect/Effect";

import type { MeasureRequest } from "../StorageMeasure.ts";

export type CategoryId = "worktrees" | "virtual" | "caches" | "trash" | "agents" | "other";

export interface StorageHost {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface FolderSize {
  readonly path: string;
  readonly bytes: number | null;
  readonly files: number;
  readonly unreadable: number;
  readonly exact: boolean;
}

export interface MeasuredSize extends FolderSize {
  readonly missing: boolean;
  readonly children: ReadonlyArray<FolderSize>;
  readonly folders: ReadonlyArray<FolderSize>;
}

/** By request key. A key without a size was not there, or was not measured. */
export type Sizes = ReadonlyMap<string, MeasuredSize>;

export interface SourceLine extends StorageLine {
  readonly category: CategoryId;
  /** The folder it stands for, when it may be on another drive than the report's. */
  readonly path?: string;
}

export interface SourceItem {
  readonly item: StorageItem;
  /** The lines that shrink when it is cleared, in this order. */
  readonly lineIds: ReadonlyArray<string>;
  /** The folders it counted, so that a clear can say which of them it leaves out by now. */
  readonly paths?: ReadonlyArray<string>;
}

export interface Described {
  readonly lines: ReadonlyArray<SourceLine>;
  readonly items: ReadonlyArray<SourceItem>;
  readonly notes?: Partial<Record<CategoryId, string>>;
}

export interface ClearOutcome {
  readonly status: "done" | "skipped" | "failed";
  readonly freedBytes: number | null;
  readonly message?: string;
  /** Of the parts picked, the ones that are gone. The others stay on the row. */
  readonly clearedPartIds?: ReadonlyArray<string>;
  /**
   * The sizes without what is gone (`withoutGone`). The source then describes
   * itself again with them, for rows that share files or say how many they hold.
   */
  readonly sizes?: Sizes;
  /** Describe the source again instead of marking the row cleared: Docker was started. */
  readonly refresh?: boolean;
}

export interface ClearInput {
  readonly itemId: string;
  /**
   * The parts the user picked, of those the report showed. Null when the row
   * had none to pick. What turned up since the scan is never in here.
   */
  readonly partIds: ReadonlySet<string> | null;
  /** The row's `paths` at the scan. */
  readonly paths: ReadonlyArray<string>;
  readonly sizes: Sizes;
  readonly progress: (message: string) => Effect.Effect<void>;
}

export interface Collected {
  readonly requests: ReadonlyArray<MeasureRequest>;
  /** Something could not be read, so what is missing here may still exist. */
  readonly partial?: boolean;
  readonly describe: (sizes: Sizes) => Described;
  /** Null when the row is not one of this source's. */
  readonly clear: (input: ClearInput) => Effect.Effect<ClearOutcome> | null;
}

export interface StorageSource {
  readonly id: string;
  readonly collect: Effect.Effect<Collected>;
}

export const NOTHING: Collected = {
  requests: [],
  describe: () => ({ lines: [], items: [] }),
  clear: () => null,
};

export const skipped = (message: string): ClearOutcome => ({
  status: "skipped",
  freedBytes: null,
  message,
});

export const failedOutcome = (message: string): ClearOutcome => ({
  status: "failed",
  freedBytes: null,
  message,
});

/** Sums the known sizes. Null when none is known. */
export function sumBytes(values: ReadonlyArray<number | null | undefined>): number | null {
  const known = values.filter((value): value is number => typeof value === "number");
  return known.length === 0 ? null : known.reduce((total, value) => total + value, 0);
}

/** The sizes once these folders are deleted, by path. */
export function withoutGone(sizes: Sizes, paths: ReadonlyArray<string>): Sizes {
  const gone = new Set(paths.map(normalizeFilesystemPathForComparison));
  const isGone = ({ path }: FolderSize) => gone.has(normalizeFilesystemPathForComparison(path));
  return new Map(
    [...sizes].flatMap(([key, size]): Array<[string, MeasuredSize]> => {
      if (isGone(size)) return [];
      const deleted = sumBytes(size.folders.filter(isGone).map((folder) => folder.bytes));
      return [
        [
          key,
          {
            ...size,
            bytes: size.bytes === null ? null : Math.max(0, size.bytes - (deleted ?? 0)),
            folders: size.folders.filter((folder) => !isGone(folder)),
          },
        ],
      ];
    }),
  );
}

export function localAppData(host: StorageHost): string {
  return host.env.LOCALAPPDATA || NodePath.win32.join(host.home, "AppData", "Local");
}

/** Where tools keep downloads they can fetch again, per platform. */
export function userCaches(host: StorageHost): string {
  if (host.platform === "win32") return localAppData(host);
  if (host.platform === "darwin") return NodePath.join(host.home, "Library", "Caches");
  return host.env.XDG_CACHE_HOME || NodePath.join(host.home, ".cache");
}

/** "12.4 GB", in the decimal units the page uses. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1e12) return `${(bytes / 1e12).toFixed(2)} TB`;
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;
