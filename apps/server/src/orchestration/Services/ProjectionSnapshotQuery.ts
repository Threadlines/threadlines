/**
 * ProjectionSnapshotQuery - Read-model snapshot query service interface.
 *
 * Exposes the current orchestration projection snapshot for read-only API
 * access.
 *
 * @module ProjectionSnapshotQuery
 */
import type {
  CheckpointRef,
  IsoDateTime,
  MessageId,
  OrchestrationAgentPage,
  OrchestrationCommandRequest,
  OrchestrationCommandRun,
  OrchestrationMessage,
  OrchestrationCheckpointSummary,
  OrchestrationProject,
  OrchestrationProjectCatalogSnapshot,
  OrchestrationProjectShell,
  OrchestrationProposedPlan,
  OrchestrationReadModel,
  OrchestrationSession,
  OrchestrationShellSnapshot,
  OrchestrationSideTurn,
  OrchestrationThread,
  OrchestrationThreadActivity,
  OrchestrationThreadMove,
  OrchestrationThreadShell,
  OutsideAgentConnectionId,
  ProjectId,
  ThreadId,
  TurnId,
  OrchestrationWorkflowRun,
  OrchestrationSecretRequest,
  OrchestrationSettingsChangeRequest,
  ThreadParticipantId,
} from "@threadlines/contracts";
import * as Context from "effect/Context";
import type * as Option from "effect/Option";
import type * as Effect from "effect/Effect";

import type { ProjectionRepositoryError } from "../../persistence/Errors.ts";

export interface ProjectionSnapshotCounts {
  readonly projectCount: number;
  readonly threadCount: number;
  readonly leadChatCount?: number;
  readonly projectsWithBriefCount?: number;
  readonly projectNoteCount?: number;
  readonly singleAgentThreadCount?: number;
  readonly roomThreadCount?: number;
  readonly roomTwoAgentThreadCount?: number;
  readonly roomThreePlusAgentThreadCount?: number;
}

export interface ProjectionSnapshotSequence {
  readonly snapshotSequence: number;
}

/** A thread's detail with the sequence it was read at. */
export interface ProjectionThreadDetailSnapshot extends ProjectionSnapshotSequence {
  readonly thread: OrchestrationThread;
}

export interface ProjectionThreadCheckpointContext {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly worktreePath: string | null;
  readonly checkpoints: ReadonlyArray<OrchestrationCheckpointSummary>;
}

export interface ProjectionFullThreadDiffContext {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly worktreePath: string | null;
  readonly latestCheckpointTurnCount: number;
  readonly toCheckpointRef: CheckpointRef | null;
  /** Every path the thread's turn summaries report through `toTurnCount`. */
  readonly attributedFilePaths: ReadonlyArray<string>;
}

/**
 * One row per non-deleted thread: where it works, where its diff rollup
 * currently starts, and the newest completed turn it could start from. Narrow
 * on purpose -- the clean-checkout observer runs this on every fresh git status
 * and must not hydrate a shell snapshot to do it.
 */
export interface ProjectionThreadDiffStatBaseline {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly worktreePath: string | null;
  readonly effectiveCwd: string | null;
  readonly baselineTurnCount: number;
  /** Null when the thread has no completed turn with a checkpoint yet. */
  readonly latestCompletedCheckpointTurnCount: number | null;
}

/**
 * Another thread's workspace whose turn activity overlapped a capture window.
 */
export interface ProjectionThreadTurnOverlap {
  readonly threadId: ThreadId;
  readonly workspaceRoot: string;
  readonly worktreePath: string | null;
  readonly effectiveCwd: string | null;
}

/**
 * Minimal active-thread state needed to guard and route high-frequency
 * `content.delta` runtime events without hydrating full thread shells or
 * computing diff-stat rollups.
 */
export interface ProjectionThreadIngestionContext {
  readonly id: ThreadId;
  readonly session: OrchestrationSession | null;
  readonly sideTurn: OrchestrationSideTurn | null;
  readonly sideTurns: ReadonlyArray<OrchestrationSideTurn>;
}

/**
 * Narrow single-row thread state used by turn-start cancellation, overtake,
 * and suggestion checks without hydrating full message/activity/checkpoint
 * history.
 */
