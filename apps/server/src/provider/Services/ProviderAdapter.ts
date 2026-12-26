/**
 * ProviderAdapter - Provider-specific runtime adapter contract.
 *
 * Defines the provider-native session/protocol operations that `ProviderService`
 * routes to after resolving the target provider. Implementations should focus
 * on provider behavior only and avoid cross-provider orchestration concerns.
 *
 * @module ProviderAdapter
 */
import type {
  ApprovalRequestId,
  ProviderApprovalDecision,
  ProviderDriverKind,
  ProviderUserInputAnswers,
  ProviderRuntimeEvent,
  UserInputUnanswered,
  ProviderExternalThreadListInput,
  ProviderExternalThreadListResult,
  ProviderExternalThreadSnapshot,
  ProviderStartReviewInput,
  ProviderStartReviewResult,
  ProviderSendTurnInput,
  ProviderSession,
  ProviderSessionStartInput,
  ProviderRealtimeAppendAudioInput,
  ProviderRealtimeListVoicesResult,
  ProviderRealtimeOutputModality,
  ProviderSubagentInputRequest,
  ProviderSubagentInputResult,
  McpAppToolResult,
  ProviderSubagentTranscriptInput,
  ProviderSubagentTranscriptResult,
  ProviderSteerTurnInput,
  MessageId,
  ModelSelection,
  RuntimeThreadGoalSnapshot,
  ThreadGoalStatus,
  ThreadId,
  ProviderTurnStartResult,
  TurnId,
  RuntimeTaskId,
} from "@threadlines/contracts";
import type { McpResourceContent, McpToolUi } from "@threadlines/shared/mcpApps";
import type {
  OrchestrationWorkflowRun,
  SwarmSnapshot,
  WorkflowCommandLocation,
  WorkflowReadRunFileResult,
  WorkflowRunFileKind,
  WorkflowSaveCommandResult,
} from "@threadlines/contracts";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type {
  NativeSessionExport,
  NativeSessionImportInput,
  NativeSessionImportResult,
} from "../nativeSession.ts";

export type ProviderSessionModelSwitchMode = "in-session" | "unsupported";
export type ProviderManualContextCompactionMode = "supported" | "unsupported";
export type ProviderActiveTurnSteeringMode = "supported" | "unsupported";
export type ProviderReviewStartMode = "supported" | "unsupported";
export type ProviderThreadGoalsMode = "supported" | "unsupported";
export type ProviderNativeThreadForkMode = "supported" | "unsupported";
export type ProviderRealtimeVoiceMode = "supported" | "unsupported";

/** Partial goal update: omitted fields keep their provider-side values. */
/** A running command's output as an adapter reads it, before keys are hidden and it is cut. */
export type ProviderAdapterCommandOutput =
  | { readonly status: "running"; readonly output: string; readonly totalBytes: number }
  | { readonly status: "pending" | "unavailable" };

export interface ProviderSetThreadGoalInput {
  readonly threadId: ThreadId;
  readonly objective?: string;
  readonly status?: ThreadGoalStatus;
  readonly tokenBudget?: number | null;
  /** Who asked: the user, or Threadlines itself (pausing a goal before it
   *  stops a session). Codex records only the user's edits in the model's
   *  history. */
  readonly origin: "user" | "automatic";
  /** The model the goal's work should run on, for providers that start that
   *  work as a turn of their own (Claude). */
  readonly modelSelection?: ModelSelection;
  /** What the agent reads ahead of the goal's work (a lead chat's role), as
   *  a turn start would carry it. Never part of the objective. A driver puts
   *  it in the agent's history without a turn of its own, or drops it when it
   *  has no way to. */
  readonly context?: string;
}

export interface ProviderAdapterCapabilities {
  /**
   * Declares whether changing the model on an existing session is supported.
   */
  readonly sessionModelSwitch: ProviderSessionModelSwitchMode;

  /**
   * Declares whether this adapter can ask the provider to compact context on demand.
   */
  readonly manualContextCompaction?: ProviderManualContextCompactionMode;

  /**
   * Declares whether this adapter can add user input to the active running turn.
   */
  readonly activeTurnSteering?: ProviderActiveTurnSteeringMode;

