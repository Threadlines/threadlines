// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type {
  OrchestrationProjectShell,
  OrchestrationThreadShell,
  ThreadId,
  WorktreeStorageMode,
} from "@threadlines/contracts";
import { cleanupProjectScript, setupProjectScript } from "@threadlines/shared/projectScripts";
import { isAutoArchiveProtectedThread } from "@threadlines/shared/threadAutoArchive";
import { threadLastActivityAt } from "@threadlines/shared/threadFiling";
import * as Effect from "effect/Effect";

import { setupHash, type StoredWorktreeOwner } from "./storedWorktrees.ts";

/** A thread whose worktree may go, or be cleared, because the thread is idle. */
export type ReleasedWorktreeOwner = StoredWorktreeOwner & { readonly projectRoot: string };

/** Clearing in place and the "Idle worktrees" action both wait this long. */
export const IDLE_WORKTREE_DAYS = 7;

export interface WorktreeStoragePolicy {
  readonly mode: Exclude<WorktreeStorageMode, "manual">;
}

export function storageLimits(mode: WorktreeStoragePolicy["mode"], freeBytes: number) {
  const low = freeBytes < 10 * 1024 ** 3;
  return mode === "automatic" ? { days: 14, keep: low ? 5 : 15 } : { days: 7, keep: low ? 2 : 5 };
}

export function storageActivity(thread: OrchestrationThreadShell) {
  return Math.max(
    ...[
      thread.createdAt,
      thread.updatedAt,
      threadLastActivityAt(thread),
      thread.lastSeenAt,
      thread.archivedAt,
      thread.doneOverride?.at,
      thread.session?.updatedAt,
    ].flatMap((stamp) => (stamp == null ? [] : [Date.parse(stamp)])),
  );
}

export function canStoreThread(
  thread: OrchestrationThreadShell,
  project: OrchestrationProjectShell,
  scheduled: ReadonlySet<ThreadId>,
  now: number,
) {
  return (
    thread.projectId === project.id &&
    thread.id !== project.leadThreadId &&
    // Its script may drop a database, which bringing the worktree back wouldn't undo.
    cleanupProjectScript(project.scripts) === null &&
    !thread.worktreeOrigin &&
    !thread.move &&
    !thread.voiceActive &&
    !thread.pullRequestAutoFix &&
    thread.pullRequestAutoMerge == null &&
    !thread.linkedPullRequests.some((pr) => pr.autoFix || pr.autoMerge != null) &&
    !thread.localChildStarts?.length &&
    !thread.remoteChildStarts?.length &&
    !scheduled.has(thread.id) &&
    (!thread.session || thread.session.status === "stopped") &&
    !isAutoArchiveProtectedThread({ ...thread, archivedAt: null }, now)
  );
}

/** The threads' checkouts that are on disk, and which of them are shared or hold another. */
const readThreadWorktrees = (threads: readonly OrchestrationThreadShell[]) =>
  Effect.gen(function* () {
    const counts = new Map<string, number>();
    for (const thread of threads) {
      if (thread.worktreePath)
        counts.set(thread.worktreePath, (counts.get(thread.worktreePath) ?? 0) + 1);
    }
    const worktrees = yield* Effect.forEach(
      [...counts.keys()],
      (target) =>
        Effect.promise(async () => {
          try {
            const stat = await fs.lstat(target);
            if (!stat.isDirectory() || (await fs.realpath(target)) !== target) return null;
            return { target, device: stat.dev };
          } catch {
            return null;
          }
        }),
      { concurrency: 8 },
    );
    const devices = new Map(
      worktrees.flatMap((item) => (item ? [[item.target, item.device] as const] : [])),
    );
    // A nested checkout must still block storage of its parent even if
    // both threads independently qualify for storage.
    const parents = new Set<string>();
    for (const target of devices.keys()) {
      let parent = path.dirname(target);
      while (parent !== path.dirname(parent)) {
        if (devices.has(parent)) parents.add(parent);
        parent = path.dirname(parent);
      }
    }
    return { counts, devices, parents };
  });

