/**
 * The "Your turn" thread list: the inbox's live rows sorted by whose turn it
 * is. Pure, over the rows `buildInboxSections` already makes, so families,
 * scope and Wrapped follow the same rules here as in the inbox.
 */
import { attentionCompletionAt, attentionFailureAt } from "@threadlines/shared/threadFiling";
import { toSortableTimestamp } from "../../lib/threadSort";
import type { SidebarThreadSummary } from "../../types";
import { THREAD_STATUS_PRESENTATION } from "../chat/threadStatusGroups";
import {
  COMPLETED_PILL,
  type InboxFamilyEntry,
  type InboxLiveRow,
  type InboxRemoteChild,
  inboxLiveRowHolds,
  isChildThreadNeedingYou,
  isChildThreadWorking,
  isWaitingOnUserStatus,
  orderInboxLiveRowsByGroup,
  resolveThreadAttention,
  type ThreadStatusPill,
} from "../Sidebar.logic";

/** Whose turn a row is: the user's, an agent's, or nobody's. */
export type InboxTurn = "yours" | "working" | "idle";

/** The sections, in the order the list draws them. */
export const INBOX_TURNS: readonly InboxTurn[] = ["yours", "working", "idle"];

export const INBOX_TURN_LABELS: Readonly<Record<InboxTurn, string>> = {
  yours: "Your turn",
  working: "Working",
  idle: "Idle",
};

export interface TurnEntry extends InboxFamilyEntry {
  readonly thread: SidebarThreadSummary;
  readonly lastVisitedAt: string | undefined;
  readonly isLead: boolean;
  readonly doneAt: string | null;
}

/** A live row with its place in the list, and what a "Your turn" row says about it. */
export interface TurnRow<E extends TurnEntry> {
  readonly row: InboxLiveRow<E>;
  readonly turn: InboxTurn;
  /** Why it is the user's turn; null outside "Your turn". */
  readonly reason: TurnReason | null;
  /** Whether it can fold away under "Idle"; see {@link foldIdleRows}. */
  readonly mayFold: boolean;
  /** When a message or a finished turn last came in it. */
  readonly activityMs: number;
  /** The same, or when the user last had it open if that is later. "Idle" shows the latest. */
  readonly touchedMs: number;
}

export interface TurnReason {
  readonly status: ThreadStatusPill;
  /** When the wait began; null while its agent still works, or when that is not known. */
  readonly since: string | null;
}

/** A status as a row's second line says it, where its label reads too long or too grand. */
const TURN_REASON_WORDS: Partial<Record<ThreadStatusPill["label"], string>> = {
  "Pending Approval": "Approval",
  "Awaiting Input": "Question",
  "Checks Failed": "Checks failed",
  "Goal Blocked": "Goal blocked",
  "Goal Budget": "Budget hit",
  "Plan Ready": "Plan ready",
  Completed: "Finished",
};

export function turnReasonWord(status: ThreadStatusPill): string {
  // A question asked in passing: the agent still works, and the question is
  // what the user is here for.
  if (status.hasPendingInput === true) return "Question";
  return TURN_REASON_WORDS[status.label] ?? status.label;
}

/** The thread's own turn, whatever its family is doing. */
function ownTurn(entry: TurnEntry): InboxTurn {
  const { status, thread } = entry;
  // Moved away, it is frozen here and carries on over there. On its way, it
  // is neither the user's nor idle.
  if (thread.moveStatus === "moved") return "idle";
  if (thread.moveStatus !== undefined && thread.moveStatus !== "queued") return "working";
  // A wrapped parent is here only for a child that still works or asks.
  if (status === null || entry.isDone) return "idle";
  if (isWaitingOnUserStatus(status)) return "yours";
  if (status.label === "Failed") {
    // A failure the user has seen stops counting, as it does on the Threads
    // button. Failed checks don't: they end after the turn, so a thread opened
    // while they ran already counts as seen when they fail.
    return resolveThreadAttention(thread, status, entry.lastVisitedAt) === "needs-you"
      ? "yours"
      : "idle";
  }
  return THREAD_STATUS_PRESENTATION[status.label].group === "working" ? "working" : "yours";
}

/** What stopped an agent, as a number: the lowest is the most pressing. */
const statusRank = (status: ThreadStatusPill) =>
  status.hasPendingInput === true ? 0 : THREAD_STATUS_PRESENTATION[status.label].rank;

