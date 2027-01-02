/**
 * What the thread tools do (child threads).
 *
 * Every handler starts from the caller's credential (McpInvocationScope), so
 * the thread asking is never the model's to name, and re-reads the
 * `agentThreads` setting, so turning it off takes effect on the next call.
 * Side runtimes never get here (roomToolsFor) and are refused if they try.
 *
 * Starting and messaging go through the orchestration engine as
 * `thread.child.start` and `thread.child.send`, where the decider applies
 * the rules (the caller's turn, depth, Stop, the per-message limits). The
 * same rules are read here first (@threadlines/shared/childThreads) so a
 * refused call gets a precise outcome. Nothing here waits for a child's work:
 * `thread_start` returns once its requests are recorded, and the reactor
 * sets the children up (ThreadBootstrap.startChild). A `thread_send` with
 * `steer` waits a few seconds to hear whether the running turn took it.
 *
 * A provider may retry a call. Each one is keyed on the caller's thread and
 * turn, the tool and its normalized input; every id it uses derives from
 * that key (childRequestIds.ts), so a retry finds the requests and threads
 * the first call made and answers with the same ids instead of asking again.
 */
import {
  type AgentThreadsMode,
  CHILD_THREADS_PER_CALL,
  type EnvironmentId,
  type PeerAgent,
  type PeerDescriptor,
  type PeerModelReasoning,
  ChildRequestBatchId,
  ChildRequestId,
  type ChildThreadCheckout,
  ChildThreadLaunch,
  type ChildThreadWorkspace,
  CommandId,
  MessageId,
  peerMessageCharLimit,
  type ModelSelection,
  type OrchestrationProjectShell,
  type OrchestrationThread,
  type OrchestrationThreadShell,
  ProjectId,
  type ProviderInteractionMode,
  ProviderInstanceId,
  type RoomAgentRef,
  type RuntimeMode,
  type ServerProvider,
  ThreadId,
  type ThreadMoveError,
  type ThreadMoveQueueInput,
  type ThreadMoveRequester,
  TurnId,
} from "@threadlines/contracts";
import { placeMarkdownLink } from "@threadlines/shared/appPlaces";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import { saferRuntimeMode } from "@threadlines/shared/runtimeMode";
import {
  canonicalHostFromUrl,
  parseChangeRequestUrl,
  pullRequestIdentityKey,
} from "@threadlines/shared/sourceControl";
import { unansweredThreadActionRequest } from "@threadlines/shared/threadActionRequest";
import { resolveMainParticipantId } from "@threadlines/shared/threadParticipants";
import {
  type ChildRequestRefusal,
  childSendRefusal,
  childStartRefusal,
  effectiveRequestCeiling,
  isAttachedChild,
  isWidestMode,
  leadPassRefusal,
  olderPeerCeilingRefusal,
  ownChildRefusal,
  remoteChildOf,
} from "@threadlines/shared/childThreads";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { childRequestCommandId, derivedUuid } from "../orchestration/childRequestIds.ts";
import {
  actionCallerRefusal,
  actionTargetUnavailable,
} from "../orchestration/threadActionDecisions.ts";
import { isLinkFenced, linkFenceRefusal } from "../orchestration/linkFence.ts";
import {
  agentWrapRefusal,
  checkoutMoveRefusal,
  childHasLiveWork,
  pendingChildRequest,
  threadIsStillGoing,
} from "../orchestration/childThreadDecisions.ts";
import type { ProjectPlace } from "../project/projectPlace.ts";
import { linkMessageId, linkThreadId } from "../links/linkIds.ts";
import {
  childModelRefusal,
  providerModelReasoning,
  type ReasoningSource,
  reasoningLevel,
  settleChildReasoning,
} from "../orchestration/childThreadAgents.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import {
  agentForCaller,
  dispatchOutcome,
  listThreadAgents,
  modelLabel,
  READ_MESSAGE_NOT_FOUND,
  readThreadPage,
  relatedThreadTitles,
  requestedAgent,
  summarizeThread,
  THREAD_PROMPT_CHAR_LIMIT,
  THREAD_TITLE_CHAR_LIMIT,
} from "../threads/threadOperations.ts";
import type { GitVcsDriverShape } from "../vcs/GitVcsDriver.ts";
import {
  canReadQuietPeerMessages,
  peerMessageStanding,
  peerSenderSession,
  QUIET_NOTE_WITHHELD,
  quietNoteWithinCeiling,
  quietPeerMessageAddressMatches,
  quietPeerMessages,
} from "../orchestration/peerMessageDecisions.ts";
import { latchCallerTurn } from "./callerTurn.ts";
import { type McpInvocationScope, mcpSessionRegistry } from "./McpSessionRegistry.ts";
import type { RoomRequestRegistry } from "./roomRequests.ts";
import { CHAT_READ_TOOL_NAMES, type RoomToolName } from "./roomToolAccess.ts";
import { roomAgentEntries } from "./roomAgents.ts";
import { roomCheckoutCwd } from "./roomToolHandlers.ts";
import type { ChatFinderShape } from "../chatReads/ChatFinder.ts";
import { chatReadAsker } from "../chatReads/chatReadAsker.ts";
import type { ChatReader } from "../chatReads/ChatReadGate.ts";
import type {
  ThreadAgentsResult,
  ThreadRequestActionResult,
  ThreadArchivedResult,
  ThreadListResult,
  ThreadMoveResult,
  PeerSendResult,
  ThreadReadResult,
  ThreadSearchResult,
  ThreadSendResult,
  ThreadStartResult,
  ThreadStatusWord,
  ThreadStopResult,
  ThreadSummary,
  ThreadWrapResult,
} from "./threadTools.ts";

/** `thread_list` with `scope: "project"` lists at most this many. */
export const THREAD_LIST_PROJECT_LIMIT = 30;
/** `thread_wrap` wraps up at most this many threads per call. */
const THREAD_WRAP_PER_CALL = 20;
const GIT_TIMEOUT_MS = 15_000;
/** How long a send with `steer` waits to say whether the running turn took the message. */
const STEER_WAIT_MS = 5_000;
const STEER_POLL_MS = 100;
/** The same for a child on another computer, whose word on it takes a round trip. */
const REMOTE_STEER_POLL_MS = 250;

export interface ThreadToolDeps {
  readonly engine: Pick<OrchestrationEngineShape, "dispatch">;
  readonly readThread: (threadId: ThreadId) => Effect.Effect<OrchestrationThread | undefined>;
  /** A thread without its messages and activities. */
  readonly readThreadState: (
    threadId: ThreadId,
  ) => Effect.Effect<Pick<OrchestrationThread, "childRequests"> | undefined>;
  /** The sidebar summary of an open thread: its status flags. */
  readonly readThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationThreadShell | undefined>;
  /** A project's open (not archived) threads. */
  readonly listProjectThreads: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationThreadShell>>;
  /** Includes local archives. A failed lookup must not look like an empty archive. */
  readonly listArchiveCandidates: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationThreadShell> | null>;
  readonly readProject: (
    projectId: ProjectId,
  ) => Effect.Effect<
    | Pick<
        OrchestrationProjectShell,
        "kind" | "workspaceRoot" | "leadThreadId" | "repositoryIdentity"
      >
    | undefined
  >;
  /**
   * A thread's pull requests as this computer already knows them, with no
   * call to the host (PullRequestObservations.known). Absent: none listed.
   */
  readonly knownPullRequests?: (input: {
    readonly repositoryKey: string | null;
    readonly branch: string | null;
    readonly urls: ReadonlyArray<string>;
  }) => Effect.Effect<
    ReadonlyArray<{
      readonly number: number;
      readonly url: string;
      readonly state: "open" | "merged" | "closed";
    }>
  >;
  /** The provider snapshots: who a child could run on. */
  readonly providers: Effect.Effect<ReadonlyArray<ServerProvider>>;
  /** The user's default for new threads (Settings): the last reasoning a child follows. */
  readonly userDefaultModel: Effect.Effect<ModelSelection | null>;
  /** Whether agents may start threads, read live at every call. */
  readonly threadsMode: Effect.Effect<AgentThreadsMode>;
  /** Whether a thread may be put in another thread's checkout, read live at every call. */
  readonly shareWorktrees: Effect.Effect<boolean>;
  readonly git: Pick<GitVcsDriverShape, "execute">;
  readonly requests: RoomRequestRegistry;
  /** Linked computers; absent on a server without links. */
  readonly links?: ThreadToolLinks;
  /**
   * Threads whose agent's scheduled-task change waits for the user;
   * absent on a server without scheduled tasks.
   */
  readonly scheduleAnswerWaiting?: Effect.Effect<ReadonlySet<ThreadId>>;
  /** Moving a thread to a linked computer; absent without links. */
  readonly moves?: ThreadToolMoves;
  /** Finding and reading chats past the caller's own project; absent on a server that can't. */
  readonly chats?: ChatFinderShape;
}

/** What `thread_move` needs of the moves (MoveQueue.queue, which checks the target). */
export interface ThreadToolMoves {
  readonly queue: (
    input: ThreadMoveQueueInput & { readonly requestedBy: ThreadMoveRequester },
  ) => Effect.Effect<unknown, ThreadMoveError>;
}

/** A computer this one links to, as the thread tools see it. */
export interface ThreadToolComputer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** This computer's device id there: the child ids derive from it. */
  readonly deviceId: string;
  readonly reachable: boolean;
  /** Its last description, however old; null if it was never reached. */
  readonly descriptor: PeerDescriptor | null;
}

export interface ThreadToolLinks {
  /** Linked computers, their descriptions refreshed when stale (five minutes). */
  readonly computers: Effect.Effect<ReadonlyArray<ThreadToolComputer>>;
  /** Look up a remote child's computer without contacting other links. */
  readonly computer: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<ThreadToolComputer | undefined>;
  /** A computer's description, fresh enough to start on; why not, when it can't be had. */
  readonly describe: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<PeerDescriptor | { readonly unavailable: string }>;
  /** Reads a thread there that this computer's link started. */
  readonly read: (
    environmentId: EnvironmentId,
    input: {
      readonly threadId: ThreadId;
      readonly after?: number | undefined;
      readonly limit?: number | undefined;
      readonly messageId?: string | undefined;
      readonly offset?: number | undefined;
    },
  ) => Effect.Effect<ThreadReadResult | { readonly unavailable: string }>;
  /** The repository's canonical key for a project folder, how another computer finds its copy. */
  /** The project's repository key and folder in it, or null without a git remote. */
  readonly projectPlace: (workspaceRoot: string) => Effect.Effect<ProjectPlace | null>;
}

export const THREADS_OFF = `Starting threads is turned off (${placeMarkdownLink("threads.agentThreads")}), so the thread tools are off. Do the work in this thread.`;
const SIDE_REFUSAL = "Only the agent working in this thread can use the thread tools.";
const GONE = "This thread is gone.";
const REMOTE_ORIGIN_REFUSAL =
  "This thread was started by an agent on another computer, so it has no thread tools. Do the work here; your final reply goes back to it.";
const NOT_FOUND = "No open thread with that id is in this project. thread_list shows them.";
const FENCED_NEIGHBOR =
  "Another chat uses this agent in the same folder and its work came from another computer, so chats can't be read from here until that one ends.";
const WRAPPED_DETAIL =
  "Wrapped up: it's off the user's list of active threads until it gets new work or the user reopens it.";
/** A child its start is still setting up: its thread appears once its worktree is ready. */
const STILL_SETTING_UP =
  "That thread is still being set up: its worktree is being made. Try again in a moment.";

const CHECKOUT_OFF = `Putting a thread in another thread's checkout is turned off (${placeMarkdownLink("threads.agentThreadsShareWorktrees")}). Leave \`checkout\` out: a thread you start then gets a worktree of its own.`;
const CHECKOUT_REFERENCE =
  "`checkout` takes `self` or the id of an open thread you started on this computer. thread_list shows them.";

/** A turn id no thread has: a caller outside its turn never matches it. */
const NO_TURN = TurnId.make("no-turn");

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** A refusal from the shared rules, as a tool outcome. */
const ruleOutcome = (refusal: ChildRequestRefusal) => ({
  outcome: refusal.outcome,
  detail: refusal.detail,
});

/** Model choices available to both thread and schedule tools. */
type ThreadModels = Pick<OrchestrationThread, "participants" | "modelSelection">;

/** The calling agent's model: in a room, the agent's own, not the thread's. */
export const callerModelSelection = (
  thread: ThreadModels,
  participantId: McpInvocationScope["participantId"],
): ModelSelection =>
  (participantId !== null
    ? thread.participants.find((participant) => participant.id === participantId)?.modelSelection
    : undefined) ?? thread.modelSelection;

/** A started thread's `reasoning`, when its selection names a level. */
const withReasoningOf = (selection: ModelSelection) => {
  const reasoning = reasoningLevel(selection);
  return reasoning !== undefined ? { reasoning } : {};
};

/** A model as the thread tools show it, with the reasoning level it names. */
const shownModel = (selection: ModelSelection) => ({
  instanceId: selection.instanceId,
  model: selection.model,
  ...withReasoningOf(selection),
});

/**
 * Whose reasoning a child (or a scheduled task's runs) follows when the call
 * names none, in order: the asking agent, the room's other agents still in
 * it, the user's default for new threads (settleChildReasoning).
 */
export const reasoningSources = (
  thread: ThreadModels,
  participantId: McpInvocationScope["participantId"],
  providers: ReadonlyArray<ServerProvider>,
  userDefault: ModelSelection | null,
): ReadonlyArray<ReasoningSource> =>
  [
    callerModelSelection(thread, participantId),
    ...(participantId !== null ? [thread.modelSelection] : []),
    ...thread.participants
      .filter((participant) => participant.leftAt === null && participant.id !== participantId)
      .map((participant) => participant.modelSelection),
    ...(userDefault !== null ? [userDefault] : []),
  ].map((selection) => ({
    driver: providers.find((provider) => provider.instanceId === selection.instanceId)?.driver,
    selection,
  }));

/**
 * What a model on a linked computer offers for reasoning: what it said,
 * else what the same kind of agent's model offers here (a model left off its
 * list, or an older computer that doesn't say), else unknown. The computer
 * that runs the thread checks the level again.
 */
const remoteModelReasoning = (
  agent: PeerAgent,
  model: string,
  providers: ReadonlyArray<ServerProvider>,
): PeerModelReasoning | null | undefined => {
  const listed = agent.models.find((entry) => entry.model === model)?.reasoningSetting;
  if (listed !== undefined) return listed;
  for (const provider of providers) {
    if (provider.driver !== agent.driver) continue;
    const here = providerModelReasoning(provider, model);
    if (here !== undefined) return here;
  }
  return undefined;
};

