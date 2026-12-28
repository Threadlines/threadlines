/**
 * The Feed: an agent's work on one turn as it reads in the chat.
 *
 *   ✳ Opus 5.6 · High                         5 updates ›
 *     ▂▂▃▅  ▂▃▅▅▅  ▃▃▂                        ← a bar per step, grouped by update
 *     ▏4 files ›  ▏1 step failed ›  ▏Last checks passed
 *     The typecheck passes, so I'm moving on…  ← the last two updates, short
 *     Ran 3 commands · edited 2 files    41s ›
 *     Phone looks right too. I'll take the…    ← the one it is on, in full
 *     ◉ Read ChecksDialog.tsx                  ← and its newest steps
 *     ··· Running the tests
 *
 * An update is a note and the steps after it, or the steps before the first
 * note. One shortens when the next one's first step lands, never when words
 * do: those can be the answer, and nothing above an answer moves. The user's
 * next message folds the updates away, which leaves the bars, the words, what
 * the agent said last, and everything the reader was meant to see or act on.
 */
import type {
  MessageAgentModel,
  MessageId,
  SideTurnId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";

import { roomAgentKey, roomTurnOwners } from "../../rooms";
import type { WorkLogEntry } from "../../session-logic";
import type { ChatMessage, TurnDiffSummary } from "../../types";
import { approvalStandstills, threadlinesRoomToolOf } from "./activitySteps";
import { feedStep, isRestartStop, stepLandedAt } from "./feedSteps";
import { feedPartId, foldsAsProgressNote, type FeedList, type FeedView } from "./feedView";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import { isSideRow, sideLive, type SideAnswerView } from "./sideAnswers";
import { isAgentRow, isAnswerPanel, rowTurnId, userWrote } from "./timelineRowKinds";
import { isAgentError, type ModelChanges } from "./turnAttempts";

/** How many updates stay in short form above the one the agent is on. */
const SHORT_UPDATES = 2;
/** How many of its newest steps the update the agent is on lists. */
const TAIL_STEPS = 3;
/** How many steps each update adds under a reader who holds the chat. The rest
 *  wait behind one line. */
const HELD_STEPS = 3;

/** The group of bars an update or another agent's review draws. */
export interface FeedGroup {
  /** The update's id, or the side turn of a review. */
  readonly id: string;
  readonly entries: ReadonlyArray<WorkLogEntry>;
  /** Set when another agent did it, at the Feed's agent's request. */
  readonly review: SideAnswerView | null;
}

/** A Feed's own row: who works, the bars, the words, and the list one of them opened. */
export interface FeedRowData {
  readonly turnId: TurnId | null;
  readonly participantId: ThreadParticipantId | null;
  /** How the agent was when it first wrote here (AgentLine.asWritten). */
  readonly asWritten: MessageAgentModel | null;
  readonly groups: ReadonlyArray<FeedGroup>;
  /** Every note of the Feed, in the chat or not. */
  readonly noteIds: ReadonlyArray<MessageId>;
  /** What it asked other agents, out of the chat since they answered and it
   *  went on. */
  readonly foldedAskIds: ReadonlyArray<MessageId>;
  /** Every update but the words it ended on. */
  readonly updateCount: number;
  /** The agent is still on it. */
  readonly live: boolean;
  /** The agent stopped here, and nobody has written since. */
  readonly endsChat: boolean;
  /** The group whose step runs right now; null while the agent writes or waits. */
  readonly runningGroupId: string | null;
  /** Older steps of the turn are still on their way, so bars and words wait. */
  readonly incomplete: boolean;
  /** The turn's checkpoint, once it is in. */
  readonly diff: TurnDiffSummary | undefined;
  /** No other Feed has steps of its turn, so all the files in `diff` are its. */
  readonly wholeTurn: boolean;
  /** Every update is listed, in full. */
  readonly open: boolean;
  /** The last row of that list. */
  readonly listEndId: string | null;
  /** The part the reader opened: an update's id, or a list of the words. */
  readonly part: string | null;
}

/** One update away from its note: shortened to two lines and what came of it,
 *  or, when open, what came of it and every step. */
export interface FeedUpdateRowData {
  readonly turnId: TurnId | null;
  readonly participantId: ThreadParticipantId | null;
  /** The note it is, or the steps before the first one. */
  readonly updateId: string;
  /** What opening and closing it is remembered by (feedPartId). */
  readonly partId: string;
  /** Null under its own note, and for steps that came before any. */
  readonly note: ChatMessage | null;
  readonly entries: ReadonlyArray<WorkLogEntry>;
  /** From its note, or its first step, to the next note, without the wait for
   *  agents it asked and for the user's approval. */
  readonly durationMs: number | null;
  readonly open: boolean;
  /** What is above it: another update, its Feed's words, or its own note. */
  readonly under: "update" | "words" | "note";
}

/** On a `work` row: only some of the update's steps (feedTailSteps). */
export interface FeedTail {
  /** When the reader took hold of the chat (FeedView.heldAt). */
  readonly heldAt: string | null;
  /** The reader opened the line the steps past those wait behind. */
  readonly open: boolean;
}

type MessageRow = Extract<MessagesTimelineRow, { kind: "message" }>;
type WorkRow = Extract<MessagesTimelineRow, { kind: "work" }>;

interface Stretch {
  readonly id: string;
  turnId: TurnId | null;
  /** Undefined until a message says whose it is. */
  participantId: ThreadParticipantId | null | undefined;
  readonly first: number;
  last: number;
  /** How often the agent's model had changed by then. */
  readonly modelChanges: number;
  /** The user has written since. */
  over: boolean;
  /** Its last message carries the turn's footer: only more of the same turn
   *  goes on under it. */
  ended: boolean;
}

interface Update {
  readonly id: string;
  readonly note: MessageRow | null;
  readonly entries: WorkLogEntry[];
  /** The last row its steps were on. */
  stepsAt: number | null;
  readonly reviews: SideAnswerView[];
}

export interface FeedContext {
  readonly isWorking: boolean;
  /** The agent has stopped for the user, or for another agent. */
  readonly waits: boolean;
  readonly sideAnswers: ReadonlyArray<SideAnswerView>;
  /** Turns whose older steps are not here yet. */
  readonly incompleteTurnIds: ReadonlySet<TurnId> | undefined;
  /** Whose a stretch is that no message names yet. */
  readonly workingParticipantId: ThreadParticipantId | null;
  readonly modelChanges: ModelChanges;
}

/** Puts each agent's turn under a Feed. Rows other agents, pages and cards
 *  take stay where they are among its updates. */
export function placeFeeds(
  rows: MessagesTimelineRow[],
  view: FeedView,
  context: FeedContext,
): MessagesTimelineRow[] {
  const stretches = findStretches(rows, view.heldAt, context.modelChanges);
  if (stretches.length === 0) return rows;
  const views = new Map(context.sideAnswers.map((side) => [side.sideTurnId, side] as const));
  // Finished answers in the chat, as far as a reader who holds it has seen.
  const answered = new Set(
    rows.flatMap((row) =>
      row.kind === "review-arrival" &&
      !sideLive(row.view) &&
      (view.heldAt === null || row.createdAt <= view.heldAt)
        ? [row.view.sideTurnId]
        : [],
    ),
  );
  const owners = roomTurnOwners(
    rows.flatMap((row) => (row.kind === "message" ? [row.message] : [])),
  );
  // A message or an answer you send mid-turn starts another Feed of the same turn. The
  // checkpoint is the whole turn's, so each then lists its own files.
  const feedsOf = new Map<TurnId, number>();
  const diffs = new Map<TurnId, TurnDiffSummary>();
  for (const { turnId } of stretches) {
    if (turnId !== null) feedsOf.set(turnId, (feedsOf.get(turnId) ?? 0) + 1);
  }
  for (const row of rows) {
    if (row.kind === "message" && !isSideRow(row) && row.assistantTurnDiffSummary !== undefined) {
      diffs.set(row.assistantTurnDiffSummary.turnId, row.assistantTurnDiffSummary);
    }
  }
  // Answered in a later turn, a review is still the work of the one that asked.
  const reviewed = new Set<SideTurnId>();
  const result: MessagesTimelineRow[] = [];
  let next = 0;
  for (const stretch of stretches) {
    while (next < stretch.first) result.push(rows[next++]!);
    const live =
      context.isWorking &&
      !stretch.over &&
      !stretch.ended &&
      stretch === stretches.at(-1) &&
      !rows.slice(stretch.last + 1).some(endsStretch);
    const participantId =
      stretch.participantId !== undefined
        ? stretch.participantId
        : stretch.turnId !== null && owners.has(stretch.turnId)
          ? (owners.get(stretch.turnId) ?? null)
          : context.workingParticipantId;
    result.push(
      ...placeFeed(rows, stretch, {
        live,
        endsChat: !context.isWorking && !stretch.over && stretch === stretches.at(-1),
        participantId,
        view,
        context,
        updates: readUpdates(rows, stretch, participantId, views, reviewed),
        answered,
        diff: stretch.turnId === null ? undefined : diffs.get(stretch.turnId),
        wholeTurn: stretch.turnId === null || feedsOf.get(stretch.turnId) === 1,
      }),
    );
    next = stretch.last + 1;
  }
  while (next < rows.length) result.push(rows[next++]!);
  return result;
}

function endsStretch(row: MessagesTimelineRow): boolean {
  if (isSideRow(row)) return false;
  return (
    row.kind === "fork-context" ||
    row.kind === "moved-in" ||
    (row.kind === "message" && (userWrote(row.message) || row.message.fromAgent !== undefined))
  );
}

/** One agent's rows of one turn, between two messages to it. Unlike its line
 *  (placeAgentLines), a turn that wakes up after an answer starts a new one. */
function findStretches(
  rows: ReadonlyArray<MessagesTimelineRow>,
  heldAt: string | null,
  modelChanges: ModelChanges,
): Stretch[] {
  const stretches: Stretch[] = [];
  let open: Stretch | null = null;
  /** Where the first Feed the user's next message ends is in `stretches`. */
  let exchange = 0;
  let boundary = "start";
  let inExchange = 0;
  /** An agent's first act can be asking another one, which is a row before
   *  any of its own. */
  let askedFrom: {
    readonly index: number;
    readonly participantId: ThreadParticipantId | null;
  } | null = null;
  rows.forEach((row, index) => {
    if (isSideRow(row)) {
      const asker = askerOf(row);
      if (asker === undefined) return;
      // An answer can come in much later, once another agent has the turn.
      if (inExchange === 0 && row.kind !== "review-arrival") {
        askedFrom ??= { index, participantId: asker };
      }
      // Its work goes on in the agent it asked, before its own next step.
      if (open !== null && !open.ended && (open.participantId ?? asker) === asker) {
        open.last = index;
      }
      return;
    }
    if (endsStretch(row)) {
      open = null;
      boundary = row.id;
      inExchange = 0;
      askedFrom = null;
      if (row.kind === "message" && userWrote(row.message)) {
        // Sent from another device while this reader holds the chat, it waits.
        if (heldAt === null || row.message.createdAt <= heldAt) {
          for (; exchange < stretches.length; exchange += 1) stretches[exchange]!.over = true;
        }
      }
      return;
    }
    if (row.kind === "working" || (!isAgentRow(row) && !isAnswerPanel(row))) return;
    const turnId = rowTurnId(row);
    const participantId = writtenBy(row);
    const changes = modelChanges(row.createdAt);
    let current: Stretch | null = open;
    if (
      current === null ||
      current.modelChanges !== changes ||
      (current.ended && (turnId === null || turnId !== current.turnId)) ||
      (turnId !== null && current.turnId !== null && turnId !== current.turnId) ||
      (participantId !== undefined &&
        current.participantId !== undefined &&
        participantId !== current.participantId)
    ) {
      inExchange += 1;
      current = {
        // By place, since a turn's first steps can come before its id does.
        id: `feed:${boundary}:${inExchange}`,
        turnId,
        participantId,
        first:
          inExchange === 1 &&
          askedFrom !== null &&
          (participantId ?? askedFrom.participantId) === askedFrom.participantId
            ? askedFrom.index
            : index,
        last: index,
        modelChanges: changes,
        over: false,
        ended: false,
      };
      stretches.push(current);
    }
    current.turnId ??= turnId;
    if (current.participantId === undefined) current.participantId = participantId;
    current.last = index;
    current.ended ||= row.kind === "message" && row.turnSummary !== null;
    open = current;
  });
  return stretches;
}

/** The agent that asked for what a side row shows; undefined when none did. */
function askerOf(row: MessagesTimelineRow): ThreadParticipantId | null | undefined {
  const asker =
    row.kind === "review-group"
      ? row.members[0]!.view.askedBy
      : row.kind === "review-arrival"
        ? row.view.askedBy
        : row.kind === "message" && row.message.role === "user"
          ? row.message.fromAgent
          : null;
  return asker == null ? undefined : (asker.participantId ?? null);
}

/** The agent a row names as its own; undefined when it names none. */
function writtenBy(row: MessagesTimelineRow): ThreadParticipantId | null | undefined {
  switch (row.kind) {
    case "message":
      return row.message.participantId ?? null;
    case "page":
      return row.page.participantId;
    case "command-request":
      return row.request.participantId;
    default:
      return undefined;
  }
}

function readUpdates(
  rows: ReadonlyArray<MessagesTimelineRow>,
  stretch: Stretch,
  participantId: ThreadParticipantId | null,
  views: ReadonlyMap<SideTurnId, SideAnswerView>,
  reviewed: Set<SideTurnId>,
): Update[] {
  const updates: Update[] = [];
  const current = (): Update => {
    if (updates.length === 0) {
      updates.push({ id: "steps", note: null, entries: [], stepsAt: null, reviews: [] });
    }
    return updates.at(-1)!;
  };
  for (let index = stretch.first; index <= stretch.last; index += 1) {
    const row = rows[index]!;
    if (isSideRow(row)) {
      for (const sideTurnId of sideTurnsOf(row)) {
        const side = views.get(sideTurnId);
        // Only what this agent asked for: your own question is not its work.
        if (
          side === undefined ||
          side.askedBy === null ||
          (side.askedBy.participantId ?? null) !== participantId ||
          reviewed.has(sideTurnId)
        ) {
          continue;
        }
        reviewed.add(sideTurnId);
        current().reviews.push(side);
      }
    } else if (row.kind === "work") {
      const update = current();
      update.entries.push(...row.groupedEntries);
      // The checkpoint's file list is no step, so it moves none of them.
      if (update.stepsAt === null || row.groupedEntries.some((entry) => feedStep(entry) !== null)) {
        update.stepsAt = index;
      }
    } else if (row.kind === "message" && hasWords(row.message)) {
      updates.push({ id: row.message.id, note: row, entries: [], stepsAt: null, reviews: [] });
    }
  }
  return updates.filter(
    ({ note, entries, reviews }) =>
      note !== null || reviews.length > 0 || entries.some((entry) => feedStep(entry) !== null),
  );
}

/** One with no words yet has not arrived. */
function hasWords(message: ChatMessage): boolean {
  return message.role === "assistant" && message.text.trim().length > 0;
}

function sideTurnsOf(row: MessagesTimelineRow): ReadonlyArray<SideTurnId> {
  switch (row.kind) {
    case "review-group":
      return row.members.map(({ view }) => view.sideTurnId);
    case "review-arrival":
      return [row.view.sideTurnId];
    case "side-status":
      return [row.sideTurnId];
    case "message":
      return row.message.sideTurnId === undefined ? [] : [row.message.sideTurnId];
    default:
      return [];
  }
}

function placeFeed(
  rows: ReadonlyArray<MessagesTimelineRow>,
  stretch: Stretch,
  {
    live,
    endsChat,
    participantId,
    view,
    context,
    updates,
    answered,
    diff,
    wholeTurn,
  }: {
    readonly live: boolean;
    readonly endsChat: boolean;
    readonly participantId: ThreadParticipantId | null;
    readonly view: FeedView;
    readonly context: FeedContext;
    readonly updates: ReadonlyArray<Update>;
    readonly answered: ReadonlySet<SideTurnId>;
    readonly diff: TurnDiffSummary | undefined;
    readonly wholeTurn: boolean;
  },
): ReadonlyArray<MessagesTimelineRow> {
  const own = rows.slice(stretch.first, stretch.last + 1);
  const { id, over } = stretch;
  const worked = updates.map(({ entries }) => entries.some((entry) => feedStep(entry) !== null));
  const lastWorked = worked.lastIndexOf(true);
  const lastNote = updates.findLastIndex(({ note }) => note !== null);
  // Words with no steps read as they are. Once the user writes back, the ones
  // before the last fold, and need the Feed to be found again.
  const folds = over && updates.some((update, index) => index !== lastNote && !isPinned(update));
  // A restart's line leaves the steps it came with, which can fold.
  const restarted = updates.some(({ entries }) => entries.some(isRestartStop));
  if (lastWorked < 0 && !folds && !restarted) return own;

  const before = (at: string) => view.heldAt === null || at <= view.heldAt;
  // The update the agent is on: the last one with a step to it.
  const current = Math.max(
    0,
    updates.findLastIndex(({ entries }) =>
      entries.some((entry) => feedStep(entry) !== null && before(entry.createdAt)),
    ),
  );
  const { turnId } = stretch;
  const listed = view.opened.has(id);
  const part = openedPart(view, id);
  const incomplete = turnId !== null && context.incompleteTurnIds?.has(turnId) === true;

  const placed: MessagesTimelineRow[] = [];
  const divided = () => placed.at(-1)?.kind !== "feed";
  const updateRow = (
    index: number,
    row: Pick<FeedUpdateRowData, "note" | "open">,
  ): MessagesTimelineRow => {
    const update = updates[index]!;
    return {
      padTop: false,
      kind: "feed-update",
      id: `feed-update:${id}/${update.id}`,
      createdAt: update.note?.createdAt ?? update.entries[0]?.createdAt ?? own[0]!.createdAt!,
      turnId,
      participantId,
      updateId: update.id,
      partId: feedPartId(id, update.id),
      entries: update.entries,
      durationMs: durationOf(update, updates[index + 1]),
      under: row.note === null && update.note !== null ? "note" : divided() ? "update" : "words",
      ...row,
    };
  };
  const noteRow = (row: MessageRow): MessageRow => ({
    ...row,
    // Its files and checks are in the words above.
    ...(row.turnSummary !== null && lastWorked >= 0 && !incomplete ? { underFeed: true } : {}),
  });
  /** What each update shows where it stands. */
  const shapeOf = (index: number) => {
    const update = updates[index]!;
    const steps = worked[index]!;
    const pinned = isPinned(update);
    const inWindow = !over && index >= current - SHORT_UPDATES;
    if (!listed && !inWindow) {
      const stays = pinned || (over && index === lastNote);
      return { note: stays ? "full" : "hidden", steps: "none", inPlace: false } as const;
    }
    const opened = part === update.id;
    // A step that stays in the chat says for itself what came of it.
    const hasResult = update.entries.some(
      (entry) => feedStep(entry) !== null && !staysInChat(entry),
    );
    const shortens = update.note !== null && !pinned && index < current;
    const note = shortens && !listed && !opened ? "short" : "full";
    // Past the one the reader has hold of, each keeps its steps too: one of
    // them can be what they opened since.
    const onIt = !over && index >= current;
    return {
      note,
      steps:
        !steps || note === "short"
          ? "none"
          : opened
            ? "open"
            : onIt
              ? "tail"
              : hasResult
                ? "result"
                : "none",
      inPlace: true,
    } as const;
  };

  const foldedAskIds: MessageId[] = [];
  const feed: MessagesTimelineRow = {
    padTop: false,
    kind: "feed",
    id,
    createdAt: own[0]!.createdAt!,
    turnId,
    participantId,
    asWritten: firstStamp(updates),
    groups: updates.flatMap((update, index) => [
      ...(worked[index] ? [{ id: update.id, entries: update.entries, review: null }] : []),
      ...update.reviews.map((review) => ({
        id: review.sideTurnId as string,
        entries: review.steps,
        review,
      })),
    ]),
    noteIds: updates.flatMap(({ note }) => (note === null ? [] : [note.message.id])),
    foldedAskIds,
    // Every one it can fold. The last words stay unless steps came after them.
    updateCount:
      lastNote === updates.length - 1 && !worked[lastNote] ? updates.length - 1 : updates.length,
    live,
    endsChat,
    runningGroupId:
      live && !context.waits && lastWorked >= 0 && lastWorked === updates.length - 1
        ? updates[lastWorked]!.id
        : null,
    incomplete,
    diff,
    wholeTurn,
    open: listed,
    listEndId: null,
    part,
  };
  placed.push(feed);

  // An opened update that has left the window opens under the words.
  const openIndex = updates.findIndex((update) => update.id === part);
  if (openIndex >= 0 && !shapeOf(openIndex).inPlace) {
    const update = updates[openIndex]!;
    const drawnBelow = shapeOf(openIndex).note === "full";
    if (update.note !== null && !drawnBelow) placed.push(noteRow(update.note));
    placed.push(
      updateRow(openIndex, {
        note: drawnBelow ? update.note!.message : null,
        open: true,
      }),
    );
  }

  /** What `row` asked, once its update has shortened with the answers in. */
  const foldedAsk = (row: MessagesTimelineRow): MessageId | null => {
    const sides = row.kind === "review-group" || row.kind === "message" ? sideTurnsOf(row) : [];
    const asker = updates.findIndex(({ reviews }) =>
      reviews.some((side) => sides.includes(side.sideTurnId)),
    );
    if (asker < 0 || (!over && asker >= current)) return null;
    if (!sides.every((side) => answered.has(side))) return null;
    const messageId =
      row.kind === "review-group"
        ? row.members[0]!.view.question.id
        : row.kind === "message" && row.message.role === "user"
          ? row.message.id
          : null;
    return listed || part === messageId || part === updates[asker]!.id ? null : messageId;
  };

  let listEnd = placed.length - 1;
  let index = updates[0]?.note === null ? 0 : -1;
  const putSteps = (at: number, steps: "open" | "result") =>
    placed.push(updateRow(at, { note: null, open: steps === "open" }));
  if (index === 0) {
    const { steps, inPlace } = shapeOf(0);
    if (inPlace && (steps === "open" || steps === "result")) putSteps(0, steps);
  }
  for (let at = stretch.first; at <= stretch.last; at += 1) {
    const row = rows[at]!;
    if (row.kind === "message" && !isSideRow(row) && hasWords(row.message)) {
      index += 1;
      const { note, steps } = shapeOf(index);
      // What the agent made opens its answer, under the list and with no line
      // between the two.
      const opensWithPanel = row.turnSummary !== null && isAnswerPanel(placed.at(-1)!);
      if (index === lastNote) {
        listEnd = placed.findLastIndex((above) => !opensWithPanel || !isAnswerPanel(above));
      }
      if (note === "short") {
        placed.push(updateRow(index, { note: row.message, open: false }));
      } else if (note === "full") {
        const splits =
          listed || (!over && index <= current) || placed.at(-1)?.kind === "feed-update";
        placed.push({
          ...noteRow(row),
          ...(splits && !opensWithPanel && divided() ? { divided: true } : {}),
        });
      }
      if (steps === "open" || steps === "result") putSteps(index, steps);
      continue;
    }
    if (row.kind !== "work" || isSideRow(row)) {
      const ask = foldedAsk(row);
      if (ask === null) placed.push(row);
      else foldedAskIds.push(ask);
      continue;
    }
    const kept = keptRow(row);
    const update = updates[index];
    if (update?.stepsAt !== at || shapeOf(index).steps !== "tail") {
      if (kept !== null) placed.push(kept);
      continue;
    }
    const entries = update.entries.filter((entry) => !staysInChat(entry));
    // An error after the newest step is what came next, so it stands under them.
    const lastStep = row.groupedEntries.findLastIndex(
      (entry) => hasEnded(entry) && !staysInChat(entry),
    );
    const under = entries.some(hasEnded)
      ? row.groupedEntries.slice(lastStep + 1).filter(isAgentError)
      : [];
    const above =
      under.length === 0
        ? kept
        : keptRow({
            ...row,
            groupedEntries: row.groupedEntries.filter((entry) => !under.includes(entry)),
          });
    if (above !== null) placed.push(above);
    const stepsId = `feed-steps:${id}/${update.id}`;
    placed.push({
      ...row,
      id: stepsId,
      groupedEntries: entries,
      agentAnchorEntries: [],
      trackerTurnIds: [],
      trackerAgentSpawnIds: [],
      folded: false,
      feedTail: { heldAt: view.heldAt, open: view.opened.has(stepsId) },
    });
    if (under.length > 0) {
      placed.push({
        ...row,
        id: above === null ? row.id : `${row.id}/after`,
        createdAt: under[0]!.createdAt,
        groupedEntries: under,
        agentAnchorEntries: [],
        trackerTurnIds: [],
        trackerAgentSpawnIds: [],
        folded: false,
        kept: true,
      });
    }
  }
  if (listed) placed[0] = { ...feed, listEndId: placed[Math.max(0, listEnd)]!.id };
  return placed;
}

function durationOf({ note, entries, reviews }: Update, next: Update | undefined): number | null {
  const start = Date.parse(note?.message.createdAt ?? entries[0]?.createdAt ?? "");
  const ends = next?.note
    ? [Date.parse(next.note.message.createdAt)]
    : entries.filter(hasEnded).map((entry) => Date.parse(stepLandedAt(entry)));
  const answered = reviews.flatMap((side) =>
    side.endedAt === undefined
      ? []
      : [{ from: Date.parse(side.question.createdAt), to: Date.parse(side.endedAt) }],
  );
  // With no agent asked, this span is empty and overlaps nothing.
  const askedAt = Math.min(...answered.map(({ from }) => from));
  const answeredAt = Math.max(...answered.map(({ to }) => to));
  const forAgents = Math.max(0, answeredAt - askedAt);
  const forUser = approvalStandstills(entries).reduce(
    (ms, [from, to]) =>
      ms + (to - from) - Math.max(0, Math.min(to, answeredAt) - Math.max(from, askedAt)),
    0,
  );
  const spent = Math.max(...ends) - start - forAgents - forUser;
  return ends.length > 0 && spent > 0 ? spent : null;
}

/** Whether a note stays in the chat in full, whatever comes after it: one
 *  that shows something, what an agent said before it waited for you, and one
 *  it is still writing. */
function isPinned(update: Update): boolean {
  return (
    update.note !== null &&
    (update.note.assistantTurnDiffSummary !== undefined ||
      (update.note.message.streaming && update.entries.length === 0) ||
      !foldsAsProgressNote(update.note.message.text) ||
      update.entries.some(waitedForReader))
  );
}

function openedPart(view: FeedView, feedId: string): string | null {
  const prefix = feedPartId(feedId, "");
  for (const opened of view.opened) {
    if (opened.startsWith(prefix)) return opened.slice(prefix.length);
  }
  return null;
}

const FEED_LISTS: ReadonlySet<string> = new Set<FeedList>(["files", "failed", "warnings"]);

export function isFeedList(part: string | null): part is FeedList {
  return part !== null && FEED_LISTS.has(part);
}

function firstStamp(updates: ReadonlyArray<Update>): MessageAgentModel | null {
  for (const { note } of updates) {
    const stamp = note?.message.agentModels?.[roomAgentKey(note.message.participantId)];
    if (stamp) return stamp;
  }
  return null;
}

/**
 * The steps the update the agent is on lists. While the reader holds the chat,
 * the ones they saw stay, and the ones to land since go under them in that
 * order: the first few listed, the rest `behind` one line. A slow step that
 * started earlier must not move what they read, or get lost.
 */
export function feedTailSteps(
  entries: ReadonlyArray<WorkLogEntry>,
  { heldAt }: Pick<FeedTail, "heldAt">,
): {
  readonly listed: ReadonlyArray<WorkLogEntry>;
  readonly behind: ReadonlyArray<WorkLogEntry>;
  /** Whose pictures stand above the steps. Any other step has its own under
   *  its line, since a picture above would move the lines. */
  readonly pictured: ReadonlyArray<WorkLogEntry>;
} {
  const ended = entries.filter(hasEnded);
  if (heldAt === null) return { listed: ended.slice(-TAIL_STEPS), behind: [], pictured: entries };
  const seen = (entry: WorkLogEntry) => drawnAt(entry) <= heldAt;
  const since = ended
    .filter((entry) => !seen(entry))
    .toSorted((a, b) => (drawnAt(a) < drawnAt(b) ? -1 : drawnAt(a) > drawnAt(b) ? 1 : 0));
  return {
    listed: [...ended.filter(seen).slice(-TAIL_STEPS), ...since.slice(0, HELD_STEPS)],
    behind: since.slice(HELD_STEPS),
    pictured: entries.filter(seen),
  };
}

/** When a step got its line. A command that goes on in the background has one
 *  long before it ends. */
function drawnAt(entry: WorkLogEntry): string {
  return entry.backgroundedAt ?? stepLandedAt(entry);
}

function hasEnded(entry: WorkLogEntry): boolean {
  return feedStep(entry)?.running === false;
}

/** The part of a group of steps that never leaves the chat, as a group of its
 *  own: what waits for you or waited, threads and schedules the agent made,
 *  errors of its own, and the agents a turn without an answer ran. */
function keptRow(row: WorkRow): WorkRow | null {
  const groupedEntries = row.groupedEntries.filter(staysInChat);
  const tracks = row.trackerTurnIds.length > 0 || row.trackerAgentSpawnIds.length > 0;
  if (groupedEntries.length === 0 && !(tracks && !row.inActiveExchange)) return null;
  return { ...row, groupedEntries, folded: false, kept: true };
}

function staysInChat(entry: WorkLogEntry): boolean {
  return waitedForReader(entry) || isAgentError(entry) || isRecordedCall(entry);
}

/** Whether a step stopped for the reader: a question, or a sign-in. */
function waitedForReader(entry: WorkLogEntry): boolean {
  return (
    entry.authReconnect !== undefined ||
    entry.mcpAuthReconnect !== undefined ||
    entry.activityKind === "user-input.requested" ||
    feedStep(entry)?.icon === "question"
  );
}

/** A finished call that leaves a record of its own (StartedThreadsRecord,
 *  ScheduleCallRecordLine). */
export function isRecordedCall(entry: WorkLogEntry): boolean {
  if (entry.executionState === "running") return false;
  const tool = threadlinesRoomToolOf(entry);
  return tool === "thread_start" || tool === "schedule_create" || tool === "schedule_update";
}
