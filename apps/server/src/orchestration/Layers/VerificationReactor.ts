import { randomUUID } from "node:crypto";

import {
  CHECKPOINT_FILES_ACTIVITY_ID_PREFIX,
  CommandId,
  MessageId,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
  type ProjectScript,
  type ThreadId,
  type ThreadParticipantId,
  type TurnId,
  VerificationRunId,
} from "@threadlines/contracts";
import { makeDrainableWorker } from "@threadlines/shared/DrainableWorker";
import {
  APPROVAL_ACTIVITY_KINDS,
  collectOpenPendingRequests,
  countPendingUserInputs,
} from "@threadlines/shared/pendingRequests";
import {
  projectScriptCwd,
  projectScriptRuntimeEnv,
  verifyMaxRetriesOf,
  verifyProjectScript,
  verifyTimeoutSecondsOf,
} from "@threadlines/shared/projectScripts";
import { hasPendingSecretRequest } from "@threadlines/shared/secretRequestState";
import { hasPendingSettingsChange } from "@threadlines/shared/settingsChangeState";
import { hasLiveSideTurn } from "@threadlines/shared/sideTurns";
import {
  buildVerificationRetryPrompt,
  hasTerminalVerificationForTurn,
  isVerificationLive,
  pendingVerificationRetryRun,
  verificationRunForRetryMessage,
} from "@threadlines/shared/threadVerification";
import { waitsForUsage } from "@threadlines/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { ProjectionThreadRepositoryLive } from "../../persistence/Layers/ProjectionThreads.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { ProjectionThreadRepository } from "../../persistence/Services/ProjectionThreads.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { VerificationRunner } from "../../verification/VerificationRunner.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  VerificationReactor,
  type VerificationReactorShape,
} from "../Services/VerificationReactor.ts";
import { checkoutEndsTurnsWithCheckpoints } from "../turnEnd.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

interface ActiveVerificationFiber {
  readonly runId: VerificationRunId;
  readonly turnId: TurnId | null;
  readonly fiber: Fiber.Fiber<void, never>;
}

type ReactorWorkItem =
  | { readonly kind: "evaluate-turn"; readonly threadId: ThreadId; readonly turnId: TurnId }
  | {
      readonly kind: "manual-run";
      readonly threadId: ThreadId;
      readonly scriptId?: string | undefined;
    }
  | {
      readonly kind: "turn-non-completed";
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly state: "error" | "interrupted";
    }
  | { readonly kind: "session-reconcile"; readonly threadId: ThreadId }
  | {
      readonly kind: "cancel";
      readonly threadId: ThreadId;
      readonly runId?: VerificationRunId | null;
    };

function activityItemType(activity: OrchestrationThreadActivity): string | null {
  if (typeof activity.payload !== "object" || activity.payload === null) return null;
  const itemType = (activity.payload as { itemType?: unknown }).itemType;
  return typeof itemType === "string" ? itemType : null;
}

function isFileChangeActivity(activity: OrchestrationThreadActivity): boolean {
  if (activity.id.startsWith(CHECKPOINT_FILES_ACTIVITY_ID_PREFIX)) return true;
  return activity.kind === "tool.completed" && activityItemType(activity) === "file_change";
}

const READ_ONLY_COMMAND_PREFIX =
  /^\s*(?:pwd|ls|ll|la|cat|head|tail|wc|which|type|file|stat|rg|grep|egrep|fgrep|find|tree|env|printenv|whoami|id|uname|date|git\s+(?:status|diff|log|show|branch|rev-parse|ls-files|remote|tag))\b/i;

function isCommandExecutionActivity(activity: OrchestrationThreadActivity): boolean {
  if (activity.kind !== "tool.completed" || activityItemType(activity) !== "command_execution") {
    return false;
  }
  const payload = activity.payload as { command?: unknown; detail?: unknown } | null;
  const command =
    typeof payload?.command === "string"
      ? payload.command
      : typeof payload?.detail === "string"
        ? payload.detail
        : null;
  if (command === null) return true;
  if (/[><|;&]/.test(command)) return true;
  return !READ_ONLY_COMMAND_PREFIX.test(command);
}