/** A child on a linked computer's last reported status, as a status word. */
const remoteStatusWord = (cachedStatus: string): ThreadStatusWord =>
  (["working", "needs the user", "waiting", "failed", "idle", "wrapped"] as const).find(
    (word) => word === cachedStatus,
  ) ?? "idle";

/** The name a parent last knew a linked computer by. */
const remoteLabel = (thread: OrchestrationThread, environmentId: string) =>
  (thread.childRequests.remoteChildren ?? []).find((entry) => entry.environmentId === environmentId)
    ?.label ??
  thread.childRequests.open.find((request) => request.remote?.environmentId === environmentId)
    ?.remote?.label ??
  "the other computer";

/** Whether a child has anything to stop: the shared "still going" test, or
 *  an open request its parent still waits on. */
const childHasWork = (child: OrchestrationThread, parent: OrchestrationThread) =>
  threadIsStillGoing(child) ||
  parent.childRequests.open.some(
    (request) => request.childThreadId === child.id && request.status !== "awaiting_user",
  );

/** What thread_peer_send reports for a request that already stands. */
const peerSendStanding = (
  standing: "asked_user" | "denied" | "delivered" | "expired",
  mode: "wake" | "quiet",
) =>
  standing === "expired"
    ? {
        outcome: "refused" as const,
        detail: "The sending session changed before this request was approved.",
      }
    : {
        outcome: standing,
        detail:
          standing === "asked_user"
            ? "An approval card is waiting in this thread. The message has not been delivered."
            : standing === "denied"
              ? "The user denied this message."
              : mode === "quiet"
                ? "Delivered to the recipient's quiet inbox."
                : "Accepted into the recipient's turn queue.",
      };

/** Whether a message sent now waits behind other work in the child. */
const childIsBusy = (child: OrchestrationThread, parent: OrchestrationThread) =>
  child.latestTurn?.state === "running" ||
  (child.session !== null &&
    (child.session.activeTurnId !== null ||
      child.session.status === "running" ||
      child.session.status === "starting")) ||
  (child.queuedFollowUps ?? []).length > 0 ||
  parent.childRequests.open.some(
    (request) =>
      request.childThreadId === child.id &&
      (request.status === "starting" || request.status === "queued"),
  );

/** A started thread's access: the caller's, or a lower level the call asked for, never more. */
export const launchAccess = (
  spec: { readonly access: RuntimeMode | undefined },
  caller: Pick<OrchestrationThread, "runtimeMode">,
): RuntimeMode =>
  spec.access === undefined
    ? caller.runtimeMode
    : saferRuntimeMode(spec.access, caller.runtimeMode);

/**
 * What thread_start tells the agent happened, and what to do next (end its
 * turn rather than wait). Shared with the tool-use evals' canned answer.
 */
export const startedDetail = (input: {
  readonly outcome: "started" | "asked_user";
  readonly count: number;
  readonly reportBack: boolean;
  readonly sharedFolder: boolean;
  /** How many of them work in another thread's checkout (`checkout`). */
  readonly inCheckouts?: number;
}) => {
  const threads = plural(input.count, "thread");
  const these = input.count === 1 ? "it" : "them";
  const base =
    input.outcome === "started"
      ? input.reportBack
        ? `Started ${threads}. Each one's final reply comes back to you as a message when it finishes, and you pick up again then. Don't wait or poll: carry on with other work, or end your turn if you have nothing else to do.`
        : `Started ${threads} on ${input.count === 1 ? "its" : "their"} own. Nothing comes back from ${these}; read ${these} with thread_read if you need to.`
      : input.reportBack
        ? `The user decides whether to start ${threads}. If they agree, each one's final reply comes back to you as a message; if they say no, you'll hear at your next turn. Don't ask again, and end your turn if you have nothing else to do.`
        : `The user decides whether to start ${threads}. If started, ${input.count === 1 ? "it runs" : "they run"} on ${input.count === 1 ? "its" : "their"} own and nothing comes back. Don't ask again.`;
  const inCheckouts = input.inCheckouts ?? 0;
  const shared =
    inCheckouts === 0
      ? ""
      : ` ${input.count === 1 ? "It works" : inCheckouts === input.count ? "They work" : `${inCheckouts} of them work`} in a checkout another thread has, with the same files: have only one thread work there at a time.`;
  return input.sharedFolder
    ? `${base}${shared} This project has no git repository, so ${input.count === 1 ? "it shares" : "they share"} its folder and can change the same files you do.`
    : `${base}${shared}`;
};

/**
 * Says which threads got less access than the call asked for, so the agent
 * doesn't tell the user they have it. Empty when every thread got what it asked.
 */
export const lowerAccessNote = (
  specs: ReadonlyArray<{ readonly title: string; readonly access: RuntimeMode | undefined }>,
  launches: ReadonlyArray<{ readonly runtimeMode: RuntimeMode }>,
): string => {
  const lowered = specs.flatMap((spec, index) =>
    spec.access !== undefined && launches[index]!.runtimeMode !== spec.access
      ? [`'${spec.title}' runs with ${launches[index]!.runtimeMode}, not ${spec.access}`]
      : [],
  );
  return lowered.length === 0
    ? ""
    : ` ${lowered.join("; ")}: a thread never gets more access than yours. If you tell the user about ${lowered.length === 1 ? "it" : "them"}, say the access ${lowered.length === 1 ? "it" : "they"} actually got.`;
};

/** Whether a thread already works in `checkout`, with its session there too. */
const isInCheckout = (thread: OrchestrationThread, checkout: ChildThreadCheckout) =>
  thread.effectiveCwd === null &&
  (thread.worktreePath === null || checkout.worktreePath === null
    ? thread.worktreePath === checkout.worktreePath
    : areFilesystemPathsEqual(thread.worktreePath, checkout.worktreePath));

interface StartSpec {
  readonly title: string;
  readonly prompt: string;
  readonly agent: ModelSelection | undefined;
  /** A reasoning level the call named, settled with the agent (settleChildReasoning). */
  readonly reasoning: string | undefined;
  readonly runSetup: boolean;
  /** `self` or a thread's id: work in that thread's checkout (resolveCheckout). */
  readonly checkout: string | undefined;
  /** An access level the call asked for; the thread gets the safer of it and the caller's. */
  readonly access: RuntimeMode | undefined;
}

interface StartInput {
  readonly threads: ReadonlyArray<{
    readonly title: string;
    readonly prompt: string;
    readonly agent?:
      | {
          readonly instanceId: string;
          readonly model: string;
          readonly reasoning?: string | undefined;
          readonly options?:
            | ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>
            | undefined;
        }
      | undefined;
    readonly runSetup?: boolean | undefined;
    readonly checkout?: string | undefined;
    readonly access?: RuntimeMode | undefined;
  }>;
  readonly reportBack?: boolean | undefined;
  /** A linked computer's name or environment id: start them there. */
  readonly computer?: string | undefined;
}

const isLaunch = Schema.is(ChildThreadLaunch);

