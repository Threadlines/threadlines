/**
 * ProviderService - Service interface for provider sessions, turns, and checkpoints.
 *
 * Acts as the cross-provider facade used by transports (WebSocket/RPC). It
 * resolves provider adapters through `ProviderAdapterRegistry`, routes
 * session-scoped calls via `ProviderSessionDirectory`, and exposes one unified
 * provider event stream to callers.
 *
 * Uses Effect `Context.Service` for dependency injection and returns typed
 * domain errors for validation, session, codex, and checkpoint workflows.
 *
 * @module ProviderService
 */
import type {
  ChatAttachment,
  ProviderInterruptTurnInput,
  ProviderRealtimeAppendAudioInput,
  ProviderRealtimeListVoicesInput,
  ProviderRealtimeListVoicesResult,
  ProviderRealtimeStartInput,
  ProviderRealtimeStopInput,
  ProviderInstanceId,
  MessageId,
  ModelSelection,
  ProviderRespondToRequestInput,
  ProviderRespondToUserInputInput,
  ProviderRuntimeEvent,
  ProviderExternalThreadListInput,
  ProviderExternalThreadListResult,
  ProviderExternalThreadSnapshot,
  ProviderInteractionMode,
  ProviderSendTurnInput,
  ProviderSession,
  ProviderSessionStartInput,
  ProviderStartReviewInput,
  ProviderStartReviewResult,
  ProviderSteerTurnInput,
  ProviderStopSessionInput,
  RuntimeThreadGoalSnapshot,
  ThreadGoalStatus,
  ThreadId,
  TurnId,
  ProviderSubagentInputRequest,
  ProviderSubagentInputResult,
  ProviderCommandOutputInput,
  ProviderCommandOutputResult,
  ProviderSubagentTranscriptInput,
  ProviderSubagentTranscriptResult,
  SwarmReadMemberTranscriptInput,
  SwarmReadStateInput,
  SwarmReadStateResult,
  ProviderTurnStartResult,
  OrchestrationWorkflowRun,
  WorkflowCommandLocation,
  WorkflowReadRunFileResult,
  WorkflowRunFileKind,
  WorkflowSaveCommandResult,
  RuntimeTaskId,
  RuntimeMode,
  ProviderDriverKind,
} from "@threadlines/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type { ProviderAdapterError, ProviderServiceError } from "../Errors.ts";
import type {
  NativeSessionExport,
  NativeSessionImportInput,
  NativeSessionImportResult,
} from "../nativeSession.ts";
import type {
  ProviderAdapterCapabilities,
  ProviderAdapterShape,
  ProviderStopConfirmation,
} from "./ProviderAdapter.ts";
import type { ProviderProcessOwner } from "./ProviderAdapter.ts";
import type { ProviderInstanceRoutingInfo } from "./ProviderAdapterRegistry.ts";

/**
 * ProviderServiceShape - Service API for provider session and turn orchestration.
 */
/** One agent's running session, as `agentSession` finds it. */
export interface ProviderAgentSession {
  readonly adapter: ProviderAdapterShape<ProviderAdapterError>;
  /** The session key to address the adapter with. */
  readonly sessionKey: ThreadId;
  /** The provider's own id for the session's conversation, when it has one. */
  readonly providerThreadId: string | null;
}

export interface ProviderServiceShape {
  /**
   * Start a provider session.
   */
  readonly startSession: (
    threadId: ThreadId,
    input: ProviderSessionStartInput,
  ) => Effect.Effect<ProviderSession, ProviderServiceError>;

  /**
   * Starts a session before its first message, while the user types.
   * Reserves at once and starts in the
   * background, so it never holds up the caller. It isn't the thread's until something uses
   * it (`adoptEarlySession`, or any turn, goal, review or voice call): until
   * then its events should be ignored, and it stops on its own once the
   * typing stops. Answers what happened instead when it doesn't start: the
   * driver doesn't allow it, one is already waiting (renewed), another start
   * holds the key (busy), the limit is reached, or this checkout's starts did
   * something on their own.
   */
  readonly startEarlySession: (
    threadId: ThreadId,
    input: ProviderSessionStartInput & { readonly providerInstanceId: ProviderInstanceId },
  ) => Effect.Effect<
    "started" | "renewed" | "busy" | "limit" | "blocked" | "unsupported",
    ProviderServiceError
  >;

