import {
  CHECKPOINT_FILES_ACTIVITY_ID_PREFIX,
  type CheckpointRef,
  CommandId,
  EventId,
  MessageId,
  type OrchestrationCheckpointFile,
  type OrchestrationCheckpointSummary,
  type OrchestrationLatestTurn,
  type OrchestrationThreadDiffStat,
  type OrchestrationThreadActivity,
  type OrchestrationTurnEndState,
  type ProjectId,
  ThreadId,
  type ThreadParticipantId,
  TurnId,
  type OrchestrationEvent,
  type ProviderRuntimeEvent,
} from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { isTurnAside } from "@threadlines/shared/transcriptRevert";
import {
  isRoomThread,
  participantSessionKey,
  sessionKeyThreadId,
  sessionSlotParticipantId,
} from "@threadlines/shared/threadParticipants";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { resolveRevertCut } from "../revertCut.ts";
import { settingsChangeTurnsRevertKeeps } from "../settingsChangeDecisions.ts";
import { turnAdmission } from "../turnAdmission.ts";
import { checkpointHandover } from "../checkpointHandover.ts";
import {
  makeSnapshotWaitBudget,
  type SnapshotWaitError,
  SnapshotWaitLimits,
} from "../snapshotWait.ts";
import { ScheduledRunTurnEnds } from "../Services/ScheduledRunTurnEnds.ts";
import { readLastAssistantMessageId, readThreadState } from "../threadState.ts";
import { makeKeyedDrainableWorker } from "@threadlines/shared/DrainableWorker";
import { normalizeWorkspacePath } from "@threadlines/shared/path";
import { compareTranscriptOrder } from "@threadlines/shared/transcriptOrder";

import {
  estimateThreadUncommittedDiffStat,
  checkpointFileFromParsedDiff,
  parseTurnDiffFilesFromUnifiedDiff,
} from "../../checkpointing/Diffs.ts";
import { normalizeCheckpointFilePath } from "../../checkpointing/SelectiveRevert.ts";
import {
  checkpointPreTurnRefForThreadTurn,
  checkpointPreTurnRefForThreadTurnCount,
  checkpointRefForThreadTurn,
  resolveThreadWorkspaceCwd,
} from "../../checkpointing/Utils.ts";
import {
  CheckpointRevert,
  type RevertFileOutcome,
  type SelectiveRevertOutcome,
} from "../../checkpointing/Services/CheckpointRevert.ts";
import { CheckpointStore } from "../../checkpointing/Services/CheckpointStore.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { CheckpointReactor, type CheckpointReactorShape } from "../Services/CheckpointReactor.ts";
import type { CutTurn } from "../Services/ProviderCommandReactor.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import type { ProjectionRepositoryError } from "../../persistence/Errors.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { RuntimeReceiptBus } from "../Services/RuntimeReceiptBus.ts";
import type { CheckpointStoreError } from "../../checkpointing/Errors.ts";
import type { OrchestrationDispatchError } from "../Errors.ts";
import { isGitRepository } from "../../git/Utils.ts";
import { checkoutEndsTurnsWithCheckpoints, turnEndStateFromRuntime } from "../turnEnd.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import { WorkspaceEntries } from "../../workspace/Services/WorkspaceEntries.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

type ReactorInput =
  | {
      readonly source: "runtime";
      readonly event: ProviderRuntimeEvent;
    }
  | {
      readonly source: "domain";
      readonly event: OrchestrationEvent;
    }
  | {
      readonly source: "restart";
      readonly turn: CutTurnToCapture;
    };

interface CutTurnToCapture extends CutTurn {
  readonly turnId: TurnId;
  readonly stoppedAt: string;
}

function toTurnId(value: string | undefined): TurnId | null {
  return value === undefined ? null : TurnId.make(String(value));
}

function sameId(left: string | null | undefined, right: string | null | undefined): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return false;
  }
  return left === right;
}

function cloneCheckpointFiles(
  files: ReadonlyArray<OrchestrationCheckpointFile> | undefined,
): OrchestrationCheckpointFile[] | undefined {
  return files?.map((file) => ({ ...file }));
}

function sharedCheckoutFilesFromDerivedDiff(input: {
  readonly derivedFiles: ReadonlyArray<OrchestrationCheckpointFile>;
  readonly providerSummaryFiles: ReadonlyArray<OrchestrationCheckpointFile> | undefined;
}): OrchestrationCheckpointFile[] | null {
  const providerFiles = input.providerSummaryFiles;
  if (input.derivedFiles.length === 0) {
    return [];
  }
  if (providerFiles === undefined) {
    return null;
  }

  const providerPaths = new Set(
    providerFiles.map((file) => normalizeCheckpointFilePath(file.path)),
  );
  const onlyContainsProviderPaths = input.derivedFiles.every((file) =>
    providerPaths.has(normalizeCheckpointFilePath(file.path)),
  );

  return onlyContainsProviderPaths ? input.derivedFiles.map((file) => ({ ...file })) : null;
}

function targetUserMessageIdForCheckpointRewind(input: {
  readonly thread: {
    readonly messages: ReadonlyArray<{
      readonly id: MessageId;
      readonly role: string;
      readonly createdAt: string;
      readonly eventSequence?: number | undefined;
      readonly turnId?: string | null | undefined;
      readonly sideTurnId?: string | undefined;
      readonly requestKind?: string | undefined;
      readonly requestOutcome?: string | undefined;
    }>;
  };
  readonly targetTurnCount: number;
  readonly fromMessageId: MessageId | undefined;
}): MessageId | undefined {
  // What sits beside a turn (an invite, an invited review, anything steered
  // into it while it ran) never starts one.
  const userMessages = input.thread.messages
    .filter((message) => message.role === "user" && !isTurnAside(message))
    .toSorted(compareTranscriptOrder);

  // Native provider file checkpointing rewinds to the state at a user message.
  // To keep turns 0..N, target the first user message being removed: N + 1,
  // or the first from the cut on when it is known (turns without a checkpoint
  // are in no count).
  const from = input.thread.messages.find((message) => message.id === input.fromMessageId);
  return from === undefined
    ? userMessages[input.targetTurnCount]?.id
    : userMessages.find((message) => compareTranscriptOrder(message, from) >= 0)?.id;
}

const serverCommandId = (tag: string): CommandId =>
  CommandId.make(`server:${tag}:${crypto.randomUUID()}`);

const MAX_REPORTED_CONFLICT_PATHS = 50;
const MAX_SUMMARY_CONFLICT_PATHS = 3;

// The timeline renders only the summary text, so it must answer "what
// happened to my files" on its own; the payload carries the full details.
function selectiveRevertSummary(outcome: SelectiveRevertOutcome): string {
  const fileCount = (count: number): string => `${count} file${count === 1 ? "" : "s"}`;

  if (outcome.conflicts.length > 0) {
    const listed = outcome.conflicts
      .slice(0, MAX_SUMMARY_CONFLICT_PATHS)
      .map((conflict) => conflict.path)
      .join(", ");
    const overflow = outcome.conflicts.length - MAX_SUMMARY_CONFLICT_PATHS;
    const suffix = overflow > 0 ? ` and ${overflow} more` : "";
    return `Reverted ${fileCount(outcome.revertedFileCount)}; left ${fileCount(
      outcome.conflicts.length,
    )} alone: ${listed}${suffix}`;
  }
  if (outcome.revertedFileCount > 0) {
    return `Reverted ${fileCount(outcome.revertedFileCount)} for this thread`;
  }
  return "No files reverted for this thread";
}

