export const SLOW_SYNC_OP_THRESHOLD_MS = 25;
const CAPACITY = 64;
const MAX_REPORTED = 8;

// Only fixed labels may reach a log. Never pass SQL, paths or command arguments.
export type DatabaseOperation =
  | "sqlite.open"
  | "sqlite.close"
  | "sqlite.exec"
  | "sqlite.prepare"
  | "sqlite.columns"
  | "sqlite.setReadBigInts"
  | "sqlite.setReturnArrays"
  | "sqlite.isTransaction"
  | "sqlite.all"
  | "sqlite.get"
  | "sqlite.run";

/** Fixed names for synchronous child launches observed on the server thread. */
export type ProcessLaunchOperation =
  | "process.taskkill"
  | "process.git"
  | "process.chrome"
  | "process.chromeHeadlessShell";

type SyncOperation =
  | ProcessLaunchOperation
  | DatabaseOperation
  | "pty.spawn"
  | "pty.write"
  | "pty.resize"
  | "pty.kill"
  | "vcs.resolveJjWatchRoots"
  | "vcs.watch"
  | "fs.stat"
  | "fs.access"
  | "fs.readdir"
  | "fs.readShim"
  | "os.cpus"
  | "process.registry"
  | "process.environment"
  | "process.spawnPowerShell"
  | "process.spawnPs"
  | "process.ps"
  | "process.xcodeSelect";

interface SlowSyncOperation {
  readonly category: string;
  readonly op: SyncOperation;
  readonly startedAtMonoMs: number;
  readonly endedAtMonoMs: number;
  readonly durationMs: number;
}

const recent: SlowSyncOperation[] = [];
let cursor = 0;

export function recordSyncOperation(
  op: SyncOperation,
  startedAtMonoMs: number,
  endedAtMonoMs = performance.now(),
  thresholdMs = SLOW_SYNC_OP_THRESHOLD_MS,
): void {
  const durationMs = endedAtMonoMs - startedAtMonoMs;
  if (durationMs < thresholdMs) return;
  recent[cursor] = {
    category: op.slice(0, op.indexOf(".")),
    op,
    startedAtMonoMs,
    endedAtMonoMs,
    durationMs,
  };
  cursor = (cursor + 1) % CAPACITY;
}

export function readSlowSyncOperationsBetween(
  startMonoMs: number,
  endMonoMs: number,
  limit = MAX_REPORTED,
): ReadonlyArray<SlowSyncOperation> {
  if (endMonoMs <= startMonoMs || limit <= 0) return [];
  return recent
    .filter((op) => op.endedAtMonoMs > startMonoMs && op.startedAtMonoMs < endMonoMs)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, Math.min(limit, MAX_REPORTED));
}