  /**
   * Declares whether this adapter can start native provider code reviews.
   */
  readonly reviewStart?: ProviderReviewStartMode;

  /**
   * Declares whether this adapter supports long-horizon thread goals
   * (Codex and Claude goal mode).
   */
  readonly threadGoals?: ProviderThreadGoalsMode;

  /**
   * The provider keeps a session's own queued work in a server of its own,
   * past the runtime (OpenCode): stopping the runtime doesn't end what it
   * left, so outside work's mark clears only at a quiet fresh start
   * (`quietResume`), never at a stop.
   */
  readonly sessionOutlivesRuntime?: boolean;

  /**
   * Declares whether a supported goal can be paused and resumed. Absent means
   * it can. Claude's goals cannot: they survive a stopped session as they are.
   */
  readonly threadGoalPause?: ProviderThreadGoalsMode;

  /**
   * Declares whether a supported goal takes a token budget. Absent means it
   * does. Claude's don't: a goal with one arrives paused when a thread moves
   * to it.
   */
  readonly threadGoalBudget?: ProviderThreadGoalsMode;

  /**
   * True when `ProviderService` provides Threadlines' managed multi-turn goal
   * loop for this adapter (adapters without native `threadGoals: "supported"`).
   */
  readonly managedThreadGoals?: boolean;

  /**
   * Declares whether the agent sets itself times to come back (check-backs:
   * Claude's ScheduleWakeup and CronCreate). Absent means it doesn't.
   */
  readonly checkBacks?: ProviderThreadGoalsMode;

  /**
   * Declares whether this adapter can open a session as a provider-side fork
   * of another thread's history (`ProviderSessionStartInput.forkFrom`).
   */
  readonly nativeThreadFork?: ProviderNativeThreadForkMode;

  /** Declares support for Codex-style thread realtime voice sessions. */
  readonly realtimeVoice?: ProviderRealtimeVoiceMode;

  /**
   * Whether `rollbackThread` rewinds the provider's own conversation. `none`
   * (most ACP agents) trims only Threadlines' turn list: the agent still
   * remembers the reverted turns, and a revert says so. Default `native`. A
   * rollback's own `conversationRolledBack` overrides it, for an agent that
   * can rewind only to the turns it knows the positions of (Grok).
   * `new-session` (Antigravity): `rollbackThread` stops the running work and
   * ends the session, and ProviderService forgets the saved conversation in
   * the thread's binding, so the next turn opens a new one seeded with the
   * turns kept. A revert stops it before restoring files, and reaches it with
   * no runtime live without starting one.
   */
  readonly conversationRollback?: "native" | "none" | "new-session";

  /**
   * Whether a session may be started before its first message, while the user
   * is still typing (`ProviderService.startEarlySession`).
   * - `"supported"`: may start both resumed and fresh early sessions.
   * - `"resume-only"`: may start early only when reopening an existing native
   *   conversation with a usable resume cursor (never creates a blank session
   *   on disk if the user abandons the draft).
   * - `"unsupported"` / absent: never started early.
   */
  readonly earlySessionStart?: "supported" | "resume-only" | "unsupported";
}

export interface ProviderThreadTurnSnapshot {
  readonly id: TurnId;
  readonly items: ReadonlyArray<unknown>;
}

export interface ProviderThreadSnapshot {
  readonly threadId: ThreadId;
  readonly turns: ReadonlyArray<ProviderThreadTurnSnapshot>;
  /**
   * From `rollbackThread`: whether the provider's own conversation forgot the
   * turns this time. Absent: as `capabilities.conversationRollback` says.
   */
  readonly conversationRolledBack?: boolean;
}

export interface ProviderRollbackThreadOptions {
  /**
   * Provider-native file rewind target. For providers that checkpoint files at
   * user-message boundaries, this is the first user message being removed by
   * the rollback.
   */
  readonly targetUserMessageId?: MessageId;
}

/** Added by `ProviderService` from the session's folder. Never persisted. */
export interface ProviderAdapterWorktreeInput {
  /**
   * The worktree's own ports, for the environment of an agent program that
   * serves this session alone. `projectInstructions` says the same in words,
   * for the agents whose program is shared or was started ahead of time.
   */
  readonly worktreeEnvironment?: Readonly<Record<string, string>>;
}