const make = Effect.gen(function* () {
  const orchestrationEngine = yield* OrchestrationEngineService;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const scheduled = yield* ScheduledRunTurnEnds;
  const projectionTurns = yield* ProjectionTurnRepository;
  const providerService = yield* ProviderService;
  const checkpointStore = yield* CheckpointStore;
  const checkpointRevert = yield* CheckpointRevert;
  const snapshotWaitLimits = yield* SnapshotWaitLimits;
  const receiptBus = yield* RuntimeReceiptBus;
  const workspaceEntries = yield* WorkspaceEntries;
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster;

  const appendRevertFailureActivity = (input: {
    readonly threadId: ThreadId;
    readonly turnCount: number;
    readonly detail: string;
    readonly createdAt: string;
  }) =>
    orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: serverCommandId("checkpoint-revert-failure"),
      threadId: input.threadId,
      activity: {
        id: EventId.make(crypto.randomUUID()),
        tone: "error",
        kind: "checkpoint.revert.failed",
        summary: "Checkpoint revert failed",
        payload: {
          turnCount: input.turnCount,
          detail: input.detail,
        },
        turnId: null,
        createdAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });

  // Journals the outcome of a checkpoint revert so shared-checkout users can
  // audit what was restored and what was left untouched.
  const appendRevertOutcomeActivity = (input: {
    readonly threadId: ThreadId;
    readonly turnCount: number;
    readonly outcome: RevertFileOutcome;
    readonly createdAt: string;
  }) => {
    const summary =
      input.outcome.mode === "workspace"
        ? "Workspace restored to checkpoint"
        : selectiveRevertSummary(input.outcome);
    const tone =
      input.outcome.mode === "selective" && input.outcome.conflicts.length > 0
        ? ("warning" as const)
        : ("info" as const);

    return orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: serverCommandId("checkpoint-revert-outcome"),
      threadId: input.threadId,
      activity: {
        id: EventId.make(crypto.randomUUID()),
        tone,
        kind: "checkpoint.reverted",
        summary,
        payload:
          input.outcome.mode === "workspace"
            ? { turnCount: input.turnCount, mode: "workspace" }
            : {
                turnCount: input.turnCount,
                mode: "selective",
                revertedFileCount: input.outcome.revertedFileCount,
                revertedPaths: input.outcome.revertedPaths.slice(0, MAX_REPORTED_CONFLICT_PATHS),
                hunkRevertedFileCount: input.outcome.hunkRevertedFileCount,
                interleavedRevertedFileCount: input.outcome.interleavedRevertedFileCount,
                conflictPathCount: input.outcome.conflicts.length,
                conflictPaths: input.outcome.conflicts
                  .slice(0, MAX_REPORTED_CONFLICT_PATHS)
                  .map((conflict) => conflict.path),
                conflicts: input.outcome.conflicts.slice(0, MAX_REPORTED_CONFLICT_PATHS),
                unattributedPathCount: input.outcome.unattributedPathCount,
                noopPathCount: input.outcome.noopPathCount,
                ...(input.outcome.skippedReason !== undefined
                  ? { skippedReason: input.outcome.skippedReason }
                  : {}),
              },
        turnId: null,
        createdAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });
  };

  const appendCaptureFailureActivity = (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId | null;
    readonly detail: string;
    readonly createdAt: string;
  }) =>
    orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: serverCommandId("checkpoint-capture-failure"),
      threadId: input.threadId,
      activity: {
        id: EventId.make(crypto.randomUUID()),
        tone: "error",
        kind: "checkpoint.capture.failed",
        summary: "Checkpoint capture failed",
        payload: {
          detail: input.detail,
        },
        turnId: input.turnId,
        createdAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });

  const appendCheckpointFileChangeActivity = (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly turnCount: number;
    readonly files: ReadonlyArray<OrchestrationCheckpointFile>;
    readonly createdAt: string;
  }) => {
    if (input.files.length === 0) {
      return Effect.void;
    }

    const activityId = EventId.make(
      `${CHECKPOINT_FILES_ACTIVITY_ID_PREFIX}${input.threadId}:${input.turnId}:${input.turnCount}`,
    );
    const files = input.files.map((file) => ({ ...file }));

    return orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: serverCommandId("checkpoint-file-change-activity"),
      threadId: input.threadId,
      activity: {
        id: activityId,
        tone: "tool",
        kind: "tool.completed",
        summary: "Changed files",
        payload: {
          itemType: "file_change",
          status: "completed",
          title: "File change",
          data: {
            files,
          },
        },
        turnId: input.turnId,
        createdAt: input.createdAt,
      } satisfies OrchestrationThreadActivity,
      createdAt: input.createdAt,
    });
  };

  /**
   * The live runtime whose checkout a capture should read. `owner` is the
   * room agent a runtime event came from; without one, the agent holding the
   * session slot. Never another agent's runtime: an idle agent can sit in an
   * earlier checkout.
   */
  const resolveSessionRuntimeForThread = Effect.fn("resolveSessionRuntimeForThread")(function* (
    threadId: ThreadId,
    owner?: ThreadParticipantId | null,
  ): Effect.fn.Return<Option.Option<{ readonly threadId: ThreadId; readonly cwd: string }>> {
    const sessions = yield* providerService.listSessions();
    let ownerId: ThreadParticipantId | null;
    if (owner !== undefined) {
      ownerId = owner;
    } else {
      const thread = yield* projectionSnapshotQuery.getThreadShellById(threadId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.catch(() => Effect.succeed(undefined)),
      );
      ownerId = sessionSlotParticipantId(thread?.session ?? null);
    }
    const ownerKey = participantSessionKey(threadId, ownerId);
    const session = sessions.find((entry) => entry.threadId === ownerKey);
    return session?.cwd
      ? Option.some({ threadId: session.threadId, cwd: session.cwd })
      : Option.none();
  });

  // A checkout counts as shared for a capture when another session is live in
  // it now, or when any other thread's turn overlapped this turn's window. The
  // instantaneous check alone misses a session that finished seconds before
  // capture — its writes are still inside this window's git diff, and
  // attributing them here is what selective revert would later act on.
  const hasConcurrentSessionInWorkspace = Effect.fn("hasConcurrentSessionInWorkspace")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly turnWindowStartIso: string | undefined;
      /** When the window closed, for a capture taken after a restart. */
      readonly turnWindowEndIso: string | undefined;
    }): Effect.fn.Return<boolean, ProjectionRepositoryError> {
      // None of the sessions running after a restart was there before it.
      const sessions =
        input.turnWindowEndIso === undefined ? yield* providerService.listSessions() : [];
      const targetCwd = normalizeWorkspacePath(input.cwd);
      const liveConcurrent = sessions.some((session) => {
        // A room's other agents are the same thread, not another writer.
        if (sameId(sessionKeyThreadId(session.threadId), input.threadId) || !session.cwd) {
          return false;
        }
        if (session.status !== "running" && !session.activeTurnId) {
          return false;
        }
        return normalizeWorkspacePath(session.cwd) === targetCwd;
      });
      if (liveConcurrent || input.turnWindowStartIso === undefined) {
        return liveConcurrent;
      }

      const overlaps = yield* projectionSnapshotQuery.listThreadTurnOverlapsSince({
        excludeThreadId: input.threadId,
        sinceIso: input.turnWindowStartIso,
        ...(input.turnWindowEndIso !== undefined ? { untilIso: input.turnWindowEndIso } : {}),
      });
      return overlaps.some(
        (overlap) =>
          normalizeWorkspacePath(
            overlap.effectiveCwd ?? overlap.worktreePath ?? overlap.workspaceRoot,
          ) === targetCwd,
      );
    },
  );

  /** Only rooms have runtimes that can start turns without holding the thread. */
  /** Who holds a room thread's slot; undefined outside rooms. */
  const roomSlotHolder = (threadId: ThreadId) =>
    projectionSnapshotQuery.getThreadShellById(threadId).pipe(
      Effect.map((thread) =>
        Option.isSome(thread) && isRoomThread(thread.value)
          ? { holderId: sessionSlotParticipantId(thread.value.session) }
          : undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );

  /** The thread as it stands with its checkpoints: all a turn's own snapshot looks at. */
  const resolveThreadForCapture = Effect.fn("resolveThreadForCapture")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* readThreadState(projectionSnapshotQuery, threadId).pipe(
      Effect.map(Option.getOrUndefined),
    );
    if (!thread) {
      return undefined;
    }
    const context = yield* projectionSnapshotQuery
      .getThreadCheckpointContext(threadId)
      .pipe(Effect.map(Option.getOrUndefined));
    // Gone since the read above. Without its checkpoints, this turn would
    // count as the first and overwrite that one's snapshot.
    return context
      ? { ...thread, checkpoints: context.checkpoints, checkpointContext: context }
      : undefined;
  });

  // When the completing turn's diff window opened. The pre-turn baseline is
  // captured at turn start, so latestTurn's stamps are the read model's
  // closest approximation of that moment.
  const turnWindowStartIsoForThread = (
    thread: { readonly latestTurn: OrchestrationLatestTurn | null },
    turnId: TurnId,
  ): string | undefined =>
    thread.latestTurn && sameId(thread.latestTurn.turnId, turnId)
      ? (thread.latestTurn.startedAt ?? thread.latestTurn.requestedAt)
      : undefined;

  const resolveThreadProjects = Effect.fn("resolveThreadProjects")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projectionSnapshotQuery
      .getProjectShellById(projectId)
      .pipe(Effect.map(Option.getOrUndefined));
    return project ? [project] : [];
  });

  const isGitWorkspace = (cwd: string) => isGitRepository(cwd);

  // Resolves the workspace CWD for checkpoint operations, preferring the
  // active provider session CWD and falling back to the thread/project config.
  // Returns undefined when no CWD can be determined or the workspace is not
  // a git repository.
  const resolveCheckpointCwd = Effect.fn("resolveCheckpointCwd")(function* (input: {
    readonly threadId: ThreadId;
    readonly thread: { readonly projectId: ProjectId; readonly worktreePath: string | null };
    readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly workspaceRoot: string }>;
    readonly preferSessionRuntime: boolean;
    /** The room agent whose runtime event triggered the capture. */
    readonly owner?: ThreadParticipantId | null;
  }): Effect.fn.Return<string | undefined> {
    const fromThread = resolveThreadWorkspaceCwd({
      thread: input.thread,
      projects: input.projects,
    });

    const cwd = input.preferSessionRuntime
      ? (Option.match(yield* resolveSessionRuntimeForThread(input.threadId, input.owner), {
          onNone: () => undefined,
          onSome: (runtime) => runtime.cwd,
        }) ?? fromThread)
      : (fromThread ??
        Option.match(yield* resolveSessionRuntimeForThread(input.threadId, input.owner), {
          onNone: () => undefined,
          onSome: (runtime) => runtime.cwd,
        }));

    if (!cwd) {
      return undefined;
    }
    if (!isGitWorkspace(cwd)) {
      return undefined;
    }
    return cwd;
  });

  // A turn's snapshots also differ wherever HEAD moved during the turn: the
  // agent merged main, pulled, rebased, or switched branches. Those files
  // changed through history rather than edits, so they leave the summary, and
  // with it the sidebar badge, the turn diff, and selective revert. Files the
  // provider reported editing always stay.
  const withoutHeadMovementFiles = Effect.fn("withoutHeadMovementFiles")(function* (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly cwd: string;
    readonly fromCheckpointRef: CheckpointRef;
    readonly toCheckpointRef: CheckpointRef;
    readonly files: ReadonlyArray<OrchestrationCheckpointFile>;
    readonly providerSummaryFiles: ReadonlyArray<OrchestrationCheckpointFile> | undefined;
  }) {
    if (input.files.length === 0) {
      return input.files;
    }
    const headMovementPaths = yield* checkpointStore
      .listHeadMovementPaths({
        cwd: input.cwd,
        fromCheckpointRef: input.fromCheckpointRef,
        toCheckpointRef: input.toCheckpointRef,
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to detect head movement in checkpoint diff", {
            threadId: input.threadId,
            turnId: input.turnId,
            detail: error.message,
          }).pipe(Effect.as([] as ReadonlyArray<string>)),
        ),
      );
    if (headMovementPaths.length === 0) {
      return input.files;
    }
    const movedPaths = new Set(headMovementPaths.map(normalizeCheckpointFilePath));
    const providerPaths = new Set(
      (input.providerSummaryFiles ?? []).map((file) => normalizeCheckpointFilePath(file.path)),
    );
    return input.files.filter((file) => {
      const path = normalizeCheckpointFilePath(file.path);
      return providerPaths.has(path) || !movedPaths.has(path);
    });
  });

  // The thread's share of what was uncommitted when a turn finished (see
  // estimateThreadUncommittedDiffStat), over the turns the badge still counts.
  // Undefined when there is nothing to measure against: no counted turn has
  // files, or the snapshot predates recorded heads.
  const measureThreadDiffStat = Effect.fn("measureThreadDiffStat")(function* (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly cwd: string;
    readonly checkpointRef: CheckpointRef;
    readonly turnCount: number;
    readonly files: ReadonlyArray<OrchestrationCheckpointFile>;
    readonly checkpoints: ReadonlyArray<OrchestrationCheckpointSummary>;
    readonly diffStatBaselineTurnCount: number;
  }): Effect.fn.Return<OrchestrationThreadDiffStat | undefined> {
    const turnFiles = [
      ...input.checkpoints
        .filter(
          (checkpoint) =>
            checkpoint.checkpointTurnCount > input.diffStatBaselineTurnCount &&
            checkpoint.checkpointTurnCount !== input.turnCount,
        )
        .map((checkpoint) => checkpoint.files),
      input.files,
    ];
    if (turnFiles.every((files) => files.length === 0)) {
      return undefined;
    }
    const uncommittedFiles = yield* checkpointStore
      .diffCheckpointAgainstHead({ cwd: input.cwd, checkpointRef: input.checkpointRef })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to measure uncommitted thread changes", {
            threadId: input.threadId,
            turnId: input.turnId,
            detail: error.message,
          }).pipe(Effect.as(null)),
        ),
      );
    if (uncommittedFiles === null) {
      return undefined;
    }
    return estimateThreadUncommittedDiffStat({ turnFiles, uncommittedFiles });
  });

  /**
   * False when nothing was captured: there is no earlier snapshot to tell other
   * changes by, or the next turn went ahead meanwhile.
   */
  const captureCheckpointAsOf = Effect.fn("captureCheckpointAsOf")(function* (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly cwd: string;
    readonly checkpointRef: CheckpointRef;
    readonly since: string | undefined;
    readonly asOf: string;
    readonly earlierRef: CheckpointRef;
  }) {
    const { cwd, checkpointRef } = input;
    const { stageCheckpoint, publishCheckpointRefs } = checkpointStore;
    const earlierCommit = yield* checkpointStore.resolveCheckpointCommit({
      cwd,
      checkpointRef: input.earlierRef,
    });
    if (!earlierCommit || input.since === undefined || !stageCheckpoint || !publishCheckpointRefs) {
      return false;
    }
    const { commitOid } = yield* stageCheckpoint({
      cwd,
      checkpointRef,
      asOf: {
        // Some disks keep times in whole seconds.
        sinceMs: Date.parse(input.since) - 1_000,
        timeMs: Date.parse(input.asOf),
        earlierCommit,
      },
    });
    // That turn's own starting snapshot can have replaced this one's.
    if (yield* checkpointHandover.isClosed(input.threadId, input.turnId)) {
      return false;
    }
    yield* publishCheckpointRefs({ cwd, commitOid, checkpointRef });
    return true;
  });

  // Shared tail for both capture paths: creates the git checkpoint ref, diffs
  // it against the previous turn, then dispatches the domain events to update
  // the orchestration read model.
  const captureAndDispatchCheckpointUnguarded = Effect.fn("captureAndDispatchCheckpoint")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly thread: {
        readonly checkpoints: ReadonlyArray<OrchestrationCheckpointSummary>;
        readonly scheduledAttention?: { readonly turnId: TurnId | null } | undefined;
        readonly diffStatBaselineTurnCount: number;
      };
      readonly cwd: string;
      readonly turnCount: number;
      readonly assistantMessageId: MessageId | undefined;
      readonly providerSummaryFiles: ReadonlyArray<OrchestrationCheckpointFile> | undefined;
      readonly refreshSharedCheckoutSummaryFromCheckpoint: boolean;
      /** How the turn ended; null while it still runs. */
      readonly turnEnd: OrchestrationTurnEndState | null;
      /** When the turn's diff window opened (turn start). Undefined falls back
       * to the instantaneous live-session check alone. */
      readonly turnWindowStartIso: string | undefined;
      /** Captured after a restart: leaves out what changed in the checkout after this. */
      readonly asOf?: string;
      readonly createdAt: string;
    }) {
      // Looked up before the checkpoint is taken: a read that fails afterwards
      // would leave it in git without its record in the thread.
      const assistantMessageId =
        input.assistantMessageId ??
        Option.getOrElse(yield* readLastAssistantMessageId(projectionSnapshotQuery, input), () =>
          MessageId.make(`assistant:${input.turnId}`),
        );
      const fromTurnCount = Math.max(0, input.turnCount - 1);
      const fromCheckpointRef = checkpointRefForThreadTurn(input.threadId, fromTurnCount);
      const targetCheckpointRef = checkpointRefForThreadTurn(input.threadId, input.turnCount);
      const preTurnCheckpointRef = checkpointPreTurnRefForThreadTurn(input.threadId, input.turnId);
      const preTurnCountCheckpointRef = checkpointPreTurnRefForThreadTurnCount(
        input.threadId,
        input.turnCount,
      );

      const fromCheckpointExists = yield* checkpointStore.hasCheckpointRef({
        cwd: input.cwd,
        checkpointRef: fromCheckpointRef,
      });
      const preTurnCountCheckpointExists = yield* checkpointStore.hasCheckpointRef({
        cwd: input.cwd,
        checkpointRef: preTurnCountCheckpointRef,
      });
      const preTurnCheckpointExists = yield* checkpointStore.hasCheckpointRef({
        cwd: input.cwd,
        checkpointRef: preTurnCheckpointRef,
      });
      if (!fromCheckpointExists && !preTurnCountCheckpointExists && !preTurnCheckpointExists) {
        yield* Effect.logWarning("checkpoint capture missing summary baseline", {
          threadId: input.threadId,
          turnId: input.turnId,
          fromTurnCount,
        });
      }

      // Prefer `pre/<turnId>` when present: `turn.started` only writes it when
      // `pre/turn/<N+1>` was missing or stale (for example after an earlier
      // failed attempt or failed publish), so it is strictly fresher for this turn.
      const summaryFromCheckpointRef = preTurnCheckpointExists
        ? preTurnCheckpointRef
        : preTurnCountCheckpointExists
          ? preTurnCountCheckpointRef
          : fromCheckpointRef;
      if (input.asOf === undefined) {
        yield* checkpointStore.captureCheckpoint({
          cwd: input.cwd,
          checkpointRef: targetCheckpointRef,
        });
      } else if (
        !(yield* captureCheckpointAsOf({
          threadId: input.threadId,
          turnId: input.turnId,
          cwd: input.cwd,
          checkpointRef: targetCheckpointRef,
          since: input.turnWindowStartIso,
          asOf: input.asOf,
          // One taken partway through the turn is closer to its end.
          earlierRef: input.thread.checkpoints.some(
            (checkpoint) =>
              sameId(checkpoint.turnId, input.turnId) && checkpoint.status !== "missing",
          )
            ? targetCheckpointRef
            : summaryFromCheckpointRef,
        }))
      ) {
        return;
      }

      // Invalidate the workspace entry cache so the @-mention file picker
      // reflects files created or deleted during this turn.
      yield* workspaceEntries.invalidate(input.cwd);

      const hasConcurrentSession = yield* hasConcurrentSessionInWorkspace({
        threadId: input.threadId,
        cwd: input.cwd,
        turnWindowStartIso: input.turnWindowStartIso,
        turnWindowEndIso: input.asOf,
      });
      let confirmedEmptyDiff = false;
      const files = yield* checkpointStore
        .diffCheckpoints({
          cwd: input.cwd,
          fromCheckpointRef: summaryFromCheckpointRef,
          toCheckpointRef: targetCheckpointRef,
          fallbackFromToHead: false,
          ignoreWhitespace: false,
        })
        .pipe(
          Effect.map((diff) => {
            // Never infer this from a filtered or fallback summary.
            confirmedEmptyDiff = diff.trim() === "" && !input.providerSummaryFiles?.length;
            return parseTurnDiffFilesFromUnifiedDiff(diff).map(checkpointFileFromParsedDiff);
          }),
          Effect.flatMap((diffFiles) =>
            withoutHeadMovementFiles({
              threadId: input.threadId,
              turnId: input.turnId,
              cwd: input.cwd,
              fromCheckpointRef: summaryFromCheckpointRef,
              toCheckpointRef: targetCheckpointRef,
              files: diffFiles,
              providerSummaryFiles: input.providerSummaryFiles,
            }),
          ),
          Effect.flatMap((derivedFiles) => {
            if (!hasConcurrentSession) {
              return Effect.succeed(derivedFiles);
            }

            if (!input.refreshSharedCheckoutSummaryFromCheckpoint) {
              const providerFiles = cloneCheckpointFiles(input.providerSummaryFiles);
              if (providerFiles !== undefined) {
                return Effect.succeed(providerFiles);
              }

              return Effect.logWarning("skipping shared-checkout checkpoint file summary", {
                threadId: input.threadId,
                turnId: input.turnId,
                turnCount: input.turnCount,
                cwd: input.cwd,
                derivedFileCount: derivedFiles.length,
                providerFileCount: 0,
              }).pipe(Effect.as([]));
            }

            const sharedCheckoutFiles = sharedCheckoutFilesFromDerivedDiff({
              derivedFiles,
              providerSummaryFiles: input.providerSummaryFiles,
            });
            if (sharedCheckoutFiles !== null) {
              return Effect.succeed(sharedCheckoutFiles);
            }

            return Effect.logWarning("skipping shared-checkout checkpoint file summary", {
              threadId: input.threadId,
              turnId: input.turnId,
              turnCount: input.turnCount,
              cwd: input.cwd,
              derivedFileCount: derivedFiles.length,
              providerFileCount: input.providerSummaryFiles?.length ?? 0,
            }).pipe(Effect.as(cloneCheckpointFiles(input.providerSummaryFiles) ?? []));
          }),
          Effect.catch((error) => {
            confirmedEmptyDiff = false;
            const fallbackFiles = cloneCheckpointFiles(input.providerSummaryFiles);
            if (fallbackFiles !== undefined) {
              return Effect.logWarning("failed to derive checkpoint file summary", {
                threadId: input.threadId,
                turnId: input.turnId,
                turnCount: input.turnCount,
                detail: error.message,
                fallback: "provider-summary",
              }).pipe(Effect.as(fallbackFiles));
            }

            return Effect.gen(function* () {
              yield* appendCaptureFailureActivity({
                threadId: input.threadId,
                turnId: input.turnId,
                detail: `Checkpoint captured, but turn diff summary is unavailable: ${error.message}`,
                createdAt: input.createdAt,
              });
              yield* Effect.logWarning("failed to derive checkpoint file summary", {
                threadId: input.threadId,
                turnId: input.turnId,
                turnCount: input.turnCount,
                detail: error.message,
              });
              return [];
            });
          }),
        );

      // Only a turn's final capture measures: the rollup adds later turns' live
      // summaries on top of the newest measurement, so a mid-turn one would
      // freeze the badge while that same turn keeps editing.
      const threadDiffStat = input.turnEnd
        ? yield* measureThreadDiffStat({
            threadId: input.threadId,
            turnId: input.turnId,
            cwd: input.cwd,
            checkpointRef: targetCheckpointRef,
            turnCount: input.turnCount,
            files,
            checkpoints: input.thread.checkpoints,
            diffStatBaselineTurnCount: input.thread.diffStatBaselineTurnCount,
          })
        : undefined;

      if (
        input.turnEnd === "completed" &&
        confirmedEmptyDiff &&
        input.thread.scheduledAttention?.turnId === input.turnId
      ) {
        yield* scheduled.beforeCaptureEnd(input.threadId, input.turnId);
      }
      const status = input.turnEnd === "error" ? "error" : "ready";
      yield* orchestrationEngine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: serverCommandId("checkpoint-turn-diff-complete"),
        ...(confirmedEmptyDiff && input.thread.scheduledAttention?.turnId === input.turnId
          ? { confirmedEmptyDiff: true as const }
          : {}),
        threadId: input.threadId,
        turnId: input.turnId,
        completedAt: input.createdAt,
        checkpointRef: targetCheckpointRef,
        status,
        files,
        ...(threadDiffStat !== undefined ? { threadDiffStat } : {}),
        assistantMessageId,
        checkpointTurnCount: input.turnCount,
        // A capture ends a turn as completed or failed. One that was stopped is
        // ingestion's to end (turnEnd.ts).
        completesTurn: input.turnEnd === "completed" || input.turnEnd === "error",
        createdAt: input.createdAt,
      });
      yield* appendCheckpointFileChangeActivity({
        threadId: input.threadId,
        turnId: input.turnId,
        turnCount: input.turnCount,
        files,
        createdAt: input.createdAt,
      });
      yield* receiptBus.publish({
        type: "checkpoint.diff.finalized",
        threadId: input.threadId,
        turnId: input.turnId,
        checkpointTurnCount: input.turnCount,
        checkpointRef: targetCheckpointRef,
        status,
        createdAt: input.createdAt,
      });
      if (input.turnEnd) {
        yield* receiptBus.publish({
          type: "turn.processing.quiesced",
          threadId: input.threadId,
          turnId: input.turnId,
          checkpointTurnCount: input.turnCount,
          createdAt: input.createdAt,
        });
      }

      yield* orchestrationEngine.dispatch({
        type: "thread.activity.append",
        commandId: serverCommandId("checkpoint-captured-activity"),
        threadId: input.threadId,
        activity: {
          id: EventId.make(crypto.randomUUID()),
          tone: "info",
          kind: "checkpoint.captured",
          summary: "Checkpoint captured",
          payload: {
            turnCount: input.turnCount,
            status,
          },
          turnId: input.turnId,
          createdAt: input.createdAt,
        },
        createdAt: input.createdAt,
      });
    },
  );

  // Captures a real git checkpoint when a turn completes via a runtime event.
  /**
   * Every capture runs under its thread's handover lock and is skipped for a
   * turn that was closed; see checkpointHandover. False when it was skipped.
   */
  const captureAndDispatchCheckpoint = (
    input: Parameters<typeof captureAndDispatchCheckpointUnguarded>[0],
  ) =>
    checkpointHandover
      .capture(input.threadId, input.turnId, captureAndDispatchCheckpointUnguarded(input))
      .pipe(Effect.map(Option.isSome));

  /**
   * Ends a turn whose final capture did not happen after all. A turn ends with
   * its final capture (the capture's turn-diff event carries `completesTurn`),
   * and ingestion ends the turns of a checkout without git; this covers the
   * rest: a capture that failed or came too late, and a session running
   * outside its thread's git checkout. Without it the turn stays "running" for
   * good. The projections settle only the turn still running, so a late end is
   * a no-op.
   */
  const settleTurnWithoutCheckpoint = (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly runtimeState: string | undefined;
    readonly createdAt: string;
  }) =>
    orchestrationEngine.dispatch({
      type: "thread.turn.complete",
      checkpointFallback: true,
      commandId: serverCommandId("turn-complete-without-checkpoint"),
      threadId: input.threadId,
      turnId: input.turnId,
      state: turnEndStateFromRuntime(input.runtimeState),
      completedAt: input.createdAt,
      createdAt: input.createdAt,
    });

  const captureCheckpointFromTurnCompletion = Effect.fn("captureCheckpointFromTurnCompletion")(
    function* (event: Extract<ProviderRuntimeEvent, { type: "turn.completed" }>) {
      const turnId = toTurnId(event.turnId);
      if (!turnId) {
        return;
      }

      const thread = yield* resolveThreadForCapture(event.threadId);
      if (!thread) {
        return;
      }

      // Clearing the session after a replacement finishes does not give the old
      // turn its checkout back. A capture would make that old turn latest again.
      const active = thread.session?.activeTurnId;
      const owner = active ?? thread.latestTurn?.turnId;
      if (owner && !sameId(owner, turnId)) {
        const key = { threadId: thread.id, turnId };
        // When idle, protect a finished replacement's checkpoint. A newer
        // turn may already have an early diff before its session start.
        const cleared = active
          ? yield* projectionTurns.getByTurnId(key).pipe(Effect.map(Option.map((row) => row.state)))
          : yield* projectionTurns.getStateBeforeLatest(key);
        // Ingestion owns interrupted turns and checkouts without git.
        if (
          Option.isSome(cleared) &&
          cleared.value === "running" &&
          turnEndStateFromRuntime(event.payload.state) !== "interrupted" &&
          checkoutEndsTurnsWithCheckpoints(thread.checkpointContext)
        ) {
          yield* settleTurnWithoutCheckpoint({
            threadId: thread.id,
            turnId,
            runtimeState: event.payload.state,
            createdAt: event.createdAt,
          });
        }
        // An unknown id can be auxiliary while another turn holds the thread.
        if (active || Option.isSome(cleared)) return;
      }

      const projects = yield* resolveThreadProjects(thread.projectId);
      const checkpointCwd = yield* resolveCheckpointCwd({
        threadId: thread.id,
        thread,
        projects,
        preferSessionRuntime: true,
        owner: event.participantId ?? null,
      });
      if (!checkpointCwd) {
        // Ingestion ends the turns of a checkout without git; a session
        // working outside its git checkout is left to this reactor.
        const checkpointContext = yield* projectionSnapshotQuery
          .getThreadCheckpointContext(thread.id)
          .pipe(Effect.map(Option.getOrUndefined));
        if (checkoutEndsTurnsWithCheckpoints(checkpointContext)) {
          yield* settleTurnWithoutCheckpoint({
            threadId: thread.id,
            turnId,
            runtimeState: event.payload.state,
            createdAt: event.createdAt,
          });
        }
        return;
      }

      // If an early diff event already created a placeholder or real checkpoint
      // for this turn, refresh that same turn count. The capture path will only
      // keep provider-reported summaries for shared checkouts; otherwise the
      // final checkpoint diff is authoritative.
      const existingCheckpoint = thread.checkpoints.find(
        (checkpoint) => checkpoint.turnId === turnId,
      );
      const currentTurnCount = thread.checkpoints.reduce(
        (maxTurnCount, checkpoint) => Math.max(maxTurnCount, checkpoint.checkpointTurnCount),
        0,
      );
      const nextTurnCount = existingCheckpoint
        ? existingCheckpoint.checkpointTurnCount
        : currentTurnCount + 1;
      const providerSummaryFiles = existingCheckpoint?.files;

      const captured = yield* captureAndDispatchCheckpoint({
        threadId: thread.id,
        turnId,
        thread,
        cwd: checkpointCwd,
        turnCount: nextTurnCount,
        assistantMessageId: undefined,
        providerSummaryFiles,
        refreshSharedCheckoutSummaryFromCheckpoint: true,
        turnEnd: turnEndStateFromRuntime(event.payload.state),
        turnWindowStartIso: turnWindowStartIsoForThread(thread, turnId),
        createdAt: event.createdAt,
      });
      if (!captured) {
        yield* settleTurnWithoutCheckpoint({
          threadId: thread.id,
          turnId,
          runtimeState: event.payload.state,
          createdAt: event.createdAt,
        });
      }
    },
  );

  /**
   * The final capture of a turn a restart cut off. Its agent may have stopped
   * long ago, so only what the checkout held by then counts.
   */
  const captureCheckpointOfCutTurn = Effect.fn("captureCheckpointOfCutTurn")(function* (
    turn: CutTurnToCapture,
  ) {
    const { threadId, turnId, stoppedAt } = turn;
    const thread = yield* resolveThreadForCapture(threadId);
    if (!thread || !sameId(thread.latestTurn?.turnId, turnId)) {
      return;
    }
    const cwd = yield* resolveCheckpointCwd({
      threadId,
      // The runtime that knew where it worked is gone; the thread still says.
      thread: { ...thread, worktreePath: thread.effectiveCwd ?? thread.worktreePath },
      projects: yield* resolveThreadProjects(thread.projectId),
      preferSessionRuntime: false,
    });
    if (!cwd) {
      return;
    }
    const existing = thread.checkpoints.find((checkpoint) => sameId(checkpoint.turnId, turnId));
    yield* captureAndDispatchCheckpoint({
      threadId,
      turnId,
      thread,
      cwd,
      turnCount:
        existing?.checkpointTurnCount ??
        Math.max(0, ...thread.checkpoints.map((entry) => entry.checkpointTurnCount)) + 1,
      assistantMessageId: undefined,
      providerSummaryFiles: existing?.files,
      refreshSharedCheckoutSummaryFromCheckpoint: true,
      turnEnd: "interrupted",
      turnWindowStartIso: turnWindowStartIsoForThread(thread, turnId),
      asOf: stoppedAt,
      createdAt: turn.cutAt,
    });
  });

  // Captures a real git checkpoint when a placeholder checkpoint (status "missing")
  // is detected via a domain event. This replaces the placeholder with a real
  // git-ref-based checkpoint.
  //
  // ProviderRuntimeIngestion creates placeholder checkpoints on turn.diff.updated
  // events from the Codex runtime. This handler fires when the corresponding
  // domain event arrives, allowing the reactor to capture the actual filesystem
  // state into a git ref and dispatch a replacement checkpoint.
  const captureCheckpointFromPlaceholder = Effect.fn("captureCheckpointFromPlaceholder")(function* (
    event: Extract<OrchestrationEvent, { type: "thread.turn-diff-completed" }>,
  ) {
    const { threadId, turnId, checkpointTurnCount, status } = event.payload;

    // Only replace placeholders; skip events from our own real captures.
    if (status !== "missing") {
      return;
    }

    const thread = yield* resolveThreadForCapture(threadId);
    if (!thread) {
      yield* Effect.logWarning("checkpoint capture from placeholder skipped: thread not found", {
        threadId,
      });
      return;
    }

    const activeTurnId = thread.session?.activeTurnId ?? null;
    const completesTurn =
      event.payload.completesTurn !== undefined
        ? event.payload.completesTurn
        : activeTurnId === null || !sameId(activeTurnId, turnId);
    // If a real checkpoint already exists for this turn, skip.
    if (
      thread.checkpoints.some(
        (checkpoint) => checkpoint.turnId === turnId && checkpoint.status !== "missing",
      )
    ) {
      yield* Effect.logDebug(
        "checkpoint capture from placeholder skipped: real checkpoint already exists",
        { threadId, turnId },
      );
      return;
    }

    const projects = yield* resolveThreadProjects(thread.projectId);
    const checkpointCwd = yield* resolveCheckpointCwd({
      threadId,
      thread,
      projects,
      preferSessionRuntime: true,
    });
    if (!checkpointCwd) {
      return;
    }

    yield* captureAndDispatchCheckpoint({
      threadId,
      turnId,
      thread,
      cwd: checkpointCwd,
      turnCount: checkpointTurnCount,
      assistantMessageId: event.payload.assistantMessageId ?? undefined,
      providerSummaryFiles: event.payload.files,
      refreshSharedCheckoutSummaryFromCheckpoint: false,
      turnEnd: completesTurn ? "completed" : null,
      turnWindowStartIso: turnWindowStartIsoForThread(thread, turnId),
      createdAt: event.payload.completedAt,
    });
  });

  /**
   * Takes what is still missing before a turn. A baseline and a pre-turn ref
   * wanted together are the same moment, so they are one snapshot.
   */
  const captureBaselineWith = Effect.fn("captureBaselineWith")(function* (input: {
    readonly cwd: string;
    readonly threadId: ThreadId;
    readonly turnCount: number;
    readonly baselineRef: CheckpointRef;
    readonly baselineExists: boolean;
    readonly preTurnRef: CheckpointRef | undefined;
    readonly createdAt: string;
  }) {
    const [checkpointRef, ...alsoCheckpointRefs] = [
      ...(input.baselineExists ? [] : [input.baselineRef]),
      ...(input.preTurnRef !== undefined ? [input.preTurnRef] : []),
    ];
    if (checkpointRef === undefined) {
      return undefined;
    }
    let capturedHeadCommit: string | null | undefined;
    if (
      checkpointStore.stageCheckpoint !== undefined &&
      checkpointStore.publishCheckpointRefs !== undefined
    ) {
      const staged = yield* checkpointStore.stageCheckpoint({
        cwd: input.cwd,
        checkpointRef,
      });
      yield* checkpointStore.publishCheckpointRefs({
        cwd: input.cwd,
        commitOid: staged.commitOid,
        checkpointRef,
        alsoCheckpointRefs,
        ...(!input.baselineExists ? { createOnlyRefs: [input.baselineRef] } : {}),
      });
      capturedHeadCommit = staged.headCommit;
    } else {
      yield* checkpointStore.captureCheckpoint({
        cwd: input.cwd,
        checkpointRef,
        alsoCheckpointRefs,
        ...(!input.baselineExists ? { createOnlyRefs: [input.baselineRef] } : {}),
      });
    }
    if (!input.baselineExists) {
      yield* receiptBus.publish({
        type: "checkpoint.baseline.captured",
        threadId: input.threadId,
        checkpointTurnCount: input.turnCount,
        checkpointRef: input.baselineRef,
        createdAt: input.createdAt,
      });
    }
    return capturedHeadCommit;
  });

  const ensurePreTurnBaselineFromTurnStart = Effect.fn("ensurePreTurnBaselineFromTurnStart")(
    function* (event: Extract<ProviderRuntimeEvent, { type: "turn.started" }>) {
      const turnId = toTurnId(event.turnId);
      if (!turnId) {
        return;
      }

      const threadId = event.threadId;
      const thread = yield* projectionSnapshotQuery
        .getThreadCheckpointContext(threadId)
        .pipe(Effect.map(Option.getOrUndefined));
      if (!thread) {
        return;
      }

      const checkpointCwd = yield* resolveCheckpointCwd({
        threadId,
        thread,
        projects: [{ id: thread.projectId, workspaceRoot: thread.workspaceRoot }],
        preferSessionRuntime: false,
        owner: event.participantId ?? null,
      });
      if (!checkpointCwd) {
        return;
      }

      const currentTurnCount = thread.checkpoints.reduce(
        (maxTurnCount, checkpoint) => Math.max(maxTurnCount, checkpoint.checkpointTurnCount),
        0,
      );
      const baselineCheckpointRef = checkpointRefForThreadTurn(threadId, currentTurnCount);
      const preTurnCheckpointRef = checkpointPreTurnRefForThreadTurn(threadId, turnId);
      yield* checkpointHandover.withPreTurnLock(threadId, (preTurn) =>
        Effect.gen(function* () {
          const baselineExists = yield* checkpointStore.hasCheckpointRef({
            cwd: checkpointCwd,
            checkpointRef: baselineCheckpointRef,
          });
          // Only consume `pre/turn/<N+1>` when ProviderCommandReactor actively
          // dispatched this turn start to the provider: a failed request or a
          // direct runtime `turn.started` after checkout edits must take a fresh
          // `pre/<turnId>` baseline instead of inheriting an older capture.
          const latest = preTurn.getLatest();
          if (
            baselineExists &&
            latest !== null &&
            latest.sentToProvider &&
            (latest.consumedByTurnId === null || latest.consumedByTurnId === turnId) &&
            latest.cwd === checkpointCwd &&
            latest.turnCount === currentTurnCount + 1
          ) {
            const latestExists = yield* checkpointStore.hasCheckpointRef({
              cwd: checkpointCwd,
              checkpointRef: latest.checkpointRef as CheckpointRef,
            });
            if (latestExists) {
              latest.consumedByTurnId = turnId;
              return;
            }
          }
          // The message went out without a snapshot. One an earlier request left
          // under this turn's number is older than edits the user made since,
          // so Undo would take those back too if the capture below fails.
          if (preTurn.takeLeftover()) {
            yield* checkpointStore
              .deleteCheckpointRefs({
                cwd: checkpointCwd,
                checkpointRefs: [
                  checkpointPreTurnRefForThreadTurnCount(threadId, currentTurnCount + 1),
                ],
              })
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("could not remove an earlier request's snapshot", {
                    threadId,
                    turnId,
                    detail: error.message,
                  }),
                ),
              );
          }
          const preTurnCheckpointExists = yield* checkpointStore.hasCheckpointRef({
            cwd: checkpointCwd,
            checkpointRef: preTurnCheckpointRef,
          });
          yield* captureBaselineWith({
            cwd: checkpointCwd,
            threadId,
            turnCount: currentTurnCount,
            baselineRef: baselineCheckpointRef,
            baselineExists,
            preTurnRef: preTurnCheckpointExists ? undefined : preTurnCheckpointRef,
            createdAt: event.createdAt,
          });
        }),
      );
    },
  );

  const refreshLocalGitStatusFromTurnCompletion = Effect.fn(
    "refreshLocalGitStatusFromTurnCompletion",
  )(function* (event: Extract<ProviderRuntimeEvent, { type: "turn.completed" }>) {
    const sessionRuntime = yield* resolveSessionRuntimeForThread(
      event.threadId,
      event.participantId ?? null,
    );
    if (Option.isNone(sessionRuntime)) {
      return;
    }

    yield* vcsStatusBroadcaster.refreshLocalStatus(sessionRuntime.value.cwd).pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to refresh local git status after turn completion", {
          threadId: event.threadId,
          turnId: event.turnId ?? null,
          cwd: sessionRuntime.value.cwd,
          detail: error.message,
        }),
      ),
    );
  });

  const ensurePreTurnBaselineFromDomainTurnStart = Effect.fn(
    "ensurePreTurnBaselineFromDomainTurnStart",
  )(function* (
    event: Extract<
      OrchestrationEvent,
      { type: "thread.turn-start-requested" | "thread.message-sent" }
    >,
  ) {
    if (event.type === "thread.message-sent") {
      if (
        event.payload.role !== "user" ||
        event.payload.streaming ||
        event.payload.turnId !== null
      ) {
        return;
      }
    }

    const threadId = event.payload.threadId;
    const requestKey = `${event.commandId ?? ""}:${event.payload.messageId}:${event.payload.createdAt}`;

    yield* checkpointHandover.withPreTurnClaim(threadId, requestKey, (claim) =>
      Effect.gen(function* () {
        if (!claim.claimed) {
          return;
        }
        let projectId: ProjectId;
        let checkpointCwd: string | undefined;
        let currentTurnCount: number;
        let turnInFlight: boolean;
        let retakesSnapshot: boolean;
        // Until the previous turn's final capture is taken, its own baseline can
        // sit under the number this turn would use, and the checkout can still
        // change. The message's send takes this snapshot then, after waiting.
        const previousNotCaptured = (latestTurn: OrchestrationLatestTurn | null) =>
          latestTurn === null
            ? Effect.succeed(false)
            : checkpointHandover.owesFinalCapture(threadId, latestTurn.turnId);
        if (event.type === "thread.message-sent") {
          const [shellOption, checkpointContextOption] = yield* Effect.all(
            [
              projectionSnapshotQuery.getThreadShellById(threadId),
              projectionSnapshotQuery.getThreadCheckpointContext(threadId),
            ],
            { concurrency: "unbounded" },
          );
          const shell = Option.getOrUndefined(shellOption);
          const checkpointContext = Option.getOrUndefined(checkpointContextOption);
          if (!shell || !checkpointContext || (yield* previousNotCaptured(shell.latestTurn))) {
            return;
          }
          checkpointCwd = yield* resolveCheckpointCwd({
            threadId,
            thread: {
              projectId: checkpointContext.projectId,
              worktreePath: checkpointContext.worktreePath,
            },
            projects: [
              { id: checkpointContext.projectId, workspaceRoot: checkpointContext.workspaceRoot },
            ],
            preferSessionRuntime: false,
          });
          if (!checkpointCwd) {
            return;
          }
          currentTurnCount = checkpointContext.checkpoints.reduce(
            (maxTurnCount, checkpoint) => Math.max(maxTurnCount, checkpoint.checkpointTurnCount),
            0,
          );
          projectId = checkpointContext.projectId;
          turnInFlight = shell.latestTurn?.state === "running";
          retakesSnapshot = !turnInFlight;
        } else {
          const [shellOption, checkpointContextOption, messageOption] = yield* Effect.all(
            [
              projectionSnapshotQuery.getThreadShellById(threadId),
              projectionSnapshotQuery.getThreadCheckpointContext(threadId),
              projectionSnapshotQuery.getThreadMessage({
                threadId,
                messageId: event.payload.messageId,
              }),
            ],
            { concurrency: "unbounded" },
          );
          const shell = Option.getOrUndefined(shellOption);
          const checkpointContext = Option.getOrUndefined(checkpointContextOption);
          if (!shell || !checkpointContext || (yield* previousNotCaptured(shell.latestTurn))) {
            return;
          }

          checkpointCwd = yield* resolveCheckpointCwd({
            threadId,
            thread: {
              projectId: checkpointContext.projectId,
              worktreePath: checkpointContext.worktreePath,
            },
            projects: [
              { id: checkpointContext.projectId, workspaceRoot: checkpointContext.workspaceRoot },
            ],
            preferSessionRuntime: false,
          });
          if (!checkpointCwd) {
            return;
          }

          currentTurnCount = checkpointContext.checkpoints.reduce(
            (maxTurnCount, checkpoint) => Math.max(maxTurnCount, checkpoint.checkpointTurnCount),
            0,
          );
          projectId = checkpointContext.projectId;
          // A snapshot left by an earlier request that never became a turn (the
          // provider failed to start) would stretch this turn's diff back to that
          // attempt, claiming everything that changed in the checkout since. Each
          // new request retakes it, unless a turn is running: a queued follow-up
          // must not move that turn's baseline. A request that arrives with its own
          // new user message was covered when the message landed; Retry reuses an
          // old message, so it retakes on the request itself.
          turnInFlight = shell.latestTurn?.state === "running";
          retakesSnapshot =
            !turnInFlight &&
            Option.getOrUndefined(messageOption)?.createdAt !== event.payload.createdAt;
        }

        const nextTurnCount = currentTurnCount + 1;
        const baselineCheckpointRef = checkpointRefForThreadTurn(threadId, currentTurnCount);
        const preTurnCountCheckpointRef = checkpointPreTurnRefForThreadTurnCount(
          threadId,
          nextTurnCount,
        );

        // The message waits for this claim, so it gets the message's own limit.
        const snapshotWait = yield* makeSnapshotWaitBudget(projectId).pipe(
          Effect.provideService(SnapshotWaitLimits, snapshotWaitLimits),
        );
        const capture = checkpointHandover.withPreTurnLock(threadId, (preTurn) =>
          Effect.gen(function* () {
            if (claim.isInvalidated()) {
              return;
            }
            const [existingRefs, headCommitBefore] = yield* Effect.all(
              [
                checkpointStore.hasCheckpointRefs !== undefined
                  ? checkpointStore.hasCheckpointRefs({
                      cwd: checkpointCwd,
                      checkpointRefs: [baselineCheckpointRef, preTurnCountCheckpointRef],
                    })
                  : Effect.all(
                      [baselineCheckpointRef, preTurnCountCheckpointRef].map((checkpointRef) =>
                        checkpointStore
                          .hasCheckpointRef({ cwd: checkpointCwd, checkpointRef })
                          .pipe(Effect.map((exists) => [checkpointRef, exists] as const)),
                      ),
                      { concurrency: "unbounded" },
                    ).pipe(Effect.map((entries) => new Map(entries))),
                checkpointStore.resolveHeadCommit !== undefined
                  ? checkpointStore.resolveHeadCommit(checkpointCwd)
                  : Effect.succeed<string | null | undefined>(undefined),
              ],
              { concurrency: "unbounded" },
            );
            const baselineExists = existingRefs.get(baselineCheckpointRef) === true;
            const preTurnCountCheckpointExists =
              existingRefs.get(preTurnCountCheckpointRef) === true;
            const latest = preTurn.getLatest();
            const headMatches =
              latest === null ||
              latest.headCommit === undefined ||
              headCommitBefore === undefined ||
              latest.headCommit === headCommitBefore;
            const alreadyCapturedForRequest =
              latest !== null &&
              latest.consumedByTurnId === null &&
              latest.cwd === checkpointCwd &&
              latest.turnCount === nextTurnCount &&
              latest.requestKey === requestKey &&
              preTurnCountCheckpointExists &&
              headMatches;
            const shouldCapturePreTurn =
              !alreadyCapturedForRequest && (!preTurnCountCheckpointExists || retakesSnapshot);
            const capturedHeadCommit = yield* captureBaselineWith({
              cwd: checkpointCwd,
              threadId,
              turnCount: currentTurnCount,
              baselineRef: baselineCheckpointRef,
              baselineExists,
              preTurnRef: shouldCapturePreTurn ? preTurnCountCheckpointRef : undefined,
              createdAt: event.occurredAt,
            });
            if (shouldCapturePreTurn && !claim.isInvalidated()) {
              const recordedHeadCommit =
                capturedHeadCommit !== undefined
                  ? capturedHeadCommit
                  : checkpointStore.resolveHeadCommit !== undefined &&
                      headCommitBefore !== undefined
                    ? (yield* checkpointStore.resolveHeadCommit(checkpointCwd)) === headCommitBefore
                      ? headCommitBefore
                      : undefined
                    : undefined;
              if (claim.isInvalidated()) return;
              preTurn.setLatest({
                cwd: checkpointCwd,
                turnCount: nextTurnCount,
                requestKey,
                checkpointRef: preTurnCountCheckpointRef,
                ...(recordedHeadCommit !== undefined ? { headCommit: recordedHeadCommit } : {}),
                sentToProvider: false,
                consumedByTurnId: null,
              });
            }
          }),
        );
        yield* snapshotWait.limit(capture);
      }),
    );
  });

  const checkoutRevertLocks = new Map<string, Semaphore.Semaphore>();
  const revertLockFor = (cwd: string) =>
    Effect.gen(function* () {
      const normalized = normalizeWorkspacePath(cwd);
      const existing = checkoutRevertLocks.get(normalized);
      if (existing !== undefined) {
        return existing;
      }
      const created = yield* Semaphore.make(1);
      checkoutRevertLocks.set(normalized, created);
      return created;
    });

  const handleRevertRequested = Effect.fn("handleRevertRequested")(function* (
    event: Extract<OrchestrationEvent, { type: "thread.checkpoint-revert-requested" }>,
  ) {
    const runRevert = Effect.gen(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      const failRevert = (detail: string) =>
        appendRevertFailureActivity({
          threadId: event.payload.threadId,
          turnCount: event.payload.turnCount,
          detail,
          createdAt: now,
        }).pipe(
          Effect.catch(() => Effect.void),
          Effect.asVoid,
        );

      const contextResult = yield* checkpointRevert.resolveContext({
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
      });
      if (contextResult.kind === "unavailable") {
        yield* failRevert(contextResult.detail);
        return;
      }
      // A project can close while the dialog is open. Never widen a selective
      // preview to a whole checkout, even if the worktree is now private.
      const context = event.payload.workspaceRestoreConfirmed
        ? contextResult.context
        : { ...contextResult.context, mode: "selective" as const };

      const cut = resolveRevertCut({
        turns: yield* projectionTurns.listByThreadId({ threadId: event.payload.threadId }),
        messages: context.thread.messages,
        turnCount: event.payload.turnCount,
      });
      // Asked for twice (two windows): the first already undid it. Going on
      // would restore files over anything changed since.
      if (cut === null) return;
      const confirmed =
        context.mode === "selective"
          ? yield* checkpointRevert.confirmFiles(context, event.payload)
          : undefined;
      if (confirmed && "refused" in confirmed) {
        yield* failRevert(confirmed.refused);
        return;
      }
      const rolledBackTurns = cut.undoneTurnCount;
      const targetUserMessageId = targetUserMessageIdForCheckpointRewind({
        thread: context.thread,
        targetTurnCount: event.payload.turnCount,
        fromMessageId: cut.fromMessageId,
      });
      // An agent that forgets by starting over (Antigravity) is stopped, and
      // its conversation forgotten, before any file is restored: a command it
      // still ran could otherwise write over a restored file. Nothing is
      // started for an agent that isn't running.
      // The lookup fails only when the thread's provider instance is no longer
      // registered (removed or turned off). Removing an instance ends its
      // runtimes, so nothing of it can still write: the files are restored as
      // for an agent that isn't running.
      const capabilities =
        rolledBackTurns > 0
          ? yield* Effect.result(
              providerService.getCapabilities(
                context.thread.session?.providerInstanceId ??
                  context.thread.modelSelection.instanceId,
              ),
            )
          : undefined;
      const startsOver =
        capabilities?._tag === "Success" &&
        capabilities.success.conversationRollback === "new-session";
      // Undefined: not such an agent. A failure means it couldn't be found or
      // stopped: something it runs could still write, so no file is restored.
      const stopped = startsOver
        ? yield* Effect.result(
            providerService.rollbackConversation({
              threadId: event.payload.threadId,
              numTurns: rolledBackTurns,
              ...(targetUserMessageId !== undefined ? { targetUserMessageId } : {}),
            }),
          )
        : undefined;
      if (stopped !== undefined && stopped._tag === "Failure") {
        yield* Effect.logWarning("checkpoint revert could not stop the agent", {
          threadId: event.payload.threadId,
          cause: String(stopped.failure),
        });
        yield* failRevert(
          "The agent couldn't be stopped, so no file was restored: something it runs could still write to them. Stop it and try again.",
        );
        return;
      }
      const startedOver =
        stopped?._tag === "Success" ? stopped.success.conversationRolledBack : undefined;

      const restored = yield* Effect.result(checkpointRevert.applyRevert(context, confirmed));
      const revertOutcome = restored._tag === "Success" ? restored.success : null;
      if (revertOutcome === null) {
        const filesDetail =
          restored._tag === "Failure"
            ? restored.failure.message
            : `Filesystem checkpoint is unavailable for turn ${event.payload.turnCount}.`;
        // Both facts: the agent already forgot, the files stayed as they were.
        yield* failRevert(
          startedOver === true
            ? `${filesDetail} The agent's conversation was already reset: it no longer remembers the turns after this point.`
            : filesDetail,
        );
        return;
      }

      // Invalidate the workspace entry cache so the @-mention file picker
      // reflects the reverted filesystem state.
      yield* workspaceEntries.invalidate(context.cwd);
      // The Source panel would list the undone files until its next own look.
      yield* vcsStatusBroadcaster
        .refreshLocalStatus(context.cwd)
        .pipe(Effect.ignoreCause({ log: true }));

      yield* appendRevertOutcomeActivity({
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        outcome: revertOutcome,
        createdAt: now,
      }).pipe(Effect.catch(() => Effect.void));

      if (rolledBackTurns > 0) {
        if (startsOver || context.hasProviderSession) {
          const rollback =
            startedOver !== undefined
              ? { conversationRolledBack: startedOver }
              : yield* providerService.rollbackConversation({
                  threadId: event.payload.threadId,
                  numTurns: rolledBackTurns,
                  ...(targetUserMessageId !== undefined ? { targetUserMessageId } : {}),
                });
          if (!rollback.conversationRolledBack) {
            yield* orchestrationEngine
              .dispatch({
                type: "thread.activity.append",
                commandId: serverCommandId("checkpoint-revert-rollback-unsupported"),
                threadId: event.payload.threadId,
                activity: {
                  id: EventId.make(crypto.randomUUID()),
                  tone: "warning",
                  kind: "checkpoint.revert.rollback-unsupported",
                  summary:
                    "Files were reverted, but this agent can't forget the reverted turns: it still remembers them.",
                  payload: {
                    turnCount: event.payload.turnCount,
                    rolledBackTurns,
                  },
                  turnId: null,
                  createdAt: now,
                },
                createdAt: now,
              })
              .pipe(Effect.catch(() => Effect.void));
          }
        } else {
          // Files can revert without a live session, but provider conversation
          // state cannot; surface it instead of failing the whole revert.
          yield* orchestrationEngine
            .dispatch({
              type: "thread.activity.append",
              commandId: serverCommandId("checkpoint-revert-rollback-skipped"),
              threadId: event.payload.threadId,
              activity: {
                id: EventId.make(crypto.randomUUID()),
                tone: "warning",
                kind: "checkpoint.revert.rollback-skipped",
                summary:
                  "Provider conversation was not rolled back: no active session. The provider may still remember reverted turns.",
                payload: {
                  turnCount: event.payload.turnCount,
                  rolledBackTurns,
                },
                turnId: null,
                createdAt: now,
              },
              createdAt: now,
            })
            .pipe(Effect.catch(() => Effect.void));
        }
      }

      const staleCheckpointRefs = context.thread.checkpoints
        .filter((checkpoint) => checkpoint.checkpointTurnCount > event.payload.turnCount)
        .flatMap((checkpoint) => [
          checkpoint.checkpointRef,
          checkpointPreTurnRefForThreadTurn(event.payload.threadId, checkpoint.turnId),
          checkpointPreTurnRefForThreadTurnCount(
            event.payload.threadId,
            checkpoint.checkpointTurnCount,
          ),
        ]);

      if (staleCheckpointRefs.length > 0) {
        yield* checkpointStore.deleteCheckpointRefs({
          cwd: context.cwd,
          checkpointRefs: staleCheckpointRefs,
        });
      }
      yield* checkpointHandover.clearPreTurn(event.payload.threadId);

      yield* orchestrationEngine
        .dispatch({
          type: "thread.revert.complete",
          commandId: serverCommandId("checkpoint-revert-complete"),
          threadId: event.payload.threadId,
          turnCount: event.payload.turnCount,
          keptTurnIds: settingsChangeTurnsRevertKeeps(context.thread, event.payload.turnCount, cut),
          ...(cut.fromMessageId !== undefined ? { fromMessageId: cut.fromMessageId } : {}),
          ...(cut.earlierTurnIds.length > 0 ? { earlierTurnIds: cut.earlierTurnIds } : {}),
          ...(cut.keptMessageIds.length > 0 ? { keptMessageIds: cut.keptMessageIds } : {}),
          ...(cut.removedMessageIds.length > 0 ? { removedMessageIds: cut.removedMessageIds } : {}),
          createdAt: now,
        })
        .pipe(
          Effect.catch((error) =>
            appendRevertFailureActivity({
              threadId: event.payload.threadId,
              turnCount: event.payload.turnCount,
              detail: error.message,
              createdAt: now,
            }),
          ),
          Effect.asVoid,
        );
    });

    // Serialize reverts per physical checkout across concurrent thread lanes so
    // two threads sharing one working tree cannot interleave selective file edits.
    const threadForLock = Option.getOrUndefined(
      yield* readThreadState(projectionSnapshotQuery, event.payload.threadId),
    );
    const projectsForLock = threadForLock
      ? yield* resolveThreadProjects(threadForLock.projectId)
      : [];
    const lockCwd = threadForLock
      ? yield* resolveCheckpointCwd({
          threadId: event.payload.threadId,
          thread: threadForLock,
          projects: projectsForLock,
          preferSessionRuntime: true,
        })
      : null;

    if (!lockCwd) {
      yield* runRevert;
      return;
    }

    const revertLock = yield* revertLockFor(lockCwd);
    yield* revertLock.withPermits(1)(runRevert);
  });

  const processDomainEvent = Effect.fn("processDomainEvent")(function* (event: OrchestrationEvent) {
    if (event.type === "thread.turn-start-requested" || event.type === "thread.message-sent") {
      yield* ensurePreTurnBaselineFromDomainTurnStart(event);
      return;
    }

    if (event.type === "thread.checkpoint-revert-requested") {
      yield* handleRevertRequested(event).pipe(
        Effect.catch((error) =>
          Effect.flatMap(nowIso, (createdAt) =>
            appendRevertFailureActivity({
              threadId: event.payload.threadId,
              turnCount: event.payload.turnCount,
              detail: error.message,
              createdAt,
            }),
          ),
        ),
      );
      return;
    }

    // Provider diff notifications create a non-terminal placeholder. Capture a
    // real checkpoint for diff/revert fidelity, but propagate completesTurn so
    // that capture cannot settle the still-running provider turn.
    if (event.type === "thread.turn-diff-completed") {
      yield* captureCheckpointFromPlaceholder(event).pipe(
        Effect.catch((error) =>
          Effect.flatMap(nowIso, (createdAt) =>
            appendCaptureFailureActivity({
              threadId: event.payload.threadId,
              turnId: event.payload.turnId,
              detail: error.message,
              createdAt,
            }).pipe(Effect.catch(() => Effect.void)),
          ),
        ),
      );
    }
  });

  const processRuntimeEvent = Effect.fn("processRuntimeEvent")(function* (
    event: ProviderRuntimeEvent,
  ) {
    // Only turns ingestion admitted to the main lane are checkpointed. A room
    // agent that woke itself up while another held the thread was rejected;
    // its turn is not the thread's work. Undecided counts as rejected for an
    // agent that does not hold the thread.
    if ((event.type === "turn.started" || event.type === "turn.completed") && event.turnId) {
      const room = yield* roomSlotHolder(event.threadId);
      if (
        room !== undefined &&
        (yield* turnAdmission.laneOf(
          participantSessionKey(event.threadId, event.participantId ?? null),
          event.turnId,
          (event.participantId ?? null) === room.holderId ? "main" : "rejected",
        )) !== "main"
      ) {
        return;
      }
    }
    if (event.type === "turn.started") {
      // A turn owes its final capture before another agent may write.
      if (event.turnId) {
        yield* checkpointHandover.turnStarted(event.threadId, event.turnId);
      }
      yield* ensurePreTurnBaselineFromTurnStart(event);
      return;
    }

    if (event.type === "turn.completed") {
      const turnId = toTurnId(event.turnId);
      yield* refreshLocalGitStatusFromTurnCompletion(event);
      yield* captureCheckpointFromTurnCompletion(event).pipe(
        Effect.catch((error) =>
          Effect.flatMap(nowIso, (createdAt) =>
            Effect.andThen(
              appendCaptureFailureActivity({
                threadId: event.threadId,
                turnId,
                detail: error.message,
                createdAt,
              }).pipe(Effect.catch(() => Effect.void)),
              // The capture that would have ended the turn failed; end it anyway.
              turnId
                ? settleTurnWithoutCheckpoint({
                    threadId: event.threadId,
                    turnId,
                    runtimeState: event.payload.state,
                    createdAt,
                  }).pipe(Effect.catch(() => Effect.void))
                : Effect.void,
            ),
          ),
        ),
      );
      return;
    }

    // A turn that ends without completing gets no final capture.
    if (event.type === "turn.aborted" && event.turnId) {
      yield* checkpointHandover.finalCaptureFinished(event.threadId, event.turnId);
    }
  });

  const processInput = (
    input: ReactorInput,
  ): Effect.Effect<
    void,
    CheckpointStoreError | OrchestrationDispatchError | SnapshotWaitError,
    never
  > => {
    switch (input.source) {
      case "domain":
        return processDomainEvent(input.event);
      case "runtime": {
        const { event } = input;
        const work = processRuntimeEvent(event);
        if (event.type !== "turn.completed" || !event.turnId) return work;
        // Capture is due before admission and Git refresh, even if either fails.
        return work.pipe(
          Effect.ensuring(checkpointHandover.finalCaptureFinished(event.threadId, event.turnId)),
        );
      }
      case "restart": {
        const { threadId, turnId } = input.turn;
        return captureCheckpointOfCutTurn(input.turn).pipe(
          Effect.catch((error) =>
            Effect.flatMap(nowIso, (createdAt) =>
              appendCaptureFailureActivity({ threadId, turnId, detail: error.message, createdAt }),
            ),
          ),
          Effect.ensuring(checkpointHandover.finalCaptureFinished(threadId, turnId)),
        );
      }
    }
  };

  const processInputSafely = (input: ReactorInput) =>
    processInput(input).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        return Effect.logWarning("checkpoint reactor failed to process input", {
          source: input.source,
          ...(input.source === "restart"
            ? { threadId: input.turn.threadId, turnId: input.turn.turnId }
            : { eventType: input.event.type }),
          cause: Cause.pretty(cause),
        });
      }),
    );

  const worker = yield* makeKeyedDrainableWorker(processInputSafely, {
    keyOf: (input) =>
      input.source === "domain"
        ? input.event.aggregateId
        : input.source === "runtime"
          ? input.event.threadId
          : input.turn.threadId,
    maxConcurrency: 4,
  });

  const start: CheckpointReactorShape["start"] = Effect.fn("start")(function* (options) {
    for (const turn of options?.cutTurns ?? []) {
      const { threadId, turnId, stoppedAt } = turn;
      if (turnId === null || stoppedAt === undefined) continue;
      yield* checkpointHandover.finalCaptureDue(threadId, turnId);
      yield* worker.enqueue({ source: "restart", turn: { ...turn, turnId, stoppedAt } });
    }

    yield* Effect.forkScoped(
      Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) => {
        if (
          event.type !== "thread.turn-start-requested" &&
          event.type !== "thread.message-sent" &&
          event.type !== "thread.checkpoint-revert-requested" &&
          event.type !== "thread.turn-diff-completed"
        ) {
          return Effect.void;
        }
        // A side answer's question is never the start of a main turn.
        if (event.type === "thread.message-sent" && event.payload.sideTurnId !== undefined) {
          return Effect.void;
        }
        return worker.enqueue({ source: "domain", event });
      }),
    );

    yield* Effect.forkScoped(
      Stream.runForEach(providerService.streamEvents, (event) => {
        if (
          event.type !== "turn.started" &&
          event.type !== "turn.completed" &&
          event.type !== "turn.aborted"
        ) {
          return Effect.void;
        }
        // A side answer runs read-only in its own runtime: nothing to capture.
        if (event.sideTurnId !== undefined) {
          return Effect.void;
        }
        const enqueued = worker.enqueue({ source: "runtime", event });
        // Noted before the turn waits its turn here, so a message sent
        // meanwhile knows to wait for the capture.
        return event.type === "turn.completed" && event.turnId
          ? checkpointHandover
              .finalCaptureDue(event.threadId, event.turnId)
              .pipe(Effect.andThen(enqueued))
          : enqueued;
      }),
    );
  });

  return {
    start,
    drain: worker.drain,
  } satisfies CheckpointReactorShape;
});

export const CheckpointReactorLive = Layer.effect(CheckpointReactor, make);
