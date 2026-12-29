import { estimateWorkflowRunCardHeight } from "./workflowRunView";
import { estimateAgentPageRowHeight } from "./agentPageRow.logic";
import { MCP_APP_CARD_ESTIMATED_PX } from "./mcpAppClient";
import { nextCheckBack } from "./checkBacks";
import {
  formatAwaitedTasks,
  formatSoleAwaitedWorkflow,
  type ModelFallbackState,
  type ForkContextEntry,
  type McpAppEntry,
  type MovedInEntry,
  type SubagentResultEntry,
  type TimelineEntry,
  type WorkLogEntry,
} from "../../session-logic";
import { isChatReadAnswerMessage } from "@threadlines/shared/chatReads";
import { isUserWrittenMessage } from "@threadlines/shared/roomAgentRequests";
import { compareTranscriptPosition } from "@threadlines/shared/transcriptOrder";
import { isTurnAside } from "@threadlines/shared/transcriptRevert";
import {
  foldedQuestion,
  questionAnswerText,
  type QuestionReply,
  questionReplyOpens,
} from "../../questionReply";
import { type ChatMessage, type ProposedPlan, type TurnDiffSummary } from "../../types";
import { type RoomAgentNames, roomAgentKey, roomTurnOwners } from "../../rooms";
import {
  type OrchestrationAgentPage,
  type OrchestrationAgentRequest,
  type OrchestrationCommandRequest,
  type MessageAgentModel,
  type MessageId,
  type OrchestrationAwaitedBackgroundTask,
  type OrchestrationCheckBack,
  type SideTurnId,
  type ThreadParticipantId,
  type TurnId,
  type OrchestrationWorkflowRun,
  type ProjectNoteSuggestion,
} from "@threadlines/contracts";
import { stripCodexInlineVisualizationDirectives } from "../../lib/codexInlineVisualization";
import { threadMemoOfInput } from "../../lib/derivationMemo";
import { shallow } from "zustand/vanilla/shallow";
import { deriveDisplayedUserMessageState } from "../../lib/terminalContext";
import {
  type ActivityStep,
  activityStepFromWorkLogEntry,
  commandCheckResult,
  isSilentWorkLogEntry,
  liveActivityLabel,
  liveThoughtText,
  OPEN_TAIL_LINES,
} from "./activitySteps";
import type { AgentCheck } from "./agentChecks.logic";
import { standingCheckResults, unfinishedCheckRuns, type CheckResult } from "./checkScope";
import {
  breaksWithin,
  isSideRow,
  placeSideExchanges,
  planSideExchanges,
  repeatsReviewRequest,
  sideAnswerAwaitedBy,
  sideExchangeBreaks,
  sideLive,
  type SideAnswerView,
  type SideExchangePlan,
} from "./sideAnswers";
import { checkKindsOfKey } from "./shellCommands";
import { NO_LIVE_AGENT_TRACKER_KEYS, type LiveAgentTrackerKeys } from "./agentsPanel.logic";
import {
  feedTailSteps,
  placeFeeds,
  type FeedGroup,
  type FeedRowData,
  type FeedTail,
  type FeedUpdateRowData,
} from "./feed";
import { sameFeedView, type FeedView } from "./feedView";
import {
  isOwnWork,
  type ModelChanges,
  readCutShortTurns,
  readModelChanges,
  repeatedErrorIds,
} from "./turnAttempts";
import {
  answersWaitingAgent,
  isAgentRow,
  isAnswerPanel,
  rowTurnId,
  startsExchange,
  userWrote,
} from "./timelineRowKinds";
import type { LiveCommandOutput } from "./backgroundRunOutput";
import {
  deriveTimelineRowsShared,
  NO_TIMELINE_ROWS_SHARED,
  type TimelineRowsShared,
} from "./timelineRowsShared";

/** What a finished turn's footer says under its last message. */
export interface TurnSummary {
  /** Time spent working, without the wait before a Retry or a resumed turn. */
  readonly workedMs: number | null;
  readonly editedFileCount: number;
  /** Latest result of each check the turn ran; a rerun replaces a failure. */
  readonly checks: { readonly passed: number; readonly failed: number } | null;
  /** The same checks one by one, without those another agent ran on the side. */
  readonly agentChecks: ReadonlyArray<AgentCheck>;
  /** The turn's agents. The working row carried them while the turn ran, and
   *  the footer takes its place, so they stay at the tail. */
  readonly trackerTurnIds: ReadonlyArray<TurnId>;
  readonly trackerAgentSpawnIds: ReadonlyArray<string>;
}

/**
 * Where a row sits on its agent's line. Each agent's stretch of the chat (its
 * notes and steps, down to its answer or its working line) hangs from its logo
 * and name on one thin line. `start` carries the logo and name with the line
 * running on below; `through` carries the line past, including side exchanges
 * the agent worked through; `end` bends the line into the answer or working
 * line; `single` is a stretch of one row: the logo and name, and no line.
 * A finished answer that opens with a panel (isAnswerPanel: a page, an app, a
 * plan, a command card) bends into it (`end`), and the rest of the answer,
 * more panels and the reply, sits `past` the bend.
 */
export type AgentLinePlacement = "start" | "through" | "end" | "past" | "single";

export interface AgentLine {
  readonly placement: AgentLinePlacement;
  /** Whose words or work the row is: an added agent, or null for the
   *  thread's own. Inside a stretch, a side answer is its answerer's. */
  readonly agent: ThreadParticipantId | null;
  /** The turn the stretch belongs to, from the first of its rows that names
   *  one: the model that ran it names the thread's own agent. Null while none
   *  does (the live turn before the provider names it), and for side answers. */
  readonly turnId: TurnId | null;
  /** The row carries its agent's logo and name: the first row of a stretch,
   *  or of a side answer, or a message one agent wrote to another. */
  readonly heads: boolean;
  /** Another agent's side answer inside this stretch, set in under the
   *  question the stretch's agent or the user asked, on a line of its own
   *  one lane in: the row's place on that line. Null for the stretch's own
   *  rows, whose place is `placement`. */
  readonly nested: AgentLinePlacement | null;
  /** A hand-off's reply whose words are the answer right above it. */
  readonly echoesAnswer: boolean;
  /** The agent as it was when it wrote here (OrchestrationMessage.agentModels),
   *  which its name follows: the first stamp among a stretch's own messages,
   *  a side answer's, or the message's own for one agent writing to another.
   *  Null when nothing it wrote here carries one. */
  readonly asWritten: MessageAgentModel | null;
  /** It came with the chat from another computer, whose accounts are not
   *  this one's: an imported message, or a row above the line a move left. */
  readonly brought?: true | undefined;
}

/** What says who a row's agent is, and which account it ran on. */
export type AgentLineAuthor = Pick<AgentLine, "agent" | "turnId" | "asWritten" | "brought">;

export interface TimelineRowPlacement {
  /** The row's place on its agent's line (see AgentLine). Absent for rows no
   *  agent's stretch holds, such as your messages. */
  readonly agentLine?: AgentLine | undefined;
  /** Room above the row, which is how an answer keeps page space above the
   *  work before it. Decided by what the row is and what sits above it, so a
   *  turn ending moves nothing. */
  readonly padTop: boolean;
}

const UNPLACED: TimelineRowPlacement = { padTop: false };

export type TimelineWorkEntry = Extract<
  MessagesTimelineRow,
  { kind: "work" }
>["groupedEntries"][number];

export type MessagesTimelineRow = TimelineRowPlacement &
  (
    | {
        kind: "work";
        id: string;
        createdAt: string;
        /** A side answer's steps (sideAnswers.ts); absent for the working
         *  agent's own. */
        sideTurnId?: SideTurnId | undefined;
        /** Set on a side answer's steps under its open row: the question. */
        sideDetail?: ChatMessage | undefined;
        groupedEntries: WorkLogEntry[];
        /** Agent lifecycle entries this group swallowed. Never rendered and never
         *  counted, but kept so the group still exists on a turn that did nothing
         *  but delegate: the turn's agent tracker and its duration hang off it. */
        agentAnchorEntries: WorkLogEntry[];
        /** The turns this group shows the agent tracker for. A tracker summarizes
         *  a whole turn, so only the turn's first group carries it; a later group
         *  in the same turn would repeat the same bars and count. Empty means this
         *  group shows no tracker at all. */
        trackerTurnIds: TurnId[];
        /** Spawn call ids the tracker falls back to when the group has no turn to
         *  key on. A background agent keeps streaming after its spawning turn
         *  settles, and that activity arrives turnless — these ids let the tail
         *  group name an agent no turn claims. The selector ignores ids whose
         *  agent carries a turn attribution: that agent's tracker lives with the
         *  spawning turn's group, and repeating it here would double the "Agent
         *  working" row. Only populated when `trackerTurnIds` is empty. */
        trackerAgentSpawnIds: string[];
        isLive: boolean;
        liveStartedAt: string | null;
        /** True while the turn this group belongs to is still working. Groups in
         *  the active exchange keep their live-spine shape (frozen, no accent)
         *  instead of collapsing into a receipt mid-turn — the settle happens
         *  once, when the turn ends. */
        inActiveExchange: boolean;
        /** The agent has written since this stretch, or its exchange is over:
         *  the stretch reads as one line that opens into its steps. */
        folded: boolean;
        /** Set on the steps of the update a Feed's agent is on. */
        feedTail?: FeedTail | undefined;
        /** Steps a Feed never takes out of the chat, so none of them folds. */
        kept?: boolean | undefined;
      }
    | {
        kind: "message";
        id: string;
        createdAt: string;
        message: ChatMessage;
        /** A note from a finished turn that is not its last message: it fades so
         *  the turn's answer reads first. */
        settledNote: boolean;
        /** Set on a finished turn's last message, which carries the turn's footer. */
        turnSummary: TurnSummary | null;
        showAssistantCopyButton: boolean;
        assistantCopyStreaming: boolean;
        assistantTurnInProgress: boolean;
        assistantModelFallback?: ModelFallbackState | undefined;
        assistantTurnDiffSummary?: TurnDiffSummary | undefined;
        revertTurnCount?: number | undefined;
        /** Set on a side answer under its open row: the question. */
        sideDetail?: ChatMessage | undefined;
        /** A side answer to an independent review: the request, for its tag. */
        sideReview?: ChatMessage | undefined;
        /** Your side question, with its link or note in the next row: that row
         *  takes most of the gap under the bubble. */
        noteBelow?: boolean | undefined;
        /** A line above it: another update of its Feed ends there. */
        divided?: boolean | undefined;
        /** Its Feed says what the turn changed and how its checks went, so the
         *  footer does not. */
        underFeed?: boolean | undefined;
      }
    | ({
        kind: "feed";
        id: string;
        createdAt: string;
      } & FeedRowData)
    | ({
        kind: "feed-update";
        id: string;
        createdAt: string;
      } & FeedUpdateRowData)
    | {
        kind: "proposed-plan";
        id: string;
        createdAt: string;
        proposedPlan: ProposedPlan;
      }
    | {
        kind: "subagent-result";
        id: string;
        createdAt: string;
        result: SubagentResultEntry;
      }
    | {
        /** A workflow run, where the call that launched it was (WorkflowRunCard). */
        kind: "workflow-run";
        id: string;
        createdAt: string;
        run: OrchestrationWorkflowRun;
      }
    | {
        /** An MCP app a tool shipped (McpAppCard). */
        kind: "mcp-app";
        id: string;
        createdAt: string;
        app: McpAppEntry;
      }
    | {
        kind: "fork-context";
        id: string;
        createdAt: string;
        forkContext: ForkContextEntry;
      }
    | {
        /** Where a thread that moved here starts being this computer's (MovedInTimelineRow). */
        kind: "moved-in";
        id: string;
        createdAt: string;
        movedIn: MovedInEntry;
      }
    | {
        /** An agent page as one turn left it (AgentPageRow). */
        kind: "page";
        id: string;
        createdAt: string;
        page: OrchestrationAgentPage;
        /** A later turn's version of a page an earlier row shows. */
        updated: boolean;
      }
    | {
        /** A command an agent asked the user to run (CommandRequestRow). */
        kind: "command-request";
        id: string;
        createdAt: string;
        request: OrchestrationCommandRequest;
      }
    | {
        /** A note an agent suggested in this thread, waiting for Keep or
         *  Discard. Read from the
         *  computer's project context, not the thread: it is not an approval
         *  or an activity, and nothing that decides the thread needs the user
         *  sees it. Placed after its turn's content (placeNoteSuggestions). */
        kind: "note-suggestion";
        id: string;
        createdAt: string;
        suggestion: ProjectNoteSuggestion;
      }
    | {
        /** When the thread's agents will come back by themselves, once the
         *  turn has settled (checkBacks.ts). */
        kind: "check-back";
        id: string;
        createdAt: string | null;
        checkBacks: ReadonlyArray<OrchestrationCheckBack>;
      }
    | {
        kind: "working";
        id: string;
        createdAt: string | null;
        label: string;
        /** What the agent is thinking right now, in its own summary's words. */
        thought: string | null;
        /** Foreground commands currently running in the active exchange, in start
         *  order: used for live output preview and per-command silence tracking. */
        commands: ReadonlyArray<LiveCommandOutput>;
        /** Trackers this row took over from turns whose agents still work
         *  (takeLiveAgentTrackers); empty when none do. */
        trackerTurnIds: TurnId[];
        trackerAgentSpawnIds: string[];
      }
    | {
        kind: "review-group";
        id: string;
        createdAt: string;
        members: ReadonlyArray<{
          readonly view: SideAnswerView;
        }>;
      }
    | {
        /** A side exchange's row in the chat: a review that landed, the
         *  answer to your question, or the reply to an agent's question
         *  (sideAnswers.ts). Its steps and answer follow it while it is open. */
        kind: "review-arrival";
        id: string;
        createdAt: string;
        view: SideAnswerView;
        expanded: boolean;
        delivery: ChatMessage | undefined;
      }
    | {
        /** The line under your side question: a link down to its row, or how
         *  it ended without a reply. See sideAnswers.ts. */
        kind: "side-status";
        id: string;
        createdAt: string;
        sideTurnId: SideTurnId;
        participantId: ThreadParticipantId | null;
        question: ChatMessage;
        /** The exchange's row, which `answered-below` links to. */
        rowId: string;
        state: "failed" | "stopped" | "answered-below";
        error: string | null;
      }
  );

export interface StableMessagesTimelineRowsState {
  byId: Map<string, MessagesTimelineRow>;
  result: MessagesTimelineRow[];
  /** What the rows share with every row, kept as stable as the rows. */
  shared: TimelineRowsShared;
}

export const NO_STABLE_TIMELINE_ROWS: StableMessagesTimelineRowsState = {
  byId: new Map(),
  result: [],
  shared: NO_TIMELINE_ROWS_SHARED,
};

export function hasAnswerFooter(row: Extract<MessagesTimelineRow, { kind: "message" }>) {
  return (
    row.turnSummary !== null ||
    (row.sideDetail !== undefined && !row.assistantTurnInProgress && !row.message.streaming)
  );
}

export function resolveAssistantMessageCopyState({
  text,
  showCopyButton,
  streaming,
}: {
  text: string | null;
  showCopyButton: boolean;
  streaming: boolean;
}) {
  const copyText = text === null ? null : stripCodexInlineVisualizationDirectives(text);
  const hasText = copyText !== null && copyText.trim().length > 0;
  return {
    text: hasText ? copyText : null,
    visible: showCopyButton && hasText && !streaming,
  };
}

const UNKEYED_TURN_SIGNAL = "__unkeyed_turn__";

function turnSignalKey(turnId: TurnId | null | undefined): string {
  return turnId ?? UNKEYED_TURN_SIGNAL;
}

function isRunningCommandWorkEntry(entry: WorkLogEntry): boolean {
  return (
    entry.executionState === "running" &&
    (entry.requestKind === "command" ||
      entry.itemType === "command_execution" ||
      entry.command !== undefined)
  );
}

function isCommandSupersedingWorkEntry(entry: WorkLogEntry): boolean {
  return entry.tone === "thinking";
}

function inferSupersededRunningCommandEntryIds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): Set<string> {
  const supersededEntryIds = new Set<string>();
  const laterThinkingOrAssistantByTurn = new Set<string>();

  for (let index = timelineEntries.length - 1; index >= 0; index -= 1) {
    const timelineEntry = timelineEntries[index];
    if (!timelineEntry) {
      continue;
    }

    if (timelineEntry.kind === "message") {
      if (timelineEntry.message.role === "assistant") {
        laterThinkingOrAssistantByTurn.add(turnSignalKey(timelineEntry.message.turnId));
      }
      continue;
    }

    if (timelineEntry.kind !== "work") {
      continue;
    }

    const { entry } = timelineEntry;
    if (
      isRunningCommandWorkEntry(entry) &&
      laterThinkingOrAssistantByTurn.has(turnSignalKey(entry.turnId))
    ) {
      supersededEntryIds.add(entry.id);
    }

    if (isCommandSupersedingWorkEntry(entry)) {
      laterThinkingOrAssistantByTurn.add(turnSignalKey(entry.turnId));
    }
  }

  return supersededEntryIds;
}

