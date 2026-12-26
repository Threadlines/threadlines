/**
 * What the room tools do.
 *
 * Every handler starts from the caller's credential (McpInvocationScope): the
 * thread, the calling agent, and for a side runtime its side turn and kind.
 * Nothing the model passes says who it is.
 *
 * Requests (`room_ask`, `room_review`, `room_hand_off`) go through the
 * orchestration engine as `thread.agent-request.submit`, where the decider
 * applies the rules (holder, turn in flight, Stop hold, chain epoch, limit).
 * The same rules are read here first, from the thread as it is when the call
 * arrives (`agentRequestRefusal`), so a refused call gets a precise outcome
 * rather than a bare rejection; if the decider refuses anyway, the call says
 * so. An ask or a review then waits for its side turn to settle, inside the
 * request's own lifecycle (roomRequests.ts), never inside a reactor.
 */
import {
  type AgentInvitesMode,
  CommandId,
  IsoDateTime,
  MessageId,
  type ModelSelection,
  type OrchestrationEvent,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderSession,
  MAX_LIVE_SIDE_TURNS,
  RoomAgentBatchId,
  RoomAgentRequestId,
  type RoomAgentRequestKind,
  type RoomAgentRequestOutcome,
  type RoomReviewInput,
  type ServerProvider,
  SideTurnId,
  type ThreadId,
  ThreadParticipantId,
  type TurnId,
} from "@threadlines/contracts";
import { placeMarkdownLink } from "@threadlines/shared/appPlaces";
import {
  activeParticipants,
  nextRoomAgentName,
  participantSessionKey,
} from "@threadlines/shared/threadParticipants";
import { resolveThreadWorkingCwd } from "@threadlines/shared/threadCwd";
import { agentInviteRefusal, agentRequestRefusal } from "@threadlines/shared/roomAgentRequests";
import { findReasoningOptionDescriptor, offersSelectedReasoning } from "@threadlines/shared/model";
import { randomUUID } from "node:crypto";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";

import {
  inviteBilling,
  inviteProviderName,
  isInvitableProvider,
} from "../orchestration/agentInvites.ts";
import { clipSideAnswer } from "../orchestration/agentRequestDecisions.ts";
import { matchReasoningLevel } from "../orchestration/childThreadAgents.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import { isQuestionAnswerMessageId } from "../orchestration/userInput.ts";
import {
  isAnsweringOnTheSide,
  liveSideTurns,
  roomReviewAccess,
} from "@threadlines/shared/sideTurns";
import { driverAnswersOnTheSide, sideAnswerDriversInWords } from "../provider/sideAnswerDrivers.ts";
import type { GitVcsDriverShape } from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpSessionRegistry.ts";
import {
  normalizeAgentName,
  type RoomAgentEntry,
  type RoomAgentThread,
  resolveRoomAgent,
  roomAgentEntries,
  roomAgentEntryFor,
} from "./roomAgents.ts";
import {
  makeRoomGit,
  type RoomDiffView,
  RoomGitError,
  type RoomReviewBasisRequest,
} from "./roomGit.ts";
import { roomHistoryPage } from "./roomHistory.ts";
import type { RoomRequestRegistry } from "./roomRequests.ts";
import type { RoomToolName } from "./roomToolAccess.ts";
import { ROOM_REQUEST_DEADLINE, ROOM_TOOL_CALL_TIMEOUT } from "./roomToolTimeouts.ts";
import type {
  RoomAgentsResult,
  RoomAnswerResult,
  RoomReviewEntry,
  RoomAvailableAgentsResult,
  RoomDiffResult,
  RoomHandOffResult,
  RoomHistoryResult,
  RoomInviteResult,
} from "./roomTools.ts";

/**
 * How long each provider waits on one tool call before giving up on it.
 * Codex and Claude are given ROOM_TOOL_CALL_TIMEOUT when the room endpoint is
 * attached (roomToolTimeouts.ts). Cursor's agent (2026.05) calls tools
 * with the MCP SDK's default 60s and no way to raise it; fx waits its default
 * operation timeout, 60s, since ACP cannot pass one. A provider missing here
 * is assumed to wait at least the deadline.
 */
export const PROVIDER_TOOL_CALL_LIMIT: Readonly<Record<string, Duration.Duration>> = {
  codex: ROOM_TOOL_CALL_TIMEOUT,
  claudeAgent: ROOM_TOOL_CALL_TIMEOUT,
  cursor: Duration.seconds(60),
  fx: Duration.seconds(60),
};

/** Kept between the deadline and the provider's own limit, so ours answers first. */
const PROVIDER_LIMIT_MARGIN = Duration.seconds(5);

/**
 * How long a call that ran out of time waits for a settle already on its way
 * (the answer landed, or Stop came, as time ran out). Inside the margin.
 */
const DETACH_REFUSED_GRACE = Duration.seconds(3);

/** An ask's or review's deadline for a caller on `driver`. */
export function roomRequestDeadline(driver: string | undefined): Duration.Duration {
  const limit = driver !== undefined ? PROVIDER_TOOL_CALL_LIMIT[driver] : undefined;
  if (limit === undefined) {
    return ROOM_REQUEST_DEADLINE;
  }
  const withMargin = Duration.subtract(limit, PROVIDER_LIMIT_MARGIN);
  return Duration.min(ROOM_REQUEST_DEADLINE, Duration.max(withMargin, Duration.seconds(30)));
}

/** The side answer message a side turn writes (see ProviderRuntimeIngestion). */
export const sideAnswerMessageId = (sideTurnId: SideTurnId) =>
  MessageId.make(`side-answer:${sideTurnId}`);

/**
 * The checkout a room's tools read: where the working agent is (a worktree it
 * moved into), else the thread's configured checkout.
 */
export function roomCheckoutCwd(
  thread: Pick<OrchestrationThread, "effectiveCwd" | "worktreePath">,
  projectRoot: string | undefined,
): string | undefined {
  return (
    resolveThreadWorkingCwd({
      projectCwd: projectRoot,
      worktreePath: thread.worktreePath,
      effectiveCwd: thread.effectiveCwd,
    }) ?? undefined
  );
}

type RoomSummary = RoomAgentThread &
  Pick<
    OrchestrationThread,
    "projectId" | "effectiveCwd" | "worktreePath" | "session" | "sideTurn" | "sideTurns"
  >;