/** A thread the user put under this row, rather than one its agent started. */
const isPlacedIn = (row: InboxLiveRow<TurnEntry>, threadKey: string | null) =>
  threadKey !== null && row.placement?.placedKeys.has(threadKey) === true;

/**
 * Whether a child makes its family the user's turn: anything that would make
 * it theirs on its own, except a result, which goes to the parent's agent (one
 * the user put there answers to nobody else, so its result counts too). So
 * whatever the Threads button counts can be found under "Your turn".
 */
function childIsYours(row: InboxLiveRow<TurnEntry>, child: TurnEntry | InboxRemoteChild): boolean {
  if (!("thread" in child)) {
    // All a computer this app can't see says of it. A failure there has no
    // seen stamp, so the row counts it in red instead.
    return (
      isChildThreadNeedingYou(child) || (!child.isDone && child.status?.label === "Plan Ready")
    );
  }
  return (
    (child.status?.label !== "Completed" || isPlacedIn(row, child.threadKey)) &&
    ownTurn(child) === "yours"
  );
}

/** The most pressing child of those, the oldest first. */
function childNeedingYou(row: InboxLiveRow<TurnEntry>) {
  let found: TurnEntry | InboxRemoteChild | undefined;
  for (const child of [...row.children, ...row.remoteChildren]) {
    if (!childIsYours(row, child) || child.status === null) continue;
    if (!found?.status || statusRank(child.status) < statusRank(found.status)) found = child;
  }
  return found;
}

/**
 * Whose turn a row is. A family goes where its most pressing member does: a
 * child that needs the user lifts it into "Your turn", and one at work keeps a
 * quiet parent under "Working".
 */
export function inboxRowTurn(row: InboxLiveRow<TurnEntry>): InboxTurn {
  const own = ownTurn(row.entry);
  if (own === "yours" || childNeedingYou(row) !== undefined) return "yours";
  return hasChildAtWork(row) ? "working" : own;
}

/** Whether a thread this one started is at work. */
function hasChildAtWork(row: InboxLiveRow<TurnEntry>): boolean {
  return row.children.some(isChildThreadWorking) || row.remoteChildren.some(isChildThreadWorking);
}

/**
 * For a row that is under "Working" only for the threads it started: when the
 * one at it longest began, or null when that isn't known. Undefined for a
 * thread whose own agent works or that has none at work.
 */
export function startedWorkSince(row: InboxLiveRow<TurnEntry>): string | null | undefined {
  if (ownTurn(row.entry) !== "idle" || !hasChildAtWork(row)) return undefined;
  const starts = row.children.flatMap((child) => {
    const turn = child.thread.latestTurn;
    return isChildThreadWorking(child) && turn?.state === "running"
      ? [turn.startedAt ?? turn.requestedAt]
      : [];
  });
  return starts.toSorted()[0] ?? null;
}

/** When a thread began waiting for the user; null while its agent still works. */
function waitingSince(entry: TurnEntry, status: ThreadStatusPill): string | null {
  const { thread } = entry;
  if (status.hasPendingInput === true) return null;
  // Asked mid-turn, the question is the last thing that happened in it.
  if (isWaitingOnUserStatus(status)) return thread.updatedAt ?? entry.settledAt;
  // A session can fail with no turn to end.
  if (status.label === "Failed") return attentionFailureAt(thread) ?? entry.settledAt;
  return attentionCompletionAt(thread) ?? entry.settledAt;
}

/** Why it is the user's turn, for a row {@link inboxRowTurn} calls theirs. */
function turnReasonOf(row: InboxLiveRow<TurnEntry>): TurnReason | null {
  if (ownTurn(row.entry) === "yours" && row.entry.status !== null) {
    const { status } = row.entry;
    return { status, since: waitingSince(row.entry, status) };
  }
  const child = childNeedingYou(row);
  if (child?.status == null) return null;
  return {
    status: child.status,
    since: "thread" in child ? waitingSince(child, child.status) : child.settledAt,
  };
}

// ── Holding a row's place ────────────────────────────────────────────

/** Reasons that reading the thread clears. Anything else waits for an answer. */
const CLEARED_BY_READING: ReadonlySet<ThreadStatusPill["label"]> = new Set(["Completed", "Failed"]);

/**
 * The thread open in the chat, and the reason it keeps its place in "Your
 * turn" while it is open. Opening a finished thread marks it seen, which alone
 * would send it to "Idle" while the user reads it, and leave previous/next
 * walking the wrong section.
 */
export interface OpenTurn {
  readonly threadKey: string | null;
  readonly wasWorking: boolean;
  readonly held: TurnReason | null;
}