function settleSupersededRunningCommandEntry(
  entry: WorkLogEntry,
  supersededRunningCommandEntryIds: ReadonlySet<string>,
): WorkLogEntry {
  if (!supersededRunningCommandEntryIds.has(entry.id)) {
    return entry;
  }
  return { ...entry, executionState: "completed", unfinished: "running" };
}

/**
 * Whether the working agent's only running step is a review it waits on, so
 * the reviewers have the chat to themselves. The working row says the same
 * ("Opus 5.6 is waiting for the review").
 */
export function waitsOnReview(input: {
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly turnId: TurnId | null;
  readonly sideAnswers: ReadonlyArray<SideAnswerView>;
  readonly openAgentRequests: ReadonlyArray<OrchestrationAgentRequest> | undefined;
}): boolean {
  const superseded = inferSupersededRunningCommandEntryIds(input.timelineEntries);
  const running = input.timelineEntries.flatMap((timelineEntry) =>
    timelineEntry.kind === "work" &&
    timelineEntry.entry.executionState === "running" &&
    !superseded.has(timelineEntry.entry.id) &&
    (timelineEntry.entry.turnId ?? input.turnId) === input.turnId &&
    activityStepFromWorkLogEntry(timelineEntry.entry) !== null
      ? [timelineEntry.entry]
      : [],
  );
  if (running.length !== 1) return false;
  const requests = new Map(
    input.openAgentRequests?.map((request) => [request.requestMessageId, request]),
  );
  return sideAnswerAwaitedBy(running[0]!, input.sideAnswers, requests)?.kind === "review";
}

function deriveTerminalAssistantMessageIds(timelineEntries: ReadonlyArray<TimelineEntry>) {
  const lastAssistantMessageIdByResponseKey = new Map<string, string>();
  let nullTurnResponseIndex = 0;

  for (const timelineEntry of timelineEntries) {
    if (timelineEntry.kind !== "message") {
      continue;
    }
    const { message } = timelineEntry;
    if (message.role === "user") {
      nullTurnResponseIndex += 1;
      continue;
    }
    if (message.role !== "assistant") {
      continue;
    }

    const responseKey = message.turnId
      ? `turn:${message.turnId}`
      : `unkeyed:${nullTurnResponseIndex}`;
    lastAssistantMessageIdByResponseKey.set(responseKey, message.id);
  }

  return new Set(lastAssistantMessageIdByResponseKey.values());
}

