/**
 * Steps of older turns.
 *
 * The live thread feed carries only the newest `MAX_THREAD_ACTIVITIES`
 * activity rows, so in a long thread the earlier turns arrive with their
 * messages but without their steps. The chat asks the server for those turns
 * one at a time as the reader scrolls back to them. A finished turn never
 * changes, so each is fetched and worked out once, then kept.
 *
 * A long turn outgrows the feed while it runs. The chat keeps the rows it saw
 * (keepTurnRows) and works the turn out from all of them, since a result can
 * land long after its command left the feed. It asks once for the rows from
 * before it was opened.
 */
import type {
  EnvironmentId,
  OrchestrationThreadActivity,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { restoreSharedPayloadValues } from "@threadlines/shared/activityPayloadRefs";
import { MAX_THREAD_ACTIVITIES } from "@threadlines/shared/threadLimits";
import { queryOptions, useQueries } from "@tanstack/react-query";

import { ensureEnvironmentApi } from "~/environmentApi";
import { deriveWorkLogEntries, type WorkLogEntry } from "~/session-logic";
import { keyedMemo, threadReduce } from "./derivationMemo";

type TurnStepHistory = ReadonlyMap<TurnId, ReadonlyArray<WorkLogEntry>>;
type Rows = ReadonlyArray<OrchestrationThreadActivity>;

/** What the server told about a turn: its steps, or its rows while it runs. */
interface FetchedTurn {
  readonly turnId: TurnId;
  readonly entries: ReadonlyArray<WorkLogEntry>;
  readonly rows: Rows;
}

type FetchedTurns = ReadonlyMap<TurnId, FetchedTurn>;

/** A turn this chat saw running. */
interface SeenTurn {
  readonly turnId: TurnId;
  /** Null when it was there from the turn's first row on. Else where it came
   *  in, and the rows before that are the server's to tell. */
  readonly since: number | null;
  /** Its rows, with the ones the live feed has dropped. */
  readonly rows: Rows;
  /** The same rows without the output that only streamed in since: that alone
   *  is no reason to work a long turn out again. */
  readonly stepRows: Rows;
  /** The live feed no longer has all of them. */
  readonly dropped: boolean;
}

export interface SeenTurns {
  /** The newest row the chat has seen, by event sequence. */
  readonly through: number;
  readonly turns: ReadonlyArray<SeenTurn>;
}

const NO_ENTRIES: ReadonlyArray<WorkLogEntry> = [];
const NO_ROWS: Rows = [];
const EMPTY_HISTORY: TurnStepHistory = new Map();
const NO_FETCHED_TURNS: FetchedTurns = new Map();
/** The running turn, and a few before it that are likely still on screen. */
const SEEN_TURNS = 5;

/**
 * Turns whose steps the live feed may have cut. Nothing is cut until the feed
 * is full; after that, the turn its oldest row belongs to and every turn that
 * replied before that row may be missing steps.
 */
export function turnsWithCutSteps(input: {
  readonly activities: ReadonlyArray<Pick<OrchestrationThreadActivity, "turnId" | "createdAt">>;
  readonly messages: ReadonlyArray<{
    readonly role: string;
    readonly turnId?: TurnId | null | undefined;
    readonly createdAt: string;
  }>;
}): ReadonlySet<TurnId> {
  // The feed keeps its newest rows plus a few older pinned ones (open prompts,
  // the latest plan), so the window starts this far from the end.
  const windowStart = input.activities.at(-MAX_THREAD_ACTIVITIES);
  if (input.activities.length < MAX_THREAD_ACTIVITIES || windowStart === undefined) {
    return new Set();
  }
  const cut = new Set<TurnId>();
  // Rows outside any turn (a side answer, a rate limit reading) can start the
  // window, so the turn it cut through is the first one named after them.
  const firstTurnId = input.activities
    .slice(-MAX_THREAD_ACTIVITIES)
    .find((activity) => activity.turnId)?.turnId;
  if (firstTurnId) {
    cut.add(firstTurnId);
  }
  for (const message of input.messages) {
    if (
      message.role === "assistant" &&
      message.turnId &&
      message.createdAt <= windowStart.createdAt
    ) {
      cut.add(message.turnId);
    }
  }
  return cut;
}

/** The rows of the newest turns, kept as the live feed drops its oldest. */
export function keepTurnRows(
  seen: SeenTurns | undefined,
  input: {
    /** The live feed. */
    readonly activities: Rows;
    /** The same without other agents' side answers. */
    readonly ownActivities: Rows;
    readonly activeTurnId: TurnId | null;
    readonly cutTurnIds: ReadonlySet<TurnId>;
  },
): SeenTurns {
  const { activeTurnId, activities, cutTurnIds, ownActivities } = input;
  const through = activities.reduce((newest, row) => Math.max(newest, row.eventSequence ?? 0), 0);
  const full = activities.length >= MAX_THREAD_ACTIVITIES;
  const windowStart = full ? (activities.at(-MAX_THREAD_ACTIVITIES)?.eventSequence ?? 0) : 0;
  // Rows passed by unseen, while the chat was closed or offline.
  const missedRows = seen !== undefined && windowStart > seen.through;
  const known = new Map((seen?.turns ?? []).map((turn) => [turn.turnId, turn] as const));
  const turnIds = new Set(known.keys());
  if (activeTurnId !== null) turnIds.add(activeTurnId);

  const turns = [...turnIds].slice(-SEEN_TURNS).flatMap((turnId): SeenTurn[] => {
    const live = ownActivities.filter((row) => row.turnId === turnId);
    const liveIds = new Set(live.map((row) => row.id));
    const turn = known.get(turnId);
    // The feed keeps every row from its window's start on, unless the thread
    // was reverted to before it.
    const reverted = turn?.rows.some(
      (row) => (row.eventSequence ?? 0) > windowStart && !liveIds.has(row.id),
    );
    if (turn === undefined || missedRows || reverted) {
      if (turnId !== activeTurnId) return [];
      const sawItStart = seen !== undefined && !missedRows && !reverted;
      const cut =
        full &&
        (cutTurnIds.has(turnId) || !live.some((row) => (row.eventSequence ?? 0) >= windowStart));
      const since = cut && !sawItStart ? through : null;
      return [{ turnId, since, rows: live, stepRows: live, dropped: false }];
    }
    const recent = new Map(
      turn.rows.slice(-2 * MAX_THREAD_ACTIVITIES).map((row) => [row.id, row] as const),
    );
    const fresh = live.filter((row) => recent.get(row.id) !== row);
    if (fresh.length === 0) {
      return [{ ...turn, stepRows: turn.rows, dropped: turn.rows.length > live.length }];
    }
    const freshIds = new Set(fresh.map((row) => row.id));
    const rows = [...turn.rows.filter((row) => !freshIds.has(row.id)), ...fresh];
    const onlyOutput = fresh.every((row) => row.kind === "tool.output.updated");
    return [
      {
        ...turn,
        rows,
        stepRows: onlyOutput ? turn.stepRows : rows,
        dropped: rows.length > live.length,
      },
    ];
  });
  return { through, turns };
}

export const keepThreadTurnRows = threadReduce(keepTurnRows);

/** The turns to ask the server for: the cut ones among `turnIds`, and any the
 *  chat came in on, since one with nothing left in the feed has no row to see. */
export function turnsToFetch(input: {
  readonly turnIds: ReadonlyArray<TurnId>;
  readonly cutTurnIds: ReadonlySet<TurnId>;
  readonly seen: SeenTurns;
}): ReadonlyArray<Pick<SeenTurn, "turnId" | "since">> {
  const { cutTurnIds, seen, turnIds } = input;
  const seenTurnIds = new Set(seen.turns.map((turn) => turn.turnId));
  return [
    ...turnIds
      .filter((turnId) => cutTurnIds.has(turnId) && !seenTurnIds.has(turnId))
      .map((turnId) => ({ turnId, since: null })),
    ...seen.turns
      .filter((turn) => turn.since !== null)
      .map(({ turnId, since }) => ({ turnId, since })),
  ];
}

const deriveSeenSteps = keyedMemo(
  (rows: Rows, earlier: Rows, activeTurnId: TurnId | null): ReadonlyArray<WorkLogEntry> =>
    deriveWorkLogEntries(
      [...new Map([...earlier, ...rows].map((row) => [row.id, row] as const)).values()],
      activeTurnId,
    ),
);

/** The steps of each turn the live feed cut, and the cut turns whose steps are
 *  not all here yet. */
export function readCutTurns(input: {
  readonly cutTurnIds: ReadonlySet<TurnId>;
  readonly seen: SeenTurns;
  readonly fetched: FetchedTurns;
  readonly live: ReadonlyArray<WorkLogEntry>;
  readonly activeTurnId: TurnId | null;
}): { readonly history: TurnStepHistory; readonly incompleteTurnIds: ReadonlySet<TurnId> } {
  const { activeTurnId, cutTurnIds, fetched, live, seen } = input;
  const history = new Map<TurnId, ReadonlyArray<WorkLogEntry>>();
  const incompleteTurnIds = new Set<TurnId>();
  const seenTurnIds = new Set(seen.turns.map((turn) => turn.turnId));
  for (const turnId of cutTurnIds) {
    if (seenTurnIds.has(turnId)) continue;
    const turn = fetched.get(turnId);
    if (turn) history.set(turnId, turn.entries);
    else incompleteTurnIds.add(turnId);
  }
  for (const { turnId, since, stepRows, dropped } of seen.turns) {
    if (since === null && !dropped) continue;
    const earlier = since === null ? NO_ROWS : fetched.get(turnId)?.rows;
    if (earlier === undefined) {
      incompleteTurnIds.add(turnId);
      continue;
    }
    const running = turnId === activeTurnId ? turnId : null;
    const liveById = new Map(live.map((entry) => [entry.id, entry] as const));
    history.set(
      turnId,
      // Its output streams in without the turn being worked out again.
      deriveSeenSteps(stepRows, earlier, running).map((entry) =>
        entry.executionState === "running" ? (liveById.get(entry.id) ?? entry) : entry,
      ),
    );
  }
  return { history: history.size === 0 ? EMPTY_HISTORY : history, incompleteTurnIds };
}

export function turnStepsQueryOptions(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  /** Where the chat came in on a running turn (SeenTurn.since). */
  readonly since: number | null;
}) {
  return queryOptions({
    queryKey: [
      "orchestration",
      "turn-steps",
      input.environmentId,
      input.threadId,
      input.turnId,
      input.since,
    ] as const,
    // Of a finished turn only the worked-out steps are kept: its raw rows can
    // run to tens of megabytes of tool output the steps never show.
    queryFn: async (): Promise<FetchedTurn> => {
      const { activities, sharedPayloadValues } = await ensureEnvironmentApi(
        input.environmentId,
      ).orchestration.getTurnActivities({
        threadId: input.threadId,
        turnId: input.turnId,
        acceptsPayloadRefs: true,
        acceptsStoredPictures: true,
      });
      const rows = sharedPayloadValues ? restoreSharedPayloadValues(activities) : activities;
      return input.since === null
        ? { turnId: input.turnId, entries: deriveWorkLogEntries(rows, null), rows: NO_ROWS }
        : { turnId: input.turnId, entries: NO_ENTRIES, rows };
    },
    staleTime: Infinity,
    retry: 1,
  });
}