export const NO_OPEN_TURN: OpenTurn = { threadKey: null, wasWorking: false, held: null };

/**
 * {@link OpenTurn} brought up to date with the open thread's entry (undefined
 * while it has none), or `previous` itself when nothing changed. A thread that
 * stops while it is open becomes the user's turn like any other, though they
 * watched it happen.
 */
export function nextOpenTurn(
  previous: OpenTurn,
  openThreadKey: string | null,
  entry: TurnEntry | undefined,
): OpenTurn {
  if (openThreadKey === null) return previous.threadKey === null ? previous : NO_OPEN_TURN;
  const known =
    previous.threadKey === openThreadKey
      ? previous
      : { threadKey: openThreadKey, wasWorking: false, held: null };
  if (entry === undefined) return known;
  const turn = ownTurn(entry);
  // A future check-back puts the row under Working, but the current turn
  // has already stopped. Hold its result just as if the status had cleared.
  const checkingBack = entry.status?.label === "Checking back";
  if (turn === "working" && !checkingBack) {
    // A scheduled check can finish quietly. Keep the result the user is still reading.
    const held = entry.thread.scheduledAttention ? known.held : null;
    return known.wasWorking && known.held === held ? known : { ...known, wasWorking: true, held };
  }
  if (turn === "yours") {
    const { status } = entry;
    if (status === null || !CLEARED_BY_READING.has(status.label)) {
      return known.wasWorking || known.held !== null
        ? { ...known, wasWorking: false, held: null }
        : known;
    }
    const since = waitingSince(entry, status);
    return !known.wasWorking &&
      known.held?.status.label === status.label &&
      known.held.since === since
      ? known
      : { ...known, wasWorking: false, held: { status, since } };
  }
  if (entry.thread.scheduledAttention && entry.thread.session?.status !== "error") {
    // The session can be ready before capture decides whether the check was quiet.
    // Keep any earlier result held until a visible completion replaces it.
    const wasWorking = !entry.thread.scheduledAttention.quiet;
    return known.wasWorking === wasWorking ? known : { ...known, wasWorking };
  }
  if (!known.wasWorking) return known;
  // It stopped while the user watched: seen already, so its status is gone,
  // or is a failure that no longer counts. One they interrupted is just idle.
  const stopped =
    entry.status !== null && !checkingBack
      ? CLEARED_BY_READING.has(entry.status.label)
        ? entry.status
        : null
      : entry.thread.latestTurn?.state === "completed"
        ? COMPLETED_PILL
        : null;
  return {
    ...known,
    wasWorking: false,
    held: stopped === null ? null : { status: stopped, since: waitingSince(entry, stopped) },
  };
}

/**
 * The entries with the held thread still live. Reading a finished thread can
 * also file it under Wrapped at once (its pull request merged), which would
 * take it out of the list while the user reads it. One they wrapped themselves
 * goes, as they asked. The same array when nothing is held.
 */
export function keepOpenTurnListed<E extends TurnEntry>(
  entries: readonly E[],
  open: OpenTurn,
): readonly E[] {
  if (open.held === null) return entries;
  const index = entries.findIndex((entry) => entry.threadKey === open.threadKey);
  const entry = entries[index];
  if (entry === undefined || !entry.isDone || entry.wrappedByUser) return entries;
  return entries.with(index, { ...entry, isDone: false, doneAt: null });
}

/** Where every row was drawn, kept while the pointer is over the list. */
export interface TurnPlaces {
  readonly byKey: ReadonlyMap<
    string,
    {
      readonly turn: InboxTurn;
      readonly index: number;
      readonly reason: TurnReason | null;
      readonly mayFold: boolean;
      readonly activityMs: number;
    }
  >;
  /** The children in the drawn families: one the user separates is no newcomer. */
  readonly childKeys: ReadonlySet<string>;
}

export function turnPlacesOf(rows: readonly TurnRow<TurnEntry>[]): TurnPlaces {
  return {
    byKey: new Map(
      rows.map(
        ({ row, turn, reason, mayFold, activityMs }, index) =>
          [row.entry.threadKey, { turn, index, reason, mayFold, activityMs }] as const,
      ),
    ),
    childKeys: new Set(rows.flatMap(({ row }) => row.children.map((child) => child.threadKey))),
  };
}

// ── Order ────────────────────────────────────────────────────────────

/** Lead chats first, then pins, then the rest, inside each section. */
const tierOf = (entry: TurnEntry) => (entry.isLead ? 0 : entry.thread.pinnedAt !== null ? 1 : 2);

