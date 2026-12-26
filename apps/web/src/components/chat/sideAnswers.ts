import {
  type MessageId,
  type OrchestrationAgentRequest,
  type OrchestrationSideTurn,
  type OrchestrationThreadActivity,
  type RoomAgentRef,
  SIDE_ANSWER_OUTCOME_ACTIVITY_KIND,
  type SideTurnId,
  type ThreadParticipantId,
} from "@threadlines/contracts";
import {
  answerHeadline,
  plainMarkdownLine,
  reviewToolFailure,
} from "@threadlines/shared/sideTurns";

import type { RoomAgentNames } from "../../rooms";
import { deriveWorkLogEntries, type WorkLogEntry } from "../../session-logic";
import type { ChatMessage } from "../../types";
import {
  activityStepFromWorkLogEntry,
  liveActivityLabel,
  liveThoughtText,
  threadlinesRoomToolOf,
} from "./activitySteps";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

export interface SideAnswerView {
  readonly sideTurnId: SideTurnId;
  readonly participantId: ThreadParticipantId | null;
  /** `review`: an independent review, run fresh with no room context. */
  readonly kind: "ask" | "review";
  /** The agent that asked; null when the user did. */
  readonly askedBy: RoomAgentRef | null;
  readonly question: ChatMessage;
  readonly answer: ChatMessage | null;
  readonly steps: ReadonlyArray<WorkLogEntry>;
  readonly state: "answering" | "stopping" | "answered" | "failed" | "stopped";
  readonly error: string | null;
  readonly endedAt?: string | undefined;
  readonly outcome?: ChatMessage["requestOutcome"];
}

export const isSideMessage = (message: Pick<ChatMessage, "sideTurnId">) =>
  message.sideTurnId !== undefined;

export const isSideActivity = (activity: Pick<OrchestrationThreadActivity, "sideTurnId">) =>
  activity.sideTurnId !== undefined;

const readOutcome = (activity: OrchestrationThreadActivity) => {
  const payload = (activity.payload ?? {}) as {
    readonly outcome?: unknown;
    readonly error?: unknown;
  };
  return {
    outcome: payload.outcome,
    error: typeof payload.error === "string" && payload.error.length > 0 ? payload.error : null,
  };
};

/** Every side answer in a thread, oldest first. */
export function deriveSideAnswers(input: {
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly sideTurns: ReadonlyArray<OrchestrationSideTurn> | undefined;
}): SideAnswerView[] {
  const views: SideAnswerView[] = [];
  for (const question of input.messages) {
    if (question.role !== "user" || question.sideTurnId === undefined) {
      continue;
    }
    const sideTurnId = question.sideTurnId;
    const answer =
      input.messages.find(
        (message) => message.role === "assistant" && message.sideTurnId === sideTurnId,
      ) ?? null;
    const own = input.activities.filter((activity) => activity.sideTurnId === sideTurnId);
    const outcomeActivity = own.find(
      (activity) => activity.kind === SIDE_ANSWER_OUTCOME_ACTIVITY_KIND,
    );
    const steps = deriveWorkLogEntries(
      own.filter((activity) => activity.kind !== SIDE_ANSWER_OUTCOME_ACTIVITY_KIND),
      null,
    );
    const current = input.sideTurns?.find((sideTurn) => sideTurn.sideTurnId === sideTurnId) ?? null;
    // The server records an outcome only when an answer ended without a
    // finished reply: it failed, was stopped (maybe partway), or said nothing.
    const activity = outcomeActivity && readOutcome(outcomeActivity);
    const outcome =
      question.requestOutcome ??
      (activity?.outcome === "interrupted"
        ? "stopped"
        : activity?.outcome === "timeout" || activity?.outcome === "cancelled"
          ? activity.outcome
          : activity
            ? "failed"
            : undefined);
    const state: SideAnswerView["state"] = current
      ? current.status === "cancelling"
        ? "stopping"
        : "answering"
      : outcome === "stopped" || outcome === "cancelled"
        ? "stopped"
        : outcome === "failed" || outcome === "timeout"
          ? "failed"
          : answer
            ? "answered"
            : "stopped";
    // The question message keeps what the live side turn says, so both last
    // past the settle and a reload.
    const isReview = question.requestKind === "review" || current?.kind === "review";
    views.push({
      sideTurnId,
      participantId: question.participantId ?? null,
      kind: isReview ? "review" : "ask",
      askedBy: question.fromAgent ?? current?.askedBy ?? null,
      question,
      answer,
      steps,
      state,
      outcome,
      endedAt:
        outcomeActivity?.createdAt ??
        answer?.completedAt ??
        answer?.createdAt ??
        question.completedAt,
      error:
        question.requestError ??
        activity?.error ??
        // Older servers recorded a successful provider exit even after a denial.
        (isReview && !answer && activity?.outcome === "completed"
          ? reviewToolFailure(own, sideTurnId)
          : undefined) ??
        (state === "failed" ? "it ended without a reply." : null),
    });
  }
  return views;
}

