// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
/**
 * On-demand, auto-exiting pool of `git cat-file --batch-check` and
 * `git cat-file --batch` workers keyed by `gitCommonDir`.
 *
 * Spawning a fresh `git.exe` per object on Windows costs ~45-115 ms, so
 * reading 10 checkpoint commits or previewing revision files can spend a full
 * second in process startup. A warm worker answers each object in ~0.2 ms.
 *
 * Correctness & Windows safety invariants:
 * - Callers MUST only query immutable object specs (`<oid>`, `<oid>^{commit}`,
 *   `<oid>:<path>`), NEVER mutable ref names like `HEAD` or `refs/...`, because
 *   long-lived `git cat-file` processes cache `packed-refs` in memory across
 *   `git gc` / `git pack-refs` runs. Mutable refs are resolved first via
 *   `gitFastRefs` (which validates loose refs and `packed-refs` stat metadata).
 * - Workers are spawned with `cwd: os.tmpdir()` and `--git-dir <gitCommonDir>`
 *   so they never hold directory handles on a worktree or repository folder.
 * - Workers are `.unref()`'d, LRU-capped, exit cleanly after 15 s of idle
 *   time, and any error/timeout tears down the worker and returns `null` so
 *   callers transparently fall back to a regular `git` invocation.
 */
import { type ChildProcessByStdio, spawn } from "node:child_process";
import * as os from "node:os";
import type { Readable, Writable } from "node:stream";

import * as Effect from "effect/Effect";

import { resolveGitLaunch } from "./gitLaunch.ts";

export type GitBatchCheckEntry =
  | {
      readonly kind: "found";
      readonly oid: string;
      readonly type: string;
      readonly size: number;
    }
  | { readonly kind: "missing" };

export type GitBatchReadEntry =
  | {
      readonly kind: "found";
      readonly oid: string;
      readonly type: string;
      readonly size: number;
      readonly body: Buffer;
    }
  | {
      readonly kind: "too-large";
      readonly oid: string;
      readonly type: string;
      readonly size: number;
    }
  | { readonly kind: "missing" };

type WorkerMode = "check" | "batch";
type BatchChild = ChildProcessByStdio<Writable, Readable, null>;

const IDLE_SHUTDOWN_MS = 15_000;
const MAX_POOL_WORKERS = 8;
const DEFAULT_TIMEOUT_MS = 10_000;
/** Upper bound on bytes we are willing to drain when skipping an oversized object. */
const MAX_DRAIN_BYTES = 32 * 1024 * 1024;
const HEADER_PATTERN = /^([0-9a-f]{40,64}) (commit|blob|tree|tag) (\d+)$/u;
const MISSING_SUFFIXES = [" missing", " ambiguous", " excluded"] as const;

function hasGitEnvOverrides(): boolean {
  return Boolean(
    process.env.GIT_DIR ||
    process.env.GIT_WORK_TREE ||
    process.env.GIT_COMMON_DIR ||
    process.env.GIT_OBJECT_DIRECTORY ||
    process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
  );
}

function normalizePoolDirKey(gitCommonDir: string): string {
  const slashes = gitCommonDir.replaceAll("\\", "/");
  const trimmed =
    slashes.length > 1 && !/^[A-Za-z]:\/$/u.test(slashes) ? slashes.replace(/\/+$/u, "") : slashes;
  return /^[A-Za-z]:\//u.test(trimmed)
    ? `${trimmed[0]!.toLowerCase()}${trimmed.slice(1)}`
    : trimmed;
}

function areValidSpecs(specs: ReadonlyArray<string>): boolean {
  return specs.every((spec) => spec.length > 0 && !/[\r\n\0]/u.test(spec));
}

function unrefStream(stream: { unref?: () => void }): void {
  try {
    stream.unref?.();
  } catch {
    // Ignore streams without handle-level unref.
  }
}

/**
 * O(N) chunked byte queue so large binary blobs arriving across many pipe
 * reads never incur quadratic `Buffer.concat` overhead.
 */
class ByteQueue {
  private chunks: Buffer[] = [];
  private headOffset = 0;
  private totalBytes = 0;

  get length(): number {
    return this.totalBytes;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
  }

  clear(): void {
    this.chunks = [];
    this.headOffset = 0;
    this.totalBytes = 0;
  }

  indexOfByte(byte: number): number {
    let scanned = 0;
    for (let i = 0; i < this.chunks.length; i += 1) {
      const chunk = this.chunks[i]!;
      const start = i === 0 ? this.headOffset : 0;
      const found = chunk.indexOf(byte, start);
      if (found !== -1) {
        return scanned + (found - start);
      }
      scanned += chunk.length - start;
    }
    return -1;
  }