export interface ProjectionThreadTurnStartGuard {
  readonly id: ThreadId;
  readonly archivedAt: IsoDateTime | null;
  readonly deletedAt: IsoDateTime | null;
  readonly parentThreadId: ThreadId | null;
  readonly attachedToParent: boolean;
  readonly parentAttachmentEpoch: number;
  readonly agentRequests: OrchestrationThread["agentRequests"];
  readonly childRequests: OrchestrationThread["childRequests"];
  readonly pendingMove?: OrchestrationThread["pendingMove"];
  readonly move?: OrchestrationThread["move"];
  readonly queuedFollowUps?: OrchestrationThread["queuedFollowUps"];
  readonly goal: OrchestrationThread["goal"];
  readonly scheduledRun?: OrchestrationThread["scheduledRun"];
  readonly remoteOrigin?: OrchestrationThread["remoteOrigin"];
  readonly outsideOrigin?: OrchestrationThread["outsideOrigin"];
  readonly outsideWork?: OrchestrationThread["outsideWork"];
}

/** The parts of a thread that grow with its history. */
type ThreadHistoryField =
  | "messages"
  | "activities"
  | "proposedPlans"
  | "checkpoints"
  | "subagents"
  | "pages"
  | "workflowRuns"
  | "commandRequests"
  | "commandRuns";

/**
 * A thread as it stands now (its own fields, session and latest turn),
 * without its history. The history fields are left out of the type, so code
 * that needs them can't read an empty list by mistake.
 */
export type ProjectionThreadState = Omit<OrchestrationThread, ThreadHistoryField>;

/** What `getThreadForTurnStart` read for the turn about to be sent. */
export interface ProjectionTurnStartThread {
  readonly thread: OrchestrationThread;
  /**
   * False when `thread` holds only the history this turn's prompt needs: its
   * message, and what the agent has missed in a room. Read the thread again
   * before using anything older.
   */
  readonly wholeHistory: boolean;
  /** Whether the turn's message is the chat's first from the user. */
  readonly first: boolean;
  /**
   * The device the agent's previous message came from, when `wholeHistory` is
   * false and it can matter (see previousMessageSentFrom).
   */
  readonly previous: OrchestrationMessage["sentFrom"];
  /** How many messages the chat holds, for usage analytics only. */
  readonly messageCount: number;
}

/**
 * Narrow move record for startup recovery and cleanup, avoiding a full
 * read-model hydration when scanning for in-flight or completed moves.
 */
export interface ProjectionThreadMoveSummary {
  readonly threadId: ThreadId;
  readonly deletedAt: IsoDateTime | null;
  readonly move: OrchestrationThreadMove;
}

/**
 * Heavy per-thread collections deferred by `getCommandReadModelShell` and
 * hydrated lazily when an orchestration command inspects a thread.
 */
export interface CommandThreadDetails {
  readonly messages: ReadonlyArray<OrchestrationMessage>;
  readonly proposedPlans: ReadonlyArray<OrchestrationProposedPlan>;
  readonly pages: ReadonlyArray<OrchestrationAgentPage>;
  readonly commandRequests: ReadonlyArray<OrchestrationCommandRequest>;
  readonly commandRuns: ReadonlyArray<OrchestrationCommandRun>;
}

/**
 * ProjectionSnapshotQueryShape - Service API for read-model snapshots.
 */
export interface ProjectionSnapshotQueryShape {
  /**
   * Read only project metadata for administrative project commands.
   * Thread projections and project runtime configuration are deliberately
   * excluded from this query.
   */
  readonly getProjectCatalog: () => Effect.Effect<
    OrchestrationProjectCatalogSnapshot,
    ProjectionRepositoryError
  >;

  /**
   * Read the lightweight command snapshot used to bootstrap the in-memory
   * orchestration engine. Thread messages are hydrated (capped to the same
   * per-thread tail the projector keeps in memory) because decider invariants
   * consult message history (turn retry, fork source lookup). Keep open user
   * questions, current session action reviews and active helpers available
   * to the decider after a restart. Omit checkpoint bodies.
   */
  readonly getCommandReadModel: () => Effect.Effect<
    OrchestrationReadModel,
    ProjectionRepositoryError
  >;