/**
 * What a side answer is doing right now: the step it is running, in the
 * words the chat uses for a step still running ("Reading service.ts"), and
 * the newest words of a thought it is having. Its steps never draw a step
 * still running, so the line that narrates the answer says it instead: the
 * working row while the agent that asked waits on it, else the answer's own
 * line. A thought it keeps private (how Codex's arrive) reads "Thinking"
 * while it is the newest thing the agent did. Both null between steps.
 */
export function sideAnswerLiveWork(
  view: SideAnswerView,
  roomAgentNames: RoomAgentNames | null | undefined,
): { readonly step: string | null; readonly thought: string | null } {
  if (view.state !== "answering" && view.state !== "stopping") {
    return { step: null, thought: null };
  }
  const newest = view.steps.findLast((entry) => !entry.providerLifecyclePhase);
  const thinking = newest?.tone === "thinking" && newest.executionState === "running";
  const step =
    liveActivityLabel(
      view.steps.flatMap((entry) => {
        if (entry.executionState !== "running") return [];
        const running = activityStepFromWorkLogEntry(entry, { roomAgentNames });
        return running ? [running] : [];
      }),
    ) ?? (thinking ? "Thinking" : null);
  return { step, thought: newest ? liveThoughtText(newest) : null };
}

/** Where one side exchange goes in the chat. */
export interface SideExchangePlan {
  readonly view: SideAnswerView;
  readonly askedAtMs: number;
  readonly reviewGroup?: string;
  readonly publishedAtMs: number | null;
  /** Reviews and user questions run in the box. */
  readonly compact: boolean;
  /** Its row in the chat shows the steps and the answer under it. */
  readonly expanded: boolean;
}

const timeOf = (value: string | null | undefined) =>
  value === null || value === undefined ? Number.POSITIVE_INFINITY : Date.parse(value);

export function sideLive(view: SideAnswerView) {
  return view.state === "answering" || view.state === "stopping";
}

export function sideReviewGroup(view: SideAnswerView) {
  return view.question.reviewInput?.batchId ?? view.question.requestId ?? view.sideTurnId;
}

export function sideEndedAt(view: SideAnswerView) {
  return (
    view.endedAt ??
    view.answer?.completedAt ??
    view.answer?.createdAt ??
    view.question.completedAt ??
    view.question.createdAt
  );
}

/** Whether Threadlines restarting ended it, which is not the agent failing. The
 *  words are the server's (agentRequestDecisions.ts). */
export function cutByRestart(error: string | null): boolean {
  return error?.startsWith("The server restarted before ") === true;
}

/** How the exchange ended when that was not a clean answer; null otherwise. */
export function sideStatus(view: SideAnswerView): string | null {
  const outcome = view.question.requestOutcome ?? view.outcome;
  if (view.state === "failed" && cutByRestart(view.error)) {
    return "Stopped when Threadlines restarted";
  }
  return outcome === "timeout"
    ? "Timed out"
    : outcome === "cancelled"
      ? "Cancelled"
      : outcome === "failed" || view.state === "failed"
        ? ["Failed", view.error].filter(Boolean).join(" · ")
        : outcome === "stopped"
          ? "Stopped"
          : null;
}

/** What the answer came to, or its first words when that wasn't kept. */
const sideHeadline = (view: SideAnswerView) =>
  view.answer?.headline ?? answerHeadline(view.answer?.text ?? "");

export function sideResult(view: SideAnswerView) {
  return [sideStatus(view), sideHeadline(view)].filter(Boolean).join(" · ") || "Ended";
}

/**
 * The words of a finished exchange's row: how it ended, then what it came to.
 * A clean answer names its ending too. One from before headlines were kept
 * shows its first words, which are often the plan the agent opened with
 * ("I'll compare the two") and on their own read as work still going on.
 */