  /**
   * Best-effort zero-session-artifact standby pre-warming (process/server
   * initialization or metadata prefetch before `session/new` / `thread/start`)
   * for brand-new drafts, composer focus, project defaults, or drivers without
   * fresh `earlySessionStart`.
   */
  readonly warmUpStandby?: (
    threadId: ThreadId,
    input: ProviderSessionStartInput & {
      readonly providerInstanceId: ProviderInstanceId;
      readonly poolOnly?: boolean;
      /** Project root to check against checkout-level speculative warm-up blocks. */
      readonly projectCwd?: string;
    },
  ) => Effect.Effect<void>;

  /**
   * Evicts standby runtimes (and optionally releases per-directory caches and
   * watchers) bound to `cwd`. Used when retiring a standby worktree or handing
   * it off to a different draft thread.
   */
  readonly discardStandbysForCwd?: (
    cwd: string,
    options?: { readonly keepThreadId?: ThreadId },
  ) => Effect.Effect<void>;

  /**
   * Makes the key's early session the thread's, waiting for one still
   * starting. Returns it as it started, when there was one.
   */
  readonly adoptEarlySession: (threadId: ThreadId) => Effect.Effect<ProviderSession | undefined>;

  /** True while the key's runtime is an early session nobody has used. */
  readonly isEarlySession: (threadId: ThreadId) => Effect.Effect<boolean>;

  /**
   * The instance an early start for the key is still starting, if one is:
   * whoever adopts the session meanwhile waits for that start.
   */
  readonly earlyStartInFlight: (
    threadId: ThreadId,
  ) => Effect.Effect<ProviderInstanceId | undefined>;

  /**
   * An early session started work or asked the user something on its own:
   * stop it, and start no more early in that checkout on that instance.
   */
  readonly abandonEarlySession: (input: {
    readonly threadId: ThreadId;
    readonly reason: "turn_started" | "asked_user";
  }) => Effect.Effect<void>;

  readonly listExternalThreads: (
    input: ProviderExternalThreadListInput,
  ) => Effect.Effect<ProviderExternalThreadListResult, ProviderServiceError>;

