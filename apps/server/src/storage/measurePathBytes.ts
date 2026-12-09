// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

export interface MeasurePathBytesOptions {
  /** Maximum filesystem entries to inspect before marking the measurement partial. */
  readonly maxEntries?: number;
  /** Epoch ms deadline after which the walk stops and marks the measurement partial. */
  readonly deadlineMs?: number;
  /**
   * Optional shared multi-link inode tracker across sibling calls in the same
   * removal unit. When provided, the caller is responsible for crediting
   * multi-link inodes whose `seenCount >= nlink` via `finalizeHardlinkBytes`.
   */
  readonly hardlinks?: Map<string, HardlinkInodeStats>;
}

export interface HardlinkInodeStats {
  readonly size: number;
  readonly nlink: number;
  seenCount: number;
}

export interface MeasurePathBytesResult {
  readonly exists: boolean;
  readonly bytes: number;
  readonly partial: boolean;
  readonly entriesVisited: number;
}

const DEFAULT_MAX_ENTRIES = 50_000;
const YIELD_EVERY_ENTRIES = 256;

const yieldEventLoop = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

function inodeKey(dev: number, ino: number): string {
  return `${dev}:${ino}`;
}

function recordFileSize(
  stat: {
    readonly dev: number;
    readonly ino: number;
    readonly nlink: number;
    readonly size: number;
  },
  hardlinks: Map<string, HardlinkInodeStats>,
): number {
  if (stat.nlink <= 1 || stat.ino <= 0) {
    return stat.size;
  }
  const key = inodeKey(stat.dev, stat.ino);
  const existing = hardlinks.get(key);
  if (existing) {
    existing.seenCount += 1;
  } else {
    hardlinks.set(key, { size: stat.size, nlink: stat.nlink, seenCount: 1 });
  }
  return 0;
}

/**
 * Sums bytes for multi-link inodes where every hardlink (`seenCount >= nlink`)
 * lives inside the measured tree, excluding files that remain allocated through
 * an external hardlink (such as a pnpm store or external cache).
 */
export function finalizeHardlinkBytes(hardlinks: ReadonlyMap<string, HardlinkInodeStats>): number {
  let bytes = 0;
  for (const entry of hardlinks.values()) {
    if (entry.seenCount >= entry.nlink) {
      bytes += entry.size;
    }
  }
  return bytes;
}

/**
 * Measures logical file bytes at `targetPath` that would be freed if
 * `targetPath` is deleted, without following symlinks and without crediting
 * files that still have hardlinks outside `targetPath`.
 *
 * Uses iterative `opendir` + `lstat` with periodic event-loop yields and
 * optional entry/time budgets so sizing large directories never stalls the
 * server event loop.
 */
export async function measurePathBytes(
  targetPath: string,
  options?: MeasurePathBytesOptions,
): Promise<MeasurePathBytesResult> {
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const deadlineMs = options?.deadlineMs ?? Number.POSITIVE_INFINITY;
  const externalHardlinks = options?.hardlinks;
  const hardlinks = externalHardlinks ?? new Map<string, HardlinkInodeStats>();

  let rootStat;
  try {
    rootStat = await NodeFs.lstat(targetPath);
  } catch {
    return { exists: false, bytes: 0, partial: false, entriesVisited: 0 };
  }

  if (rootStat.isSymbolicLink()) {
    return { exists: true, bytes: 0, partial: false, entriesVisited: 1 };
  }

  if (rootStat.isFile()) {
    const directBytes = recordFileSize(rootStat, hardlinks);
    const totalBytes = externalHardlinks
      ? directBytes
      : directBytes + finalizeHardlinkBytes(hardlinks);
    return { exists: true, bytes: totalBytes, partial: false, entriesVisited: 1 };
  }

  if (!rootStat.isDirectory()) {
    return { exists: true, bytes: 0, partial: false, entriesVisited: 1 };
  }

  let directBytes = 0;
  let entriesVisited = 1;
  let partial = false;
  const stack: Array<string> = [targetPath];

  while (stack.length > 0) {
    if (entriesVisited >= maxEntries || Date.now() >= deadlineMs) {
      partial = true;
      break;
    }
    const currentDir = stack.pop()!;
    let dirHandle: Awaited<ReturnType<typeof NodeFs.opendir>>;
    try {
      dirHandle = await NodeFs.opendir(currentDir);
    } catch {
      continue;
    }

    try {
      for await (const dirent of dirHandle) {
        entriesVisited += 1;
        if (entriesVisited % YIELD_EVERY_ENTRIES === 0) {
          await yieldEventLoop();
        }
        if (entriesVisited > maxEntries || Date.now() >= deadlineMs) {
          partial = true;
          break;
        }
        if (dirent.isSymbolicLink()) {
          continue;
        }
        const entryPath = NodePath.join(currentDir, dirent.name);
        if (dirent.isDirectory()) {
          stack.push(entryPath);
          continue;
        }
        if (!dirent.isFile()) {
          continue;
        }
        let stat;
        try {
          stat = await NodeFs.lstat(entryPath);
        } catch {
          continue;
        }
        if (!stat.isFile() || stat.isSymbolicLink()) {
          continue;
        }
        directBytes += recordFileSize(stat, hardlinks);
      }
    } catch {
      // Directory changed or became unreadable mid-walk; keep counted bytes.
    } finally {
      await dirHandle.close().catch(() => undefined);
    }
    if (partial) {
      break;
    }
  }

  const totalBytes = externalHardlinks
    ? directBytes
    : directBytes + finalizeHardlinkBytes(hardlinks);
  return { exists: true, bytes: totalBytes, partial, entriesVisited };
}
