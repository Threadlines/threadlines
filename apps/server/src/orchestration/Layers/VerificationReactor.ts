import { randomUUID } from "node:crypto";

import {
  CHECKPOINT_FILES_ACTIVITY_ID_PREFIX,
  CommandId,
  MessageId,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
  type OrchestrationVerificationCheck,
  type ProjectScript,
  type ThreadId,
  type ThreadParticipantId,
  type TurnId,
  type VerificationCode,
  VerificationRunId,
  type VerificationTestEdit,
} from "@threadlines/contracts";
import { makeDrainableWorker } from "@threadlines/shared/DrainableWorker";
import {
  APPROVAL_ACTIVITY_KINDS,
  collectOpenPendingRequests,
  countPendingUserInputs,
} from "@threadlines/shared/pendingRequests";
import {
  projectScriptRuntimeEnv,
  verifyMaxRetriesOf,
  verifyProjectScripts,
  verifyTimeoutSecondsOf,
} from "@threadlines/shared/projectScripts";
import { hasPendingSecretRequest } from "@threadlines/shared/secretRequestState";
import { hasPendingSettingsChange } from "@threadlines/shared/settingsChangeState";
import { findPastedRanges } from "@threadlines/shared/pastedText";
import { hasLiveSideTurn } from "@threadlines/shared/sideTurns";
import { parseSessionKey } from "@threadlines/shared/threadParticipants";
import {
  buildVerificationRetryPrompt,
  describeVerificationScripts,
  existingTestEdits,
  fitCheckOutputs,
  isTestPath,
  hasTerminalVerificationForTurn,
  isVerificationFixMessage,
  isVerificationLive,
  openTestEdits,
  pendingVerificationRetryRun,
  summarizeChecks,
  touchesTestEdit,
  undecidedTestsRun,
  verificationFailureCause,
  verificationPromptPastes,
  verificationRunForRetryMessage,
  verificationStandingFor,
} from "@threadlines/shared/threadVerification";
import { waitsForUsage } from "@threadlines/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { CheckpointRevert } from "../../checkpointing/Services/CheckpointRevert.ts";
import { resolveThreadWorkspaceCwd } from "../../checkpointing/Utils.ts";
import { ProjectionThreadRepositoryLive } from "../../persistence/Layers/ProjectionThreads.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { ProjectionThreadRepository } from "../../persistence/Services/ProjectionThreads.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { makeClearedPackages } from "../../project/clearedPackages.ts";
import { isSettingUp, setupIncompleteSince } from "../../project/setupStatus.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import { passedTrialOf } from "../../verification/projectChecks.ts";
import { CodeSnapshots } from "../../verification/CodeSnapshots.ts";
import {
  VerificationRunner,
  type VerificationExecResult,
} from "../../verification/VerificationRunner.ts";
import { WorktreePorts } from "../../worktreePorts/WorktreePorts.ts";
import { WorkspaceEntries } from "../../workspace/Services/WorkspaceEntries.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionThreadState,
} from "../Services/ProjectionSnapshotQuery.ts";
import {
  VerificationReactor,
  type VerificationReactorShape,
} from "../Services/VerificationReactor.ts";
import { triggerHere } from "../continueTurns.ts";
import { readThreadState } from "../threadState.ts";
import { checkoutEndsTurnsWithCheckpoints } from "../turnEnd.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

/** How long a check waits for the worktree's setup script before it runs anyway. */
const SETUP_WAIT = "10 minutes";

const PACKAGES_CLEARED =
  "This worktree's packages were cleared while it was idle. Run the project's setup script or install them, then run the check again.";

const SETUP_SETTLED_ACTIVITY_KINDS: ReadonlySet<string> = new Set([
  "setup-script.finished",
  "setup-script.failed",
  "setup-script.skipped",
]);

interface CheckFolder {
  readonly cwd: string;
  readonly worktreePath: string | null;
}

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
      readonly undoTestsOfRunId?: VerificationRunId | undefined;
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

function hasOpenRoomHandOff(thread: ProjectionThreadState): boolean {
  return thread.agentRequests.open.some(
    (request) => request.kind === "hand_off" && request.status !== "awaiting_user",
  );
}

/** Whether a card, a side answer or another agent is still open. The thread's own fields tell. */
function threadHasOpenCardOrSideWork(thread: ProjectionThreadState): boolean {
  if (hasPendingSettingsChange(thread.settingsRequests ?? [])) return true;
  if (hasPendingSecretRequest(thread.secretRequests ?? [])) return true;
  if ((thread.peerMessages?.pending.length ?? 0) > 0) return true;
  if (hasLiveSideTurn(thread)) return true;
  return hasOpenRoomHandOff(thread);
}