export interface RoomToolDeps {
  readonly engine: Pick<OrchestrationEngineShape, "dispatch" | "subscribeDomainEvents">;
  readonly readThread: (threadId: ThreadId) => Effect.Effect<OrchestrationThread | undefined>;
  readonly readThreadShell: (threadId: ThreadId) => Effect.Effect<RoomSummary | undefined>;
  readonly readProjectRoot: (projectId: ProjectId) => Effect.Effect<string | undefined>;
  readonly driverKindOf: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderDriverKind | undefined>;
  /**
   * What an agent's live runtime reports about the room tools (keyed by its
   * session key): true attached, false asked for but not reachable, undefined
   * no runtime yet or started before the room.
   */
  readonly listSessions: () => Effect.Effect<
    ReadonlyArray<Pick<ProviderSession, "threadId" | "roomTools">>
  >;
  /** A model's name as the model picker shows it. */
  readonly modelNameOf: (selection: ModelSelection) => Effect.Effect<string>;
  /** Another open thread's title, for labelling messages that came from it. */
  readonly threadTitleOf: (threadId: ThreadId) => Effect.Effect<string | undefined>;
  /** The provider snapshots: who could be invited, and how each is paid for. */
  readonly providers: Effect.Effect<ReadonlyArray<ServerProvider>>;
  /** Whether agents may bring in other agents, read live at every call. */
  readonly invitesMode: Effect.Effect<AgentInvitesMode>;
  readonly git: Pick<GitVcsDriverShape, "execute" | "workingTreeDiff">;
  readonly requests: RoomRequestRegistry;
  readonly recordAnalytics?: (
    event: string,
    properties?: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<void>;
}

interface Room {
  readonly thread: OrchestrationThread;
  readonly entries: ReadonlyArray<RoomAgentEntry>;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const dispatchDetail = (error: { readonly message: string }) =>
  "detail" in error && typeof error.detail === "string" ? error.detail : error.message;

const agentLabel = (entry: RoomAgentEntry) => ({ key: entry.key, name: entry.name });

/** How a request's wait ended. */
type Settled =
  | {
      readonly via: "side-turn";
      readonly outcome: "completed" | "failed" | "interrupted";
      readonly answerMessageId?: MessageId | undefined;
      readonly error?: string | undefined;
    }
  | {
      readonly via: "request";
      readonly outcome: RoomAgentRequestOutcome;
      readonly error?: string | undefined;
    };

const settledBy =
  (threadId: ThreadId, requestId: RoomAgentRequestId, sideTurnId: SideTurnId) =>
  (event: OrchestrationEvent): Settled | undefined => {
    if (event.type === "thread.side-turn-settled") {
      return event.payload.threadId === threadId && event.payload.sideTurnId === sideTurnId
        ? {
            via: "side-turn",
            outcome: event.payload.outcome,
            answerMessageId: event.payload.answerMessageId,
            error: event.payload.error,
          }
        : undefined;
    }
    if (event.type === "thread.agent-request-settled") {
      return event.payload.threadId === threadId && event.payload.requestId === requestId
        ? { via: "request", outcome: event.payload.outcome, error: event.payload.error }
        : undefined;
    }
    return undefined;
  };

/**
 * The user's own words sent into this agent's running turn: what they wrote in
 * their composer, or their answer to a question the agent asked. An agent's
 * reply or a thread's report is neither, and can wait.
 */
const isUserSteerInto =
  (turnId: TurnId, participantId: ThreadParticipantId | null) =>
  (
    messageId: MessageId,
    steer: {
      readonly turnId?: TurnId | null | undefined;
      readonly composer?: unknown;
      readonly participantId?: ThreadParticipantId | null | undefined;
    },
  ) =>
    steer.turnId === turnId &&
    (steer.composer !== undefined || isQuestionAnswerMessageId(messageId)) &&
    (steer.participantId ?? null) === participantId;

const toolCallIdOf = (activity: OrchestrationThreadActivity) =>
  Predicate.hasProperty(activity.payload, "toolCallId") ? activity.payload.toolCallId : undefined;

/**
 * Whether the agent may not have read the user's latest steer yet. Providers
 * read a steer at their next step and do not say when, so it counts as read
 * once a tool that started after it has finished. A tool started before it is
 * no sign: its result can arrive without the agent having read anything.
 * Guessing "unread" wrongly costs little (an answer comes as a message);
 * guessing "read" wrongly leaves the user's words waiting on the call.
 */
function hasUnreadUserSteer(
  thread: OrchestrationThread,
  turnId: TurnId,
  participantId: ThreadParticipantId | null,
): boolean {
  const isSteer = isUserSteerInto(turnId, participantId);
  const steer = thread.messages.findLast((message) => isSteer(message.id, message));
  if (steer === undefined) {
    return false;
  }
  const steerSequence = steer.eventSequence;
  if (steerSequence === undefined) {
    return true;
  }
  const sinceSteer = thread.activities.filter(
    (activity) =>
      activity.turnId === turnId &&
      activity.eventSequence !== undefined &&
      activity.eventSequence > steerSequence,
  );
  const started = new Set(
    sinceSteer.filter((activity) => activity.kind === "tool.started").map(toolCallIdOf),
  );
  return !sinceSteer.some(
    (activity) => activity.kind === "tool.completed" && started.has(toolCallIdOf(activity)),
  );
}

export function makeRoomToolHandlers(deps: RoomToolDeps) {
  const roomGit = makeRoomGit(deps.git);

  const refused = (detail: string) => ({ outcome: "refused" as const, detail });

  const loadRoom = <T extends RoomAgentThread>(read: Effect.Effect<T | undefined>) =>
    Effect.gen(function* () {
      const thread = yield* read;
      if (thread === undefined) {
        return undefined;
      }
      const primaryModelName = yield* deps.modelNameOf(thread.modelSelection);
      return { thread, entries: roomAgentEntries(thread, primaryModelName) };
    });

  const notAllowed = (tool: RoomToolName) =>
    tool === "room_history"
      ? "An independent review does not see the room's conversation."
      : tool === "room_available_agents" || tool === "room_invite"
        ? "Only the agent working in this thread can bring in another agent."
        : "Only the agent working in this room can ask another agent.";

  const canAnswerOnTheSide = (entry: RoomAgentEntry) =>
    deps
      .driverKindOf(entry.modelSelection.instanceId)
      .pipe(Effect.map((driver) => driverAnswersOnTheSide(driver)));

  // ---------------------------------------------------------------------------
  // Read tools
  // ---------------------------------------------------------------------------

  const reviewAccess = (entry: RoomAgentEntry) =>
    Effect.gen(function* () {
      // An existing Codex or Claude session can review while a sign-in
      // probe is pending or timed out. Starting the runtime checks access.
      if (yield* canAnswerOnTheSide(entry)) return "checkout" as const;
      const provider = (yield* deps.providers).find(
        (p) => p.instanceId === entry.modelSelection.instanceId,
      );
      return roomReviewAccess(provider);
    });
  const unavailableReview = (entry: RoomAgentEntry) => ({
    ...refused(
      `${entry.name} cannot run an isolated review here. Check its sign-in or use room_hand_off for a working turn.`,
    ),
    agent: agentLabel(entry),
  });

  const roomAgents = (scope: McpInvocationScope): Effect.Effect<RoomAgentsResult> =>
    Effect.gen(function* () {
      if (!scope.roomTools.has("room_agents")) {
        return { ...refused(notAllowed("room_agents")), agents: [] } satisfies RoomAgentsResult;
      }
      const room = yield* loadRoom(deps.readThreadShell(scope.threadId));
      if (room === undefined) {
        return { ...refused("This thread is gone."), agents: [] } satisfies RoomAgentsResult;
      }
      const { thread } = room;
      const holder = thread.session?.participantId ?? null;
      const working =
        thread.session !== null &&
        (thread.session.activeTurnId !== null ||
          thread.session.status === "running" ||
          thread.session.status === "starting");
      // Listing sessions polls every adapter and reconciles the live sessions.
      const sessions = yield* deps.listSessions();
      const agents = yield* Effect.forEach(
        room.entries.filter((entry) => entry.present),
        (entry) => {
          const key = participantSessionKey(scope.threadId, entry.participantId);
          const roomTools = sessions.find((session) => session.threadId === key)?.roomTools;
          return Effect.all([canAnswerOnTheSide(entry), reviewAccess(entry)]).pipe(
            Effect.map(([canAnswer, review]) => ({
              key: entry.key,
              participantId: entry.participantId,
              name: entry.name,
              model: entry.modelSelection.model,
              status:
                working && holder === entry.participantId
                  ? ("working" as const)
                  : isAnsweringOnTheSide(thread, entry.participantId)
                    ? ("answering" as const)
                    : ("idle" as const),
              canAnswer,
              canReview: review !== undefined,
              ...(review ? { reviewAccess: review } : {}),
              roomTools:
                roomTools === true
                  ? ("attached" as const)
                  : roomTools === false
                    ? ("unavailable" as const)
                    : ("next_turn" as const),
              you: entry.participantId === scope.participantId,
            })),
          );
        },
      );
      return { outcome: "ok", agents } satisfies RoomAgentsResult;
    });

  /** Titles of the threads this thread's cross-thread messages came from. */
  const titlesOfThreadsIn = (thread: OrchestrationThread) =>
    Effect.gen(function* () {
      const ids = new Set<ThreadId>();
      for (const message of thread.messages) {
        if (message.fromThread !== undefined) ids.add(message.fromThread.threadId);
      }
      const titles = new Map<ThreadId, string>();
      yield* Effect.forEach(
        ids,
        (threadId) =>
          deps.threadTitleOf(threadId).pipe(
            Effect.tap((title) =>
              Effect.sync(() => {
                if (title !== undefined) titles.set(threadId, title);
              }),
            ),
          ),
        { discard: true },
      );
      return titles;
    });

  const roomHistory = (
    scope: McpInvocationScope,
    input: {
      readonly before?: number | undefined;
      readonly limit?: number | undefined;
      readonly query?: string | undefined;
      readonly messageId?: string | undefined;
      readonly offset?: number | undefined;
    },
  ): Effect.Effect<RoomHistoryResult> =>
    Effect.gen(function* () {
      if (!scope.roomTools.has("room_history")) {
        return {
          ...refused(notAllowed("room_history")),
          messages: [],
          before: null,
        } satisfies RoomHistoryResult;
      }
      const room = yield* loadRoom(deps.readThread(scope.threadId));
      if (room === undefined) {
        return {
          ...refused("This thread is gone."),
          messages: [],
          before: null,
        } satisfies RoomHistoryResult;
      }
      if (
        input.messageId === undefined
          ? input.offset !== undefined
          : input.before !== undefined || input.query !== undefined || input.limit !== undefined
      ) {
        return {
          ...refused(
            "Use messageId with an optional offset, or use before, query and limit to list messages.",
          ),
          messages: [],
          before: null,
        };
      }
      const page = roomHistoryPage({
        messages: room.thread.messages,
        openRequests: room.thread.agentRequests.open,
        queuedFollowUps: room.thread.queuedFollowUps,
        entries: room.entries,
        threadTitles: yield* titlesOfThreadsIn(room.thread),
        before:
          input.before !== undefined && Number.isFinite(input.before) ? input.before : undefined,
        limit: input.limit,
        query: input.query,
        messageId: input.messageId,
        offset: input.offset,
      });
      if (input.messageId !== undefined && page.messages.length === 0) {
        return {
          ...refused("No message or text at that offset in this room."),
          messages: [],
          before: null,
        };
      }
      return { outcome: "ok", ...page } satisfies RoomHistoryResult;
    });

  const checkoutOf = (thread: RoomSummary) =>
    Effect.gen(function* () {
      const projectRoot =
        thread.effectiveCwd === null && thread.worktreePath === null
          ? yield* deps.readProjectRoot(thread.projectId)
          : undefined;
      return roomCheckoutCwd(thread, projectRoot);
    });

  const roomDiff = (
    scope: McpInvocationScope,
    input: {
      readonly view: RoomDiffView;
      readonly base?: string | undefined;
      readonly path?: string | undefined;
      readonly search?: string | undefined;
      readonly regex?: boolean | undefined;
      readonly startLine?: number | undefined;
      readonly endLine?: number | undefined;
    },
  ): Effect.Effect<RoomDiffResult> =>
    Effect.gen(function* () {
      if (!scope.roomTools.has("room_diff")) {
        return refused(notAllowed("room_diff")) satisfies RoomDiffResult;
      }
      const thread = yield* deps.readThreadShell(scope.threadId);
      const cwd = thread !== undefined ? yield* checkoutOf(thread) : undefined;
      if (cwd === undefined) {
        return refused("This room has no checkout to read.") satisfies RoomDiffResult;
      }
      return yield* roomGit.view({ cwd, ...input }).pipe(
        Effect.map((result) => ({ outcome: "ok" as const, ...result }) satisfies RoomDiffResult),
        Effect.catch((error: RoomGitError) =>
          Effect.succeed({
            outcome: error.outcome,
            detail: error.message,
          } satisfies RoomDiffResult),
        ),
      );
    });

  // ---------------------------------------------------------------------------
  // Requests
  // ---------------------------------------------------------------------------

  interface RequestArrival {
    readonly room: Room;
    readonly target: RoomAgentEntry;
    readonly callerTurnId: TurnId;
  }

  /**
   * Who is asked, and the caller's turn: a request made outside the caller's
   * own turn, or of an agent the room does not have, is refused here.
   */
  const arrive = (
    scope: McpInvocationScope,
    tool: RoomToolName,
    agent: string,
    text: string,
  ): Effect.Effect<RequestArrival | { readonly refused: string }> =>
    Effect.gen(function* () {
      if (!scope.roomTools.has(tool) || scope.side !== undefined) {
        return { refused: notAllowed(tool) };
      }
      if (text.trim().length === 0) {
        return { refused: "Say what you want from the other agent." };
      }
      const room = yield* loadRoom(deps.readThread(scope.threadId));
      if (room === undefined) {
        return { refused: "This thread is gone." };
      }
      if (activeParticipants(room.thread).length === 0) {
        return { refused: "This thread has no other agents." };
      }
      const resolved = resolveRoomAgent(room.entries, agent);
      if (resolved.kind !== "found") {
        return { refused: resolved.detail };
      }
      const callerTurnId = room.thread.session?.activeTurnId ?? null;
      if (callerTurnId === null) {
        return { refused: "Requests can only be made during your own turn." };
      }
      return { room, target: resolved.entry, callerTurnId };
    });

  /** The shared rules, read from the thread as the call arrived. */
  const precheck = (
    scope: McpInvocationScope,
    kind: RoomAgentRequestKind,
    arrival: RequestArrival,
    batchId?: RoomAgentBatchId,
  ) =>
    agentRequestRefusal(arrival.room.thread, {
      kind,
      from: { participantId: scope.participantId },
      to: { participantId: arrival.target.participantId },
      callerTurnId: arrival.callerTurnId,
      chainEpoch: arrival.room.thread.agentRequests.chainEpoch,
      ...(batchId !== undefined ? { batchId } : {}),
    });

  const submitCommand = (input: {
    readonly scope: McpInvocationScope;
    readonly kind: RoomAgentRequestKind;
    readonly arrival: RequestArrival;
    readonly requestId: RoomAgentRequestId;
    readonly text: string;
    readonly sideTurnId?: SideTurnId;
    readonly reviewInput?: RoomReviewInput;
    readonly batchId?: RoomAgentBatchId;
    readonly replyAsMessage?: boolean;
    readonly waitDeadlineAt?: IsoDateTime;
  }) =>
    Effect.gen(function* () {
      const createdAt = yield* nowIso;
      return yield* deps.engine
        .dispatch({
          type: "thread.agent-request.submit",
          commandId: CommandId.make(`server:room-request:${input.requestId}`),
          threadId: input.scope.threadId,
          requestId: input.requestId,
          kind: input.kind,
          from: { participantId: input.scope.participantId },
          to: { participantId: input.arrival.target.participantId },
          callerTurnId: input.arrival.callerTurnId,
          chainEpoch: input.arrival.room.thread.agentRequests.chainEpoch,
          message: { messageId: MessageId.make(randomUUID()), text: input.text },
          ...(input.sideTurnId !== undefined ? { sideTurnId: input.sideTurnId } : {}),
          ...(input.reviewInput !== undefined ? { reviewInput: input.reviewInput } : {}),
          ...(input.batchId !== undefined ? { batchId: input.batchId } : {}),
          ...(input.replyAsMessage ? { replyAsMessage: true } : {}),
          ...(input.waitDeadlineAt !== undefined ? { waitDeadlineAt: input.waitDeadlineAt } : {}),
          createdAt,
        })
        .pipe(
          Effect.as(undefined),
          Effect.catch((error) => Effect.succeed(dispatchDetail(error))),
        );
    });

  /** Close an ask or review before its side answer settles (a timeout). */
  const settleRequestEarly = (
    threadId: ThreadId,
    requestId: RoomAgentRequestId,
    outcome: "timeout",
    error: string,
  ) =>
    Effect.gen(function* () {
      yield* deps.engine
        .dispatch({
          type: "thread.agent-request.settle",
          commandId: CommandId.make(`server:room-request-timeout:${requestId}`),
          threadId,
          requestId,
          outcome,
          error,
          createdAt: yield* nowIso,
        })
        .pipe(Effect.ignore);
    });

  const interruptSideTurn = (threadId: ThreadId, sideTurnId: SideTurnId) =>
    Effect.gen(function* () {
      yield* deps.engine
        .dispatch({
          type: "thread.side-turn.interrupt",
          commandId: CommandId.make(`server:room-request-interrupt:${randomUUID()}`),
          threadId,
          sideTurnId,
          createdAt: yield* nowIso,
        })
        .pipe(Effect.ignore);
    });

  /** The answer message's text, bounded. */
  const readAnswer = (threadId: ThreadId, messageId: MessageId) =>
    deps
      .readThread(threadId)
      .pipe(Effect.map((thread) => thread?.messages.find((message) => message.id === messageId)));

  const answerResult = (
    scope: McpInvocationScope,
    base: Pick<RoomAnswerResult, "agent" | "requestId" | "sideTurnId">,
    sideTurnId: SideTurnId,
    settled: Settled,
  ) =>
    Effect.gen(function* () {
      const answered =
        (settled.via === "side-turn" && settled.outcome === "completed") ||
        (settled.via === "request" && settled.outcome === "answered");
      if (!answered) {
        const outcome =
          settled.outcome === "failed"
            ? ("failed" as const)
            : settled.outcome === "timeout"
              ? ("timeout" as const)
              : ("stopped" as const);
        return {
          ...base,
          outcome,
          ...(settled.error !== undefined ? { detail: settled.error } : {}),
        } satisfies RoomAnswerResult;
      }
      const messageId =
        (settled.via === "side-turn" ? settled.answerMessageId : undefined) ??
        sideAnswerMessageId(sideTurnId);
      const message = yield* readAnswer(scope.threadId, messageId);
      if (message === undefined || message.text.trim().length === 0) {
        return {
          ...base,
          outcome: "answered",
          answer: "(It finished without writing an answer.)",
        } satisfies RoomAnswerResult;
      }
      const bounded = clipSideAnswer(message.text);
      return {
        ...base,
        outcome: "answered",
        answer: bounded.text,
        ...(bounded.clipped ? { answerClipped: true } : {}),
        answerMessageId: message.id,
      } satisfies RoomAnswerResult;
    });

  /**
   * Switch an ask or review whose call stops waiting to answering by message.
   * False when the decider refuses: it settled meanwhile, Stop came, or the
   * caller's turn is over.
   */
  const detachRequest = (threadId: ThreadId, requestId: RoomAgentRequestId) =>
    Effect.gen(function* () {
      return yield* deps.engine
        .dispatch({
          type: "thread.agent-request.detach",
          commandId: CommandId.make(`server:room-request-detach:${requestId}`),
          threadId,
          requestId,
          createdAt: yield* nowIso,
        })
        .pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
    });

  /**
   * One ask or review, from the rules to its answer. Runs in the request
   * registry, so a dropped call does not end it; `abandoned` completes when
   * every call waiting on it has gone. An answer that outruns the call goes
   * on, and comes back to the caller as a message (`continuing`). The user
   * writing to the caller ends the wait the same way: a provider reads their
   * words only once this call returns, and they should not wait on an answer
   * that can just as well come later.
   */
  const runAnswerRequest = (input: {
    readonly wait?: boolean | undefined;
    readonly scope: McpInvocationScope;
    readonly kind: "ask" | "review";
    readonly arrival: RequestArrival;
    readonly text: string;
    readonly title?: string | undefined;
    readonly basis: RoomReviewBasisRequest | undefined;
    readonly abandoned: Effect.Effect<void>;
    /** A review asked of several agents: its batch, and the basis captured once for all. */
    readonly batch?: { readonly batchId: RoomAgentBatchId; readonly reviewInput: RoomReviewInput };
    readonly onSubmitSettled?: (submitted: boolean) => Effect.Effect<void>;
  }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, kind, arrival } = input;
        let submitSettled = false;
        const settleSubmit = (didSubmit: boolean) =>
          Effect.suspend(() => {
            if (submitSettled) return Effect.void;
            submitSettled = true;
            return input.onSubmitSettled?.(didSubmit) ?? Effect.void;
          });
        yield* Effect.addFinalizer(() => settleSubmit(false));
        const base = { agent: agentLabel(arrival.target) };
        const refusal = precheck(scope, kind, arrival, input.batch?.batchId);
        if (refusal !== null) {
          yield* settleSubmit(false);
          return {
            ...base,
            outcome: refusal.outcome,
            detail: refusal.detail,
          } satisfies RoomAnswerResult;
        }
        if (kind === "review" && !input.batch && !(yield* reviewAccess(arrival.target))) {
          yield* settleSubmit(false);
          return unavailableReview(arrival.target);
        }
        if (kind === "ask" && !(yield* canAnswerOnTheSide(arrival.target))) {
          yield* settleSubmit(false);
          return {
            ...base,
            outcome: "refused",
            detail: `${arrival.target.name} cannot answer on the side here. ${sideAnswerDriversInWords()}. Use room_hand_off for a working turn if needed.`,
          } satisfies RoomAnswerResult;
        }
        const background = kind === "review" && !input.wait;
        const caller = roomAgentEntryFor(arrival.room.entries, scope.participantId);
        const deadline = roomRequestDeadline(
          caller !== undefined
            ? yield* deps.driverKindOf(caller.modelSelection.instanceId)
            : undefined,
        );
        const requestId = RoomAgentRequestId.make(randomUUID());
        const sideTurnId = SideTurnId.make(randomUUID());
        const ids = { ...base, requestId, sideTurnId };
        let submitted = false;

        // One clock for the whole call, capture included. The call ends when
        // it runs out, or when the last waiter leaves.
        const waitDeadlineAt = IsoDateTime.make(
          new Date((yield* Clock.currentTimeMillis) + Duration.toMillis(deadline)).toISOString(),
        );
        const clock = yield* Effect.forkScoped(Effect.sleep(deadline));
        const callEnds = Effect.raceFirst(
          Fiber.join(clock).pipe(Effect.as("timeout" as const)),
          input.abandoned.pipe(Effect.as("abandoned" as const)),
        );

        // Listening before the request exists, so its settle cannot slip by,
        // and apart from the call, so an answer that lands just as time runs
        // out is still caught.
        const events = background ? Stream.empty : yield* deps.engine.subscribeDomainEvents;
        const listener = yield* Effect.forkScoped(
          events.pipe(
            Stream.map(settledBy(scope.threadId, requestId, sideTurnId)),
            Stream.filter((value): value is Settled => value !== undefined),
            Stream.runHead,
          ),
        );
        // Accepted, not submitted: the provider has the words by then, so the
        // call's result does not reach the agent ahead of them. Its own
        // subscription, since one subscription hands each event to one reader.
        const steerEvents = background ? Stream.empty : yield* deps.engine.subscribeDomainEvents;
        const isSteer = isUserSteerInto(arrival.callerTurnId, scope.participantId);
        const steerListener = yield* Effect.forkScoped(
          steerEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.follow-up-accepted" &&
                event.payload.threadId === scope.threadId &&
                isSteer(event.payload.messageId, event.payload),
            ),
            Stream.runHead,
          ),
        );
        const answered = (settled: Option.Option<Settled>) =>
          Option.isNone(settled)
            ? Effect.succeed({
                ...ids,
                outcome: "failed",
                detail: "The server stopped before the answer came.",
              } satisfies RoomAnswerResult)
            : answerResult(scope, ids, sideTurnId, settled.value);