function deriveModelFallbackByTurn(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlyMap<string, ModelFallbackState> {
  const fallbackByTurn = new Map<string, ModelFallbackState>();
  for (const timelineEntry of timelineEntries) {
    if (timelineEntry.kind !== "work" || !timelineEntry.entry.modelFallback) {
      continue;
    }
    fallbackByTurn.set(
      turnSignalKey(timelineEntry.entry.modelFallback.turnId),
      timelineEntry.entry.modelFallback,
    );
  }
  return fallbackByTurn;
}

/**
 * `deriveMessagesTimelineRows`, remembered per thread (threadMemoOfInput): the
 * list remounts with each chat it shows, so without this a chat opened again
 * would place every row again. Reused only when every input field is the same
 * value; a room's agent names count as the same when they name the same
 * agents the same way, since the list builds them afresh as it mounts.
 */
export const deriveRememberedMessagesTimelineRows = threadMemoOfInput(
  (input: Parameters<typeof deriveMessagesTimelineRows>[0]) => deriveMessagesTimelineRows(input),
  {
    roomAgentNames: (left, right) => shallow(left, right),
    feed: sameFeedView,
    incompleteTurnIds: (left, right) => shallow(left, right),
  },
);

type TimelineRowsInput = {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  isWorking: boolean;
  /** Agents still running or waiting, whichever turn spawned them. The working
   *  anchor stays up for them after the turn settles, so a background agent's
   *  live line keeps one home at the tail instead of vanishing. */
  liveAgentCount?: number | undefined;
  /** What a turn's tracker can name those agents by (liveAgentTrackerSignature). */
  liveAgentTrackerKeys?: LiveAgentTrackerKeys | undefined;
  /** The turn settled but provider background work will wake it again. */
  isWaitingOnBackgroundTasks?: boolean | undefined;
  /** What that work is, when the server described it (describedAwaitedTasks). */
  awaitedTasks?: ReadonlyArray<OrchestrationAwaitedBackgroundTask> | null | undefined;
  /** Times the thread's agents set themselves to come back (Thread.checkBacks). */
  checkBacks?: ReadonlyArray<OrchestrationCheckBack> | undefined;
  activeStatusLabel?: string | undefined;
  activeTurnInProgress?: boolean;
  activeTurnId?: TurnId | null;
  activeTurnStartedAt: string | null;
  turnDiffSummaryByAssistantMessageId: ReadonlyMap<MessageId, TurnDiffSummary>;
  revertTurnCountByUserMessageId: ReadonlyMap<MessageId, number>;
  /** Side answers in a room (sideAnswers.ts), placed among the rows. */
  sideAnswers?: ReadonlyArray<SideAnswerView> | undefined;
  /** Finished exchanges still showing their result in the box before insertion. */
  pendingSideTurnIds?: ReadonlySet<SideTurnId> | undefined;
  /** Side exchange rows the reader opened (true) or folded (false). */
  openedSideTurns?: ReadonlyMap<SideTurnId, boolean> | undefined;
  /** The room's open requests, by the message that made them: an agent's
   *  ask its call stopped waiting for (`replyAsMessage`) is no longer what
   *  the call is on. */
  openAgentRequestByMessageId?: ReadonlyMap<MessageId, OrchestrationAgentRequest> | undefined;
  /** The agent holding the thread: it owns work no message names yet. Null
   *  (the default) for the thread's own. */
  workingParticipantId?: ThreadParticipantId | null | undefined;
  /** What the room calls each agent, for the name the working row gives the
   *  one a room tool call is aimed at. */
  roomAgentNames?: RoomAgentNames | null | undefined;
  /** Notes agents suggested in this thread, still waiting for the user. */
  noteSuggestions?: ReadonlyArray<ProjectNoteSuggestion> | undefined;
  /** How the chat's Feeds stand; absent when every update stays in the chat. */
  feed?: FeedView | null | undefined;
  /** Turns whose older steps are not here yet. */
  incompleteTurnIds?: ReadonlySet<TurnId> | undefined;
  /** The thread's folder: one step names a file from here, another in full. */
  workspaceRoot?: string | undefined;
};

interface CompletedPrefix {
  input: TimelineRowsInput;
  userIndex: number;
  rows: MessagesTimelineRow[];
  shownPageIds: Set<string>;
}

// deriveTimelineEntries rebuilds the envelopes on every chunk. The payloads
// are immutable and survive until their thread leaves the detail cache.
type CompletedPrefixes = WeakMap<object, CompletedPrefix>;
const completedPrefixes: CompletedPrefixes = new WeakMap();
const completedFindPrefixes: CompletedPrefixes = new WeakMap();

function payload(entry: TimelineEntry): object {
  switch (entry.kind) {
    case "message":
      return entry.message;
    case "work":
      return entry.entry;
    case "page":
      return entry.page;
    case "command-request":
      return entry.request;
    case "workflow-run":
      return entry.run;
    case "mcp-app":
      return entry.app;
    case "proposed-plan":
      return entry.proposedPlan;
    case "moved-in":
      return entry.movedIn;
    case "fork-context":
      return entry.forkContext;
    case "subagent-result":
      return entry.result;
    case "subagent-live":
      return entry.live;
  }
}

function samePrefix(prefix: CompletedPrefix, input: TimelineRowsInput, userIndex: number) {
  const prior = prefix.input;
  if (
    prefix.userIndex !== userIndex ||
    prior.activeTurnId !== input.activeTurnId ||
    prior.workingParticipantId !== input.workingParticipantId ||
    !sameFeedView(prior.feed, input.feed) ||
    !shallow(prior.incompleteTurnIds, input.incompleteTurnIds) ||
    !shallow(
      prior.turnDiffSummaryByAssistantMessageId,
      input.turnDiffSummaryByAssistantMessageId,
    ) ||
    !shallow(prior.revertTurnCountByUserMessageId, input.revertTurnCountByUserMessageId)
  )
    return false;
  for (let i = 0; i <= userIndex; i++) {
    const a = prior.timelineEntries[i]!;
    const b = input.timelineEntries[i]!;
    if (
      a !== b &&
      (a.kind !== b.kind ||
        a.id !== b.id ||
        a.createdAt !== b.createdAt ||
        (payload(a) !== payload(b) &&
          !(a.kind === "work" && b.kind === "work" && samePlainValue(a.entry, b.entry))))
    )
      return false;
  }
  // A request time can change a previous answer's worked duration.
  return sameRequests(prior.timelineEntries, input.timelineEntries, userIndex);
}

function sameRequests(a: readonly TimelineEntry[], b: readonly TimelineEntry[], start: number) {
  const nextRequest = (entries: readonly TimelineEntry[], index: number) => {
    for (; index < entries.length; index++) {
      const entry = entries[index]!;
      if (entry.kind === "work" && entry.entry.providerLifecyclePhase === "preparing") break;
    }
    return index;
  };
  let i = start;
  let j = start;
  while (true) {
    i = nextRequest(a, i);
    j = nextRequest(b, j);
    if (i === a.length || j === b.length) return i === a.length && j === b.length;
    if (a[i++]!.createdAt !== b[j++]!.createdAt) return false;
  }
}

// A user message resets stretches, folding and turn summaries. Only split
// there when no placement, lifecycle or tracker can cross that boundary.
function independentExchange(input: TimelineRowsInput): number {
  const { timelineEntries, activeTurnId, liveAgentTrackerKeys } = input;
  if (
    !input.isWorking ||
    input.sideAnswers?.length ||
    input.noteSuggestions?.length ||
    liveAgentTrackerKeys?.turnIds.size ||
    liveAgentTrackerKeys?.spawnCallIds.size
  )
    return -1;
  let concrete = false;
  for (let i = timelineEntries.length - 1; i > 0; i--) {
    const entry = timelineEntries[i]!;
    if (entry.kind === "message") {
      if (entry.message.sideTurnId !== undefined || entry.message.fromAgent !== undefined)
        return -1;
      if (startsExchange(entry.message)) return concrete ? i : -1;
      if (answersWaitingAgent(entry.message)) continue;
      if (
        entry.message.role !== "assistant" ||
        (entry.message.turnId ?? null) !== (activeTurnId ?? null)
      )
        return -1;
      concrete = true;
    } else if (entry.kind === "work") {
      const work = entry.entry;
      if (
        (work.turnId != null && work.turnId !== activeTurnId) ||
        (work.modelFallback && (activeTurnId == null || work.modelFallback.turnId !== activeTurnId))
      )
        return -1;
      if (
        !work.providerLifecyclePhase &&
        !isSubagentAttributedEntry(entry) &&
        (work.turnId ?? null) === (activeTurnId ?? null)
      )
        concrete = true;
    } else if (entry.kind === "page" || entry.kind === "command-request") {
      const turn = entry.kind === "page" ? entry.page.turnId : entry.request.turnId;
      if (turn != null && turn !== activeTurnId) return -1;
    } else return -1;
  }
  return -1;
}

function canKeepPrefix(input: TimelineRowsInput, userIndex: number) {
  const active = input.activeTurnId ?? null;
  for (let i = 0; i < userIndex; i++) {
    const entry = input.timelineEntries[i]!;
    if (active != null && concreteTimelineEntryTurnId(entry) === active) return false;
    if (entry.kind === "work") {
      const work = entry.entry;
      if (
        (work.turnId == null && isRunningCommandWorkEntry(work)) ||
        (work.modelFallback && work.modelFallback.turnId === active) ||
        (work.providerLifecyclePhase && active == null)
      )
        return false;
    }
  }
  return true;
}

export function deriveMessagesTimelineRows(input: TimelineRowsInput): MessagesTimelineRow[] {
  return deriveRowsAfterPrefix(input, completedPrefixes);
}

/** The rows find in chat reads, with what is folded opened. They change with
 *  every chunk beside the drawn ones, so they keep finished exchanges of their
 *  own: sharing would have each throw the other's away. */
export function deriveFindTimelineRows(input: TimelineRowsInput): MessagesTimelineRow[] {
  return deriveRowsAfterPrefix(input, completedFindPrefixes);
}

function deriveRowsAfterPrefix(
  input: TimelineRowsInput,
  prefixes: CompletedPrefixes,
): MessagesTimelineRow[] {
  const userIndex = independentExchange(input);
  if (userIndex < 0) return deriveRows(input);
  const key = payload(input.timelineEntries.find((entry) => entry.kind === "message")!);
  const prefix = prefixes.get(key);
  if (prefix && samePrefix(prefix, input, userIndex)) {
    const tail = deriveRows(
      { ...input, timelineEntries: input.timelineEntries.slice(userIndex) },
      new Set(prefix.shownPageIds),
    );
    // Keep the user's original padding, which depends on the row above.
    return prefix.rows.concat(tail.slice(1));
  }
  const rows = deriveRows(input);
  if (canKeepPrefix(input, userIndex)) {
    const boundary = rows.findLastIndex(
      (row) => row.kind === "message" && startsExchange(row.message),
    );
    const shownPageIds = new Set<string>();
    for (let i = 0; i < boundary; i++) {
      const row = rows[i]!;
      if (row.kind === "page") shownPageIds.add(row.page.pageId);
    }
    prefixes.set(key, {
      input,
      userIndex,
      rows: rows.slice(0, boundary + 1),
      shownPageIds,
    });
  }
  return rows;
}

function deriveRows(
  input: TimelineRowsInput,
  shownPageIds = new Set<string>(),
): MessagesTimelineRow[] {
  const nextRows: MessagesTimelineRow[] = [];
  const modelChanges = readModelChanges(input.timelineEntries);
  const repeatedErrors = repeatedErrorIds(input.timelineEntries, modelChanges);
  const allVisibleEntries = deriveVisibleTimelineEntries(input);
  // Read with every error in place: a hidden one still ended its turn.
  const cutShortTurns = readCutShortTurns(allVisibleEntries);
  const visibleTimelineEntries = settleTurnsAboveResponse(
    allVisibleEntries.filter((entry) => !repeatedErrors.has(entry.id)),
    input.isWorking ? (input.activeTurnId ?? null) : null,
    { inPlace: input.feed != null, incompleteTurnIds: input.incompleteTurnIds, cutShortTurns },
  );
  const sidePlans =
    (input.sideAnswers?.length ?? 0) === 0
      ? []
      : planSideExchanges({
          views: input.sideAnswers ?? [],
          opened: input.openedSideTurns ?? NO_OPENED_SIDE_TURNS,
        });
  const sideBreaks = sideExchangeBreaks(sidePlans);
  // Turn-request markers are hidden once a turn settles, so read them from
  // the full entry list rather than the visible one.
  const turnRequestedAts = input.timelineEntries
    .flatMap((entry) =>
      entry.kind === "work" && entry.entry.providerLifecyclePhase === "preparing"
        ? [entry.createdAt]
        : [],
    )
    .toSorted();
  const terminalAssistantMessageIds = deriveTerminalAssistantMessageIds(visibleTimelineEntries);
  const modelFallbackByTurn = deriveModelFallbackByTurn(visibleTimelineEntries);
  const supersededRunningCommandEntryIds =
    inferSupersededRunningCommandEntryIds(visibleTimelineEntries);
  /** Turns whose tracker has already been handed to an earlier group. */
  const trackedTurnIds = new Set<TurnId>();
  // Everything after the last user message is the active exchange. Reasoning
  // and lifecycle entries arrive without turn ids, so position is the reliable
  // signal across providers.
  const lastUserMessageIndex = visibleTimelineEntries.findLastIndex(
    (entry) => entry.kind === "message" && startsExchange(entry.message),
  );

  for (let index = 0; index < visibleTimelineEntries.length; index += 1) {
    const timelineEntry = visibleTimelineEntries[index];
    if (!timelineEntry) {
      continue;
    }

    if (timelineEntry.kind === "work") {
      const groupedEntries: WorkLogEntry[] = [];
      const agentAnchorEntries: WorkLogEntry[] = [];
      const collect = (entry: Extract<TimelineEntry, { kind: "work" }>) => {
        const settled = settleSupersededRunningCommandEntry(
          entry.entry,
          supersededRunningCommandEntryIds,
        );
        // Private thinking and provider lifecycle narration are status, not
        // history: the working anchor's label names them while they are
        // current, so a row that would vanish moments later never mounts at
        // all. Private thinking becomes a real row only if it settles into a
        // readable summary (the log drops the redacted flag) or fails.
        if (settled.redactedThinking && settled.executionState !== "failed") {
          return;
        }
        if (settled.providerLifecyclePhase) {
          return;
        }
        if (repeatsReviewRequest(settled, sidePlans)) {
          return;
        }
        (isAgentLifecycleEntry(entry) ? agentAnchorEntries : groupedEntries).push(settled);
      };
      collect(timelineEntry);
      let cursor = index + 1;
      while (cursor < visibleTimelineEntries.length) {
        const nextEntry = visibleTimelineEntries[cursor];
        if (!nextEntry || nextEntry.kind !== "work") break;
        if (modelChanges(nextEntry.createdAt) !== modelChanges(timelineEntry.createdAt)) break;
        // A side exchange goes between these two steps.
        if (
          sideBreaks.length > 0 &&
          breaksWithin(
            sideBreaks,
            Date.parse(visibleTimelineEntries[cursor - 1]!.createdAt),
            Date.parse(nextEntry.createdAt),
          )
        ) {
          break;
        }
        collect(nextEntry);
        cursor += 1;
      }
      // First group of a turn wins its tracker: that is where the turn's story
      // starts, and while the turn runs it is where the live status line belongs.
      const trackerTurnIds: TurnId[] = [];
      for (const entry of [...groupedEntries, ...agentAnchorEntries]) {
        const turnId = entry.turnId;
        if (turnId === null || turnId === undefined || trackedTurnIds.has(turnId)) {
          continue;
        }
        trackedTurnIds.add(turnId);
        trackerTurnIds.push(turnId);
      }
      const trackerAgentSpawnIds =
        trackerTurnIds.length === 0
          ? deriveTrackerAgentSpawnIds(groupedEntries, agentAnchorEntries)
          : [];
      nextRows.push({
        ...UNPLACED,
        kind: "work",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        groupedEntries,
        agentAnchorEntries,
        trackerTurnIds,
        trackerAgentSpawnIds,
        isLive: false,
        liveStartedAt: null,
        inActiveExchange: input.isWorking && index > lastUserMessageIndex,
        folded: false,
      });
      index = cursor - 1;
      continue;
    }

    if (timelineEntry.kind === "proposed-plan") {
      nextRows.push({
        ...UNPLACED,
        kind: "proposed-plan",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        proposedPlan: timelineEntry.proposedPlan,
      });
      continue;
    }

    if (timelineEntry.kind === "subagent-result") {
      nextRows.push({
        ...UNPLACED,
        kind: "subagent-result",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        result: timelineEntry.result,
      });
      continue;
    }

    if (timelineEntry.kind === "workflow-run") {
      nextRows.push({
        ...UNPLACED,
        kind: "workflow-run",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        run: timelineEntry.run,
      });
      continue;
    }

    if (timelineEntry.kind === "mcp-app") {
      nextRows.push({
        ...UNPLACED,
        kind: "mcp-app",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        app: timelineEntry.app,
      });
      continue;
    }

    // A running agent's streamed commentary never reaches the conversation:
    // the turn's activity row summarizes what is running, and the rail carries
    // the detail. Filtered with the agent-attributed entries above; this arm
    // only narrows the type for the message handling below.
    if (timelineEntry.kind === "subagent-live") {
      continue;
    }

    if (timelineEntry.kind === "fork-context") {
      nextRows.push({
        ...UNPLACED,
        kind: "fork-context",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        forkContext: timelineEntry.forkContext,
      });
      continue;
    }

    if (timelineEntry.kind === "moved-in") {
      nextRows.push({
        ...UNPLACED,
        kind: "moved-in",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        movedIn: timelineEntry.movedIn,
      });
      continue;
    }

    if (timelineEntry.kind === "command-request") {
      nextRows.push({
        ...UNPLACED,
        kind: "command-request",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        request: timelineEntry.request,
      });
      continue;
    }

    if (timelineEntry.kind === "page") {
      nextRows.push({
        ...UNPLACED,
        kind: "page",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        page: timelineEntry.page,
        updated: shownPageIds.has(timelineEntry.page.pageId),
      });
      shownPageIds.add(timelineEntry.page.pageId);
      continue;
    }

    const assistantTurnStillInProgress =
      timelineEntry.message.role === "assistant" &&
      input.activeTurnInProgress === true &&
      input.activeTurnId != null &&
      timelineEntry.message.turnId === input.activeTurnId;
    const assistantTurnInProgress =
      timelineEntry.message.role === "assistant" &&
      (timelineEntry.message.streaming || assistantTurnStillInProgress);

    const assistantTurnDiffSummary =
      timelineEntry.message.role === "assistant"
        ? input.turnDiffSummaryByAssistantMessageId.get(timelineEntry.message.id)
        : undefined;

    nextRows.push({
      ...UNPLACED,
      kind: "message",
      id: timelineEntry.id,
      createdAt: timelineEntry.createdAt,
      message: timelineEntry.message,
      settledNote: false,
      turnSummary: null,
      showAssistantCopyButton:
        timelineEntry.message.role === "assistant" &&
        terminalAssistantMessageIds.has(timelineEntry.message.id),
      assistantCopyStreaming: assistantTurnInProgress,
      assistantTurnInProgress,
      assistantModelFallback:
        timelineEntry.message.role === "assistant"
          ? modelFallbackByTurn.get(turnSignalKey(timelineEntry.message.turnId))
          : undefined,
      assistantTurnDiffSummary:
        assistantTurnDiffSummary?.turnId === timelineEntry.message.turnId
          ? assistantTurnDiffSummary
          : undefined,
      revertTurnCount:
        timelineEntry.message.role === "user"
          ? input.revertTurnCountByUserMessageId.get(timelineEntry.message.id)
          : undefined,
    });
  }

  const liveAgentCount = input.liveAgentCount ?? 0;
  if (input.isWorking) {
    markLatestLiveWorkRow(nextRows, input.activeTurnId ?? null, input.activeTurnStartedAt);
  }
  const settledRows = settleFinishedTurns(nextRows, {
    isWorking: input.isWorking,
    activeTurnId: input.activeTurnId ?? null,
    cutShortTurns,
    turnRequestedAts,
    workspaceRoot: input.workspaceRoot,
  });
  const { rows, tracker } =
    input.isWorking || liveAgentCount > 0
      ? takeLiveAgentTrackers(settledRows, input.liveAgentTrackerKeys ?? NO_LIVE_AGENT_TRACKER_KEYS)
      : { rows: settledRows, tracker: NO_TAKEN_TRACKER };
  let waits = false;
  if (input.isWorking) {
    // The working row is the turn's one fixed anchor: it renders for the whole
    // turn, whatever the tail is, so the live node, the timer, and the agent
    // tracker never teleport between homes. Its word is the step running now.
    const anchor = resolveLiveAnchor(nextRows, visibleTimelineEntries, input, sidePlans);
    waits = WAITS_FOR_SOMEONE_RE.test(anchor.label);
    rows.push({
      ...UNPLACED,
      kind: "working",
      id: "working-indicator-row",
      createdAt: input.activeTurnStartedAt,
      ...anchor,
      commands: resolveLiveCommands(rows, input.roomAgentNames),
      ...tracker,
    });
  } else if (liveAgentCount > 0) {
    // The turn settled but agents it delegated to are still going: the anchor
    // stays as their tracker, without a turn timer, until the last one lands.
    // The tracker beside the word already counts the agents, so when the turn
    // also waits on something else (a test run), the word names that instead.
    const waitingBesidesAgents =
      input.isWaitingOnBackgroundTasks && input.awaitedTasks
        ? formatAwaitedTasks(input.awaitedTasks, ["workflow", "command", "other"])
        : null;
    rows.push({
      ...UNPLACED,
      kind: "working",
      id: "working-indicator-row",
      createdAt: null,
      label: waitingBesidesAgents
        ? `Waiting on ${waitingBesidesAgents}`
        : liveAgentCount === 1
          ? "Agent working"
          : "Agents working",
      thought: null,
      commands: [],
      ...tracker,
    });
  } else if (input.isWaitingOnBackgroundTasks) {
    // The turn settled but a background task (a command, an agent) will wake
    // it: the anchor stays up as a wait, without a turn timer, and says what
    // it waits on when the server described it.
    const waitingOn = input.awaitedTasks ? formatAwaitedTasks(input.awaitedTasks) : null;
    // A lone workflow says where it is instead (its card has the rest).
    const soleWorkflow = input.awaitedTasks ? formatSoleAwaitedWorkflow(input.awaitedTasks) : null;
    rows.push({
      ...UNPLACED,
      kind: "working",
      id: "working-indicator-row",
      createdAt: null,
      label: soleWorkflow ?? (waitingOn ? `Waiting on ${waitingOn}` : "Waiting"),
      thought: null,
      commands: [],
      ...tracker,
    });
  }

  // A settled thread an agent will come back to says when, at the tail. A
  // dormant check-back can't fire until its agent runs again, so it says nothing.
  if (!input.isWorking && input.checkBacks && nextCheckBack(input.checkBacks) !== null) {
    rows.push({
      ...UNPLACED,
      kind: "check-back",
      id: "check-back-row",
      createdAt: null,
      checkBacks: input.checkBacks,
    });
  }

  const placed = placeNoteSuggestions(
    placeSideExchanges(foldFinishedStretches(rows, input.isWorking), sidePlans, {
      pending: input.pendingSideTurnIds,
    }),
    input.noteSuggestions ?? [],
  );
  return placeRows(
    input.feed
      ? placeFeeds(placed, input.feed, {
          isWorking: input.isWorking,
          waits,
          sideAnswers: input.sideAnswers ?? [],
          incompleteTurnIds: input.incompleteTurnIds,
          workingParticipantId: input.workingParticipantId ?? null,
          modelChanges,
        })
      : placed,
    input.isWorking,
    input.workingParticipantId ?? null,
    modelChanges,
  );
}

/**
 * Each suggested note after the last row of the turn that wrote it, oldest
 * first; one written outside a turn, or whose turn isn't shown, goes at the
 * end, above the working and check-back rows that always close the list.
 * Not any agent's own row, so it sits on a live stretch's line and below a
 * settled turn's answer without taking either over.
 */
function placeNoteSuggestions(
  rows: MessagesTimelineRow[],
  suggestions: ReadonlyArray<ProjectNoteSuggestion>,
): MessagesTimelineRow[] {
  if (suggestions.length === 0) {
    return rows;
  }
  const placed = [...rows];
  const ordered = suggestions.toSorted((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );
  for (const suggestion of ordered) {
    let at = placed.length;
    while (
      at > 0 &&
      (placed[at - 1]!.kind === "working" || placed[at - 1]!.kind === "check-back")
    ) {
      at -= 1;
    }
    if (suggestion.turnId !== null) {
      const last = placed.findLastIndex((row) => rowTurnId(row) === suggestion.turnId);
      if (last >= 0 && last < at) {
        at = last + 1;
      }
    }
    placed.splice(at, 0, {
      ...UNPLACED,
      kind: "note-suggestion",
      id: `note-suggestion:${suggestion.id}`,
      createdAt: suggestion.createdAt,
      suggestion,
    });
  }
  return placed;
}

interface TakenTracker {
  readonly trackerTurnIds: TurnId[];
  readonly trackerAgentSpawnIds: string[];
}

const NO_TAKEN_TRACKER: TakenTracker = { trackerTurnIds: [], trackerAgentSpawnIds: [] };

/**
 * The working row takes the tracker of every turn whose agents still work,
 * from the footer under the turn's answer or from the group that carries it.
 * While any of a turn's agents run, its count sits on the "Agents working"
 * row with the agents' live lines, not twice; when the last one lands, the
 * working row leaves and the count is back on its turn.
 */
function takeLiveAgentTrackers(
  rows: MessagesTimelineRow[],
  keys: LiveAgentTrackerKeys,
): { rows: MessagesTimelineRow[]; tracker: TakenTracker } {
  if (keys.turnIds.size === 0 && keys.spawnCallIds.size === 0) {
    return { rows, tracker: NO_TAKEN_TRACKER };
  }
  const turnIds = new Set<TurnId>();
  const spawnIds = new Set<string>();
  const take = (tracker: TurnSummary | Extract<MessagesTimelineRow, { kind: "work" }>) => {
    const tracksLiveAgent =
      tracker.trackerTurnIds.some((turnId) => keys.turnIds.has(turnId)) ||
      tracker.trackerAgentSpawnIds.some((spawnId) => keys.spawnCallIds.has(spawnId));
    if (tracksLiveAgent) {
      tracker.trackerTurnIds.forEach((turnId) => turnIds.add(turnId));
      tracker.trackerAgentSpawnIds.forEach((spawnId) => spawnIds.add(spawnId));
    }
    return tracksLiveAgent;
  };
  const taken = rows.map((row): MessagesTimelineRow => {
    if (row.kind === "work" && take(row)) {
      return { ...row, trackerTurnIds: [], trackerAgentSpawnIds: [] };
    }
    if (row.kind === "message" && row.turnSummary !== null && take(row.turnSummary)) {
      return {
        ...row,
        turnSummary: { ...row.turnSummary, trackerTurnIds: [], trackerAgentSpawnIds: [] },
      };
    }
    return row;
  });
  return turnIds.size === 0 && spawnIds.size === 0
    ? { rows, tracker: NO_TAKEN_TRACKER }
    : {
        rows: taken,
        tracker: { trackerTurnIds: [...turnIds], trackerAgentSpawnIds: [...spawnIds] },
      };
}

const NO_OPENED_SIDE_TURNS: ReadonlyMap<SideTurnId, boolean> = new Map();

/** The working row says it stopped for you, or for another agent. */
const WAITS_FOR_SOMEONE_RE = /(?:^W| is w)aiting for (?!model$)/;

/**
 * Folds each stretch of work its agent has moved on from: it wrote again after
 * the stretch (a note, or in a room the hand-off that ends its turn), newer
 * steps landed past whatever split them from the stretch (a finished agent's
 * receipt, a side question, another agent's reply), or the stretch's exchange
 * is over. The one stretch the working agent is still on stays open. The last
 * stretch of a turn folds when the answer starts, so the turn ending folds
 * nothing above the answer.
 */
function foldFinishedStretches(
  rows: ReadonlyArray<MessagesTimelineRow>,
  isWorking: boolean,
): MessagesTimelineRow[] {
  const folded = [...rows];
  let agentMovedOn = false;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    // Walking back from the end: the agent's own words (a note, an answer, a
    // hand-off) and newer steps fold what came before them in that exchange;
    // your message starts an earlier exchange. Any other message between
    // agents (an invite, a reply that arrives while it works) leaves the
    // working agent on its stretch.
    if (row.kind === "message") {
      if (startsExchange(row.message)) agentMovedOn = false;
      else if (row.message.role === "assistant" || row.message.requestKind === "hand_off") {
        agentMovedOn = true;
      }
      continue;
    }
    if (row.kind !== "work") {
      continue;
    }
    const fold = agentMovedOn || !(isWorking && row.inActiveExchange);
    if (row.folded !== fold) {
      folded[index] = { ...row, folded: fold };
    }
    if (row.groupedEntries.some((entry) => !isSilentWorkLogEntry(entry))) {
      agentMovedOn = true;
    }
  }
  return folded;
}

type MessageRow = Extract<MessagesTimelineRow, { kind: "message" }>;

/** A step group with nothing to draw (only running steps, which the working
 *  row names, or agent plumbing whose tracker moved to the footer) takes no
 *  room, so it cannot end an agent's line or set the room above the row after
 *  it. */
function drawsNothing(row: MessagesTimelineRow, isWorking: boolean): boolean {
  if (row.kind !== "work") {
    return false;
  }
  const showsTracker =
    (row.trackerTurnIds.length > 0 || row.trackerAgentSpawnIds.length > 0) &&
    !(isWorking && row.inActiveExchange);
  return (
    !showsTracker &&
    (row.feedTail
      ? feedTailSteps(row.groupedEntries, row.feedTail).listed.length === 0
      : row.groupedEntries.every(
          (entry) => entry.executionState === "running" || isSilentWorkLogEntry(entry),
        ))
  );
}

/**
 * Places each row: on its agent's line (placeAgentLines), and with or without
 * room above it. Messages always keep that room, so whichever message turns
 * out to be the answer has space above it, and so do panels (isAnswerPanel),
 * which keep half a gap on each side. Other rows keep it where the
 * agent's work meets your side of the chat: the first step after your message,
 * or your next message after the agent's work or a panel. Rows that draw
 * nothing are skipped, so right after you send, the working row keeps its room
 * even with the turn request's empty group above it.
 */
function placeRows(
  rows: ReadonlyArray<MessagesTimelineRow>,
  isWorking: boolean,
  workingParticipantId: ThreadParticipantId | null,
  modelChanges: ModelChanges,
): MessagesTimelineRow[] {
  const visible = rows.map((row) => !drawsNothing(row, isWorking));
  // A review's details extend the reviewer's line. Opening one never
  // changes where the caller's line starts or ends.
  const detail = (row: MessagesTimelineRow) =>
    (row.kind === "work" || row.kind === "message") && row.sideDetail !== undefined;
  const hasDetails = rows.some(detail);
  const agentLines = hasDetails
    ? placeAgentLines(
        rows.filter((r) => !detail(r)),
        visible.filter((_, i) => !detail(rows[i]!)),
        workingParticipantId,
        modelChanges,
      )
    : placeAgentLines(rows, visible, workingParticipantId, modelChanges);
  // A later line that says a carried session was lost (`fell_back`) is this
  // computer's own, and so is the work above it.
  const startsHereAt = rows.findLastIndex(
    (row) => row.kind === "moved-in" && row.movedIn.agentGot !== "fell_back",
  );
  const place = (row: MessagesTimelineRow, index: number, line: AgentLine | undefined) =>
    withAgentLine(
      row,
      line && (index < startsHereAt || (row.kind === "message" && row.message.imported))
        ? { ...line, brought: true }
        : line,
    );
  let position = 0;
  let arrival: AgentLine | undefined;

  // The nearest row above that draws something. A side exchange is placed by
  // sideAnswers.ts and, around the working agent's rows, reads like your side.
  const agentsOwn = (row: MessagesTimelineRow) => isAgentRow(row) && !isSideRow(row);
  let above: MessagesTimelineRow | undefined;
  return rows.map((row, index) => {
    if ((row.kind === "work" || row.kind === "message") && row.sideDetail) {
      const placement =
        row.kind === "message" || !rows[index + 1] || !detail(rows[index + 1]!) ? "end" : "through";
      return place(row, index, {
        placement: arrival?.placement === "through" ? "through" : arrival ? "past" : placement,
        nested: arrival ? placement : null,
        heads: false,
        agent: row.sideDetail.participantId ?? null,
        turnId: null,
        echoesAnswer: false,
        asWritten: null,
      });
    }
    const agentLine = agentLines[position++];
    if (row.kind === "review-arrival") arrival = agentLine;
    if (isSideRow(row)) {
      if (row.kind !== "review-arrival" && visible[index]) {
        above = row;
      }
      return place(row, index, agentLine);
    }
    const padTop =
      (row.kind === "message" && row.message.role === "assistant") || isAnswerPanel(row)
        ? // The line above an update's note keeps the room instead.
          !(row.kind === "message" && row.divided === true)
        : agentsOwn(row)
          ? above === undefined ||
            !agentsOwn(above) ||
            (above.kind === "message" && above.turnSummary !== null) ||
            // A Retry on another model starts under a name of its own.
            modelChanges(above.createdAt) !== modelChanges(row.createdAt)
          : above !== undefined && (agentsOwn(above) || isAnswerPanel(above));
    if (visible[index]) {
      above = row;
    }
    return place(row.padTop === padTop ? row : { ...row, padTop }, index, agentLine);
  });
}

function withAgentLine(row: MessagesTimelineRow, agentLine: AgentLine | undefined) {
  return sameAgentLine(row.agentLine, agentLine) ? row : { ...row, agentLine };
}

function sameAgentLine(a: AgentLine | undefined, b: AgentLine | undefined): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.placement === b.placement &&
      a.agent === b.agent &&
      a.turnId === b.turnId &&
      a.heads === b.heads &&
      a.nested === b.nested &&
      a.echoesAnswer === b.echoesAnswer &&
      a.asWritten === b.asWritten &&
      a.brought === b.brought)
  );
}