export function makeThreadToolHandlers(deps: ThreadToolDeps) {
  const waitingOnScheduleAnswers: Effect.Effect<ReadonlySet<ThreadId>> =
    deps.scheduleAnswerWaiting ?? Effect.succeed(new Set());
  type Gate =
    | {
        readonly refusal: {
          readonly outcome: "off" | "not_allowed" | "refused";
          readonly detail: string;
        };
      }
    | {
        readonly mode: "ask" | "auto";
        /** False only for a tool that reads chats, which works with agents' threads off too. */
        readonly threadsOn: boolean;
        readonly thread: OrchestrationThread;
      };

  /** Main runtime, setting on, thread still there. */
  const gate = (
    scope: McpInvocationScope,
    tool: RoomToolName,
    verifiedPeerTurn?: TurnId,
  ): Effect.Effect<Gate> =>
    Effect.gen(function* () {
      if (!scope.roomTools.has(tool) || scope.side !== undefined) {
        return { refusal: { outcome: "not_allowed" as const, detail: SIDE_REFUSAL } };
      }
      if (
        (tool === "thread_peer_inbox" ||
          (tool === "thread_peer_send" && verifiedPeerTurn === undefined)) &&
        scope.toolDirectory !== undefined
      ) {
        return {
          refusal: {
            outcome: "not_allowed" as const,
            detail:
              "Peer messaging needs a credential for one session. This provider shares its tool connection across a folder.",
          },
        };
      }
      const mode = yield* deps.threadsMode;
      const threadsOn = mode !== "off";
      if (
        !threadsOn &&
        (deps.chats === undefined || !CHAT_READ_TOOL_NAMES.some((name) => name === tool))
      ) {
        return { refusal: { outcome: "off" as const, detail: THREADS_OFF } };
      }
      const thread = yield* deps.readThread(scope.threadId);
      if (thread === undefined) {
        return { refusal: { outcome: "refused" as const, detail: GONE } };
      }
      // A thread another computer's agent started here never gets these, nor
      // one that moved here until the user here takes it over;
      // its runtime has no thread tools, so
      // this guards a stale credential, and a runtime from before the move.
      if (isLinkFenced(thread)) {
        return {
          refusal: {
            outcome: "not_allowed" as const,
            detail:
              (thread.remoteOrigin ?? null) !== null
                ? REMOTE_ORIGIN_REFUSAL
                : linkFenceRefusal(thread, "thread tools"),
          },
        };
      }
      if (
        tool === "thread_peer_inbox" &&
        (scope.outsideLimit !== undefined || !canReadQuietPeerMessages(thread, scope.participantId))
      ) {
        return {
          refusal: {
            outcome: "not_allowed" as const,
            detail: "Quiet messages are for the receiving thread's own independent session.",
          },
        };
      }
      return { mode: mode === "off" ? ("ask" as const) : mode, threadsOn, thread };
    });

  const from = (scope: McpInvocationScope): RoomAgentRef => ({
    participantId: scope.participantId,
  });

  /** An attached child may not start, message or stop threads: families are one level deep. */
  const depthRefusal = (thread: OrchestrationThread, scope: McpInvocationScope) => ({
    outcome: "not_allowed" as const,
    detail:
      childStartRefusal(thread, { from: from(scope), callerTurnId: NO_TURN, count: 1 })?.detail ??
      "This thread was started by another thread, so it cannot start, message or stop threads itself.",
  });

  const dispatch = (command: Parameters<ThreadToolDeps["engine"]["dispatch"]>[0]) =>
    deps.engine.dispatch(command).pipe(
      Effect.as(undefined),
      Effect.catch((error) => Effect.succeed(dispatchOutcome(error))),
    );

  // ---------------------------------------------------------------------------
  // thread_agents
  // ---------------------------------------------------------------------------

  const threadAgents = (
    scope: McpInvocationScope,
    input: { readonly instanceId?: string | undefined } = {},
  ): Effect.Effect<ThreadAgentsResult> =>
    Effect.gen(function* () {
      const empty = { agents: [], unavailable: [] };
      const gated = yield* gate(scope, "thread_agents");
      if ("refusal" in gated) {
        return { ...gated.refusal, ...empty };
      }
      const { thread, mode } = gated;
      const providers = yield* deps.providers;
      const only = input.instanceId?.trim() || undefined;
      const listedAgents = listThreadAgents(providers, {
        interactionMode: thread.interactionMode,
        only,
      });
      const agents = listedAgents.agents.map(agentForCaller);
      const unavailable = listedAgents.unavailable;
      if (only !== undefined && agents.length === 0 && unavailable.length === 0) {
        return {
          outcome: "refused",
          detail: `No provider "${only}" is turned on here. Call thread_agents without an instanceId to see the ones that are.`,
          ...empty,
        } satisfies ThreadAgentsResult;
      }
      const yours = callerModelSelection(thread, scope.participantId);
      // The room's other agents, so the caller can pick a model the user
      // already set up here, at the reasoning they chose for it.
      const room = roomAgentEntries(thread, modelLabel(thread.modelSelection, providers)).filter(
        (entry) => entry.present && entry.participantId !== scope.participantId,
      );
      // Outside work never reaches past this computer (outsideToolLimit.ts).
      const computers =
        deps.links === undefined || only !== undefined || scope.outsideLimit !== undefined
          ? []
          : yield* deps.links.computers;
      return {
        outcome: "ok",
        approval: mode,
        yours: shownModel(yours),
        ...(room.length > 0
          ? {
              room: room.map((entry) => ({
                name: entry.name,
                ...shownModel(entry.modelSelection),
              })),
            }
          : {}),
        agents,
        unavailable,
        ...(computers.length > 0
          ? {
              computers: computers.map((computer) => ({
                name: computer.label,
                environmentId: computer.environmentId,
                reachable: computer.reachable,
                agents: (computer.descriptor?.agents ?? []).map(agentForCaller),
              })),
            }
          : only === undefined && deps.links !== undefined && scope.outsideLimit === undefined
            ? {
                computersNote: `No other computer is linked to this one. The user links one in ${placeMarkdownLink("fleet")}, with + at the top of its Computers list.`,
              }
            : {}),
      } satisfies ThreadAgentsResult;
    });

  // ---------------------------------------------------------------------------
  // thread_start
  // ---------------------------------------------------------------------------

  /** A failed git read, as the call's answer. */
  const gitUnreadable = (detail: string) => ({
    refused: `Couldn't read this project's git state, so no worktrees could be made: ${detail.slice(0, 300)}`,
  });

  /**
   * Where the children work: in a git project, their own worktrees off the
   * caller's current commit, resolved now; otherwise the project folder,
   * shared with the caller unless it is a general chat (each of those gets a
   * scratch folder of its own).
   */
  const resolveWorkspace = (
    thread: OrchestrationThread,
  ): Effect.Effect<
    | { readonly workspace: ChildThreadWorkspace; readonly sharedFolder: boolean }
    | { readonly refused: string }
  > =>
    Effect.gen(function* () {
      const project = yield* deps.readProject(thread.projectId);
      if (project === undefined) {
        return { refused: "This thread's project is gone." };
      }
      // General chats each get their own scratch folder already.
      if (project.kind === "general-chat") {
        return { workspace: { kind: "project_folder" as const }, sharedFolder: false };
      }
      const projectCwd = project.workspaceRoot;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        deps.git
          .execute({
            operation: "ThreadTools.resolveWorkspace",
            cwd,
            args,
            allowNonZeroExit: true,
            timeoutMs: GIT_TIMEOUT_MS,
            maxOutputBytes: 16_384,
          })
          .pipe(Effect.result);
      const repository = yield* git(projectCwd, ["rev-parse", "--is-inside-work-tree"]);
      if (repository._tag === "Failure") {
        return gitUnreadable(repository.failure.detail);
      }
      if (repository.success.exitCode !== 0 || repository.success.stdout.trim() !== "true") {
        return repository.success.exitCode === 0 ||
          /not a git repository/i.test(repository.success.stderr)
          ? { workspace: { kind: "project_folder" as const }, sharedFolder: true }
          : gitUnreadable(repository.success.stderr.trim());
      }
      const checkout = roomCheckoutCwd(thread, projectCwd) ?? projectCwd;
      const head = yield* git(checkout, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
      if (head._tag === "Failure") {
        return gitUnreadable(head.failure.detail);
      }
      const commit = head.success.stdout.trim();
      if (head.success.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(commit)) {
        return {
          refused:
            "Your checkout has no commit yet, so threads can't get worktrees of their own. Commit first, or do the work here.",
        };
      }
      if (checkout !== projectCwd) {
        const known = yield* git(projectCwd, [
          "rev-parse",
          "--verify",
          "--quiet",
          `${commit}^{commit}`,
        ]);
        if (known._tag === "Failure") {
          return gitUnreadable(known.failure.detail);
        }
        if (known.success.exitCode !== 0) {
          return {
            refused:
              "Your checkout is not part of this project's repository, so threads can't branch off it.",
          };
        }
      }
      return {
        workspace: { kind: "worktree" as const, projectCwd, baseRef: commit },
        sharedFolder: false,
      };
    });

  /**
   * The checkout a `checkout` names,
   * resolved to a folder now: the caller's own, or that of a
   * thread it started, which must not be working. The folder and its branch
   * are read from git here and saved with the request, so an approval or a
   * restart later puts the thread in the same place. `mover` is the thread
   * that would move there (thread_send); a start has none.
   */
  const resolveCheckout = (
    caller: OrchestrationThread,
    reference: string,
    mover?: ThreadId,
  ): Effect.Effect<{ readonly checkout: ChildThreadCheckout } | { readonly refused: string }> =>
    Effect.gen(function* () {
      if (!(yield* deps.shareWorktrees)) {
        return { refused: CHECKOUT_OFF };
      }
      const project = yield* deps.readProject(caller.projectId);
      if (project === undefined) {
        return { refused: "This thread's project is gone." };
      }
      if (project.kind === "general-chat") {
        return { refused: "A general chat has no checkout to share." };
      }
      const wanted = reference.trim();
      let owner = caller;
      if (wanted.toLowerCase() !== "self") {
        const ownerId = ThreadId.make(wanted);
        if (remoteChildOf(caller.childRequests, ownerId) !== undefined) {
          return {
            refused:
              "That thread is on another computer, and a checkout is only shared on the computer it is on.",
          };
        }
        if (wanted.length > 0 && pendingChildRequest(caller, ownerId) !== undefined) {
          return { refused: STILL_SETTING_UP };
        }
        const found = wanted.length > 0 ? yield* deps.readThread(ownerId) : undefined;
        if (
          found === undefined ||
          found.parentThreadId !== caller.id ||
          found.projectId !== caller.projectId
        ) {
          return { refused: CHECKOUT_REFERENCE };
        }
        if (found.id === mover) {
          return {
            refused:
              "`checkout` names another thread's checkout to move into, never the thread's own. Leave it out.",
          };
        }
        if (childHasLiveWork(found)) {
          return {
            refused: `'${found.title}' is still working in its checkout. Wait for it to finish, then try again.`,
          };
        }
        owner = found;
      }
      // Its files are being packed for another computer, or went there.
      if ((owner.move ?? null) !== null) {
        return {
          refused: `${owner === caller ? "This thread" : `'${owner.title}'`} is moving to another computer, so its checkout here can't be shared.`,
        };
      }
      const projectCwd = project.workspaceRoot;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        deps.git
          .execute({
            operation: "ThreadTools.resolveCheckout",
            cwd,
            args,
            allowNonZeroExit: true,
            timeoutMs: GIT_TIMEOUT_MS,
            maxOutputBytes: 16_384,
          })
          .pipe(
            Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)),
            Effect.orElseSucceed(() => null),
          );
      const commonDir = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
      const repository = yield* git(projectCwd, commonDir);
      if (repository === null) {
        return {
          refused:
            "This project has no git repository to read, so its threads share its folder already. Leave `checkout` out.",
        };
      }
      const whose = owner === caller ? "Your" : `'${owner.title}'s`;
      const folder = roomCheckoutCwd(owner, projectCwd) ?? projectCwd;
      const inProjectFolder = areFilesystemPathsEqual(folder, projectCwd);
      const [folderRepository, topLevel] = inProjectFolder
        ? [repository, projectCwd]
        : yield* Effect.all([
            git(folder, commonDir),
            git(folder, ["rev-parse", "--show-toplevel"]),
          ]);
      if (folderRepository === null || topLevel === null) {
        return {
          refused: `${whose} checkout (${folder}) is gone or is no longer a git checkout, so no thread can work there.`,
        };
      }
      if (!areFilesystemPathsEqual(folderRepository, repository)) {
        return {
          refused: `${whose} checkout is not part of this project's repository, so it can't be shared.`,
        };
      }
      // The folder as the owner records it, so both threads name it alike;
      // where its session moved somewhere else, that checkout's root.
      const worktreePath = inProjectFolder
        ? null
        : owner.effectiveCwd === null && owner.worktreePath !== null
          ? owner.worktreePath
          : topLevel;
      const branch = yield* git(folder, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      return {
        checkout: {
          threadId: owner.id,
          title: owner.title,
          worktreePath:
            worktreePath !== null && areFilesystemPathsEqual(worktreePath, projectCwd)
              ? null
              : worktreePath,
          branch: branch !== null && branch.length > 0 ? branch : null,
        },
      };
    });

  interface StartIds {
    readonly batchId: ChildRequestBatchId;
    readonly children: ReadonlyArray<{
      readonly requestId: ChildRequestId;
      readonly childThreadId: ThreadId;
      readonly childMessageId: MessageId;
    }>;
  }

  const startIds = (key: string, count: number): StartIds => ({
    batchId: ChildRequestBatchId.make(derivedUuid(key, "batch")),
    children: Array.from({ length: count }, (_, index) => ({
      requestId: ChildRequestId.make(derivedUuid(key, "request", String(index))),
      childThreadId: ThreadId.make(derivedUuid(key, "thread", String(index))),
      childMessageId: MessageId.make(derivedUuid(key, "message", String(index))),
    })),
  });

  /**
   * What an earlier identical call already did, if anything: its requests
   * still open, or its threads already made.
   */
  const earlierStart = (
    thread: OrchestrationThread,
    ids: StartIds,
    providers: ReadonlyArray<ServerProvider>,
    reportBack: boolean,
  ): Effect.Effect<ThreadStartResult | undefined> =>
    Effect.gen(function* () {
      const requestIds = new Set<string>(ids.children.map((child) => child.requestId));
      const open = thread.childRequests.open.filter(
        (request) => request.kind === "start" && requestIds.has(request.requestId),
      );
      if (open.length > 0) {
        const outcome = open.some((request) => request.status === "awaiting_user")
          ? ("asked_user" as const)
          : ("started" as const);
        const sharedFolder = open.some(
          (request) =>
            request.launch?.workspace.kind === "project_folder" &&
            request.launch.checkout === undefined,
        );
        return {
          outcome,
          detail: startedDetail({
            outcome,
            count: open.length,
            reportBack,
            sharedFolder,
            inCheckouts: open.filter((request) => request.launch?.checkout !== undefined).length,
          }),
          threads: open.map((request) => ({
            threadId: request.childThreadId,
            title: request.launch?.title ?? request.childThreadId,
            model:
              request.launch !== undefined
                ? modelLabel(request.launch.modelSelection, providers)
                : "",
            ...(request.launch !== undefined ? withReasoningOf(request.launch.modelSelection) : {}),
            workspace:
              request.launch?.checkout !== undefined
                ? ("checkout" as const)
                : (request.launch?.workspace.kind ?? "worktree"),
            ...(request.launch !== undefined ? { access: request.launch.runtimeMode } : {}),
          })),
        } satisfies ThreadStartResult;
      }
      const made = (yield* Effect.forEach(ids.children, (child) =>
        deps.readThreadShell(child.childThreadId),
      )).filter((shell): shell is OrchestrationThreadShell => shell !== undefined);
      if (made.length === 0) {
        return undefined;
      }
      return {
        outcome: "started",
        detail: startedDetail({
          outcome: "started",
          count: made.length,
          reportBack,
          sharedFolder: false,
        }),
        threads: made.map((shell) => ({
          threadId: shell.id,
          title: shell.title,
          model: modelLabel(shell.modelSelection, providers),
          ...withReasoningOf(shell.modelSelection),
          workspace:
            (shell.worktreeOrigin ?? null) !== null
              ? "checkout"
              : shell.worktreePath !== null
                ? "worktree"
                : "project_folder",
          access: shell.runtimeMode,
        })),
      } satisfies ThreadStartResult;
    });

  const threadStart = (
    scope: McpInvocationScope,
    input: StartInput,
  ): Effect.Effect<ThreadStartResult> =>
    Effect.gen(function* () {
      const gated = yield* gate(scope, "thread_start");
      if ("refusal" in gated) {
        return gated.refusal satisfies ThreadStartResult;
      }
      const { thread } = gated;
      if (isAttachedChild(thread)) {
        return depthRefusal(thread, scope) satisfies ThreadStartResult;
      }
      const reportBack = input.reportBack ?? true;
      if (input.threads.length < 1 || input.threads.length > CHILD_THREADS_PER_CALL) {
        return {
          outcome: "refused",
          detail: `Start between 1 and ${CHILD_THREADS_PER_CALL} threads at a time.`,
        } satisfies ThreadStartResult;
      }
      const specs: StartSpec[] = [];
      for (const entry of input.threads) {
        const title = entry.title
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, THREAD_TITLE_CHAR_LIMIT)
          .trim();
        const prompt = entry.prompt.trim();
        if (title.length === 0 || prompt.length === 0) {
          return {
            outcome: "refused",
            detail: "Give every thread a title and a prompt.",
          } satisfies ThreadStartResult;
        }
        if (prompt.length > THREAD_PROMPT_CHAR_LIMIT) {
          return {
            outcome: "refused",
            detail: `Keep each prompt under ${THREAD_PROMPT_CHAR_LIMIT.toLocaleString("en-US")} characters.`,
          } satisfies ThreadStartResult;
        }
        const agent =
          entry.agent !== undefined ? requestedAgent(entry.agent, "thread_agents") : undefined;
        if (agent !== undefined && "refused" in agent) {
          return {
            outcome: "unavailable_agent",
            detail: agent.refused,
          } satisfies ThreadStartResult;
        }
        const reasoning = entry.agent?.reasoning?.trim() || undefined;
        const checkout = entry.checkout?.trim() || undefined;
        specs.push({
          title,
          prompt,
          agent,
          reasoning,
          // An existing checkout was set up by the thread it belongs to.
          runSetup: checkout === undefined && (entry.runSetup ?? true),
          checkout,
          access: entry.access,
        });
      }
      const callerTurnId = thread.session?.activeTurnId ?? null;
      if (callerTurnId === null) {
        return {
          outcome: "refused",
          detail: "Threads can only be started during your own turn.",
        } satisfies ThreadStartResult;
      }
      const computerName = input.computer?.trim() || undefined;
      const key = [
        scope.threadId,
        scope.participantId ?? "primary",
        callerTurnId,
        "thread_start",
        JSON.stringify({
          reportBack,
          threads: specs,
          ...(computerName !== undefined ? { computer: computerName } : {}),
        }),
      ].join("\u0000");
      if (computerName !== undefined) {
        if (specs.some((spec) => spec.checkout !== undefined)) {
          return {
            outcome: "refused",
            detail:
              "`checkout` names a checkout on this computer, so it can't go with `computer`. Leave one of them out.",
          } satisfies ThreadStartResult;
        }
        return yield* remoteStart({
          scope,
          thread,
          specs,
          reportBack,
          callerTurnId,
          key,
          computerName,
        });
      }
      const ids = startIds(key, specs.length);

      return yield* deps.requests.join(key, () =>
        Effect.gen(function* () {
          const providers = yield* deps.providers;
          // Read again inside the request: an identical call that finished
          // before this one joined has left its requests or threads behind.
          const current = (yield* deps.readThread(scope.threadId)) ?? thread;
          const earlier = yield* earlierStart(current, ids, providers, reportBack);
          if (earlier !== undefined) {
            return earlier;
          }
          const refusal = childStartRefusal(current, {
            from: from(scope),
            callerTurnId,
            count: specs.length,
          });
          if (refusal !== null) {
            return ruleOutcome(refusal) satisfies ThreadStartResult;
          }
          const interactionMode: ProviderInteractionMode = current.interactionMode;
          const callerModel = callerModelSelection(current, scope.participantId);
          const sources = reasoningSources(
            current,
            scope.participantId,
            providers,
            yield* deps.userDefaultModel,
          );
          const selections: ModelSelection[] = [];
          for (const spec of specs) {
            const selection = spec.agent ?? callerModel;
            const modelRefusal = childModelRefusal({
              selection,
              providers,
              interactionMode,
              knownModel: spec.agent !== undefined,
            });
            if (modelRefusal !== null) {
              return {
                outcome: "unavailable_agent",
                detail:
                  spec.agent === undefined
                    ? `Threads use your own model unless you pick one, and ${modelRefusal.charAt(0).toLowerCase()}${modelRefusal.slice(1)}`
                    : modelRefusal,
              } satisfies ThreadStartResult;
            }
            // Your own model, unnamed, keeps your reasoning as it is.
            if (spec.agent === undefined && spec.reasoning === undefined) {
              selections.push(selection);
              continue;
            }
            const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
            const settled = settleChildReasoning({
              selection,
              reasoning: spec.reasoning,
              driver: provider?.driver,
              setting: providerModelReasoning(provider, selection.model),
              sources,
              name: modelLabel(selection, providers),
            });
            if ("refused" in settled) {
              return { outcome: "refused", detail: settled.refused } satisfies ThreadStartResult;
            }
            selections.push(settled);
          }
          // Each existing checkout is resolved once, however many threads name it.
          const checkouts = new Map<string, ChildThreadCheckout>();
          for (const spec of specs) {
            if (spec.checkout === undefined || checkouts.has(spec.checkout)) continue;
            const resolved = yield* resolveCheckout(current, spec.checkout);
            if ("refused" in resolved) {
              return { outcome: "refused", detail: resolved.refused } satisfies ThreadStartResult;
            }
            checkouts.set(spec.checkout, resolved.checkout);
          }
          // The rest get worktrees of their own (or the folder of a project without git).
          const placement = specs.some((spec) => spec.checkout === undefined)
            ? yield* resolveWorkspace(current)
            : undefined;
          if (placement !== undefined && "refused" in placement) {
            return { outcome: "refused", detail: placement.refused } satisfies ThreadStartResult;
          }
          const sharedFolder = placement?.sharedFolder ?? false;
          const launches = specs.map((spec, index): ChildThreadLaunch => {
            const checkout = spec.checkout === undefined ? undefined : checkouts.get(spec.checkout);
            return {
              title: spec.title,
              prompt: spec.prompt,
              modelSelection: selections[index]!,
              runtimeMode: launchAccess(spec, current),
              interactionMode,
              reportBack,
              runSetup: spec.runSetup,
              workspace:
                checkout !== undefined || placement === undefined
                  ? { kind: "project_folder" }
                  : placement.workspace,
              ...(checkout !== undefined ? { checkout } : {}),
            };
          });
          if (!launches.every(isLaunch)) {
            return {
              outcome: "refused",
              detail:
                "Those threads could not be described in full. Check each title, prompt and agent.",
            } satisfies ThreadStartResult;
          }
          // The setting may have changed while git was read.
          const mode = yield* deps.threadsMode;
          if (mode === "off") {
            return { outcome: "off", detail: THREADS_OFF } satisfies ThreadStartResult;
          }
          const rejected = yield* dispatch({
            type: "thread.child.start",
            commandId: childRequestCommandId(ids.batchId, "start"),
            threadId: scope.threadId,
            batchId: ids.batchId,
            from: from(scope),
            callerTurnId,
            mode,
            children: ids.children.map((child, index) => ({ ...child, launch: launches[index]! })),
            createdAt: yield* nowIso,
          });
          if (rejected !== undefined) {
            return rejected satisfies ThreadStartResult;
          }
          const outcome = mode === "auto" ? ("started" as const) : ("asked_user" as const);
          return {
            outcome,
            detail: `${startedDetail({
              outcome,
              count: launches.length,
              reportBack,
              sharedFolder,
              inCheckouts: launches.filter((launch) => launch.checkout !== undefined).length,
            })}${lowerAccessNote(specs, launches)}`,
            threads: ids.children.map((child, index) => ({
              threadId: child.childThreadId,
              title: launches[index]!.title,
              model: modelLabel(launches[index]!.modelSelection, providers),
              ...withReasoningOf(launches[index]!.modelSelection),
              workspace:
                launches[index]!.checkout !== undefined
                  ? ("checkout" as const)
                  : launches[index]!.workspace.kind,
              access: launches[index]!.runtimeMode,
            })),
          } satisfies ThreadStartResult;
        }),
      );
    });

  // ---------------------------------------------------------------------------
  // thread_start on a linked computer
  // ---------------------------------------------------------------------------

  /**
   * The linked computer an agent named, by id or name, or why it can't be
   * used. Computers choose their own ids and names, so one could take
   * another's id or name as its own: a computer is picked only when it is the
   * one computer whose id or name matches. Anything else is refused, never
   * guessed, so work can't be sent to a computer the agent didn't mean.
   */
  const resolveComputer = (name: string) =>
    Effect.gen(function* () {
      const computers = deps.links === undefined ? [] : yield* deps.links.computers;
      const wanted = name.toLowerCase();
      const matches = computers.filter(
        (entry) => entry.environmentId === name || entry.label.toLowerCase() === wanted,
      );
      if (matches.length === 1) return { computer: matches[0]! };
      if (matches.length > 1) {
        return {
          refused: `"${name}" matches more than one linked computer (${matches.map((entry) => `${entry.label}, id ${entry.environmentId}`).join("; ")}), so nothing was started or moved. Ask the user which one they mean.`,
        };
      }
      return {
        refused:
          computers.length === 0
            ? `This computer isn't linked to any other, so threads can only start here. The user links computers in ${placeMarkdownLink("fleet")}, with + at the top of its Computers list.`
            : `No linked computer is called "${name}". Linked computers: ${computers.map((entry) => entry.label).join(", ")}.`,
      };
    });

  /**
   * Whether the caller's branch is pushed: then the other computer can fetch
   * it and start from the same commit. Returns the branch name there, or null.
   */
  const pushedBranch = (checkout: string) =>
    Effect.gen(function* () {
      const run = (args: ReadonlyArray<string>) =>
        deps.git
          .execute({
            operation: "ThreadTools.pushedBranch",
            cwd: checkout,
            args,
            allowNonZeroExit: true,
            timeoutMs: GIT_TIMEOUT_MS,
            maxOutputBytes: 16_384,
          })
          .pipe(
            Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)),
            Effect.orElseSucceed(() => null),
          );
      const upstream = yield* run(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
      if (upstream === null || !upstream.includes("/")) return null;
      const ahead = yield* run(["rev-list", "--count", "@{u}..HEAD"]);
      if (ahead !== "0") return null;
      return upstream.slice(upstream.indexOf("/") + 1);
    });

  /**
   * The agent a thread there runs on: the one named (its instance id there),
   * or that computer's agent of the caller's own kind, its default, or its
   * first. The caller's own instance id means nothing there and is never sent.
   * Its reasoning is settled after (settleChildReasoning).
   */
  const remoteAgent = (
    descriptor: PeerDescriptor,
    spec: StartSpec,
    caller: { readonly driver: string | undefined; readonly model: string },
  ):
    | { readonly selection: ModelSelection; readonly agent: PeerAgent }
    | { readonly refused: string } => {
    if (spec.agent !== undefined) {
      const agent = descriptor.agents.find((entry) => entry.instanceId === spec.agent!.instanceId);
      if (agent === undefined) {
        return {
          refused: `${descriptor.label} has no agent "${spec.agent.instanceId}". thread_agents lists its agents under computers.`,
        };
      }
      return { selection: spec.agent, agent };
    }
    const sameKind =
      caller.driver === undefined
        ? undefined
        : descriptor.agents.find((entry) => entry.driver === caller.driver);
    const fallback =
      descriptor.defaultAgent !== null &&
      descriptor.agents.some((entry) => entry.instanceId === descriptor.defaultAgent!.instanceId)
        ? descriptor.defaultAgent
        : undefined;
    const agent =
      sameKind ??
      descriptor.agents.find((entry) => entry.instanceId === fallback?.instanceId) ??
      descriptor.agents[0];
    if (agent === undefined) {
      return { refused: `${descriptor.label} has no agent ready to take a thread.` };
    }
    const model =
      agent.models.find((entry) => entry.model === caller.model)?.model ??
      (fallback?.instanceId === agent.instanceId ? fallback.model : undefined) ??
      agent.models[0]?.model;
    if (model === undefined) {
      return { refused: `${descriptor.label}'s ${agent.name} has no model to run on.` };
    }
    return { selection: { instanceId: ProviderInstanceId.make(agent.instanceId), model }, agent };
  };

  const remoteStart = (input: {
    readonly scope: McpInvocationScope;
    readonly thread: OrchestrationThread;
    readonly specs: ReadonlyArray<StartSpec>;
    readonly reportBack: boolean;
    readonly callerTurnId: TurnId;
    readonly key: string;
    readonly computerName: string;
  }): Effect.Effect<ThreadStartResult> =>
    Effect.gen(function* () {
      const { scope, specs, reportBack, callerTurnId, key } = input;
      if (deps.links === undefined) {
        return {
          outcome: "refused",
          detail: "This computer can't link to other computers.",
        } satisfies ThreadStartResult;
      }
      const links = deps.links;
      const resolved = yield* resolveComputer(input.computerName);
      if ("refused" in resolved) {
        return { outcome: "refused", detail: resolved.refused } satisfies ThreadStartResult;
      }
      const { computer } = resolved;
      const batchId = ChildRequestBatchId.make(derivedUuid(key, "batch"));
      const children = specs.map((_, index) => {
        const requestId = ChildRequestId.make(derivedUuid(key, "request", String(index)));
        return {
          requestId,
          childThreadId: linkThreadId(computer.deviceId, requestId),
          childMessageId: linkMessageId(computer.deviceId, requestId),
        };
      });
      return yield* deps.requests.join(key, () =>
        Effect.gen(function* () {
          const current = (yield* deps.readThread(scope.threadId)) ?? input.thread;
          const requestIds = new Set<string>(children.map((child) => child.requestId));
          const earlier = current.childRequests.open.filter(
            (request) => request.kind === "start" && requestIds.has(request.requestId),
          );
          if (earlier.length > 0) {
            const outcome = earlier.some((request) => request.status === "awaiting_user")
              ? ("asked_user" as const)
              : ("started" as const);
            return {
              outcome,
              detail: startedDetail({
                outcome,
                count: earlier.length,
                reportBack,
                sharedFolder: false,
              }),
              threads: earlier.map((request) => ({
                threadId: request.childThreadId,
                title: request.launch?.title ?? request.childThreadId,
                model: request.launch?.modelSelection.model ?? "",
                ...(request.launch !== undefined
                  ? withReasoningOf(request.launch.modelSelection)
                  : {}),
                workspace: "remote" as const,
                computer: computer.label,
              })),
            } satisfies ThreadStartResult;
          }
          const refusal = childStartRefusal(current, {
            from: from(scope),
            callerTurnId,
            count: specs.length,
          });
          if (refusal !== null) {
            return ruleOutcome(refusal) satisfies ThreadStartResult;
          }
          const descriptor = yield* links.describe(computer.environmentId);
          if ("unavailable" in descriptor) {
            return {
              outcome: "refused",
              detail: `${computer.label} can't be reached right now: ${descriptor.unavailable}`,
            } satisfies ThreadStartResult;
          }
          if (descriptor.access === "off") {
            return {
              outcome: "refused",
              detail: `${descriptor.label} doesn't take work from this computer (its link is set to off there).`,
            } satisfies ThreadStartResult;
          }
          const project = yield* deps.readProject(current.projectId);
          if (project === undefined || project.kind === "general-chat") {
            return {
              outcome: "refused",
              detail: "Only a project's threads can start threads on another computer.",
            } satisfies ThreadStartResult;
          }
          const place = yield* links.projectPlace(project.workspaceRoot);
          if (place === null) {
            return {
              outcome: "refused",
              detail:
                "This project has no git remote, so another computer can't find its copy of it.",
            } satisfies ThreadStartResult;
          }
          const projectKey = place.canonicalKey;
          if (
            !descriptor.projects.some(
              (entry) =>
                entry.canonicalKey === projectKey &&
                (entry.subdirectory === undefined || entry.subdirectory === place.subdirectory),
            )
          ) {
            return {
              outcome: "refused",
              detail: `${descriptor.label} doesn't have this project. The user can set it up there from the project's menu.`,
            } satisfies ThreadStartResult;
          }
          const providers = yield* deps.providers;
          const callerModel = callerModelSelection(current, scope.participantId);
          const callerDriver = providers.find(
            (provider) => provider.instanceId === callerModel.instanceId,
          )?.driver;
          // Matched by kind of agent and model, so a model in this room
          // runs there at the reasoning the user set for it here.
          const sources = reasoningSources(
            current,
            scope.participantId,
            providers,
            yield* deps.userDefaultModel,
          );
          const selections: ModelSelection[] = [];
          for (const spec of specs) {
            const picked = remoteAgent(descriptor, spec, {
              driver: callerDriver,
              model: callerModel.model,
            });
            if ("refused" in picked) {
              return {
                outcome: "unavailable_agent",
                detail: picked.refused,
              } satisfies ThreadStartResult;
            }
            const { selection, agent } = picked;
            const settled = settleChildReasoning({
              selection,
              reasoning: spec.reasoning,
              driver: agent.driver,
              setting: remoteModelReasoning(agent, selection.model, providers),
              sources,
              name: `${descriptor.label}'s ${agent.models.find((entry) => entry.model === selection.model)?.name ?? selection.model}`,
            });
            if ("refused" in settled) {
              return { outcome: "refused", detail: settled.refused } satisfies ThreadStartResult;
            }
            selections.push(settled);
          }
          const checkout = roomCheckoutCwd(current, project.workspaceRoot) ?? project.workspaceRoot;
          const branch = yield* pushedBranch(checkout);
          const workspace: ChildThreadWorkspace = {
            kind: "remote",
            projectKey,
            projectSubdirectory: place.subdirectory,
            checkout: "worktree",
            ...(branch !== null ? { branch } : {}),
          };
          const launches = specs.map((spec, index): ChildThreadLaunch => ({
            title: spec.title,
            prompt: spec.prompt,
            modelSelection: selections[index]!,
            runtimeMode: launchAccess(spec, current),
            interactionMode: current.interactionMode,
            reportBack,
            runSetup: spec.runSetup,
            workspace,
            target: { environmentId: computer.environmentId, label: descriptor.label },
          }));
          if (!launches.every(isLaunch)) {
            return {
              outcome: "refused",
              detail:
                "Those threads could not be described in full. Check each title, prompt and agent.",
            } satisfies ThreadStartResult;
          }
          const mode = yield* deps.threadsMode;
          if (mode === "off") {
            return { outcome: "off", detail: THREADS_OFF } satisfies ThreadStartResult;
          }
          const rejected = yield* dispatch({
            type: "thread.child.start",
            commandId: childRequestCommandId(batchId, "start"),
            threadId: scope.threadId,
            batchId,
            from: from(scope),
            callerTurnId,
            mode,
            children: children.map((child, index) => ({ ...child, launch: launches[index]! })),
            createdAt: yield* nowIso,
          });
          if (rejected !== undefined) {
            return rejected satisfies ThreadStartResult;
          }
          const outcome = mode === "auto" ? ("started" as const) : ("asked_user" as const);
          const where =
            branch !== null
              ? ` On ${descriptor.label} ${launches.length === 1 ? "it starts" : "they start"} from your pushed branch ${branch}.`
              : ` On ${descriptor.label} ${launches.length === 1 ? "it starts" : "they start"} from its default branch: your unpushed changes are not there.`;
          const asks =
            descriptor.access === "ask"
              ? ` ${descriptor.label} asks its user before starting ${launches.length === 1 ? "it" : "them"}.`
              : "";
          return {
            outcome,
            detail: `${startedDetail({ outcome, count: launches.length, reportBack, sharedFolder: false })}${where}${asks}`,
            threads: children.map((child, index) => ({
              threadId: child.childThreadId,
              title: launches[index]!.title,
              model: selections[index]!.model,
              ...withReasoningOf(selections[index]!),
              workspace: "remote" as const,
              computer: descriptor.label,
            })),
          } satisfies ThreadStartResult;
        }),
      );
    });

  // ---------------------------------------------------------------------------
  // thread_list
  // ---------------------------------------------------------------------------

  const threadList = (
    scope: McpInvocationScope,
    input: { readonly scope?: "mine" | "project" | undefined },
  ): Effect.Effect<ThreadListResult> =>
    Effect.gen(function* () {
      const gated = yield* gate(scope, "thread_list");
      if ("refusal" in gated) {
        return { ...gated.refusal, threads: [] } satisfies ThreadListResult;
      }
      const { thread } = gated;
      const [shells, providers] = yield* Effect.all([
        deps.listProjectThreads(thread.projectId),
        deps.providers,
      ]);
      const titles = new Map<string, string>(shells.map((shell) => [shell.id, shell.title]));
      const listed =
        (input.scope ?? "mine") === "mine"
          ? shells
              .filter((shell) => shell.parentThreadId === thread.id)
              .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))
          : shells
              .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
              .slice(0, THREAD_LIST_PROJECT_LIMIT);
      // Threads it started on linked computers, as last heard from them;
      // none while outside work limits it (outsideToolLimit.ts).
      const remote =
        (input.scope ?? "mine") === "mine" && scope.outsideLimit === undefined
          ? (thread.childRequests.remoteChildren ?? []).map((child): ThreadSummary => ({
              threadId: child.threadId,
              title: child.title,
              status: remoteStatusWord(child.cachedStatus),
              branch: null,
              model: "",
              attached: true,
              startedBy: "you",
              computer: remoteLabel(thread, child.environmentId),
            }))
          : [];
      // Threads it started here that are still being set up: no thread yet.
      const listedIds = new Set<string>(listed.map((shell) => shell.id));
      const settingUp =
        (input.scope ?? "mine") === "mine"
          ? thread.childRequests.open.flatMap((request): ThreadSummary[] =>
              pendingChildRequest(thread, request.childThreadId) === request &&
              !listedIds.has(request.childThreadId) &&
              request.launch !== undefined
                ? [
                    {
                      threadId: request.childThreadId,
                      title: request.launch.title,
                      status: "working",
                      branch: null,
                      model: modelLabel(request.launch.modelSelection, providers),
                      attached: request.launch.reportBack,
                      startedBy: "you",
                    },
                  ]
                : [],
            )
          : [];
      const scheduleAnswerWaiting = yield* waitingOnScheduleAnswers;
      // Which thread leads the project, and what each listed thread's pull
      // requests are as already known here.
      const project = yield* deps.readProject(thread.projectId);
      const repositoryKey = project?.repositoryIdentity?.canonicalKey ?? null;
      type KnownPullRequest = NonNullable<ThreadSummary["pullRequests"]>[number];
      const pullRequestsOf = (
        shell: OrchestrationThreadShell,
      ): Effect.Effect<ReadonlyArray<KnownPullRequest>> =>
        (deps.knownPullRequests === undefined
          ? Effect.succeed([])
          : deps.knownPullRequests({
              repositoryKey,
              branch: shell.branch,
              urls: shell.linkedPullRequests.map((linked) => linked.url),
            })
        ).pipe(
          Effect.map((known) => {
            const linkDedupKey = (url: string): string => {
              const urlHost = canonicalHostFromUrl(url);
              const parsed = parseChangeRequestUrl(
                url,
                urlHost !== null ? { allowedHosts: new Set([urlHost]) } : undefined,
              );
              if (parsed !== null) {
                const key = pullRequestIdentityKey({
                  url,
                  host: parsed.host,
                  repository: parsed.repository,
                  number: parsed.number,
                });
                if (key !== null) {
                  return key;
                }
              }
              return url.trim().replace(/\/+$/u, "").toLowerCase();
            };
            const byKey = new Map<string, KnownPullRequest>(
              known.map((entry) => [
                linkDedupKey(entry.url),
                { number: entry.number, url: entry.url, state: entry.state },
              ]),
            );
            // One its agent opened that nobody has read yet: no state to say.
            for (const linked of shell.linkedPullRequests) {
              const key = linkDedupKey(linked.url);
              if (!byKey.has(key)) {
                byKey.set(key, { number: linked.number, url: linked.url });
              }
            }
            return [...byKey.values()];
          }),
        );
      const summaries = yield* Effect.forEach(listed, (shell) =>
        pullRequestsOf(shell).pipe(
          Effect.map((pullRequests): ThreadSummary =>
            summarizeThread(shell, {
              caller: thread,
              providers,
              titleOf: (threadId) => titles.get(threadId),
              scheduleAnswerWaiting,
              leadThreadId: project?.leadThreadId ?? null,
              pullRequests,
            }),
          ),
        ),
      );
      return {
        outcome: "ok",
        threads: [...summaries, ...settingUp, ...remote],
      } satisfies ThreadListResult;
    });

  // ---------------------------------------------------------------------------
  // thread_search
  // ---------------------------------------------------------------------------

  /**
   * Whether a call could come from another chat than its caller. OpenCode keeps
   * one tool connection for a whole folder, so there it could be any chat in
   * it: none may read while one of them is behind the fence.
   */
  const connectionShared = (
    scope: McpInvocationScope,
    thread: OrchestrationThread,
  ): Effect.Effect<
    boolean | { readonly refusal: { readonly outcome: "not_allowed"; readonly detail: string } }
  > =>
    Effect.gen(function* () {
      if (scope.toolDirectory === undefined) return false;
      const others = new Set(
        (yield* mcpSessionRegistry.sharingDirectory(scope.toolDirectory)).flatMap((entry) =>
          entry.sessionKey === scope.sessionKey ? [] : [entry.threadId],
        ),
      );
      const neighbors = yield* Effect.forEach(
        [...others].filter((threadId) => threadId !== thread.id),
        deps.readThreadShell,
      );
      // One that can't be read counts as fenced.
      return neighbors.some((neighbor) => neighbor === undefined || isLinkFenced(neighbor))
        ? { refusal: { outcome: "not_allowed" as const, detail: FENCED_NEIGHBOR } }
        : others.size > 0;
    });

  /** The caller, as the computers it wants to read chats on know it. */
  const chatReader = (
    scope: McpInvocationScope,
    thread: OrchestrationThread,
    shared: boolean,
  ): Effect.Effect<ChatReader> =>
    Effect.map(deps.providers, (providers) => ({
      asker: {
        ...chatReadAsker(thread, scope.participantId, providers),
        ...(shared ? { shared: true as const } : {}),
      },
      link: null,
      here: { projectId: thread.projectId, limit: scope.outsideLimit ?? null },
    }));

  const threadSearch = (
    scope: McpInvocationScope,
    input: {
      readonly query?: string | undefined;
      readonly computer?: string | undefined;
      readonly project?: string | undefined;
      readonly since?: string | undefined;
      readonly next?: string | undefined;
      readonly askAgain?: boolean | undefined;
    },
  ): Effect.Effect<ThreadSearchResult> =>
    Effect.gen(function* () {
      const none = { chats: [], computers: [] };
      const gated = yield* gate(scope, "thread_search");
      if ("refusal" in gated) return { ...gated.refusal, ...none };
      if (deps.chats === undefined) {
        return { outcome: "off" as const, detail: "This server can't search chats.", ...none };
      }
      const shared = yield* connectionShared(scope, gated.thread);
      if (typeof shared !== "boolean") return { ...shared.refusal, ...none };
      return yield* deps.chats.search(yield* chatReader(scope, gated.thread, shared), input);
    });

  // ---------------------------------------------------------------------------
  // thread_read
  // ---------------------------------------------------------------------------

  const threadRead = (
    scope: McpInvocationScope,
    input: {
      readonly threadId: string;
      readonly computer?: string | undefined;
      readonly from?: "start" | undefined;
      readonly after?: number | undefined;
      readonly limit?: number | undefined;
      readonly messageId?: string | undefined;
      readonly offset?: number | undefined;
    },
  ): Effect.Effect<ThreadReadResult> =>
    Effect.gen(function* () {
      const none = { messages: [], next: null, more: false };
      const gated = yield* gate(scope, "thread_read");
      if ("refusal" in gated) {
        return { ...gated.refusal, ...none } satisfies ThreadReadResult;
      }
      const { thread: caller, threadsOn } = gated;
      const shared = yield* connectionShared(scope, caller);
      if (typeof shared !== "boolean") {
        return { ...shared.refusal, ...none } satisfies ThreadReadResult;
      }
      const targetId = input.threadId.trim();
      const chats = deps.chats;
      // Any other chat, here or on a linked computer: as far as the user allows.
      const readElsewhere = Effect.gen(function* () {
        if (chats === undefined || targetId.length === 0) {
          return { outcome: "refused", detail: NOT_FOUND, ...none } satisfies ThreadReadResult;
        }
        return yield* chats.read(yield* chatReader(scope, caller, shared), {
          threadId: ThreadId.make(targetId),
          computer: input.computer,
          from: input.from,
          after: input.after,
          limit: input.limit,
          messageId: input.messageId?.trim() || undefined,
          offset: input.offset,
        });
      });
      if (!threadsOn) return yield* readElsewhere;
      // Outside work never reads past this computer (outsideToolLimit.ts).
      const remoteChild =
        targetId.length > 0 && scope.outsideLimit === undefined
          ? remoteChildOf(caller.childRequests, ThreadId.make(targetId))
          : undefined;
      if (remoteChild !== undefined) {
        const label = remoteLabel(caller, remoteChild.environmentId);
        const read =
          deps.links === undefined
            ? { unavailable: "this computer has no links" }
            : yield* deps.links.read(remoteChild.environmentId, {
                threadId: remoteChild.threadId,
                // Every message comes after this, so an older computer reads from the start too.
                after: input.after ?? (input.from === "start" ? -1 : undefined),
                limit: input.limit,
                messageId: input.messageId,
                offset: input.offset,
              });
        if ("unavailable" in read) {
          return {
            outcome: "refused",
            detail: `${label} can't be reached right now, so that thread can't be read (${read.unavailable}). It was last ${remoteChild.cachedStatus}.`,
            ...none,
          } satisfies ThreadReadResult;
        }
        return {
          ...read,
          ...(read.thread !== undefined
            ? { thread: { ...read.thread, startedBy: "you", computer: label } }
            : {}),
        } satisfies ThreadReadResult;
      }
      const target =
        targetId.length > 0 ? yield* deps.readThread(ThreadId.make(targetId)) : undefined;
      if (
        target === undefined &&
        targetId.length > 0 &&
        pendingChildRequest(caller, ThreadId.make(targetId)) !== undefined
      ) {
        return { outcome: "ok", detail: STILL_SETTING_UP, ...none } satisfies ThreadReadResult;
      }
      if (
        target === undefined ||
        target.projectId !== caller.projectId ||
        (input.computer?.trim() ?? "") !== ""
      ) {
        return yield* readElsewhere;
      }
      const providers = yield* deps.providers;
      // Titles for the author lines and "started by": a chat outside this
      // project only when the caller may read that one too.
      const outsideProject = (threadId: ThreadId) =>
        Effect.gen(function* () {
          if (chats === undefined) return true;
          const reader = yield* chatReader(scope, caller, shared);
          return !(yield* chats.readableHere(reader, [threadId])).has(threadId);
        });
      const titles = yield* relatedThreadTitles(
        target,
        (threadId) =>
          Effect.gen(function* () {
            const shell = yield* deps.readThreadShell(threadId);
            return shell === undefined ||
              (shell.projectId !== caller.projectId && (yield* outsideProject(threadId)))
              ? undefined
              : shell;
          }),
        new Map([[caller.id, caller.title]]),
      );
      const { missing, ...page } = readThreadPage(target, {
        providers,
        titles,
        from: input.from,
        after: input.after,
        limit: input.limit,
        messageId: input.messageId,
        offset: input.offset,
        withGaps: true,
        finals: chats === undefined ? undefined : yield* chats.finalsHere(target.id),
      });
      if (missing) {
        return {
          outcome: "refused",
          detail: READ_MESSAGE_NOT_FOUND,
          ...none,
        } satisfies ThreadReadResult;
      }
      const shell = yield* deps.readThreadShell(target.id);
      const scheduleAnswerWaiting = yield* waitingOnScheduleAnswers;
      return {
        outcome: "ok",
        ...(shell !== undefined
          ? {
              thread: {
                ...summarizeThread(shell, {
                  caller,
                  providers,
                  titleOf: (threadId) => titles.get(threadId),
                  scheduleAnswerWaiting,
                }),
                ...(chats === undefined ? {} : { link: chats.linkHere(target.id) }),
              },
            }
          : {}),
        ...page,
      } satisfies ThreadReadResult;
    });

  // ---------------------------------------------------------------------------
  // thread_send and thread_stop
  // ---------------------------------------------------------------------------

  /**
   * The child a send or stop names, if the caller may steer it: refused for
   * an attached child (depth), `not_yours` for anyone else's thread.
   */
  const ownChild = (
    caller: OrchestrationThread,
    scope: McpInvocationScope,
    threadId: string,
  ): Effect.Effect<
    | { readonly child: OrchestrationThread }
    | {
        readonly refusal: {
          readonly outcome: "not_allowed" | "not_yours" | "refused";
          readonly detail: string;
        };
      }
  > =>
    Effect.gen(function* () {
      if (isAttachedChild(caller)) {
        return { refusal: depthRefusal(caller, scope) };
      }
      const childId = threadId.trim();
      const child = childId.length > 0 ? yield* deps.readThread(ThreadId.make(childId)) : undefined;
      const own = ownChildRefusal(caller, child ?? null);
      if (own !== null || child === undefined) {
        return {
          refusal: {
            outcome: own?.outcome === "refused" ? ("refused" as const) : ("not_yours" as const),
            detail: own?.detail ?? NOT_FOUND,
          },
        };
      }
      return { child };
    });

  /**
   * What became of a message sent to go into a child's running turn: the turn
   * took it, it started a turn of its own (the running one had just ended), a
   * Stop took it back, or it still waits in the queue.
   */
  const steerOutcome = (childThreadId: ThreadId, messageId: MessageId, waitMs: number) =>
    Effect.gen(function* () {
      for (let waitedMs = 0; ; waitedMs += STEER_POLL_MS) {
        const shell = yield* deps.readThreadShell(childThreadId);
        if (
          shell !== undefined &&
          !(shell.queuedFollowUps ?? []).some((queued) => queued.messageId === messageId)
        ) {
          const child = yield* deps.readThread(childThreadId);
          const message = child?.messages.find((entry) => entry.id === messageId);
          if (message !== undefined) {
            if (message.turnId !== null) return "steered" as const;
            return message.requestOutcome === "cancelled"
              ? ("refused" as const)
              : ("sent" as const);
          }
        }
        if (waitedMs >= waitMs) return "queued" as const;
        yield* Effect.sleep(STEER_POLL_MS);
      }
    });

  const threadSend = (
    scope: McpInvocationScope,
    input: {
      readonly threadId: string;
      readonly message: string;
      readonly steer?: boolean | undefined;
      readonly checkout?: string | undefined;
    },
  ): Effect.Effect<ThreadSendResult> =>
    Effect.gen(function* () {
      const gated = yield* gate(scope, "thread_send");
      if ("refusal" in gated) {
        return gated.refusal satisfies ThreadSendResult;
      }
      const { thread } = gated;
      const checkoutReference = input.checkout?.trim() || undefined;
      const remoteChild = remoteChildOf(thread.childRequests, ThreadId.make(input.threadId.trim()));
      if (remoteChild !== undefined) {
        if (checkoutReference !== undefined) {
          return {
            outcome: "refused",
            detail:
              "That thread is on another computer, so it can't move into a checkout here. Leave `checkout` out.",
            threadId: input.threadId.trim(),
          } satisfies ThreadSendResult;
        }
        return yield* remoteSend(scope, thread, remoteChild, input.message, input.steer === true);
      }
      if (pendingChildRequest(thread, ThreadId.make(input.threadId.trim())) !== undefined) {
        return {
          outcome: "refused",
          detail: STILL_SETTING_UP,
          threadId: input.threadId.trim(),
        } satisfies ThreadSendResult;
      }
      const owned = yield* ownChild(thread, scope, input.threadId);
      if ("refusal" in owned) {
        if (
          owned.refusal.outcome === "not_yours" &&
          checkoutReference === undefined &&
          (yield* deps.readProject(thread.projectId))?.leadThreadId === thread.id
        ) {
          const targetId = ThreadId.make(input.threadId.trim());
          const target = yield* deps.readThread(targetId);
          const refusal = leadPassRefusal(thread, target ?? null, {
            from: from(scope),
            callerTurnId: thread.session?.activeTurnId ?? NO_TURN,
            isLead: true,
          });
          if (refusal) {
            return {
              outcome: refusal.outcome === "not_allowed" ? "not_yours" : "refused",
              detail: refusal.detail,
              threadId: targetId,
            } satisfies ThreadSendResult;
          }
          if (scope.toolDirectory !== undefined) {
            return {
              outcome: "not_allowed",
              detail: "Use thread_peer_send so this provider can verify the sending session.",
            } satisfies ThreadSendResult;
          }
          const pass = yield* threadPeerSend(scope, input);
          if (pass.outcome !== "delivered") {
            return {
              ...pass,
              outcome: pass.outcome,
              threadId: targetId,
              reportsBack: false,
            } satisfies ThreadSendResult;
          }
          // Queued only while it waits behind a running turn there, as before approvals.
          const { requestId } = pass;
          const after = requestId === undefined ? undefined : yield* deps.readThreadShell(targetId);
          const wakeId =
            requestId === undefined
              ? undefined
              : MessageId.make(derivedUuid("peer-wake", scope.threadId, requestId));
          const queue = after?.queuedFollowUps ?? [];
          const place = queue.findIndex((followUp) => followUp.messageId === wakeId);
          // Its own queue entry doesn't count: an idle thread takes it right away.
          const running =
            after !== undefined &&
            (after.latestTurn?.state === "running" ||
              (after.session !== null &&
                (after.session.activeTurnId !== null ||
                  after.session.status === "running" ||
                  after.session.status === "starting")));
          const waiting = place >= 0 && (place > 0 || running);
          return {
            ...(requestId !== undefined ? { requestId } : {}),
            outcome: waiting ? "queued" : "sent",
            detail: waiting
              ? "Passed on. That thread is busy and takes it after its current turn; nothing comes back to you. Read it later with thread_read if the user asks."
              : "Passed on. That thread works on it where the user reads it; nothing comes back to you. Read it later with thread_read if the user asks.",
            threadId: targetId,
            reportsBack: false,
          } satisfies ThreadSendResult;
        }
        return owned.refusal satisfies ThreadSendResult;
      }
      const childThreadId = owned.child.id;
      const text = input.message.trim();
      if (text.length === 0) {
        return { outcome: "refused", detail: "Say what you want from the thread." };
      }
      if (text.length > THREAD_PROMPT_CHAR_LIMIT) {
        return {
          outcome: "refused",
          detail: `Keep the message under ${THREAD_PROMPT_CHAR_LIMIT.toLocaleString("en-US")} characters.`,
        };
      }
      const callerTurnId = thread.session?.activeTurnId ?? NO_TURN;
      const key = [
        scope.threadId,
        scope.participantId ?? "primary",
        callerTurnId,
        "thread_send",
        childThreadId,
        text,
        ...(checkoutReference !== undefined ? [checkoutReference] : []),
      ].join("\u0000");
      const requestId = ChildRequestId.make(derivedUuid(key, "request"));
      const childMessageId = MessageId.make(derivedUuid(key, "message"));
      const sentDetail = {
        sent: "Sent. Its reply comes back to you as a message when it finishes; end your turn if you have nothing else to do.",
        steered:
          "It has your message in its running turn. The reply that ends that turn comes back to you as a message and covers this one too; end your turn if you have nothing else to do.",
        refused:
          "It was stopped before it took your message, so nothing runs for it and no reply comes back.",
        queued:
          input.steer === true
            ? "It couldn't take your message into its running turn, so it takes it after that turn. Its reply comes back to you as a message; end your turn if you have nothing else to do."
            : "It's busy, so it takes your message after its current turn. Its reply comes back to you as a message; end your turn if you have nothing else to do.",
      } as const;

      return yield* deps.requests.join(key, () =>
        Effect.gen(function* () {
          const [caller, child] = yield* Effect.all([
            deps.readThread(scope.threadId),
            deps.readThread(childThreadId),
          ]);
          if (caller === undefined) {
            return { outcome: "refused", detail: GONE } satisfies ThreadSendResult;
          }
          // The same message, already sent in this turn: that one stands.
          const earlier = caller.childRequests.open.find(
            (request) => request.requestId === requestId,
          );
          if (earlier !== undefined || child?.messages.some((m) => m.id === childMessageId)) {
            // Sent again to go in now after all: the waiting one does.
            let refusedNow: ReturnType<typeof dispatchOutcome> | undefined;
            if (
              input.steer === true &&
              earlier?.status === "queued" &&
              child?.session?.status === "running"
            ) {
              // A fresh command each time, so a refusal (the thread waited for an
              // approval, say) doesn't stand in the way of the next try.
              refusedNow = yield* dispatch({
                type: "thread.follow-up.send-now",
                commandId: childRequestCommandId(requestId, `steer:${crypto.randomUUID()}`),
                threadId: childThreadId,
                messageId: childMessageId,
                createdAt: yield* nowIso,
              });
            }
            const outcome =
              input.steer === true
                ? yield* steerOutcome(
                    childThreadId,
                    childMessageId,
                    refusedNow === undefined ? STEER_WAIT_MS : 0,
                  )
                : earlier?.status === "queued"
                  ? "queued"
                  : "sent";
            return {
              outcome,
              detail: sentDetail[outcome],
              threadId: childThreadId,
            } satisfies ThreadSendResult;
          }
          const refusal = childSendRefusal(caller, child ?? null, {
            from: from(scope),
            callerTurnId,
          });
          if (refusal !== null) {
            return {
              outcome:
                refusal.outcome === "not_allowed" ? ("not_yours" as const) : ("refused" as const),
              detail: refusal.detail,
            } satisfies ThreadSendResult;
          }
          // A move into another checkout: only between the child's turns, and
          // only when it isn't there already.
          let checkout: ChildThreadCheckout | undefined;
          if (checkoutReference !== undefined && child !== undefined) {
            const resolved = yield* resolveCheckout(caller, checkoutReference, child.id);
            if ("refused" in resolved) {
              return {
                outcome: "refused",
                detail: resolved.refused,
                threadId: childThreadId,
              } satisfies ThreadSendResult;
            }
            if (!isInCheckout(child, resolved.checkout)) {
              const stays = checkoutMoveRefusal(child);
              if (stays !== null) {
                return {
                  outcome: "refused",
                  detail: `'${child.title}' ${stays} Send this again after that.`,
                  threadId: childThreadId,
                } satisfies ThreadSendResult;
              }
              checkout = resolved.checkout;
            }
          }
          const busy = child !== undefined && childIsBusy(child, caller);
          const rejected = yield* dispatch({
            type: "thread.child.send",
            commandId: childRequestCommandId(requestId, "send"),
            threadId: scope.threadId,
            requestId,
            from: from(scope),
            callerTurnId,
            childThreadId,
            childMessageId,
            text,
            ...(checkout !== undefined ? { checkout } : {}),
            ...(input.steer === true ? { steer: true as const } : {}),
            createdAt: yield* nowIso,
          });
          if (rejected !== undefined) {
            return rejected satisfies ThreadSendResult;
          }
          const outcome = !busy
            ? ("sent" as const)
            : input.steer === true
              ? yield* steerOutcome(childThreadId, childMessageId, STEER_WAIT_MS)
              : ("queued" as const);
          return {
            outcome,
            detail:
              checkout === undefined
                ? sentDetail[outcome]
                : `It moved into ${checkout.threadId === caller.id ? "your" : `'${checkout.title}'s`} checkout, with its conversation, and reads your message there.${
                    child !== undefined &&
                    child.worktreePath !== null &&
                    (child.worktreeOrigin ?? null) === null
                      ? " The worktree it had stays on disk, untouched."
                      : ""
                  } ${sentDetail[outcome]}`,
            threadId: childThreadId,
          } satisfies ThreadSendResult;
        }),
      );
    });

  const threadPeerSend = (
    scope: McpInvocationScope,
    input: {
      readonly threadId: string;
      readonly targetProjectId?: string | undefined;
      readonly message: string;
      readonly mode?: "wake" | "quiet" | undefined;
    },
    verifiedPeerTurn?: TurnId,
  ): Effect.Effect<
    PeerSendResult & { outcome: Exclude<PeerSendResult["outcome"], "awaiting_provider"> }
  > =>
    Effect.gen(function* () {
      const gated = yield* gate(scope, "thread_peer_send", verifiedPeerTurn);
      if ("refusal" in gated) return gated.refusal;
      const latched = yield* latchCallerTurn(deps.readThread, scope);
      if (
        !("turnId" in latched) ||
        (verifiedPeerTurn !== undefined && latched.turnId !== verifiedPeerTurn)
      )
        return {
          outcome: "not_allowed" as const,
          detail: "Only the active agent may request a peer message.",
        };
      const mode = input.mode ?? "wake";
      const message = input.message.trim();
      if (!message)
        return { outcome: "refused" as const, detail: "Say what you want from the thread." };
      if (message.length > peerMessageCharLimit(mode))
        return {
          outcome: "refused" as const,
          detail: `Keep the message under ${peerMessageCharLimit(mode).toLocaleString("en-US")} characters.`,
        };
      if (!input.threadId.trim() || input.targetProjectId?.trim() === "")
        return {
          outcome: "refused" as const,
          detail: "Choose a thread in this project or ask the user to pick a chat from the + menu.",
        };
      const targetThreadId = ThreadId.make(input.threadId.trim());
      const targetProjectId =
        input.targetProjectId === undefined
          ? undefined
          : ProjectId.make(input.targetProjectId.trim());
      const expectedSessionKey = peerSenderSession(latched.thread, scope.agentId).key;
      const requestId = derivedUuid(
        "peer-message",
        JSON.stringify([
          scope.threadId,
          scope.participantId,
          expectedSessionKey,
          latched.turnId,
          targetThreadId,
          mode,
          message,
          ...(targetProjectId === undefined || targetProjectId === latched.thread.projectId
            ? []
            : [targetProjectId]),
        ]),
      );
      // Asked already in this turn: say where it stands instead of asking again.
      const known = peerMessageStanding(latched.thread, requestId);
      if (known !== undefined) return { requestId, ...peerSendStanding(known, mode) };
      // A fresh command each attempt, so a refusal (the destination was busy
      // moving, say) doesn't block a retry once the user fixes it.
      const rejected = yield* dispatch({
        type: "thread.peer-message.request",
        commandId: CommandId.make(`server:peer-request:${requestId}:${crypto.randomUUID()}`),
        threadId: scope.threadId,
        participantId: scope.participantId,
        turnId: latched.turnId,
        targetThreadId,
        ...(targetProjectId === undefined ? {} : { targetProjectId }),
        requestId,
        message,
        mode,
        runtimeAgentId: scope.agentId,
        expectedSessionKey,
        createdAt: yield* nowIso,
      });
      const source = yield* deps.readThread(scope.threadId);
      const standing = source && peerMessageStanding(source, requestId);
      // An identical call that got there first leaves this one with nothing new to record.
      if (rejected !== undefined && standing === undefined) return { requestId, ...rejected };
      if (standing === undefined)
        return {
          requestId,
          outcome: "failed" as const,
          detail:
            "The request was recorded but its current status is unavailable. Check the sending chat before retrying.",
        };
      return { requestId, ...peerSendStanding(standing, mode) };
    });

  const threadPeerInbox = (
    scope: McpInvocationScope,
    input: { readonly after?: string | undefined },
  ) =>
    Effect.gen(function* () {
      const readRecipient = gate(scope, "thread_peer_inbox");
      const gated = yield* readRecipient;
      if ("refusal" in gated) return { ...gated.refusal, notes: [], next: null };
      const { thread } = gated;
      const all = quietPeerMessages(thread);
      // Cross-project cursors can be returned for a withheld note. Keep its source metadata private.
      const cursor = (note: (typeof all)[number]) =>
        note.crossProject
          ? derivedUuid("peer-inbox-cursor", thread.projectId, thread.id, note.requestId)
          : note.requestId;
      const index =
        input.after === undefined
          ? -1
          : all.findIndex(
              (note) =>
                quietPeerMessageAddressMatches(note, thread) && cursor(note) === input.after,
            );
      if (input.after !== undefined && index === -1)
        return {
          outcome: "refused" as const,
          detail: "Unknown inbox cursor.",
          notes: [],
          next: null,
        };
      const page: Array<(typeof all)[number]> = [];
      const start = index + 1;
      let through = start;
      for (; through < all.length; through++) {
        const note = all[through]!;
        if (!quietPeerMessageAddressMatches(note, thread)) continue;
        if (page.length === 5) break;
        page.push(note);
      }
      const next = through < all.length ? cursor(page[page.length - 1]!) : null;
      const readers = [thread];
      // Notes read here are delivered: the next turn doesn't hand them over again.
      // Only a page that starts within what was already delivered extends it,
      // so a cursor further on doesn't mark notes before it as read.
      const delivered = thread.peerMessages?.deliveredCount ?? 0;
      if (start <= delivered && through > delivered) {
        const rejected = yield* dispatch({
          type: "thread.peer-message.deliver-notes",
          commandId: CommandId.make(`server:peer-inbox:${thread.id}:${through}`),
          threadId: thread.id,
          through,
          createdAt: yield* nowIso,
        });
        const current = yield* readRecipient;
        if ("refusal" in current) return { ...current.refusal, notes: [], next: null };
        if (thread.projectId !== current.thread.projectId)
          return {
            outcome: "refused" as const,
            detail: "The recipient changed projects during this read.",
            notes: [],
            next: null,
          };
        // The engine can reject a no-op if another reader acknowledged this prefix first.
        if (rejected && (current.thread.peerMessages?.deliveredCount ?? 0) < through) {
          return { ...rejected, notes: [], next: null };
        }
        readers.push(current.thread);
      }
      // A permission change during the write must not reveal a note withheld at either read.
      const notes = page.map((note) => {
        const readable = readers.every((reader) =>
          quietNoteWithinCeiling(note, {
            runtimeMode: reader.runtimeMode,
            interactionMode: reader.interactionMode,
            sessionRuntimeMode: reader.session?.runtimeMode,
          }),
        );
        if (!readable && note.crossProject) return { message: QUIET_NOTE_WITHHELD };
        return {
          requestId: note.requestId,
          senderThreadId: note.senderThreadId,
          senderTitle: note.senderTitle,
          ...(note.crossProject
            ? { senderProjectTitle: note.crossProject.senderProjectTitle }
            : {}),
          message: readable ? note.message : QUIET_NOTE_WITHHELD,
          createdAt: note.createdAt,
        };
      });
      return { outcome: "ok" as const, notes, next };
    });

  const threadStop = (
    scope: McpInvocationScope,
    input: { readonly threadId: string },
  ): Effect.Effect<ThreadStopResult> =>
    Effect.gen(function* () {
      const gated = yield* gate(scope, "thread_stop");
      if ("refusal" in gated) {
        return gated.refusal satisfies ThreadStopResult;
      }
      const { thread } = gated;
      const remoteChild = remoteChildOf(thread.childRequests, ThreadId.make(input.threadId.trim()));
      if (remoteChild !== undefined) {
        return yield* remoteStop(scope, thread, remoteChild);
      }
      const pendingId = ThreadId.make(input.threadId.trim());
      const pending = pendingChildRequest(thread, pendingId);
      if (pending !== undefined && (yield* deps.readThread(pendingId)) === undefined) {
        // Not made yet: settling its request stops its setup before the thread exists.
        const key = [
          scope.threadId,
          scope.participantId ?? "primary",
          thread.session?.activeTurnId ?? NO_TURN,
          "thread_stop",
          pendingId,
          pending.requestId,
        ].join("\u0000");
        return yield* deps.requests.join(key, () =>
          Effect.gen(function* () {
            const rejected = yield* dispatch({
              type: "thread.children.stop",
              commandId: CommandId.make(`server:child-stop:${derivedUuid(key)}`),
              threadId: scope.threadId,
              childThreadIds: [pendingId],
              createdAt: yield* nowIso,
            });
            if (rejected !== undefined) {
              return rejected satisfies ThreadStopResult;
            }
            return {
              outcome: "stopped",
              detail:
                "Stopped before it started: it won't be made, and nothing comes back from it.",
              threadId: pendingId,
            } satisfies ThreadStopResult;
          }),
        );
      }
      const owned = yield* ownChild(thread, scope, input.threadId);
      if ("refusal" in owned) {
        return owned.refusal satisfies ThreadStopResult;
      }
      const { child } = owned;
      if (!childHasWork(child, thread)) {
        return {
          outcome: "not_running",
          detail: "It isn't working on anything, and nothing you asked of it is waiting.",
          threadId: child.id,
        } satisfies ThreadStopResult;
      }
      // Keyed on what it is doing now, so a stop after it was messaged
      // again in the same turn is a new stop, not a retry of the first.
      const key = [
        scope.threadId,
        scope.participantId ?? "primary",
        thread.session?.activeTurnId ?? NO_TURN,
        "thread_stop",
        child.id,
        child.latestTurn?.turnId ?? "no-turn",
        ...thread.childRequests.open
          .filter((request) => request.childThreadId === child.id)
          .map((request) => request.requestId)
          .toSorted(),
      ].join("\u0000");
      return yield* deps.requests.join(key, () =>
        Effect.gen(function* () {
          const rejected = yield* dispatch({
            type: "thread.children.stop",
            commandId: CommandId.make(`server:child-stop:${derivedUuid(key)}`),
            threadId: scope.threadId,
            childThreadIds: [child.id],
            createdAt: yield* nowIso,
          });
          if (rejected !== undefined) {
            return rejected satisfies ThreadStopResult;
          }
          return {
            outcome: "stopped",
            detail:
              "Stopped. Nothing more comes back from it for what you asked; a later thread_send starts it again.",
            threadId: child.id,
          } satisfies ThreadStopResult;
        }),
      );
    });

  // ---------------------------------------------------------------------------
  // thread_send and thread_stop for a thread on a linked computer
  // ---------------------------------------------------------------------------

  type RemoteChild = NonNullable<ReturnType<typeof remoteChildOf>>;

  /**
   * What became of a message sent to go into the running turn of a child on
   * another computer, by what that computer said of the request: at work on it
   * (in the running turn, or in one of its own if that had just ended), over
   * already, still holding it, or not reached yet.
   */
  const remoteSteerOutcome = (parentId: ThreadId, requestId: ChildRequestId) =>
    Effect.gen(function* () {
      for (let waitedMs = 0; ; waitedMs += REMOTE_STEER_POLL_MS) {
        const parent = yield* deps.readThreadState(parentId);
        const request = parent?.childRequests.open.find((entry) => entry.requestId === requestId);
        if (request === undefined) return "over" as const;
        if (request.status === "running" || request.status === "awaiting_background") {
          return "steered" as const;
        }
        if (waitedMs >= STEER_WAIT_MS) {
          return request.remote?.status === "sending" ? ("unsent" as const) : ("missed" as const);
        }
        yield* Effect.sleep(REMOTE_STEER_POLL_MS);
      }
    });

  const remoteSend = (
    scope: McpInvocationScope,
    thread: OrchestrationThread,
    child: RemoteChild,
    message: string,
    steer: boolean,
  ): Effect.Effect<ThreadSendResult> =>
    Effect.gen(function* () {
      if (isAttachedChild(thread)) {
        return depthRefusal(thread, scope) satisfies ThreadSendResult;
      }
      const text = message.trim();
      if (text.length === 0) {
        return { outcome: "refused", detail: "Say what you want from the thread." };
      }
      if (text.length > THREAD_PROMPT_CHAR_LIMIT) {
        return {
          outcome: "refused",
          detail: `Keep the message under ${THREAD_PROMPT_CHAR_LIMIT.toLocaleString("en-US")} characters.`,
        };
      }
      const computer =
        deps.links === undefined ? undefined : yield* deps.links.computer(child.environmentId);
      if (computer === undefined) {
        return {
          outcome: "refused",
          detail: `This computer is no longer linked to ${child.label}.`,
        } satisfies ThreadSendResult;
      }
      // An older peer can't enforce our ceiling; refuse early when we know it.
      if (
        computer.descriptor !== null &&
        computer.descriptor.enforcesRequestCeiling !== true &&
        !isWidestMode(effectiveRequestCeiling(thread))
      ) {
        return {
          outcome: "not_allowed",
          detail: olderPeerCeilingRefusal(computer.label),
          threadId: child.threadId,
        } satisfies ThreadSendResult;
      }
      const callerTurnId = thread.session?.activeTurnId ?? NO_TURN;
      const key = [
        scope.threadId,
        scope.participantId ?? "primary",
        callerTurnId,
        "thread_send",
        child.threadId,
        text,
      ].join("\u0000");
      const requestId = ChildRequestId.make(derivedUuid(key, "request"));
      const busy = child.cachedStatus === "working" || child.cachedStatus === "needs the user";
      const replyComes =
        "Its reply comes back to you as a message; end your turn if you have nothing else to do.";
      const details = {
        sent: `Sent to ${computer.label}. Its reply comes back to you as a message when it finishes; end your turn if you have nothing else to do.`,
        queued: `Sent to ${computer.label}; it's busy, so it takes your message after its current turn. ${replyComes}`,
        steered:
          "It's working on your message now, in the turn it was running, or in a new one if that had just ended. The reply that ends that turn comes back to you as a message; end your turn if you have nothing else to do.",
        over: `${computer.label} is already done with your message. Its reply, or why it didn't run, comes to you as a message. If the user stopped the thread, nothing comes.`,
        missed: `Sent to ${computer.label}, but it couldn't take your message into its running turn, so it takes it after that turn. ${replyComes}`,
        unsent: `${computer.label} hasn't answered yet. Your message goes there once it does, into the turn it's running then if it can. ${replyComes}`,
        waiting: `${computer.label} already has this message, and takes it after its current turn. To get something into that turn, send it in other words with \`steer\`. ${replyComes}`,
      } as const;
      const answer = (detail: keyof typeof details) =>
        ({
          outcome:
            detail === "steered"
              ? "steered"
              : detail === "sent" || detail === "over"
                ? "sent"
                : "queued",
          detail: details[detail],
          threadId: child.threadId,
        }) satisfies ThreadSendResult;
      return yield* deps.requests.join(key, () =>
        Effect.gen(function* () {
          const current = (yield* deps.readThread(scope.threadId)) ?? thread;
          const earlier = current.childRequests.open.find(
            (request) => request.requestId === requestId,
          );
          if (earlier !== undefined) {
            if (!steer) return answer(busy ? "queued" : "sent");
            return answer(
              earlier.steer !== true && earlier.status === "queued"
                ? "waiting"
                : yield* remoteSteerOutcome(scope.threadId, requestId),
            );
          }
          const rejected = yield* dispatch({
            type: "thread.child.send",
            commandId: childRequestCommandId(requestId, "send"),
            threadId: scope.threadId,
            requestId,
            from: from(scope),
            callerTurnId,
            childThreadId: child.threadId,
            childMessageId: linkMessageId(computer.deviceId, requestId),
            text,
            ...(steer ? { steer: true as const } : {}),
            createdAt: yield* nowIso,
          });
          if (rejected !== undefined) {
            return rejected satisfies ThreadSendResult;
          }
          if (!busy) return answer("sent");
          return answer(steer ? yield* remoteSteerOutcome(scope.threadId, requestId) : "queued");
        }),
      );
    });

  const remoteStop = (
    scope: McpInvocationScope,
    thread: OrchestrationThread,
    child: RemoteChild,
  ): Effect.Effect<ThreadStopResult> =>
    Effect.gen(function* () {
      if (isAttachedChild(thread)) {
        return depthRefusal(thread, scope) satisfies ThreadStopResult;
      }
      const open = thread.childRequests.open.filter(
        (request) => request.childThreadId === child.threadId,
      );
      // Its status reads idle with only a dev server or a check-back left, so
      // that computer says apart whether anything still runs. An older one
      // doesn't, and a quiet child there is not reached.
      if (
        open.length === 0 &&
        child.cachedStatus !== "working" &&
        child.cachedStatus !== "waiting" &&
        child.filing?.running !== true
      ) {
        return {
          outcome: "not_running",
          detail: "It isn't working on anything, and nothing you asked of it is waiting.",
          threadId: child.threadId,
        } satisfies ThreadStopResult;
      }
      const key = [
        scope.threadId,
        scope.participantId ?? "primary",
        thread.session?.activeTurnId ?? NO_TURN,
        "thread_stop",
        child.threadId,
        String(child.attachmentEpoch),
        ...open.map((request) => request.requestId).toSorted(),
      ].join("\u0000");
      return yield* deps.requests.join(key, () =>
        Effect.gen(function* () {
          const rejected = yield* dispatch({
            type: "thread.children.stop",
            commandId: CommandId.make(`server:child-stop:${derivedUuid(key)}`),
            threadId: scope.threadId,
            childThreadIds: [child.threadId],
            createdAt: yield* nowIso,
          });
          if (rejected !== undefined) {
            return rejected satisfies ThreadStopResult;
          }
          return {
            outcome: "stopped",
            detail: `Stopped. ${child.label} is told to stop it; nothing more comes back from it for what you asked. A later thread_send starts it again.`,
            threadId: child.threadId,
          } satisfies ThreadStopResult;
        }),
      );
    });

  // ---------------------------------------------------------------------------
  // thread_wrap
  // ---------------------------------------------------------------------------

  type WrapEntry = NonNullable<ThreadWrapResult["threads"]>[number];

  /**
   * Files away finished threads the caller started: the user's Wrap up, given
   * by the parent's agent. A child here is wrapped with `byParentAgent`, so
   * the decider checks the same rules again and marks it seen in the same
   * step; a child on a linked computer is wrapped on the parent's record of
   * it and sent on, as the user's Wrap up is.
   */
  const threadWrap = (
    scope: McpInvocationScope,
    input: { readonly threadIds: ReadonlyArray<string> },
  ): Effect.Effect<ThreadWrapResult> =>
    Effect.gen(function* () {
      const gated = yield* gate(scope, "thread_wrap");
      if ("refusal" in gated) {
        return gated.refusal satisfies ThreadWrapResult;
      }
      const { thread } = gated;
      if (isAttachedChild(thread)) {
        return depthRefusal(thread, scope) satisfies ThreadWrapResult;
      }
      const ids = [
        ...new Set(input.threadIds.map((id) => id.trim()).filter((id) => id.length > 0)),
      ];
      if (ids.length === 0) {
        return {
          outcome: "refused",
          detail: "Name the threads to wrap up, by their ids from thread_list.",
        } satisfies ThreadWrapResult;
      }
      if (ids.length > THREAD_WRAP_PER_CALL) {
        return {
          outcome: "refused",
          detail: `Wrap up at most ${THREAD_WRAP_PER_CALL} threads per call.`,
        } satisfies ThreadWrapResult;
      }
      const threads = yield* Effect.forEach(ids, (id) => wrapOne(scope, thread, ThreadId.make(id)));
      return { outcome: "ok", threads } satisfies ThreadWrapResult;
    });

  const wrapOne = (
    scope: McpInvocationScope,
    parent: OrchestrationThread,
    childId: ThreadId,
  ): Effect.Effect<WrapEntry> =>
    Effect.gen(function* () {
      const remoteChild = remoteChildOf(parent.childRequests, childId);
      if (remoteChild !== undefined) {
        return yield* remoteWrap(scope, parent, remoteChild);
      }
      const child = yield* deps.readThread(childId);
      if (child === undefined) {
        return pendingChildRequest(parent, childId) !== undefined
          ? {
              threadId: childId,
              outcome: "working",
              detail: "That thread is still being set up, so it hasn't done its work yet.",
            }
          : { threadId: childId, outcome: "not_yours", detail: NOT_FOUND };
      }
      const refusal = agentWrapRefusal(parent, child);
      if (refusal !== null) {
        return { threadId: child.id, outcome: refusal.kind, detail: refusal.detail };
      }
      // Keyed on its newest turn and the word it holds, so a retry wraps it
      // once and a wrap after new work, or after the user reopened it, is new.
      const key = [
        scope.threadId,
        scope.participantId ?? "primary",
        parent.session?.activeTurnId ?? NO_TURN,
        "thread_wrap",
        child.id,
        child.latestTurn?.turnId ?? "no-turn",
        child.doneOverride?.at ?? "no-word",
      ].join("\u0000");
      return yield* deps.requests.join(key, () =>
        Effect.gen(function* () {
          const rejected = yield* dispatch({
            type: "thread.done-override.set",
            commandId: CommandId.make(`server:child-wrap:${derivedUuid(key)}`),
            threadId: child.id,
            state: "done",
            at: yield* nowIso,
            byParentAgent: parent.id,
          });
          if (rejected !== undefined) {
            return { threadId: child.id, ...rejected } satisfies WrapEntry;
          }
          return {
            threadId: child.id,
            outcome: "wrapped",
            detail: WRAPPED_DETAIL,
          } satisfies WrapEntry;
        }),
      );
    });

  const remoteWrap = (
    scope: McpInvocationScope,
    parent: OrchestrationThread,
    child: RemoteChild,
  ): Effect.Effect<WrapEntry> =>
    Effect.gen(function* () {
      // Its status as last heard: what this computer knows of it.
      if (
        child.cachedStatus === "working" ||
        child.cachedStatus === "needs the user" ||
        child.cachedStatus === "waiting" ||
        parent.childRequests.open.some((request) => request.childThreadId === child.threadId)
      ) {
        return {
          threadId: child.threadId,
          outcome: "working",
          detail: `'${child.title}' on ${child.label} is still working or waiting for the user, as last heard. Wait for its reply, or stop it with thread_stop first.`,
        };
      }
      const key = [
        scope.threadId,
        scope.participantId ?? "primary",
        parent.session?.activeTurnId ?? NO_TURN,
        "thread_wrap",
        child.threadId,
        String(child.attachmentEpoch),
        child.updatedAt,
        child.override?.at ?? "no-word",
      ].join("\u0000");
      return yield* deps.requests.join(key, () =>
        Effect.gen(function* () {
          const rejected = yield* dispatch({
            type: "thread.remote-child.done-override.set",
            commandId: CommandId.make(`server:child-wrap:${derivedUuid(key)}`),
            threadId: parent.id,
            environmentId: child.environmentId,
            childThreadId: child.threadId,
            state: "done",
            at: yield* nowIso,
          });
          if (rejected !== undefined) {
            return { threadId: child.threadId, ...rejected } satisfies WrapEntry;
          }
          return {
            threadId: child.threadId,
            outcome: "wrapped",
            detail: `${WRAPPED_DETAIL} ${child.label} is told.`,
          } satisfies WrapEntry;
        }),
      );
    });

  // ---------------------------------------------------------------------------
  // thread_request_action and thread_archived
  // ---------------------------------------------------------------------------

  /** The lookup and request both require this thread's current, unrestricted main turn. */
  const actionCaller = (
    scope: McpInvocationScope,
    tool: "thread_request_action" | "thread_archived",
  ) =>
    Effect.gen(function* () {
      const gated = yield* gate(scope, tool);
      if ("refusal" in gated) return gated;
      if (scope.toolDirectory !== undefined) {
        return {
          refusal: {
            outcome: "not_allowed" as const,
            detail: "Thread actions require a connection for one session.",
          },
        };
      }
      if (scope.outsideLimit !== undefined) {
        return {
          refusal: { outcome: "not_allowed" as const, detail: "Outside work limits this session." },
        };
      }
      // A provider can call before the session records its active turn. Only wait
      // for a turn already identified on the first read, never for the next one.
      const { session, latestTurn } = gated.thread;
      const originalTurn =
        session?.activeTurnId ??
        ((session?.status === "starting" || session?.status === "running") &&
        latestTurn?.state === "running"
          ? latestTurn.turnId
          : null);
      const caller =
        originalTurn === null ? undefined : yield* latchCallerTurn(deps.readThread, scope);
      if (
        caller === undefined ||
        !("turnId" in caller) ||
        caller.turnId !== originalTurn ||
        gated.thread.projectId !== caller.thread.projectId
      ) {
        return {
          refusal: {
            outcome: "refused" as const,
            detail: "Use thread actions during your own turn.",
          },
        };
      }
      const detail = actionCallerRefusal(caller.thread, from(scope), caller.turnId);
      if (detail !== null) return { refusal: { outcome: "not_allowed" as const, detail } };
      return caller;
    });

  /** The decider resolves the exact target and records the request, never the user's answer. */
  const threadRequestAction = (
    scope: McpInvocationScope,
    input: { readonly action: "archive" | "unarchive" | "delete"; readonly threadId: string },
  ): Effect.Effect<ThreadRequestActionResult> =>
    Effect.gen(function* () {
      const caller = yield* actionCaller(scope, "thread_request_action");
      if ("refusal" in caller) return caller.refusal;
      const id = input.threadId;
      if (
        !id ||
        id.trim() !== id ||
        (input.action === "unarchive" && (id === "self" || id === scope.threadId))
      ) {
        return {
          outcome: "refused",
          detail: "Name one exact thread id. Use self only to archive or delete this thread.",
        } satisfies ThreadRequestActionResult;
      }
      const targetThreadId = id === "self" ? scope.threadId : ThreadId.make(id);
      const requested = {
        outcome: "requested",
        detail:
          "Finish your reply without waiting. The user must confirm in the app. Nothing has been archived, restored or deleted yet.",
      } satisfies ThreadRequestActionResult;
      const alreadyRequested = (thread: OrchestrationThread) => {
        const review = unansweredThreadActionRequest(thread.activities, caller.turnId);
        return review?.action === input.action && review.targetThreadId === targetThreadId;
      };
      if (alreadyRequested(caller.thread)) return requested;
      // Join concurrent calls by proposal, but give each attempt its own receipt.
      // A refusal must not block another attempt after pending work finishes.
      const key = derivedUuid(
        "thread_request_action",
        scope.threadId,
        scope.participantId ?? "primary",
        caller.turnId,
        input.action,
        targetThreadId,
      );
      return yield* deps.requests.join(key, () =>
        Effect.gen(function* () {
          const rejected = yield* dispatch({
            type: "thread.action.request",
            commandId: CommandId.make(`server:thread-action-request:${key}:${crypto.randomUUID()}`),
            threadId: scope.threadId,
            targetThreadId,
            action: input.action,
            callerTurnId: caller.turnId,
            from: from(scope),
            createdAt: yield* nowIso,
          });
          if (rejected !== undefined) {
            // Another call may have recorded this proposal between our read and join.
            const current = yield* deps.readThread(scope.threadId);
            if (
              !current ||
              actionCallerRefusal(current, from(scope), caller.turnId) !== null ||
              !alreadyRequested(current)
            ) {
              return rejected;
            }
          }
          return requested;
        }),
      );
    });

  /** The page exposes only the matching local ids, titles and archive times. */
  const threadArchived = (
    scope: McpInvocationScope,
    input: { readonly title?: string | undefined; readonly offset?: number | undefined },
  ): Effect.Effect<ThreadArchivedResult> =>
    Effect.gen(function* () {
      const caller = yield* actionCaller(scope, "thread_archived");
      if ("refusal" in caller) return { ...caller.refusal, threads: [] };
      const projectId = caller.thread.projectId;
      const shells = yield* deps.listArchiveCandidates(projectId);
      if (shells === null) {
        return {
          outcome: "failed",
          detail: "Unable to read this project's archives.",
          threads: [],
        } satisfies ThreadArchivedResult;
      }
      // Loading archived shells can take long enough for the speaker or project to change.
      const current = yield* gate(scope, "thread_archived");
      if ("refusal" in current) return { ...current.refusal, threads: [] };
      if (
        current.thread.projectId !== projectId ||
        actionCallerRefusal(current.thread, from(scope), caller.turnId) !== null
      ) {
        return {
          outcome: "not_allowed",
          detail: "The requesting session changed during the lookup.",
          threads: [],
        } satisfies ThreadArchivedResult;
      }
      const title = input.title?.trim().toLowerCase() ?? "";
      const offset = input.offset ?? 0;
      const end = offset + THREAD_LIST_PROJECT_LIMIT;
      const matches = shells
        .flatMap((thread) =>
          thread.projectId === projectId &&
          thread.archivedAt !== null &&
          !actionTargetUnavailable(thread) &&
          thread.title.toLowerCase().includes(title)
            ? [{ threadId: thread.id, title: thread.title, archivedAt: thread.archivedAt }]
            : [],
        )
        .toSorted(
          (a, b) =>
            b.archivedAt.localeCompare(a.archivedAt) || a.threadId.localeCompare(b.threadId),
        );
      return {
        outcome: "ok",
        threads: matches.slice(offset, end),
        ...(end < matches.length ? { nextOffset: end } : {}),
      } satisfies ThreadArchivedResult;
    });

  // ---------------------------------------------------------------------------
  // thread_move
  // ---------------------------------------------------------------------------

  /**
   * Queues the caller's own thread to move once its turn ends: the turn is
   * the live work, so the move waits for the agent's last words. Only the
   * thread's own agent, never a thread an outside agent or a linked computer
   * started; the target's own Ask first, Allowed or Off still applies.
   */
  const threadMove = (
    scope: McpInvocationScope,
    input: {
      readonly computer: string;
      readonly agent?: { readonly instanceId: string; readonly model: string } | undefined;
    },
  ): Effect.Effect<ThreadMoveResult> =>
    Effect.gen(function* () {
      const gated = yield* gate(scope, "thread_move");
      if ("refusal" in gated) return gated.refusal satisfies ThreadMoveResult;
      const { thread } = gated;
      if (scope.participantId !== resolveMainParticipantId(thread)) {
        return {
          outcome: "not_allowed",
          detail: "Only the thread's main agent can move it.",
        } satisfies ThreadMoveResult;
      }
      if ((thread.outsideOrigin ?? null) !== null) {
        return {
          outcome: "not_allowed",
          detail:
            "An outside agent started this thread, so it can't move itself. The user can move it from the thread's menu.",
        } satisfies ThreadMoveResult;
      }
      if (deps.moves === undefined) {
        return {
          outcome: "refused",
          detail: "This computer can't move threads to other computers.",
        } satisfies ThreadMoveResult;
      }
      const resolved = yield* resolveComputer(input.computer.trim());
      if ("refused" in resolved) {
        return { outcome: "refused", detail: resolved.refused } satisfies ThreadMoveResult;
      }
      const { computer } = resolved;
      const latched = yield* latchCallerTurn(deps.readThread, scope);
      if (!("turnId" in latched)) {
        return {
          outcome: "refused",
          detail: "Call thread_move during your turn.",
        } satisfies ThreadMoveResult;
      }
      const queuedDetail = `Queued: this thread moves to ${computer.label} when your turn ends. Finish your reply; don't start more work.`;
      // A retried call finds the move it queued.
      const pending = latched.thread.pendingMove ?? null;
      if (
        pending !== null &&
        pending.target.environmentId === computer.environmentId &&
        pending.requestedBy.kind === "agent" &&
        pending.requestedBy.turnId === latched.turnId
      ) {
        return { outcome: "queued", detail: queuedDetail } satisfies ThreadMoveResult;
      }
      // No agent named: the one that computer suggests when the move starts.
      const agent: ModelSelection | undefined =
        input.agent !== undefined
          ? ({
              instanceId: ProviderInstanceId.make(input.agent.instanceId.trim()),
              model: input.agent.model.trim(),
            } as ModelSelection)
          : undefined;
      const queued = yield* deps.moves
        .queue({
          threadId: thread.id,
          targetEnvironmentId: computer.environmentId,
          ...(agent !== undefined ? { agent } : {}),
          mode: "when-done",
          requestedBy: { kind: "agent", turnId: latched.turnId },
        })
        .pipe(Effect.result);
      if (queued._tag === "Failure") {
        return { outcome: "refused", detail: queued.failure.detail } satisfies ThreadMoveResult;
      }
      return { outcome: "queued", detail: queuedDetail } satisfies ThreadMoveResult;
    });

  return {
    thread_agents: threadAgents,
    thread_start: threadStart,
    thread_list: threadList,
    thread_search: threadSearch,
    thread_read: threadRead,
    thread_send: threadSend,
    thread_peer_send: threadPeerSend,
    thread_peer_inbox: threadPeerInbox,
    thread_stop: threadStop,
    thread_wrap: threadWrap,
    thread_request_action: threadRequestAction,
    thread_archived: threadArchived,
    thread_move: threadMove,
  };
}

export type ThreadToolHandlers = ReturnType<typeof makeThreadToolHandlers>;