function hasOpenRoomHandOff(thread: OrchestrationThread): boolean {
  return thread.agentRequests.open.some(
    (request) => request.kind === "hand_off" && request.status !== "awaiting_user",
  );
}

function threadWaitsOnUserOrSideWork(thread: OrchestrationThread, turnId: TurnId): boolean {
  if (collectOpenPendingRequests(thread.activities, APPROVAL_ACTIVITY_KINDS).length > 0) {
    return true;
  }
  if (countPendingUserInputs(thread.activities).pendingUserInputCount > 0) {
    return true;
  }
  if (
    thread.proposedPlans.some(
      (plan) => plan.turnId === turnId && plan.implementedAt === null && plan.dismissedAt === null,
    )
  ) {
    return true;
  }
  if (hasPendingSettingsChange(thread.settingsRequests ?? [])) return true;
  if (hasPendingSecretRequest(thread.secretRequests ?? [])) return true;
  if ((thread.peerMessages?.pending.length ?? 0) > 0) return true;
  if (hasLiveSideTurn(thread)) return true;
  if (hasOpenRoomHandOff(thread)) return true;
  return false;
}

export const makeVerificationReactor = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const projectionThreads = yield* ProjectionThreadRepository;
  const projectionTurns = yield* ProjectionTurnRepository;
  const runner = yield* VerificationRunner;

  const activeRuns = new Map<ThreadId, ActiveVerificationFiber>();
  let reactorScope: Scope.Scope | null = null;

  const readThread = (threadId: ThreadId) =>
    snapshots.getThreadDetailById(threadId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );

  const readProject = (projectId: OrchestrationThread["projectId"]) =>
    snapshots.getProjectShellById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );

  const interruptActiveRun = (threadId: ThreadId, runId?: VerificationRunId | null) =>
    Effect.gen(function* () {
      const current = activeRuns.get(threadId);
      if (!current) return;
      if (runId != null && current.runId !== runId) return;
      activeRuns.delete(threadId);
      yield* Fiber.interrupt(current.fiber);
    });

  const dispatchSkip = (
    threadId: ThreadId,
    script: ProjectScript,
    turnId: TurnId,
    skipReason: string,
  ) =>
    Effect.gen(function* () {
      const createdAt = yield* nowIso;
      const runId = VerificationRunId.make(randomUUID());
      yield* engine
        .dispatch({
          type: "thread.verification.skip",
          commandId: CommandId.make(`server:verification:skip:${threadId}:${turnId}`),
          threadId,
          runId,
          turnId,
          scriptId: script.id,
          scriptName: script.name,
          command: script.command,
          skipReason,
          createdAt,
        })
        .pipe(Effect.ignoreCause({ log: true }));
    });

  const launchVerificationRun = (input: {
    readonly thread: OrchestrationThread;
    readonly project: OrchestrationProjectShell;
    readonly script: ProjectScript;
    readonly turnId: TurnId | null;
    readonly rootTurnId: TurnId | null;
    readonly trigger: "auto" | "manual";
    readonly attempt: number;
    readonly maxRetries: number;
    readonly participantId: ThreadParticipantId | null;
    readonly isRetryTurn: boolean;
    readonly isGit: boolean;
    readonly editedFiles: boolean;
  }) =>
    Effect.gen(function* () {
      const { thread, project, script } = input;
      yield* interruptActiveRun(thread.id);

      const runId = VerificationRunId.make(randomUUID());
      const startedAt = yield* nowIso;
      const timeoutSeconds = verifyTimeoutSecondsOf(script);

      const started = yield* engine
        .dispatch({
          type: "thread.verification.start",
          commandId: CommandId.make(`server:verification:start:${runId}`),
          threadId: thread.id,
          run: {
            runId,
            turnId: input.turnId,
            rootTurnId: input.rootTurnId,
            scriptId: script.id,
            scriptName: script.name,
            command: script.command,
            trigger: input.trigger,
            status: "running",
            attempt: input.attempt,
            maxRetries: input.maxRetries,
            ...(input.participantId !== null ? { participantId: input.participantId } : {}),
            startedAt,
          },
          createdAt: startedAt,
        })
        .pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
      if (!started) return;

      const cwd = projectScriptCwd({
        project: { cwd: project.workspaceRoot },
        worktreePath: thread.worktreePath,
      });
      const env = projectScriptRuntimeEnv({
        project: { cwd: project.workspaceRoot },
        worktreePath: thread.worktreePath,
      });

      const execution = Effect.gen(function* () {
        const result = yield* runner.run({
          command: script.command,
          cwd,
          env,
          timeoutMs: timeoutSeconds * 1000,
        });
        if (result.cancelled) {
          return;
        }

        const freshThread = yield* readThread(thread.id);
        if (!freshThread || freshThread.deletedAt !== null || freshThread.archivedAt !== null) {
          return;
        }
        const liveRun = freshThread.verification?.runs.find((entry) => entry.runId === runId);
        if (!liveRun || liveRun.status !== "running") {
          return;
        }

        const finishedAt = yield* nowIso;
        const passed = result.exitCode === 0 && !result.timedOut;

        if (passed) {
          yield* engine
            .dispatch({
              type: "thread.verification.finish",
              commandId: CommandId.make(`server:verification:finish:${runId}`),
              threadId: thread.id,
              runId,
              status: "passed",
              finishedAt,
              durationMs: result.durationMs,
              exitCode: 0,
              timedOut: false,
              outputTail: result.outputTail,
              willRetry: false,
              createdAt: finishedAt,
            })
            .pipe(Effect.ignoreCause({ log: true }));
          return;
        }

        const stuckNoChanges = input.isRetryTurn && input.isGit && !input.editedFiles;
        const canRetry =
          input.trigger === "auto" &&
          input.attempt < input.maxRetries &&
          !stuckNoChanges &&
          freshThread.verification?.paused !== true &&
          (freshThread.queuedFollowUps ?? []).length === 0 &&
          freshThread.latestTurn?.turnId === input.turnId;

        if (canRetry) {
          const retryMessageId = MessageId.make(randomUUID());
          const finishRecorded = yield* engine
            .dispatch({
              type: "thread.verification.finish",
              commandId: CommandId.make(`server:verification:finish:${runId}`),
              threadId: thread.id,
              runId,
              status: "failed",
              finishedAt,
              durationMs: result.durationMs,
              exitCode: result.exitCode,
              timedOut: result.timedOut,
              outputTail: result.outputTail,
              willRetry: true,
              retryMessageId,
              createdAt: finishedAt,
            })
            .pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            );
          if (!finishRecorded) return;

          const promptText = buildVerificationRetryPrompt({
            scriptName: script.name,
            command: script.command,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            timeoutSeconds,
            nextAttempt: input.attempt + 1,
            maxRetries: input.maxRetries,
            outputTail: result.outputTail,
          });
          const retryCreatedAt = yield* nowIso;
          const retryDispatched = yield* engine
            .dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make(`server:verification:retry:${runId}:${retryMessageId}`),
              threadId: thread.id,
              message: {
                messageId: retryMessageId,
                role: "user",
                text: promptText,
                attachments: [],
              },
              ...(input.participantId !== null ? { participantId: input.participantId } : {}),
              trigger: "verificationRetry",
              runtimeMode: freshThread.runtimeMode,
              interactionMode: freshThread.interactionMode,
              createdAt: retryCreatedAt,
            })
            .pipe(
              Effect.as(true),
              Effect.catch((error) =>
                Effect.logWarning("VerificationReactor could not start retry turn", {
                  threadId: thread.id,
                  runId,
                  detail: String(error),
                }).pipe(Effect.as(false)),
              ),
            );
          if (!retryDispatched) {
            const failAt = yield* nowIso;
            yield* engine
              .dispatch({
                type: "thread.verification.retry.fail",
                commandId: CommandId.make(`server:verification:retry-fail:${retryMessageId}`),
                threadId: thread.id,
                retryMessageId,
                reason: "provider_failed",
                createdAt: failAt,
              })
              .pipe(Effect.ignoreCause({ log: true }));
          }
          return;
        }

        const exhaustedReason =
          input.trigger === "manual"
            ? ("manual" as const)
            : stuckNoChanges
              ? ("no_changes" as const)
              : result.timedOut
                ? ("timeout" as const)
                : ("max_retries" as const);

        yield* engine
          .dispatch({
            type: "thread.verification.finish",
            commandId: CommandId.make(`server:verification:finish:${runId}`),
            threadId: thread.id,
            runId,
            status: "failed",
            finishedAt,
            durationMs: result.durationMs,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            outputTail: result.outputTail,
            willRetry: false,
            exhaustedReason,
            createdAt: finishedAt,
          })
          .pipe(Effect.ignoreCause({ log: true }));
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (activeRuns.get(thread.id)?.runId === runId) {
              activeRuns.delete(thread.id);
            }
          }),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("VerificationReactor run failed unexpectedly", {
                threadId: thread.id,
                runId,
                cause: Cause.pretty(cause),
              }),
        ),
      );

      const fiber = reactorScope
        ? yield* Effect.forkIn(execution, reactorScope)
        : yield* Effect.forkDetach(execution);
      activeRuns.set(thread.id, { runId, turnId: input.turnId, fiber });
    });

  const handleTurnNonCompleted = (
    threadId: ThreadId,
    turnId: TurnId,
    state: "error" | "interrupted",
  ) =>
    Effect.gen(function* () {
      const thread = yield* readThread(threadId);
      if (!thread) return;
      const pendingRetry = pendingVerificationRetryRun(thread.verification);
      if (!pendingRetry || pendingRetry.retryMessageId == null) return;
      if (state === "error" && waitsForUsage(thread.session)) {
        return;
      }
      const turnRow = yield* projectionTurns.getByTurnId({ threadId, turnId }).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      if (turnRow?.pendingMessageId !== pendingRetry.retryMessageId) {
        return;
      }
      const createdAt = yield* nowIso;
      yield* engine
        .dispatch({
          type: "thread.verification.retry.fail",
          commandId: CommandId.make(
            `server:verification:retry-turn-ended:${pendingRetry.retryMessageId}:${turnId}`,
          ),
          threadId,
          retryMessageId: pendingRetry.retryMessageId,
          reason: state === "interrupted" ? "cancelled" : "provider_failed",
          createdAt,
        })
        .pipe(Effect.ignoreCause({ log: true }));
    });

  const handleSessionReconcile = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const thread = yield* readThread(threadId);
      if (!thread || thread.deletedAt !== null || thread.archivedAt !== null) return;
      const session = thread.session;
      if (!session || session.activeTurnId !== null) return;

      const pendingRetry = pendingVerificationRetryRun(thread.verification);
      if (pendingRetry && pendingRetry.retryMessageId != null && !waitsForUsage(session)) {
        const sessionFailedOrStopped = session.status === "error" || session.status === "stopped";
        let retryTurnAbortedOrErrored = false;
        let retryTurnErrored = false;
        if (
          !sessionFailedOrStopped &&
          thread.latestTurn !== null &&
          (thread.latestTurn.state === "interrupted" || thread.latestTurn.state === "error")
        ) {
          const turnRow = yield* projectionTurns
            .getByTurnId({ threadId, turnId: thread.latestTurn.turnId })
            .pipe(
              Effect.map(Option.getOrUndefined),
              Effect.orElseSucceed(() => undefined),
            );
          if (turnRow?.pendingMessageId === pendingRetry.retryMessageId) {
            retryTurnAbortedOrErrored = true;
            retryTurnErrored = thread.latestTurn.state === "error";
          }
        }
        if (sessionFailedOrStopped || retryTurnAbortedOrErrored) {
          const createdAt = yield* nowIso;
          yield* engine
            .dispatch({
              type: "thread.verification.retry.fail",
              commandId: CommandId.make(
                `server:verification:retry-session-ended:${pendingRetry.retryMessageId}:${session.updatedAt}`,
              ),
              threadId,
              retryMessageId: pendingRetry.retryMessageId,
              reason:
                session.status === "error" || retryTurnErrored ? "provider_failed" : "cancelled",
              createdAt,
            })
            .pipe(Effect.ignoreCause({ log: true }));
          return;
        }
      }

      if (
        session.status === "ready" &&
        (session.awaitedBackgroundTaskCount ?? 0) === 0 &&
        thread.latestTurn?.state === "completed"
      ) {
        yield* evaluateAutoTurn(thread.id, thread.latestTurn.turnId);
      }
    });

  const evaluateAutoTurn = (threadId: ThreadId, turnId: TurnId) =>
    Effect.gen(function* () {
      const thread = yield* readThread(threadId);
      if (!thread || thread.deletedAt !== null || thread.archivedAt !== null) return;
      const project = yield* readProject(thread.projectId);
      const script =
        project && project.kind === "workspace" ? verifyProjectScript(project.scripts) : null;
      if (!project || project.kind !== "workspace" || !script) {
        // If the verify script was removed mid-retry, clear any pending retry so
        // verification stops holding alerts and child reports indefinitely.
        const pendingRetry = pendingVerificationRetryRun(thread.verification);
        if (pendingRetry) {
          const createdAt = yield* nowIso;
          yield* engine
            .dispatch({
              type: "thread.verification.cancel",
              commandId: CommandId.make(`server:verification:script-removed:${pendingRetry.runId}`),
              threadId,
              runId: pendingRetry.runId,
              reason: "cancelled",
              createdAt,
            })
            .pipe(Effect.ignoreCause({ log: true }));
        }
        return;
      }

      // Already evaluated or currently running for this turn.
      if (
        hasTerminalVerificationForTurn(thread.verification, turnId) ||
        activeRuns.get(threadId)?.turnId === turnId
      ) {
        return;
      }

      // Authoritative turn-state check: a cancelled/interrupted turn can have a
      // placeholder checkpoint recaptured as "ready" while preserving completesTurn.
      if (
        thread.latestTurn?.turnId !== turnId ||
        thread.latestTurn.state !== "completed" ||
        thread.session?.stopRequestedTurnId === turnId
      ) {
        return;
      }

      // Defer (without recording terminal skip) while awaited background tasks are
      // still running so verification runs once they drain.
      if ((thread.session?.awaitedBackgroundTaskCount ?? 0) > 0) {
        return;
      }

      if (thread.verification?.paused === true) {
        yield* dispatchSkip(threadId, script, turnId, "paused");
        return;
      }
      if (thread.interactionMode === "plan") {
        yield* dispatchSkip(threadId, script, turnId, "plan_mode");
        return;
      }
      if (threadWaitsOnUserOrSideWork(thread, turnId)) {
        yield* dispatchSkip(threadId, script, turnId, "waiting_on_user");
        return;
      }
      if ((thread.queuedFollowUps ?? []).length > 0) {
        yield* dispatchSkip(threadId, script, turnId, "queued_follow_up");
        return;
      }
      if (thread.goal?.status === "active") {
        yield* dispatchSkip(threadId, script, turnId, "active_goal");
        return;
      }

      const turnRow = yield* projectionTurns.getByTurnId({ threadId, turnId }).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const startMessage =
        turnRow?.pendingMessageId != null
          ? thread.messages.find((message) => message.id === turnRow.pendingMessageId)
          : undefined;
      const isRetryTurn = startMessage?.trigger === "verificationRetry";
      const priorRetryRun =
        isRetryTurn && startMessage
          ? verificationRunForRetryMessage(thread.verification, startMessage.id)
          : undefined;
      const attempt = isRetryTurn ? (priorRetryRun ? priorRetryRun.attempt + 1 : 1) : 0;
      const rootTurnId = priorRetryRun?.rootTurnId ?? turnId;
      const maxRetries = priorRetryRun?.maxRetries ?? verifyMaxRetriesOf(script);
      const participantId = startMessage?.participantId ?? thread.session?.participantId ?? null;

      const checkpoint = thread.checkpoints.find((entry) => entry.turnId === turnId);
      const hasReadyCheckpoint = checkpoint?.status === "ready";
      const isGit =
        checkoutEndsTurnsWithCheckpoints({
          worktreePath: thread.worktreePath,
          workspaceRoot: project.workspaceRoot,
        }) || hasReadyCheckpoint;
      const checkpointHasFiles = (checkpoint?.files.length ?? 0) > 0;
      const turnActivities = thread.activities.filter((activity) => activity.turnId === turnId);
      const activityHasFileChange = turnActivities.some(isFileChangeActivity);
      const activityHasCommand = turnActivities.some(isCommandExecutionActivity);
      // In Git checkouts with a ready checkpoint, trust the net checkpoint diff so
      // an edit that was reverted mid-turn still triggers the `no_changes` guard.
      const editedFiles = hasReadyCheckpoint
        ? checkpointHasFiles
        : checkpointHasFiles || activityHasFileChange || (!isGit && activityHasCommand);

      if (!isRetryTurn && !editedFiles) {
        yield* dispatchSkip(threadId, script, turnId, "no_edits");
        return;
      }

      yield* launchVerificationRun({
        thread,
        project,
        script,
        turnId,
        rootTurnId,
        trigger: "auto",
        attempt,
        maxRetries,
        participantId,
        isRetryTurn,
        isGit,
        editedFiles,
      });
    });

  const handleManualRun = (threadId: ThreadId, scriptId?: string) =>
    Effect.gen(function* () {
      const thread = yield* readThread(threadId);
      if (!thread || thread.deletedAt !== null || thread.archivedAt !== null) return;
      const project = yield* readProject(thread.projectId);
      if (!project || project.kind !== "workspace") return;
      const script =
        scriptId !== undefined
          ? project.scripts.find((entry) => entry.id === scriptId)
          : verifyProjectScript(project.scripts);
      if (!script) return;

      const isGit = checkoutEndsTurnsWithCheckpoints({
        worktreePath: thread.worktreePath,
        workspaceRoot: project.workspaceRoot,
      });
      const turnId = thread.latestTurn?.state === "completed" ? thread.latestTurn.turnId : null;
      yield* launchVerificationRun({
        thread,
        project,
        script,
        turnId,
        rootTurnId: turnId,
        trigger: "manual",
        attempt: 0,
        maxRetries: 0,
        participantId: thread.session?.participantId ?? null,
        isRetryTurn: false,
        isGit,
        editedFiles: true,
      });
    });

  const processWorkItem = (item: ReactorWorkItem): Effect.Effect<void> => {
    switch (item.kind) {
      case "evaluate-turn":
        return evaluateAutoTurn(item.threadId, item.turnId);
      case "manual-run":
        return handleManualRun(item.threadId, item.scriptId);
      case "turn-non-completed":
        return handleTurnNonCompleted(item.threadId, item.turnId, item.state);
      case "session-reconcile":
        return handleSessionReconcile(item.threadId);
      case "cancel":
        return interruptActiveRun(item.threadId, item.runId);
    }
  };

  const worker = yield* makeDrainableWorker(processWorkItem);

  const recoverInterruptedOnStartup = Effect.gen(function* () {
    const threadIds = yield* projectionThreads
      .listThreadIdsWithVerification()
      .pipe(Effect.orElseSucceed(() => [] as const));
    for (const threadId of threadIds) {
      const thread = yield* readThread(threadId);
      if (!thread || !isVerificationLive(thread.verification)) continue;
      const createdAt = yield* nowIso;
      yield* engine
        .dispatch({
          type: "thread.verification.cancel",
          commandId: CommandId.make(`server:verification:restart-cancel:${threadId}:${createdAt}`),
          threadId,
          reason: "server_restart",
          createdAt,
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
  });

  const enqueueForEvent = (event: OrchestrationEvent): Effect.Effect<void> => {
    switch (event.type) {
      case "thread.turn-diff-completed": {
        if (event.payload.completesTurn !== true) return Effect.void;
        if (event.payload.status === "ready") {
          return worker.enqueue({
            kind: "evaluate-turn",
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
          });
        }
        return worker.enqueue({
          kind: "turn-non-completed",
          threadId: event.payload.threadId,
          turnId: event.payload.turnId,
          state: event.payload.status === "error" ? "error" : "interrupted",
        });
      }
      case "thread.turn-completed": {
        if (event.payload.state === "completed") {
          return worker.enqueue({
            kind: "evaluate-turn",
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
          });
        }
        return worker.enqueue({
          kind: "turn-non-completed",
          threadId: event.payload.threadId,
          turnId: event.payload.turnId,
          state: event.payload.state === "error" ? "error" : "interrupted",
        });
      }
      case "thread.session-set": {
        const session = event.payload.session;
        if (
          session.activeTurnId === null &&
          (session.status === "ready" || session.status === "error" || session.status === "stopped")
        ) {
          return worker.enqueue({
            kind: "session-reconcile",
            threadId: event.payload.threadId,
          });
        }
        return Effect.void;
      }
      case "thread.verification-requested":
        return worker.enqueue({
          kind: "manual-run",
          threadId: event.payload.threadId,
          scriptId: event.payload.scriptId,
        });
      case "thread.verification-cancelled":
        return worker.enqueue({
          kind: "cancel",
          threadId: event.payload.threadId,
          runId: event.payload.runId,
        });
      case "thread.deleted":
      case "thread.archived":
      case "thread.reverted":
        return worker.enqueue({
          kind: "cancel",
          threadId: event.payload.threadId,
          runId: null,
        });
      default:
        return Effect.void;
    }
  };

  const start: VerificationReactorShape["start"] = Effect.fn("VerificationReactor.start")(
    function* () {
      reactorScope = yield* Effect.scope;
      yield* recoverInterruptedOnStartup;
      const events = yield* engine.subscribeDomainEvents;
      yield* Effect.forkScoped(Stream.runForEach(events, enqueueForEvent));
    },
  );

  const ensureTurnVerified: VerificationReactorShape["ensureTurnVerified"] = (threadId, turnId) =>
    worker.enqueue({ kind: "evaluate-turn", threadId, turnId });

  const drain: VerificationReactorShape["drain"] = Effect.gen(function* () {
    yield* worker.drain;
    while (activeRuns.size > 0) {
      const fibers = Array.from(activeRuns.values(), (entry) => entry.fiber);
      yield* Effect.forEach(fibers, (fiber) => Fiber.await(fiber), { discard: true });
      yield* worker.drain;
    }
  });

  return {
    start,
    ensureTurnVerified,
    drain,
  } satisfies VerificationReactorShape;
});

export const VerificationReactorLive = Layer.effect(
  VerificationReactor,
  makeVerificationReactor,
).pipe(Layer.provide(ProjectionThreadRepositoryLive), Layer.provide(ProjectionTurnRepositoryLive));