/**
 * Each agent's lines. A stretch is one agent's own rows (notes,
 * steps, the working line, its answer) from where it starts, after your
 * message or another agent's, to its answer or working line. Side exchanges
 * between them stay on the line, the other agent's answer set in under the
 * question; an exchange the agent asked just before its turn stopped stays on
 * its line too. A side answer outside any stretch (posted after the stretch
 * ended) is a stretch of its answerer's. A message one agent wrote to another
 * (a hand-off, a reply) is a stretch of its own for the agent that wrote it.
 */
function placeAgentLines(
  rows: ReadonlyArray<MessagesTimelineRow>,
  visible: ReadonlyArray<boolean>,
  workingParticipantId: ThreadParticipantId | null,
  modelChanges: ModelChanges,
): Array<AgentLine | undefined> {
  const owners = roomTurnOwners(
    rows.flatMap((row) => (row.kind === "message" ? [row.message] : [])),
  );
  // The turn a row of the agent's own names, if any.
  const turnOf = (row: MessagesTimelineRow): TurnId | null =>
    row.kind === "message"
      ? (row.message.turnId ?? null)
      : row.kind === "work"
        ? (row.groupedEntries.find((entry) => entry.turnId != null)?.turnId ?? null)
        : row.kind === "subagent-result"
          ? (row.result.turnId ?? null)
          : row.kind === "workflow-run"
            ? row.run.turnId
            : row.kind === "mcp-app"
              ? row.app.turnId
              : row.kind === "page"
                ? row.page.turnId
                : row.kind === "command-request"
                  ? row.request.turnId
                  : row.kind === "proposed-plan"
                    ? row.proposedPlan.turnId
                    : row.kind === "feed" || row.kind === "feed-update"
                      ? row.turnId
                      : null;
  // The agent whose own row this is; undefined for rows that are not one
  // agent's own work (your messages, side exchanges). A page or a command card
  // is the agent's that showed it. A turn no message names yet is the working
  // agent's; null names the thread's own.
  const agentOf = (row: MessagesTimelineRow): ThreadParticipantId | null | undefined => {
    if (row.kind === "page") {
      return row.page.participantId;
    }
    if (row.kind === "command-request") {
      return row.request.participantId;
    }
    if (row.kind === "feed" || row.kind === "feed-update") {
      return row.participantId;
    }
    // Asking for a review is a step of the agent that asked, and can be its first.
    if (row.kind === "review-group") {
      return row.members[0]!.view.askedBy?.participantId;
    }
    if (isSideRow(row) || (!isAgentRow(row) && !isAnswerPanel(row))) {
      return undefined;
    }
    if (row.kind === "message") {
      return row.message.participantId ?? null;
    }
    const turnId = turnOf(row);
    return turnId !== null && owners.has(turnId)
      ? (owners.get(turnId) ?? null)
      : workingParticipantId;
  };
  const breaksStretch = (row: MessagesTimelineRow) =>
    row.kind === "fork-context" ||
    row.kind === "moved-in" ||
    (row.kind === "message" &&
      !isSideRow(row) &&
      (userWrote(row.message) || row.message.fromAgent !== undefined));
  const isAnswer = (row: MessagesTimelineRow) => row.kind === "message" && row.turnSummary !== null;

  // Side exchanges: who answers each (null: the thread's own agent), how it
  // was when it answered, and who asked (undefined: the user).
  const answerer = new Map<SideTurnId, ThreadParticipantId | null>();
  const answeredAs = new Map<SideTurnId, MessageAgentModel>();
  const asker = new Map<SideTurnId, ThreadParticipantId | null | undefined>();
  for (const row of rows) {
    if (row.kind === "message" && row.message.sideTurnId !== undefined) {
      answerer.set(row.message.sideTurnId, row.message.participantId ?? null);
      const stamp = authorStamp(row.message);
      if (stamp !== null) {
        answeredAs.set(row.message.sideTurnId, stamp);
      }
      if (row.message.role === "user") {
        asker.set(row.message.sideTurnId, row.message.fromAgent?.participantId);
      }
    } else if (row.kind === "review-group") {
      for (const { view } of row.members) {
        answerer.set(view.sideTurnId, view.participantId);
        asker.set(view.sideTurnId, view.askedBy?.participantId);
      }
    } else if (row.kind === "side-status") {
      answerer.set(row.sideTurnId, row.participantId);
      asker.set(row.sideTurnId, row.question.fromAgent?.participantId);
    } else if (row.kind === "review-arrival") {
      answerer.set(row.view.sideTurnId, row.view.participantId);
      asker.set(row.view.sideTurnId, row.view.askedBy?.participantId);
    }
  }
  // Who answers `sideTurnId`, the thread's own agent included; `fallback`
  // when no row says.
  const answererOf = (
    sideTurnId: SideTurnId,
    fallback: ThreadParticipantId | null,
  ): ThreadParticipantId | null => {
    const known = answerer.get(sideTurnId);
    return known === undefined ? fallback : known;
  };
  // An answerer's rows in an exchange: its steps and its answer. The first of
  // them carries its name.
  const answeringTurn = (row: MessagesTimelineRow): SideTurnId | undefined =>
    row.kind === "work"
      ? row.sideTurnId
      : row.kind === "message" && row.message.role === "assistant"
        ? row.message.sideTurnId
        : undefined;
  const headsAnswer = new Set<number>();
  const namedTurns = new Set<SideTurnId>();
  for (const [index, row] of rows.entries()) {
    const sideTurnId = answeringTurn(row);
    if (sideTurnId !== undefined && visible[index] && !namedTurns.has(sideTurnId)) {
      namedTurns.add(sideTurnId);
      headsAnswer.add(index);
    }
  }
  const sideTurnOf = (row: MessagesTimelineRow): SideTurnId | undefined =>
    row.kind === "message" || row.kind === "work"
      ? (answeringTurn(row) ?? (row.kind === "message" ? row.message.sideTurnId : undefined))
      : row.kind === "review-arrival"
        ? row.view.sideTurnId
        : row.kind === "review-group"
          ? row.members[0]!.view.sideTurnId
          : row.kind === "side-status"
            ? row.sideTurnId
            : undefined;

  const lines: Array<AgentLine | undefined> = rows.map(() => undefined);
  let previousVisible: MessagesTimelineRow | undefined;
  for (const [index, row] of rows.entries()) {
    if (row.kind === "message" && row.message.fromAgent !== undefined && !isSideRow(row)) {
      lines[index] = {
        placement: "single",
        agent: row.message.fromAgent.participantId,
        turnId: row.message.turnId ?? null,
        heads: true,
        nested: null,
        echoesAnswer:
          row.message.requestKind === "reply" &&
          previousVisible?.kind === "message" &&
          previousVisible.message.role === "assistant" &&
          previousVisible.message.text.trim() === row.message.text.trim(),
        asWritten: askerStamp(row.message),
      };
    }
    if (visible[index]) {
      previousVisible = row;
    }
  }

  // Another agent answering inside a stretch hangs on a line of its own, one
  // lane in: from its name down to the line that says it is answering, or to
  // its answer once it is done. Rows that draw nothing stay off its ends.
  const placeNested = (first: number, last: number, agent: ThreadParticipantId | null) => {
    const placements = new Map<number, AgentLinePlacement>();
    for (let index = first; index <= last; index += 1) {
      const sideTurnId = isNestedSideRow(rows[index]!, agent)
        ? sideTurnOf(rows[index]!)
        : undefined;
      if (sideTurnId === undefined) {
        continue;
      }
      let end = index;
      while (
        end < last &&
        isNestedSideRow(rows[end + 1]!, agent) &&
        sideTurnOf(rows[end + 1]!) === sideTurnId
      ) {
        end += 1;
      }
      const shown: number[] = [];
      for (let cursor = index; cursor <= end; cursor += 1) {
        if (visible[cursor]) shown.push(cursor);
      }
      const top = shown[0] ?? end + 1;
      const bottom = shown.at(-1) ?? index - 1;
      for (let cursor = index; cursor <= end; cursor += 1) {
        placements.set(
          cursor,
          top === bottom || cursor < top || cursor > bottom
            ? "single"
            : cursor === top
              ? "start"
              : cursor === bottom
                ? "end"
                : "through",
        );
      }
      index = end;
    }
    return placements;
  };

  // One agent's stretch from `first` to `last`. The line bends into the last
  // row when it is the agent's own, and stops under a side exchange it ends on.
  // An answer opens at the first of its turn's panels right above it
  // (settled there by settleTurnsAboveResponse), as does a turn that
  // ended on them with no reply: the line bends into that panel, or, when the
  // stretch starts there (its steps are gone), the panel carries the name.
  const placeStretch = (first: number, last: number, agent: ThreadParticipantId | null) => {
    const nested = placeNested(first, last, agent);
    const closing = rows[last]!;
    const answered = isAnswer(closing) || isAnswerPanel(closing);
    let bend = last;
    for (let index = last - 1; index >= first; index -= 1) {
      const row = rows[index]!;
      if (!answered || !isAnswerPanel(row) || turnOf(row) !== turnOf(closing)) {
        break;
      }
      bend = index;
    }
    let turnId: TurnId | null = null;
    for (let index = first; index <= last && turnId === null; index += 1) {
      turnId = isSideRow(rows[index]!) ? null : turnOf(rows[index]!);
    }
    // The first stamp holds even if a late write of an older turn lands in it.
    let stretchStamp: MessageAgentModel | null = null;
    for (let index = first; index <= last && stretchStamp === null; index += 1) {
      const row = rows[index]!;
      // A Feed has read them all: some of its notes may be folded away.
      if (row.kind === "feed") {
        stretchStamp = row.asWritten;
      } else if (
        row.kind === "message" &&
        !isSideRow(row) &&
        row.message.role === "assistant" &&
        (row.message.participantId ?? null) === agent
      ) {
        stretchStamp = authorStamp(row.message);
      }
    }
    // Only an error: a retry under it can be another agent's, still starting.
    if (stretchStamp === null && turnId === null && agent === null) {
      const own = rows.slice(first, last + 1).filter((row) => !isSideRow(row));
      if (!own.some((row) => row.kind === "working" || (row.kind === "feed" && row.live))) {
        stretchStamp =
          own
            .flatMap((row) =>
              row.kind === "work"
                ? row.groupedEntries
                : row.kind === "feed"
                  ? row.groups.flatMap((group) => (group.review === null ? group.entries : []))
                  : [],
            )
            .find((entry) => entry.sentTo !== undefined)?.sentTo ?? null;
      }
    }
    for (let index = first; index <= last; index += 1) {
      const row = rows[index]!;
      const sideTurnId = isSideRow(row) ? sideTurnOf(row) : undefined;
      const answering = answeringTurn(row) !== undefined;
      lines[index] = {
        placement:
          first === last
            ? "single"
            : index > bend
              ? "past"
              : index === first
                ? bend === first
                  ? "single"
                  : "start"
                : index === bend && (!isSideRow(row) || row.kind === "review-arrival")
                  ? "end"
                  : "through",
        agent:
          sideTurnId === undefined
            ? agent
            : answering
              ? answererOf(sideTurnId, agent)
              : row.kind === "message" && row.message.fromAgent !== undefined
                ? row.message.fromAgent.participantId
                : agent,
        turnId: sideTurnId === undefined ? turnId : null,
        heads:
          sideTurnId === undefined || row.kind === "review-group"
            ? index === first
            : headsAnswer.has(index),
        nested: nested.get(index) ?? null,
        echoesAnswer: false,
        asWritten:
          sideTurnId === undefined
            ? stretchStamp
            : answering
              ? (answeredAs.get(sideTurnId) ?? null)
              : row.kind === "message" && row.message.fromAgent !== undefined
                ? askerStamp(row.message)
                : stretchStamp,
      };
    }
  };

  let start = 0;
  while (start < rows.length) {
    const agent = agentOf(rows[start]!);
    if (agent === undefined || !visible[start]) {
      start += 1;
      continue;
    }
    let last = start;
    if (!isAnswer(rows[start]!)) {
      for (let cursor = start + 1; cursor < rows.length; cursor += 1) {
        const row = rows[cursor]!;
        // A review someone else asked for ends the stretch. The answer to
        // your own question lands on the line of the agent that kept working.
        if (
          breaksStretch(row) ||
          (row.kind === "review-arrival" &&
            row.view.askedBy?.participantId !== agent &&
            !(row.view.kind === "ask" && row.view.askedBy === null))
        ) {
          break;
        }
        // An error a Feed keeps often names no turn, and is still its agent's.
        const rowAgent: ReturnType<typeof agentOf> =
          row.kind === "work" && row.kept && turnOf(row) === null ? agent : agentOf(row);
        if (rowAgent === undefined) {
          continue;
        }
        if (
          rowAgent !== agent ||
          modelChanges(row.createdAt) !== modelChanges(rows[start]!.createdAt)
        ) {
          break;
        }
        if (visible[cursor]) {
          last = cursor;
        }
        if (isAnswer(row)) {
          // What its turn did after it (a Feed leaves those steps there), and
          // what it showed there (settleTurnsAboveResponse).
          const answerTurn = turnOf(row);
          for (let after = cursor + 1; after < rows.length; after += 1) {
            const later = rows[after]!;
            if (
              answerTurn === null ||
              (later.kind !== "work" && later.kind !== "feed-update" && !isAnswerPanel(later)) ||
              isSideRow(later) ||
              turnOf(later) !== answerTurn
            ) {
              break;
            }
            if (visible[after]) last = after;
          }
          break;
        }
      }
      // A turn that stopped right after asking another agent keeps that
      // exchange on its line.
      for (let cursor = last + 1; !isAnswer(rows[last]!) && cursor < rows.length; cursor += 1) {
        const row = rows[cursor]!;
        const sideTurnId = isSideRow(row) ? sideTurnOf(row) : undefined;
        if (sideTurnId === undefined) {
          if (visible[cursor]) break;
          continue;
        }
        if (asker.get(sideTurnId) !== agent) {
          break;
        }
        if (visible[cursor]) {
          last = cursor;
        }
      }
    }
    placeStretch(start, last, agent);
    start = last + 1;
  }

  // A side answer no stretch holds is a stretch of its answerer's: its steps
  // and its answer, named at the first of them.
  for (let first = 0; first < rows.length; first += 1) {
    const sideTurnId = answeringTurn(rows[first]!);
    if (sideTurnId === undefined || lines[first] !== undefined || !visible[first]) {
      continue;
    }
    let last = first;
    for (let cursor = first + 1; cursor < rows.length; cursor += 1) {
      const row = rows[cursor]!;
      if (answeringTurn(row) === sideTurnId && lines[cursor] === undefined) {
        if (visible[cursor]) last = cursor;
        continue;
      }
      if (visible[cursor]) break;
    }
    const agent = answererOf(sideTurnId, null);
    for (let index = first; index <= last; index += 1) {
      lines[index] = {
        placement:
          first === last
            ? "single"
            : index === first
              ? "start"
              : index === last && rows[index]!.kind === "message"
                ? "end"
                : "through",
        agent,
        turnId: null,
        heads: index === first,
        nested: null,
        echoesAnswer: false,
        asWritten: answeredAs.get(sideTurnId) ?? null,
      };
    }
    first = last;
  }
  return lines;
}