export type ProviderAdapterSessionStartInput = ProviderSessionStartInput &
  ProviderAdapterWorktreeInput & {
    /**
     * True only when `ProviderService.startEarlySession` starts a session
     * speculatively before Send. Adapters must never auto-approve permissions or
     * persist user-facing CLI defaults while awaiting the first turn.
     */
    readonly speculativeEarlyStart?: boolean;
    /**
     * Persisted working directory of the binding that owns `resumeCursor`, when
     * known. Lets cwd-bound adapters detect a checkout switch even for legacy
     * cursors saved before the cursor itself stored `cwd`.
     */
    readonly resumeCursorCwd?: string;
    /**
     * Persisted working directory of the source binding matched for `forkFrom`,
     * when known. Lets cwd-bound adapters refuse cross-checkout native forks
     * even for legacy source cursors that omitted `cwd`.
     */
    readonly forkSourceCwd?: string;
  };

export type ProviderAdapterWarmUpStandbyInput = ProviderSessionStartInput &
  ProviderAdapterWorktreeInput & {
    /**
     * True for provider-level hints (such as `project.created`) with no real
     * thread id: only transferable pool or shared-server adapters should warm.
     */
    readonly poolOnly?: boolean;
  };

export interface ProviderAdapterShape<TError> {
  /**
   * Provider kind implemented by this adapter.
   */
  readonly provider: ProviderDriverKind;
  readonly capabilities: ProviderAdapterCapabilities;
  /** Some native goal commands cannot carry the context a new goal needs. */
  readonly needsManagedGoal?: (
    threadId: ThreadId,
    context?: string,
    tokenBudget?: number | null,
  ) => boolean;

  /**
   * `sendTurn` and `steerTurn` send their input's `deviceNote` their own way.
   * Absent: the provider service puts the note in front of `input` before the
   * adapter sees it (`withDeviceNoteInFront`).
   */
  readonly sendsDeviceNote?: true;
  /**
   * `sendTurn` handles `contextAttachments` itself (so it can withhold them
   * whenever it defers the context preamble on a typed slash command).
   * Absent: the provider service merges `contextAttachments` into `attachments`
   * before the adapter sees the turn (`withMergedContextAttachments`).
   */
  readonly defersContextAttachments?: true;

  /**
   * Start a provider-backed session.
   */
  readonly startSession: (
    input: ProviderAdapterSessionStartInput,
  ) => Effect.Effect<ProviderSession, TError>;

  /**
   * Optional zero-session-artifact pre-warming while the user types or focuses
   * the composer (process spawn + handshake, server/catalog warm-up, or
   * pre-spawn metadata checks) without creating any provider conversation on
   * disk.
   */
  readonly warmUpStandby?: (input: ProviderAdapterWarmUpStandbyInput) => Effect.Effect<void>;

  /**
   * Optional eviction hook for `ProviderService`'s server-wide standby budget:
   * discards one thread-scoped standby or all pooled standbys on this adapter.
   */
  readonly discardStandby?: (
    key: ThreadId | "pool",
    options?: { readonly awaitInterrupt?: boolean },
  ) => Effect.Effect<void>;

  /**
   * Optional teardown hook to release any per-directory cached state or file
   * watchers (e.g. Cursor SDK prewarm leases or OpenCode directory catalogs)
   * before an ephemeral standby worktree directory is retired and deleted.
   */
  readonly releaseCwdCache?: (cwd: string) => Effect.Effect<void>;

  /**
   * Standby pool sharing scope for process-holding adapters that implement
   * `discardStandby`: `"thread"` (default) binds a standby to one thread and
   * cwd; `"cwd"` shares one pooled process per cwd; `"process"` shares one
   * pooled process across cwds and can warm without a cwd.
   */
  readonly standbyPoolScope?: "thread" | "cwd" | "process";

  /** Discover root conversations stored by this provider outside Threadlines. */
  readonly listExternalThreads?: (
    input: ProviderExternalThreadListInput,
  ) => Effect.Effect<ProviderExternalThreadListResult, TError>;

