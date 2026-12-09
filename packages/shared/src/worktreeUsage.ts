/**
 * Which threads are still using a worktree.
 *
 * Shared because two very different callers need the same answer: the server
 * refuses to remove a folder a thread is working in (see
 * `apps/server/src/vcs/WorktreeRemovalGuard.ts`), and the client greys out the
 * same folders in its cleanup list so the user is never offered a deletion the
 * server would decline.
 *
 * @module worktreeUsage
 */
import { normalizeWorkspacePath } from "./path.ts";

/** The subset of a thread shell this policy reads. */
export interface WorktreeUsageThread {
  readonly id: string;
  readonly title?: string | null | undefined;
  readonly worktreePath: string | null;
  readonly effectiveCwd?: string | null | undefined;
  readonly session?:
    | {
        readonly status: string;
        readonly checkoutCwd?: string | null | undefined;
      }
    | null
    | undefined;
}

export interface WorktreeBlockingThread {
  readonly threadId: string;
  readonly title: string | null;
  readonly hasLiveSession: boolean;
}

/**
 * Whether `candidate` equals `root` or sits inside `root`. Deleting `root`
 * would remove `candidate`, so any owner at or inside `root` must block.
 */
export function isWorkspacePathAtOrInside(
  candidate: string | null | undefined,
  root: string,
): boolean {
  if (typeof candidate !== "string" || candidate.length === 0) {
    return false;
  }
  const inner = normalizeWorkspacePath(candidate);
  const outer = normalizeWorkspacePath(root);
  if (outer.length === 0) {
    return false;
  }
  return inner === outer || inner.startsWith(`${outer}/`);
}

/**
 * A session counts as live unless it has been stopped. `error` and
 * `interrupted` sessions still own a runtime that can be resumed in place, so
 * they block too; only an explicitly stopped session releases the folder.
 */
const hasLiveSessionIn = (thread: WorktreeUsageThread, worktreePath: string): boolean => {
  const session = thread.session;
  if (!session || session.status === "stopped") {
    return false;
  }
  return (
    isWorkspacePathAtOrInside(session.checkoutCwd, worktreePath) ||
    isWorkspacePathAtOrInside(thread.effectiveCwd, worktreePath) ||
    isWorkspacePathAtOrInside(thread.worktreePath, worktreePath)
  );
};

/**
 * Threads that still use `worktreePath`, either as their configured checkout or
 * as the directory a live session is actually running in. Pure so the policy is
 * testable without a database.
 */
export function findWorktreeBlockingThreads(input: {
  readonly worktreePath: string;
  readonly threads: ReadonlyArray<WorktreeUsageThread>;
}): ReadonlyArray<WorktreeBlockingThread> {
  const blocking: WorktreeBlockingThread[] = [];
  for (const thread of input.threads) {
    const live = hasLiveSessionIn(thread, input.worktreePath);
    const bound = isWorkspacePathAtOrInside(thread.worktreePath, input.worktreePath);
    if (!live && !bound) {
      continue;
    }
    blocking.push({
      threadId: thread.id,
      title: thread.title?.trim() || null,
      hasLiveSession: live,
    });
  }
  return blocking;
}