const rankOf = (reason: TurnReason | null) => (reason === null ? 0 : statusRank(reason.status));

/** An agent still at work, or a wait of unknown length, goes after the ones that stopped. */
const sinceMs = (reason: TurnReason | null) =>
  reason?.since == null ? Number.POSITIVE_INFINITY : Date.parse(reason.since);

function compareYourTurn(left: TurnRow<TurnEntry>, right: TurnRow<TurnEntry>): number {
  const byPlace =
    tierOf(left.row.entry) - tierOf(right.row.entry) || rankOf(left.reason) - rankOf(right.reason);
  if (byPlace !== 0) return byPlace;
  const leftMs = sinceMs(left.reason);
  const rightMs = sinceMs(right.reason);
  if (leftMs !== rightMs) return leftMs < rightMs ? -1 : 1;
  return left.row.entry.threadKey.localeCompare(right.row.entry.threadKey);
}

/** Lead chats and pins stay, and so does a failure on another computer: no other row tells of it. */
const mayFoldAway = (row: InboxLiveRow<TurnEntry>) =>
  tierOf(row.entry) === 2 &&
  !row.remoteChildren.some((child) => !child.isDone && child.status?.label === "Failed");

/** When a message or a finished turn last came in a thread or its family. */
const lastActivityMs = (row: InboxLiveRow<TurnEntry>) =>
  Math.max(
    ...[row.entry, ...row.children].flatMap(({ thread }) => [
      toSortableTimestamp(
        thread.scheduledAttention?.previousActivityAt ??
          thread.latestUserMessageAt ??
          thread.createdAt,
      ) ?? 0,
      toSortableTimestamp(attentionCompletionAt(thread) ?? undefined) ?? 0,
    ]),
  );

/** Which thread the user has open, and when they last had each of the others open. */
export interface ThreadVisits {
  /** On another computer, too. */
  readonly openKey: string | null;
  /** By thread key, since the app loaded on this device. */
  readonly lastOpenMs: ReadonlyMap<string, number>;
}

function lastOpenMsOf(row: InboxLiveRow<TurnEntry>, visits: ThreadVisits): number {
  if (inboxLiveRowHolds(row, visits.openKey)) return Number.POSITIVE_INFINITY;
  return Math.max(
    ...[row.entry, ...row.children, ...row.remoteChildren].map(
      ({ threadKey }) => visits.lastOpenMs.get(threadKey) ?? 0,
    ),
  );
}

/**
 * The live rows in the order the list draws them. "Your turn" goes by what
 * stopped the agent (a question or a failure, then a plan, then a finished
 * turn), the longest wait first. "Working" and "Idle" keep the order the rows
 * came in, which is the user's sort. `places` holds every row it names where
 * it was drawn, and leaves out a thread that just turned up, which would push
 * the rows below it down. One the user opened or separated joins the end of
 * its section.
 */
export function arrangeByTurn<E extends TurnEntry>(
  rows: readonly InboxLiveRow<E>[],
  input: {
    readonly open: OpenTurn;
    readonly places: TurnPlaces | null;
    readonly visits: ThreadVisits;
  },
): TurnRow<E>[] {
  const sections: Record<InboxTurn, TurnRow<E>[]> = { yours: [], working: [], idle: [] };
  for (const row of rows) {
    let turn = inboxRowTurn(row);
    let reason = turn === "yours" ? turnReasonOf(row) : null;
    const isOpen =
      input.open.threadKey === row.entry.threadKey || isPlacedIn(row, input.open.threadKey);
    if (turn !== "yours" && isOpen && input.open.held) {
      turn = "yours";
      reason = input.open.held;
    }
    const place = input.places?.byKey.get(row.entry.threadKey);
    if (
      input.places !== null &&
      place === undefined &&
      !isOpen &&
      !input.places.childKeys.has(row.entry.threadKey)
    ) {
      continue;
    }
    if (place !== undefined && place.turn !== turn) {
      // Held under "Your turn", it says what it said there, or that its agent
      // is back at work.
      if (place.turn === "yours") {
        reason =
          turn === "working" && row.entry.status !== null
            ? { status: row.entry.status, since: null }
            : place.reason;
      } else {
        reason = null;
      }
      turn = place.turn;
    }
    // Held, "Idle" goes on showing the rows it showed, whatever happens in the
    // folded ones. Only the user's own opening counts.
    const activityMs = place?.activityMs ?? lastActivityMs(row);
    sections[turn].push({
      row,
      turn,
      reason,
      mayFold: place?.mayFold ?? mayFoldAway(row),
      activityMs,
      touchedMs: Math.max(activityMs, lastOpenMsOf(row, input.visits)),
    });
  }
  sections.yours.sort(compareYourTurn);
  const { places } = input;
  if (places !== null) {
    const indexOf = (item: TurnRow<E>) =>
      places.byKey.get(item.row.entry.threadKey)?.index ?? Number.POSITIVE_INFINITY;
    for (const turn of INBOX_TURNS) {
      sections[turn].sort((left, right) => {
        const leftIndex = indexOf(left);
        const rightIndex = indexOf(right);
        return leftIndex === rightIndex ? 0 : leftIndex < rightIndex ? -1 : 1;
      });
    }
  }
  return INBOX_TURNS.flatMap((turn) => sections[turn]);
}