/** Who wrote a message: as its whole stretch is named, or, on no agent's line, by itself. */
export function messageAuthor(
  row: Extract<MessagesTimelineRow, { kind: "message" }>,
): AgentLineAuthor {
  return {
    agent: row.message.participantId ?? null,
    turnId: row.agentLine?.turnId ?? row.message.turnId ?? null,
    asWritten: row.agentLine?.asWritten ?? authorStamp(row.message),
    brought: row.agentLine?.brought ?? row.message.imported,
  };
}

/** How an assistant message's author was when it wrote the message. */
function authorStamp(message: ChatMessage): MessageAgentModel | null {
  return message.agentModels?.[roomAgentKey(message.participantId)] ?? null;
}

/** How the agent that wrote a request was when it wrote it. */
function askerStamp(message: ChatMessage): MessageAgentModel | null {
  return message.fromAgent === undefined
    ? null
    : (message.agentModels?.[roomAgentKey(message.fromAgent.participantId)] ?? null);
}

/** Another agent's part of a side exchange: its answer, its steps, and how
 *  an agent's request ended. The question, and the line under the user's own
 *  question, stay out. */
function isNestedSideRow(row: MessagesTimelineRow, agent: ThreadParticipantId | null): boolean {
  switch (row.kind) {
    case "message":
      return (
        row.message.sideTurnId !== undefined &&
        row.message.role === "assistant" &&
        (row.message.participantId ?? null) !== agent
      );
    case "work":
      return row.sideTurnId !== undefined;
    case "side-status":
      return row.question.fromAgent !== undefined;
    default:
      return false;
  }
}

/**
 * A finished turn keeps its story where it is: nothing folds, so nothing above
 * the answer moves when the turn ends. The turn's last message becomes its
 * answer and carries the turn's footer, which takes the working row's place at
 * the tail, and the notes before it fade. Settling goes turn by turn, so a turn
 * resumed after a background task leaves the earlier turn's footer in place.
 * A turn that ended without a message has no footer, and its first group keeps
 * the agent tracker. Nor has one an error cut short (readCutShortTurns).
 */
function settleFinishedTurns(
  rows: ReadonlyArray<MessagesTimelineRow>,
  options: {
    readonly isWorking: boolean;
    readonly activeTurnId: TurnId | null;
    readonly cutShortTurns: ReadonlySet<TurnId>;
    readonly turnRequestedAts: ReadonlyArray<string>;
    readonly workspaceRoot: string | undefined;
  },
): MessagesTimelineRow[] {
  const result = [...rows];
  const requestTimes = options.turnRequestedAts
    .map((requestedAt) => Date.parse(requestedAt))
    .filter(Number.isFinite);
  const lastUserIndex = result.findLastIndex(
    (row) => row.kind === "message" && startsExchange(row.message),
  );
  let spanStart = 0;
  let userMessageAt: string | null = null;
  let previousAnswerEndMs = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < result.length; index += 1) {
    const row = result[index]!;
    if (row.kind !== "message") {
      continue;
    }
    if (startsExchange(row.message)) {
      spanStart = index + 1;
      userMessageAt = row.message.createdAt;
      previousAnswerEndMs = Number.NEGATIVE_INFINITY;
      continue;
    }
    // The same signal that keeps the working row up, so the row and the footer
    // swap in one render. A reply the provider did not tie to a turn stays
    // live until the exchange it belongs to ends.
    const running =
      row.message.streaming ||
      (options.isWorking &&
        index > lastUserIndex &&
        (!row.message.turnId || row.message.turnId === options.activeTurnId));
    if (
      row.message.role !== "assistant" ||
      !row.showAssistantCopyButton ||
      running ||
      (row.message.turnId && options.cutShortTurns.has(row.message.turnId))
    ) {
      continue;
    }

    // What the turn did after its last words can still be under them, with
    // what it showed there in between.
    let end = index + 1;
    while (
      row.message.turnId &&
      result[end] !== undefined &&
      (result[end]!.kind === "work" || isAnswerPanel(result[end]!)) &&
      rowTurnId(result[end]!) === row.message.turnId
    ) {
      end += 1;
    }
    const span = [...result.slice(spanStart, index), ...result.slice(index + 1, end)];
    const placeInResult = (offset: number) => {
      const at = spanStart + offset;
      return at < index ? at : at + 1;
    };
    const work = summarizeTurnWork(span, options.workspaceRoot);
    span.forEach((spanRow, offset) => {
      if (spanRow.kind === "message" && spanRow.message.role === "assistant") {
        result[placeInResult(offset)] = { ...spanRow, settledNote: true };
      } else if (
        spanRow.kind === "work" &&
        (spanRow.trackerTurnIds.length > 0 || spanRow.trackerAgentSpawnIds.length > 0)
      ) {
        result[placeInResult(offset)] = {
          ...spanRow,
          trackerTurnIds: [],
          trackerAgentSpawnIds: [],
        };
      }
    });
    const startedAtMs =
      userMessageAt !== null
        ? Date.parse(userMessageAt)
        : resumedTurnStartMs(span, row, requestTimes, previousAnswerEndMs);
    result[index] = {
      ...row,
      turnSummary: {
        workedMs: workedDurationMs(startedAtMs, span, row, requestTimes),
        // The checkpoint diff lands a beat after the turn; until then the
        // turn's own edits are the count.
        editedFileCount: row.assistantTurnDiffSummary?.files.length ?? work.editedFileCount,
        checks: work.checks,
        agentChecks: work.agentChecks,
        trackerTurnIds: work.trackerTurnIds,
        trackerAgentSpawnIds: work.trackerAgentSpawnIds,
      },
    };
    spanStart = end;
    userMessageAt = null;
    previousAnswerEndMs = Date.parse(row.message.completedAt ?? row.message.createdAt);
  }
  return result;
}

/**
 * When a turn with no message of its own started (a Retry, a turn resumed
 * after a background task): at its first request or first activity, whichever
 * came first, so the wait before it is not work.
 */
function resumedTurnStartMs(
  span: ReadonlyArray<MessagesTimelineRow>,
  answer: MessageRow,
  requestTimes: ReadonlyArray<number>,
  previousAnswerEndMs: number,
): number {
  let startedAt = Date.parse(answer.message.createdAt);
  const firstRequest = requestTimes[firstIndexAfter(requestTimes, previousAnswerEndMs)];
  if (firstRequest !== undefined && firstRequest < startedAt) {
    startedAt = firstRequest;
  }
  // Rows run in time order, so the turn's first activity opens its first row.
  const firstRowAt = span[0]?.createdAt ? Date.parse(span[0].createdAt) : Number.NaN;
  return firstRowAt < startedAt ? firstRowAt : startedAt;
}

/**
 * How long the agent worked from the turn's start to its answer. A later turn
 * request in between (a Retry, a turn resumed after a background task) starts
 * the clock again: the wait before it, back to the last thing that happened,
 * is not work.
 */
function workedDurationMs(
  startedAt: number,
  rows: ReadonlyArray<MessagesTimelineRow>,
  answer: MessageRow,
  requestTimes: ReadonlyArray<number>,
): number | null {
  const endedAt = Date.parse(answer.message.completedAt ?? answer.message.createdAt);
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt) {
    return null;
  }
  let idleMs = 0;
  let clockStartedAt = startedAt;
  for (
    let requestIndex = firstIndexAfter(requestTimes, startedAt);
    requestIndex < requestTimes.length && requestTimes[requestIndex]! <= endedAt;
    requestIndex += 1
  ) {
    const requestedAt = requestTimes[requestIndex]!;
    idleMs += requestedAt - lastActivityAtOrBefore(rows, requestedAt, clockStartedAt);
    clockStartedAt = requestedAt;
  }
  return endedAt - startedAt - idleMs;
}

/** The latest thing that happened in `rows` at or before `at`, and no earlier
 *  than `floor`. Rows and their steps run in time order, so the scan stops at
 *  the first one that starts after `at`. A turn request marker is the clock
 *  restarting, not activity. */
function lastActivityAtOrBefore(
  rows: ReadonlyArray<MessagesTimelineRow>,
  at: number,
  floor: number,
): number {
  let latest = floor;
  const consider = (time: string | null | undefined): number => {
    const parsed = time ? Date.parse(time) : Number.NaN;
    if (parsed > latest && parsed <= at) {
      latest = parsed;
    }
    return parsed;
  };
  for (const row of rows) {
    if (row.kind === "work") {
      for (const entry of row.groupedEntries) {
        if (entry.providerLifecyclePhase) {
          continue;
        }
        if (consider(entry.createdAt) > at) {
          return latest;
        }
        consider(entry.completedAt);
      }
      continue;
    }
    if (consider(row.kind === "message" ? row.message.createdAt : row.createdAt) > at) {
      return latest;
    }
    if (row.kind === "message") {
      consider(row.message.completedAt);
    }
  }
  return latest;
}

/** The index of the first time after `after` in ascending `times`. */
function firstIndexAfter(times: ReadonlyArray<number>, after: number): number {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (times[middle]! > after) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return low;
}

