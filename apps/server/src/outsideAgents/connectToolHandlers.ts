/**
 * What an outside agent's tools do (docs/design/outside-agents.md, "The MCP
 * server" and "Threads an outside agent starts"). The `/mcp/connect`
 * middleware names the connection (McpConnectInvocation); every handler
 * then:
 *
 * 1. counts the call against the connection's limit (`limit`);
 * 2. reads the connection's live grant again, so a Change or a Remove in
 *    Threadlines applies to this call whatever the tool list showed
 *    (`not_allowed`);
 * 3. sees only the projects in the grant: a thread anywhere else reads as
 *    not found, never as not allowed.
 *
 * Every decision is an outcome in a successful result, never an MCP error,
 * so the structured result always decodes.
 *
 * Starts go the way the app's own first send goes: one `thread.turn.start`
 * with a bootstrap, through ThreadBootstrap.runTurnStart, with the thread
 * labelled (`outsideOrigin`) and the turn carrying the connection's ceiling
 * (`fromOutside`). Sends are plain turn starts with `fromOutside`, refused
 * while the thread is busy, never queued. The decider is the authority on
 * both (orchestration/outsideTurns.ts); the checks here only answer early.
 *
 * Starts and sends are idempotent by the caller's `requestId`
 * (OutsideAgentRequests): a retry in flight joins the first call, one after
 * answers from its row, and the same id with other input is a `conflict`,
 * in flight or after. A claimed row keeps the fresh ids its call dispatches
 * with, so an id reused after its row was pruned is new work under new ids,
 * never a write over an old message. A replay answers only while the
 * thread it names is still in the connection's projects. Stops take a
 * request id too, and a retried stop answers from its row.
 *
 * The assistants door (docs/design/assistants.md, "Tools") runs the same
 * handlers with `door: "assistant"`, which changes these things:
 * - `projects` gives a folder's own name, not its path, which names the
 *   user's home;
 * - `requestId` is required on `thread_start`, `thread_send` and
 *   `thread_stop`;
 * - `thread_start` answers `starting` with the thread id at once, before the
 *   worktree is made: its request row is the durable record, with the thread
 *   id set before work begins, and the setup runs on after the answer, its
 *   outcome recorded on the row. Until the thread exists, `thread_read`,
 *   `thread_wait` and `threads_list` answer for it as `starting`, or
 *   `failed` with why;
 * - `thread_wait` holds at most ASSISTANT_THREAD_WAIT_MAX_SECONDS, under the
 *   relay's request timeout.
 */
import {
  ASSISTANT_THREAD_WAIT_MAX_SECONDS,
  CommandId,
  DEFAULT_NEW_THREAD_RUNTIME_MODE,
  MessageId,
  type ModelSelection,
  ORCHESTRATION_THREAD_SEARCH_MAX_LIMIT,
  ORCHESTRATION_THREAD_SEARCH_MAX_PROJECTS,
  ORCHESTRATION_THREAD_SEARCH_MAX_QUERY_CHARS,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationMessage,
  type OrchestrationProjectCatalogEntry,
  type OrchestrationProjectShell,
  type OrchestrationThread,
  type OrchestrationThreadShell,
  type OrchestrationThreadSearchInput,
  ApprovalRequestId,
  type OutsideAgentAccess,
  type OutsideAgentReach,
  type OutsideAgentConnectionId,
  type OutsideTurnOrigin,
  type ProjectId,
  PULL_REQUEST_LOOKUP_LIMIT,
  type PullRequestListEntry,
  type PullRequestLookupEntry,
  type ScheduledTaskRequest,
  type ServerProvider,
  ThreadId,
  type TurnId,
  OrchestrationDispatchCommandError,
} from "@threadlines/contracts";
import {
  APPROVAL_ACTIVITY_KINDS,
  collectOpenPendingRequests,
  extractPendingRequestId,
  isStalePendingRequestFailureDetail,
  USER_INPUT_ACTIVITY_KINDS,
} from "@threadlines/shared/pendingRequests";
import { exceedsRuntimeMode, saferRuntimeMode } from "@threadlines/shared/runtimeMode";
import {
  canonicalHostFromUrl,
  changeRequestRepositoryName,
  defaultSourceControlHost,
  repositoryHostOf,
} from "@threadlines/shared/sourceControl";
import { truncate } from "@threadlines/shared/String";
import { resolveThreadWorkingCwd } from "@threadlines/shared/threadCwd";
import { isTurnAside } from "@threadlines/shared/transcriptRevert";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { Tool } from "effect/ai";

import {
  type AssistantEvent,
  type AssistantEventsShape,
  decodeEventCursor,
  encodeEventCursor,
} from "../assistants/AssistantEvents.ts";
import { questionAnswerMessageId } from "../orchestration/userInput.ts";
import {
  childModelRefusal,
  providerModelReasoning,
  settleChildReasoning,
} from "../orchestration/childThreadAgents.ts";
import { childWorktreeBranch, derivedUuid } from "../orchestration/childRequestIds.ts";
import { makeSingleFlight } from "../orchestration/Layers/BootstrapTurnStartRuns.ts";
import { ForwardedGrantCap } from "./forwardedCalls.ts";
import { type FoundComputer, type OtherComputersShape, peerAgentOf } from "./OtherComputers.ts";
import {
  isStillGoing,
  stillGoingInputOfShell,
  stopReachOf,
} from "@threadlines/shared/childThreads";
import {
  OUTSIDE_ALREADY_QUEUED,
  outsideCeilingDetail,
  outsideQueuedOf,
  outsideStopRefusal,
  outsideTurnBusy,
} from "../orchestration/outsideTurns.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type {
  ThreadBootstrapShape,
  ThreadTurnStartCommand,
} from "../orchestration/Services/ThreadBootstrap.ts";
import {
  agentForCaller,
  clipMessageText,
  defaultThreadAgent,
  listThreadAgents,
  modelLabel,
  READ_MESSAGE_NOT_FOUND,
  readThreadPage,
  readThreadStatus,
  relatedThreadTitles,
  requestedAgent,
  summarizeThread,
  THREAD_PROMPT_CHAR_LIMIT,
  THREAD_TITLE_CHAR_LIMIT,
  threadLastTurn,
  threadStatus,
  type ThreadStatusFeed,
  type ThreadStatusReading,
  watchThreadStatus,
} from "../threads/threadOperations.ts";
import type { ProjectionTurn } from "../persistence/Services/ProjectionTurns.ts";
import {
  type OutsideQuestionAnswer,
  outsideQuestionAnswers,
  threadWaitingItems,
} from "../threads/threadWaiting.ts";
import type { PullRequestServiceShape } from "../pullRequest/PullRequestService.ts";
import { alertReasonText } from "../pushAlerts/pushAlertRules.ts";
import type { GitVcsDriverShape } from "../vcs/GitVcsDriver.ts";
import {
  type ConnectLimits,
  CONNECT_RUNNING_THREADS,
  CONNECT_STARTS_PER_DAY,
  countsAsRunning,
} from "./connectLimits.ts";
import {
  type AgentsResult,
  type AgentsTool,
  type ComputersResult,
  ConnectToolkit,
  type ProjectsTool,
  INBOX_EVENTS_LIMIT,
  type InboxEvent,
  type InboxNeedsYou,
  type InboxResult,
  type InboxTool,
  type OutsideThreadReadResult,
  type OutsideThreadReadTool,
  type OutsideThreadSendResult,
  type OutsideThreadSendTool,
  type OutsideThreadStartResult,
  type OutsideThreadStartTool,
  type OutsideStartingThread,
  type OutsideThreadAnswerResult,
  type OutsideThreadAnswerTool,
  type OutsideThreadStopResult,
  type OutsideThreadStopTool,
  type OutsideThreadSummary,
  type ProjectsResult,
  THREAD_WAIT_DEFAULT_SECONDS,
  THREAD_WAIT_MAX_SECONDS,
  type ThreadChangesPullRequest,
  type ThreadChangesResult,
  type ThreadChangesTool,
  type ThreadsListResult,
  type ThreadsListTool,
  type ThreadWaitResult,
  type ThreadWaitTool,
} from "./connectTools.ts";
import type {
  OutsideAgentCaller,
  OutsideAgentConnectionsShape,
  OutsideAgentLiveGrant,
} from "./OutsideAgentConnections.ts";
import {
  OUTSIDE_REQUEST_RETENTION_MS,
  type OutsideAgentRequestRow,
  type OutsideAgentRequestsShape,
  type OutsideAgentRequestTool,
} from "./OutsideAgentRequests.ts";

/** `threads_list` lists at most this many. */
const THREADS_LIST_LIMIT = 50;
/** A `requestId`, at most this long. */
const REQUEST_ID_CHAR_LIMIT = 200;
const GIT_TIMEOUT_MS = 15_000;
/** All of an assistant's thread_start git checks, under the relay's 30 s request timeout. */
const ASSISTANT_PLACE_DEADLINE = "10 seconds";
const DAY_MS = 24 * 60 * 60 * 1000;

const REMOVED =
  "This connection was removed in Threadlines. Sign in again from your agent to use it.";
const SEE_ONLY =
  "This connection can only see threads. The user can change that in Threadlines → Settings → Connections.";
const THREAD_NOT_FOUND = "No thread with that id is in your projects. threads_list shows them.";
const NOT_YOURS =
  "You can only send to or stop threads you started. With Work with all threads, the user lets you reach any thread in your projects.";
const NOT_WORK =
  "Only a connection with Work with all threads can answer questions. The user can change that in Threadlines → Settings → Connections.";
const NO_STORE = "Threadlines couldn't keep track of this call. Try again.";
const CONFLICT = {
  outcome: "conflict" as const,
  detail: "That requestId was already used for a different call. Use a new requestId for new work.",
};
const REQUEST_ID_REQUIRED =
  "Send a requestId: any unique string with every thread_start, thread_send and thread_stop, and the same one when you retry the call. Then a retry never does the work twice.";
const SETTING_UP =
  "It's still being set up (its worktree and setup script). Follow it with thread_wait.";
const SET_UP_CUT_OFF =
  "Threadlines restarted while this thread was being set up, before it was made. Start again with a new requestId.";
/** How long a start whose setup failed before its thread existed stays in threads_list. */
const FAILED_START_KEPT = Duration.hours(1);
/** `inbox` reads at most this many threads that need the user, most recently active first. */
const INBOX_WAITING_THREADS = 50;
/** `thread_changes` lists at most this many files. */
const THREAD_CHANGES_FILES = 200;
/** All of `thread_changes`' asking the host and git, well under the relay's 30 s. */
const THREAD_CHANGES_DEADLINE = "6 seconds";
/** How long `thread_answer` waits for the provider to resolve the question before returning. */
const ANSWER_SETTLE_DEADLINE = Duration.seconds(10);
const ANSWER_CLOSED_BEFORE_DELIVERY =
  "That question closed before the answer reached the agent. thread_read shows what's waiting.";
const ANSWER_SETTLE_TIMED_OUT =
  "Timed out waiting for the agent to take the answer. Read the thread to see whether it took, or retry with the same requestId.";
const RECORD_NOT_KEPT =
  "No assistant is connected to this computer, so it keeps no record of what finished or failed. needsYou is live.";
/** Recorded events the user dealt with in Threadlines: opened the thread, marked it done or archived it. */
const SEEN_IN_THREADLINES: ReadonlySet<string> = new Set(["seen", "wrapped", "archived"]);

/** Which door the calls come through (docs/design/assistants.md). */
export type ConnectToolDoor = "local" | "assistant";

/** An assistant's start that answered before its setup, while it has no thread yet. */
interface SettingUp {
  readonly connectionId: OutsideAgentConnectionId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly project: string;
  readonly title: string;
  /** The `starting` answer, for a retry under the same request id. */
  readonly answer: OutsideThreadStartResult;
  state: "starting" | "failed";
  detail: string | undefined;
  /** Done once the setup ended, either way. */
  readonly settled: Deferred.Deferred<void>;
}

export interface ConnectToolDeps {
  readonly connections: Pick<OutsideAgentConnectionsShape, "grant">;
  readonly engine: Pick<
    OrchestrationEngineShape,
    "dispatch" | "getCommandReceipt" | "readThreadEvents"
  >;
  readonly bootstrap: Pick<ThreadBootstrapShape, "runTurnStart">;
  /** The open projects, read without any thread (the project catalog). */
  readonly projects: Effect.Effect<ReadonlyArray<ConnectProject>>;
  /**
   * Thread shells by project or by the connection that started them
   * (ProjectionSnapshotQuery.listThreadShells): never the whole sidebar.
   */
  readonly listThreads: (input: {
    readonly projectIds?: ReadonlyArray<ProjectId>;
    readonly threadIds?: ReadonlyArray<ThreadId>;
    readonly outsideConnectionId?: OutsideAgentConnectionId;
    readonly includeArchived?: boolean;
  }) => Effect.Effect<ReadonlyArray<OrchestrationThreadShell>>;
  /** A thread's project, archived threads included; undefined once deleted. */
  readonly threadProject: (threadId: ThreadId) => Effect.Effect<ProjectId | undefined>;
  readonly readProject: (
    projectId: ProjectId,
  ) => Effect.Effect<OrchestrationProjectShell | undefined>;
  readonly readThread: (threadId: ThreadId) => Effect.Effect<OrchestrationThread | undefined>;
  /** Turns recorded for a thread (including any pending start), for message-following waits. */
  readonly listTurns: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<ProjectionTurn>>;
  /** How threads are doing, and where that comes from (ThreadStatusFeed). */
  readonly status: ThreadStatusFeed;
  readonly providers: Effect.Effect<ReadonlyArray<ServerProvider>>;
  /** The user's default model for new threads (Settings); null: none set. */
  readonly userDefaultModel: Effect.Effect<ModelSelection | null>;
  readonly git: Pick<GitVcsDriverShape, "execute" | "resolveBaseBranchName">;
  /** Threads whose messages match `query` (ThreadSearch); absent: titles only. */
  readonly searchThreads?: (
    input: OrchestrationThreadSearchInput,
  ) => Effect.Effect<ReadonlyArray<ThreadId>>;
  readonly requests: OutsideAgentRequestsShape;
  readonly limits: ConnectLimits;
  /** Agents' scheduled-task changes waiting for the user (ScheduledTasks); empty without them. */
  readonly scheduleRequests: Effect.Effect<ReadonlyArray<ScheduledTaskRequest>>;
  /** Where the user opens a thread (the hosted app's address for it); null when unknown. */
  readonly threadLink: (threadId: ThreadId) => Effect.Effect<string | null>;
  /** The assistants' event record (AssistantEvents): `inbox`'s finished and failed. Absent: none. */
  readonly record?: Pick<AssistantEventsShape, "position" | "since" | "latest">;
  /** The pull request records the app keeps (PullRequestService). Absent: none. */
  readonly pullRequests?: Pick<PullRequestServiceShape, "list" | "lookup">;
  /** The linked computers calls may name (`computer`, OtherComputers). Absent: none. */
  readonly otherComputers?: Pick<OtherComputersShape, "here" | "find" | "reach" | "call">;
}

/** A project as these tools see it. */
export type ConnectProject = Pick<
  OrchestrationProjectCatalogEntry,
  "id" | "kind" | "title" | "workspaceRoot"
> & { readonly leadThreadId?: ThreadId | null | undefined };

type Refusal = {
  readonly outcome: "limit" | "not_allowed";
  readonly detail: string;
  readonly retryAfterSeconds?: number;
};

type StartInput = Tool.Parameters<typeof OutsideThreadStartTool>;
type SendInput = Tool.Parameters<typeof OutsideThreadSendTool>;
type StopInput = Tool.Parameters<typeof OutsideThreadStopTool>;
type AnswerInput = Tool.Parameters<typeof OutsideThreadAnswerTool>;