type ThreadWorktrees = Effect.Success<ReturnType<typeof readThreadWorktrees>>;

function releasedOwner(
  thread: OrchestrationThreadShell,
  worktrees: ThreadWorktrees,
  projects: ReadonlyMap<string, OrchestrationProjectShell>,
  scheduled: ReadonlySet<ThreadId>,
  now: number,
): ReleasedWorktreeOwner | null {
  const target = thread.worktreePath!;
  const project = projects.get(thread.projectId);
  if (
    worktrees.counts.get(target) !== 1 ||
    worktrees.parents.has(target) ||
    !project ||
    !path.isAbsolute(target) ||
    (thread.effectiveCwd && thread.effectiveCwd !== target) ||
    !canStoreThread(thread, project, scheduled, now)
  )
    return null;
  return {
    projectRoot: project.workspaceRoot,
    threadId: thread.id,
    branch: thread.branch ?? "",
    setupHash: setupHash(setupProjectScript(project.scripts)?.command),
  };
}

/**
 * Every thread idle for `idleDays`, however few there are. Without
 * `needsBranch`, also one on no branch: its `branch` is then empty.
 */
export const selectIdleOwners = (input: {
  readonly threads: ReadonlyArray<OrchestrationThreadShell>;
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly scheduled: ReadonlySet<ThreadId>;
  readonly now: number;
  readonly needsBranch: boolean;
  readonly idleDays: number;
}) =>
  Effect.gen(function* () {
    const projects = new Map(input.projects.map((project) => [project.id, project]));
    const worktrees = yield* readThreadWorktrees(input.threads);
    const owners = new Map<string, ReleasedWorktreeOwner>();
    for (const thread of input.threads) {
      if (!thread.worktreePath || thread.worktreeOrigin) continue;
      if (!worktrees.devices.has(thread.worktreePath)) continue;
      if (input.needsBranch && !thread.branch) continue;
      const activity = storageActivity(thread);
      if (!Number.isFinite(activity) || input.now - activity < input.idleDays * 86_400_000)
        continue;
      const owner = releasedOwner(thread, worktrees, projects, input.scheduled, input.now);
      if (owner !== null) owners.set(thread.worktreePath, owner);
    }
    return owners;
  });

// Rank physically present checkouts, per volume. An already stored thread
// must not displace a real checkout from the recent set on the next sweep.
export const selectStorageOwners = (input: {
  threads: readonly OrchestrationThreadShell[];
  projects: readonly OrchestrationProjectShell[];
  scheduled: ReadonlySet<ThreadId>;
  policy: WorktreeStoragePolicy;
  now: number;
}) =>
  Effect.gen(function* () {
    const projects = new Map(input.projects.map((project) => [project.id, project]));
    const owners = new Map<string, ReleasedWorktreeOwner>();
    const worktrees = yield* readThreadWorktrees(input.threads);
    const volumes = new Map<number, { days: number; keep: number; seen: number }>();
    const seen = new Set<string>();
    const recent = input.threads
      .filter((thread) => thread.worktreePath && !thread.worktreeOrigin)
      .map((thread) => ({ thread, activity: storageActivity(thread) }))
      .sort((left, right) => right.activity - left.activity);
    for (const { thread, activity } of recent) {
      const target = thread.worktreePath!;
      const device = worktrees.devices.get(target);
      if (device === undefined || !Number.isFinite(activity) || seen.has(target)) continue;
      seen.add(target);
      let volume = volumes.get(device);
      if (!volume) {
        const free = yield* Effect.promise(() =>
          fs.statfs(target).then(
            (stat) => stat.bavail * stat.bsize,
            () => null,
          ),
        );
        if (free === null) continue;
        volume = { ...storageLimits(input.policy.mode, free), seen: 0 };
        volumes.set(device, volume);
      }
      if (++volume.seen <= volume.keep || input.now - activity < volume.days * 86400000) continue;
      if (!thread.branch) continue;
      const owner = releasedOwner(thread, worktrees, projects, input.scheduled, input.now);
      if (owner !== null) owners.set(target, owner);
    }
    return owners;
  });