        // A review's capture, then the request. A submit in flight finishes
        // even when the call ends, so `submitted` is right once this returns.
        const send = Effect.gen(function* () {
          let reviewInput: RoomReviewInput | undefined = input.batch?.reviewInput;
          if (kind === "review" && reviewInput === undefined) {
            const cwd = yield* checkoutOf(arrival.room.thread);
            if (cwd === undefined) {
              return {
                ...base,
                outcome: "failed",
                detail: "This room has no checkout to review.",
              } satisfies RoomAnswerResult;
            }
            const captured = yield* roomGit
              .captureReviewBasis(cwd, input.basis ?? "uncommitted")
              .pipe(Effect.result);
            if (captured._tag === "Failure") {
              return {
                ...base,
                outcome: captured.failure.outcome,
                detail: `The review's basis could not be captured: ${captured.failure.message}`,
              } satisfies RoomAnswerResult;
            }
            reviewInput = { ...captured.success, ...reviewTitle(input.title) };
          }
          const rejected = yield* submitCommand({
            scope,
            kind,
            arrival,
            requestId,
            text: input.text,
            sideTurnId,
            ...(background ? { replyAsMessage: true } : { waitDeadlineAt }),
            ...(reviewInput !== undefined ? { reviewInput } : {}),
            ...(input.batch !== undefined ? { batchId: input.batch.batchId } : {}),
          }).pipe(
            Effect.tap((rejection) =>
              Effect.sync(() => {
                submitted = rejection === undefined;
              }).pipe(Effect.andThen(settleSubmit(rejection === undefined))),
            ),
            Effect.uninterruptible,
          );
          return rejected !== undefined
            ? ({ ...ids, outcome: "failed", detail: rejected } satisfies RoomAnswerResult)
            : ("sent" as const);
        });