/** One name for a file that steps report in full or from the project's folder. */
function editedFileKey(path: string, workspaceRoot: string | undefined): string {
  const plain = (value: string) => value.replaceAll("\\", "/").toLowerCase();
  const key = plain(path).replace(/^\.\//u, "");
  const root = workspaceRoot ? `${plain(workspaceRoot).replace(/\/+$/u, "")}/` : "";
  return root && key.startsWith(root) ? key.slice(root.length) : key;
}

/** What a turn's steps add up to: the files it edited, how its checks ended,
 *  and the agents its groups track. */
function summarizeTurnWork(
  rows: ReadonlyArray<MessagesTimelineRow>,
  workspaceRoot: string | undefined,
): Omit<TurnSummary, "workedMs"> {
  const editedFiles = new Set<string>();
  const checkRuns: {
    readonly result: CheckResult;
    readonly command: string;
    readonly entry: WorkLogEntry;
    readonly onTheSide: boolean;
  }[] = [];
  const trackerTurnIds = new Set<TurnId>();
  const trackerAgentSpawnIds = new Set<string>();
  let handedOffAt = 0;
  for (const row of rows) {
    if (row.kind === "message" && row.message.fromAgent && row.message.sideTurnId === undefined) {
      // An agent handed the turn on. What it ran is not the next one's.
      handedOffAt = checkRuns.length;
    }
    if (row.kind !== "work") {
      continue;
    }
    row.trackerTurnIds.forEach((turnId) => trackerTurnIds.add(turnId));
    row.trackerAgentSpawnIds.forEach((spawnId) => trackerAgentSpawnIds.add(spawnId));
    for (const entry of row.groupedEntries) {
      if (entry.executionState !== "failed") {
        for (const path of entry.changedFiles ?? []) {
          editedFiles.add(editedFileKey(path, workspaceRoot));
        }
      }
      // A check that was blocked never ran, so it has no result.
      const result =
        entry.command && entry.executionState !== "running" && !entry.blocked
          ? commandCheckResult({
              command: entry.command,
              cwd: entry.commandCwd,
              failed: entry.executionState === "failed",
              exitCode: entry.exitCode,
              unfinished: entry.unfinished !== undefined,
              output: entry.outputPreview,
            })
          : null;
      if (result && entry.command && !result.onlyRewrites) {
        const onTheSide = row.sideTurnId !== undefined;
        checkRuns.push({ result, command: entry.command, entry, onTheSide });
      }
    }
  }
  const results = standingCheckResults(checkRuns);
  const unfinished = unfinishedCheckRuns(checkRuns);
  const ownRuns = checkRuns.slice(handedOffAt).filter(({ onTheSide }) => !onTheSide);
  const allOwn = ownRuns.length === checkRuns.length;
  // A check that was started twice without a result is still one check.
  const ownUnfinished = new Map(
    (allOwn ? unfinished : unfinishedCheckRuns(ownRuns)).map((run) => [run.result.key, run]),
  );
  const ownResults = [
    ...(allOwn ? results : standingCheckResults(ownRuns)),
    ...ownUnfinished.values(),
  ];
  const failed = results.filter(({ result }) => result.verdict === "failed").length;
  const passed = results.filter(({ result }) => result.verdict === "passed").length;
  return {
    editedFileCount: editedFiles.size,
    checks:
      // "Checks passed" speaks for all of them, so each one has to be known.
      failed > 0 || (passed > 0 && passed === results.length + unfinished.length)
        ? { passed, failed }
        : null,
    agentChecks: ownResults.map(({ result, command, entry }) => ({
      id: entry.id,
      kinds: checkKindsOfKey(result.key),
      command,
      cwd: entry.commandCwd,
      output: entry.outputPreview,
      verdict: result.verdict,
      unfinished: entry.unfinished,
    })),
    trackerTurnIds: [...trackerTurnIds],
    trackerAgentSpawnIds: [...trackerAgentSpawnIds],
  };
}

/** Labels the lifecycle status may replace on the working anchor. Anything
 *  else — "Waiting for approval", "Reverting checkpoint", "Thinking" — names a
 *  more specific state and keeps priority. */
const GENERIC_ANCHOR_LABELS: ReadonlySet<string> = new Set([
  "Working",
  "Preparing turn",
  "Sending",
]);

const LIFECYCLE_ANCHOR_LABELS = {
  preparing: "Preparing turn",
  "waiting-for-model": "Waiting for model",
  // Dynamic: the entry carries the provider's own wording; this is the fallback.
  "provider-status": "Waiting for model",
} as const satisfies Record<NonNullable<WorkLogEntry["providerLifecyclePhase"]>, string>;

/**
 * Provider lifecycle entries render no rows of their own; the working anchor
 * is the one place connection state is narrated. The visibility pass has
 * already dropped stale lifecycle entries (anything superseded by later
 * concrete activity or a newer phase), so any one still present names the
 * connection's actual current state.
 */
function resolveWorkingAnchorLabel(
  visibleTimelineEntries: ReadonlyArray<TimelineEntry>,
  activeStatusLabel: string | undefined,
): string {
  const fallback = activeStatusLabel ?? "Working";
  if (!GENERIC_ANCHOR_LABELS.has(fallback)) {
    return fallback;
  }
  for (let index = visibleTimelineEntries.length - 1; index >= 0; index -= 1) {
    const timelineEntry = visibleTimelineEntries[index];
    if (timelineEntry?.kind !== "work") {
      continue;
    }
    const phase = timelineEntry.entry.providerLifecyclePhase;
    if (phase) {
      return timelineEntry.entry.providerLifecycleLabel ?? LIFECYCLE_ANCHOR_LABELS[phase];
    }
  }
  return fallback;
}

/**
 * What the working row says, and the thought under it: a specific state when
 * there is one ("Waiting for approval", "Thinking"), else the step running
 * right now in the active exchange ("Reading service.ts"), else "Working".
 * While the agent's one running step is an ask or review another agent is
 * still answering, the row says who it is waiting for: the answer's own row
 * shows what that agent is doing.
 */
function resolveLiveAnchor(
  rows: ReadonlyArray<MessagesTimelineRow>,
  visibleTimelineEntries: ReadonlyArray<TimelineEntry>,
  input: Pick<
    Parameters<typeof deriveMessagesTimelineRows>[0],
    | "activeStatusLabel"
    | "roomAgentNames"
    | "sideAnswers"
    | "openAgentRequestByMessageId"
    | "workingParticipantId"
  >,
  sidePlans: ReadonlyArray<SideExchangePlan>,
): {
  readonly label: string;
  readonly thought: string | null;
} {
  const { roomAgentNames } = input;
  const thought = resolveLiveThought(visibleTimelineEntries);
  const label = resolveWorkingAnchorLabel(visibleTimelineEntries, input.activeStatusLabel);
  if (label !== "Working") {
    return { label, thought };
  }
  const lastUserIndex = rows.findLastIndex(
    (row) => row.kind === "message" && startsExchange(row.message),
  );
  const running = rows.slice(lastUserIndex + 1).flatMap((row) =>
    row.kind === "work"
      ? row.groupedEntries.flatMap((entry) => {
          if (entry.executionState !== "running") return [];
          const step = activityStepFromWorkLogEntry(entry, { roomAgentNames });
          return step ? [{ entry, step }] : [];
        })
      : [],
  );
  const waitedOn =
    running.length === 1
      ? sideAnswerAwaitedBy(running[0]!.entry, input.sideAnswers, input.openAgentRequestByMessageId)
      : null;
  // The box already names each reviewer's step. The tail belongs
  // to the main agent, including while it waits for the whole batch.
  const grouped = sidePlans.find(
    (plan) => plan.reviewGroup && (waitedOn ? plan.view === waitedOn : sideLive(plan.view)),
  )?.reviewGroup;
  if (grouped && (waitedOn || running.length === 0)) {
    const agent = roomAgentNames?.get(roomAgentKey(input.workingParticipantId ?? null));
    const batch = sidePlans.filter((plan) => plan.reviewGroup === grouped);
    const left = batch.filter((plan) => sideLive(plan.view)).length;
    const reviews =
      left > 1 ? `${left} reviews` : batch.length > 1 ? "the last review" : "the review";
    return {
      label: waitedOn
        ? agent
          ? `${agent} is waiting for ${reviews}`
          : `Waiting for ${reviews}`
        : agent
          ? `${agent} is working`
          : label,
      thought,
    };
  }
  // An agent's question has its reply's row in the chat, which shows the
  // answerer's step. The working row says who its agent is waiting for.
  const answerer = waitedOn ? roomAgentNames?.get(roomAgentKey(waitedOn.participantId)) : undefined;
  if (answerer !== undefined) {
    const agent = roomAgentNames?.get(roomAgentKey(input.workingParticipantId ?? null));
    return {
      label: agent ? `${agent} is waiting for ${answerer}` : `Waiting for ${answerer}`,
      thought,
    };
  }
  return {
    label: liveActivityLabel(running.map(({ step }) => step)) ?? label,
    thought,
  };
}

/** The newest words of the thought running right now, when the newest step in
 *  view is one. A step or reply after it means the thought is over. */
function resolveLiveThought(visibleTimelineEntries: ReadonlyArray<TimelineEntry>): string | null {
  const newest = visibleTimelineEntries.findLast(
    (timelineEntry) => timelineEntry.kind !== "work" || !timelineEntry.entry.providerLifecyclePhase,
  );
  return newest?.kind === "work" ? liveThoughtText(newest.entry) : null;
}

/** All foreground commands still running in the exchange in view, oldest first.
 *  Reads from settled rows (just like `resolveLiveAnchor`) so commands already
 *  superseded by later thinking or an assistant reply never count as running. */
function resolveLiveCommands(
  rows: ReadonlyArray<MessagesTimelineRow>,
  roomAgentNames: RoomAgentNames | null | undefined,
): ReadonlyArray<LiveCommandOutput> {
  const lastUserIndex = rows.findLastIndex(
    (row) => row.kind === "message" && startsExchange(row.message),
  );
  const running: LiveCommandOutput[] = [];
  for (const row of rows.slice(lastUserIndex + 1)) {
    if (row.kind !== "work") continue;
    for (const entry of row.groupedEntries) {
      if (entry.itemType !== "command_execution" || entry.executionState !== "running") {
        continue;
      }
      const step = activityStepFromWorkLogEntry(entry, { roomAgentNames });
      running.push({
        id: entry.id,
        toolCallId: entry.toolCallId ?? null,
        label: step?.liveLabel ?? entry.command ?? entry.label,
        startedAt: entry.createdAt,
        streamedOutput: entry.outputPreview ?? null,
        outputUpdatedAt: entry.outputUpdatedAt ?? null,
      });
    }
  }
  return running;
}

/**
 * A spawned agent's own tool calls are not the conversation's activity, so they
 * never reach the chat: not as expanded rows, and not in the receipt's counts.
 * The turn's tracker row says how many agents ran and the rail's Agents tab owns
 * what each of them did. The entries themselves are untouched — every other
 * reader of the work log still sees them.
 */
function isSubagentAttributedEntry(entry: TimelineEntry): boolean {
  return entry.kind === "work" && entry.entry.sourceAgentThreadId !== undefined;
}

/**
 * Agent lifecycle plumbing: the spawn/poll/close tool calls the main model makes
 * to run an agent, and the provider's own task stream for one. None of it is
 * work the conversation should narrate — the turn's tracker row says how many
 * agents ran, each finished agent files exactly one receipt, and the Agents tab
 * owns the detail. So the entries never render and never count, but they are not
 * discarded either: they stay on the row as its anchor, because a turn that only
 * delegated still has to carry that tracker.
 *
 * Both signals are payload-level, not label text: `collab_agent_tool_call` is
 * the item type every provider's agent tool call projects under (Codex's
 * `spawnAgent`/`wait`/`sendInput`/`closeAgent`, Claude's `Agent`/`Task`), and a
 * task activity is only an agent's when it carries that agent's identity —
 * Claude's background bash tasks share the activity kinds and stay.
 */
function isAgentLifecycleEntry(entry: TimelineEntry): boolean {
  if (entry.kind !== "work") {
    return false;
  }
  const { itemType, activityKind, subagentTask } = entry.entry;
  if (itemType === "collab_agent_tool_call") {
    return true;
  }
  return (
    (activityKind === "task.progress" || activityKind === "task.completed") &&
    subagentTask !== undefined
  );
}

/** The spawn call ids a turnless group's rows reference: an agent's own task
 *  rows name their spawn through `subagentTask.toolUseId`, and the spawn's
 *  collab tool item names itself through `toolCallId`. */
function deriveTrackerAgentSpawnIds(
  groupedEntries: ReadonlyArray<WorkLogEntry>,
  agentAnchorEntries: ReadonlyArray<WorkLogEntry>,
): string[] {
  const spawnIds: string[] = [];
  for (const entry of [...groupedEntries, ...agentAnchorEntries]) {
    const spawnId =
      entry.subagentTask?.toolUseId ??
      (entry.itemType === "collab_agent_tool_call" ? entry.toolCallId : undefined);
    if (spawnId && !spawnIds.includes(spawnId)) {
      spawnIds.push(spawnId);
    }
  }
  return spawnIds;
}

/**
 * A turn's response reads as its final word, and what the turn made for the
 * reader sits with it. Left in recorded order, two things break that:
 *
 * - Turn-end bookkeeping (the checkpoint's changed-files activity, a tool
 *   event that settles late) is recorded after the assistant message and
 *   would render below it.
 * - A panel (isAnswerPanel: a page, an app, a plan, a command card) stands
 *   where the agent showed it, which is among its steps when it kept working
 *   afterwards.
 *
 * For every settled turn, work entries trailing the turn's last assistant
 * message move to just above that message, and the turn's panels move there
 * after them: the steps, then the panels, then the reply. A settled panel
 * stands at its reply in time as well, so what the timeline places by time (a
 * side exchange) falls where it was asked, above the pair, never between a
 * panel and its reply. One you wrote back to partway through the turn, or
 * answered a question about, stays above what you wrote. One shown after the
 * turn's last words stays under them when the agent worked on after those
 * words: the turn stopped without a reply, and they introduced the panel.
 *
 * With `inPlace` (a Feed) steps stay where they happened, under the note they
 * came with: a turn that stops keeps the steps in view that were. So does a
 * turn an error cut short, which has no reply to put them above.
 *
 * The turn named by `activeTurnId` keeps raw order. While it is still
 * working, activity that starts after a streamed commentary segment really
 * is the newest thing and belongs below it, a panel shows where it was
 * published, and no message can be called the reply yet. A panel also stays
 * put while its turn's last message is still streaming, whatever the turn is
 * called.
 */
function settleTurnsAboveResponse(
  entries: TimelineEntry[],
  activeTurnId: TurnId | null,
  {
    inPlace,
    incompleteTurnIds,
    cutShortTurns,
  }: {
    readonly inPlace: boolean;
    readonly incompleteTurnIds: ReadonlySet<TurnId> | undefined;
    readonly cutShortTurns: ReadonlySet<TurnId>;
  },
): TimelineEntry[] {
  const lastAssistantIndexByTurn = new Map<TurnId, number>();
  /** Where you last wrote, as of each entry. */
  const wroteAt: number[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    wroteAt.push(
      entry.kind === "message" && entry.message.sideTurnId === undefined && userWrote(entry.message)
        ? index
        : (wroteAt.at(-1) ?? -1),
    );
    if (entry.kind !== "message" || entry.message.role !== "assistant") {
      continue;
    }
    const turnId = entry.message.turnId;
    if (turnId != null && turnId !== activeTurnId && !cutShortTurns.has(turnId)) {
      lastAssistantIndexByTurn.set(turnId, index);
    }
  }
  if (lastAssistantIndexByTurn.size === 0) {
    return entries;
  }

  /** Whether a turn did more after its last words than show a panel. Taken as
   *  so while its steps are still on their way, so they move nothing. */
  const workedOn = (turnId: TurnId, anchorIndex: number) =>
    incompleteTurnIds?.has(turnId) === true ||
    entries
      .slice(anchorIndex + 1)
      .some((entry) =>
        entry.kind === "workflow-run"
          ? entry.run.turnId === turnId
          : entry.kind === "work" && entry.entry.turnId === turnId && isOwnWork(entry.entry),
      );

  const trailingWorkByAnchorIndex = new Map<number, TimelineEntry[]>();
  const panelsByAnchorIndex = new Map<number, TimelineEntry[]>();
  const movedIndices = new Set<number>();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const turnId = entry.kind === "work" ? entry.entry.turnId : panelTurnId(entry);
    if (turnId == null) {
      continue;
    }
    const anchorIndex = lastAssistantIndexByTurn.get(turnId);
    if (anchorIndex === undefined) {
      continue;
    }
    if (entry.kind === "work") {
      if (index > anchorIndex && !inPlace) {
        const trailing = trailingWorkByAnchorIndex.get(anchorIndex) ?? [];
        trailing.push(entry);
        trailingWorkByAnchorIndex.set(anchorIndex, trailing);
        movedIndices.add(index);
      }
      continue;
    }
    const reply = entries[anchorIndex]!;
    if (
      (reply.kind === "message" && reply.message.streaming) ||
      wroteAt[index] !== wroteAt[anchorIndex] ||
      (index > anchorIndex && workedOn(turnId, anchorIndex))
    ) {
      continue;
    }
    const panels = panelsByAnchorIndex.get(anchorIndex) ?? [];
    panels.push(
      entry.createdAt === reply.createdAt ? entry : { ...entry, createdAt: reply.createdAt },
    );
    panelsByAnchorIndex.set(anchorIndex, panels);
    movedIndices.add(index);
  }
  if (movedIndices.size === 0) {
    return entries;
  }

  const result: TimelineEntry[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    if (movedIndices.has(index)) {
      continue;
    }
    result.push(
      ...(trailingWorkByAnchorIndex.get(index) ?? []),
      ...(panelsByAnchorIndex.get(index) ?? []),
      entries[index]!,
    );
  }
  // A panel already at its reply, in place and in time, moved nowhere.
  return result.every((entry, index) => entry === entries[index]) ? entries : result;
}

/** The turn that showed a panel (isAnswerPanel); null for anything else. */
function panelTurnId(entry: TimelineEntry): TurnId | null {
  switch (entry.kind) {
    case "page":
      return entry.page.turnId;
    case "mcp-app":
      return entry.app.turnId;
    case "proposed-plan":
      return entry.proposedPlan.turnId;
    case "command-request":
      return entry.request.turnId;
    default:
      return null;
  }
}

function deriveVisibleTimelineEntries(input: {
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly isWorking: boolean;
  readonly activeTurnId?: TurnId | null;
}): TimelineEntry[] {
  // Agent lifecycle entries stay in this pass: they still count as concrete turn
  // activity for the provider-lifecycle row's own visibility, and the grouping
  // step below is what parks them out of sight. Live agent commentary leaves
  // here entirely: it renders nothing, and its timestamp moves with every
  // streamed update — left in, it would split and re-merge the turn's work
  // groups as the agent streams, flickering the activity receipt in and out.
  const timelineEntries = input.timelineEntries.filter(
    (entry) => !isSubagentAttributedEntry(entry) && entry.kind !== "subagent-live",
  );
  const visibleByIndex = Array.from({ length: timelineEntries.length }, () => true);
  let hasLaterProviderLifecycle = false;
  let hasLaterConcreteTurnActivity = false;
  const laterConcreteTurnIds = new Set<TurnId>();

  for (let index = timelineEntries.length - 1; index >= 0; index -= 1) {
    const timelineEntry = timelineEntries[index];
    if (!timelineEntry) {
      continue;
    }

    if (timelineEntry.kind === "work" && timelineEntry.entry.providerLifecyclePhase) {
      visibleByIndex[index] = shouldShowProviderLifecycleWorkEntry(timelineEntry.entry, input, {
        hasLaterProviderLifecycle,
        hasLaterConcreteTurnActivity,
        laterConcreteTurnIds,
      });
    }

    if (timelineEntry.kind === "work" && timelineEntry.entry.providerLifecyclePhase) {
      hasLaterProviderLifecycle = true;
    }

    const concreteTurnId = concreteTimelineEntryTurnId(timelineEntry);
    if (concreteTurnId !== undefined) {
      hasLaterConcreteTurnActivity = true;
      if (concreteTurnId !== null) {
        laterConcreteTurnIds.add(concreteTurnId);
      }
    }
  }

  return timelineEntries.filter((_, index) => visibleByIndex[index]);
}

function shouldShowProviderLifecycleWorkEntry(
  entry: WorkLogEntry,
  input: {
    readonly isWorking: boolean;
    readonly activeTurnId?: TurnId | null;
  },
  later: {
    readonly hasLaterProviderLifecycle: boolean;
    readonly hasLaterConcreteTurnActivity: boolean;
    readonly laterConcreteTurnIds: ReadonlySet<TurnId>;
  },
): boolean {
  if (!input.isWorking) {
    return false;
  }

  const activeTurnId = input.activeTurnId ?? null;
  if (entry.providerLifecyclePhase === "preparing") {
    return (
      !later.hasLaterProviderLifecycle && !hasLaterConcreteTurnActivityForTurn(later, activeTurnId)
    );
  }

  if (activeTurnId !== null && entry.turnId !== activeTurnId) {
    return false;
  }
  return !hasLaterConcreteTurnActivityForTurn(later, activeTurnId ?? entry.turnId ?? null);
}

function hasLaterConcreteTurnActivityForTurn(
  later: {
    readonly hasLaterConcreteTurnActivity: boolean;
    readonly laterConcreteTurnIds: ReadonlySet<TurnId>;
  },
  turnId: TurnId | null,
): boolean {
  if (turnId === null) {
    return later.hasLaterConcreteTurnActivity;
  }
  return later.laterConcreteTurnIds.has(turnId);
}

/** The turns of rows `start` through `end` (clamped to the list), in row
 *  order. The chat reads it to fetch older turns' steps as they come into view. */
export function timelineRowTurnIds(
  rows: ReadonlyArray<MessagesTimelineRow>,
  start: number,
  end: number,
): TurnId[] {
  const turnIds = new Set<TurnId>();
  for (let index = Math.max(0, start); index <= Math.min(rows.length - 1, end); index += 1) {
    const row = rows[index];
    const turnId = row ? timelineRowTurnId(row) : null;
    if (turnId) {
      turnIds.add(turnId);
    }
  }
  return [...turnIds];
}

function timelineRowTurnId(row: MessagesTimelineRow): TurnId | null | undefined {
  switch (row.kind) {
    case "message":
      return row.message.turnId;
    case "work":
      return row.groupedEntries[0]?.turnId;
    case "proposed-plan":
      return row.proposedPlan.turnId;
    case "subagent-result":
      return row.result.turnId;
    case "workflow-run":
      return row.run.turnId;
    case "mcp-app":
      return row.app.turnId;
    case "feed":
    case "feed-update":
      return row.turnId;
    default:
      return null;
  }
}

function concreteTimelineEntryTurnId(entry: TimelineEntry): TurnId | null | undefined {
  if (entry.kind === "message") {
    return entry.message.role === "assistant" ? (entry.message.turnId ?? null) : undefined;
  }
  if (entry.kind === "work" && !entry.entry.providerLifecyclePhase) {
    return entry.entry.turnId ?? null;
  }
  if (entry.kind === "subagent-result") {
    return entry.result.turnId ?? null;
  }
  if (entry.kind === "workflow-run") {
    return entry.run.turnId;
  }
  if (entry.kind === "mcp-app") {
    return entry.app.turnId;
  }
  return undefined;
}

function markLatestLiveWorkRow(
  rows: MessagesTimelineRow[],
  activeTurnId: TurnId | null,
  activeTurnStartedAt: string | null,
): boolean {
  // The live work group must be the tail of the timeline. Once the assistant
  // emits a message (or any other row) after the work, that work is no longer
  // the current activity — it freezes in place while the working row at the
  // very bottom keeps carrying the turn's live node.
  const lastIndex = rows.length - 1;
  const lastRow = rows[lastIndex];
  if (!lastRow || lastRow.kind !== "work") {
    return false;
  }
  // An anchor-only group has no step to hang the live node on — it renders as the
  // turn's agent tracker, not as a spine — so the standalone working row still
  // has to carry the live node at the bottom.
  if (lastRow.groupedEntries.length === 0) {
    return false;
  }
  // Reasoning and other lifecycle entries arrive without a turn id, so a tail
  // work group that carries no turn association is still treated as the live
  // one rather than handed off to a detached working row.
  const isActiveTurnWork =
    workRowMatchesActiveTurn(lastRow, activeTurnId) ||
    (activeTurnId !== null && lastRow.groupedEntries.every((entry) => entry.turnId === undefined));
  if (!isActiveTurnWork) {
    return false;
  }
  rows[lastIndex] = { ...lastRow, isLive: true, liveStartedAt: activeTurnStartedAt };
  return true;
}

function workRowMatchesActiveTurn(
  row: Extract<MessagesTimelineRow, { kind: "work" }>,
  activeTurnId: TurnId | null,
): boolean {
  if (activeTurnId === null) {
    return true;
  }
  return row.groupedEntries.some((entry) => entry.turnId === activeTurnId);
}

// At a turn boundary, stabilization may keep older objects than the next
// prefix cache does. Recognize either identity on subsequent chunks.
const sourcesByResult = new WeakMap<MessagesTimelineRow[], MessagesTimelineRow[]>();