  /**
   * Read the startup shell of the command read model: all projects, thread
   * headers, sessions, latest turns, open user questions, current action
   * reviews, live subagents, and running workflows, while leaving the five
   * heavy per-thread detail tables (`messages`, `proposedPlans`, `pages`,
   * `commandRequests`, `commandRuns`) empty until hydrated on demand.
   */
  readonly getCommandReadModelShell?: () => Effect.Effect<
    OrchestrationReadModel,
    ProjectionRepositoryError
  >;

  /**
   * Hydrate the five deferred per-thread collections (`messages`, capped to
   * `MAX_THREAD_MESSAGES`, `proposedPlans`, `pages`, `commandRequests`,
   * `commandRuns`) for a specific set of threads in one read transaction.
   */
  readonly getCommandThreadDetails?: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlyMap<ThreadId, CommandThreadDetails>, ProjectionRepositoryError>;

  /**
   * Look up which threads own any of `messageIds` via the primary key on
   * `projection_thread_messages`. Used to detect cross-thread message ID
   * collisions during `thread.import` without loading all thread histories.
   */
  readonly findThreadIdsByMessageIds?: (
    messageIds: ReadonlyArray<MessageId>,
    options?: { readonly excludeThreadId?: ThreadId },
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionRepositoryError>;

  /**
   * Return the subset of `threadIds` that currently hold an open proposed plan
   * (`implemented_at IS NULL AND dismissed_at IS NULL`) or an unsettled command
   * run. Used by move checks to avoid hydrating idle historical threads sharing
   * the same checkout.
   */
  readonly findThreadIdsWithOpenPlansOrLiveCommandRuns?: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionRepositoryError>;

  /**
   * Read lightweight move-check neighbor threads (shell state, session, latest
   * turn, open approval/question prompts, running workflows, open proposed
   * plans, and live command runs; no messages, checkpoints, pages, or tool
   * activities).
   */
  readonly getMoveNeighborThreads?: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationThread>, ProjectionRepositoryError>;

  /**
   * Read the latest orchestration projection snapshot.
   *
   * Rehydrates from projection tables and derives snapshot sequence from
   * projector cursor state.
   */
  readonly getSnapshot: () => Effect.Effect<OrchestrationReadModel, ProjectionRepositoryError>;

  /**
   * Read the latest orchestration shell snapshot.
   *
   * Returns only projects and thread shell summaries so clients can bootstrap
   * lightweight navigation state without hydrating every thread body.
   */
  /**
   * Workflow runs still recorded as running, with their threads. Used once
   * at startup: their runtimes were the previous process's.
   */
  readonly listRunningWorkflowRuns: () => Effect.Effect<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly run: OrchestrationWorkflowRun }>,
    ProjectionRepositoryError
  >;

  /**
   * Narrow startup read for settling sessions, side turns, and active managed
   * goals left over from a previous server process. Reads only the required
   * thread/session columns and skips project repository identity resolution,
   * latest turns, and diff stats. Preserves the archived inclusion predicate
   * (only archived threads that have a session or live side turn).
   */
  readonly listStartupSessionSettlementState?: () => Effect.Effect<
    {
      readonly activeThreads: ReadonlyArray<{
        readonly id: ThreadId;
        readonly session: OrchestrationSession | null;
        readonly sideTurns: ReadonlyArray<OrchestrationSideTurn>;
        readonly goal: OrchestrationThreadShell["goal"];
        readonly participants: OrchestrationThreadShell["participants"];
        readonly modelSelection: OrchestrationThreadShell["modelSelection"];
      }>;
      readonly archivedThreads: ReadonlyArray<{
        readonly threadId: ThreadId;
        readonly session: OrchestrationSession | null;
        readonly sideTurns: ReadonlyArray<OrchestrationSideTurn>;
      }>;
    },
    ProjectionRepositoryError
  >;