        const sent = yield* Effect.raceFirst(send, callEnds);
        if (typeof sent === "object") {
          yield* settleSubmit(false);
          return sent;
        }
        if (sent !== "sent") {
          yield* settleSubmit(false);
        }
        const what = kind === "review" ? "review" : "answer";
        let ending: "timeout" | "abandoned";
        if (background && submitted) {
          return {
            ...ids,
            outcome: "continuing" as const,
            detail: `${arrival.target.name} will send the review as a message when ready. You can keep working.`,
          };
        }
        if (sent === "sent") {
          // The steer may have come before the call got here: another tool the
          // agent asked for at the same time held this one back until then.
          const latest = yield* deps.readThread(scope.threadId);
          const steered =
            latest !== undefined &&
            hasUnreadUserSteer(latest, arrival.callerTurnId, scope.participantId)
              ? Effect.void
              : Fiber.join(steerListener).pipe(
                  Effect.flatMap((steer) => (Option.isSome(steer) ? Effect.void : Effect.never)),
                );
          const first = yield* Effect.raceFirst(
            Fiber.join(listener),
            Effect.raceFirst(callEnds, steered.pipe(Effect.as("steered" as const))),
          );
          if (first === "steered" && (yield* detachRequest(scope.threadId, requestId))) {
            return {
              ...ids,
              outcome: "continuing",
              detail: `The user just wrote to you; their message comes with this result or right after it. ${arrival.target.name} is still working on it, and its ${what} will come to you as a message when it is done, so go on without it; there is no need to look for it. Do not ask again.`,
            } satisfies RoomAnswerResult;
          }
          // Refused: the answer landed, or the turn is ending. That settles the
          // call in a moment, so it waits as it would have.
          const waited =
            first === "steered" ? yield* Effect.raceFirst(Fiber.join(listener), callEnds) : first;
          if (typeof waited !== "string") {
            return yield* answered(waited);
          }
          ending = waited;
        } else {
          ending = sent;
        }