export function sideEnding(view: SideAnswerView): { status: string; text: string } {
  const clean =
    view.state !== "answered" ? "Ended" : view.kind === "review" ? "Reviewed" : "Answered";
  return { status: sideStatus(view) ?? clean, text: sideHeadline(view) };
}

/** How far back in a reply still being written to look for its newest words. */
const LIVE_WORDS_MAX = 1000;

/** The sentences a reply still being written ends on, a list for each line. */
function newestSentences(text: string): string[][] {
  // Cutting a long text can split a word, so the first piece goes.
  const recent =
    text.length > LIVE_WORDS_MAX ? text.slice(-LIVE_WORDS_MAX).replace(/^\S*\s+/u, "") : text;
  return (
    recent
      .split("\n")
      // A table's row reads as noise on one line.
      .filter((line) => !line.trimStart().startsWith("|"))
      .map(plainMarkdownLine)
      .filter((line) => /[\p{L}\d]/u.test(line))
      .map((line) => line.split(/(?<=[.!?])\s+/))
  );
}

/** Fewer characters than this and the sentence before comes along. */
const LIVE_WORDS_MIN = 40;

/**
 * The newest words of a reply still being written, from the start of a
 * sentence so the line never opens in the middle of a word. A sentence that
 * has only just begun brings the one before it.
 */
export function sideLiveWords(text: string): string {
  const sentences = newestSentences(text).flat();
  let words = "";
  while (sentences.length > 0 && words.length < LIVE_WORDS_MIN) {
    words = [sentences.pop(), words].filter(Boolean).join(" ");
  }
  return words;
}

/** Three lines on a phone. */
const LIVE_NOTE_MAX = 126;

/**
 * The last thing a reviewer finished saying while it works ("I found a case
 * where a stopped request can still get a headline."): whole sentences from
 * the end of one line, as many as fit. A sentence still being typed waits for
 * its end. Empty until there is one.
 */
export function sideLiveNote(text: string): string {
  const lines = newestSentences(text);
  const last = lines.at(-1);
  if (last && !/[.!?:…][)"'”’]*$/u.test(last.at(-1)!)) last.pop();
  const sentences = lines.findLast((line) => line.length > 0) ?? [];
  let note = sentences.pop() ?? "";
  while (sentences.length > 0) {
    const longer = `${sentences.pop()} ${note}`;
    if (longer.length > LIVE_NOTE_MAX) break;
    note = longer;
  }
  return note;
}

/**
 * The side answer a running `room_ask` or `room_review` call waits on: one
 * an agent asked for, of the call's kind, still being written, whose call
 * has not stopped waiting for it. For a batch the first active member
 * identifies the group. Detached calls deliver a message instead.
 */
export function sideAnswerAwaitedBy(
  call: WorkLogEntry,
  sideAnswers: ReadonlyArray<SideAnswerView> | undefined,
  openAgentRequestByMessageId: ReadonlyMap<MessageId, OrchestrationAgentRequest> | undefined,
): SideAnswerView | null {
  const tool = threadlinesRoomToolOf(call);
  if (tool !== "room_ask" && tool !== "room_review") {
    return null;
  }
  const kind = tool === "room_review" ? "review" : "ask";
  return (
    sideAnswers?.find(
      (view) =>
        view.askedBy !== null &&
        view.kind === kind &&
        sideLive(view) &&
        openAgentRequestByMessageId?.get(view.question.id)?.replyAsMessage !== true,
    ) ?? null
  );
}

/**
 * Whether a finished `room_review` step only repeats a request in the chat,
 * which says who was asked and what for. The call's result names the request
 * it sent; one with no names to go by sent the request that went out while it
 * ran. A call that failed, or that a reviewer turned down, keeps its step.
 */
export function repeatsReviewRequest(
  entry: WorkLogEntry,
  plans: ReadonlyArray<SideExchangePlan>,
): boolean {
  if (entry.completedAt === undefined || threadlinesRoomToolOf(entry) !== "room_review") {
    return false;
  }
  const start = timeOf(entry.createdAt);
  const end = timeOf(entry.completedAt);
  const sent = [...(entry.toolResult ?? "").matchAll(/"requestId"\s*:\s*"([^"]+)"/gu)].map(
    (match) => match[1],
  );
  return (
    plans.some(
      (plan) =>
        plan.reviewGroup !== undefined &&
        plan.view.askedBy !== null &&
        (sent.length > 0
          ? sent.includes(plan.view.question.requestId)
          : plan.askedAtMs >= start && plan.askedAtMs <= end),
    ) && activityStepFromWorkLogEntry(entry)?.tone === "neutral"
  );
}