function combineFetchedTurns(
  results: ReadonlyArray<{ readonly data?: FetchedTurn | undefined }>,
): FetchedTurns {
  if (!results.some((result) => result.data !== undefined)) {
    return NO_FETCHED_TURNS;
  }
  const fetched = new Map<TurnId, FetchedTurn>();
  for (const result of results) {
    if (result.data) {
      fetched.set(result.data.turnId, result.data);
    }
  }
  return fetched;
}

/** What the server told about `turns`, by turn; turns still loading are absent. */
export function useFetchedTurns(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly turns: ReturnType<typeof turnsToFetch>;
}): FetchedTurns {
  const { environmentId, threadId } = input;
  return useQueries({
    queries:
      threadId === null
        ? []
        : input.turns.map((turn) => turnStepsQueryOptions({ environmentId, threadId, ...turn })),
    combine: combineFetchedTurns,
  });
}

/**
 * The timeline's steps: a cut turn known whole is told from `history`, and
 * everything else from the live feed.
 */
export function mergeTurnStepHistory(
  live: WorkLogEntry[],
  history: TurnStepHistory,
): WorkLogEntry[] {
  if (history.size === 0) {
    return live;
  }
  return [
    ...[...history.values()].flat(),
    ...live.filter((entry) => !entry.turnId || !history.has(entry.turnId)),
  ];
}