        // Out of time: the answer goes on and comes back as a message. If the
        // decider refuses that, the request just settled or is being stopped,
        // so its settle is a moment away.
        if (submitted && ending === "timeout") {
          if (yield* detachRequest(scope.threadId, requestId)) {
            return {
              ...ids,
              outcome: "continuing",
              detail: `${arrival.target.name} is still working on it. Its ${what} will come to you as a message when it is done, so carry on or end your turn; there is no need to look for it. Do not ask again.`,
            } satisfies RoomAnswerResult;
          }
          const late = yield* Effect.raceFirst(
            Fiber.join(listener),
            Effect.sleep(DETACH_REFUSED_GRACE).pipe(Effect.as("late" as const)),
          );
          if (late !== "late") {
            return yield* answered(late);
          }
        }
        // Nobody is waiting any more: stop what was started. A timeout is
        // recorded as one first, so the chat says so.
        if (submitted) {
          if (ending === "timeout") {
            yield* settleRequestEarly(
              scope.threadId,
              requestId,
              "timeout",
              `No answer within ${Duration.format(deadline)}.`,
            );
          }
          yield* interruptSideTurn(scope.threadId, sideTurnId);
        }
        return ending === "timeout"
          ? ({
              ...ids,
              outcome: "timeout",
              detail: `No answer within ${Duration.format(deadline)}; it was stopped.`,
            } satisfies RoomAnswerResult)
          : ({
              ...ids,
              outcome: "stopped",
              detail: "The call was dropped.",
            } satisfies RoomAnswerResult);
      }),
    );

  const answerRequest = (input: {
    readonly wait?: boolean | undefined;
    readonly scope: McpInvocationScope;
    readonly kind: "ask" | "review";
    readonly agent: string;
    readonly text: string;
    readonly title?: string | undefined;
    readonly basis?: RoomReviewBasisRequest | undefined;
  }): Effect.Effect<RoomAnswerResult> =>
    Effect.gen(function* () {
      const tool = input.kind === "ask" ? "room_ask" : "room_review";
      const arrival = yield* arrive(input.scope, tool, input.agent, input.text);
      if ("refused" in arrival) {
        return refused(arrival.refused) satisfies RoomAnswerResult;
      }
      const basisKey =
        input.basis === undefined || input.basis === "uncommitted"
          ? "uncommitted"
          : `base:${input.basis.base}`;
      const key = [
        input.scope.threadId,
        arrival.callerTurnId,
        input.kind,
        arrival.target.key,
        input.text.trim(),
        input.kind === "review" ? basisKey : "",
      ].join("\u0000");
      return yield* deps.requests.join(key, (abandoned) =>
        runAnswerRequest({
          scope: input.scope,
          kind: input.kind,
          wait: input.wait,
          arrival,
          text: input.text.trim(),
          title: input.title,
          basis: input.basis,
          abandoned,
        }),
      );
    });

  /**
   * A review asked of several agents at once. The changes are captured once,
   * so every agent reviews the same thing; each gets its own request and side
   * answer, and they run side by side. The requests share a batch, which
   * counts once toward the agents' request limit. Each reply goes to the
   * caller as it finishes unless the caller chose to wait for all of them.
   */
  const reviewBatch = (input: {
    readonly wait?: boolean | undefined;
    readonly scope: McpInvocationScope;
    readonly agents: ReadonlyArray<string>;
    readonly text: string;
    readonly title?: string | undefined;
    readonly basis: RoomReviewBasisRequest | undefined;
  }): Effect.Effect<RoomAnswerResult> =>
    Effect.gen(function* () {
      const names = input.agents.map((name) => name.trim()).filter((name) => name.length > 0);
      if (names.length < 2) {
        return refused("Name two or three agents in `agents`, or one in `agent`.");
      }
      if (names.length > MAX_LIVE_SIDE_TURNS) {
        return refused(`At most ${MAX_LIVE_SIDE_TURNS} agents review at once.`);
      }
      const arrivals: Array<RequestArrival> = [];
      const unavailable = new Map<number, RoomAnswerResult>();
      const seen = new Set<string>();
      for (const [index, name] of names.entries()) {
        const arrival = yield* arrive(input.scope, "room_review", name, input.text);
        if ("refused" in arrival) {
          unavailable.set(index, refused(`${name}: ${arrival.refused}`));
          continue;
        }
        if (seen.has(arrival.target.key)) return refused("Name each agent once.");
        seen.add(arrival.target.key);
        const refusal = precheck(input.scope, "review", arrival);
        if (refusal) {
          unavailable.set(index, { ...refusal, agent: agentLabel(arrival.target) });
        } else if (!(yield* reviewAccess(arrival.target))) {
          unavailable.set(index, unavailableReview(arrival.target));
        } else {
          arrivals.push(arrival);
        }
      }
      const collect = (reviews: ReadonlyArray<RoomAnswerResult>) => {
        let i = 0;
        return summarizeReviews(names.map((_, index) => unavailable.get(index) ?? reviews[i++]!));
      };
      if (!arrivals.length) return collect([]);
      const batchFailure = (failure: RoomAnswerResult) =>
        unavailable.size === 0
          ? failure
          : {
              ...collect(arrivals.map(({ target }) => ({ ...failure, agent: agentLabel(target) }))),
              outcome: failure.outcome,
              detail: failure.detail,
            };
      const first = arrivals[0]!;
      const text = input.text.trim();
      const basisKey =
        input.basis === undefined || input.basis === "uncommitted"
          ? "uncommitted"
          : `base:${input.basis.base}`;
      const key = [
        input.scope.threadId,
        first.callerTurnId,
        "review-batch",
        ...names,
        text,
        basisKey,
      ].join("\u0000");
      // An identical call made again joins this one (it is already running
      // its answers), so the room's room for more is checked only here.
      return yield* deps.requests.join(key, (abandoned) =>
        Effect.gen(function* () {
          const free = MAX_LIVE_SIDE_TURNS - liveSideTurns(first.room.thread).length;
          if (arrivals.length > free) {
            return batchFailure({
              outcome: "busy",
              detail:
                free <= 0
                  ? `${MAX_LIVE_SIDE_TURNS} agents are already answering on the side. Try again once one finishes.`
                  : `Only ${free} more agent${free === 1 ? "" : "s"} can answer on the side right now. Ask fewer, or try again once one finishes.`,
            });
          }
          const cwd = yield* checkoutOf(first.room.thread);
          if (cwd === undefined) {
            return batchFailure({
              outcome: "failed",
              detail: "This room has no checkout to review.",
            });
          }
          // Nobody waiting by the time the changes are captured: nothing is sent.
          const capturedOrDropped = yield* Effect.raceFirst(
            roomGit.captureReviewBasis(cwd, input.basis ?? "uncommitted").pipe(Effect.result),
            abandoned.pipe(Effect.as("dropped" as const)),
          );
          if (capturedOrDropped === "dropped") {
            return batchFailure({
              outcome: "stopped",
              detail: "The call was dropped.",
            });
          }
          const captured = capturedOrDropped;
          if (captured._tag === "Failure") {
            return batchFailure({
              outcome: captured.failure.outcome,
              detail: `The review's basis could not be captured: ${captured.failure.message}`,
            });
          }
          // The live requests disappear on settlement. Keep the same id on
          // the captured input so chat can still group the reviews on reload.
          const batchId = randomUUID();
          const batch = {
            batchId: RoomAgentBatchId.make(batchId),
            reviewInput: {
              ...captured.success,
              ...reviewTitle(input.title),
              batchId: CommandId.make(batchId),
            },
          };
          const recordAnalytics = deps.recordAnalytics;
          let remainingSubmissions = arrivals.length;
          let startedReviewers = 0;
          const onSubmitSettled =
            arrivals.length >= 2 && recordAnalytics !== undefined
              ? (didSubmit: boolean) =>
                  Effect.suspend(() => {
                    if (didSubmit) startedReviewers += 1;
                    remainingSubmissions -= 1;
                    return remainingSubmissions === 0 && startedReviewers >= 2
                      ? recordAnalytics("room.council_review.started", {
                          reviewerCount: startedReviewers,
                        })
                      : Effect.void;
                  })
              : undefined;
          const reviews = yield* Effect.forEach(
            arrivals,
            (arrival) =>
              runAnswerRequest({
                scope: input.scope,
                kind: "review",
                wait: input.wait && unavailable.size === 0,
                arrival,
                text,
                basis: input.basis,
                abandoned,
                batch,
                ...(onSubmitSettled !== undefined ? { onSubmitSettled } : {}),
              }),
            { concurrency: "unbounded" },
          );
          return collect(reviews);
        }),
      );
    });

  const roomHandOff = (
    scope: McpInvocationScope,
    input: { readonly agent: string; readonly message: string },
  ): Effect.Effect<RoomHandOffResult> =>
    Effect.gen(function* () {
      const arrival = yield* arrive(scope, "room_hand_off", input.agent, input.message);
      if ("refused" in arrival) {
        return refused(arrival.refused) satisfies RoomHandOffResult;
      }
      const text = input.message.trim();
      const base = { agent: agentLabel(arrival.target) };
      // The same hand-off, already made in this turn: that one stands.
      const { thread } = arrival.room;
      const same = thread.agentRequests.open.find(
        (request) =>
          request.kind === "hand_off" &&
          request.callerTurnId === arrival.callerTurnId &&
          (request.from.participantId ?? null) === scope.participantId &&
          (request.to.participantId ?? null) === arrival.target.participantId &&
          thread.messages.find((message) => message.id === request.requestMessageId)?.text === text,
      );
      if (same !== undefined) {
        return {
          ...base,
          outcome: "queued",
          requestId: same.requestId,
        } satisfies RoomHandOffResult;
      }
      const key = [scope.threadId, arrival.callerTurnId, "hand_off", arrival.target.key, text].join(
        "\u0000",
      );
      return yield* deps.requests.join(key, () =>
        Effect.gen(function* () {
          const refusal = precheck(scope, "hand_off", arrival);
          if (refusal !== null) {
            return {
              ...base,
              outcome: refusal.outcome,
              detail: refusal.detail,
            } satisfies RoomHandOffResult;
          }
          const requestId = RoomAgentRequestId.make(randomUUID());
          const rejected = yield* submitCommand({
            scope,
            kind: "hand_off",
            arrival,
            requestId,
            text,
          });
          return rejected !== undefined
            ? ({
                ...base,
                outcome: "failed",
                detail: rejected,
                requestId,
              } satisfies RoomHandOffResult)
            : ({ ...base, outcome: "queued", requestId } satisfies RoomHandOffResult);
        }),
      );
    });

  // ---------------------------------------------------------------------------
  // Invites
  // ---------------------------------------------------------------------------

  const INVITES_OFF = `Bringing in other agents is turned off (${placeMarkdownLink("threads.agentInvites")}).`;

  interface InviteCandidate {
    readonly key: string;
    readonly provider: ServerProvider;
    readonly modelSelection: ModelSelection;
    /** As the model picker shows it: "GPT-6 Astra". */
    readonly name: string;
    /** Its reasoning setting, when it has one an invite can choose from. */
    readonly reasoning: ReturnType<typeof findReasoningOptionDescriptor>;
  }

  const inviteCandidates = (providers: ReadonlyArray<ServerProvider>) =>
    providers.filter(isInvitableProvider).flatMap((provider) =>
      provider.models
        .filter((model) => model.isHidden !== true)
        .map((model): InviteCandidate => ({
          key: `${provider.instanceId}/${model.slug}`,
          provider,
          modelSelection: { instanceId: provider.instanceId, model: model.slug },
          name: model.shortName ?? model.name,
          reasoning: findReasoningOptionDescriptor(model.capabilities?.optionDescriptors ?? []),
        })),
    );

  const sameModel = (left: ModelSelection, right: ModelSelection) =>
    left.instanceId === right.instanceId && left.model === right.model;

  /** The model an invite names: a key wins outright; a name must fit one model. */
  const resolveInviteCandidate = (
    candidates: ReadonlyArray<InviteCandidate>,
    input: string,
  ): InviteCandidate | { readonly refused: string } => {
    const trimmed = input.trim();
    const byKey = candidates.find(
      (candidate) => candidate.key.toLowerCase() === trimmed.toLowerCase(),
    );
    if (byKey !== undefined) {
      return byKey;
    }
    const wanted = normalizeAgentName(trimmed);
    const matches = candidates.filter((candidate) =>
      [
        candidate.name,
        candidate.modelSelection.model,
        `${inviteProviderName(candidate.provider)} ${candidate.name}`,
      ].some((name) => normalizeAgentName(name) === wanted),
    );
    if (matches.length === 1) {
      return matches[0]!;
    }
    const listed = (matches.length > 1 ? matches : candidates)
      .map((candidate) => `${candidate.name} (${candidate.key})`)
      .join(", ");
    return {
      refused:
        matches.length > 1
          ? `"${trimmed}" fits more than one model: ${listed}. Use the key.`
          : wanted.length === 0
            ? `Name a model. Available: ${listed}.`
            : `No available model is called "${trimmed}". Available: ${listed}.`,
    };
  };

  /**
   * The reasoning level an invite names, as the option its agent runs with:
   * by id ("xhigh") or as the model picker labels it ("Extra High"). None
   * named (absent or blank) leaves the choice to the model.
   */
  const resolveInviteReasoning = (
    candidate: InviteCandidate,
    input: string | undefined,
  ): { readonly id: string; readonly value: string } | undefined | { readonly refused: string } => {
    const trimmed = input?.trim() ?? "";
    if (trimmed.length === 0) {
      return undefined;
    }
    const levels = candidate.reasoning?.options ?? [];
    if (candidate.reasoning === undefined || levels.length === 0) {
      return {
        refused: `${candidate.name} has no reasoning levels to choose from. Leave \`reasoning\` out.`,
      };
    }
    const level = matchReasoningLevel({ option: candidate.reasoning.id, levels }, trimmed);
    return level !== undefined
      ? { id: candidate.reasoning.id, value: level.id }
      : {
          refused: `${candidate.name} has no reasoning level called "${trimmed}". Its levels: ${levels
            .map((option) => option.id)
            .join(", ")}.`,
        };
  };

  const roomAvailableAgents = (
    scope: McpInvocationScope,
  ): Effect.Effect<RoomAvailableAgentsResult> =>
    Effect.gen(function* () {
      const none = { providers: [] };
      if (!scope.roomTools.has("room_available_agents") || scope.side !== undefined) {
        return { ...refused(notAllowed("room_available_agents")), ...none };
      }
      const mode = yield* deps.invitesMode;
      if (mode === "off") {
        return { ...refused(INVITES_OFF), ...none };
      }
      const room = yield* loadRoom(deps.readThreadShell(scope.threadId));
      if (room === undefined) {
        return { ...refused("This thread is gone."), ...none };
      }
      const present = room.entries.filter((entry) => entry.present);
      const providers = (yield* deps.providers).filter(isInvitableProvider);
      return {
        outcome: "ok",
        invites: mode,
        providers: providers.map((provider) => {
          const billing = inviteBilling(provider);
          return {
            provider: provider.instanceId,
            name: inviteProviderName(provider),
            billing: billing.label,
            perUse: billing.perUse,
            models: inviteCandidates([provider]).map((candidate) => ({
              key: candidate.key,
              name: candidate.name,
              inThread: present.some((entry) =>
                sameModel(entry.modelSelection, candidate.modelSelection),
              ),
              ...(candidate.reasoning !== undefined && candidate.reasoning.options.length > 0
                ? { reasoning: candidate.reasoning.options.map((option) => option.id) }
                : {}),
            })),
          };
        }),
      } satisfies RoomAvailableAgentsResult;
    });

  const REASON_CHAR_LIMIT = 300;

  const roomInvite = (
    scope: McpInvocationScope,
    input: {
      readonly agent: string;
      readonly request: string;
      readonly reason: string;
      readonly suggestion?: "review" | "teammate" | undefined;
      readonly reasoning?: string | undefined;
      readonly basis?: RoomReviewBasisRequest | undefined;
    },
  ): Effect.Effect<RoomInviteResult> =>
    Effect.gen(function* () {
      if (!scope.roomTools.has("room_invite") || scope.side !== undefined) {
        return refused(notAllowed("room_invite")) satisfies RoomInviteResult;
      }
      const text = input.request.trim();
      const reason = input.reason.trim().slice(0, REASON_CHAR_LIMIT).trim();
      if (text.length === 0) {
        return refused("Say what the reviewer should check.") satisfies RoomInviteResult;
      }
      if (reason.length === 0) {
        return refused("Give the user a short reason.") satisfies RoomInviteResult;
      }
      const mode = yield* deps.invitesMode;
      if (mode === "off") {
        return refused(INVITES_OFF) satisfies RoomInviteResult;
      }
      const room = yield* loadRoom(deps.readThread(scope.threadId));
      if (room === undefined) {
        return refused("This thread is gone.") satisfies RoomInviteResult;
      }
      const target = resolveInviteCandidate(inviteCandidates(yield* deps.providers), input.agent);
      if ("refused" in target) {
        return refused(target.refused) satisfies RoomInviteResult;
      }
      const reasoning = resolveInviteReasoning(target, input.reasoning);
      if (reasoning !== undefined && "refused" in reasoning) {
        return refused(reasoning.refused) satisfies RoomInviteResult;
      }
      // The guest as this invite names it: a level, or the model's own choice.
      const guestSelection: ModelSelection =
        reasoning === undefined
          ? target.modelSelection
          : { ...target.modelSelection, options: [reasoning] };
      const alreadyHere = room.entries.find(
        (entry) => entry.present && sameModel(entry.modelSelection, target.modelSelection),
      );
      if (alreadyHere !== undefined) {
        return refused(
          alreadyHere.participantId === scope.participantId
            ? `${alreadyHere.name} is already in this thread.`
            : `${alreadyHere.name} is already in this thread. Ask it with room_review.`,
        ) satisfies RoomInviteResult;
      }
      const callerTurnId = room.thread.session?.activeTurnId ?? null;
      if (callerTurnId === null) {
        return refused("Invites can only be made during your own turn.") satisfies RoomInviteResult;
      }
      const suggestion = input.suggestion ?? "review";
      const chainEpoch = room.thread.agentRequests.chainEpoch;
      const rules = {
        from: { participantId: scope.participantId },
        callerTurnId,
        chainEpoch,
      };
      const refusal = agentInviteRefusal(room.thread, rules);
      if (refusal !== null) {
        return { outcome: refusal.outcome, detail: refusal.detail } satisfies RoomInviteResult;
      }
      const basisKey =
        input.basis === undefined || input.basis === "uncommitted"
          ? "uncommitted"
          : `base:${input.basis.base}`;
      const key = [
        scope.threadId,
        callerTurnId,
        "invite",
        target.key,
        reasoning?.value ?? "",
        text,
        basisKey,
      ].join("\u0000");
      return yield* deps.requests.join(key, () =>
        Effect.gen(function* () {
          const cwd = yield* checkoutOf(room.thread);
          if (cwd === undefined) {
            return {
              outcome: "failed",
              detail: "This thread has no checkout to review.",
            } satisfies RoomInviteResult;
          }
          const captured = yield* roomGit
            .captureReviewBasis(cwd, input.basis ?? "uncommitted")
            .pipe(Effect.result);
          if (captured._tag === "Failure") {
            return {
              outcome: captured.failure.outcome,
              detail: `The review's basis could not be captured: ${captured.failure.message}`,
            } satisfies RoomInviteResult;
          }
          // The capture takes a while: the setting or the provider's sign-in
          // may have changed since the call arrived, and what is sent must
          // match what the user will be shown.
          const modeNow = yield* deps.invitesMode;
          if (modeNow === "off") {
            return refused(INVITES_OFF) satisfies RoomInviteResult;
          }
          // Stop, or the turn ending, while the changes were captured.
          const threadNow = yield* deps.readThread(scope.threadId);
          const refusalNow =
            threadNow === undefined
              ? { outcome: "refused" as const, detail: "This thread is gone." }
              : agentInviteRefusal(threadNow, rules);
          if (refusalNow !== null) {
            return {
              outcome: refusalNow.outcome,
              detail: refusalNow.detail,
            } satisfies RoomInviteResult;
          }
          const providerNow = (yield* deps.providers).find(
            (entry) => entry.instanceId === target.provider.instanceId,
          );
          const targetNow =
            providerNow === undefined
              ? undefined
              : inviteCandidates([providerNow]).find((candidate) => candidate.key === target.key);
          if (providerNow === undefined || targetNow === undefined) {
            return refused(
              `${target.name} is not available any more: its provider is off or signed out.`,
            ) satisfies RoomInviteResult;
          }
          if (
            !offersSelectedReasoning(
              providerNow.models.find((model) => model.slug === target.modelSelection.model)
                ?.capabilities,
              guestSelection.options,
            )
          ) {
            return refused(
              `${target.name} no longer offers the reasoning level "${reasoning?.value}". See room_available_agents.`,
            ) satisfies RoomInviteResult;
          }
          // The same model invited before comes back as that guest, under its
          // name. A new one is named the way the chat names it: the model,
          // numbered after every agent this thread ever had.
          const earlierGuest = room.thread.participants.find(
            (participant) =>
              participant.guest === true &&
              sameModel(participant.modelSelection, target.modelSelection),
          );
          const handle =
            earlierGuest?.handle ??
            nextRoomAgentName(
              target.name,
              room.entries.map((entry) => entry.modelName),
            );
          const requestId = RoomAgentRequestId.make(randomUUID());
          const agent = { key: target.key, name: handle };
          const named = reasoning === undefined ? {} : { reasoning: reasoning.value };
          const rejected = yield* deps.engine
            .dispatch({
              type: "thread.agent-request.submit",
              commandId: CommandId.make(`server:room-invite:${requestId}`),
              threadId: scope.threadId,
              requestId,
              kind: "invite",
              from: rules.from,
              to: { participantId: earlierGuest?.id ?? ThreadParticipantId.make(randomUUID()) },
              callerTurnId,
              chainEpoch,
              message: { messageId: MessageId.make(randomUUID()), text },
              sideTurnId: SideTurnId.make(randomUUID()),
              reviewInput: captured.success,
              invite: {
                guest: { handle, modelSelection: guestSelection },
                reason,
                suggestion,
                billing: inviteBilling(providerNow),
                ...(modeNow === "auto" ? { autoChoice: suggestion } : {}),
              },
              createdAt: yield* nowIso,
            })
            .pipe(
              Effect.as(undefined),
              Effect.catch((error) => Effect.succeed(dispatchDetail(error))),
            );
          if (rejected !== undefined) {
            return {
              outcome: "failed",
              detail: rejected,
              agent,
              ...named,
            } satisfies RoomInviteResult;
          }
          // As the decider decides: it waits while its agent is answering, or
          // the most answer at once.
          const waitsForRoom =
            threadNow !== undefined &&
            (liveSideTurns(threadNow).length >= MAX_LIVE_SIDE_TURNS ||
              (earlierGuest !== undefined && isAnsweringOnTheSide(threadNow, earlierGuest.id)));
          return {
            outcome: modeNow === "auto" ? "started" : "asked_user",
            detail:
              modeNow === "auto"
                ? `${handle} ${waitsForRoom ? "will review once a side answer running now finishes" : "is reviewing"}${suggestion === "teammate" ? ", and joined the thread" : ""}. Its review comes back to you as a message.`
                : "The user will decide. If they agree, the review comes back to you as a message; if not, you will not hear back. Do not ask again unless the user asks you to.",
            agent,
            ...named,
            requestId,
          } satisfies RoomInviteResult;
        }),
      );
    });

  return {
    room_agents: roomAgents,
    room_history: roomHistory,
    room_diff: roomDiff,
    room_ask: (
      scope: McpInvocationScope,
      input: { readonly agent: string; readonly question: string },
    ) => answerRequest({ scope, kind: "ask", agent: input.agent, text: input.question }),
    room_review: (
      scope: McpInvocationScope,
      input: {
        readonly agent?: string | undefined;
        readonly agents?: ReadonlyArray<string> | undefined;
        readonly wait?: boolean | undefined;
        readonly request: string;
        readonly title?: string | undefined;
        readonly basis?: RoomReviewBasisRequest | undefined;
      },
    ): Effect.Effect<RoomAnswerResult> =>
      input.agent !== undefined && input.agents !== undefined
        ? Effect.succeed(refused("Name one agent in `agent`, or several in `agents`, not both."))
        : input.agents !== undefined
          ? reviewBatch({
              scope,
              wait: input.wait,
              agents: input.agents,
              text: input.request,
              title: input.title,
              basis: input.basis,
            })
          : input.agent !== undefined
            ? answerRequest({
                scope,
                kind: "review",
                wait: input.wait,
                agent: input.agent,
                text: input.request,
                title: input.title,
                basis: input.basis,
              })
            : Effect.succeed(refused("Name the agent to review in `agent`.")),
    room_hand_off: roomHandOff,
    room_available_agents: roomAvailableAgents,
    room_invite: roomInvite,
  };
}