  /**
   * Archived threads' sessions and side answers, for settling what a
   * previous process left running. Used once at startup; it builds none of
   * the archive page's shell (no repositories, no diff stats).
   */
  readonly listArchivedThreadsLiveState: () => Effect.Effect<
    ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly session: OrchestrationSession | null;
      readonly sideTurns: ReadonlyArray<OrchestrationSideTurn>;
    }>,
    ProjectionRepositoryError
  >;

  readonly getShellSnapshot: (options?: {
    readonly includeRepositoryIdentities?: boolean;
  }) => Effect.Effect<OrchestrationShellSnapshot, ProjectionRepositoryError>;

  /**
   * Read archived thread shell summaries for the archive page.
   *
   * This query is separate from the main shell snapshot so archived threads
   * are never bootstrapped into normal navigation state.
   */
  readonly getArchivedShellSnapshot: (options?: {
    readonly includeRepositoryIdentities?: boolean;
  }) => Effect.Effect<OrchestrationShellSnapshot, ProjectionRepositoryError>;

  /**
   * Read the latest projection snapshot sequence without hydrating read-model
   * entities.
   */
  readonly getSnapshotSequence: () => Effect.Effect<
    ProjectionSnapshotSequence,
    ProjectionRepositoryError
  >;

  /**
   * Read aggregate projection counts without hydrating the full read model.
   */
  readonly getCounts: () => Effect.Effect<ProjectionSnapshotCounts, ProjectionRepositoryError>;

  /**
   * Read the active project for an exact workspace root match.
   */
  readonly getActiveProjectByWorkspaceRoot: (
    workspaceRoot: string,
  ) => Effect.Effect<Option.Option<OrchestrationProject>, ProjectionRepositoryError>;

  /** Resolve active workspace projects without loading any threads. */
  readonly listProjectShells: () => Effect.Effect<
    ReadonlyArray<OrchestrationProjectShell>,
    ProjectionRepositoryError
  >;

  /**
   * Read a single active project shell row by id.
   */
  readonly getProjectShellById: (
    projectId: ProjectId,
  ) => Effect.Effect<Option.Option<OrchestrationProjectShell>, ProjectionRepositoryError>;

  /**
   * Whether an active project has muted its phone alerts. Reads only the
   * project's row: unlike a shell, it asks git nothing, so it can run often.
   */
  readonly isProjectPhoneAlertsMuted: (
    projectId: ProjectId,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;

  /**
   * Read the checkpoint context needed to resolve a single thread diff.
   */
  readonly getThreadCheckpointContext: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<ProjectionThreadCheckpointContext>, ProjectionRepositoryError>;

  /**
   * Read only the narrow context needed to compute a full-thread diff from
   * checkpoint 0 to a specific turn count.
   */
  readonly getFullThreadDiffContext: (
    threadId: ThreadId,
    toTurnCount: number,
  ) => Effect.Effect<Option.Option<ProjectionFullThreadDiffContext>, ProjectionRepositoryError>;

  /**
   * Read diff-rollup baselines for non-deleted threads in the given checkout.
   *
   * Omitting the directory includes all checkouts. Archived threads still
   * need their baselines updated so unarchiving shows the current total.
   */
  readonly listThreadDiffStatBaselines: (
    cwd?: string,
  ) => Effect.Effect<ReadonlyArray<ProjectionThreadDiffStatBaseline>, ProjectionRepositoryError>;

  /**
   * Read the workspaces of every other thread that had a turn overlapping the
   * window starting at `sinceIso` (a turn that started or completed at/after
   * that stamp). Checkpoint capture uses this to decide whether a checkout was
   * shared at any point during a turn — a session that finished seconds before
   * capture still contaminated the window's git diff. With `untilIso`, a turn
   * that started after it is left out.
   */
  readonly listThreadTurnOverlapsSince: (input: {
    readonly excludeThreadId: ThreadId;
    readonly sinceIso: string;
    readonly untilIso?: string;
  }) => Effect.Effect<ReadonlyArray<ProjectionThreadTurnOverlap>, ProjectionRepositoryError>;

  /**
   * Read the ids of non-deleted threads with at least one open room agent
   * request (`agentRequests.open`), without hydrating thread detail. Restart
   * cleanup uses it to skip the room threads that have nothing to close.
   */
  readonly listThreadIdsWithOpenAgentRequests: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionRepositoryError
  >;

  /**
   * Agents' settings changes an answer was in the middle of making
   * (`claimed`), with their threads. Used once at startup to settle them
   * from what the settings hold (AgentSettingsChanges).
   */
  readonly listClaimedSettingsChanges: () => Effect.Effect<
    ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly request: OrchestrationSettingsChangeRequest;
    }>,
    ProjectionRepositoryError
  >;

  /**
   * Every live thread's key requests. Used
   * at startup to settle claimed ones and to set saved files' expiry timers
   * (AgentSecretRequests).
   */
  readonly listSecretRequests: () => Effect.Effect<
    ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly secretRequests: ReadonlyArray<OrchestrationSecretRequest>;
    }>,
    ProjectionRepositoryError
  >;

  /**
   * Thread shells picked by id, by project, by the thread that started them
   * (child threads, `parentThreadId`) or by the outside agent that started
   * them, built from those threads' rows
   * alone: no other thread, no repository identities and no diff rollups
   * (`cumulativeDiffStat` reads null). For callers that must not rebuild
   * the sidebar's whole snapshot to answer one question. Newest activity
   * first by default. Recovery uses the full snapshot order (project, creation
   * time, id). Archived threads only with `includeArchived`.
   */
  readonly listThreadShells: (input: {
    readonly threadIds?: ReadonlyArray<ThreadId>;
    readonly projectIds?: ReadonlyArray<ProjectId>;
    readonly parentThreadId?: ThreadId;
    readonly outsideConnectionId?: OutsideAgentConnectionId;
    readonly includeArchived?: boolean;
    /** Pull request candidates include every linked thread in an active project. */
    readonly with?: "openChildRequests" | "queuedFollowUps" | "goal" | "pullRequestCandidates";
    readonly order?: "snapshot" | "activity";
  }) => Effect.Effect<ReadonlyArray<OrchestrationThreadShell>, ProjectionRepositoryError>;

  /**
   * Read a single active thread shell row by id.
   */
  readonly getThreadShellById: (
    threadId: ThreadId,
    /** Set to false to skip the line totals query and return a null cumulativeDiffStat. */
    options?: { readonly includeDiffStat?: boolean },
  ) => Effect.Effect<Option.Option<OrchestrationThreadShell>, ProjectionRepositoryError>;

  /**
   * Read the minimal active-thread state needed for high-frequency runtime
   * delta ingestion (session slot/instance guards and live side-turns).
   */
  readonly getThreadIngestionContext: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<ProjectionThreadIngestionContext>, ProjectionRepositoryError>;

  /**
   * Read the narrow single-row thread state needed by turn-start stop, report
   * cancellation, overtake, and suggestion checks without loading messages,
   * activities, or checkpoints.
   */
  readonly getThreadTurnStartGuardById?: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<ProjectionThreadTurnStartGuard>, ProjectionRepositoryError>;

  /**
   * List threads that currently carry a move record (in-flight or moved-away),
   * including deleted rows so startup can clean up stale export directories.
   */
  readonly listThreadsWithMove: () => Effect.Effect<
    ReadonlyArray<ProjectionThreadMoveSummary>,
    ProjectionRepositoryError
  >;

  /**
   * List thread ids whose projected session is not stopped or that still carry
   * non-empty check-backs, so startup session reconciliation can skip
   * historical stopped threads.
   */
  readonly listThreadIdsNeedingStartupReconciliation?: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionRepositoryError
  >;

  /**
   * Whether any non-deleted thread currently uses `path` as its worktree or
   * effective working directory.
   */
  readonly isThreadWorkspacePathInUse: (
    path: string,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;

  /**
   * Only replay setup for checkouts where the thread previously started it. With
   * `commandHash`, one known to have run another command doesn't count.
   */
  readonly hasStartedWorktreeSetup?: (
    threadId: string,
    worktreePath: string,
    scriptId: string,
    commandHash?: string | null,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;

  /**
   * Distinct non-null worktree and effective working directory paths referenced
   * by non-deleted threads (including archived ones), for symlink-aware
   * ownership checks.
   */
  readonly listActiveThreadWorkspacePaths?: () => Effect.Effect<
    ReadonlyArray<string>,
    ProjectionRepositoryError
  >;

  /**
   * Read a single active thread detail snapshot by id. A move can include
   * an archived thread. Goal checks can skip history when no goal is stored.
   * `messages: "recent"` reads only the newest `MAX_THREAD_MESSAGES`, the
   * window the decider keeps; use it wherever older ones can't matter.
   */
  readonly getThreadDetailById: (
    threadId: ThreadId,
    options?: {
      readonly includeArchived?: boolean;
      readonly requireGoal?: boolean;
      readonly messages?: "recent";
      /** Active chats outside a transaction may use the worker's committed snapshot. */
      readonly offThread?: boolean;
    },
  ) => Effect.Effect<Option.Option<OrchestrationThread>, ProjectionRepositoryError>;

  /**
   * Read a single active thread's detail with the sequence its history was
   * read at, off the server's thread while the read worker can answer: a read
   * that waits for the drive then does not hold the server. It sees committed
   * data only: never call it inside a transaction. Call it through
   * `readThreadDetailSnapshot`, which covers services without it.
   *
   * Subscribe before reading. All fields and the cursor come from one
   * transaction. The live stream supplies later messages, activities,
   * workflow progress and file summaries. For other changes, retry once before
   * falling back to the main connection. Callers without a live stream use
   * getThreadDetailById and skip that retry.
   */
  readonly getThreadDetailSnapshot?: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<ProjectionThreadDetailSnapshot>, ProjectionRepositoryError>;

  /**
   * Read a thread without its history. Its cost doesn't grow with the chat,
   * so checks that run on every turn or session change use this. Call it
   * through `readThreadState`, which covers services without it.
   */
  readonly getThreadStateById?: (
    threadId: ThreadId,
    options?: { readonly includeArchived?: boolean; readonly requireGoal?: boolean },
  ) => Effect.Effect<Option.Option<ProjectionThreadState>, ProjectionRepositoryError>;

  /**
   * The agents a thread's own agent started. Telling whose event arrived, and
   * settling the ones a turn left behind, needs nothing else of the history.
   * Call it through `readThreadSubagents`.
   */
  readonly listThreadSubagents?: (
    threadId: ThreadId,
  ) => Effect.Effect<NonNullable<OrchestrationThread["subagents"]>, ProjectionRepositoryError>;

  /**
   * Send preparation only: the thread with the history `participantId`'s next
   * prompt needs, or its recent history when that can't be told up front or
   * the caller asks for it (`wholeHistory`).
   */
  readonly getThreadForTurnStart?: (
    threadId: ThreadId,
    messageId: MessageId,
    options?: {
      /** The agent the turn is for. Absent or null: the thread's own. */
      readonly participantId?: ThreadParticipantId | null | undefined;
      readonly wholeHistory?: boolean;
    },
  ) => Effect.Effect<Option.Option<ProjectionTurnStartThread>, ProjectionRepositoryError>;

  /**
   * Read every activity of one turn, in thread order. Thread detail keeps only
   * the newest `MAX_THREAD_ACTIVITIES` rows; this is how a client reads the
   * steps of an older turn that fell out of that window. `offThread` reads on
   * the read worker's connection while that can answer, so a read that waits
   * for the drive does not hold the server's thread. It sees committed data
   * only: never pass it inside a transaction.
   */
  readonly getTurnActivities: (
    input: { readonly threadId: ThreadId; readonly turnId: TurnId },
    options?: { readonly offThread?: boolean },
  ) => Effect.Effect<ReadonlyArray<OrchestrationThreadActivity>, ProjectionRepositoryError>;

  /**
   * Read one message of a thread, without the rest of its history: for work
   * that runs on every event of a streaming reply.
   */
  readonly getThreadMessage: (input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
  }) => Effect.Effect<Option.Option<OrchestrationMessage>, ProjectionRepositoryError>;

  /**
   * The checkout as an agent's last turn left it, one that was stopped before
   * it replied included. None before its first turn, or when that turn has no
   * snapshot.
   */
  readonly getLastTurnCheckpoint?: (input: {
    readonly threadId: ThreadId;
    /** Null: the thread's own agent. */
    readonly participantId: ThreadParticipantId | null;
  }) => Effect.Effect<Option.Option<CheckpointRef>, ProjectionRepositoryError>;

  /**
   * The newest message from the thread's agent in one turn, looked for among
   * the newest `MAX_THREAD_MESSAGES`. None when the turn has no reply there.
   * Call it through `readLastAssistantMessageId`.
   */
  readonly getLastAssistantMessageId?: (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
  }) => Effect.Effect<Option.Option<MessageId>, ProjectionRepositoryError>;

  /** Whether a turn has any message from the thread's agent yet. */
  readonly hasAssistantMessageForTurn: (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
  }) => Effect.Effect<boolean, ProjectionRepositoryError>;
}

/**
 * ProjectionSnapshotQuery - Service tag for projection snapshot queries.
 */
export class ProjectionSnapshotQuery extends Context.Service<
  ProjectionSnapshotQuery,
  ProjectionSnapshotQueryShape
>()("threadlines/orchestration/Services/ProjectionSnapshotQuery") {}