  readonly readExternalThread: (input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly providerThreadId: string;
    readonly expectedCwd: string;
  }) => Effect.Effect<ProviderExternalThreadSnapshot, ProviderServiceError>;

  /**
   * Send a provider turn.
   */
  readonly sendTurn: (
    input: ProviderSendTurnInput & {
      /** Server-only check for messages queued while the provider was answering. */
      readonly suggestionReady?: Effect.Effect<boolean> | undefined;
    },
  ) => Effect.Effect<ProviderTurnStartResult, ProviderServiceError>;

  /**
   * Add user input to a running provider turn.
   */
  readonly steerTurn: (
    input: ProviderSteerTurnInput & {
      /** Server-only check for messages queued while the provider was answering. */
      readonly suggestionReady?: Effect.Effect<boolean> | undefined;
    },
  ) => Effect.Effect<ProviderTurnStartResult, ProviderServiceError>;

  /**
   * Start a native provider review on an active provider session.
   */
  readonly startReview: (
    input: ProviderStartReviewInput & {
      /** Server-only: suggest a next message after the review if this still holds when it ends. */
      readonly suggestionReady?: Effect.Effect<boolean> | undefined;
    },
  ) => Effect.Effect<ProviderStartReviewResult, ProviderServiceError>;

  /**
   * Interrupt a running provider turn.
   */
  readonly interruptTurn: (
    input: ProviderInterruptTurnInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  readonly realtimeStart?: (
    input: ProviderRealtimeStartInput,
  ) => Effect.Effect<void, ProviderServiceError>;
  readonly realtimeStop?: (
    input: ProviderRealtimeStopInput,
  ) => Effect.Effect<void, ProviderServiceError>;
  readonly realtimeAppendAudio?: (
    input: ProviderRealtimeAppendAudioInput,
  ) => Effect.Effect<void, ProviderServiceError>;
  readonly realtimeListVoices?: (
    input: ProviderRealtimeListVoicesInput,
  ) => Effect.Effect<ProviderRealtimeListVoicesResult, ProviderServiceError>;

  /**
   * Stop counting a live session's background commands as work it is
   * waiting on (see ProviderAdapter.releaseBackgroundCommands). Does nothing
   * when the session is not running or its driver has no such commands.
   */
  readonly releaseBackgroundCommands: (input: {
    readonly threadId: ThreadId;
  }) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Stop one background task in a live session (see
   * ProviderAdapter.stopBackgroundTask). False when the session is not
   * running, its driver can't stop one task, or it has no such task.
   */
  readonly stopBackgroundTask: (input: {
    readonly threadId: ThreadId;
    readonly taskId: RuntimeTaskId;
  }) => Effect.Effect<boolean, ProviderServiceError>;

  /**
   * A workflow run's files (see ProviderAdapter.workflowRuns), read through
   * the provider instance that ran it. Works with no session running.
   */
  readonly readWorkflowRunFile: (input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly run: OrchestrationWorkflowRun;
    readonly file: WorkflowRunFileKind;
  }) => Effect.Effect<WorkflowReadRunFileResult, ProviderServiceError>;
  readonly readWorkflowAgentTranscript: (input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly run: OrchestrationWorkflowRun;
    readonly agentId: string;
    readonly cwd?: string;
    readonly limit?: number;
    readonly offset?: number;
    readonly fromEnd?: boolean;
  }) => Effect.Effect<ProviderSubagentTranscriptResult, ProviderServiceError>;
  readonly saveWorkflowCommand: (input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly run: OrchestrationWorkflowRun;
    readonly location: WorkflowCommandLocation;
    readonly cwd: string;
    readonly overwrite: boolean;
    readonly dryRun: boolean;
  }) => Effect.Effect<WorkflowSaveCommandResult, ProviderServiceError>;

  /**
   * One provider instance's plugins or skills changed from Settings; tells its live sessions (see
   * ProviderAdapter.noteExtensionsChanged). Does nothing for drivers that notice on their own.
   */
  readonly noteExtensionsChanged: (input: {
    readonly providerInstanceId: ProviderInstanceId;
  }) => Effect.Effect<void>;

  /**
   * The native conversation one session key continues: its provider instance
   * and the provider's own thread or session id. From the live runtime when
   * there is one, else from the persisted binding. Null when there is none.
   */
  readonly readConversation: (input: { readonly threadId: ThreadId }) => Effect.Effect<{
    readonly providerInstanceId: ProviderInstanceId;
    readonly providerThreadId: string;
  } | null>;

  /**
   * Ask the active provider session to compact its context.
   */
  readonly compactContext: (input: {
    readonly threadId: ThreadId;
  }) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Attach or update a long-horizon goal on the thread's provider session.
   * Fields other than `threadId` are partial; omitted ones keep their
   * provider-side values. Returns the provider's authoritative goal state.
   */
  readonly setThreadGoal: (input: {
    readonly threadId: ThreadId;
    readonly objective?: string;
    readonly status?: ThreadGoalStatus;
    readonly tokenBudget?: number | null;
    /** The model the goal's work runs on, where the provider starts that
     *  work itself (Claude). */
    readonly modelSelection?: ModelSelection;
    /** What the agent reads ahead of the goal's work (a lead chat's role).
     *  See `ProviderSetThreadGoalInput.context`. */
    readonly context?: string;
    /** Who asked; the user when absent. See `ProviderSetThreadGoalInput.origin`. */
    readonly origin?: "user" | "automatic";
    /** Persisted counters to preserve when hydrating a managed goal after restart. */
    readonly restore?: {
      readonly tokensUsed: number;
      readonly timeUsedSeconds: number;
      readonly checks?: number;
      readonly createdAt: string;
    };
  }) => Effect.Effect<RuntimeThreadGoalSnapshot, ProviderServiceError>;

  /**
   * The goal the thread's live provider session holds, as the provider says
   * it; null when it holds none, or there is no live goal-capable session.
   * Never recovers a cold session.
   */
  readonly getThreadGoal: (input: {
    readonly threadId: ThreadId;
  }) => Effect.Effect<RuntimeThreadGoalSnapshot | null, ProviderServiceError>;

  /**
   * Pause an active goal before stopping its live provider session.
   * Never recovers a cold session. Returns the authoritative provider state
   * (still active where goals cannot pause), or null when there is no live
   * goal-capable session.
   */
  readonly pauseThreadGoalForStop: (input: {
    readonly threadId: ThreadId;
  }) => Effect.Effect<RuntimeThreadGoalSnapshot | null, ProviderServiceError>;

  /**
   * Detach the thread's goal.
   */
  readonly clearThreadGoal: (input: {
    readonly threadId: ThreadId;
  }) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Dispatch the next pending prompt for a Threadlines-managed goal turn
   * (start, resume, or continuation). Called from the thread's serialized
   * orchestration worker once admission guards pass. No-op (`dispatched: false`)
   * when no managed goal prompt is pending or a turn is already running.
   */
  readonly dispatchManagedGoalTurn?: (input: {
    readonly threadId: ThreadId;
    readonly interactionMode?: ProviderInteractionMode;
    readonly modelSelection?: ModelSelection;
    readonly context?: string;
    readonly contextAttachments?: ReadonlyArray<ChatAttachment>;
  }) => Effect.Effect<
    { readonly dispatched: boolean; readonly turnId?: TurnId; readonly undelivered?: true },
    ProviderServiceError
  >;

  /**
   * Respond to a provider approval request.
   */
  readonly respondToRequest: (
    input: ProviderRespondToRequestInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Respond to a provider structured user-input request.
   */
  readonly respondToUserInput: (
    input: ProviderRespondToUserInputInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Stop a provider session.
   */
  readonly stopSession: (
    input: ProviderStopSessionInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Stop a provider session only if it is still idle and matches the evaluated
   * runtime generation under the session's lifecycle gate. Returns false when
   * new work, a replacement runtime, or protected background work won the race.
   */
  readonly stopIdleSession?: (input: {
    readonly threadId: ThreadId;
    readonly expectedCreatedAt?: string;
    readonly expectedUpdatedAt?: string;
    readonly expectNoLiveSession?: boolean;
    readonly maxUpdatedAt?: string;
    readonly allowPendingBackgroundTasks?: boolean;
    readonly requireLiveSession?: boolean;
    readonly requireResumable?: boolean;
    readonly beforeStop?: () => Effect.Effect<void>;
    readonly afterStop?: () => Effect.Effect<void>;
  }) => Effect.Effect<boolean, ProviderServiceError>;

  /**
   * List active provider sessions.
   *
   * Aggregates runtime session lists from all registered adapters.
   */
  readonly listSessions: () => Effect.Effect<ReadonlyArray<ProviderSession>>;

  /**
   * Look up one active provider session by canonical session key without
   * scanning every provider adapter or persisted binding.
   */
  readonly getSession?: (threadId: ThreadId) => Effect.Effect<ProviderSession | undefined>;

  /**
   * Ends every runtime of a thread and proves it gone, before the thread
   * moves to another computer:
   * each session whose key belongs to the thread (its own agent,
   * room agents, side answers, early starts) is stopped, then every driver
   * confirms its processes, and what they started, exited. `unconfirmed`
   * when any can't be proven, with why. It doesn't fence the thread: the
   * caller must already have stopped new sessions (ThreadSessionAdmission).
   */
  readonly quiesceThread: (threadId: ThreadId) => Effect.Effect<ProviderStopConfirmation>;

  /**
   * The thread's own agent session, to carry with the thread to another
   * computer: read from its saved binding
   * through the driver that wrote it. Null when the thread has none, or its
   * driver can't carry one. Read while the thread is quiesced and fenced,
   * so its files no longer change.
   */
  readonly exportNativeSession: (threadId: ThreadId) => Effect.Effect<NativeSessionExport | null>;

  /**
   * Writes a session another computer carried into `instanceId`'s own home
   * (its driver's `importNativeSession`). Refused when the instance's driver
   * can't take one.
   */
  readonly importNativeSession: (
    input: NativeSessionImportInput & { readonly instanceId: ProviderInstanceId },
  ) => Effect.Effect<NativeSessionImportResult>;

  /**
   * Binds a thread to an imported session: its next start on `instanceId`
   * resumes `cursor`. No runtime starts now.
   */
  readonly adoptNativeSession: (input: {
    readonly threadId: ThreadId;
    readonly instanceId: ProviderInstanceId;
    readonly cursor: unknown;
    readonly runtimeMode: RuntimeMode;
  }) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Takes back the binding `adoptNativeSession` wrote for a thread whose move
   * didn't land here: the thread never came to exist, so its binding goes.
   */
  readonly forgetNativeSession: (threadId: ThreadId) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Ends the thread's own agent session and forgets its resume cursor, so the
   * next start opens a new conversation: a carried session that can't be
   * used here.
   */
  readonly dropResumeCursor: (threadId: ThreadId) => Effect.Effect<void, ProviderServiceError>;

  /**
   * The thread's history went out to the agent of this session key, in a
   * prompt the session that started at `sessionCreatedAt`
   * (ProviderSession.createdAt) wrote to the agent (a send whose result
   * says neither `contextDeferred` nor `undelivered`). Its
   * binding stops owing the history (`historyOwed`), so later starts resume
   * the conversation, but only while the binding still holds that session: a
   * late word from an older session clears nothing.
   */
  readonly noteHistoryDelivered: (input: {
    readonly threadId: ThreadId;
    readonly sessionCreatedAt: string;
  }) => Effect.Effect<void>;

  /**
   * Read capabilities for the adapter bound to a configured provider instance.
   */
  readonly getCapabilities: (
    instanceId: ProviderInstanceId,
    goal?: Pick<RuntimeThreadGoalSnapshot, "checks"> | null,
  ) => Effect.Effect<ProviderAdapterCapabilities, ProviderServiceError>;

  readonly getInstanceInfo: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ProviderInstanceRoutingInfo, ProviderServiceError>;

  /**
   * Roll back provider conversation state by a number of turns.
   * `conversationRolledBack` is false when the provider cannot forget turns
   * (see `ProviderAdapterCapabilities.conversationRollback`). An agent that
   * forgets by starting over (`new-session`) has its running work stopped
   * (its process ended if a cancel can't) and its saved conversation
   * forgotten in the thread's binding; nothing is started for it. It fails
   * when the agent couldn't be found or stopped, so nothing of it can be
   * known to have stopped writing; it answers false when it stopped but the
   * binding couldn't be written.
   */
  readonly rollbackConversation: (input: {
    readonly threadId: ThreadId;
    readonly numTurns: number;
    readonly targetUserMessageId?: MessageId;
  }) => Effect.Effect<{ readonly conversationRolledBack: boolean }, ProviderServiceError>;

  /**
   * Read a spawned subagent's nested transcript for on-demand display.
   * Fails cleanly when the routed driver has no transcript support.
   */
  readonly readSubagentTranscript: (
    input: ProviderSubagentTranscriptInput,
  ) => Effect.Effect<ProviderSubagentTranscriptResult, ProviderServiceError>;

  /**
   * Read on-disk native swarm snapshots for a thread without starting stopped
   * sessions. Returns an empty list when no provider on the thread has a swarm.
   */
  readonly readSwarmState: (
    input: SwarmReadStateInput,
  ) => Effect.Effect<SwarmReadStateResult, ProviderServiceError>;

  /**
   * Read one swarm member's transcript by stable `(swarmId, memberId)` without
   * starting a stopped coordinator session.
   */
  readonly readSwarmMemberTranscript: (
    input: SwarmReadMemberTranscriptInput,
  ) => Effect.Effect<ProviderSubagentTranscriptResult, ProviderServiceError>;

  /**
   * What a command one of the thread's agents is running now has printed
   * (see the adapter's `readCommandOutput`). Never starts a session; answers
   * `unavailable` when no live one can read it.
   */
  readonly readCommandOutput: (
    input: ProviderCommandOutputInput,
  ) => Effect.Effect<ProviderCommandOutputResult, ProviderServiceError>;

  /**
   * The running session of one agent of a thread, by its session key, for an
   * operation that must reach exactly that agent's runtime (an MCP app card
   * calling the MCP server its agent used). `recover`
   * starts the session again from its binding; otherwise a session that is
   * not running answers null, as does one bound to another provider instance
   * than `providerInstanceId`.
   */
  readonly agentSession: (input: {
    readonly sessionKey: ThreadId;
    readonly providerInstanceId: ProviderInstanceId | null;
    readonly recover: boolean;
  }) => Effect.Effect<ProviderAgentSession | null, ProviderServiceError>;

  /** Send a user message straight to a spawned subagent (see the adapter's
   *  `sendSubagentInput`). */
  readonly sendSubagentInput: (
    input: ProviderSubagentInputRequest,
  ) => Effect.Effect<ProviderSubagentInputResult, ProviderServiceError>;

  /**
   * Delete provider-owned runtime state for a thread.
   *
   * Providers with native transcript deletion should remove that transcript;
   * unsupported providers stop any active runtime and clear the persisted
   * binding so deleted Threadlines threads are not recovered later.
   */
  readonly deleteThread: (input: {
    readonly threadId: ThreadId;
  }) => Effect.Effect<void, ProviderServiceError>;

  /**
   * Measures on-disk provider stored sessions that deleting `threadIds` would
   * remove, deduplicated by path across the whole batch, and lists thread IDs
   * whose providers use native deletion without a local byte hook.
   */
  readonly inspectThreadStoredSessions?: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ProviderThreadStoredSessionsInspection>;

  /**
   * Every agent process the drivers run now, and whose it is, with the
   * driver that runs it (ProviderAdapterShape.listProcesses). A driver that
   * can't say contributes nothing.
   */
  readonly listAgentProcesses: Effect.Effect<ReadonlyArray<ProviderListedProcess>>;

  /**
   * Strict variant of {@link listAgentProcesses} that reports `complete: false`
   * if any driver fails to enumerate its live processes, used by fail-closed
   * callers such as automatic worktree cleanup.
   */
  readonly listAgentProcessesStrict?: Effect.Effect<{
    readonly complete: boolean;
    readonly processes: ReadonlyArray<ProviderListedProcess>;
  }>;

  /**
   * Canonical provider runtime event stream.
   *
   * Fan-out is owned by ProviderService (not by a standalone event-bus service).
   */
  readonly streamEvents: Stream.Stream<ProviderRuntimeEvent>;
}

/** One process from {@link ProviderServiceShape.listAgentProcesses}. */
export type ProviderListedProcess = ProviderProcessOwner & {
  readonly provider: ProviderDriverKind;
};

/** One deduplicated stored-session file/directory and the threads that own it. */
export interface ProviderStoredSessionTarget {
  readonly path: string;
  readonly bytes: number;
  readonly threadIds: ReadonlyArray<ThreadId>;
}

/** Result of {@link ProviderServiceShape.inspectThreadStoredSessions}. */
export interface ProviderThreadStoredSessionsInspection {
  readonly targets: ReadonlyArray<ProviderStoredSessionTarget>;
  readonly unmeasuredThreadIds: ReadonlyArray<ThreadId>;
}

/**
 * ProviderService - Service tag for provider orchestration.
 */
export class ProviderService extends Context.Service<ProviderService, ProviderServiceShape>()(
  "threadlines/provider/Services/ProviderService",
) {}