  take(count: number): Buffer {
    if (count <= 0) return Buffer.alloc(0);
    const first = this.chunks[0];
    if (first !== undefined && first.length - this.headOffset >= count) {
      const slice = first.subarray(this.headOffset, this.headOffset + count);
      this.headOffset += count;
      this.totalBytes -= count;
      if (this.headOffset >= first.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
      // Copy out if retaining a small view into a larger pipe buffer, or return directly.
      return Buffer.from(slice);
    }
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count && this.chunks.length > 0) {
      const chunk = this.chunks[0]!;
      const available = chunk.length - this.headOffset;
      const toCopy = Math.min(available, count - written);
      chunk.copy(out, written, this.headOffset, this.headOffset + toCopy);
      written += toCopy;
      this.headOffset += toCopy;
      this.totalBytes -= toCopy;
      if (this.headOffset >= chunk.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    return out;
  }

  discard(count: number): void {
    let remaining = count;
    while (remaining > 0 && this.chunks.length > 0) {
      const chunk = this.chunks[0]!;
      const available = chunk.length - this.headOffset;
      if (available <= remaining) {
        remaining -= available;
        this.totalBytes -= available;
        this.chunks.shift();
        this.headOffset = 0;
      } else {
        this.headOffset += remaining;
        this.totalBytes -= remaining;
        remaining = 0;
      }
    }
  }
}

interface ActiveBatchCheck {
  readonly kind: "check";
  readonly expectedCount: number;
  readonly results: GitBatchCheckEntry[];
  readonly resolve: (value: ReadonlyArray<GitBatchCheckEntry> | null) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

type ReadParseState =
  | { readonly phase: "header" }
  | {
      readonly phase: "body";
      readonly oid: string;
      readonly type: string;
      readonly size: number;
    }
  | {
      readonly phase: "discard";
      readonly oid: string;
      readonly type: string;
      readonly size: number;
      remaining: number;
    };

interface ActiveBatchRead {
  readonly kind: "batch";
  readonly expectedCount: number;
  readonly maxBytesPerObject: number;
  readonly results: GitBatchReadEntry[];
  state: ReadParseState;
  readonly resolve: (value: ReadonlyArray<GitBatchReadEntry> | null) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

type ActiveRequest = ActiveBatchCheck | ActiveBatchRead;

interface PoolWorker {
  readonly key: string;
  readonly dirKey: string;
  readonly mode: WorkerMode;
  readonly proc: BatchChild;
  readonly queue: ByteQueue;
  active: ActiveRequest | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  tail: Promise<unknown>;
  dead: boolean;
}

const workers = new Map<string, PoolWorker>();
let exitHookRegistered = false;

function ensureExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    disposeGitBatchReaders();
  });
}

function clearWorkerIdleTimer(worker: PoolWorker): void {
  if (worker.idleTimer !== null) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }
}

function destroyWorker(worker: PoolWorker): void {
  if (worker.dead) return;
  worker.dead = true;
  clearWorkerIdleTimer(worker);
  if (workers.get(worker.key) === worker) {
    workers.delete(worker.key);
  }
  worker.queue.clear();
  const active = worker.active;
  worker.active = null;
  if (active !== null) {
    clearTimeout(active.timer);
    active.resolve(null);
  }
  try {
    worker.proc.stdin.end();
  } catch {
    // Ignore already-closed stdin.
  }
  try {
    worker.proc.kill();
  } catch {
    // Ignore already-exited worker.
  }
}

function scheduleWorkerIdleShutdown(worker: PoolWorker): void {
  clearWorkerIdleTimer(worker);
  if (worker.dead) return;
  worker.idleTimer = setTimeout(() => {
    worker.idleTimer = null;
    if (worker.active === null) {
      destroyWorker(worker);
    }
  }, IDLE_SHUTDOWN_MS);
  worker.idleTimer.unref();
}

function parseHeaderLine(
  line: string,
):
  | { readonly kind: "found"; readonly oid: string; readonly type: string; readonly size: number }
  | { readonly kind: "missing" }
  | null {
  const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
  const match = HEADER_PATTERN.exec(clean);
  if (match !== null) {
    const oid = match[1]!;
    const type = match[2]!;
    const size = Number(match[3]);
    if (!Number.isSafeInteger(size) || size < 0) {
      return null;
    }
    return { kind: "found", oid, type, size };
  }
  if (MISSING_SUFFIXES.some((suffix) => clean.endsWith(suffix))) {
    return { kind: "missing" };
  }
  return null;
}

