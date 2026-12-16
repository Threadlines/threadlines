import {
  type OrchestrationSideTurn,
  type OrchestrationThreadActivity,
  type RoomAgentRef,
  SIDE_ANSWER_OUTCOME_ACTIVITY_KIND,
  type SideTurnId,
  type ThreadParticipantId,
} from "@threadlines/contracts";

import type { RoomAgentNames } from "../../rooms";
import { deriveWorkLogEntries, type WorkLogEntry } from "../../session-logic";
import type { ChatMessage } from "../../types";
import { activityStepFromWorkLogEntry, liveActivityLabel, liveThoughtText } from "./activitySteps";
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
    views.push({
      sideTurnId,
      participantId: question.participantId ?? null,
      kind: question.requestKind === "review" || current?.kind === "review" ? "review" : "ask",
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
  /** The reader opened a landed review. */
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

export function sideResult(view: SideAnswerView) {
  const text = view.answer?.text
    .trim()
    .split("\n", 1)[0]
    ?.replace(/!?(?:\[([^\]]+)\]\([^)]+\))/g, "$1")
    .replace(/^(?:#+|[-+*>]|\d+\.)\s+|[*~`]|(?<!\w)_+|_+(?!\w)/g, "")
    .trim();
  const outcome = view.question.requestOutcome ?? view.outcome;
  const status =
    outcome === "timeout"
      ? "Timed out"
      : outcome === "cancelled"
        ? "Cancelled"
        : outcome === "failed" || view.state === "failed"
          ? ["Failed", view.error].filter(Boolean).join(" · ")
          : outcome === "stopped"
            ? "Stopped"
            : null;
  return [status, text].filter(Boolean).join(" · ") || "Ended";
}

export function planSideExchanges(input: {
  readonly views: ReadonlyArray<SideAnswerView>;
  readonly expanded: ReadonlySet<SideTurnId>;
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
      expanded: review && input.expanded.has(view.sideTurnId),
    };
  });
}

export function foldedReviews(
  views: ReadonlyArray<SideAnswerView>,
  expanded: ReadonlySet<SideTurnId>,
) {
  return views
    .filter((view) => view.kind === "review" && !sideLive(view) && !expanded.has(view.sideTurnId))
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
    readonly review?: ChatMessage | undefined;
    readonly replyTo?: ChatMessage | undefined;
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
  ...(options.review !== undefined ? { sideReview: options.review } : {}),
  ...(options.replyTo !== undefined ? { sideReplyTo: options.replyTo } : {}),
  padTop: options.padTop,
});

/**
 * What a side answer's line needs to name the step it is on: the room's
 * names, and the answer the working row already narrates, if any (each live
 * answer's step shows on one line: the working row while the agent that
 * asked waits on it, else the answer's own).
 */
export interface SideExchangeWording {
  readonly roomAgentNames: RoomAgentNames | null;
  readonly pending?: ReadonlySet<SideTurnId> | undefined;
  readonly narratedSideTurnId: SideTurnId | null;
}

const NO_SIDE_EXCHANGE_WORDING: SideExchangeWording = {
  roomAgentNames: null,
  narratedSideTurnId: null,
};

/**
 * The rows one side exchange draws: where it was asked (`asked`), and, for
 * the user's answered side question, what is posted when it was done
 * (`published`). The user's question keeps one line under it the whole way,
 * answering and then leading to the answer, so finishing moves nothing.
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
  const answering = view.state === "answering" || view.state === "stopping";
  const review = view.kind === "review" ? view.question : undefined;
  const steps = (live: boolean, padTop: boolean): MessagesTimelineRow[] =>
    view.steps.length === 0
      ? []
      : [
          {
            kind: "work",
            sideReview: review,
            id: `side-steps:${view.sideTurnId}`,
            createdAt: view.steps[0]!.createdAt,
            sideTurnId: view.sideTurnId,
            groupedEntries: [...view.steps],
            agentAnchorEntries: [],
            trackerTurnIds: [],
            trackerAgentSpawnIds: [],
            isLive: live,
            liveStartedAt: live ? view.question.createdAt : null,
            inActiveExchange: live,
            // Its steps stay the stretch it is on for as long as it answers:
            // the answer is one message that takes its notes as it goes, so
            // steps keep landing after the writing starts.
            folded: !live,
            padTop,
          },
        ];
  const answer = (padTop: boolean, replyTo?: ChatMessage): MessagesTimelineRow[] =>
    view.answer === null
      ? []
      : [messageRow(view.answer, { padTop, inProgress: answering, review, replyTo })];
  const status = (
    id: string,
    state: Extract<MessagesTimelineRow, { kind: "side-status" }>["state"],
    compact = false,
  ): MessagesTimelineRow => ({
    kind: "side-status",
    id,
    createdAt: view.question.createdAt,
    sideTurnId: view.sideTurnId,
    participantId: view.participantId,
    question: view.question,
    answerMessageId: view.answer?.id ?? null,
    state,
    error: view.error,
    compact,
    liveStep:
      !compact && state === "answering" && view.sideTurnId !== wording.narratedSideTurnId
        ? sideAnswerLiveWork(view, wording.roomAgentNames).step
        : null,
    padTop: false,
  });
  const lineId = `side-status:${view.sideTurnId}`;
  const question = messageRow(view.question, { padTop: true });
  const liveState = view.state === "stopping" ? "stopping" : "answering";

  if (plan.reviewGroup) {
    if (answering || wording.pending?.has(view.sideTurnId)) return { asked: [], published: [] };
    const arrival: MessagesTimelineRow = {
      kind: "review-arrival",
      id: "review-arrival:" + view.sideTurnId,
      createdAt: sideEndedAt(view),
      padTop: false,
      view,
      expanded,
      delivery,
    };
    return {
      asked: [],
      published: [arrival, ...(expanded ? [...steps(false, false), ...answer(false)] : [])],
    };
  }

  // A blocking ask stays together.
  if (!plan.compact) {
    return {
      asked: [
        question,
        ...steps(answering, false),
        ...answer(view.steps.length === 0),
        ...(view.state === "answered" ? [] : [status(lineId, view.state)]),
      ],
      published: [],
    };
  }
  if (answering || (view.answer && wording.pending?.has(view.sideTurnId))) {
    return { asked: [question, status(lineId, liveState, true)], published: [] };
  }
  if (view.answer === null) {
    // Ended before it said anything.
    return {
      asked: [question, status(lineId, view.state === "failed" ? "failed" : "stopped")],
      published: [],
    };
  }
  return {
    asked: [question, status(lineId, "answered-below")],
    published: [
      ...steps(false, true),
      ...answer(view.steps.length === 0, view.question),
      ...(view.state === "answered"
        ? []
        : [status(`side-status-end:${view.sideTurnId}`, view.state)]),
    ],
  };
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