  /** Read and compatibility-check one external conversation before import. */
  readonly readExternalThread?: (input: {
    readonly providerThreadId: string;
    readonly expectedCwd: string;
  }) => Effect.Effect<ProviderExternalThreadSnapshot, TError>;

  /**
   * Send a turn to an active provider session.
   */
  readonly sendTurn: (
    input: ProviderSendTurnInput & {
      /** Server-only check for messages queued while the provider was answering. */
      readonly suggestionReady?: Effect.Effect<boolean> | undefined;
    },
  ) => Effect.Effect<ProviderTurnStartResult, TError>;

  /**
   * Add user input to the active provider turn.
   *
   * Unsupported adapters should omit this method and leave
   * `capabilities.activeTurnSteering` unset or `"unsupported"`.
   */
  readonly steerTurn?: (
    input: ProviderSteerTurnInput & {
      /** Server-only check for messages queued while the provider was answering. */
      readonly suggestionReady?: Effect.Effect<boolean> | undefined;
    },
  ) => Effect.Effect<ProviderTurnStartResult, TError>;

  /**
   * Start a native provider review against an active provider session.
   */
  readonly startReview?: (
    input: ProviderStartReviewInput & {
      /** Server-only: suggest a next message after the review if this still holds when it ends. */
      readonly suggestionReady?: Effect.Effect<boolean> | undefined;
    },
  ) => Effect.Effect<ProviderStartReviewResult, TError>;

  /**
   * Interrupt an active turn. One call must stop everything: input steered
   * into the turn that the provider has not consumed yet is discarded, not
   * started as a new turn. The turn settles as `interrupted`, never as a
   * failure or runtime error, even when the provider reports the stop in
   * error form.
   */
  readonly interruptTurn: (threadId: ThreadId, turnId?: TurnId) => Effect.Effect<void, TError>;

  readonly realtimeStart?: (
    threadId: ThreadId,
    options?: { readonly outputModality?: ProviderRealtimeOutputModality },
  ) => Effect.Effect<void, TError>;
  readonly realtimeStop?: (threadId: ThreadId) => Effect.Effect<void, TError>;
  readonly realtimeAppendAudio?: (
    input: ProviderRealtimeAppendAudioInput,
  ) => Effect.Effect<void, TError>;
  readonly realtimeListVoices?: (
    threadId: ThreadId,
  ) => Effect.Effect<ProviderRealtimeListVoicesResult, TError>;

  /**
   * Ask the provider to summarize older context for an active session.
   *
   * Unsupported adapters should omit this method and leave
   * `capabilities.manualContextCompaction` unset or `"unsupported"`.
   */
  readonly compactContext?: (threadId: ThreadId) => Effect.Effect<void, TError>;

  /**
   * The user moved on to another agent while background commands this
   * session started are still running: stop counting them all as work the
   * agent is waiting on. (The user's next message to this same agent stops
   * counting only the ones that have run for long, leftRunningCommands.ts.)
   * Background agents keep counting. Drivers without background commands
   * omit it.
   */
  readonly releaseBackgroundCommands?: (threadId: ThreadId) => Effect.Effect<void, TError>;

  /**
   * Stops one background task (an agent, a workflow, a command) this session
   * started, leaving the session and its other tasks running. Resolves to
   * false when the session has no such task. The task's end comes back as the
   * usual `task.completed`. Drivers that set `stoppable` on `task.started`
   * implement it; others omit it.
   */
  readonly stopBackgroundTask?: (
    threadId: ThreadId,
    taskId: RuntimeTaskId,
  ) => Effect.Effect<boolean, TError>;

  /**
   * Plugins or skills changed outside the sessions, from Settings. Drivers whose live sessions do
   * not notice such changes on their own apply them, no later than each session's next turn.
   * Drivers whose runtime watches for changes itself omit it.
   */
  readonly noteExtensionsChanged?: () => Effect.Effect<void>;

  /**
   * Attach or update a long-horizon goal on the thread's provider session.
   * Optional; must be present when `capabilities.threadGoals` is
   * `"supported"`. Returns the provider's authoritative goal state.
   */
  readonly setThreadGoal?: (
    input: ProviderSetThreadGoalInput,
  ) => Effect.Effect<RuntimeThreadGoalSnapshot, TError>;