const nowMillis = Clock.currentTimeMillis;
const isoOf = (millis: number) => new Date(millis).toISOString();

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * Fresh ids for one start or send, kept on its request row: never derived
 * from the caller's request id alone, which may come back once its row is
 * pruned, and new for each attempt, since a refused one leaves a rejected
 * receipt under its command id.
 */
/** The tools a call can send to another computer: all but `computers`. */
type ForwardedTool = Exclude<keyof typeof ConnectToolkit.tools, "computers">;
type ForwardedInput<Name extends ForwardedTool> = Tool.Parameters<
  (typeof ConnectToolkit.tools)[Name]
>;
type ForwardedResult<Name extends ForwardedTool> = Tool.Success<
  (typeof ConnectToolkit.tools)[Name]
>;

/** The level a tool needs, checked here before it goes to another computer. */
const FORWARDED_LEVEL: Readonly<Record<ForwardedTool, OutsideAgentAccess>> = {
  projects: "see",
  agents: "see",
  threads_list: "see",
  thread_read: "see",
  thread_wait: "see",
  inbox: "see",
  thread_changes: "see",
  thread_start: "start",
  thread_send: "start",
  thread_stop: "start",
  thread_answer: "work",
};

/** Tools that change something there: a lost answer may hide one that was made. */
const FORWARD_CHANGES: ReadonlySet<ForwardedTool> = new Set([
  "thread_start",
  "thread_send",
  "thread_stop",
  "thread_answer",
]);

/** What every answer of a tool must have besides its outcome, for one this computer gives itself. */
const EMPTY_ANSWERS: Readonly<Record<ForwardedTool, object>> = {
  projects: { projects: [] },
  agents: { agents: [], default: null, unavailable: [] },
  threads_list: { threads: [] },
  thread_read: { messages: [], next: null, more: false },
  thread_wait: {},
  inbox: { needsYou: [], finished: [], failed: [], more: false, recordKept: false },
  thread_changes: {},
  thread_start: {},
  thread_send: {},
  thread_stop: {},
  thread_answer: {},
};

/** How much sooner a wait on another computer ends than this door's longest, for the trip back. */
const FORWARD_WAIT_MARGIN_SECONDS = 5;

/** How long a forwarded call may take: a wait its seconds and the trip; a local start its setup. */
const forwardTimeout = (name: ForwardedTool, input: object): Duration.Duration =>
  name === "thread_wait"
    ? Duration.seconds(((input as { readonly seconds?: number }).seconds ?? 0) + 15)
    : name === "thread_start"
      ? Duration.minutes(10)
      : Duration.seconds(60);

/** The start of a queued send's command id, which an answer after a restart tells apart. */
const OUTSIDE_QUEUE_COMMAND_PREFIX = "server:outside-queue:";

const freshRequestIds = () => ({
  threadId: ThreadId.make(crypto.randomUUID()),
  messageId: MessageId.make(crypto.randomUUID()),
  commandId: CommandId.make(`server:outside:${crypto.randomUUID()}`),
});

/** What makes two calls under one request id the same call. */
const inputHashOf = (tool: OutsideAgentRequestTool, input: unknown) =>
  derivedUuid("outside-input", tool, JSON.stringify(input));

/** Whether the connection's grant lets it see `projectId`. */
const grantsProject = (grant: OutsideAgentLiveGrant, projectId: ProjectId) =>
  grant.projectIds === null || grant.projectIds.includes(projectId);

/**
 * The projects a connection sees: in its grant, and not General Chats (each
 * of those threads has a scratch folder of its own, and is the user's own
 * conversation, not a project's work).
 */
export const projectsIn = <Project extends ConnectProject>(
  projects: ReadonlyArray<Project>,
  grant: OutsideAgentLiveGrant,
) =>
  projects.filter((project) => project.kind !== "general-chat" && grantsProject(grant, project.id));

/** A folder's own name: an assistant has no use for the path to it, which names the user's home. */
const lastPathSegment = (path: string) => {
  // A backslash separates only on Windows; elsewhere it can be part of a name.
  const separators = /^(?:[a-z]:[\\/]|\\\\)/iu.test(path) ? /[\\/]+/u : /\/+/u;
  return path.split(separators).findLast((segment) => segment !== "") || path;
};

/** The project a call names, by id or by name (case ignored), among the ones it sees. */
export const findProject = <Project extends ConnectProject>(
  projects: ReadonlyArray<Project>,
  wanted: string,
): { readonly project: Project } | { readonly detail: string } => {
  const trimmed = wanted.trim();
  const byId = projects.find((project) => project.id === trimmed);
  if (byId !== undefined) return { project: byId };
  const byName = projects.filter(
    (project) => project.title.toLowerCase() === trimmed.toLowerCase(),
  );
  if (byName.length === 1) return { project: byName[0]! };
  return {
    detail:
      byName.length > 1
        ? `More than one project is called "${trimmed}". Use its id, from projects.`
        : `No project called "${trimmed}" is open to you. projects lists them.`,
  };
};

/**
 * The newest reply in a thread, clipped, with its message (thread_read's
 * `messageId`) and, when clipped, its whole length; nulls when it has none.
 */
const newestReply = (
  thread: OrchestrationThread | undefined,
  shownText: (text: string) => string,
  /** Only this turn's reply (a followed message's); null: the thread's newest. */
  turnId: string | null = null,
): Pick<ThreadWaitResult, "reply" | "replyMessageId" | "replyLength"> => {
  const reply = thread?.messages.findLast(
    (message) =>
      message.role === "assistant" &&
      message.text.trim().length > 0 &&
      (turnId === null || (message.turnId === turnId && message.sideTurnId === undefined)),
  );
  if (reply === undefined) return { reply: null, replyMessageId: null };
  const clipped = clipMessageText(shownText(reply.text.trim()));
  return {
    reply: clipped.text,
    replyMessageId: reply.id,
    ...(clipped.clipped ? { replyLength: clipped.length } : {}),
  };
};

/** Whether `message` started a later main turn in `thread` (not an aside, queued, or unsent). */
const isLaterUserTurnMessage = (message: OrchestrationMessage, queuedIds: ReadonlySet<string>) =>
  message.role === "user" &&
  !isTurnAside(message) &&
  message.notSent !== true &&
  !queuedIds.has(message.id);

/** Whether another main user turn appears in `thread.messages` after `messageId`. */
const hasLaterUserTurn = (thread: OrchestrationThread, messageId: string): boolean => {
  const startIndex = thread.messages.findIndex((message) => message.id === messageId);
  if (startIndex === -1) return false;
  const queuedIds = new Set((thread.queuedFollowUps ?? []).map((entry) => entry.messageId));
  for (let index = startIndex + 1; index < thread.messages.length; index += 1) {
    if (isLaterUserTurnMessage(thread.messages[index]!, queuedIds)) return true;
  }
  return false;
};

/**
 * Fallback reply for a followed message when its turn row was not bound to
 * `pendingMessageId`: only an assistant message strictly after `messageId`
 * and before any later main user turn, excluding turns known to predate
 * `messageId` (such as a preceding turn's final message projected just after
 * a queued follow-up entered the transcript).
 */
const replyAfterMessage = (
  thread: OrchestrationThread | undefined,
  turns: ReadonlyArray<ProjectionTurn>,
  messageId: string,
  shownText: (text: string) => string,
): Pick<ThreadWaitResult, "reply" | "replyMessageId" | "replyLength"> => {
  if (thread === undefined) return { reply: null, replyMessageId: null };
  const startIndex = thread.messages.findIndex((message) => message.id === messageId);
  if (startIndex === -1) return { reply: null, replyMessageId: null };
  const sentMessage = thread.messages[startIndex]!;
  const earlierTurnIds = new Set<string>();
  for (let index = 0; index < startIndex; index += 1) {
    const turnId = thread.messages[index]?.turnId;
    if (turnId != null) earlierTurnIds.add(turnId);
  }
  for (const turn of turns) {
    if (turn.turnId === null) continue;
    if (
      (turn.pendingMessageId !== null && turn.pendingMessageId !== messageId) ||
      (turn.pendingMessageId === null && turn.requestedAt < sentMessage.createdAt)
    ) {
      earlierTurnIds.add(turn.turnId);
    }
  }
  for (const activity of thread.activities) {
    if (activity.kind === "check-back.fired" && activity.turnId !== null) {
      earlierTurnIds.add(activity.turnId);
    }
  }
  const queuedIds = new Set((thread.queuedFollowUps ?? []).map((entry) => entry.messageId));
  let reply: OrchestrationMessage | undefined;
  for (let index = startIndex + 1; index < thread.messages.length; index += 1) {
    const message = thread.messages[index]!;
    if (isLaterUserTurnMessage(message, queuedIds)) break;
    if (
      message.role === "assistant" &&
      message.sideTurnId === undefined &&
      message.text.trim().length > 0 &&
      (message.turnId === null || !earlierTurnIds.has(message.turnId))
    ) {
      reply = message;
    }
  }
  if (reply === undefined) return { reply: null, replyMessageId: null };
  const clipped = clipMessageText(shownText(reply.text.trim()));
  return {
    reply: clipped.text,
    replyMessageId: reply.id,
    ...(clipped.clipped ? { replyLength: clipped.length } : {}),
  };
};

/** The newest concrete turn row started by `messageId`, if recorded. */
const newestTurnFor = (
  turns: ReadonlyArray<ProjectionTurn>,
  messageId: string,
): (ProjectionTurn & { readonly turnId: TurnId }) | undefined =>
  turns
    .filter(
      (turn): turn is ProjectionTurn & { readonly turnId: TurnId } =>
        turn.turnId !== null && turn.pendingMessageId === messageId,
    )
    .toSorted((left, right) => left.requestedAt.localeCompare(right.requestedAt))
    .at(-1);

/** What thread_wait says of a followed message that left the queue unsent. */
const TAKEN_BACK =
  "Your message was taken back before it was sent: the user pressed Stop or removed it, its turn didn't finish, or you may no longer send there. Read the thread, then send again if it still makes sense.";

/**
 * Whether `messageId` never reached the agent: it left the queue unsent (so
 * it is neither in the thread nor waiting there), or its turn was refused or
 * stopped before it started (`notSent`).
 */
const messageTakenBack = (thread: OrchestrationThread, messageId: string) => {
  const message = thread.messages.find((entry) => entry.id === messageId);
  if (message !== undefined) return message.notSent === true;
  return !(thread.queuedFollowUps ?? []).some((queued) => queued.messageId === messageId);
};

/** The caller's messages waiting in the thread's queue, for a result; nothing when none. */
const queuedOf = (caller: OutsideAgentCaller, thread: OrchestrationThread | undefined) => {
  const queued = thread === undefined ? [] : outsideQueuedOf(thread, caller.connectionId);
  return queued.length === 0
    ? {}
    : { queued: queued.map((entry) => ({ messageId: entry.messageId, at: entry.createdAt })) };
};

/** Whether a thread has a turn Stop can end. */
const hasRunningTurn = (thread: OrchestrationThread) =>
  thread.latestTurn?.state === "running" ||
  (thread.session !== null &&
    (thread.session.activeTurnId !== null ||
      thread.session.status === "running" ||
      thread.session.status === "starting"));

type AnswerSettlementEvent =
  | { readonly kind: "resolved"; readonly closedByHost: boolean }
  | { readonly kind: "failed"; readonly summary: string; readonly detail: string }
  | { readonly kind: "gone" };

const answerSettlementFromActivity = (
  activity: { readonly kind: string; readonly summary: string; readonly payload?: unknown },
  waitingId: string | null,
  commandId: string | null,
): Exclude<AnswerSettlementEvent, { readonly kind: "gone" }> | null => {
  if (activity.kind === USER_INPUT_ACTIVITY_KINDS.respondFailed) {
    const payload =
      typeof activity.payload === "object" && activity.payload !== null
        ? (activity.payload as { commandId?: unknown; detail?: unknown })
        : null;
    const failedCommandId = typeof payload?.commandId === "string" ? payload.commandId : null;
    const detail = typeof payload?.detail === "string" ? payload.detail : activity.summary;
    if (
      (commandId !== null && failedCommandId === commandId) ||
      (waitingId !== null &&
        extractPendingRequestId(activity.payload) === waitingId &&
        isStalePendingRequestFailureDetail(detail))
    ) {
      return { kind: "failed", summary: activity.summary, detail };
    }
  }
  if (
    waitingId !== null &&
    activity.kind === USER_INPUT_ACTIVITY_KINDS.resolved &&
    extractPendingRequestId(activity.payload) === waitingId
  ) {
    const reason =
      typeof activity.payload === "object" && activity.payload !== null
        ? (activity.payload as { reason?: unknown }).reason
        : undefined;
    return {
      kind: "resolved",
      // Every provider and reactor omits `reason` when an answer is accepted;
      // any non-empty `reason` (host expiry, turn interrupt, user message, or
      // Codex turn-completed/resolved expiry) means the question closed without
      // delivering this answer.
      closedByHost: typeof reason === "string" && reason.trim().length > 0,
    };
  }
  return null;
};

const answerSettlementFromEvent =
  (threadId: ThreadId, waitingId: string, commandId: CommandId) =>
  (event: OrchestrationEvent): AnswerSettlementEvent | null => {
    if (event.aggregateKind !== "thread" || event.aggregateId !== threadId) {
      return null;
    }
    if (event.type === "thread.deleted" || event.type === "thread.archived") {
      return { kind: "gone" };
    }
    if (event.type !== "thread.activity-appended") {
      return null;
    }
    return answerSettlementFromActivity(event.payload.activity, waitingId, commandId);
  };

const answerFailureResult = (
  threadId: ThreadId,
  summary: string,
  detail: string,
): OutsideThreadAnswerResult => {
  if (isStalePendingRequestFailureDetail(detail)) {
    return {
      outcome: "not_open",
      detail: "That question isn't open anymore. thread_read shows what's waiting.",
      threadId,
    };
  }
  if (summary.startsWith("Answer from ") && summary.endsWith(" not sent")) {
    return { outcome: "not_allowed", detail, threadId };
  }
  return {
    outcome: "failed",
    detail: `It couldn't be answered: ${detail}`,
    threadId,
  };
};

const answerSettlementInThread = (
  thread: OrchestrationThread | undefined,
  waitingId: string | null,
  commandId: string | null,
): Exclude<AnswerSettlementEvent, { readonly kind: "gone" }> | null => {
  if (thread === undefined) return null;
  // Prefer an explicit failure recorded for this exact command over a later
  // resolution of the same question (e.g. answered in the app after our failure).
  if (commandId !== null) {
    for (let index = thread.activities.length - 1; index >= 0; index -= 1) {
      const activity = thread.activities[index]!;
      if (activity.kind !== USER_INPUT_ACTIVITY_KINDS.respondFailed) continue;
      const match = answerSettlementFromActivity(activity, null, commandId);
      if (match !== null) return match;
    }
  }
  if (waitingId === null) return null;
  for (let index = thread.activities.length - 1; index >= 0; index -= 1) {
    const match = answerSettlementFromActivity(thread.activities[index]!, waitingId, commandId);
    if (match !== null) return match;
  }
  return null;
};