/** "3 reviews", "2 reviews, 1 question": what is running above the composer. */
export function sideCount(views: ReadonlyArray<SideAnswerView>): string {
  const reviews = views.filter((view) => view.kind === "review").length;
  const questions = views.length - reviews;
  return [
    reviews > 0 && `${reviews} ${reviews === 1 ? "review" : "reviews"}`,
    questions > 0 && `${questions} ${questions === 1 ? "question" : "questions"}`,
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * Whether an exchange's row in the chat opens by default. The answer to your
 * own question lands open, so you read it where it lands. Reviews and an
 * agent's question stay folded to one line.
 */
export function sideOpensByDefault(view: SideAnswerView): boolean {
  return view.kind === "ask" && view.askedBy === null;
}

/** Whether an exchange's row in the chat is open: the reader's choice, else its default. */
export function sideOpen(view: SideAnswerView, opened: ReadonlyMap<SideTurnId, boolean>): boolean {
  return opened.get(view.sideTurnId) ?? sideOpensByDefault(view);
}

/** The id of an exchange's row in the chat (a "review-arrival" row). */
export function sideRowId(sideTurnId: SideTurnId): string {
  return "review-arrival:" + sideTurnId;
}

export function planSideExchanges(input: {
  readonly views: ReadonlyArray<SideAnswerView>;
  /** Rows the reader opened (true) or folded (false); the rest keep their default. */
  readonly opened: ReadonlyMap<SideTurnId, boolean>;
}): SideExchangePlan[] {
  return input.views.map((view) => {
    const askedAtMs = timeOf(view.question.createdAt);
    const review = view.kind === "review";
    const compact = review || view.askedBy === null;
    return {
      view,
      askedAtMs,
      compact,
      ...(review ? { reviewGroup: sideReviewGroup(view) } : {}),
      publishedAtMs:
        compact && !sideLive(view) && (review || view.answer) ? timeOf(sideEndedAt(view)) : null,
      expanded: sideOpen(view, input.opened),
    };
  });
}

/**
 * The exchanges whose rows in the chat are folded, so find can count what
 * they hide. A review still running has no row yet.
 */
export function foldedSideExchanges(
  views: ReadonlyArray<SideAnswerView>,
  opened: ReadonlyMap<SideTurnId, boolean>,
) {
  return views
    .filter((view) => !(view.kind === "review" && sideLive(view)) && !sideOpen(view, opened))
    .map((view) => view.sideTurnId);
}

/** The times the working agent's steps break at, sorted, so no exchange
 *  lands inside a group of them. */
export function sideExchangeBreaks(plans: ReadonlyArray<SideExchangePlan>): number[] {
  return plans
    .flatMap((plan) =>
      plan.publishedAtMs === null ? [plan.askedAtMs] : [plan.askedAtMs, plan.publishedAtMs],
    )
    .toSorted((a, b) => a - b);
}

/** Whether a sorted break falls in [from, to). */
export function breaksWithin(breaks: ReadonlyArray<number>, from: number, to: number): boolean {
  let low = 0;
  let high = breaks.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (breaks[middle]! < from) low = middle + 1;
    else high = middle;
  }
  return low < breaks.length && breaks[low]! < to;
}

const messageRow = (
  message: ChatMessage,
  options: {
    readonly padTop: boolean;
    readonly inProgress?: boolean;
    /** The question of the exchange whose row this sits under. */
    readonly detail?: ChatMessage | undefined;
    readonly review?: ChatMessage | undefined;
    readonly noteBelow?: boolean;
  },
): MessagesTimelineRow => ({
  kind: "message",
  id: message.id,
  createdAt: message.createdAt,
  message,
  settledNote: false,
  turnSummary: null,
  showAssistantCopyButton: message.role === "assistant" && !message.streaming,
  assistantCopyStreaming: message.role === "assistant" && message.streaming,
  assistantTurnInProgress: options.inProgress === true,
  ...(options.detail !== undefined ? { sideDetail: options.detail } : {}),
  ...(options.review !== undefined ? { sideReview: options.review } : {}),
  ...(options.noteBelow ? { noteBelow: true } : {}),
  padTop: options.padTop,
});

/** What placing side exchanges needs besides their plans. */
export interface SideExchangeWording {
  /** Finished exchanges still showing their result in the box. */
  readonly pending?: ReadonlySet<SideTurnId> | undefined;
}

const NO_SIDE_EXCHANGE_WORDING: SideExchangeWording = {};

/**
 * The rows one side exchange draws: where it was asked (`asked`), and, for
 * one that ran in the box, what lands when it was done (`published`). Each
 * reply is one row (`review-arrival`), with its steps and answer under it
 * while it is open.
 *
 * - A review lands as its row once it leaves the box.
 * - An agent's question is a step in the asking agent's line, with the row
 *   for the reply right under it the whole time, since the agent waits on it.
 * - Your own question runs in the box while it is answered. Once the answer
 *   lands, a link under your question leads down to its row. One that ended
 *   before it said anything leaves a note under your question instead.
 */
export function sideExchangeRows(
  plan: SideExchangePlan,
  wording: SideExchangeWording = NO_SIDE_EXCHANGE_WORDING,
  delivery?: ChatMessage,
): {
  readonly asked: MessagesTimelineRow[];
  readonly published: MessagesTimelineRow[];
} {
  const { view, expanded } = plan;
  const answering = sideLive(view);
  const review = view.kind === "review" ? view.question : undefined;
  const steps: MessagesTimelineRow[] =
    view.steps.length === 0
      ? []
      : [
          {
            kind: "work",
            sideDetail: view.question,
            id: `side-steps:${view.sideTurnId}`,
            createdAt: view.steps[0]!.createdAt,
            sideTurnId: view.sideTurnId,
            groupedEntries: [...view.steps],
            agentAnchorEntries: [],
            trackerTurnIds: [],
            trackerAgentSpawnIds: [],
            isLive: answering,
            liveStartedAt: answering ? view.question.createdAt : null,
            inActiveExchange: answering,
            // Its steps stay the stretch it is on for as long as it answers:
            // the answer is one message that takes its notes as it goes, so
            // steps keep landing after the writing starts.
            folded: !answering,
            padTop: false,
          },
        ];
  const answer: MessagesTimelineRow[] =
    view.answer === null
      ? []
      : [
          messageRow(view.answer, {
            padTop: false,
            inProgress: answering,
            detail: view.question,
            review,
          }),
        ];
  const row: MessagesTimelineRow = {
    kind: "review-arrival",
    id: sideRowId(view.sideTurnId),
    createdAt: sideEndedAt(view),
    padTop: false,
    view,
    expanded,
    delivery,
  };
  const landed = [row, ...(expanded ? [...steps, ...answer] : [])];
  const status = (
    state: Extract<MessagesTimelineRow, { kind: "side-status" }>["state"],
  ): MessagesTimelineRow => ({
    kind: "side-status",
    id: `side-status:${view.sideTurnId}`,
    createdAt: view.question.createdAt,
    sideTurnId: view.sideTurnId,
    participantId: view.participantId,
    question: view.question,
    rowId: sideRowId(view.sideTurnId),
    state,
    error: view.error,
    padTop: false,
  });
  // An agent's question is a step in its line, so it sits close like one.
  const question = messageRow(view.question, { padTop: view.askedBy === null });

  if (plan.reviewGroup) {
    if (answering || wording.pending?.has(view.sideTurnId)) return { asked: [], published: [] };
    return { asked: [], published: landed };
  }
  // The agent that asked waits on the reply, so it stays with the question.
  if (!plan.compact) {
    return { asked: [question, ...landed], published: [] };
  }
  // Its row runs in the box until it lands.
  if (answering || (view.answer && wording.pending?.has(view.sideTurnId))) {
    return { asked: [question], published: [] };
  }
  // The link or note under the bubble takes the gap below it.
  const noted = messageRow(view.question, { padTop: true, noteBelow: true });
  if (view.answer === null) {
    // Ended before it said anything.
    return {
      asked: [noted, status(view.state === "failed" ? "failed" : "stopped")],
      published: [],
    };
  }
  return { asked: [noted, status("answered-below")], published: landed };
}

/**
 * Places side exchanges among the working agent's rows, by time: each part
 * after the last row that came before it (rows are not strictly in time
 * order: a settled turn lifts its last steps above its answer, and that must
 * not carry an exchange up with them), and never below the working row, which
 * stays the turn's anchor at the tail. The working agent's step groups were
 * already broken at these times (sideExchangeBreaks), so a part lands between
 * two things the agent put on the page.
 */
export function placeSideExchanges(
  originalRows: ReadonlyArray<MessagesTimelineRow>,
  plans: ReadonlyArray<SideExchangePlan>,
  wording: SideExchangeWording = NO_SIDE_EXCHANGE_WORDING,
): MessagesTimelineRow[] {
  if (plans.length === 0) {
    return [...originalRows];
  }
  const groups = new Map<string, SideExchangePlan[]>();
  const byRequest = new Map<string, SideExchangePlan>();
  for (const plan of plans) {
    if (!plan.reviewGroup) continue;
    const members = groups.get(plan.reviewGroup) ?? [];
    members.push(plan);
    groups.set(plan.reviewGroup, members);
    const requestId = plan.view.question.requestId;
    if (requestId) byRequest.set(requestId, plan);
  }
  // Only an actual reply message goes into the header. The queue tells
  // the header whether it has gone out. Keep failures and cancellations.
  const deliveries = new Map<SideTurnId, ChatMessage>();
  const rows =
    byRequest.size === 0
      ? originalRows
      : originalRows.filter((row) => {
          if (row.kind !== "message") return true;
          const reply = row.message;
          if (
            reply.requestKind !== "reply" ||
            !reply.requestId ||
            reply.notSent ||
            reply.requestOutcome === "cancelled"
          )
            return true;
          const plan = byRequest.get(reply.requestId);
          if (!plan) return true;
          deliveries.set(plan.view.sideTurnId, reply);
          return false;
        });
  const workingIndex = rows.findIndex((row) => row.kind === "working");
  // Rows by time, each with the furthest position of any row at or before it.
  const byTime = rows
    .flatMap((row, index) =>
      row.kind === "working" ? [] : [{ time: timeOf(row.createdAt), index }],
    )
    .toSorted((a, b) => a.time - b.time);
  const furthest: number[] = [];
  for (const [position, entry] of byTime.entries()) {
    furthest.push(Math.max(entry.index, position > 0 ? furthest[position - 1]! : -1));
  }
  const indexAt = (time: number) => {
    let low = 0;
    let high = byTime.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (byTime[middle]!.time <= time) low = middle + 1;
      else high = middle;
    }
    const after = low === 0 ? 0 : furthest[low - 1]! + 1;
    return workingIndex !== -1 ? Math.min(after, workingIndex) : after;
  };
  const inserts: Array<{ index: number; time: number; rows: MessagesTimelineRow[] }> = [];
  for (const [batch, members] of groups) {
    const first = members[0]!;
    const group: MessagesTimelineRow = {
      kind: "review-group",
      id: `review-group:${batch}`,
      createdAt: first.view.question.createdAt,
      padTop: false,
      members: members.map(({ view }) => ({ view })),
    };
    inserts.push({ index: indexAt(first.askedAtMs), time: first.askedAtMs, rows: [group] });
  }
  for (const plan of plans) {
    const parts = sideExchangeRows(plan, wording, deliveries.get(plan.view.sideTurnId));
    if (parts.asked.length) {
      const time = plan.reviewGroup ? groups.get(plan.reviewGroup)![0]!.askedAtMs : plan.askedAtMs;
      inserts.push({ index: indexAt(time), time, rows: parts.asked });
    }
    if (plan.publishedAtMs !== null && parts.published.length > 0) {
      inserts.push({
        index: indexAt(plan.publishedAtMs),
        time: plan.publishedAtMs,
        rows: parts.published,
      });
    }
  }
  inserts.sort((a, b) => a.index - b.index || a.time - b.time);
  const placed: MessagesTimelineRow[] = [];
  let next = 0;
  for (let index = 0; index <= rows.length; index += 1) {
    while (next < inserts.length && inserts[next]!.index === index) {
      placed.push(...inserts[next]!.rows);
      next += 1;
    }
    if (index < rows.length) {
      placed.push(rows[index]!);
    }
  }
  return placed;
}

/** A row that belongs to a side exchange rather than the working agent. */
export function isSideRow(row: MessagesTimelineRow): boolean {
  return (
    row.kind === "review-arrival" ||
    row.kind === "review-group" ||
    row.kind === "side-status" ||
    (row.kind === "message" && row.message.sideTurnId !== undefined) ||
    (row.kind === "work" && row.sideTurnId !== undefined)
  );
}