function pumpWorkerStdout(worker: PoolWorker): void {
  const active = worker.active;
  if (active === null || worker.dead) return;

  if (active.kind === "check") {
    while (active.results.length < active.expectedCount) {
      const nl = worker.queue.indexOfByte(0x0a);
      if (nl === -1) return;
      const lineBuf = worker.queue.take(nl);
      worker.queue.discard(1);
      const parsed = parseHeaderLine(lineBuf.toString("utf8"));
      if (parsed === null) {
        destroyWorker(worker);
        return;
      }
      active.results.push(parsed);
    }
    if (worker.queue.length !== 0) {
      destroyWorker(worker);
      return;
    }
    worker.active = null;
    clearTimeout(active.timer);
    scheduleWorkerIdleShutdown(worker);
    active.resolve(active.results);
    return;
  }

  // `cat-file --batch` binary stream parser.
  while (active.results.length < active.expectedCount) {
    if (active.state.phase === "header") {
      const nl = worker.queue.indexOfByte(0x0a);
      if (nl === -1) return;
      const lineBuf = worker.queue.take(nl);
      worker.queue.discard(1);
      const parsed = parseHeaderLine(lineBuf.toString("utf8"));
      if (parsed === null) {
        destroyWorker(worker);
        return;
      }
      if (parsed.kind === "missing") {
        active.results.push({ kind: "missing" });
        continue;
      }
      if (parsed.size > active.maxBytesPerObject) {
        if (parsed.size > MAX_DRAIN_BYTES) {
          destroyWorker(worker);
          return;
        }
        active.state = {
          phase: "discard",
          oid: parsed.oid,
          type: parsed.type,
          size: parsed.size,
          remaining: parsed.size + 1,
        };
        continue;
      }
      active.state = {
        phase: "body",
        oid: parsed.oid,
        type: parsed.type,
        size: parsed.size,
      };
    }

    if (active.state.phase === "body") {
      const needed = active.state.size + 1;
      if (worker.queue.length < needed) return;
      const body = worker.queue.take(active.state.size);
      const trailing = worker.queue.take(1);
      if (trailing[0] !== 0x0a) {
        destroyWorker(worker);
        return;
      }
      active.results.push({
        kind: "found",
        oid: active.state.oid,
        type: active.state.type,
        size: active.state.size,
        body,
      });
      active.state = { phase: "header" };
      continue;
    }

    if (active.state.phase === "discard") {
      const toDrop = Math.min(active.state.remaining, worker.queue.length);
      if (toDrop === 0) return;
      worker.queue.discard(toDrop);
      active.state.remaining -= toDrop;
      if (active.state.remaining > 0) return;
      active.results.push({
        kind: "too-large",
        oid: active.state.oid,
        type: active.state.type,
        size: active.state.size,
      });
      active.state = { phase: "header" };
    }
  }

  if (worker.queue.length !== 0) {
    destroyWorker(worker);
    return;
  }
  worker.active = null;
  clearTimeout(active.timer);
  scheduleWorkerIdleShutdown(worker);
  active.resolve(active.results);
}

function evictOldestIdleWorkerIfNeeded(): boolean {
  if (workers.size < MAX_POOL_WORKERS) return true;
  for (const candidate of workers.values()) {
    if (candidate.active === null) {
      destroyWorker(candidate);
      return true;
    }
  }
  return false;
}

async function getOrCreateWorker(
  gitCommonDir: string,
  mode: WorkerMode,
): Promise<PoolWorker | null> {
  const dirKey = normalizePoolDirKey(gitCommonDir);
  const key = `${mode}\0${dirKey}`;
  const existing = workers.get(key);
  if (
    existing !== undefined &&
    !existing.dead &&
    existing.proc.exitCode === null &&
    !existing.proc.killed
  ) {
    // Refresh LRU order.
    workers.delete(key);
    workers.set(key, existing);
    return existing;
  }
  if (existing !== undefined) {
    destroyWorker(existing);
  }
  const batchArg =
    mode === "check" ? "--batch-check=%(objectname) %(objecttype) %(objectsize)" : "--batch";
  const gitArgs = ["--no-lazy-fetch", "--git-dir", gitCommonDir, "cat-file", batchArg];

  let command = "git";
  let detached = false;
  let extraEnv: Readonly<Record<string, string>> = {};
  try {
    const launch = await Effect.runPromise(resolveGitLaunch(gitArgs, process.env));
    if (launch.invalidReason !== undefined || launch.notSetUp !== undefined) {
      return null;
    }
    command = launch.command;
    detached = launch.detached === true;
    extraEnv = launch.env;
  } catch {
    return null;
  }

  // Re-check after the async launch resolution so concurrent callers on the
  // same repo share one worker instead of spawning duplicates.
  const raced = workers.get(key);
  if (raced !== undefined && !raced.dead && raced.proc.exitCode === null && !raced.proc.killed) {
    workers.delete(key);
    workers.set(key, raced);
    return raced;
  }
  if (!evictOldestIdleWorkerIfNeeded()) {
    return null;
  }

  try {
    const proc = spawn(command, gitArgs, {
      cwd: os.tmpdir(),
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      ...(detached ? { detached: true } : {}),
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_OPTIONAL_LOCKS: "0",
        LC_ALL: "C",
        ...extraEnv,
      },
    });
    proc.unref();
    unrefStream(proc.stdin as unknown as { unref?: () => void });
    unrefStream(proc.stdout as unknown as { unref?: () => void });

    const worker: PoolWorker = {
      key,
      dirKey,
      mode,
      proc,
      queue: new ByteQueue(),
      active: null,
      idleTimer: null,
      tail: Promise.resolve(),
      dead: false,
    };

    proc.stdout.on("data", (chunk: Buffer) => {
      if (worker.dead) return;
      worker.queue.push(chunk);
      pumpWorkerStdout(worker);
    });
    proc.stdin.on("error", () => {
      destroyWorker(worker);
    });
    proc.on("error", () => {
      destroyWorker(worker);
    });
    proc.on("exit", () => {
      destroyWorker(worker);
    });

    ensureExitHook();
    workers.set(key, worker);
    scheduleWorkerIdleShutdown(worker);
    return worker;
  } catch {
    return null;
  }
}

