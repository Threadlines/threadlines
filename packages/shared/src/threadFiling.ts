/**
 * The facts a thread's wrap-up rules read that don't depend on the device
 * looking at it: when its work last moved, and whether it holds a finished
 * turn or a failure the user hasn't opened. The sidebar reads them for the
 * threads it shows (apps/web Sidebar.logic.ts), and a linked computer sends
 * them for each thread it runs for a parent on another computer
 * (`remoteThreadFilingOf`), so both computers file that thread alike.
 */
import { leftRunningCommands } from "./awaitedBackgroundTasks.ts";
import { waitsForUsage } from "./usageLimits.ts";
import type { OrchestrationThreadShell, RemoteThreadFiling } from "@threadlines/contracts";

import { isHandedBackCompletion } from "./childThreads.ts";

type AttentionInput = Pick<OrchestrationThreadShell, "scheduledAttention">;

interface ActivityInput extends AttentionInput {
  readonly latestUserMessageAt?: string | null | undefined;
  readonly latestTurn: {
    readonly requestedAt: string;
    readonly startedAt: string | null;
    readonly completedAt: string | null;
  } | null;
  readonly updatedAt?: string | undefined;
  readonly createdAt: string;
}

/** When a thread's work last moved: its newest message or turn, else when it last changed. */
export function threadLastActivityAt(thread: ActivityInput): string {
  if (thread.scheduledAttention) return thread.scheduledAttention.previousActivityAt;
  let latest: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const candidate of [
    thread.latestUserMessageAt,
    thread.latestTurn?.requestedAt,
    thread.latestTurn?.startedAt,
    thread.latestTurn?.completedAt,
  ]) {
    if (candidate == null) continue;
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed) && parsed > latestMs) {
      latest = candidate;
      latestMs = parsed;
    }
  }
  return latest ?? thread.updatedAt ?? thread.createdAt;
}

interface CompletionInput extends AttentionInput {
  readonly latestTurn: { readonly completedAt: string | null } | null;
}

interface FailureInput extends AttentionInput {
  readonly session: { readonly status: string; readonly updatedAt: string } | null | undefined;
}

/** A scheduled check keeps the earlier result, including the absence of one. */
export function attentionCompletionAt(thread: CompletionInput): string | null {
  return thread.scheduledAttention
    ? thread.scheduledAttention.previousCompletedAt
    : (thread.latestTurn?.completedAt ?? null);
}

/** A fresh error always takes precedence over a failure retained across a check. */
export function attentionFailureAt(thread: FailureInput): string | null {
  return thread.session?.status === "error"
    ? thread.session.updatedAt
    : (thread.scheduledAttention?.previousFailedAt ?? null);
}

function unseen(at: string | null, seenAt: string | null | undefined): boolean {
  if (!at) return false;
  const stamp = Date.parse(at);
  if (Number.isNaN(stamp)) return false;
  if (!seenAt) return true;
  const seenMs = Date.parse(seenAt);
  return Number.isNaN(seenMs) || stamp > seenMs;
}

/** Compare the result with the current visit so a read during a check still counts. */
export function hasUnseenCompletion(
  thread: CompletionInput,
  seenAt: string | null | undefined,
): boolean {
  return unseen(attentionCompletionAt(thread), seenAt);
}

/** Its session failed after the user last saw it (or they never did). */
export function hasUnseenSessionFailure(
  thread: FailureInput,
  seenAt: string | null | undefined,
): boolean {
  return unseen(attentionFailureAt(thread), seenAt);
}

/** What its agents left running, for a computer that never sees its session. */
function leftRunningOf(session: OrchestrationThreadShell["session"]) {
  const { count, tasks } = leftRunningCommands(session);
  return Array.from({ length: count }, (_, index) => {
    const description = tasks[index]?.description;
    return description === undefined ? {} : { description };
  });
}

/**
 * How the computer a thread runs on files it, for the parent's computer: the
 * facts behind its own wrap-up rules, read from the thread's shell, its seen
 * stamp the server's (a device's first-load guess never leaves that device).
 */
export function remoteThreadFilingOf(
  shell: Pick<
    OrchestrationThreadShell,
    | "latestTurn"
    | "scheduledAttention"
    | "latestUserMessageAt"
    | "updatedAt"
    | "createdAt"
    | "pinnedAt"
    | "doneOverride"
    | "lastSeenAt"
    | "handedBackAt"
    | "handedBackTurnId"
    | "session"
    | "queuedFollowUps"
  >,
): RemoteThreadFiling {
  const handedBack = isHandedBackCompletion(shell);
  const leftRunning = leftRunningOf(shell.session);
  return {
    handedBackAt: handedBack ? shell.handedBackAt : null,
    pinned: shell.pinnedAt !== null,
    override: shell.doneOverride,
    lastActivityAt: threadLastActivityAt(shell),
    seenAt: shell.lastSeenAt,
    unseen:
      hasUnseenCompletion(shell, shell.lastSeenAt) ||
      hasUnseenSessionFailure(shell, shell.lastSeenAt),
    // A check-back doesn't hold it: wrapped, it comes back when that fires.
    waiting: waitsForUsage(shell.session) || (shell.queuedFollowUps?.length ?? 0) > 0,
    archived: false,
    ...(leftRunning.length > 0 ? { leftRunning } : {}),
  };
}