// A working label and an unfinished answer cannot add a finished tool
// call or clear a sign-in step. Only the author line can change here.
function keepsSharedRows(a: MessagesTimelineRow, b: MessagesTimelineRow) {
  if (a.kind === "working" && b.kind === "working") return true;
  return (
    a.kind === "message" &&
    b.kind === "message" &&
    a.message.role === "assistant" &&
    b.message.role === "assistant" &&
    a.message.streaming &&
    b.message.streaming &&
    a.message.id === b.message.id &&
    a.message.requestId === undefined &&
    b.message.requestId === undefined &&
    a.message.sideTurnId === undefined &&
    b.message.sideTurnId === undefined &&
    a.agentLine?.heads === b.agentLine?.heads
  );
}

/**
 * The rows with each unchanged row's previous object reused, and what they
 * share with every row (timelineRowsShared.ts); `previous` itself while
 * nothing changed.
 */
export function computeStableMessagesTimelineRows(
  rows: MessagesTimelineRow[],
  previous: StableMessagesTimelineRowsState,
): StableMessagesTimelineRowsState {
  const prior = previous.result;
  let start = 0;
  const source = sourcesByResult.get(prior);
  while (start < rows.length && (rows[start] === prior[start] || rows[start] === source?.[start]))
    start++;
  if (start === rows.length && start === prior.length) return previous;

  let changed = rows.length !== prior.length;
  let keepShared = !changed;
  const result = rows.slice();
  for (let i = 0; i < start; i++) result[i] = prior[i]!;
  let suffix: Map<string, MessagesTimelineRow> | undefined;
  const movedRow = (id: string) => {
    if (start === 0) return previous.byId.get(id);
    if (!suffix) {
      suffix = new Map();
      for (let i = start; i < prior.length; i++) suffix.set(prior[i]!.id, prior[i]!);
    }
    return suffix.get(id);
  };
  for (let index = start; index < rows.length; index++) {
    const row = rows[index]!;
    const atIndex = prior[index];
    const old = atIndex?.id === row.id ? atIndex : movedRow(row.id);
    const next = old && (old === row || isRowUnchanged(old, row)) ? old : row;
    result[index] = next;
    if (next !== atIndex) {
      changed = true;
      if (keepShared && (!atIndex || !keepsSharedRows(atIndex, next))) keepShared = false;
    }
  }
  if (!changed) return previous;
  sourcesByResult.set(result, rows);

  // Streaming normally updates rows in place. Build the full index only
  // when a later render needs to find a row that moved.
  let byId: Map<string, MessagesTimelineRow> | undefined;
  return {
    result,
    get byId() {
      if (!byId) {
        byId = new Map();
        for (const row of result) byId.set(row.id, row);
      }
      return byId;
    },
    shared: keepShared ? previous.shared : deriveTimelineRowsShared(result, previous.shared),
  };
}

/** Shallow field comparison per row variant — avoids deep equality cost. */
function isRowUnchanged(a: MessagesTimelineRow, b: MessagesTimelineRow): boolean {
  if (
    a.kind !== b.kind ||
    a.id !== b.id ||
    a.padTop !== b.padTop ||
    !sameAgentLine(a.agentLine, b.agentLine)
  ) {
    return false;
  }

  switch (a.kind) {
    case "working": {
      const bw = b as typeof a;
      return (
        a.createdAt === bw.createdAt &&
        a.label === bw.label &&
        a.thought === bw.thought &&
        a.commands.length === bw.commands.length &&
        a.commands.every((cmd, idx) => {
          const other = bw.commands[idx]!;
          return (
            cmd.id === other.id &&
            cmd.toolCallId === other.toolCallId &&
            cmd.label === other.label &&
            cmd.startedAt === other.startedAt &&
            cmd.streamedOutput === other.streamedOutput &&
            cmd.outputUpdatedAt === other.outputUpdatedAt
          );
        }) &&
        sameIds(a.trackerTurnIds, bw.trackerTurnIds) &&
        sameIds(a.trackerAgentSpawnIds, bw.trackerAgentSpawnIds)
      );
    }

    case "feed": {
      const bf = b as typeof a;
      return (
        a.turnId === bf.turnId &&
        a.participantId === bf.participantId &&
        a.asWritten === bf.asWritten &&
        a.updateCount === bf.updateCount &&
        a.live === bf.live &&
        a.runningGroupId === bf.runningGroupId &&
        a.incomplete === bf.incomplete &&
        a.diff === bf.diff &&
        a.wholeTurn === bf.wholeTurn &&
        a.endsChat === bf.endsChat &&
        a.open === bf.open &&
        a.listEndId === bf.listEndId &&
        a.part === bf.part &&
        sameIds(a.noteIds, bf.noteIds) &&
        sameIds(a.foldedAskIds, bf.foldedAskIds) &&
        a.groups.length === bf.groups.length &&
        a.groups.every((group, index) => sameFeedGroup(group, bf.groups[index]!))
      );
    }

    case "feed-update": {
      const bu = b as typeof a;
      return (
        a.turnId === bu.turnId &&
        a.participantId === bu.participantId &&
        a.partId === bu.partId &&
        a.note === bu.note &&
        a.open === bu.open &&
        a.under === bu.under &&
        a.durationMs === bu.durationMs &&
        sameWorkLogEntries(a.entries, bu.entries)
      );
    }

    case "check-back":
      return a.checkBacks === (b as typeof a).checkBacks;

    case "proposed-plan":
      return a.proposedPlan === (b as typeof a).proposedPlan;

    case "subagent-result":
      return a.result === (b as typeof a).result;

    case "workflow-run":
      return a.run === (b as typeof a).run;

    case "mcp-app":
      return a.app.toolCallId === (b as typeof a).app.toolCallId;

    case "fork-context":
      return a.forkContext === (b as typeof a).forkContext;

    case "moved-in":
      return a.movedIn === (b as typeof a).movedIn;

    case "page":
      return a.page === (b as typeof a).page && a.updated === (b as typeof a).updated;

    case "command-request":
      return a.request === (b as typeof a).request;

    case "note-suggestion":
      return a.suggestion === (b as typeof a).suggestion;

    case "review-arrival": {
      const other = b as typeof a;
      return (
        a.view.question === other.view.question &&
        a.view.answer === other.view.answer &&
        a.view.state === other.view.state &&
        a.view.outcome === other.view.outcome &&
        a.view.endedAt === other.view.endedAt &&
        a.view.error === other.view.error &&
        a.view.participantId === other.view.participantId &&
        a.view.askedBy?.participantId === other.view.askedBy?.participantId &&
        // A live reply's row names the step it is on.
        sameWorkLogEntries(a.view.steps, other.view.steps) &&
        a.delivery?.id === other.delivery?.id &&
        a.expanded === other.expanded
      );
    }
    case "review-group": {
      const other = b as typeof a;
      return (
        a.members.length === other.members.length &&
        a.members.every(({ view }, index) => view.question === other.members[index]!.view.question)
      );
    }
    case "side-status": {
      const bs = b as typeof a;
      return (
        a.state === bs.state &&
        a.error === bs.error &&
        a.participantId === bs.participantId &&
        a.question === bs.question &&
        a.rowId === bs.rowId
      );
    }

    case "work": {
      const bw = b as typeof a;
      return (
        a.sideDetail === bw.sideDetail &&
        a.isLive === bw.isLive &&
        a.liveStartedAt === bw.liveStartedAt &&
        a.inActiveExchange === bw.inActiveExchange &&
        a.folded === bw.folded &&
        a.kept === bw.kept &&
        (a.feedTail === undefined) === (bw.feedTail === undefined) &&
        a.feedTail?.heldAt === bw.feedTail?.heldAt &&
        a.feedTail?.open === bw.feedTail?.open &&
        sameIds(a.trackerTurnIds, bw.trackerTurnIds) &&
        sameIds(a.trackerAgentSpawnIds, bw.trackerAgentSpawnIds) &&
        sameWorkLogEntries(a.groupedEntries, bw.groupedEntries) &&
        sameWorkLogEntries(a.agentAnchorEntries, bw.agentAnchorEntries)
      );
    }

    case "message": {
      const bm = b as typeof a;
      return (
        a.message === bm.message &&
        a.settledNote === bm.settledNote &&
        isTurnSummaryUnchanged(a.turnSummary, bm.turnSummary) &&
        a.showAssistantCopyButton === bm.showAssistantCopyButton &&
        a.assistantCopyStreaming === bm.assistantCopyStreaming &&
        a.assistantTurnInProgress === bm.assistantTurnInProgress &&
        a.assistantModelFallback === bm.assistantModelFallback &&
        a.assistantTurnDiffSummary === bm.assistantTurnDiffSummary &&
        a.revertTurnCount === bm.revertTurnCount &&
        a.sideDetail === bm.sideDetail &&
        a.sideReview === bm.sideReview &&
        a.noteBelow === bm.noteBelow &&
        a.divided === bm.divided &&
        a.underFeed === bm.underFeed
      );
    }
  }
}

function sameFeedGroup(a: FeedGroup, b: FeedGroup): boolean {
  return (
    a.id === b.id &&
    a.review?.state === b.review?.state &&
    a.review?.answer?.id === b.review?.answer?.id &&
    sameWorkLogEntries(a.entries, b.entries)
  );
}

function isTurnSummaryUnchanged(a: TurnSummary | null, b: TurnSummary | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return (
    a.workedMs === b.workedMs &&
    a.editedFileCount === b.editedFileCount &&
    a.checks?.passed === b.checks?.passed &&
    a.checks?.failed === b.checks?.failed &&
    samePlainValue(a.agentChecks, b.agentChecks) &&
    sameIds(a.trackerTurnIds, b.trackerTurnIds) &&
    sameIds(a.trackerAgentSpawnIds, b.trackerAgentSpawnIds)
  );
}

function sameIds(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function samePlainValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!samePlainValue(a[index], b[index])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  const bKeys = Object.keys(bRecord);
  if (aKeys.length !== bKeys.length) return false;
  for (let index = 0; index < aKeys.length; index += 1) {
    const key = aKeys[index]!;
    if (!Object.prototype.hasOwnProperty.call(bRecord, key)) return false;
    if (!samePlainValue(aRecord[key], bRecord[key])) return false;
  }
  return true;
}

function sameWorkLogEntries(
  a: ReadonlyArray<WorkLogEntry>,
  b: ReadonlyArray<WorkLogEntry>,
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (left === right) continue;
    if (
      !left ||
      !right ||
      left.id !== right.id ||
      left.createdAt !== right.createdAt ||
      left.completedAt !== right.completedAt ||
      left.label !== right.label ||
      left.detail !== right.detail ||
      left.tone !== right.tone ||
      left.executionState !== right.executionState ||
      left.outputPreview !== right.outputPreview ||
      left.eventSequence !== right.eventSequence ||
      !samePlainValue(left, right)
    ) {
      return false;
    }
  }
  return true;
}

const MAX_COLLAPSED_USER_MESSAGE_LINES = 8;
const MAX_COLLAPSED_USER_MESSAGE_LENGTH = 600;

/**
 * How a message row is drawn (TimelineRowContent): the agent's own answer, a
 * message from another thread or from an agent outside Threadlines, the
 * line a restart leaves, the user's message, an agent's invite or side reply,
 * or a message one room agent wrote to another. Null draws nothing. Find in chat reads the same
 * choice to know what text the row shows.
 */
export type TimelineMessageView =
  | "assistant"
  | "thread-message"
  | "outside-message"
  /**
   * Threadlines wrote it for the agent: after a move, for a pull request
   * watch, or once the user let it read chats.
   */
  | "threadlines-message"
  /** Threadlines had the agent pick its work back up after a restart. */
  | "restart"
  | "user"
  | "invite"
  | "side-answer-reply"
  | "agent-message";

export function timelineMessageView(
  message: Pick<
    ChatMessage,
    | "id"
    | "role"
    | "fromThread"
    | "fromOutside"
    | "fromAgent"
    | "requestKind"
    | "requestId"
    | "afterMove"
    | "pullRequestWatch"
    | "trigger"
  >,
  sideAnswerRequests: { has(requestId: NonNullable<ChatMessage["requestId"]>): boolean },
): TimelineMessageView | null {
  if (message.role === "assistant") return "assistant";
  if (message.role !== "user") return null;
  if (message.fromThread !== undefined) return "thread-message";
  if (message.fromOutside !== undefined) return "outside-message";
  if (message.afterMove || message.pullRequestWatch || isChatReadAnswerMessage(message.id)) {
    return "threadlines-message";
  }
  if (message.fromAgent === undefined) {
    return message.trigger === "serverRestart" ? "restart" : "user";
  }
  if (message.requestKind === "invite") return "invite";
  if (
    message.requestKind === "reply" &&
    message.requestId !== undefined &&
    sideAnswerRequests.has(message.requestId)
  ) {
    return "side-answer-reply";
  }
  return "agent-message";
}

/**
 * The message a scheduled task's run started its thread with: the thread's
 * first message of the user's own (not one another agent or thread sent).
 * Null when there is none yet.
 */