/** Longer than a phone's line. An agent that writes a sentence gets it cut. */
const REVIEW_TITLE_MAX = 80;

/** An agent's title for its review, on one line; nothing when it gave no words. */
function reviewTitle(title: string | undefined): { readonly title?: string } {
  const line = Array.from((title ?? "").replace(/\s+/g, " ").trim());
  if (line.length === 0) return {};
  return {
    title:
      line.length > REVIEW_TITLE_MAX
        ? `${line
            .slice(0, REVIEW_TITLE_MAX - 1)
            .join("")
            .trimEnd()}…`
        : line.join(""),
  };
}

/**
 * A batch's result: every review in `reviews`, summed up in `outcome`.
 * `answered` once none is still coming (the failed ones say why), or
 * `continuing` while one will come as a message.
 */
function summarizeReviews(results: ReadonlyArray<RoomAnswerResult>): RoomAnswerResult {
  const reviews = results.map(({ reviews: _nested, ...review }): RoomReviewEntry => review);
  const answered = reviews.filter((review) => review.outcome === "answered").length;
  const continuing = reviews.filter((review) => review.outcome === "continuing").length;
  if (answered === reviews.length) {
    return { outcome: "answered", reviews };
  }
  const parts = [
    `${answered} of ${reviews.length} reviews answered here`,
    ...(continuing > 0
      ? [`${continuing} will come to you as a message when done; do not ask again`]
      : []),
  ];
  return {
    outcome: continuing > 0 ? "continuing" : answered > 0 ? "answered" : reviews[0]!.outcome,
    detail: `${parts.join("; ")}. Each review's outcome is in \`reviews\`.`,
    reviews,
  };
}

export type RoomToolHandlers = ReturnType<typeof makeRoomToolHandlers>;
