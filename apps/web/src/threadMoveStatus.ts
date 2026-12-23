/**
 * What the thread list says about a move, and when it offers one: the part of
 * threadMove.ts the startup code needs. The move dialogs' words and rules stay
 * there and load with the dialogs.
 */
import {
  GENERAL_CHATS_PROJECT_ID,
  type OrchestrationThreadMove,
  type OutboundComputerLink,
  type ThreadMoveChanges,
  type ThreadMoveOutcome,
  type ThreadPendingMove,
} from "@threadlines/contracts";

import { formatDownloadProgress } from "./lib/formatBytes";
import type { ThreadMoveStatus } from "./types";

/**
 * Whether the other computer has every byte of this move and only its user's
 * Allow is left (Part 3c): the thread's last outcome says so for this very
 * transfer. For quitting, such a move counts as done.
 */
export function isThreadMoveSent(thread: {
  readonly move?: OrchestrationThreadMove | null | undefined;
  readonly lastMoveOutcome?: ThreadMoveOutcome | null | undefined;
}): boolean {
  const move = thread.move ?? null;
  const outcome = thread.lastMoveOutcome ?? null;
  return (
    move !== null &&
    move.movedAway === undefined &&
    move.phase === "awaiting_approval" &&
    outcome !== null &&
    outcome.result === "awaiting_approval" &&
    outcome.transferId === move.transferId
  );
}

/**
 * "queued" while a move waits for the thread to be free (Part 3b), "moving"
 * until the other computer took it ("waiting" while that computer finishes
 * other moves, "sent" once it has every byte and waits for its user, Part
 * 3c), "moved" after; undefined for none.
 */
export function threadMoveStatus(thread: {
  readonly move?: OrchestrationThreadMove | null | undefined;
  readonly pendingMove?: ThreadPendingMove | null | undefined;
  readonly lastMoveOutcome?: ThreadMoveOutcome | null | undefined;
}): ThreadMoveStatus | undefined {
  const move = thread.move ?? null;
  if (move !== null) {
    if (move.movedAway) return "moved";
    if (move.waitingForTarget === true) return "waiting";
    return isThreadMoveSent(thread) ? "sent" : "moving";
  }
  return thread.pendingMove ? "queued" : undefined;
}

const MOVE_STATUS_WORDS: Record<ThreadMoveStatus, string> = {
  queued: "move queued",
  waiting: "move waiting",
  moving: "moving",
  sent: "move sent",
  moved: "moved",
};

/** A move status as a sidebar row says it: "move queued", "moving", "move sent", "moved". */
export function threadMoveStatusWord(status: ThreadMoveStatus): string {
  return MOVE_STATUS_WORDS[status];
}

/** A thread in General Chats: every computer files them under the same project. */
export function isGeneralChatsThread(thread: { readonly projectId: string }): boolean {
  return thread.projectId === GENERAL_CHATS_PROJECT_ID;
}

/**
 * Whether to offer "Move to another computer" for a thread: its computer
 * moves threads, links to at least one computer right now, and the thread
 * isn't moving or moved already. A General Chats thread also needs a
 * computer that moves those (`threadMoveState`, Part 3e). Everything else (a
 * room, live work, a computer that can't take it) the dialog shows with its
 * reason.
 */
export function isThreadMoveOffered(input: {
  readonly supportsThreadMove: boolean;
  /** The thread's computer moves threads with what they had going, General Chats ones included. */
  readonly movesThreadState: boolean;
  readonly generalChat: boolean;
  /** The thread's computer's own links, as last heard; null when not heard. */
  readonly outbound: ReadonlyArray<OutboundComputerLink> | null;
  readonly moveStatus: ThreadMoveStatus | undefined;
}): boolean {
  return (
    input.supportsThreadMove &&
    (!input.generalChat || input.movesThreadState) &&
    input.moveStatus === undefined &&
    (input.outbound ?? []).some((link) => link.state === "active")
  );
}

/**
 * Whether to offer "Move threads…" from a computer (Part 3c): it moves
 * several threads at once (`threadMoveBatch`) and links to a computer right
 * now, to `targetEnvironmentId` when one is named (that computer's page).
 */
export function isMoveThreadsOffered(input: {
  readonly supportsBatch: boolean;
  readonly outbound: ReadonlyArray<OutboundComputerLink> | null;
  readonly targetEnvironmentId: string | null;
}): boolean {
  return (
    input.supportsBatch &&
    (input.outbound ?? []).some(
      (link) =>
        link.state === "active" &&
        (input.targetEnvironmentId === null ||
          link.remoteEnvironmentId === input.targetEnvironmentId),
    )
  );
}

export const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/**
 * What a move takes with it, in one line: "12 messages · branch fix/x · 3
 * changed files · 1 new file · 2 commits not pushed". Counts of zero are left
 * out; the messages and the branch always show. The dialog's preview and a
 * move request (ComputerLinkPendingRequest.move) read alike.
 */
export function formatThreadMoveChanges(
  changes: Pick<
    ThreadMoveChanges,
    "messageCount" | "branch" | "trackedFiles" | "untrackedFiles" | "unpushedCommits"
  >,
): string {
  return [
    plural(changes.messageCount, "message", "messages"),
    changes.branch === null ? "not on a branch" : `branch ${changes.branch}`,
    changes.trackedFiles > 0 ? plural(changes.trackedFiles, "changed file", "changed files") : null,
    changes.untrackedFiles > 0 ? plural(changes.untrackedFiles, "new file", "new files") : null,
    changes.unpushedCommits > 0
      ? plural(changes.unpushedCommits, "commit not pushed", "commits not pushed")
      : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

/**
 * How much of a move asking for Allow is here already (Part 3c): "Everything
 * is here", or "12.0 of 40.0 MB here". Null when the asking computer sends
 * only after Allow (an older one) and so says nothing.
 */
export function formatThreadMoveArrival(move: {
  readonly bytesReceived?: number | undefined;
  readonly totalBytes?: number | undefined;
}): string | null {
  const { bytesReceived, totalBytes } = move;
  if (bytesReceived === undefined || totalBytes === undefined) return null;
  if (bytesReceived >= totalBytes) return "Everything is here";
  return `${formatDownloadProgress(bytesReceived, totalBytes)} here`;
}

/** "Full access" as it reads after "with up to": "Full access", "Auto access". */
export function formatThreadMoveAccess(accessLabel: string): string {
  return /\baccess$/iu.test(accessLabel) ? accessLabel : `${accessLabel} access`;
}