export function scheduledRunMessageId(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ChatMessage["id"] | null {
  for (const entry of timelineEntries) {
    if (entry.kind !== "message") continue;
    if (entry.message.role !== "user") continue;
    return entry.message.fromThread === undefined &&
      entry.message.fromAgent === undefined &&
      entry.message.fromOutside === undefined
      ? entry.message.id
      : null;
  }
  return null;
}

/** Longest one-line message agents send each other that shows whole, not folded. */
const AGENT_MESSAGE_UNFOLDED_MAX_LENGTH = 120;

/**
 * A message agents send each other shows folded to its first line, unless
 * that line is all of it (agentMessageFolds.ts).
 */
export function foldsAgentMessage(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.includes("\n") || trimmed.length > AGENT_MESSAGE_UNFOLDED_MAX_LENGTH;
}

/** A long message of yours shows folded, behind a fade and a way to open it. */
export function shouldCollapseUserMessage(text: string): boolean {
  if (text.trim().length === 0) {
    return false;
  }
  return (
    text.length > MAX_COLLAPSED_USER_MESSAGE_LENGTH ||
    text.split("\n").length > MAX_COLLAPSED_USER_MESSAGE_LINES
  );
}

// How tall a row draws, guessed from its data, for the rows the list has not
// drawn yet. Left alone, the list guesses from the average of the rows it has
// measured: long answers make it guess high for a step or a message that just
// started streaming, which then shrinks as soon as it lands, and a phone
// scrolled to the bottom snaps back by the difference. The average also moves
// with every row measured, shifting every undrawn row above the reader. These
// guesses stay put, and follow how the rows render in MessagesTimeline.tsx
// closely enough; the list measures each row once it draws it.
const TEXT_LINE_PX = 23;
const TEXT_CHAR_PX = 6.5;
const CODE_CHAR_PX = 7.2;
const CODE_BLOCK_HORIZONTAL_CHROME_PX = 55;
const CODE_BLOCK_VERTICAL_CHROME_PX = 28;
const CODE_BLOCK_MARGIN_PX = 10;
const PARAGRAPH_GAP_PX = 11;
const LIST_INDENT_PX = 22;
const LIST_ITEM_GAP_PX = 4;
const BLOCKQUOTE_INDENT_PX = 16;
const STEP_LINE_PX = 20;
const AUTHOR_LINE_PX = 20;

const rowHeightEstimates = new WeakMap<
  MessagesTimelineRow,
  { readonly width: number; readonly hasAuthorLine: boolean; readonly height: number }
>();

export interface TimelineRowHeightEstimateOptions {
  /** True when the row renders an AgentAuthorLine header above its content. */
  readonly hasAuthorLine?: boolean;
}

/** The moved-here boundary (MovedInTimelineRow): an 18px line and the row's 16px bottom padding. */
const MOVED_IN_ROW_ESTIMATED_PX = 34;
/** Each line under it: what came along, and each thing that didn't. */
const MOVED_IN_LINE_PX = 18;

/** A restart's line, closed (RestartTimelineRow): 18px and the row's 16px bottom padding. */
const RESTART_ROW_ESTIMATED_PX = 34;

/**
 * What the line a restart leaves in the chat says: the agent picked its work
 * back up at `time`, or why it didn't. `failed`: that turn failed, and may
 * never have reached the agent.
 */
export function restartLine(
  message: Pick<ChatMessage, "notSent" | "agentModels">,
  time: string,
  failed = false,
): string {
  const primary = message.agentModels?.primary;
  if (message.notSent) {
    // A switch with a reset fallback can fail while it is being prepared.
    return primary?.resetAfterSwitch !== undefined
      ? "Threadlines restarted, account switch skipped, nothing sent"
      : "Threadlines restarted, not picked back up because you wrote first";
  }
  if (failed) return "Threadlines restarted, tried to pick back up";
  if (primary?.automaticSwitchFrom === undefined) {
    return `Threadlines restarted, picked back up at ${time}`;
  }
  const where = primary.automaticSwitchFromModel === undefined ? "another account" : "a backup";
  return `Threadlines restarted, picked back up on ${where} at ${time}`;
}

/**
 * What came along with a thread that moved here, as the line under its
 * boundary says it: "Its goal · 2 queued messages · auto-fix for #212".
 * Null when nothing did.
 */
export function movedInBroughtLine(brought: ReadonlyArray<string>): string | null {
  if (brought.length === 0) return null;
  const line = brought.join(" · ");
  return `${line.charAt(0).toUpperCase()}${line.slice(1)}`;
}

/** The guessed height of `row` in a timeline `width` pixels wide. */
export function estimateTimelineRowHeight(
  row: MessagesTimelineRow,
  width: number,
  options?: TimelineRowHeightEstimateOptions,
): number {
  const hasAuthorLine =
    options?.hasAuthorLine ??
    (row.kind === "message" &&
      row.message.role === "assistant" &&
      row.message.sideTurnId !== undefined);
  const cached = rowHeightEstimates.get(row);
  if (cached?.width === width && cached.hasAuthorLine === hasAuthorLine) {
    return cached.height;
  }
  const content = estimateRowContentHeight(row, width, hasAuthorLine);
  // A row that draws nothing drops its padding too.
  const height = content > 0 && row.padTop ? content + 8 : content;
  rowHeightEstimates.set(row, { width, hasAuthorLine, height });
  return height;
}

function estimateRowContentHeight(
  row: MessagesTimelineRow,
  width: number,
  hasAuthorLine: boolean,
): number {
  // The list's side padding, then the rows' 56rem column and its own padding.
  const column = Math.min(width - (width < 640 ? 24 : 40), 896) - 16;
  // Every TimelineRowContent reserves pl-5 (20px) for the agent lane, or pl-10
  // (40px) when nested under a side answer.
  const laneWidth = row.agentLine?.nested
    ? (row.kind === "work" || row.kind === "message") && row.sideDetail
      ? 56
      : 40
    : 20;
  const contentWidth = Math.max(120, column - laneWidth);
  switch (row.kind) {
    case "message": {
      if (row.message.role === "assistant") {
        const hasChangedFiles =
          !row.assistantTurnInProgress && (row.assistantTurnDiffSummary?.files.length ?? 0) > 0;
        const authorLineHeight = hasAuthorLine ? AUTHOR_LINE_PX : 0;
        const footer = hasAnswerFooter(row);
        const bottomPadding = footer ? 8 : 4;
        return (
          4 +
          (row.divided ? 8 : 0) +
          bottomPadding +
          authorLineHeight +
          estimateMarkdownHeight(row.message.text, Math.max(100, contentWidth - 8)) +
          (footer ? 6 + 28 : 0) +
          // The turn's changes, a card whose header wraps on a phone.
          (hasChangedFiles ? (contentWidth < 430 ? 110 : 88) : 0)
        );
      }
      if (row.message.fromAgent !== undefined && row.message.sideTurnId !== undefined) {
        // An agent's question on the side: one step, up to three 20px lines
        // until it is opened.
        return 4 + 20 * Math.min(3, estimateTextLines(row.message.text, contentWidth - 40));
      }
      if (
        row.message.role === "user" &&
        (row.message.fromAgent !== undefined ||
          row.message.fromThread !== undefined ||
          row.message.fromOutside !== undefined ||
          row.message.pullRequestWatch === true ||
          row.message.afterMove === true ||
          isChatReadAnswerMessage(row.message.id))
      ) {
        // An agent's message to another, or Threadlines' own to the agent:
        // a meta line over its text, no bubble, or over its first line
        // while it shows folded.
        return foldsAgentMessage(row.message.text)
          ? 28 + TEXT_LINE_PX
          : 28 + estimateMarkdownHeight(row.message.text, Math.max(100, contentWidth - 24));
      }
      if (row.message.role === "user" && row.message.trigger === "serverRestart") {
        return RESTART_ROW_ESTIMATED_PX;
      }
      if (row.message.role === "user") {
        const reply = row.message.questionReply;
        // The bubble takes 80% of the content box, less its padding.
        const bubbleWidth = Math.max(80, contentWidth * 0.8 - 34);
        if (reply) return 78 + estimateQuestionReplyHeight(reply, bubbleWidth);
        const text = deriveDisplayedUserMessageState(row.message.text, {
          hasAttachments: (row.message.attachments?.length ?? 0) > 0,
        }).visibleText;
        const images = row.message.attachments?.some((attachment) => attachment.type === "image")
          ? 228
          : 0;
        const files = row.message.attachments?.some((attachment) => attachment.type === "file")
          ? 36
          : 0;
        // A link or note under the bubble takes 10px of its gap (pb-1.5).
        const gap = row.noteBelow ? -10 : 0;
        if (shouldCollapseUserMessage(text)) {
          return 252 + images + files + gap;
        }
        return 78 + gap + estimateTextLines(text, bubbleWidth) * TEXT_LINE_PX + images + files;
      }
      return 0;
    }
    case "work": {
      if (row.feedTail) {
        const { listed, behind, pictured } = feedTailSteps(row.groupedEntries, row.feedTail);
        if (listed.length === 0) return 0;
        const drawn = row.feedTail.open ? [...listed, ...behind] : listed;
        const hasPictures = (entry: WorkLogEntry) => (entry.images?.length ?? 0) > 0;
        const strips = drawn.filter((entry) => hasPictures(entry) && !pictured.includes(entry));
        return (
          10 +
          STEP_LINE_PX * (drawn.length + (behind.length > 0 ? 1 : 0)) +
          (pictured.some(hasPictures) ? 59 : 0) +
          63 * strips.length
        );
      }
      // A running step shows on the working row, not here. A folded stretch
      // is one line. The one the agent is on shows its newest steps, each on a
      // line, under one line for whatever came before them; a finished thought
      // never takes a line of its own.
      let steps = 0;
      let thoughts = 0;
      for (const entry of row.groupedEntries) {
        if (entry.executionState === "running" || isSilentWorkLogEntry(entry)) {
          continue;
        }
        if (entry.tone === "thinking") {
          thoughts += 1;
        } else {
          steps += 1;
        }
      }
      if (steps + thoughts === 0) {
        return 0;
      }
      const lines = row.folded
        ? 1
        : Math.min(steps, OPEN_TAIL_LINES) + (steps > OPEN_TAIL_LINES || thoughts > 0 ? 1 : 0);
      return 10 + (hasAuthorLine ? AUTHOR_LINE_PX : 0) + STEP_LINE_PX * lines;
    }
    case "feed": {
      const bars = !row.incomplete && row.groups.length > 0;
      return 2 + AUTHOR_LINE_PX + 4 + (bars ? 46 + 24 : 0);
    }
    case "feed-update": {
      const lines =
        row.note === null
          ? 0
          : Math.min(2, estimateTextLines(row.note.text, Math.max(100, contentWidth - 88)));
      const steps = row.entries.filter((entry) => entry.executionState !== "running").length;
      return (
        9 +
        (row.under === "note" ? 0 : 9) +
        21 * lines +
        (steps > 0 ? 18 : 0) +
        (row.open ? 6 + STEP_LINE_PX * steps : 0)
      );
    }
    case "working":
      return row.thought || row.commands.length > 0 ? 46 : 30;
    case "check-back":
      return 46;
    case "note-suggestion":
      // Its title line and its one line, closed.
      return 48;
    case "subagent-result":
      // Its name line and its report line, in the block's padding.
      return 54;
    case "workflow-run":
      return estimateWorkflowRunCardHeight(row.run);
    case "mcp-app":
      // Its title line and the app at its starting height (McpAppCard).
      return MCP_APP_CARD_ESTIMATED_PX;
    case "fork-context":
      return 90;
    case "moved-in": {
      // Under the rule, inside its 48px side padding, in the line's smaller type.
      const lineWidth = Math.max(80, (contentWidth - 48) * (12 / 13));
      const brought = movedInBroughtLine(row.movedIn.brought);
      const lines =
        (brought === null ? 0 : estimateTextLines(brought, lineWidth)) +
        row.movedIn.left.reduce((sum, sentence) => sum + estimateTextLines(sentence, lineWidth), 0);
      return MOVED_IN_ROW_ESTIMATED_PX + (lines > 0 ? 2 + lines * MOVED_IN_LINE_PX : 0);
    }
    case "proposed-plan":
      return 240;
    case "page":
      return estimateAgentPageRowHeight(row, contentWidth);
    case "command-request":
      // Header, reason, the command's lines, the folder line and the buttons.
      return 150 + 20 * Math.min(row.request.command.split("\n").length, 12);
    case "review-group": {
      const { fromAgent, text } = row.members[0]!.view.question;
      return fromAgent ? 42 : 40 + (text.length * 7 > contentWidth ? 40 : 20);
    }
    case "review-arrival": {
      // Open, a line under the row says why it ended (ReviewArrival).
      const { view } = row;
      const outcome =
        row.expanded &&
        !sideLive(view) &&
        (view.answer === null ||
          (view.kind === "ask" &&
            view.askedBy !== null &&
            ["stopped", "timeout", "cancelled"].includes(view.question.requestOutcome ?? "")));
      return (width < 512 ? 56 : 36) + (outcome ? 24 : 0);
    }
    case "side-status":
      // One 16px line, then pb-2.
      return 24;
  }
}

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const TABLE_DELIMITER_RE = /^\s*\|?[\s:-]+\|[\s|:-]*$/;
const TABLE_ROW_RE = /^\s*\|/;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+/;
const HEADING_RE = /^\s*#{1,6}\s+/;
const BLOCKQUOTE_RE = /^\s*>\s?/;
const MARKDOWN_LINK_RE = /!?\[([^\]]*)\]\(([^)]*)\)/g;

/**
 * Rendered character count of a markdown prose line, stripping link targets
 * (such as long file:// URLs that draw as short filename chips) and bold/strike
 * markers so narrow phone viewports do not over-estimate paragraph wraps.
 */
function visibleMarkdownLineLength(line: string): number {
  const withoutLinks = line.replace(MARKDOWN_LINK_RE, (_match, label: string, url: string) =>
    url.startsWith("file:") ? `${label}   ` : label,
  );
  const withoutEmphasis = withoutLinks.replace(/\*\*|__|~~/g, "");
  return withoutEmphasis.length;
}

/**
 * Estimated rendered height in px of assistant markdown text in a box `widthPx`
 * wide. Accounts for fenced code blocks (narrower wrapped inner width, padding
 * chrome, no fence lines), soft-wrapped CommonMark paragraphs, list indentation,
 * table dividers, collapsed blank lines, and hidden markdown link URLs.
 */
function estimateMarkdownHeight(text: string, widthPx: number): number {
  if (text.length === 0) {
    return 0;
  }
  const proseCharsPerLine = Math.max(1, widthPx / TEXT_CHAR_PX - 3);
  const listCharsPerLine = Math.max(1, Math.max(80, widthPx - LIST_INDENT_PX) / TEXT_CHAR_PX - 3);
  const quoteCharsPerLine = Math.max(
    1,
    Math.max(80, widthPx - BLOCKQUOTE_INDENT_PX) / TEXT_CHAR_PX - 3,
  );
  const codeCharsPerLine = Math.max(
    1,
    Math.max(60, widthPx - CODE_BLOCK_HORIZONTAL_CHROME_PX) / CODE_CHAR_PX,
  );

  let height = 0;
  let hasContent = false;
  let pendingGapPx = 0;
  let previousWasListItem = false;
  let proseBufferLength = 0;
  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;

  const flushProseBuffer = () => {
    if (proseBufferLength <= 0) {
      return;
    }
    height += Math.max(1, Math.ceil(proseBufferLength / proseCharsPerLine)) * TEXT_LINE_PX;
    proseBufferLength = 0;
    hasContent = true;
  };

  for (const rawLine of text.split("\n")) {
    const fenceMatch = FENCE_RE.exec(rawLine);
    if (fenceChar !== null) {
      if (
        fenceMatch !== null &&
        fenceMatch[1]![0] === fenceChar &&
        fenceMatch[1]!.length >= fenceLength &&
        rawLine.slice(fenceMatch[0].length).trim().length === 0
      ) {
        fenceChar = null;
        fenceLength = 0;
        pendingGapPx = Math.max(pendingGapPx, CODE_BLOCK_MARGIN_PX);
      } else {
        const wrappedLines =
          rawLine.length === 0 ? 1 : Math.ceil(rawLine.length / codeCharsPerLine);
        height += wrappedLines * TEXT_LINE_PX;
      }
      continue;
    }

    if (fenceMatch !== null) {
      flushProseBuffer();
      if (hasContent) {
        height += Math.max(pendingGapPx, CODE_BLOCK_MARGIN_PX);
      }
      pendingGapPx = 0;
      hasContent = true;
      previousWasListItem = false;
      fenceChar = fenceMatch[1]![0] as "`" | "~";
      fenceLength = fenceMatch[1]!.length;
      height += CODE_BLOCK_VERTICAL_CHROME_PX;
      continue;
    }

    if (rawLine.trim().length === 0) {
      flushProseBuffer();
      if (hasContent) {
        pendingGapPx = Math.max(pendingGapPx, PARAGRAPH_GAP_PX);
      }
      previousWasListItem = false;
      continue;
    }

    if (TABLE_DELIMITER_RE.test(rawLine)) {
      flushProseBuffer();
      continue;
    }

    const listMatch = LIST_ITEM_RE.exec(rawLine);
    if (listMatch !== null) {
      flushProseBuffer();
      if (pendingGapPx > 0) {
        height += pendingGapPx;
        pendingGapPx = 0;
      }
      if (previousWasListItem) {
        height += LIST_ITEM_GAP_PX;
      }
      const visibleLength = visibleMarkdownLineLength(rawLine.slice(listMatch[0].length));
      height += Math.max(1, Math.ceil(visibleLength / listCharsPerLine)) * TEXT_LINE_PX;
      previousWasListItem = true;
      hasContent = true;
      continue;
    }

    const headingMatch = HEADING_RE.exec(rawLine);
    if (headingMatch !== null) {
      flushProseBuffer();
      previousWasListItem = false;
      if (pendingGapPx > 0) {
        height += pendingGapPx;
        pendingGapPx = 0;
      }
      const visibleLength = visibleMarkdownLineLength(rawLine.slice(headingMatch[0].length));
      height += Math.max(1, Math.ceil(visibleLength / proseCharsPerLine)) * TEXT_LINE_PX;
      hasContent = true;
      continue;
    }

    const quoteMatch = BLOCKQUOTE_RE.exec(rawLine);
    if (quoteMatch !== null) {
      flushProseBuffer();
      previousWasListItem = false;
      if (pendingGapPx > 0) {
        height += pendingGapPx;
        pendingGapPx = 0;
      }
      const visibleLength = visibleMarkdownLineLength(rawLine.slice(quoteMatch[0].length));
      height += Math.max(1, Math.ceil(visibleLength / quoteCharsPerLine)) * TEXT_LINE_PX;
      hasContent = true;
      continue;
    }

    if (TABLE_ROW_RE.test(rawLine)) {
      flushProseBuffer();
      previousWasListItem = false;
      if (pendingGapPx > 0) {
        height += pendingGapPx;
        pendingGapPx = 0;
      }
      const visibleLength = visibleMarkdownLineLength(rawLine);
      height += Math.max(1, Math.ceil(visibleLength / proseCharsPerLine)) * TEXT_LINE_PX;
      hasContent = true;
      continue;
    }

    previousWasListItem = false;
    if (pendingGapPx > 0) {
      height += pendingGapPx;
      pendingGapPx = 0;
    }
    const hardBreak = rawLine.endsWith("  ") || rawLine.endsWith("\\");
    const visibleLength = visibleMarkdownLineLength(rawLine.trim());
    if (visibleLength > 0) {
      proseBufferLength += (proseBufferLength > 0 ? 1 : 0) + visibleLength;
    }
    if (hardBreak) {
      flushProseBuffer();
    }
  }

  flushProseBuffer();
  return height;
}

/** An answer to an agent's questions as it shows folded (QuestionReply.tsx):
 *  each question in small text, up to three lines, over its answer. */
function estimateQuestionReplyHeight(reply: QuestionReply, widthPx: number): number {
  const items = reply.items.reduce((height, item) => {
    const question = Math.min(3, estimateTextLines(foldedQuestion(item.question), widthPx * 1.15));
    // Answers stand past their glyph, 4px apart.
    const answers = questionAnswerText(item);
    const picks = item.answer === "picked" ? answers.split("\n").length : answers ? 1 : 0;
    return (
      height + question * 18 + estimateTextLines(answers, widthPx - 22) * TEXT_LINE_PX + picks * 4
    );
  }, 0);
  const chat =
    reply.chatReply === null ? 0 : 6 + estimateTextLines(reply.chatReply, widthPx) * TEXT_LINE_PX;
  // On a phone "Show all choices" takes a line above the time.
  const toggle = questionReplyOpens(reply) && widthPx < 260 ? 26 : 0;
  return items + (reply.items.length - 1) * 12 + chat + toggle;
}

/** Rendered lines of `text` in a box `widthPx` wide, a blank line counting
 *  half. A line breaks at a word, losing about half of one. */
function estimateTextLines(text: string, widthPx: number): number {
  if (text.length === 0) {
    return 0;
  }
  const charsPerLine = Math.max(1, widthPx / TEXT_CHAR_PX - 3);
  let lines = 0;
  for (const line of text.split("\n")) {
    lines += line.trim().length === 0 ? 0.5 : Math.ceil(line.length / charsPerLine);
  }
  return lines;
}
