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
    const owners = new Map<string, StoredWorktreeOwner & { projectRoot: string }>();
    const counts = new Map<string, number>();
    for (const thread of input.threads) {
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
    const volumes = new Map<number, { days: number; keep: number; seen: number }>();
    const seen = new Set<string>();
    const recent = input.threads
      .filter((thread) => thread.worktreePath && !thread.worktreeOrigin)
      .map((thread) => ({ thread, activity: storageActivity(thread) }))
      .sort((left, right) => right.activity - left.activity);
    for (const { thread, activity } of recent) {
      const target = thread.worktreePath!;
      const device = devices.get(target);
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
      const project = projects.get(thread.projectId);
      if (
        counts.get(target) !== 1 ||
        parents.has(target) ||
        !project ||
        !thread.branch ||
        !path.isAbsolute(target) ||
        (thread.effectiveCwd && thread.effectiveCwd !== target) ||
        !canStoreThread(thread, project, input.scheduled, input.now)
      )
        continue;
      owners.set(target, {
        projectRoot: project.workspaceRoot,
        threadId: thread.id,
        branch: thread.branch,
        setupHash: setupHash(setupProjectScript(project.scripts)?.command),
      });
    }
    return owners;
  });