/**
 * The sections with each one's rows run together by group (its computer), the
 * groups in `groupOrder`. A row keeps its place among its group's, so what
 * leads a section leads each group in it.
 */
export function partTurnsByGroup<E extends TurnEntry>(
  rows: readonly TurnRow<E>[],
  groupKeyOf: (row: InboxLiveRow<E>) => string,
  groupOrder: readonly string[],
): TurnRow<E>[] {
  return INBOX_TURNS.flatMap((turn) =>
    orderInboxLiveRowsByGroup(
      rows.filter((item) => item.turn === turn),
      (item) => groupKeyOf(item.row),
      groupOrder,
    ),
  );
}

// ── The short "Idle" ─────────────────────────────────────────────────

const NO_COMPUTERS: ReadonlySet<string> = new Set();

/**
 * The computers whose idle threads leave the list, being out of reach. None
 * when the user narrowed the list to one computer, which may be the lost one,
 * or when all are lost: on a phone that would empty the list.
 */
export function lostComputersToHide(
  computers: readonly { readonly environmentId: string; readonly isPrimary: boolean }[],
  unreachable: ReadonlySet<string>,
  scopedComputerId: string | null,
): ReadonlySet<string> {
  const lost = computers.filter(
    ({ environmentId, isPrimary }) => !isPrimary && unreachable.has(environmentId),
  );
  return scopedComputerId !== null || lost.length === computers.length
    ? NO_COMPUTERS
    : new Set(lost.map(({ environmentId }) => environmentId));
}

/**
 * The rows without the idle ones on `lostComputers`. A family with a thread on
 * any other computer stays, since this row is the only place that thread shows.
 * So does a row `staysShown` names.
 */
export function dropLostIdleRows<E extends TurnEntry>(
  rows: readonly TurnRow<E>[],
  input: {
    readonly lostComputers: ReadonlySet<string>;
    readonly staysShown: (row: InboxLiveRow<E>) => boolean;
  },
): readonly TurnRow<E>[] {
  const { lostComputers, staysShown } = input;
  if (lostComputers.size === 0) return rows;
  return rows.filter(
    ({ row, turn }) =>
      turn !== "idle" ||
      staysShown(row) ||
      [row.entry, ...row.children].some(({ thread }) => !lostComputers.has(thread.environmentId)),
  );
}

/** How many idle rows show at first, besides lead chats and pins. */
const IDLE_PREVIEW_COUNT = 3;

/**
 * The rows with the quiet end of "Idle" folded away: it shows lead chats, pins
 * and the last few threads something happened in, the open one among them, in
 * the user's sort. `staysShown` names a row that can't fold just now.
 * `foldedCount` is how many fold, whether or not `expanded` shows them.
 */
export function foldIdleRows<E extends TurnEntry>(
  rows: readonly TurnRow<E>[],
  input: {
    readonly expanded: boolean;
    readonly staysShown: (row: InboxLiveRow<E>) => boolean;
  },
): { readonly visible: InboxLiveRow<E>[]; readonly foldedCount: number } {
  const folded = new Set(
    rows
      .filter((item) => item.turn === "idle" && item.mayFold)
      .toSorted((left, right) =>
        left.touchedMs === right.touchedMs ? 0 : left.touchedMs > right.touchedMs ? -1 : 1,
      )
      .slice(IDLE_PREVIEW_COUNT)
      .filter((item) => !input.staysShown(item.row)),
  );
  // One row takes no more room than the line that would stand in for it.
  if (folded.size === 1) folded.clear();
  return {
    visible: rows.flatMap((item) => (input.expanded || !folded.has(item) ? [item.row] : [])),
    foldedCount: folded.size,
  };
}