/** Whether an approval, a question or the turn's plan waits on the user. Only the history tells. */
function historyWaitsOnUser(thread: OrchestrationThread, turnId: TurnId): boolean {
  if (collectOpenPendingRequests(thread.activities, APPROVAL_ACTIVITY_KINDS).length > 0) {
    return true;
  }
  if (countPendingUserInputs(thread.activities).pendingUserInputCount > 0) {
    return true;
  }
  return thread.proposedPlans.some(
    (plan) => plan.turnId === turnId && plan.implementedAt === null && plan.dismissedAt === null,
  );
}

export const makeVerificationReactor = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const projectionThreads = yield* ProjectionThreadRepository;
  const projectionTurns = yield* ProjectionTurnRepository;
  const runner = yield* VerificationRunner;
  const worktreePorts = yield* WorktreePorts;
  const codeSnapshots = yield* CodeSnapshots;
  const checkpointRevert = yield* CheckpointRevert;
  const workspaceEntries = yield* WorkspaceEntries;
  const vcsStatus = yield* VcsStatusBroadcaster;
  const providers = yield* ProviderService;

  const clearedPackages = yield* makeClearedPackages;

  const activeRuns = new Map<ThreadId, ActiveVerificationFiber>();
  const setupWaits = new Map<ThreadId, Deferred.Deferred<void>>();
  let reactorScope: Scope.Scope | null = null;

  const readThread = (threadId: ThreadId) =>
    snapshots.getThreadDetailById(threadId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );

  /** The thread without its history: every turn that ends comes by here, checks set up or not. */
  const readThreadWithoutHistory = (threadId: ThreadId) =>
    readThreadState(snapshots, threadId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );

  const readProject = (projectId: OrchestrationThread["projectId"]) =>
    snapshots.getProjectShellById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );

  /** The thread's standing, unless the check has since passed here in another thread or a trial. */
  const standingHere = (
    thread: OrchestrationThread,
    check: { readonly command: string; readonly cwd: string },
  ) =>
    projectionThreads.newestVerificationStanding(check).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => verificationStandingFor(thread.verification, check)),
      Effect.map((recorded) => {
        const trial = passedTrialOf(check);
        const newest = trial && (!recorded || trial.at > recorded.at) ? trial : recorded;
        return newest?.outcome === "passed"
          ? newest
          : verificationStandingFor(thread.verification, check);
      }),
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
    scripts: ReadonlyArray<ProjectScript>,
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
          ...describeVerificationScripts(scripts),
          skipReason,
          createdAt,
        })
        .pipe(Effect.ignoreCause({ log: true }));
    });

  /** The thread's checkout as its checks see it: the agent may have moved to another worktree. */
  const checkFolderOf = (thread: OrchestrationThread, project: OrchestrationProjectShell) =>
    codeSnapshots.resolveFolder({
      projectCwd: project.workspaceRoot,
      worktreePath: thread.worktreePath,
      effectiveCwd: thread.effectiveCwd,
    });

  /** The folders of other threads whose agents are at work now, however long ago they started. */
  const foldersInUse = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const folders: Array<string> = [];
      for (const session of yield* providers.listSessions()) {
        if (session.status !== "running" && session.activeTurnId === undefined) continue;
        // A room's other agents are the same thread, and a side answer only reads.
        const target = parseSessionKey(session.threadId);
        if (target.kind === "side" || target.threadId === threadId) continue;
        const thread = Option.getOrUndefined(yield* snapshots.getThreadShellById(target.threadId));
        const folder = thread?.effectiveCwd ?? session.cwd;
        if (folder !== undefined) folders.push(folder);
      }
      return folders;
    });

  /** Whether another thread's agent worked in this checkout at any time since a moment. */
  const otherThreadWorkedIn = (threadId: ThreadId, cwd: string, sinceIso: string) =>
    Effect.gen(function* () {
      const ended = yield* snapshots.listThreadTurnOverlapsSince({
        excludeThreadId: threadId,
        sinceIso,
      });
      const folders = [
        ...(yield* foldersInUse(threadId)),
        ...ended.map((entry) => entry.effectiveCwd ?? entry.worktreePath ?? entry.workspaceRoot),
      ];
      const shared = yield* Effect.findFirst(new Set(folders), (folder) =>
        codeSnapshots.sameCheckout(folder, cwd),
      );
      return Option.isSome(shared);
    }).pipe(
      // Not knowing is no reason to vouch for the files.
      Effect.orElseSucceed(() => true),
    );

  const launchVerificationRun = (input: {
    readonly thread: OrchestrationThread;
    readonly project: OrchestrationProjectShell;
    /** Run one after another, in this order. All of them run, whatever fails. */
    readonly scripts: ReadonlyArray<ProjectScript>;
    readonly turnId: TurnId | null;
    readonly rootTurnId: TurnId | null;
    readonly trigger: "auto" | "manual";
    readonly attempt: number;
    readonly participantId: ThreadParticipantId | null;
    readonly isRetryTurn: boolean;
    readonly isGit: boolean;
    readonly editedFiles: boolean;
    /** The agent reported edits, even if the turn's snapshot couldn't say which. */
    readonly reportedEdits: boolean;
    /** Test edits the user has yet to decide about, or has just undone. */
    readonly changedTests: ReadonlyArray<VerificationTestEdit>;
    readonly testsUndone: boolean;
  }) =>
    Effect.gen(function* () {
      const { thread, project, scripts } = input;
      yield* interruptActiveRun(thread.id);

      const runId = VerificationRunId.make(randomUUID());
      const folder = yield* checkFolderOf(thread, project);
      const { cwd } = folder;
      const retriesOf = (script: ProjectScript) =>
        input.trigger === "manual" ? 0 : verifyMaxRetriesOf(script);
      const maxRetries = Math.max(...scripts.map(retriesOf));
      const severalChecks = scripts.length > 1;
      const firstStartedAt = yield* nowIso;

      let checks: ReadonlyArray<OrchestrationVerificationCheck> = scripts.map((script) => ({
        scriptId: script.id,
        scriptName: script.name,
        command: script.command,
        status: "waiting",
      }));
      const updateCheck = (index: number, change: Partial<OrchestrationVerificationCheck>) => {
        checks = checks.map((check, at) => (at === index ? { ...check, ...change } : check));
      };

      /** Records the run as it stands. False once it was stopped. */
      const recordRun = (step: string, startedAt: string, waitingForSetup = false) =>
        Effect.gen(function* () {
          const createdAt = yield* nowIso;
          return yield* engine
            .dispatch({
              type: "thread.verification.start",
              commandId: CommandId.make(`server:verification:${step}:${runId}`),
              threadId: thread.id,
              run: {
                runId,
                turnId: input.turnId,
                rootTurnId: input.rootTurnId,
                ...describeVerificationScripts(scripts),
                trigger: input.trigger,
                status: "running",
                attempt: input.attempt,
                maxRetries,
                ...(input.participantId !== null ? { participantId: input.participantId } : {}),
                startedAt,
                cwd,
                ...(waitingForSetup ? { waitingForSetup } : {}),
                ...(input.changedTests.length > 0 ? { changedTests: input.changedTests } : {}),
                ...(input.testsUndone ? { testsDecision: "undone" as const } : {}),
                ...(severalChecks ? { checks: fitCheckOutputs(checks) } : {}),
              },
              createdAt,
            })
            .pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            );
        });

      // Setup is about the thread's own worktree, not one the agent moved to.
      const moved = folder.worktreePath !== thread.worktreePath;
      const waitsForSetup =
        !moved && ((yield* clearedPackages.startSetup(thread)) || isSettingUp(thread));
      if (!waitsForSetup) updateCheck(0, { status: "running", startedAt: firstStartedAt });
      if (!(yield* recordRun(waitsForSetup ? "wait" : "start", firstStartedAt, waitsForSetup))) {
        return;
      }

      const env = projectScriptRuntimeEnv({
        project: { cwd: project.workspaceRoot },
        worktreePath: folder.worktreePath,
        extraEnv: yield* worktreePorts.environmentFor({ cwd, projectId: project.id }),
      });

      const execution = Effect.gen(function* () {
        let startedAt = firstStartedAt;
        if (waitsForSetup) {
          yield* waitForSetup(thread.id);
          startedAt = yield* nowIso;
          updateCheck(0, { status: "running", startedAt });
          if (!(yield* recordRun("start", startedAt))) return;
        }

        const codeBefore = yield* codeSnapshots.capture(cwd);
        const failedToStart = new Set<number>();
        const packagesCleared = new Set<number>();
        for (const [index, script] of scripts.entries()) {
          if (index > 0) {
            updateCheck(index, { status: "running", startedAt: yield* nowIso });
            if (!(yield* recordRun(`check-${index}`, startedAt))) return;
          }
          const command = { command: script.command, cwd };
          if ((yield* clearedPackages.missing(cwd)) !== null) packagesCleared.add(index);
          // Running it would only report a failure the project doesn't have.
          const result: VerificationExecResult =
            packagesCleared.has(index) && (yield* runner.packagesMissing(command))
              ? {
                  exitCode: null,
                  timedOut: false,
                  cancelled: false,
                  durationMs: 0,
                  outputTail: PACKAGES_CLEARED,
                }
              : yield* runner.run({
                  ...command,
                  env,
                  timeoutMs: verifyTimeoutSecondsOf(script) * 1000,
                });
          if (result.cancelled) return;
          if (result.failedToStart === true) failedToStart.add(index);
          updateCheck(index, {
            status: result.exitCode === 0 && !result.timedOut ? "passed" : "failed",
            durationMs: result.durationMs,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            outputTail: result.outputTail,
          });
        }
        const codeAfter = codeBefore === null ? null : yield* codeSnapshots.capture(cwd);
        // Without both snapshots nobody can say which code this was.
        const code: VerificationCode | null =
          codeBefore === null || codeAfter === null
            ? null
            : codeAfter.tree !== codeBefore.tree
              ? { ...codeBefore, disturbedBy: "changes" }
              : (yield* otherThreadWorkedIn(thread.id, cwd, startedAt))
                ? { ...codeBefore, disturbedBy: "other_thread" }
                : codeBefore;

        const freshThread = yield* readThread(thread.id);
        if (!freshThread || freshThread.deletedAt !== null || freshThread.archivedAt !== null) {
          return;
        }
        const liveRun = freshThread.verification?.runs.find((entry) => entry.runId === runId);
        if (!liveRun || liveRun.status !== "running") {
          return;
        }

        const testsUndecided = input.changedTests.length > 0 && !input.testsUndone;
        const stuckNoChanges = input.isRetryTurn && input.isGit && !input.editedFiles;
        const passedHereBefore = new Set<string>();
        for (const [index, check] of checks.entries()) {
          if (check.status !== "failed") continue;
          const standing = yield* standingHere(freshThread, { command: check.command, cwd });
          if (standing?.outcome === "passed") passedHereBefore.add(check.command);
          updateCheck(index, {
            failureCause: verificationFailureCause({
              failedToStart: failedToStart.has(index),
              exitCode: check.exitCode ?? null,
              outputTail: check.outputTail ?? null,
              packagesMissing:
                packagesCleared.has(index) ||
                (yield* runner.packagesMissing({ command: check.command, cwd })),
              setupIncompleteSince: moved ? null : setupIncompleteSince(freshThread),
              standing,
              retryMadeNoEdits: stuckNoChanges && !input.reportedEdits,
            }),
          });
        }

        const failed = checks.filter((check) => check.status === "failed");
        /** The failures that are about the code, so an agent can fix them. */
        const codeFailures = scripts.flatMap((script, index) => {
          const check = checks[index];
          return check?.status === "failed" && check.failureCause == null
            ? [{ script, check }]
            : [];
        });
        const failureCause = testsUndecided
          ? ("tests_changed" as const)
          : codeFailures.length === 0
            ? (failed[0]?.failureCause ?? null)
            : null;
        const retryLimit = Math.max(0, ...codeFailures.map(({ script }) => retriesOf(script)));
        const finishedAt = yield* nowIso;
        const [onlyCheck] = checks;
        const fitted = fitCheckOutputs(checks);
        const finish = {
          type: "thread.verification.finish",
          commandId: CommandId.make(`server:verification:finish:${runId}`),
          threadId: thread.id,
          runId,
          status: failed.length === 0 && failureCause === null ? "passed" : "failed",
          finishedAt,
          ...(severalChecks
            ? { ...summarizeChecks(fitted), checks: fitted }
            : {
                durationMs: onlyCheck?.durationMs ?? 0,
                exitCode: onlyCheck?.exitCode ?? null,
                timedOut: onlyCheck?.timedOut ?? false,
                outputTail: onlyCheck?.outputTail ?? null,
              }),
          ...(codeFailures.length > 0 && retryLimit !== maxRetries
            ? { maxRetries: retryLimit }
            : {}),
          ...(code !== null ? { code } : {}),
          createdAt: finishedAt,
        } as const;

        if (failureCause !== null || failed.length === 0) {
          yield* engine
            .dispatch({
              ...finish,
              willRetry: false,
              ...(failureCause !== null ? { failureCause } : {}),
            })
            .pipe(Effect.ignoreCause({ log: true }));
          return;
        }

        const canRetry =
          input.trigger === "auto" &&
          input.attempt < retryLimit &&
          !stuckNoChanges &&
          freshThread.verification?.paused !== true &&
          (freshThread.queuedFollowUps ?? []).length === 0 &&
          freshThread.latestTurn?.turnId === input.turnId;

        if (canRetry) {
          const retryMessageId = MessageId.make(randomUUID());
          const finishRecorded = yield* engine
            .dispatch({ ...finish, willRetry: true, retryMessageId })
            .pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            );
          if (!finishRecorded) return;

          // A check set to no retries is only reported.
          const failedChecks = codeFailures
            .filter(({ script }) => retriesOf(script) > 0)
            .map(({ script, check }) => ({
              scriptName: check.scriptName,
              command: check.command,
              exitCode: check.exitCode ?? null,
              timedOut: check.timedOut === true,
              timeoutSeconds: verifyTimeoutSecondsOf(script),
              outputTail: check.outputTail ?? null,
              passedHereBefore: passedHereBefore.has(check.command),
            }));
          const promptText = buildVerificationRetryPrompt({
            checks: failedChecks,
            nextAttempt: input.attempt + 1,
            maxRetries: retryLimit,
          });
          const pastedRanges = findPastedRanges(promptText, verificationPromptPastes(failedChecks));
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
              ...(pastedRanges.length > 0 ? { pastedRanges } : {}),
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
              : codeFailures.every(({ check }) => check.timedOut === true)
                ? ("timeout" as const)
                : ("max_retries" as const);

        yield* engine
          .dispatch({ ...finish, willRetry: false, exhaustedReason })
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
            : Effect.gen(function* () {
                yield* Effect.logWarning("VerificationReactor run failed unexpectedly", {
                  threadId: thread.id,
                  runId,
                  cause: Cause.pretty(cause),
                });
                // Without this the run would read as running until a restart.
                const finishedAt = yield* nowIso;
                yield* engine
                  .dispatch({
                    type: "thread.verification.finish",
                    commandId: CommandId.make(`server:verification:finish-error:${runId}`),
                    threadId: thread.id,
                    runId,
                    status: "failed",
                    finishedAt,
                    durationMs: 0,
                    exitCode: null,
                    timedOut: false,
                    outputTail: "Threadlines hit an unexpected error while running this.",
                    willRetry: false,
                    failureCause: "could_not_start",
                    ...(severalChecks
                      ? {
                          checks: fitCheckOutputs(checks).map((check) =>
                            check.status === "running"
                              ? {
                                  ...check,
                                  status: "failed" as const,
                                  failureCause: "could_not_start" as const,
                                }
                              : check,
                          ),
                        }
                      : {}),
                    createdAt: finishedAt,
                  })
                  .pipe(Effect.ignoreCause({ log: true }));
              }),
        ),
      );

      const fiber = reactorScope
        ? yield* Effect.forkIn(execution, reactorScope)
        : yield* Effect.forkDetach(execution);
      activeRuns.set(thread.id, { runId, turnId: input.turnId, fiber });
    });

  /** Returns once the worktree's setup script has ended, or SETUP_WAIT has passed. */
  const waitForSetup = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const settled = yield* Deferred.make<void>();
      // Registered before the read, so setup can't end unseen in between.
      setupWaits.set(threadId, settled);
      const thread = yield* readThread(threadId);
      if (thread && isSettingUp(thread)) {
        yield* Deferred.await(settled).pipe(Effect.timeoutOption(SETUP_WAIT));
      }
    }).pipe(Effect.ensuring(Effect.sync(() => setupWaits.delete(threadId))));

  /** Finished runs of a folder that say which code they saw, oldest first. */
  const runsWithCode = (thread: OrchestrationThread, cwd: string) =>
    (thread.verification?.runs ?? []).flatMap((run) =>
      (run.status === "passed" || run.status === "failed") &&
      run.cwd === cwd &&
      run.code !== undefined
        ? [{ run, code: run.code }]
        : [],
    );

  /** The edits its last check left open. Those in another worktree are none of this one's. */
  const openTestEditsIn = (thread: OrchestrationThread, cwd: string) =>
    openTestEdits({
      paused: false,
      runs: (thread.verification?.runs ?? []).filter((run) => (run.cwd ?? cwd) === cwd),
    });

  /**
   * Whether a turn may have edited files in a worktree the agent moved to. No
   * turn's snapshot covers it, so its files are held against those of the last
   * check there. Before the first one, the agent's own actions have to do.
   */
  const editedMovedFolder = (
    thread: OrchestrationThread,
    cwd: string,
    activities: ReadonlyArray<OrchestrationThreadActivity>,
  ) =>
    Effect.gen(function* () {
      const acted = activities.some(
        (activity) =>
          isFileChangeActivity(activity) || activityItemType(activity) === "command_execution",
      );
      if (!acted) return false;
      const last = runsWithCode(thread, cwd).at(-1)?.code;
      const now = last === undefined ? null : yield* codeSnapshots.capture(cwd);
      return last === undefined || last.disturbedBy !== undefined || now === null
        ? activities.some(
            (activity) => isFileChangeActivity(activity) || isCommandExecutionActivity(activity),
          )
        : now.tree !== last.tree;
    });

  /**
   * undecidedTestEdits for a worktree the agent moved to. No turn's snapshot
   * covers it, so its files are held against those of its last check.
   */
  const movedTestEdits = (thread: OrchestrationThread, cwd: string, fixTurnId: TurnId | null) =>
    Effect.gen(function* () {
      const open = openTestEditsIn(thread, cwd);
      const runs = runsWithCode(thread, cwd);
      const [first] = runs;
      const last = runs.at(-1);
      const now = last === undefined ? null : yield* codeSnapshots.capture(cwd);
      if (first === undefined || last === undefined || now === null) return open;
      const changed = yield* codeSnapshots.compareCommit({
        cwd,
        commit: last.code.tree,
        tree: now.tree,
      });
      if (changed?.kind !== "different") return open;
      const stillOpen = open.filter((edit) => !changed.paths.includes(edit.path));
      if (fixTurnId === null) return stillOpen;
      const tests = changed.paths.filter(isTestPath);
      const commit = first.code.headCommit;
      // Tests that weren't there at the first check are the agent's own to fix.
      const existing =
        commit === null
          ? []
          : ((yield* codeSnapshots.pathsInCommit({ cwd, commit, paths: tests })) ?? tests);
      return [...stillOpen, ...existing.map((path) => ({ path, turnId: fixTurnId }))];
    });

  /**
   * Existing tests an agent edited while it was asked to fix a check, which
   * the user has yet to keep or undo: those its last check already showed,
   * then those of every turn since. A turn that changed such a file again
   * settles it, since that was asked for.
   */
  const undecidedTestEdits = (thread: OrchestrationThread, folder: CheckFolder) =>
    Effect.gen(function* () {
      const turns = thread.checkpoints
        .filter((entry) => entry.status === "ready")
        .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount);
      const runs = thread.verification?.runs ?? [];
      const lastChecked = turns.findLastIndex((turn) =>
        runs.some((run) => run.turnId === turn.turnId && run.status !== "skipped"),
      );
      // Only recent runs are kept. What was decided before them is no longer known.
      const firstKnown = turns.findIndex((turn) => runs.some((run) => run.turnId === turn.turnId));
      const fixMessageIds = new Set(
        thread.messages
          .filter(
            (message) =>
              triggerHere(message) === "verificationRetry" || isVerificationFixMessage(message.id),
          )
          .map((message) => message.id),
      );
      if (fixMessageIds.size === 0) return [];
      const rows = yield* projectionTurns
        .listByThreadId({ threadId: thread.id })
        .pipe(Effect.orElseSucceed(() => []));
      const fixTurnIds = new Set(
        rows
          .filter((row) => row.pendingMessageId !== null && fixMessageIds.has(row.pendingMessageId))
          .map((row) => row.turnId),
      );

      if (folder.worktreePath !== thread.worktreePath) {
        const lastFix = turns
          .slice(Math.max(lastChecked + 1, firstKnown))
          .findLast((turn) => fixTurnIds.has(turn.turnId));
        return yield* movedTestEdits(thread, folder.cwd, lastFix?.turnId ?? null);
      }

      let edits = openTestEditsIn(thread, folder.cwd);
      for (const [index, turn] of turns.entries()) {
        if (index <= lastChecked || index < firstKnown) continue;
        edits = edits.filter((entry) => !touchesTestEdit(turn.files, entry));
        if (!fixTurnIds.has(turn.turnId)) continue;
        const earlierTurns = turns.slice(0, index).map((entry) => entry.files);
        edits = [
          ...edits,
          ...existingTestEdits({ turnId: turn.turnId, files: turn.files, earlierTurns }),
        ];
      }
      return edits;
    });

  const handleTurnNonCompleted = (
    threadId: ThreadId,
    turnId: TurnId,
    state: "error" | "interrupted",
  ) =>
    Effect.gen(function* () {
      const thread = yield* readThreadWithoutHistory(threadId);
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
      const thread = yield* readThreadWithoutHistory(threadId);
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
      const current = yield* readThreadWithoutHistory(threadId);
      if (!current || current.deletedAt !== null || current.archivedAt !== null) return;
      const project = yield* readProject(current.projectId);
      const scripts = project?.kind === "workspace" ? verifyProjectScripts(project.scripts) : [];
      if (!project || scripts.length === 0) {
        // If the last check was removed mid-retry, clear any pending retry so
        // verification stops holding alerts and child reports indefinitely.
        const pendingRetry = pendingVerificationRetryRun(current.verification);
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
        hasTerminalVerificationForTurn(current.verification, turnId) ||
        activeRuns.get(threadId)?.turnId === turnId
      ) {
        return;
      }

      // Authoritative turn-state check: a cancelled/interrupted turn can have a
      // placeholder checkpoint recaptured as "ready" while preserving completesTurn.
      if (
        current.latestTurn?.turnId !== turnId ||
        current.latestTurn.state !== "completed" ||
        current.session?.stopRequestedTurnId === turnId
      ) {
        return;
      }

      // Defer (without recording terminal skip) while awaited background tasks are
      // still running so verification runs once they drain.
      if ((current.session?.awaitedBackgroundTaskCount ?? 0) > 0) {
        return;
      }

      if (current.verification?.paused === true) {
        yield* dispatchSkip(threadId, scripts, turnId, "paused");
        return;
      }
      if (current.interactionMode === "plan") {
        yield* dispatchSkip(threadId, scripts, turnId, "plan_mode");
        return;
      }
      if (threadHasOpenCardOrSideWork(current)) {
        yield* dispatchSkip(threadId, scripts, turnId, "waiting_on_user");
        return;
      }

      // What the turn did, and what it asked the user, is in the history.
      const thread = yield* readThread(threadId);
      if (!thread || thread.deletedAt !== null || thread.archivedAt !== null) return;
      // A new turn can have started while it loaded, and settled what this one left open.
      if (thread.latestTurn?.turnId !== turnId) return;
      if (historyWaitsOnUser(thread, turnId)) {
        yield* dispatchSkip(threadId, scripts, turnId, "waiting_on_user");
        return;
      }
      // From the first read: a follow-up sent since then has left the queue, and its turn is starting.
      if ((current.queuedFollowUps ?? []).length > 0) {
        yield* dispatchSkip(threadId, scripts, turnId, "queued_follow_up");
        return;
      }
      if (current.goal?.status === "active") {
        yield* dispatchSkip(threadId, scripts, turnId, "active_goal");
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
      const isRetryTurn =
        startMessage !== undefined && triggerHere(startMessage) === "verificationRetry";
      const priorRetryRun =
        isRetryTurn && startMessage
          ? verificationRunForRetryMessage(thread.verification, startMessage.id)
          : undefined;
      const attempt = isRetryTurn ? (priorRetryRun ? priorRetryRun.attempt + 1 : 1) : 0;
      const rootTurnId = priorRetryRun?.rootTurnId ?? turnId;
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
      const folder = yield* checkFolderOf(thread, project);
      // In Git checkouts with a ready checkpoint, trust the net checkpoint diff so
      // an edit that was reverted mid-turn still triggers the `no_changes` guard.
      // That diff is of the thread's own checkout. In another worktree the agent
      // moved to, the files are held against those of the last check there.
      const editedFiles =
        checkpointHasFiles ||
        (folder.worktreePath !== thread.worktreePath
          ? yield* editedMovedFolder(thread, folder.cwd, turnActivities)
          : !hasReadyCheckpoint && (activityHasFileChange || (!isGit && activityHasCommand)));

      if (!isRetryTurn && !editedFiles) {
        yield* dispatchSkip(threadId, scripts, turnId, "no_edits");
        return;
      }

      yield* launchVerificationRun({
        thread,
        project,
        scripts,
        turnId,
        rootTurnId,
        trigger: "auto",
        attempt,
        participantId,
        isRetryTurn,
        isGit,
        editedFiles,
        reportedEdits: activityHasFileChange,
        changedTests: yield* undecidedTestEdits(thread, folder),
        testsUndone: false,
      });
    });

  /** Puts the test edits back as they were. Resolves to why it couldn't, or null. */
  const undoTestEdits = (threadId: ThreadId, edits: ReadonlyArray<VerificationTestEdit>) =>
    checkpointRevert
      .undoTurnPaths({
        threadId,
        edits: [...new Set(edits.map((edit) => edit.turnId))].map((turnId) => ({
          turnId,
          paths: edits
            .filter((edit) => edit.turnId === turnId)
            .flatMap(({ path, previousPath }) => (previousPath ? [path, previousPath] : [path])),
        })),
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("VerificationReactor could not undo test edits", {
            threadId,
            cause: Cause.pretty(cause),
          }).pipe(
            Effect.as(
              "Something went wrong. Try again, or ask the agent to undo the test changes.",
            ),
          ),
        ),
      );

  const handleManualRun = (
    threadId: ThreadId,
    scriptId?: string,
    undoTestsOfRunId?: VerificationRunId,
  ) =>
    Effect.gen(function* () {
      const thread = yield* readThread(threadId);
      if (!thread || thread.deletedAt !== null || thread.archivedAt !== null) return;
      const project = yield* readProject(thread.projectId);
      if (!project || project.kind !== "workspace") return;
      const scripts =
        scriptId !== undefined
          ? project.scripts.filter((entry) => entry.id === scriptId)
          : verifyProjectScripts(project.scripts);
      if (scripts.length === 0) return;

      const isGit = checkoutEndsTurnsWithCheckpoints({
        worktreePath: thread.worktreePath,
        workspaceRoot: project.workspaceRoot,
      });
      const turnId = thread.latestTurn?.state === "completed" ? thread.latestTurn.turnId : null;
      const undoRun =
        undoTestsOfRunId !== undefined
          ? undecidedTestsRun(thread.verification, undoTestsOfRunId)
          : undefined;
      if (undoTestsOfRunId !== undefined) {
        if (undoRun === undefined) return;
        // The snapshots to restore from are of the thread's own checkout.
        const failure =
          undoRun.cwd !== undefined &&
          undoRun.cwd !== (thread.worktreePath ?? project.workspaceRoot)
            ? "The agent made these changes in another worktree. Ask it to undo them."
            : yield* undoTestEdits(threadId, undoRun.changedTests ?? []);
        if (failure !== null) {
          const createdAt = yield* nowIso;
          yield* engine
            .dispatch({
              type: "thread.verification.tests.undo.fail",
              commandId: CommandId.make(`server:verification:undo-fail:${randomUUID()}`),
              threadId,
              runId: undoTestsOfRunId,
              detail: failure,
              createdAt,
            })
            .pipe(Effect.ignoreCause({ log: true }));
          return;
        }
        const cwd = resolveThreadWorkspaceCwd({ thread, projects: [project] });
        if (cwd !== undefined) {
          yield* workspaceEntries.invalidate(cwd);
          yield* vcsStatus.refreshLocalStatus(cwd).pipe(Effect.ignoreCause({ log: true }));
        }
      }
      yield* launchVerificationRun({
        thread,
        project,
        scripts,
        turnId,
        rootTurnId: turnId,
        trigger: "manual",
        attempt: 0,
        participantId: thread.session?.participantId ?? null,
        isRetryTurn: false,
        isGit,
        editedFiles: true,
        reportedEdits: true,
        changedTests:
          undoRun?.changedTests ??
          (yield* undecidedTestEdits(thread, yield* checkFolderOf(thread, project))),
        testsUndone: undoRun !== undefined,
      });
    });

  const processWorkItem = (item: ReactorWorkItem): Effect.Effect<void> => {
    switch (item.kind) {
      case "evaluate-turn":
        return evaluateAutoTurn(item.threadId, item.turnId);
      case "manual-run":
        return handleManualRun(item.threadId, item.scriptId, item.undoTestsOfRunId);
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
          undoTestsOfRunId: event.payload.undoTestsOfRunId,
        });
      case "thread.activity-appended": {
        const settled = SETUP_SETTLED_ACTIVITY_KINDS.has(event.payload.activity.kind)
          ? setupWaits.get(event.payload.threadId)
          : undefined;
        return settled ? Effect.asVoid(Deferred.succeed(settled, undefined)) : Effect.void;
      }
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