export const makeConnectToolHandlers = (
  deps: ConnectToolDeps,
  options: {
    readonly door?: ConnectToolDoor;
    /**
     * Applied to a message's whole text before a read clips it or cuts it into
     * parts (the assistants door scrubs the home folder), so no part can
     * start or end inside what it hides.
     */
    readonly scrubText?: (text: string) => string;
  } = {},
) =>
  Effect.gen(function* () {
    const door = options.door ?? "local";
    const assistant = door === "assistant";
    /** What a message's text reads as here: whole, with the door's scrub applied first. */
    const shownText = options.scrubText ?? ((text: string) => text);
    /** Where an assistant's setups run on after their answers: the handlers' own scope. */
    const scope = yield* Effect.scope;
    /** An assistant's starts still being set up (or failed before their thread existed), by thread id. */
    const settingUp = new Map<string, SettingUp>();
    const waitMaxSeconds = assistant ? ASSISTANT_THREAD_WAIT_MAX_SECONDS : THREAD_WAIT_MAX_SECONDS;
    const waitDefaultSeconds = Math.min(THREAD_WAIT_DEFAULT_SECONDS, waitMaxSeconds);
    /**
     * One start or send per (connection, request id): a retry while the
     * first runs joins it, and the run finishes even if the call that began
     * it goes away.
     */
    const runs = yield* makeSingleFlight<string, unknown, never>();
    /** What each call in flight is (its tool and input hash), by its key. */
    const flights = new Map<string, string>();
    const once = <A>(input: {
      readonly key: string;
      readonly signature: string;
      readonly run: Effect.Effect<A>;
      /** The answer to a call under the same key with other input. */
      readonly conflict: A;
    }): Effect.Effect<A> =>
      Effect.suspend(() => {
        const inFlight = flights.get(input.key);
        if (inFlight !== undefined && inFlight !== input.signature) {
          return Effect.succeed(input.conflict);
        }
        flights.set(input.key, input.signature);
        return runs.run(
          input.key,
          input.run.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (flights.get(input.key) === input.signature) flights.delete(input.key);
              }),
            ),
          ),
        ) as Effect.Effect<A>;
      });

    /** Steps 1 and 2 of every call: the limit, then the live grant. */
    const gate = (
      caller: OutsideAgentCaller,
      needs: OutsideAgentAccess,
    ): Effect.Effect<{ readonly refusal: Refusal } | { readonly grant: OutsideAgentLiveGrant }> =>
      Effect.gen(function* () {
        const retryAfterSeconds = yield* deps.limits.call(caller.connectionId);
        if (retryAfterSeconds !== null) {
          return {
            refusal: {
              outcome: "limit" as const,
              detail: `Too many calls this minute. Try again in ${plural(retryAfterSeconds, "second")}.`,
              retryAfterSeconds,
            },
          };
        }
        const grant = yield* deps.connections.grant(caller.connectionId);
        if (grant === null) {
          return { refusal: { outcome: "not_allowed" as const, detail: REMOVED } };
        }
        if (needs !== "see" && grant.access === "see") {
          return { refusal: { outcome: "not_allowed" as const, detail: SEE_ONLY } };
        }
        if (needs === "work" && grant.access !== "work") {
          return { refusal: { outcome: "not_allowed" as const, detail: NOT_WORK } };
        }
        return { grant };
      });

    /** Who a command from this call comes from, its level, and its ceiling, as the decider checks them. */
    const outsideOrigin = (
      caller: OutsideAgentCaller,
      grant: OutsideAgentLiveGrant,
    ): OutsideTurnOrigin => ({
      connectionId: caller.connectionId,
      name: caller.name,
      access: grant.access,
      maxRuntimeMode: grant.maxRuntimeMode,
    });

    /** A thread the connection sees, or undefined: archived, deleted, or outside its projects. */
    const visibleThread = (grant: OutsideAgentLiveGrant, threadId: string) =>
      Effect.gen(function* () {
        const trimmed = threadId.trim();
        if (trimmed.length === 0) return undefined;
        const shell = yield* deps.status.readShell(ThreadId.make(trimmed));
        if (shell === undefined || !grantsProject(grant, shell.projectId)) return undefined;
        const project = yield* deps.readProject(shell.projectId);
        if (project === undefined || project.kind === "general-chat") return undefined;
        return { shell, project };
      });

    /**
     * An assistant's own start of `threadId` that has no thread yet: still
     * `starting`, or `failed` with why (from memory, else its request row,
     * which a restart left `failed`). Undefined for anything else, and on the
     * local door.
     */
    const pendingStart = (
      caller: OutsideAgentCaller,
      grant: OutsideAgentLiveGrant,
      threadId: string,
    ): Effect.Effect<
      | {
          readonly outcome: "starting" | "failed";
          readonly detail: string;
          readonly entry?: SettingUp;
        }
      | undefined
    > =>
      Effect.gen(function* () {
        if (!assistant) return undefined;
        const trimmed = threadId.trim();
        if (trimmed.length === 0) return undefined;
        const entry = settingUp.get(trimmed);
        if (entry !== undefined && entry.connectionId === caller.connectionId) {
          if (!grantsProject(grant, entry.projectId)) return undefined;
          return entry.state === "starting"
            ? { outcome: "starting" as const, detail: SETTING_UP, entry }
            : { outcome: "failed" as const, detail: entry.detail ?? SET_UP_CUT_OFF, entry };
        }
        const row = yield* deps.requests
          .findStart({ connectionId: caller.connectionId, threadId: ThreadId.make(trimmed) })
          .pipe(Effect.orElseSucceed(() => Option.none<OutsideAgentRequestRow>()));
        if (Option.isNone(row)) return undefined;
        if (row.value.state === "starting")
          return { outcome: "starting" as const, detail: SETTING_UP };
        if (row.value.state !== "failed") return undefined;
        const recorded =
          row.value.resultJson === null
            ? undefined
            : (JSON.parse(row.value.resultJson) as { readonly detail?: string }).detail;
        return { outcome: "failed" as const, detail: recorded ?? SET_UP_CUT_OFF };
      });

    /** One thread as the outside tools report it. */
    const outsideSummary = (
      caller: OutsideAgentCaller,
      shell: OrchestrationThreadShell,
      context: {
        readonly projectName: string;
        readonly providers: ReadonlyArray<ServerProvider>;
        readonly scheduleAnswerWaiting: ReadonlySet<ThreadId>;
        readonly titleOf: (threadId: ThreadId) => string | undefined;
      },
    ): OutsideThreadSummary => ({
      ...summarizeThread(shell, {
        outsideCaller: caller.connectionId,
        providers: context.providers,
        titleOf: context.titleOf,
        scheduleAnswerWaiting: context.scheduleAnswerWaiting,
      }),
      projectId: shell.projectId,
      project: context.projectName,
      access: shell.runtimeMode,
      lastTurn: threadLastTurn(shell),
    });

    /** What a thread that needs the user waits on, and each thing in detail, for a read or wait result. */
    const waitingOnOf = (
      shell: OrchestrationThreadShell,
      scheduleAnswerWaiting: boolean,
      thread: OrchestrationThread | undefined,
    ) =>
      Effect.gen(function* () {
        const status = threadStatus(shell, scheduleAnswerWaiting);
        if (status.waitingOn === null) return {};
        const waiting =
          thread === undefined
            ? []
            : threadWaitingItems(thread, { shell, scheduleRequests: yield* deps.scheduleRequests });
        return { waitingOn: status.waitingOn, ...(waiting.length > 0 ? { waiting } : {}) };
      });

    /**
     * The connection's threads running now: live state, archived threads
     * included, plus its starts and sends still in flight (`inFlight`). Each is
     * named only when its project is still in the grant (null otherwise), so
     * a limit answer can't show titles from projects the user took away.
     */
    const runningThreads = (
      caller: OutsideAgentCaller,
      grant: OutsideAgentLiveGrant,
      inFlight: ReadonlySet<ThreadId>,
    ) =>
      Effect.gen(function* () {
        // Archived ones too: archiving a thread doesn't stop its turn.
        const own = yield* deps.listThreads({
          outsideConnectionId: caller.connectionId,
          includeArchived: true,
        });
        const names = new Map<string, string | null>();
        for (const thread of own) {
          // A message of its own waiting in the queue holds the thread's place.
          if (
            countsAsRunning(thread) ||
            inFlight.has(thread.id) ||
            outsideQueuedOf(thread, caller.connectionId).length > 0
          ) {
            names.set(thread.id, grantsProject(grant, thread.projectId) ? thread.title : null);
          }
        }
        for (const threadId of inFlight) {
          if (!names.has(threadId)) names.set(threadId, "a thread still being set up");
        }
        return [...names.values()];
      });

    const runningLimit = (running: ReadonlyArray<string | null>) => {
      const named = running.filter((name): name is string => name !== null);
      const hidden = running.length - named.length;
      const listed = [
        ...named.map((title) => `"${title}"`),
        ...(hidden > 0 ? [`${plural(hidden, "thread")} in projects you can no longer see`] : []),
      ];
      return {
        outcome: "limit" as const,
        detail: `${plural(running.length, "thread")} you started ${running.length === 1 ? "is" : "are"} running (${listed.join(", ")}), the most at once is ${CONNECT_RUNNING_THREADS}. Wait for one with thread_wait, then try again.`,
      };
    };

    // -------------------------------------------------------------------------
    // projects, agents
    // -------------------------------------------------------------------------

    const projects = (
      caller: OutsideAgentCaller,
      _input?: Tool.Parameters<typeof ProjectsTool>,
    ): Effect.Effect<ProjectsResult> =>
      Effect.gen(function* () {
        const gated = yield* gate(caller, "see");
        if ("refusal" in gated) return { ...gated.refusal, projects: [] };
        return {
          outcome: "ok",
          projects: projectsIn(yield* deps.projects, gated.grant).map((project) => ({
            projectId: project.id,
            name: project.title,
            folder: assistant ? lastPathSegment(project.workspaceRoot) : project.workspaceRoot,
            ...(project.leadThreadId != null ? { leadThreadId: project.leadThreadId } : {}),
          })),
        } satisfies ProjectsResult;
      });

    const agents = (
      caller: OutsideAgentCaller,
      input: Tool.Parameters<typeof AgentsTool>,
    ): Effect.Effect<AgentsResult> =>
      Effect.gen(function* () {
        const empty = { agents: [], unavailable: [], default: null };
        const gated = yield* gate(caller, "see");
        if ("refusal" in gated) return { ...gated.refusal, ...empty };
        const providers = yield* deps.providers;
        const only = input.instanceId?.trim() || undefined;
        const listed = listThreadAgents(providers, { interactionMode: "default", only });
        const fallback = defaultThreadAgent(providers, {
          userDefault: yield* deps.userDefaultModel,
          projectDefault: null,
          interactionMode: "default",
        });
        return {
          outcome: "ok",
          agents: listed.agents.map(agentForCaller),
          unavailable: listed.unavailable,
          default:
            fallback === null ? null : { instanceId: fallback.instanceId, model: fallback.model },
        } satisfies AgentsResult;
      });

    // -------------------------------------------------------------------------
    // threads_list, thread_read, thread_wait
    // -------------------------------------------------------------------------

    const threadsList = (
      caller: OutsideAgentCaller,
      input: Tool.Parameters<typeof ThreadsListTool>,
    ): Effect.Effect<ThreadsListResult> =>
      Effect.gen(function* () {
        const gated = yield* gate(caller, "see");
        if ("refusal" in gated) return { ...gated.refusal, threads: [] };
        let visible = projectsIn(yield* deps.projects, gated.grant);
        if (input.project !== undefined) {
          const found = findProject(visible, input.project);
          if ("detail" in found) {
            return { outcome: "not_found", detail: found.detail, threads: [] };
          }
          visible = [found.project];
        }
        const projectNames = new Map<string, string>(
          visible.map((project) => [project.id, project.title]),
        );
        const projectIds = visible.map((project) => project.id);
        const listed = yield* deps.listThreads({
          projectIds,
          ...(input.mine === true ? { outsideConnectionId: caller.connectionId } : {}),
        });
        const titles = new Map<string, string>(listed.map((thread) => [thread.id, thread.title]));
        const scheduleAnswerWaiting = yield* deps.status.scheduleAnswerWaiting;
        const query = input.query?.trim() ?? "";
        const matched =
          query.length > 0 && deps.searchThreads !== undefined && projectIds.length > 0
            ? new Set<string>(
                yield* deps.searchThreads({
                  query: query.slice(0, ORCHESTRATION_THREAD_SEARCH_MAX_QUERY_CHARS),
                  // Only the visible projects' threads compete for the limit.
                  ...(projectIds.length <= ORCHESTRATION_THREAD_SEARCH_MAX_PROJECTS
                    ? { projectIds }
                    : {}),
                  limit: ORCHESTRATION_THREAD_SEARCH_MAX_LIMIT,
                }),
              )
            : new Set<string>();
        const limit = Math.max(
          1,
          Math.min(THREADS_LIST_LIMIT, Math.floor(input.limit ?? THREADS_LIST_LIMIT) || 1),
        );
        const providers = yield* deps.providers;
        const threads = listed
          .filter(
            (thread) =>
              input.status === undefined ||
              threadStatus(thread, scheduleAnswerWaiting.has(thread.id)).word === input.status,
          )
          .filter(
            (thread) =>
              query.length === 0 ||
              thread.title.toLowerCase().includes(query.toLowerCase()) ||
              matched.has(thread.id),
          )
          .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
          .slice(0, limit)
          .map((thread) =>
            outsideSummary(caller, thread, {
              projectName: projectNames.get(thread.projectId) ?? "",
              providers,
              scheduleAnswerWaiting,
              titleOf: (threadId) => titles.get(threadId),
            }),
          );
        if (!assistant) return { outcome: "ok", threads } satisfies ThreadsListResult;
        const starting = yield* startsWithoutThread(
          caller,
          projectIds,
          (entry) =>
            !titles.has(entry.threadId) &&
            (input.status === undefined ||
              (input.status === "failed" && entry.state === "failed")) &&
            (query.length === 0 || entry.title.toLowerCase().includes(query.toLowerCase())),
        );
        return { outcome: "ok", threads, starting } satisfies ThreadsListResult;
      });

    /**
     * An assistant's starts in `projectIds` that have no thread yet: still
     * being set up, or failed before the thread was made. Only the ones `keep`
     * takes.
     */
    const startsWithoutThread = (
      caller: OutsideAgentCaller,
      projectIds: ReadonlyArray<ProjectId>,
      keep: (entry: SettingUp) => boolean,
    ) =>
      Effect.gen(function* () {
        const starting: Array<OutsideStartingThread> = [];
        for (const entry of settingUp.values()) {
          if (
            entry.connectionId !== caller.connectionId ||
            !projectIds.includes(entry.projectId) ||
            !keep(entry) ||
            (yield* deps.status.readShell(entry.threadId)) !== undefined
          ) {
            continue;
          }
          starting.push({
            threadId: entry.threadId,
            title: entry.title,
            projectId: entry.projectId,
            project: entry.project,
            status: entry.state,
            ...(entry.state === "failed" && entry.detail !== undefined
              ? { detail: entry.detail }
              : {}),
          });
        }
        return starting;
      });

    const threadRead = (
      caller: OutsideAgentCaller,
      input: Tool.Parameters<typeof OutsideThreadReadTool>,
    ): Effect.Effect<OutsideThreadReadResult> =>
      Effect.gen(function* () {
        const none = { messages: [], next: null, more: false };
        const gated = yield* gate(caller, "see");
        if ("refusal" in gated) return { ...gated.refusal, ...none };
        const visible = yield* visibleThread(gated.grant, input.threadId);
        const target = visible === undefined ? undefined : yield* deps.readThread(visible.shell.id);
        if (visible === undefined || target === undefined) {
          const pending = yield* pendingStart(caller, gated.grant, input.threadId);
          if (pending !== undefined) {
            return { outcome: pending.outcome, detail: pending.detail, ...none };
          }
          return { outcome: "not_found", detail: THREAD_NOT_FOUND, ...none };
        }
        const providers = yield* deps.providers;
        const titles = yield* relatedThreadTitles(target, deps.status.readShell);
        const { missing, ...page } = readThreadPage(target, {
          providers,
          titles,
          after: input.after,
          limit: input.limit,
          messageId: input.messageId,
          offset: input.offset,
          shownText,
        });
        if (missing) return { outcome: "not_found", detail: READ_MESSAGE_NOT_FOUND, ...none };
        const waiting = (yield* deps.status.scheduleAnswerWaiting).has(target.id);
        return {
          outcome: "ok",
          thread: outsideSummary(caller, visible.shell, {
            projectName: visible.project.title,
            providers,
            scheduleAnswerWaiting: waiting ? new Set([target.id]) : new Set(),
            titleOf: (threadId) => titles.get(threadId),
          }),
          ...(yield* waitingOnOf(visible.shell, waiting, target)),
          ...queuedOf(caller, target),
          ...page,
        } satisfies OutsideThreadReadResult;
      });

    const threadWait = (
      caller: OutsideAgentCaller,
      input: Tool.Parameters<typeof ThreadWaitTool>,
    ): Effect.Effect<ThreadWaitResult> =>
      Effect.gen(function* () {
        const gated = yield* gate(caller, "see");
        if ("refusal" in gated) return gated.refusal;
        const startedAt = yield* nowMillis;
        let seconds = Math.max(
          0,
          Math.min(
            waitMaxSeconds,
            input.seconds !== undefined && Number.isFinite(input.seconds)
              ? input.seconds
              : waitDefaultSeconds,
          ),
        );
        let visible = yield* visibleThread(gated.grant, input.threadId);
        if (visible === undefined) {
          // An assistant's start still being set up: wait for its thread first.
          const pending = yield* pendingStart(caller, gated.grant, input.threadId);
          if (pending === undefined) return { outcome: "not_found", detail: THREAD_NOT_FOUND };
          if (pending.outcome === "failed") return { outcome: "failed", detail: pending.detail };
          if (pending.entry === undefined) return { outcome: "still_working", detail: SETTING_UP };
          const ended = yield* Deferred.await(pending.entry.settled).pipe(
            Effect.timeoutOption(Duration.millis(seconds * 1000)),
          );
          if (Option.isNone(ended)) return { outcome: "still_working", detail: SETTING_UP };
          visible = yield* visibleThread(gated.grant, input.threadId);
          if (visible === undefined) {
            const after = yield* pendingStart(caller, gated.grant, input.threadId);
            return after?.outcome === "failed"
              ? { outcome: "failed", detail: after.detail }
              : { outcome: "not_found", detail: THREAD_NOT_FOUND };
          }
          seconds = Math.max(0, seconds - ((yield* nowMillis) - startedAt) / 1000);
        }
        // Done once it isn't working and none of the caller's messages still
        // waits in its queue to start the next turn. Following one message:
        // follow that message through queue -> pending start -> its concrete
        // turn row (never latching the previous turn while the new turn is
        // starting), and settle once that turn ends (or needs the user), or
        // immediately as `taken_back` if the message never reached the agent.
        const followed = input.messageId?.trim();
        const following = followed !== undefined && followed.length > 0;
        type SettledWait =
          | {
              readonly kind: "done";
              readonly reading: ThreadStatusReading;
              readonly turnId: TurnId | null;
            }
          | {
              readonly kind: "taken_back";
              readonly reading: ThreadStatusReading;
            };
        type WaitEvaluation = { readonly kind: "waiting" } | SettledWait;

        const evaluateFollowed = (
          reading: ThreadStatusReading,
          followedId: string,
        ): Effect.Effect<WaitEvaluation> =>
          Effect.gen(function* () {
            const shell = reading.shell;
            if (shell === undefined) {
              return { kind: "done" as const, reading, turnId: null };
            }
            if ((shell.queuedFollowUps ?? []).some((queued) => queued.messageId === followedId)) {
              return { kind: "waiting" as const };
            }
            const turns = yield* deps.listTurns(shell.id);
            const turn = newestTurnFor(turns, followedId);
            if (turn !== undefined) {
              if (turn.state !== "running" && turn.state !== "pending") {
                // Re-read status if `reading.shell` predates `turn` settling or
                // if Stop marked `turn` interrupted before `activeTurnId` cleared.
                const current =
                  shell.session?.activeTurnId === turn.turnId ||
                  shell.session?.status === "starting" ||
                  (shell.latestTurn?.turnId === turn.turnId && shell.latestTurn.state === "running")
                    ? yield* readThreadStatus(deps.status, shell.id)
                    : reading;
                if (current.shell === undefined) {
                  return { kind: "done" as const, reading: current, turnId: turn.turnId };
                }
                if (
                  current.shell.session?.activeTurnId === turn.turnId &&
                  current.status?.word === "working"
                ) {
                  return { kind: "waiting" as const };
                }
                return { kind: "done" as const, reading: current, turnId: turn.turnId };
              }
              if (reading.status?.word === "working" && shell.latestTurn?.turnId === turn.turnId) {
                return { kind: "waiting" as const };
              }
              // Re-read status so a stale `reading` from before `turn` became
              // `latestTurn` cannot settle early while `turn` just started.
              const current = yield* readThreadStatus(deps.status, shell.id);
              if (current.shell === undefined) {
                return { kind: "done" as const, reading: current, turnId: turn.turnId };
              }
              if (
                current.status?.word === "working" &&
                current.shell.latestTurn?.turnId === turn.turnId
              ) {
                return { kind: "waiting" as const };
              }
              return { kind: "done" as const, reading: current, turnId: turn.turnId };
            }

            // While `pendingStart` still holds `followedId`, the reactor has
            // neither bound it to a concrete turn nor marked it `notSent`:
            // keep waiting even if an unrelated provider-initiated turn (such
            // as a check-back) finishes and leaves the session ready. Stop
            // waiting if the session itself reached a terminal state.
            const pendingStart = turns.some(
              (entry) => entry.turnId === null && entry.pendingMessageId === followedId,
            );
            if (
              pendingStart &&
              shell.session?.status !== "error" &&
              shell.session?.status !== "stopped" &&
              shell.session?.status !== "interrupted"
            ) {
              return { kind: "waiting" as const };
            }

            const thread = yield* deps.readThread(shell.id);
            if (thread === undefined) {
              return { kind: "done" as const, reading, turnId: null };
            }
            if ((thread.queuedFollowUps ?? []).some((queued) => queued.messageId === followedId)) {
              return { kind: "waiting" as const };
            }
            if (messageTakenBack(thread, followedId)) {
              return { kind: "taken_back" as const, reading };
            }
            if (hasLaterUserTurn(thread, followedId)) {
              return { kind: "done" as const, reading, turnId: null };
            }
            if (shell.session?.status === "starting" || reading.status?.word === "working") {
              return { kind: "waiting" as const };
            }
            return { kind: "done" as const, reading, turnId: null };
          });

        const evaluate = (reading: ThreadStatusReading): Effect.Effect<WaitEvaluation> => {
          if (!following) {
            const shell = reading.shell;
            return Effect.succeed(
              shell === undefined ||
                (reading.status?.word !== "working" &&
                  outsideQueuedOf(shell, caller.connectionId).length === 0)
                ? { kind: "done" as const, reading, turnId: null }
                : { kind: "waiting" as const },
            );
          }
          return evaluateFollowed(reading, followed);
        };

        const settled: Option.Option<SettledWait> =
          seconds === 0
            ? yield* readThreadStatus(deps.status, visible.shell.id).pipe(
                Effect.flatMap(evaluate),
                Effect.map((result) =>
                  result.kind === "waiting" ? Option.none<SettledWait>() : Option.some(result),
                ),
              )
            : yield* watchThreadStatus(deps.status, visible.shell.id).pipe(
                Stream.mapEffect(evaluate),
                Stream.filter((result): result is SettledWait => result.kind !== "waiting"),
                Stream.runHead,
                Effect.timeoutOption(Duration.millis(seconds * 1000)),
                Effect.map(Option.flatten),
              );
        // A Change can land while it waits: the thread must still be the caller's to see.
        const grant = yield* deps.connections.grant(caller.connectionId);
        const still = grant === null ? undefined : yield* visibleThread(grant, visible.shell.id);
        if (grant === null) return { outcome: "not_allowed", detail: REMOVED };
        if (still === undefined) return { outcome: "not_found", detail: THREAD_NOT_FOUND };
        const shell = Option.isSome(settled)
          ? (settled.value.reading.shell ?? still.shell)
          : still.shell;
        const waiting = Option.isSome(settled)
          ? settled.value.reading.scheduleAnswerWaiting
          : (yield* deps.status.scheduleAnswerWaiting).has(shell.id);
        const providers = yield* deps.providers;
        const thread = yield* deps.readThread(shell.id);
        const latestTurns = following ? yield* deps.listTurns(shell.id) : [];
        const followedTurnId = following
          ? Option.isSome(settled) && settled.value.kind === "done" && settled.value.turnId !== null
            ? settled.value.turnId
            : (newestTurnFor(latestTurns, followed)?.turnId ?? null)
          : null;
        // Check `messageTakenBack` even on timeout (`Option.isNone(settled)`) so a
        // queue removal or `notSent` mark that landed inside the coalescing window
        // just before the deadline reports `taken_back` instead of `still_working`.
        const takenBack =
          following &&
          ((Option.isSome(settled) && settled.value.kind === "taken_back") ||
            (followedTurnId === null &&
              thread !== undefined &&
              messageTakenBack(thread, followed)));
        const reply = takenBack
          ? {}
          : following
            ? followedTurnId !== null
              ? newestReply(thread, shownText, followedTurnId)
              : replyAfterMessage(thread, latestTurns, followed, shownText)
            : newestReply(thread, shownText);
        return {
          outcome: takenBack ? "taken_back" : Option.isSome(settled) ? "done" : "still_working",
          ...(takenBack ? { detail: TAKEN_BACK } : {}),
          thread: outsideSummary(caller, shell, {
            projectName: still.project.title,
            providers,
            scheduleAnswerWaiting: waiting ? new Set([shell.id]) : new Set(),
            titleOf: () => undefined,
          }),
          ...(yield* waitingOnOf(shell, waiting, thread)),
          ...reply,
          ...queuedOf(caller, thread),
        } satisfies ThreadWaitResult;
      });

    // -------------------------------------------------------------------------
    // inbox, thread_changes
    // -------------------------------------------------------------------------

    /**
     * What needs the user, live: every open approval, question and plan in
     * the projects, from the threads whose status says so.
     */
    const needsYouIn = (
      projects: ReadonlyMap<string, string>,
      shells: ReadonlyArray<OrchestrationThreadShell>,
    ) =>
      Effect.gen(function* () {
        const scheduleRequests = yield* deps.scheduleRequests;
        const scheduleThreads = new Set<string>(scheduleRequests.map((entry) => entry.threadId));
        const waitingShells = shells
          .filter(
            (shell) => threadStatus(shell, scheduleThreads.has(shell.id)).word === "needs the user",
          )
          .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
          .slice(0, INBOX_WAITING_THREADS);
        const perThread = yield* Effect.forEach(
          waitingShells,
          (shell) =>
            Effect.gen(function* () {
              const thread = yield* deps.readThread(shell.id);
              if (thread === undefined) return [];
              const link = yield* deps.threadLink(shell.id);
              return threadWaitingItems(thread, { shell, scheduleRequests }).map(
                (item): InboxNeedsYou => ({
                  threadId: shell.id,
                  title: shell.title,
                  projectId: shell.projectId,
                  project: projects.get(shell.projectId) ?? "",
                  kind: item.kind,
                  requestId: item.requestId,
                  summary: item.summary,
                  askedAt: item.askedAt,
                  link,
                }),
              );
            }),
          { concurrency: 4 },
        );
        return perThread
          .flat()
          .toSorted((left, right) => left.askedAt.localeCompare(right.askedAt));
      });

    const inbox = (
      caller: OutsideAgentCaller,
      input: Tool.Parameters<typeof InboxTool>,
    ): Effect.Effect<InboxResult> =>
      Effect.gen(function* () {
        const empty = { needsYou: [], finished: [], failed: [], more: false, recordKept: false };
        const gated = yield* gate(caller, "see");
        if ("refusal" in gated) return { ...gated.refusal, ...empty };
        let visible = projectsIn(yield* deps.projects, gated.grant);
        if (input.project !== undefined) {
          const found = findProject(visible, input.project);
          if ("detail" in found) return { outcome: "not_found", detail: found.detail, ...empty };
          visible = [found.project];
        }
        const projectNames = new Map<string, string>(
          visible.map((project) => [project.id, project.title]),
        );
        const projectIds = visible.map((project) => project.id);
        const shells = projectIds.length === 0 ? [] : yield* deps.listThreads({ projectIds });
        const needsYou = yield* needsYouIn(projectNames, shells);
        const starting = assistant
          ? { starting: yield* startsWithoutThread(caller, projectIds, () => true) }
          : {};

        const { record } = deps;
        // The record couldn't be read: say so, and keep the caller's place.
        const unread = {
          outcome: "ok",
          detail:
            "Threadlines couldn't read what finished or failed just now. needsYou is live; try again for the rest.",
          ...empty,
          needsYou,
          recordKept: true,
          ...(input.since !== undefined ? { cursor: input.since } : {}),
          ...starting,
        } satisfies InboxResult;
        const notKept = (cursor: string | undefined) =>
          ({
            outcome: "ok",
            detail: RECORD_NOT_KEPT,
            ...empty,
            needsYou,
            ...(cursor !== undefined ? { cursor } : {}),
            ...starting,
          }) satisfies InboxResult;
        if (record === undefined) return notKept(undefined);
        const position = yield* record.position.pipe(Effect.option);
        if (Option.isNone(position)) return unread;
        const { recordId, lastSeq, prunedThroughSeq, running } = position.value;
        // While no assistant is connected nothing is recorded; the cursor still marks now.
        if (!running) return notKept(encodeEventCursor(recordId, lastSeq));
        // Titles as the threads are named now, read only within the projects
        // this connection sees now: a thread moved out of them since (or
        // deleted) is left out, so its new title never shows.
        const visibleEventsIn = (events: ReadonlyArray<AssistantEvent>) =>
          Effect.gen(function* () {
            if (events.length === 0) {
              return [] as ReadonlyArray<readonly [AssistantEvent, (typeof shells)[number]]>;
            }
            const eventThreads = new Map(
              (yield* deps.listThreads({
                projectIds,
                threadIds: [...new Set(events.map((event) => event.threadId))],
                includeArchived: true,
              })).map((shell) => [shell.id, shell] as const),
            );
            return events.flatMap((event) => {
              const shell = eventThreads.get(event.threadId);
              return shell === undefined || !projectNames.has(shell.projectId)
                ? []
                : [[event, shell] as const];
            });
          });

        // Without a cursor (or with one from another computer, beyond what was
        // recorded, or before what is kept), return the newest visible events
        // so a fresh check-in sees today's work first instead of 7-day-old
        // history, backfilling past deleted or moved threads when needed.
        const decoded = input.since === undefined ? null : decodeEventCursor(input.since);
        const invalidCursor =
          input.since !== undefined &&
          (decoded === null ||
            decoded.recordId !== recordId ||
            decoded.seq > lastSeq ||
            decoded.seq < prunedThroughSeq);
        let visibleEvents: ReadonlyArray<readonly [AssistantEvent, (typeof shells)[number]]> = [];
        let upTo = lastSeq;
        let more = false;
        let truncated = false;
        if (decoded !== null && !invalidCursor) {
          const page = yield* record
            .since({
              after: decoded.seq,
              limit: INBOX_EVENTS_LIMIT,
              names: ["thread.finished", "thread.failed"],
              projectIds,
            })
            .pipe(Effect.option);
          if (Option.isNone(page)) return unread;
          visibleEvents = yield* visibleEventsIn(page.value.events);
          upTo = page.value.upTo;
          more = page.value.more;
        } else {
          const maxBackfillBatches = 10;
          const collectedNewestFirst: Array<readonly [AssistantEvent, (typeof shells)[number]]> =
            [];
          let before: number | undefined;
          truncated = invalidCursor;
          for (let batchIndex = 0; batchIndex < maxBackfillBatches; batchIndex += 1) {
            const batch = yield* record
              .latest({
                limit: INBOX_EVENTS_LIMIT,
                names: ["thread.finished", "thread.failed"],
                projectIds,
                ...(before !== undefined ? { before } : {}),
              })
              .pipe(Effect.option);
            if (Option.isNone(batch)) return unread;
            if (batchIndex === 0) upTo = batch.value.upTo;
            const visibleBatch = yield* visibleEventsIn(batch.value.events);
            const remaining = INBOX_EVENTS_LIMIT - collectedNewestFirst.length;
            if (visibleBatch.length > remaining) {
              for (
                let index = visibleBatch.length - 1;
                index >= visibleBatch.length - remaining;
                index -= 1
              ) {
                collectedNewestFirst.push(visibleBatch[index]!);
              }
              truncated = true;
              break;
            }
            for (let index = visibleBatch.length - 1; index >= 0; index -= 1) {
              collectedNewestFirst.push(visibleBatch[index]!);
            }
            if (!batch.value.truncated || batch.value.events.length === 0) {
              break;
            }
            if (
              collectedNewestFirst.length >= INBOX_EVENTS_LIMIT ||
              batchIndex + 1 >= maxBackfillBatches
            ) {
              truncated = true;
              break;
            }
            before = batch.value.events[0]!.seq;
          }
          visibleEvents = collectedNewestFirst.toReversed();
        }
        const finished: Array<InboxEvent> = [];
        const failed: Array<InboxEvent> = [];
        for (const [event, shell] of visibleEvents) {
          (event.name === "thread.finished" ? finished : failed).push({
            threadId: event.threadId,
            title: shell.title,
            projectId: shell.projectId,
            project: projectNames.get(shell.projectId) ?? "",
            reason: event.reason,
            summary: alertReasonText(event.reason),
            at: event.occurredAt,
            seenInThreadlines:
              event.resolvedReason !== null && SEEN_IN_THREADLINES.has(event.resolvedReason),
            link: yield* deps.threadLink(event.threadId),
          });
        }
        return {
          outcome: "ok",
          needsYou,
          finished,
          failed,
          cursor: encodeEventCursor(recordId, upTo),
          more,
          ...(truncated ? { truncated: true } : {}),
          recordKept: true,
          ...starting,
        } satisfies InboxResult;
      });

    /** The branch a thread's checkout would merge into, by git alone, as the app judges it. */
    const defaultBaseBranch = (cwd: string, branch: string | null) =>
      deps.git.resolveBaseBranchName(cwd, branch ?? "HEAD").pipe(Effect.orElseSucceed(() => null));

    /**
     * The thread's pull request from the records the app keeps
     * (PullRequestService, cached; it asks the host on a miss): the open one
     * from its branch, with checks, review and mergeability, else the newest
     * from its branch or one its agent opened elsewhere.
     */
    const threadPullRequest = (
      project: OrchestrationProjectShell,
      shell: OrchestrationThreadShell,
    ) =>
      Effect.gen(function* () {
        const repository = changeRequestRepositoryName(project.repositoryIdentity);
        const projectHost = repositoryHostOf(project.repositoryIdentity);
        const linked = shell.linkedPullRequests
          .filter(
            (entry) =>
              projectHost === null ||
              (canonicalHostFromUrl(entry.url) ?? "github.com") === projectHost,
          )
          .map((entry) => entry.number);
        if (
          deps.pullRequests === undefined ||
          repository === null ||
          (shell.branch === null && linked.length === 0)
        ) {
          return null;
        }
        const sameRepository = (other: string) => other.toLowerCase() === repository.toLowerCase();
        const sameHost = (entry: PullRequestListEntry) =>
          projectHost === null ||
          (entry.host ??
            canonicalHostFromUrl(entry.url) ??
            defaultSourceControlHost(entry.provider)) === projectHost;
        // Both start at once; the open list (usually cached) answers alone
        // when it has the thread's own pull request, so a slow lookup can't
        // throw that away at the deadline.
        const lookup = yield* deps.pullRequests
          .lookup({
            projectId: project.id,
            ...(projectHost !== null ? { host: projectHost } : {}),
            repository,
            items: [
              ...(shell.branch !== null ? [{ branch: shell.branch }] : []),
              ...linked.slice(0, PULL_REQUEST_LOOKUP_LIMIT - 1).map((number) => ({ number })),
            ],
          })
          .pipe(Effect.option, Effect.forkChild);
        const listed = yield* deps.pullRequests
          .list({ state: "open", projectId: project.id, includeAuthored: false })
          .pipe(Effect.option);
        const open = Option.isSome(listed)
          ? listed.value.entries.filter(
              (entry) =>
                entry.origin !== "authored" && sameRepository(entry.repository) && sameHost(entry),
            )
          : [];
        const fromList = (entry: PullRequestListEntry): ThreadChangesPullRequest => ({
          number: entry.number,
          url: entry.url,
          title: entry.title,
          state: entry.state,
          isDraft: entry.isDraft,
          baseBranch: entry.baseBranch,
          checks: entry.checksState ?? null,
          reviewDecision: entry.reviewDecision ?? null,
          mergeability: entry.mergeability ?? null,
          additions: entry.additions,
          deletions: entry.deletions,
        });
        const fromLookup = (entry: PullRequestLookupEntry): ThreadChangesPullRequest => {
          const richer = open.find((candidate) => candidate.number === entry.number);
          return richer !== undefined
            ? fromList(richer)
            : {
                number: entry.number,
                url: entry.url,
                title: entry.title,
                state: entry.state,
                isDraft: entry.isDraft,
                baseBranch: null,
                checks: null,
                reviewDecision: null,
                mergeability: null,
                additions: entry.additions,
                deletions: entry.deletions,
              };
        };
        const ownOpen = open.find((entry) => entry.headBranch === shell.branch);
        if (ownOpen !== undefined) {
          yield* Fiber.interrupt(lookup);
          return fromList(ownOpen);
        }
        const looked = yield* Fiber.join(lookup);
        const answers = Option.isSome(looked) ? looked.value.answers : [];
        const byBranch = answers.find((answer) => "branch" in answer.item)?.pullRequest ?? null;
        if (byBranch !== null) return fromLookup(byBranch);
        const newestLinked = answers
          .flatMap((answer) =>
            "number" in answer.item && answer.pullRequest !== null ? [answer.pullRequest] : [],
          )
          .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
        if (newestLinked !== undefined) return fromLookup(newestLinked);
        const linkedOpen = open
          .filter((entry) => linked.includes(entry.number))
          .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
        return linkedOpen === undefined ? null : fromList(linkedOpen);
      });

    const threadChanges = (
      caller: OutsideAgentCaller,
      input: Tool.Parameters<typeof ThreadChangesTool>,
    ): Effect.Effect<ThreadChangesResult> =>
      Effect.gen(function* () {
        const gated = yield* gate(caller, "see");
        if ("refusal" in gated) return gated.refusal;
        const visible = yield* visibleThread(gated.grant, input.threadId);
        const thread = visible === undefined ? undefined : yield* deps.readThread(visible.shell.id);
        if (visible === undefined || thread === undefined) {
          const pending = yield* pendingStart(caller, gated.grant, input.threadId);
          return pending !== undefined
            ? { outcome: pending.outcome, detail: pending.detail, threadId: input.threadId.trim() }
            : { outcome: "not_found", detail: THREAD_NOT_FOUND };
        }
        const { shell, project } = visible;
        // The turns the sidebar's count covers: those since the checkout was last clean.
        const baseline = shell.diffStatBaselineTurnCount;
        const byPath = new Map<string, { additions: number; deletions: number }>();
        for (const checkpoint of thread.checkpoints) {
          if (checkpoint.checkpointTurnCount <= baseline) continue;
          for (const file of checkpoint.files) {
            const entry = byPath.get(file.path) ?? { additions: 0, deletions: 0 };
            entry.additions += file.additions;
            entry.deletions += file.deletions;
            byPath.set(file.path, entry);
          }
        }
        const files = [...byPath]
          .map(([path, counts]) => ({ path, ...counts }))
          .toSorted(
            (left, right) =>
              right.additions + right.deletions - (left.additions + left.deletions) ||
              left.path.localeCompare(right.path),
          );
        const summed = files.reduce(
          (sum, file) => ({
            additions: sum.additions + file.additions,
            deletions: sum.deletions + file.deletions,
          }),
          { additions: 0, deletions: 0 },
        );
        const counted = shell.cumulativeDiffStat ?? summed;
        const cwd = resolveThreadWorkingCwd({
          projectCwd: project.workspaceRoot,
          worktreePath: shell.worktreePath,
          effectiveCwd: shell.effectiveCwd,
        });
        // The host and git each get a deadline; whatever doesn't answer in time reads as unknown.
        const [pullRequest, defaultBase] = yield* Effect.all(
          [
            threadPullRequest(project, shell).pipe(
              Effect.timeoutOption(THREAD_CHANGES_DEADLINE),
              Effect.map(Option.getOrNull),
            ),
            defaultBaseBranch(cwd, shell.branch).pipe(
              Effect.timeoutOption(THREAD_CHANGES_DEADLINE),
              Effect.map(Option.getOrNull),
            ),
          ],
          { concurrency: 2 },
        );
        return {
          outcome: "ok",
          threadId: shell.id,
          branch: shell.branch,
          base: pullRequest?.baseBranch ?? defaultBase,
          files: files.slice(0, THREAD_CHANGES_FILES),
          ...(files.length > THREAD_CHANGES_FILES
            ? { moreFiles: files.length - THREAD_CHANGES_FILES }
            : {}),
          totals: {
            files: files.length,
            additions: counted.additions,
            deletions: counted.deletions,
          },
          pullRequest,
        } satisfies ThreadChangesResult;
      });

    // -------------------------------------------------------------------------
    // Request ids
    // -------------------------------------------------------------------------

    /**
     * The caller's request id, or (on the local door) one made up, so a
     * retry is not recognized. An assistant must send one.
     */
    const requestIdOf = (requestId: string | undefined) => {
      const trimmed = requestId?.trim() ?? "";
      if (trimmed.length > REQUEST_ID_CHAR_LIMIT) {
        return { detail: `Keep requestId under ${REQUEST_ID_CHAR_LIMIT} characters.` };
      }
      if (trimmed.length === 0 && assistant) return { detail: REQUEST_ID_REQUIRED };
      return { requestId: trimmed.length > 0 ? trimmed : crypto.randomUUID() };
    };

    /**
     * When answering a message-mode question started or queued a new turn,
     * return its deterministic message id so `thread_wait` can follow it.
     * Native provider answers and steered follow-ups do not create a new turn
     * row or queued item, so they return undefined.
     */
    const findAnswerTurnMessageId = (
      threadId: ThreadId,
      waitingId: string,
    ): Effect.Effect<string | undefined> =>
      Effect.gen(function* () {
        const answerMessageId = questionAnswerMessageId(waitingId);
        const [turns, shell, current] = yield* Effect.all([
          deps.listTurns(threadId),
          deps.status.readShell(threadId),
          deps.readThread(threadId),
        ]);
        if (
          turns.some((entry) => entry.pendingMessageId === answerMessageId) ||
          (shell?.queuedFollowUps ?? []).some((queued) => queued.messageId === answerMessageId) ||
          (current?.messages.some(
            (message) => message.id === answerMessageId && message.turnId === null,
          ) ??
            false)
        ) {
          return answerMessageId;
        }
        return undefined;
      });

    /**
     * The answer an earlier call under the same request id stands for: its
     * own when it finished; when a restart cut it off, what it left. Only
     * while its thread is still in the connection's projects: one the user
     * took out of the grant since reads as not found, like any other.
     */
    const earlierAnswer = (
      grant: OutsideAgentLiveGrant,
      row: OutsideAgentRequestRow,
      inputHash: string,
    ) =>
      Effect.gen(function* () {
        if (row.inputHash !== inputHash) return CONFLICT;
        if (row.threadId !== null) {
          const projectId = yield* deps.threadProject(row.threadId);
          const project = projectId === undefined ? undefined : yield* deps.readProject(projectId);
          if (
            projectId !== undefined &&
            (!grantsProject(grant, projectId) || project?.kind === "general-chat")
          ) {
            return {
              outcome: "not_found" as const,
              detail:
                row.tool === "thread_start"
                  ? "The thread that request started isn't in your projects any more."
                  : THREAD_NOT_FOUND,
            };
          }
        }
        // Answered, or (an assistant's start) failed after its answer went out.
        if ((row.state === "done" || row.state === "failed") && row.resultJson !== null) {
          return JSON.parse(row.resultJson) as { readonly outcome: string };
        }
        // An assistant's start whose setup is still running in this process
        // (a restart turns every `starting` row `failed`): the same answer.
        if (row.state === "starting" && assistant && row.tool === "thread_start") {
          const entry = row.threadId === null ? undefined : settingUp.get(row.threadId);
          return entry?.answer ?? { outcome: "starting" as const, detail: SETTING_UP };
        }
        // Cut off before it answered: never run again (a second bootstrap
        // would fail on the thread it made, or cut a second worktree).
        const receipt =
          row.commandId === null
            ? Option.none()
            : yield* deps.engine
                .getCommandReceipt(row.commandId)
                .pipe(Effect.orElseSucceed(() => Option.none()));
        const reached = Option.isSome(receipt) && receipt.value.status === "accepted";
        const shell =
          row.threadId === null ? undefined : yield* deps.status.readShell(row.threadId);
        if (row.tool === "thread_stop") {
          return reached
            ? {
                outcome: "stopped" as const,
                detail: "Stopped. A later thread_send starts it again.",
                ...(row.threadId !== null ? { threadId: row.threadId } : {}),
              }
            : {
                outcome: "failed" as const,
                detail:
                  "Threadlines restarted while stopping it, and it may not have stopped. Read the thread, then stop it again with a new requestId.",
                ...(row.threadId !== null ? { threadId: row.threadId } : {}),
              };
        }
        if (row.tool === "thread_send") {
          // A restart takes back what was queued and not yet sent.
          if (reached && row.commandId?.startsWith(OUTSIDE_QUEUE_COMMAND_PREFIX) === true) {
            return {
              outcome: "failed" as const,
              detail:
                "Threadlines restarted after this message was queued, and a restart takes queued messages back. Read the thread to see whether it went, then send again with a new requestId.",
              ...(row.threadId !== null ? { threadId: row.threadId } : {}),
            };
          }
          if (reached) {
            const recoveredMessageId =
              row.threadId === null || row.commandId === null || Option.isNone(receipt)
                ? undefined
                : yield* deps.engine
                    .readThreadEvents({
                      threadId: row.threadId,
                      fromSequenceExclusive: Math.max(0, receipt.value.resultSequence - 100),
                      toSequenceInclusive: receipt.value.resultSequence,
                      limit: 100,
                    })
                    .pipe(
                      Effect.map((events) => {
                        const match = events.find(
                          (event) =>
                            event.commandId === row.commandId &&
                            (event.type === "thread.turn-start-requested" ||
                              event.type === "thread.message-sent"),
                        );
                        return match !== undefined &&
                          (match.type === "thread.turn-start-requested" ||
                            match.type === "thread.message-sent")
                          ? match.payload.messageId
                          : undefined;
                      }),
                      Effect.orElseSucceed(() => undefined),
                    );
            return {
              outcome: "sent" as const,
              detail: "Sent.",
              threadId: row.threadId ?? undefined,
              ...(recoveredMessageId !== undefined ? { messageId: recoveredMessageId } : {}),
            };
          }
          return {
            outcome: "failed" as const,
            detail:
              "Threadlines restarted while this message was being sent, and it may not have arrived. Read the thread, then send again with a new requestId.",
            ...(row.threadId !== null ? { threadId: row.threadId } : {}),
          };
        }
        if (row.tool === "thread_answer") {
          if (!reached) {
            return {
              outcome: "failed" as const,
              detail:
                "Threadlines restarted while sending this answer, and it may not have arrived. Read the thread, then answer again with a new requestId.",
              ...(row.threadId !== null ? { threadId: row.threadId } : {}),
            };
          }
          const recoveredWaitingId =
            row.threadId === null || row.commandId === null || Option.isNone(receipt)
              ? null
              : yield* deps.engine
                  .readThreadEvents({
                    threadId: row.threadId,
                    fromSequenceExclusive: Math.max(0, receipt.value.resultSequence - 100),
                    toSequenceInclusive: receipt.value.resultSequence,
                    limit: 100,
                  })
                  .pipe(
                    Effect.map((events) => {
                      const match = events.find(
                        (event) =>
                          event.commandId === row.commandId &&
                          event.type === "thread.user-input-response-requested",
                      );
                      return match !== undefined &&
                        match.type === "thread.user-input-response-requested"
                        ? match.payload.requestId
                        : null;
                    }),
                    Effect.orElseSucceed(() => null),
                  );
          if (row.threadId !== null) {
            const currentThread = yield* deps.readThread(row.threadId);
            const settled = answerSettlementInThread(
              currentThread,
              recoveredWaitingId,
              row.commandId,
            );
            if (settled?.kind === "failed") {
              return answerFailureResult(row.threadId, settled.summary, settled.detail);
            }
            if (settled?.kind === "resolved" && settled.closedByHost) {
              return {
                outcome: "not_open" as const,
                detail: ANSWER_CLOSED_BEFORE_DELIVERY,
                threadId: row.threadId,
              };
            }
            if (
              settled === null &&
              recoveredWaitingId !== null &&
              currentThread !== undefined &&
              collectOpenPendingRequests(currentThread.activities, USER_INPUT_ACTIVITY_KINDS).some(
                (entry) => entry.requestId === recoveredWaitingId,
              )
            ) {
              return {
                outcome: "failed" as const,
                detail:
                  "This answer hasn't reached the agent yet (Threadlines restarted or timed out while delivering it). Read the thread, then answer again with a new requestId if it's still open.",
                threadId: row.threadId,
              };
            }
          }
          const recoveredMessageId =
            row.threadId !== null && recoveredWaitingId !== null
              ? yield* findAnswerTurnMessageId(row.threadId, recoveredWaitingId)
              : undefined;
          return {
            outcome: "answered" as const,
            detail: "Answered. The agent carries on; use thread_wait to follow it.",
            ...(row.threadId !== null ? { threadId: row.threadId } : {}),
            ...(recoveredMessageId !== undefined ? { messageId: recoveredMessageId } : {}),
          };
        }
        if (reached && shell !== undefined) {
          return {
            outcome: "started" as const,
            detail: "Started. Use thread_wait to follow it.",
            thread: {
              threadId: shell.id,
              title: shell.title,
              model: modelLabel(shell.modelSelection, yield* deps.providers),
              workspace:
                shell.worktreePath !== null ? ("worktree" as const) : ("project_folder" as const),
              access: shell.runtimeMode,
            },
          };
        }
        return {
          outcome: "failed" as const,
          detail:
            shell !== undefined
              ? `Threadlines restarted while this thread was being set up, so it never started its first turn. The half-made thread "${shell.title}" (${shell.id}) is still in Threadlines, where the user can delete it. Start again with a new requestId.`
              : "Threadlines restarted while this thread was being set up, before it was made. Start again with a new requestId.",
        };
      });

    /** Records a call's answer for its retries; a failed write only loses the replay. */
    const remember = <A extends { readonly outcome: string }>(
      caller: OutsideAgentCaller,
      requestId: string,
      result: A,
    ): Effect.Effect<A> =>
      deps.requests
        .finish({
          connectionId: caller.connectionId,
          requestId,
          resultJson: JSON.stringify(result),
        })
        .pipe(Effect.ignore({ log: true }), Effect.as(result));

    const forget = (caller: OutsideAgentCaller, requestId: string) =>
      deps.requests
        .release({ connectionId: caller.connectionId, requestId })
        .pipe(Effect.ignore({ log: true }));

    /**
     * Claims the request once nothing else stands in the way. Under the
     * connection's lock (ConnectLimits.admit), with the stale rows pruned.
     */
    const claim = (
      caller: OutsideAgentCaller,
      row: Omit<OutsideAgentRequestRow, "state" | "resultJson">,
    ) =>
      Effect.gen(function* () {
        yield* deps.requests
          .prune({
            before: isoOf(Date.parse(row.createdAt) - OUTSIDE_REQUEST_RETENTION_MS),
          })
          .pipe(Effect.ignore({ log: true }));
        const claimed = yield* deps.requests.claim(row).pipe(Effect.orElseSucceed(() => false));
        return claimed ? null : { outcome: "failed" as const, detail: NO_STORE };
      });

    // -------------------------------------------------------------------------
    // thread_start
    // -------------------------------------------------------------------------

    /** Where a new thread works: its own worktree off the project's branch, or the folder itself. */
    const placeThread = (
      project: OrchestrationProjectShell,
      requested: StartInput["workspace"],
    ): Effect.Effect<
      | { readonly kind: "worktree"; readonly baseBranch: string }
      | { readonly kind: "project_folder"; readonly branch: string | null }
      | { readonly failed: string }
    > =>
      Effect.gen(function* () {
        const git = (args: ReadonlyArray<string>) =>
          deps.git
            .execute({
              operation: "ConnectTools.placeThread",
              cwd: project.workspaceRoot,
              args,
              allowNonZeroExit: true,
              timeoutMs: GIT_TIMEOUT_MS,
              maxOutputBytes: 16_384,
            })
            .pipe(
              Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)),
              Effect.orElseSucceed(() => null),
            );
        if ((yield* git(["rev-parse", "--is-inside-work-tree"])) !== "true") {
          return requested === "worktree"
            ? {
                failed:
                  "This project isn't a git repository, so it can't have worktrees. Leave workspace out, or use project_folder.",
              }
            : { kind: "project_folder", branch: null };
        }
        const branch = yield* git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
        if (requested === "project_folder") {
          return { kind: "project_folder", branch: branch || null };
        }
        const commit = yield* git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
        if (branch === null || branch.length === 0 || commit === null) {
          return requested === "worktree"
            ? {
                failed:
                  "The project folder isn't on a branch with a commit, so a worktree has nothing to start from. Use project_folder.",
              }
            : { kind: "project_folder", branch: branch || null };
        }
        return { kind: "worktree", baseBranch: branch };
      });

    const threadStart = (
      caller: OutsideAgentCaller,
      input: StartInput,
    ): Effect.Effect<OutsideThreadStartResult> =>
      Effect.gen(function* () {
        const gated = yield* gate(caller, "start");
        if ("refusal" in gated) return gated.refusal;
        const prompt = input.prompt.trim();
        if (prompt.length === 0) {
          return { outcome: "failed", detail: "Give the thread a prompt: the work to do." };
        }
        if (prompt.length > THREAD_PROMPT_CHAR_LIMIT) {
          return {
            outcome: "failed",
            detail: `Keep the prompt under ${THREAD_PROMPT_CHAR_LIMIT.toLocaleString("en-US")} characters.`,
          };
        }
        const id = requestIdOf(input.requestId);
        if ("detail" in id) return { outcome: "failed", detail: id.detail };
        const title =
          input.title?.replace(/\s+/g, " ").trim().slice(0, THREAD_TITLE_CHAR_LIMIT).trim() ?? "";
        const normalized = {
          project: input.project.trim(),
          prompt,
          title,
          agent: input.agent ?? null,
          workspace: input.workspace ?? null,
          access: input.access ?? null,
        };
        const inputHash = inputHashOf("thread_start", normalized);
        return yield* once({
          key: `${caller.connectionId}\u0000${id.requestId}`,
          signature: inputHash,
          run: startOnce(caller, gated.grant, id.requestId, normalized, inputHash),
          conflict: CONFLICT,
        });
      });

    const startOnce = (
      caller: OutsideAgentCaller,
      grant: OutsideAgentLiveGrant,
      requestId: string,
      input: {
        readonly project: string;
        readonly prompt: string;
        readonly title: string;
        readonly agent: StartInput["agent"] | null;
        readonly workspace: StartInput["workspace"] | null;
        readonly access: StartInput["access"] | null;
      },
      inputHash: string,
    ): Effect.Effect<OutsideThreadStartResult> =>
      Effect.gen(function* () {
        const earlier = yield* deps.requests
          .get({ connectionId: caller.connectionId, requestId })
          .pipe(Effect.result);
        if (earlier._tag === "Failure") return { outcome: "failed", detail: NO_STORE };
        if (Option.isSome(earlier.success)) {
          return (yield* earlierAnswer(
            grant,
            earlier.success.value,
            inputHash,
          )) as OutsideThreadStartResult;
        }

        const found = findProject(projectsIn(yield* deps.projects, grant), input.project);
        const project = "detail" in found ? undefined : yield* deps.readProject(found.project.id);
        if ("detail" in found || project === undefined) {
          return {
            outcome: "not_found",
            detail: "detail" in found ? found.detail : "That project is gone.",
          };
        }
        const providers = yield* deps.providers;
        let modelSelection: ModelSelection;
        if (input.agent !== null && input.agent !== undefined) {
          const named = requestedAgent(input.agent, "agents");
          const refusal =
            "refused" in named
              ? named.refused
              : childModelRefusal({
                  selection: named,
                  providers,
                  interactionMode: "default",
                  knownModel: true,
                  listTool: "agents",
                });
          if (refusal !== null || "refused" in named) {
            return { outcome: "unavailable_agent", detail: refusal ?? "" };
          }
          // No room here: an unnamed level follows the user's default for new threads.
          const userDefault = yield* deps.userDefaultModel;
          const provider = providers.find((entry) => entry.instanceId === named.instanceId);
          const settled = settleChildReasoning({
            selection: named,
            reasoning: input.agent.reasoning,
            driver: provider?.driver,
            setting: providerModelReasoning(provider, named.model),
            sources:
              userDefault === null
                ? []
                : [
                    {
                      driver: providers.find((entry) => entry.instanceId === userDefault.instanceId)
                        ?.driver,
                      selection: userDefault,
                    },
                  ],
            name: modelLabel(named, providers),
          });
          if ("refused" in settled) {
            return { outcome: "unavailable_agent", detail: settled.refused };
          }
          modelSelection = settled;
        } else {
          const fallback = defaultThreadAgent(providers, {
            userDefault: yield* deps.userDefaultModel,
            projectDefault: project.defaultModelSelection,
            interactionMode: "default",
          });
          if (fallback === null) {
            return {
              outcome: "unavailable_agent",
              detail:
                "No agent here can take a thread right now. The user can set one up in Threadlines → Settings.",
            };
          }
          modelSelection = fallback;
        }
        const access = saferRuntimeMode(
          input.access ?? DEFAULT_NEW_THREAD_RUNTIME_MODE,
          grant.maxRuntimeMode,
        );
        // An assistant's answer has to beat the relay's 30 s, so its git
        // checks get a deadline well under it; nothing is made before them.
        const placement = assistant
          ? Option.getOrElse(
              yield* Effect.timeoutOption(
                placeThread(project, input.workspace ?? undefined),
                ASSISTANT_PLACE_DEADLINE,
              ),
              () => ({
                failed:
                  "Checking the project's git state took too long. Nothing was started; try again with the same requestId.",
              }),
            )
          : yield* placeThread(project, input.workspace ?? undefined);
        if ("failed" in placement) return { outcome: "failed", detail: placement.failed };

        const ids = freshRequestIds();
        const { commandId } = ids;
        const now = yield* nowMillis;
        const createdAt = isoOf(now);
        const title = input.title.length > 0 ? input.title : truncate(input.prompt);
        const command: ThreadTurnStartCommand = {
          type: "thread.turn.start",
          commandId,
          threadId: ids.threadId,
          message: { messageId: ids.messageId, role: "user", text: input.prompt, attachments: [] },
          modelSelection,
          // A title it gave stays; one made from the prompt is replaced by a
          // generated one after the first turn, as in the app.
          ...(input.title.length === 0 ? { titleSeed: title } : {}),
          runtimeMode: access,
          interactionMode: "default",
          fromOutside: outsideOrigin(caller, grant),
          bootstrap: {
            createThread: {
              projectId: project.id,
              title,
              modelSelection,
              runtimeMode: access,
              interactionMode: "default",
              branch: placement.kind === "worktree" ? placement.baseBranch : placement.branch,
              worktreePath: null,
              outsideOrigin: {
                connectionId: caller.connectionId,
                name: caller.name,
                ...(caller.assistant !== undefined ? { assistant: caller.assistant } : {}),
              },
              createdAt,
            },
            ...(placement.kind === "worktree"
              ? {
                  prepareWorktree: {
                    projectCwd: project.workspaceRoot,
                    baseBranch: placement.baseBranch,
                    branch: childWorktreeBranch(ids.threadId),
                  },
                  runSetupScript: true,
                }
              : {}),
          },
          createdAt,
        };
        const started: OutsideThreadStartResult = {
          outcome: "started",
          detail:
            placement.kind === "worktree"
              ? "Started in its own worktree, with the project's setup script. Use thread_wait to follow it."
              : "Started in the project folder. Use thread_wait to follow it.",
          thread: {
            threadId: ids.threadId,
            title,
            model: modelLabel(modelSelection, providers),
            workspace: placement.kind,
            access,
          },
        };

        // The local door answers once the setup ran and the first turn started.
        const localStart: Effect.Effect<OutsideThreadStartResult> = deps.bootstrap
          .runTurnStart(command)
          .pipe(
            Effect.matchEffect({
              onSuccess: () => remember(caller, requestId, started),
              onFailure: (error) =>
                Effect.gen(function* () {
                  const made = yield* deps.status.readShell(ids.threadId);
                  if (made === undefined) {
                    // Nothing was made: the same request id may try again.
                    yield* forget(caller, requestId);
                    return error.refusal === "above_ceiling"
                      ? { outcome: "not_allowed" as const, detail: error.message }
                      : {
                          outcome: "failed" as const,
                          detail: `It couldn't be started: ${error.message}`,
                        };
                  }
                  return yield* remember(caller, requestId, {
                    outcome: "failed" as const,
                    detail: `The thread "${made.title}" (${made.id}) was made, but its first turn didn't start: ${error.message} The user can delete it in Threadlines. Start again with a new requestId.`,
                  });
                }),
            }),
          );

        // An assistant's start answers this at once; its setup runs on after the answer.
        const entry: SettingUp = {
          connectionId: caller.connectionId,
          threadId: ids.threadId,
          projectId: project.id,
          project: project.title,
          title,
          answer: {
            ...started,
            outcome: "starting",
            detail:
              placement.kind === "worktree"
                ? "It's being set up in its own worktree, with the project's setup script, and then starts on its own. Follow it with thread_wait."
                : "It's being set up in the project folder, and then starts on its own. Follow it with thread_wait.",
          },
          state: "starting",
          detail: undefined,
          settled: yield* Deferred.make<void>(),
        };
        /** Records how an assistant's setup ended, on its row and for its waiters. */
        const setupEnded = (
          result: OutsideThreadStartResult,
          outcome: "started" | "failed" | "made",
        ) =>
          Effect.gen(function* () {
            if (outcome === "started") {
              yield* remember(caller, requestId, result);
            } else {
              yield* deps.requests
                .fail({
                  connectionId: caller.connectionId,
                  requestId,
                  resultJson: JSON.stringify(result),
                })
                .pipe(Effect.ignore({ log: true }));
            }
            if (outcome === "failed") {
              // No thread: threads_list shows the failure for a while.
              entry.state = "failed";
              entry.detail = result.detail;
              yield* Effect.sleep(FAILED_START_KEPT).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    if (settingUp.get(ids.threadId) === entry) settingUp.delete(ids.threadId);
                  }),
                ),
                Effect.forkIn(scope),
              );
            } else {
              settingUp.delete(ids.threadId);
            }
            yield* Deferred.succeed(entry.settled, undefined);
          });
        // The setup runs after the answer: a connection removed (or, through
        // another computer, unlinked) before it begins starts nothing.
        const stillAllowed = Effect.map(
          deps.connections.grant(caller.connectionId),
          (live) => live !== null && live.access !== "see",
        );
        const setUpLater = Effect.flatMap(stillAllowed, (allowed) =>
          allowed
            ? deps.bootstrap.runTurnStart(command)
            : Effect.fail(
                new OrchestrationDispatchCommandError({
                  message: `${caller.name} was removed in Threadlines before this thread was set up.`,
                }),
              ),
        ).pipe(
          Effect.matchEffect({
            onSuccess: () => setupEnded(started, "started"),
            onFailure: (error) =>
              Effect.gen(function* () {
                const made = yield* deps.status.readShell(ids.threadId);
                if (made === undefined) {
                  return yield* setupEnded(
                    {
                      outcome: "failed",
                      detail:
                        error.refusal === "above_ceiling"
                          ? `${error.message} Start again with a new requestId.`
                          : `It couldn't be started: ${error.message} Start again with a new requestId.`,
                    },
                    "failed",
                  );
                }
                return yield* setupEnded(
                  {
                    outcome: "failed",
                    detail: `The thread "${made.title}" (${made.id}) was made, but its first turn didn't start: ${error.message} The user can delete it in Threadlines. Start again with a new requestId.`,
                  },
                  "made",
                );
              }),
          }),
          Effect.catchDefect((defect) =>
            Effect.logWarning("outside agents: an assistant's thread setup failed", {
              defect,
            }).pipe(
              Effect.andThen(
                setupEnded(
                  {
                    outcome: "failed",
                    detail:
                      "It couldn't be started: Threadlines hit an internal error. Start again with a new requestId.",
                  },
                  "failed",
                ),
              ),
            ),
          ),
        );

        const admitted = yield* deps.limits.admit({
          connectionId: caller.connectionId,
          threadId: ids.threadId,
          decide: (inFlight) =>
            Effect.gen(function* () {
              const running = yield* runningThreads(caller, grant, inFlight);
              if (running.length >= CONNECT_RUNNING_THREADS) return runningLimit(running);
              const starts = yield* deps.requests
                .countStartsSince({
                  connectionId: caller.connectionId,
                  since: isoOf(now - DAY_MS),
                })
                .pipe(Effect.orElseSucceed(() => 0));
              if (starts >= CONNECT_STARTS_PER_DAY) {
                return {
                  outcome: "limit" as const,
                  detail: `You started ${CONNECT_STARTS_PER_DAY} threads in the last day, the most allowed. Try again later.`,
                };
              }
              const refusal = yield* claim(caller, {
                connectionId: caller.connectionId,
                requestId,
                tool: "thread_start",
                inputHash,
                threadId: ids.threadId,
                commandId,
                createdAt,
              });
              // In place before the lock is let go, so a retry finds it.
              if (refusal === null && assistant) settingUp.set(ids.threadId, entry);
              return refusal;
            }),
          ...(assistant
            ? {
                work: Effect.succeed<OutsideThreadStartResult>(entry.answer),
                after: { run: setUpLater, scope },
              }
            : { work: localStart }),
        });
        return "refused" in admitted ? admitted.refused : admitted.done;
      });

    // -------------------------------------------------------------------------
    // thread_send, thread_stop, thread_answer
    // -------------------------------------------------------------------------

    /**
     * A thread this connection may drive, or why the call can't use it: one
     * it started, or at Work any thread it sees.
     */
    const reachableThread = (
      caller: OutsideAgentCaller,
      grant: OutsideAgentLiveGrant,
      threadId: string,
    ): Effect.Effect<
      | { readonly thread: OrchestrationThread }
      | {
          readonly refusal: {
            readonly outcome: "not_found" | "not_yours";
            readonly detail: string;
          };
        }
    > =>
      Effect.gen(function* () {
        const visible = yield* visibleThread(grant, threadId);
        const thread = visible === undefined ? undefined : yield* deps.readThread(visible.shell.id);
        if (thread === undefined) {
          return { refusal: { outcome: "not_found", detail: THREAD_NOT_FOUND } };
        }
        if (grant.access !== "work" && thread.outsideOrigin?.connectionId !== caller.connectionId) {
          return { refusal: { outcome: "not_yours", detail: NOT_YOURS } };
        }
        return { thread };
      });

    const threadSend = (
      caller: OutsideAgentCaller,
      input: SendInput,
    ): Effect.Effect<OutsideThreadSendResult> =>
      Effect.gen(function* () {
        const gated = yield* gate(caller, "start");
        if ("refusal" in gated) return gated.refusal;
        const text = input.message.trim();
        if (text.length === 0) {
          return { outcome: "failed", detail: "Say what you want from the thread." };
        }
        if (text.length > THREAD_PROMPT_CHAR_LIMIT) {
          return {
            outcome: "failed",
            detail: `Keep the message under ${THREAD_PROMPT_CHAR_LIMIT.toLocaleString("en-US")} characters.`,
          };
        }
        const id = requestIdOf(input.requestId);
        if ("detail" in id) return { outcome: "failed", detail: id.detail };
        const normalized = { threadId: input.threadId.trim(), text };
        const inputHash = inputHashOf("thread_send", normalized);
        return yield* once({
          key: `${caller.connectionId}\u0000${id.requestId}`,
          signature: inputHash,
          run: sendOnce(caller, gated.grant, id.requestId, normalized, inputHash),
          conflict: CONFLICT,
        });
      });

    const sendOnce = (
      caller: OutsideAgentCaller,
      grant: OutsideAgentLiveGrant,
      requestId: string,
      input: { readonly threadId: string; readonly text: string },
      inputHash: string,
    ): Effect.Effect<OutsideThreadSendResult> =>
      Effect.gen(function* () {
        const earlier = yield* deps.requests
          .get({ connectionId: caller.connectionId, requestId })
          .pipe(Effect.result);
        if (earlier._tag === "Failure") return { outcome: "failed", detail: NO_STORE };
        if (Option.isSome(earlier.success)) {
          return (yield* earlierAnswer(
            grant,
            earlier.success.value,
            inputHash,
          )) as OutsideThreadSendResult;
        }
        const owned = yield* reachableThread(caller, grant, input.threadId);
        if ("refusal" in owned) {
          const pending = yield* pendingStart(caller, grant, input.threadId);
          if (pending?.outcome === "starting") {
            return { outcome: "busy", detail: SETTING_UP, threadId: input.threadId.trim() };
          }
          return owned.refusal;
        }
        const { thread } = owned;
        if (exceedsRuntimeMode(thread.runtimeMode, grant.maxRuntimeMode)) {
          return {
            outcome: "not_allowed",
            detail: outsideCeilingDetail(caller.name),
            threadId: thread.id,
          };
        }
        // A send that came from another computer never waits in the queue
        // here: it would run later, when that computer can no longer say no.
        const forwarded = (yield* ForwardedGrantCap.useSync((cap) => cap)) !== null;
        // Idle: a turn now. At work: its next turn, queued (one per
        // connection per thread). Waiting on the user, or being set up: busy.
        const route = (inFlight: ReadonlySet<ThreadId>, current: OrchestrationThread) => {
          if (inFlight.has(current.id)) {
            return {
              type: "busy" as const,
              detail: "It's still being set up. Wait for it with thread_wait, then send again.",
            };
          }
          const busy = outsideTurnBusy(current);
          if (busy === null) return { type: "send" as const };
          if (busy.kind !== "working" || forwarded) {
            return { type: "busy" as const, detail: busy.detail };
          }
          if (outsideQueuedOf(current, caller.connectionId).length > 0) {
            return { type: "busy" as const, detail: OUTSIDE_ALREADY_QUEUED };
          }
          const turnId = current.session?.activeTurnId ?? current.latestTurn?.turnId ?? null;
          return turnId === null
            ? { type: "busy" as const, detail: busy.detail }
            : { type: "queue" as const, turnId };
        };
        const early = route(deps.limits.inFlight(caller.connectionId), thread);
        if (early.type === "busy") {
          return { outcome: "busy", detail: early.detail, threadId: thread.id };
        }
        // A start a restart cut off left it without its first turn, and maybe
        // without its worktree: it is the user's to delete, not to work in.
        if (!thread.messages.some((message) => message.role === "user")) {
          return {
            outcome: "failed",
            detail:
              "This thread never finished setting up, so it can't take messages. Start a new one.",
            threadId: thread.id,
          };
        }

        const ids = freshRequestIds();
        const queueing = early.type === "queue";
        // A queued send's command id says so, for an answer after a restart.
        const commandId = queueing
          ? CommandId.make(`${OUTSIDE_QUEUE_COMMAND_PREFIX}${crypto.randomUUID()}`)
          : ids.commandId;
        const now = yield* nowMillis;
        const createdAt = isoOf(now);
        const origin = outsideOrigin(caller, grant);
        const message = {
          messageId: ids.messageId,
          role: "user" as const,
          text: input.text,
          attachments: [],
        };
        const command: OrchestrationCommand =
          early.type === "queue"
            ? {
                type: "thread.follow-up.submit",
                commandId,
                threadId: thread.id,
                turnId: early.turnId,
                message,
                delivery: "queue",
                fromOutside: origin,
                createdAt,
              }
            : {
                type: "thread.turn.start",
                commandId,
                threadId: thread.id,
                message,
                runtimeMode: thread.runtimeMode,
                interactionMode: thread.interactionMode,
                fromOutside: origin,
                createdAt,
              };
        const admitted = yield* deps.limits.admit({
          connectionId: caller.connectionId,
          threadId: thread.id,
          decide: (inFlight) =>
            Effect.gen(function* () {
              const now = route(inFlight, thread);
              if (now.type === "busy") {
                return { outcome: "busy" as const, detail: now.detail, threadId: thread.id };
              }
              // Queued behind a running thread of its own, it adds none.
              const addsRunning = !(
                queueing && thread.outsideOrigin?.connectionId === caller.connectionId
              );
              const running = yield* runningThreads(caller, grant, inFlight);
              if (addsRunning && running.length >= CONNECT_RUNNING_THREADS) {
                return runningLimit(running);
              }
              return yield* claim(caller, {
                connectionId: caller.connectionId,
                requestId,
                tool: "thread_send",
                inputHash,
                threadId: thread.id,
                commandId,
                createdAt,
              });
            }),
          work: deps.engine.dispatch(command).pipe(
            Effect.matchEffect({
              onSuccess: () =>
                remember(
                  caller,
                  requestId,
                  queueing
                    ? {
                        outcome: "queued" as const,
                        detail:
                          "It's working, so your message waits and goes as its next turn. thread_wait with this messageId follows it.",
                        threadId: thread.id,
                        messageId: ids.messageId,
                      }
                    : {
                        outcome: "sent" as const,
                        detail: "Sent. It's working on it; use thread_wait to follow it.",
                        threadId: thread.id,
                        messageId: ids.messageId,
                      },
                ),
              onFailure: (error) =>
                forget(caller, requestId).pipe(
                  Effect.as(
                    "refusal" in error && error.refusal === "thread_busy"
                      ? { outcome: "busy" as const, detail: error.detail, threadId: thread.id }
                      : "refusal" in error && error.refusal === "above_ceiling"
                        ? {
                            outcome: "not_allowed" as const,
                            detail: error.detail,
                            threadId: thread.id,
                          }
                        : {
                            outcome: "failed" as const,
                            detail: `It couldn't be sent: ${"detail" in error && typeof error.detail === "string" ? error.detail : error.message}`,
                            threadId: thread.id,
                          },
                  ),
                ),
            }),
          ),
        });
        return "refused" in admitted ? admitted.refused : admitted.done;
      });

    const threadStop = (
      caller: OutsideAgentCaller,
      input: StopInput,
    ): Effect.Effect<OutsideThreadStopResult> =>
      Effect.gen(function* () {
        const gated = yield* gate(caller, "start");
        if ("refusal" in gated) return gated.refusal;
        // Without a request id (the local door may leave it out), a stop is
        // just tried: stopping twice finds nothing running the second time.
        if ((input.requestId?.trim() ?? "") === "" && !assistant) {
          return yield* stopNow(caller, gated.grant, input.threadId, null);
        }
        const id = requestIdOf(input.requestId);
        if ("detail" in id) return { outcome: "failed", detail: id.detail };
        const normalized = { threadId: input.threadId.trim() };
        const inputHash = inputHashOf("thread_stop", normalized);
        return yield* once({
          key: `${caller.connectionId}\u0000${id.requestId}`,
          signature: inputHash,
          run: Effect.gen(function* () {
            const earlier = yield* deps.requests
              .get({ connectionId: caller.connectionId, requestId: id.requestId })
              .pipe(Effect.result);
            if (earlier._tag === "Failure") {
              return {
                outcome: "failed" as const,
                detail: NO_STORE,
              } satisfies OutsideThreadStopResult;
            }
            if (Option.isSome(earlier.success)) {
              return (yield* earlierAnswer(
                gated.grant,
                earlier.success.value,
                inputHash,
              )) as OutsideThreadStopResult;
            }
            return yield* stopNow(caller, gated.grant, normalized.threadId, {
              requestId: id.requestId,
              inputHash,
            });
          }),
          conflict: CONFLICT,
        });
      });

    /** Stops the thread's running turn; with a request id, recorded for its retries. */
    const stopNow = (
      caller: OutsideAgentCaller,
      grant: OutsideAgentLiveGrant,
      threadId: string,
      request: { readonly requestId: string; readonly inputHash: string } | null,
    ): Effect.Effect<OutsideThreadStopResult> =>
      Effect.gen(function* () {
        const owned = yield* reachableThread(caller, grant, threadId);
        if ("refusal" in owned) {
          const pending = yield* pendingStart(caller, grant, threadId);
          if (pending?.outcome === "starting") {
            return {
              outcome: "not_running",
              detail: "It's still being set up; its first turn starts on its own.",
              threadId: threadId.trim(),
            };
          }
          return owned.refusal;
        }
        const { thread } = owned;
        const gated = { grant };
        // A thread the user raised above the ceiling is out of the agent's
        // reach, Stop included; the decider checks again, in order.
        if (exceedsRuntimeMode(thread.runtimeMode, gated.grant.maxRuntimeMode)) {
          return {
            outcome: "not_allowed",
            detail: outsideCeilingDetail(caller.name),
            threadId: thread.id,
          };
        }
        if (!hasRunningTurn(thread)) {
          return {
            outcome: "not_running",
            detail: "It isn't working on a turn.",
            threadId: thread.id,
          };
        }
        const turnId = thread.session?.activeTurnId ?? thread.latestTurn?.turnId ?? undefined;
        const commandId = CommandId.make(`server:outside-stop:${crypto.randomUUID()}`);
        if (request !== null) {
          const refused = yield* claim(caller, {
            connectionId: caller.connectionId,
            requestId: request.requestId,
            tool: "thread_stop",
            inputHash: request.inputHash,
            threadId: thread.id,
            commandId,
            createdAt: isoOf(yield* nowMillis),
          });
          if (refused !== null) return refused;
        }
        const answered = (result: OutsideThreadStopResult) =>
          request === null ? Effect.succeed(result) : remember(caller, request.requestId, result);
        const refusedBefore = (result: OutsideThreadStopResult) =>
          request === null
            ? Effect.succeed(result)
            : forget(caller, request.requestId).pipe(Effect.as(result));
        const origin = outsideOrigin(caller, gated.grant);
        const stopped = yield* deps.engine
          .dispatch({
            type: "thread.turn.interrupt",
            commandId,
            threadId: thread.id,
            ...(turnId !== undefined ? { turnId } : {}),
            fromOutside: origin,
            createdAt: isoOf(yield* nowMillis),
          })
          .pipe(Effect.result);
        if (stopped._tag === "Success") {
          // Threads under this one above this agent's limit were left running
          // by the decider; name them in the answer.
          const projectThreads = yield* deps
            .listThreads({ projectIds: [thread.projectId] })
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<OrchestrationThreadShell>));
          const leftRunning = stopReachOf(projectThreads, thread.id)
            .map((entry) => entry.thread)
            .filter(
              (child) =>
                isStillGoing(stillGoingInputOfShell(child)) &&
                outsideStopRefusal(child, origin) !== null,
            );
          const detail =
            leftRunning.length === 0
              ? "Stopped. A later thread_send starts it again."
              : `Stopped. Left running (above your access limit): ${leftRunning.map((entry) => `'${entry.title}'`).join(", ")}.`;
          return yield* answered({
            outcome: "stopped",
            detail,
            threadId: thread.id,
          });
        }
        const error = stopped.failure;
        return yield* refusedBefore(
          "refusal" in error && error.refusal === "above_ceiling"
            ? { outcome: "not_allowed", detail: error.detail, threadId: thread.id }
            : {
                outcome: "failed",
                detail: `It couldn't be stopped: ${error.message}`,
                threadId: thread.id,
              },
        );
      });

    const threadAnswer = (
      caller: OutsideAgentCaller,
      input: AnswerInput,
    ): Effect.Effect<OutsideThreadAnswerResult> =>
      Effect.gen(function* () {
        const gated = yield* gate(caller, "work");
        if ("refusal" in gated) return gated.refusal;
        const id = requestIdOf(input.requestId);
        if ("detail" in id) return { outcome: "failed", detail: id.detail };
        const normalized = {
          threadId: input.threadId.trim(),
          waitingId: input.waitingId.trim(),
          answers: input.answers,
        };
        const inputHash = inputHashOf("thread_answer", normalized);
        return yield* once({
          key: `${caller.connectionId}\u0000${id.requestId}`,
          signature: inputHash,
          run: answerOnce(caller, gated.grant, id.requestId, normalized, inputHash),
          conflict: CONFLICT,
        });
      });

    const answerOnce = (
      caller: OutsideAgentCaller,
      grant: OutsideAgentLiveGrant,
      requestId: string,
      input: {
        readonly threadId: string;
        readonly waitingId: string;
        readonly answers: ReadonlyArray<OutsideQuestionAnswer>;
      },
      inputHash: string,
    ): Effect.Effect<OutsideThreadAnswerResult> =>
      Effect.gen(function* () {
        const earlier = yield* deps.requests
          .get({ connectionId: caller.connectionId, requestId })
          .pipe(Effect.result);
        if (earlier._tag === "Failure") return { outcome: "failed", detail: NO_STORE };
        if (Option.isSome(earlier.success)) {
          return (yield* earlierAnswer(
            grant,
            earlier.success.value,
            inputHash,
          )) as OutsideThreadAnswerResult;
        }
        const reached = yield* reachableThread(caller, grant, input.threadId);
        if ("refusal" in reached) return reached.refusal;
        const { thread } = reached;
        if (exceedsRuntimeMode(thread.runtimeMode, grant.maxRuntimeMode)) {
          return {
            outcome: "not_allowed",
            detail: outsideCeilingDetail(caller.name),
            threadId: thread.id,
          };
        }
        const open = collectOpenPendingRequests(thread.activities, USER_INPUT_ACTIVITY_KINDS).find(
          (entry) => entry.requestId === input.waitingId,
        );
        if (open === undefined) {
          const approval = collectOpenPendingRequests(
            thread.activities,
            APPROVAL_ACTIVITY_KINDS,
          ).some((entry) => entry.requestId === input.waitingId);
          return approval
            ? {
                outcome: "not_allowed",
                detail: "That's an approval. Only the user answers those, in Threadlines.",
                threadId: thread.id,
              }
            : {
                outcome: "not_open",
                detail: "That question isn't open anymore. thread_read shows what's waiting.",
                threadId: thread.id,
              };
        }
        const built = outsideQuestionAnswers(open.activity.payload, input.answers);
        if ("detail" in built) {
          return { outcome: "invalid", detail: built.detail, threadId: thread.id };
        }

        const commandId = CommandId.make(`server:outside-answer:${crypto.randomUUID()}`);
        const createdAt = isoOf(yield* nowMillis);
        const refused = yield* claim(caller, {
          connectionId: caller.connectionId,
          requestId,
          tool: "thread_answer",
          inputHash,
          threadId: thread.id,
          commandId,
          createdAt,
        });
        if (refused !== null) return refused;
        // Subscribe before dispatching so an instant resolution or refusal
        // from ProviderCommandReactor is never missed. Waiting for settlement
        // guarantees an immediate thread_wait will not still see this question
        // as `needs the user`, and surfaces reactor-level delivery failures.
        const dispatched = yield* Effect.scoped(
          Effect.gen(function* () {
            const events = yield* deps.status.subscribeEvents;
            const answered = yield* deps.engine
              .dispatch({
                type: "thread.user-input.respond",
                commandId,
                threadId: thread.id,
                requestId: ApprovalRequestId.make(input.waitingId),
                answers: built.answers,
                fromOutside: outsideOrigin(caller, grant),
                createdAt,
              })
              .pipe(Effect.result);
            if (answered._tag === "Failure") {
              return { kind: "dispatch_failed" as const, error: answered.failure };
            }
            const timed = yield* events.pipe(
              Stream.map(answerSettlementFromEvent(thread.id, input.waitingId, commandId)),
              Stream.filter((event): event is AnswerSettlementEvent => event !== null),
              Stream.runHead,
              Effect.timeoutOption(ANSWER_SETTLE_DEADLINE),
            );
            return {
              kind: "dispatched" as const,
              timedOut: Option.isNone(timed),
              resolution: Option.flatten(timed),
            };
          }),
        );
        if (dispatched.kind === "dispatch_failed") {
          const error = dispatched.error;
          return yield* forget(caller, requestId).pipe(
            Effect.as(
              "refusal" in error && error.refusal === "above_ceiling"
                ? { outcome: "not_allowed" as const, detail: error.detail, threadId: thread.id }
                : {
                    outcome: "failed" as const,
                    detail: `It couldn't be answered: ${"detail" in error && typeof error.detail === "string" ? error.detail : error.message}`,
                    threadId: thread.id,
                  },
            ),
          );
        }
        const currentAfter = Option.isSome(dispatched.resolution)
          ? undefined
          : yield* deps.readThread(thread.id);
        const settlement: AnswerSettlementEvent | null = Option.isSome(dispatched.resolution)
          ? dispatched.resolution.value
          : answerSettlementInThread(currentAfter, input.waitingId, commandId);
        if (settlement?.kind === "gone") {
          return yield* forget(caller, requestId).pipe(
            Effect.as({ outcome: "not_found" as const, detail: THREAD_NOT_FOUND }),
          );
        }
        if (settlement?.kind === "failed") {
          return yield* forget(caller, requestId).pipe(
            Effect.as(answerFailureResult(thread.id, settlement.summary, settlement.detail)),
          );
        }
        if (settlement?.kind === "resolved" && settlement.closedByHost) {
          return yield* forget(caller, requestId).pipe(
            Effect.as({
              outcome: "not_open" as const,
              detail: ANSWER_CLOSED_BEFORE_DELIVERY,
              threadId: thread.id,
            }),
          );
        }
        if (
          dispatched.timedOut &&
          settlement === null &&
          (currentAfter === undefined ||
            collectOpenPendingRequests(currentAfter.activities, USER_INPUT_ACTIVITY_KINDS).some(
              (entry) => entry.requestId === input.waitingId,
            ))
        ) {
          // Keep the request row claimed with `commandId` (neither remembered
          // as answered nor forgotten) so a retry with the same requestId
          // inspects the recorded command instead of double-dispatching, and
          // `--wait` does not proceed while the question is still open.
          return {
            outcome: "failed" as const,
            detail: ANSWER_SETTLE_TIMED_OUT,
            threadId: thread.id,
          };
        }
        const messageId = yield* findAnswerTurnMessageId(thread.id, input.waitingId);
        return yield* remember(caller, requestId, {
          outcome: "answered" as const,
          detail: "Answered. The agent carries on; use thread_wait to follow it.",
          threadId: thread.id,
          ...(messageId !== undefined ? { messageId } : {}),
        });
      });

    // -------------------------------------------------------------------------
    // Other computers (docs/design/assistants.md, "Other computers")
    // -------------------------------------------------------------------------

    /** The user's computers this connection may work on: this one, and the linked ones, asked live. */
    const computers = (caller: OutsideAgentCaller): Effect.Effect<ComputersResult> =>
      Effect.gen(function* () {
        const gated = yield* gate(caller, "see");
        if ("refusal" in gated) return { ...gated.refusal, computers: [] };
        const other = deps.otherComputers;
        const self = other === undefined ? null : yield* other.here;
        const here = {
          id: self?.environmentId ?? "here",
          name: self?.label ?? "This computer",
          here: true,
          allowed: "yes" as const,
          online: true,
        };
        // One that came through another computer works only here.
        if (other === undefined || gated.grant.linked === true) {
          return { outcome: "ok", computers: [here] };
        }
        const reach = yield* other
          .reach(caller.connectionId)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<OutsideAgentReach> => []));
        return {
          outcome: "ok",
          computers: [
            here,
            ...reach.map((entry) => ({
              id: entry.environmentId,
              name: entry.computer,
              here: false,
              allowed:
                entry.state === "allowed"
                  ? ("yes" as const)
                  : entry.state === "asked"
                    ? ("asked" as const)
                    : entry.state === "offline"
                      ? ("unknown" as const)
                      : ("no" as const),
              online: entry.state !== "offline",
            })),
          ],
        };
      });

    /**
     * A call naming another computer: checked against this connection's grant
     * here first, then run there (`peer.outside.call`) as what that computer
     * allowed, never above what it may do here. What that computer answers is
     * this tool's answer; when it can't be reached, `offline`.
     */
    const elsewhere = <Name extends ForwardedTool>(
      name: Name,
      caller: OutsideAgentCaller,
      input: ForwardedInput<Name>,
      computerName: string,
      /** The call as this computer runs it, when `computer` names this one. */
      runHere: Effect.Effect<ForwardedResult<Name>>,
    ): Effect.Effect<ForwardedResult<Name>> =>
      Effect.gen(function* () {
        const empty = EMPTY_ANSWERS[name] as ForwardedResult<Name>;
        const answer = (outcome: string, detail: string) =>
          ({ ...empty, outcome, detail }) as ForwardedResult<Name>;
        const other = deps.otherComputers;
        const found: FoundComputer =
          other === undefined ? { kind: "none" } : yield* other.find(computerName);
        if (found.kind === "here") return yield* runHere;
        const gated = yield* gate(caller, FORWARDED_LEVEL[name]);
        if ("refusal" in gated) return { ...empty, ...gated.refusal } as ForwardedResult<Name>;
        if (gated.grant.linked === true) {
          return answer("not_allowed", "From this computer you can only work here.");
        }
        if (found.kind === "ambiguous") {
          return answer(
            "not_found",
            `More than one linked computer is called "${computerName}". Pass its id from computers.`,
          );
        }
        if (other === undefined || found.kind === "none") {
          return answer(
            "not_found",
            `No linked computer is called "${computerName}". computers lists the ones you can use.`,
          );
        }
        const computer = found.computer;
        const tool = ConnectToolkit.tools[name];
        const { computer: _computer, ...rest } = input;
        // A wait there ends in time for its answer to come back through here.
        const forwarded =
          name === "thread_wait"
            ? {
                ...rest,
                seconds: Math.max(
                  0,
                  Math.min(
                    waitMaxSeconds - FORWARD_WAIT_MARGIN_SECONDS,
                    (rest as { readonly seconds?: number }).seconds ?? waitDefaultSeconds,
                  ),
                ),
              }
            : rest;
        const encoded = yield* Schema.encodeEffect(tool.parametersSchema as Schema.Codec<unknown>)(
          forwarded,
        ).pipe(Effect.orDie);
        const result = yield* other
          .call(
            computer,
            {
              agent: peerAgentOf(gated.grant, door),
              tool: name,
              input: encoded,
            },
            forwardTimeout(name, forwarded),
          )
          .pipe(Effect.result);
        if (result._tag === "Failure") {
          return answer(
            "offline",
            FORWARD_CHANGES.has(name)
              ? `${computer.label} couldn't be reached (${result.failure.detail}). It may have got this before it went: call again with the same requestId, which never does it twice.`
              : `${computer.label} couldn't be reached (${result.failure.detail}). Try again when it's on.`,
          );
        }
        if (result.success.outcome === "refused") {
          return answer("not_allowed", result.success.detail);
        }
        const decoded = yield* Schema.decodeUnknownEffect(
          tool.successSchema as Schema.Codec<unknown>,
        )(result.success.result).pipe(Effect.result);
        return decoded._tag === "Success"
          ? (decoded.success as ForwardedResult<Name>)
          : answer(
              "failed",
              `${computer.label} answered in a way this computer can't read. Update Threadlines on both.`,
            );
      });

    const local = {
      projects,
      agents,
      threads_list: threadsList,
      thread_read: threadRead,
      thread_wait: threadWait,
      inbox,
      thread_changes: threadChanges,
      thread_start: threadStart,
      thread_send: threadSend,
      thread_stop: threadStop,
      thread_answer: threadAnswer,
    };
    /** Each tool: here, or on the computer its `computer` names. */
    const routed = <Name extends ForwardedTool>(name: Name): (typeof local)[Name] => {
      // The handler here takes the same parameters and answers the same result as the tool.
      const here = local[name] as unknown as (
        caller: OutsideAgentCaller,
        input: ForwardedInput<Name>,
      ) => Effect.Effect<ForwardedResult<Name>>;
      const run = (caller: OutsideAgentCaller, input: ForwardedInput<Name>) => {
        const computer = (input as { readonly computer?: string } | undefined)?.computer?.trim();
        return computer === undefined || computer.length === 0
          ? here(caller, input)
          : elsewhere(name, caller, input, computer, here(caller, input));
      };
      return run as unknown as (typeof local)[Name];
    };

    return {
      computers,
      projects: routed("projects"),
      agents: routed("agents"),
      threads_list: routed("threads_list"),
      thread_read: routed("thread_read"),
      thread_wait: routed("thread_wait"),
      inbox: routed("inbox"),
      thread_changes: routed("thread_changes"),
      thread_start: routed("thread_start"),
      thread_send: routed("thread_send"),
      thread_stop: routed("thread_stop"),
      thread_answer: routed("thread_answer"),
    };
  });

export type ConnectToolHandlers = Effect.Success<ReturnType<typeof makeConnectToolHandlers>>;