export function batchCheckGitObjects(input: {
  readonly gitCommonDir: string;
  readonly specs: ReadonlyArray<string>;
  readonly timeoutMs?: number;
}): Promise<ReadonlyArray<GitBatchCheckEntry> | null> {
  if (input.specs.length === 0) {
    return Promise.resolve([]);
  }
  if (hasGitEnvOverrides() || !areValidSpecs(input.specs)) {
    return Promise.resolve(null);
  }
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return getOrCreateWorker(input.gitCommonDir, "check").then((worker) => {
    if (worker === null || worker.dead) return null;
    const run = worker.tail.then(
      () =>
        new Promise<ReadonlyArray<GitBatchCheckEntry> | null>((resolve) => {
          if (worker.dead || worker.proc.exitCode !== null || worker.proc.killed) {
            resolve(null);
            return;
          }
          clearWorkerIdleTimer(worker);
          const timer = setTimeout(() => {
            if (worker.active?.resolve === resolve) {
              destroyWorker(worker);
            } else {
              resolve(null);
            }
          }, timeoutMs);
          worker.active = {
            kind: "check",
            expectedCount: input.specs.length,
            results: [],
            resolve,
            timer,
          };
          try {
            worker.proc.stdin.write(`${input.specs.join("\n")}\n`);
          } catch {
            destroyWorker(worker);
          }
        }),
    );
    worker.tail = run.catch(() => null);
    return run;
  });
}

export function batchReadGitObjects(input: {
  readonly gitCommonDir: string;
  readonly specs: ReadonlyArray<string>;
  readonly maxBytesPerObject: number;
  readonly timeoutMs?: number;
}): Promise<ReadonlyArray<GitBatchReadEntry> | null> {
  if (input.specs.length === 0) {
    return Promise.resolve([]);
  }
  if (hasGitEnvOverrides() || !areValidSpecs(input.specs) || input.maxBytesPerObject < 0) {
    return Promise.resolve(null);
  }
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return getOrCreateWorker(input.gitCommonDir, "batch").then((worker) => {
    if (worker === null || worker.dead) return null;
    const run = worker.tail.then(
      () =>
        new Promise<ReadonlyArray<GitBatchReadEntry> | null>((resolve) => {
          if (worker.dead || worker.proc.exitCode !== null || worker.proc.killed) {
            resolve(null);
            return;
          }
          clearWorkerIdleTimer(worker);
          const timer = setTimeout(() => {
            if (worker.active?.resolve === resolve) {
              destroyWorker(worker);
            } else {
              resolve(null);
            }
          }, timeoutMs);
          worker.active = {
            kind: "batch",
            expectedCount: input.specs.length,
            maxBytesPerObject: input.maxBytesPerObject,
            results: [],
            state: { phase: "header" },
            resolve,
            timer,
          };
          try {
            worker.proc.stdin.write(`${input.specs.join("\n")}\n`);
          } catch {
            destroyWorker(worker);
          }
        }),
    );
    worker.tail = run.catch(() => null);
    return run;
  });
}

export function disposeGitBatchReaders(gitCommonDir?: string): void {
  if (gitCommonDir === undefined) {
    for (const worker of Array.from(workers.values())) {
      destroyWorker(worker);
    }
    return;
  }
  const dirKey = normalizePoolDirKey(gitCommonDir);
  for (const worker of Array.from(workers.values())) {
    if (worker.dirKey === dirKey) {
      destroyWorker(worker);
    }
  }
}