  /**
   * Read the provider's authoritative goal state without mutating it.
   * Optional; must be present when `capabilities.threadGoals` is `"supported"`.
   */
  readonly getThreadGoal?: (
    threadId: ThreadId,
  ) => Effect.Effect<RuntimeThreadGoalSnapshot | null, TError>;

  /**
   * Detach the thread's goal. Optional; see `setThreadGoal`.
   */
  readonly clearThreadGoal?: (threadId: ThreadId) => Effect.Effect<void, TError>;

  /**
   * Respond to an interactive approval request.
   */
  readonly respondToRequest: (
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Effect.Effect<void, TError>;

  /**
   * Respond to a structured user-input request. `answers` covers every
   * question, the unanswered ones in words the agent reads; `unanswered` says
   * which those were and how (skipped, closed, answered in chat), for a
   * provider that records it alongside the answer. `pastes` are the parts of
   * a chat reply the user brought in (ProviderRespondToUserInputInput.pastes),
   * and `answeredBy` the agent that answered in the user's place.
   */
  readonly respondToUserInput: (
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    answers: ProviderUserInputAnswers,
    unanswered?: UserInputUnanswered,
    pastes?: ReadonlyArray<string>,
    answeredBy?: string,
  ) => Effect.Effect<void, TError>;

  /**
   * Stop one provider session.
   */
  readonly stopSession: (threadId: ThreadId) => Effect.Effect<void, TError>;

  /**
   * List currently active provider sessions for this adapter.
   */
  readonly listSessions: () => Effect.Effect<ReadonlyArray<ProviderSession>>;

  /**
   * Check whether this adapter owns an active session id.
   */
  readonly hasSession: (threadId: ThreadId) => Effect.Effect<boolean>;

  /**
   * Resolves once no runtime of this session key can still act: at once when
   * none exists, otherwise once the runtime's process (with every child
   * process it started) is gone. `hasSession` turns false as soon as a stop
   * begins, so a caller that must not touch files the agent may still hold
   * open (a revert) waits on this after asking for the stop; a live runtime
   * is waited on until something stops it. Never fails. Absent: a stopped
   * session is gone when `stopSession` returns.
   */
  readonly whenStopped?: (threadId: ThreadId) => Effect.Effect<void>;

  /**
   * Read a provider thread snapshot.
   */
  readonly readThread: (threadId: ThreadId) => Effect.Effect<ProviderThreadSnapshot, TError>;

  /**
   * Roll back a provider thread by N turns.
   */
  readonly rollbackThread: (
    threadId: ThreadId,
    numTurns: number,
    options?: ProviderRollbackThreadOptions,
  ) => Effect.Effect<ProviderThreadSnapshot, TError>;

  /**
   * Permanently delete the provider-native transcript/thread when supported.
   *
   * Adapters that do not expose a provider-side delete operation should leave
   * this undefined; ProviderService falls back to stopping their runtime
   * session while still clearing Threadlines' persisted runtime binding.
   */
  readonly deleteThread?: (threadId: ThreadId) => Effect.Effect<void, TError>;

  /**
   * Deletes on-disk conversation state for a deleted or retired thread session
   * without spawning a stopped agent process. `protectedCursors` carries the
   * resume cursors still held by other live threads on the same provider
   * instance so shared records are never removed.
   */
  readonly deleteStoredSession?: (input: {
    readonly resumeCursor: unknown;
    readonly protectedCursors: ReadonlyArray<unknown>;
  }) => Effect.Effect<void>;

  /**
   * Lists the on-disk paths and logical byte sizes that `deleteStoredSession`
   * would remove for `resumeCursor`, respecting `protectedCursors`.
   */
  readonly measureStoredSession?: (input: {
    readonly resumeCursor: unknown;
    readonly protectedCursors: ReadonlyArray<unknown>;
  }) => Effect.Effect<ReadonlyArray<StoredSessionFileTarget>>;

  /**
   * A moved thread's session, to carry it to another computer:
   * the files its resume cursor needs in
   * this instance's home, and the cursor to send. Null when it has none
   * here. Only drivers whose sessions are files (Claude, Codex, Pi) have it;
   * the others' moved threads get a summary.
   */
  readonly exportNativeSession?: (input: {
    readonly resumeCursor: unknown;
  }) => Effect.Effect<NativeSessionExport | null>;

  /**
   * Writes a session another computer carried into this instance's own
   * home, every path named from the cursor's session id with this driver's
   * layout, and returns the cursor that resumes it here. Refused, nothing
   * of it stays: a file it can't place, or a destination someone else's
   * file already holds.
   */
  readonly importNativeSession?: (
    input: NativeSessionImportInput,
  ) => Effect.Effect<NativeSessionImportResult>;

  /**
   * A workflow run's files, from the folders the run itself named: its
   * script, its result, one agent's transcript, and saving the script as a
   * command. Needs no live session, so a run stays readable after a restart
   * or a switch to another provider. Drivers without workflow runs omit it.
   */
  readonly workflowRuns?: {
    readonly readRunFile: (input: {
      readonly run: OrchestrationWorkflowRun;
      readonly file: WorkflowRunFileKind;
    }) => Effect.Effect<WorkflowReadRunFileResult, TError>;
    readonly readAgentTranscript: (input: {
      readonly run: OrchestrationWorkflowRun;
      readonly agentId: string;
      /** The thread's checkout, for showing paths relative to it. */
      readonly cwd?: string;
      readonly limit?: number;
      readonly offset?: number;
      readonly fromEnd?: boolean;
    }) => Effect.Effect<ProviderSubagentTranscriptResult, TError>;
    readonly saveCommand: (input: {
      readonly run: OrchestrationWorkflowRun;
      readonly location: WorkflowCommandLocation;
      /** The thread's checkout: a project command goes in its repository. */
      readonly cwd: string;
      readonly overwrite: boolean;
      readonly dryRun: boolean;
    }) => Effect.Effect<WorkflowSaveCommandResult, TError>;
  };

  /**
   * Read a spawned subagent's nested transcript for on-demand display.
   * Optional: drivers without provider-side subagent transcripts omit it.
   */
  readonly readSubagentTranscript?: (
    threadId: ThreadId,
    input: ProviderSubagentTranscriptInput,
  ) => Effect.Effect<ProviderSubagentTranscriptResult, TError>;

  /**
   * Native swarm board/roster snapshot and per-member transcript reads.
   * Works without a live session when a persisted `resumeCursor` is supplied.
   */
  readonly swarm?: {
    readonly readState: (input: {
      readonly threadId: ThreadId;
      readonly resumeCursor?: unknown;
      readonly swarmId?: string;
      readonly postLimit?: number;
      readonly aroundSeq?: number;
      readonly scrubText?: (text: string) => string;
    }) => Effect.Effect<SwarmSnapshot | undefined, TError>;
    readonly readMemberTranscript: (input: {
      readonly threadId: ThreadId;
      readonly resumeCursor?: unknown;
      readonly swarmId: string;
      readonly memberId: string;
      readonly limit?: number;
      readonly offset?: number;
      readonly fromEnd?: boolean;
    }) => Effect.Effect<ProviderSubagentTranscriptResult, TError>;
  };

  /**
   * What a command the session is running now has printed so far, by the
   * tool call that started it, whole: ProviderService hides saved keys in it
   * before cutting it to its end. Optional: drivers whose output already
   * streams as `command_output` deltas omit it. Answers `unavailable` for a
   * tool call the session doesn't know, so another session can be asked.
   */
  readonly readCommandOutput?: (
    threadId: ThreadId,
    toolCallId: string,
  ) => Effect.Effect<ProviderAdapterCommandOutput, TError>;

  /**
   * MCP Apps, through the session's own MCP client and
   * with no model turn. Optional: providers whose runtime cannot reach its
   * MCP servers outside a turn omit them.
   *
   * - `readMcpResource`: a server's `ui://` resource, as `resources/read`
   *   returns its contents.
   * - `callMcpTool`: a tool on a server, with no approval prompt (the caller
   *   has already decided it may run).
   * - `readMcpToolUi`: a tool's app metadata as its server declares it now;
   *   null for a tool that declares none, undefined when the runtime cannot
   *   say.
   */
  readonly readMcpResource?: (
    threadId: ThreadId,
    input: { readonly server: string; readonly uri: string },
  ) => Effect.Effect<ReadonlyArray<McpResourceContent>, TError>;
  readonly callMcpTool?: (
    threadId: ThreadId,
    input: {
      readonly server: string;
      readonly tool: string;
      readonly arguments: Readonly<Record<string, unknown>>;
    },
  ) => Effect.Effect<McpAppToolResult, TError>;
  readonly readMcpToolUi?: (
    threadId: ThreadId,
    input: { readonly server: string; readonly tool: string },
  ) => Effect.Effect<McpToolUi | null | undefined, TError>;

  /**
   * Send a user message straight to a spawned subagent, starting a turn on
   * its own thread. Optional: only providers whose runtime accepts direct
   * input to a child (Codex) implement it.
   */
  readonly sendSubagentInput?: (
    threadId: ThreadId,
    input: ProviderSubagentInputRequest,
  ) => Effect.Effect<ProviderSubagentInputResult, TError>;

  /**
   * Stop all sessions owned by this adapter.
   */
  readonly stopAll: () => Effect.Effect<void, TError>;

  /**
   * Proves that nothing this adapter ran for a thread is still running:
   * every runtime of
   * every session key whose thread is `threadId` (its own agent, room
   * agents, side answers, early starts), and what those runtimes started.
   * Called after their sessions were stopped; never starts anything. Waits
   * (bounded) for the agent's processes to exit and ends what outlived the
   * stop. `unconfirmed` when it can't prove it, with why; never a guess.
   * Absent: the driver can't confirm, which counts as unconfirmed for a
   * thread it ran.
   */
  readonly confirmThreadStopped?: (
    threadId: ThreadId,
    /**
     * What the session directory keeps of each of the thread's sessions this
     * driver ran, in this process or an earlier one: a driver whose own
     * evidence a restart lost reads what may still run from these.
     */
    known: ReadonlyArray<ProviderStoppedSessionHint>,
  ) => Effect.Effect<ProviderStopConfirmation>;

  /**
   * One session key's runtime is about to stop for a move: note what its
   * processes started, so `confirmThreadStopped` can find what outlives the
   * stop (an agent's shell in a process group of its own). ProviderService
   * calls it only for a thread the session fence holds, so other stops pay
   * nothing. Reads the process table off the event loop, bounded.
   */
  readonly noteBeforeStop?: (sessionKey: ThreadId) => Effect.Effect<void>;

  /**
   * The agent processes this adapter runs right now, and whose they are, for
   * the CPU-by-thread view in Settings > Diagnostics. Read from what the
   * driver already tracks; never starts anything. Absent: the driver can't
   * say, so its processes count as Threadlines' own.
   */
  readonly listProcesses?: () => Effect.Effect<ReadonlyArray<ProviderProcessOwner>>;

  /**
   * Canonical runtime event stream emitted by this adapter.
   */
  readonly streamEvents: Stream.Stream<ProviderRuntimeEvent>;
}

/**
 * One process a driver runs (ProviderAdapterShape.listProcesses): a thread's
 * agent, or one serving every thread of the provider (OpenCode's server).
 */
export type ProviderProcessOwner =
  | {
      readonly kind: "thread";
      readonly threadId: ThreadId;
      readonly pid: number;
      /** It leads a process group of its own (POSIX), so the whole group is its. */
      readonly ownGroup: boolean;
      /** False once the process itself exited while its group lives on. */
      readonly alive: boolean;
    }
  | { readonly kind: "shared"; readonly pid: number };

/** One session a driver ran, as the session directory keeps it (confirmThreadStopped). */
export interface ProviderStoppedSessionHint {
  readonly sessionKey: ThreadId;
  readonly resumeCursor: unknown;
  readonly cwd: string | undefined;
}

/** Whether a thread's agents are proven stopped (ProviderAdapterShape.confirmThreadStopped). */
export type ProviderStopConfirmation =
  | { readonly confirmed: true }
  | { readonly confirmed: false; readonly reason: string };

/** One on-disk file or directory belonging to a stored provider session. */
export interface StoredSessionFileTarget {
  readonly path: string;
  readonly bytes: number;
}
