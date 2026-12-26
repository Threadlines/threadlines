import {
  CommandId,
  MessageId,
  ProviderStartReviewError,
  type ProviderStartReviewInput,
  type ProviderStartReviewResult,
  type ProviderReviewTarget,
} from "@threadlines/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { isTemporaryWorktreeBranch } from "@threadlines/shared/git";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import {
  isRoomThread,
  roomAgentKey,
  sessionSlotParticipantId,
} from "@threadlines/shared/threadParticipants";

import { claimsServerLineage } from "../orchestration/childThreadDecisions.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { ProviderCommandReactorShape } from "../orchestration/Services/ProviderCommandReactor.ts";
import { waitsForNextMessage } from "../orchestration/turnOrigin.ts";
import type { ProviderServiceShape } from "./Services/ProviderService.ts";

interface ProviderReviewCoordinatorServices {
  readonly providerService: Pick<
    ProviderServiceShape,
    | "getCapabilities"
    | "getInstanceInfo"
    | "startReview"
    | "listSessions"
    | "stopSession"
    | "earlyStartInFlight"
  >;
  readonly projectionSnapshotQuery: Pick<ProjectionSnapshotQueryShape, "getThreadShellById"> &
    Partial<Pick<ProjectionSnapshotQueryShape, "getProjectShellById">>;
  readonly orchestrationEngine: Pick<OrchestrationEngineShape, "dispatch">;
  /** A turn does this by itself. A native review starts without one. */
  readonly prepareWorktree?: ProviderCommandReactorShape["prepareWorktree"];
}

export function formatProviderReviewRequest(target: ProviderReviewTarget): string {
  switch (target.type) {
    case "uncommittedChanges":
      return "Review the current working tree changes";
    case "baseBranch":
      return `Review changes against ${target.branch}`;
    case "commit": {
      const commit = target.sha.slice(0, 12);
      return target.title ? `Review commit ${commit}: ${target.title}` : `Review commit ${commit}`;
    }
    case "custom":
      return target.instructions;
  }
}

function quotePosixShellArg(value: string): string {
  const sanitized = value.replace(/[\r\n\0]/gu, "");
  return `'${sanitized.replaceAll("'", "'\\''")}'`;
}

export function formatProviderReviewPrompt(target: ProviderReviewTarget): string {
  const guidance =
    "Do not modify, format, or commit any files. Inspect the code using read-only commands and file reads, then report concrete bugs, regressions, edge cases, security issues, and missed requirements ranked most serious first. If the changes look solid, say so plainly.";
  switch (target.type) {
    case "uncommittedChanges":
      return `Review all current uncommitted working tree changes in this checkout. Run \`git status\` to see staged, unstaged, and untracked files, inspect \`git diff HEAD\` (or \`git diff --cached\` and \`git diff\` if there are no commits yet), and read any relevant untracked files.\n\n${guidance}`;
    case "baseBranch": {
      const rangeArg = quotePosixShellArg(`${target.branch}...HEAD`);
      return `Review the changes on the current branch relative to base branch ${quotePosixShellArg(target.branch)} (for example \`git diff ${rangeArg} --\`).\n\n${guidance}`;
    }
    case "commit": {
      const titleSuffix = target.title ? ` (${target.title})` : "";
      return `Review commit ${quotePosixShellArg(target.sha)}${titleSuffix} (for example \`git show ${quotePosixShellArg(target.sha)} --\`).\n\n${guidance}`;
    }
    case "custom":
      return `${target.instructions}\n\n${guidance}`;
  }
}

export function startProviderReviewForThread(
  input: ProviderStartReviewInput,
  services: ProviderReviewCoordinatorServices,
) {
  return Effect.gen(function* () {
    const loadThreadShell = () =>
      services.projectionSnapshotQuery
        .getThreadShellById(input.threadId)
        .pipe(Effect.map(Option.getOrUndefined));
    let threadShell = yield* loadThreadShell();

    const requestedModelSelection =
      input.modelSelection ?? input.bootstrap?.modelSelection ?? threadShell?.modelSelection;
    // A native review runs on the thread's own agent. In a room the session
    // slot may hold another agent, whose runtime says nothing about this one.
    const ownSession =
      sessionSlotParticipantId(threadShell?.session ?? null) === null
        ? (threadShell?.session ?? null)
        : null;
    const requestedInstanceId =
      ownSession?.providerInstanceId ?? requestedModelSelection?.instanceId;

    if (requestedInstanceId === undefined) {
      return yield* new ProviderStartReviewError({
        message: `Cannot start a code review for thread '${input.threadId}' because its provider is unknown.`,
      });
    }

    const [reviewCapabilities, reviewInstance] = yield* Effect.all([
      services.providerService.getCapabilities(requestedInstanceId),
      services.providerService.getInstanceInfo(requestedInstanceId),
    ]);
    const useNativeReview = reviewCapabilities.reviewStart === "supported";
    if (!useNativeReview && input.allowPromptFallback !== true) {
      return yield* new ProviderStartReviewError({
        message: `Provider '${reviewInstance.driverKind}' does not support native code reviews. Start a thread with a Codex model to run this review.`,
      });
    }
    if (!reviewInstance.enabled) {
      return yield* new ProviderStartReviewError({
        message: `Provider '${reviewInstance.displayName}' is disabled. Enable it in Settings before starting a review.`,
      });
    }

    const loadProjectWorkspaceRoot = (
      projectId: NonNullable<typeof input.bootstrap>["projectId"],
    ) =>
      services.projectionSnapshotQuery.getProjectShellById
        ? services.projectionSnapshotQuery.getProjectShellById(projectId).pipe(
            Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot),
            Effect.catch(() => Effect.succeed(undefined)),
          )
        : Effect.succeed(undefined);

    if (threadShell === undefined) {
      const bootstrap = input.bootstrap;
      if (bootstrap === undefined) {
        return yield* new ProviderStartReviewError({
          message: `Cannot start a code review for thread '${input.threadId}' because the thread has not been created yet.`,
        });
      }
      // The bootstrap comes from a client, which can't claim lineage only the
      // server gives (the Normalizer refuses the same on other paths).
      if (claimsServerLineage(bootstrap)) {
        return yield* new ProviderStartReviewError({
          message:
            "A review can't start a thread another thread, computer, schedule or agent owns.",
        });
      }
      const projectWorkspaceRoot = yield* loadProjectWorkspaceRoot(bootstrap.projectId);
      const bootstrapWorktreePath =
        input.cwd !== undefined && projectWorkspaceRoot !== undefined
          ? areFilesystemPathsEqual(input.cwd, projectWorkspaceRoot)
            ? null
            : input.cwd
          : bootstrap.worktreePath;
      // A review thread inspects an existing checkout rather than creating a
      // disposable worktree of its own, so mark reused worktrees as existing to
      // prevent first-turn branch auto-renaming.
      const { worktreeOrigin: requestedWorktreeOrigin, ...bootstrapWithoutOrigin } = bootstrap;
      const bootstrapWorktreeOrigin =
        bootstrapWorktreePath !== null
          ? (requestedWorktreeOrigin ?? ({ kind: "existing" } as const))
          : undefined;
      yield* services.orchestrationEngine.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`server:provider-review:thread-create:${crypto.randomUUID()}`),
        threadId: input.threadId,
        ...bootstrapWithoutOrigin,
        worktreePath: bootstrapWorktreePath,
        ...(bootstrapWorktreeOrigin !== undefined
          ? { worktreeOrigin: bootstrapWorktreeOrigin }
          : {}),
        ...(useNativeReview
          ? {}
          : { runtimeMode: "approval-required" as const, interactionMode: "default" as const }),
      });
      threadShell = yield* loadThreadShell();
    }

    if (threadShell === undefined) {
      return yield* new ProviderStartReviewError({
        message: `Cannot start a code review for thread '${input.threadId}' because its thread state is unavailable.`,
      });
    }
    if (
      threadShell.session !== null &&
      (threadShell.session.status === "starting" ||
        threadShell.session.status === "running" ||
        threadShell.session.activeTurnId !== null)
    ) {
      return yield* new ProviderStartReviewError({
        message: "Wait for the current provider turn to finish before starting a review.",
      });
    }
    if ((threadShell.session?.pendingBackgroundTaskCount ?? 0) > 0) {
      return yield* new ProviderStartReviewError({
        message: "Wait for provider background tasks to finish before starting a review.",
      });
    }

    // Keep an existing own session's provider instance authoritative so a
    // mismatched pending selection never runs on the wrong instance.
    const effectiveModelSelection =
      ownSession !== null && requestedModelSelection?.instanceId !== requestedInstanceId
        ? threadShell.modelSelection
        : (requestedModelSelection ?? threadShell.modelSelection);
    const effectiveRuntimeMode = useNativeReview
      ? (ownSession?.runtimeMode ?? input.runtimeMode ?? threadShell.runtimeMode)
      : ("approval-required" as const);
    const reviewRequestedAt = DateTime.formatIso(yield* DateTime.now);

    if (!useNativeReview) {
      if (input.cwd !== undefined) {
        const projectWorkspaceRoot = yield* loadProjectWorkspaceRoot(threadShell.projectId);
        const threadWorkspaceCwd = threadShell.worktreePath ?? projectWorkspaceRoot;
        if (
          threadWorkspaceCwd !== undefined &&
          !areFilesystemPathsEqual(threadWorkspaceCwd, input.cwd)
        ) {
          return yield* new ProviderStartReviewError({
            message:
              "Cannot start a prompt-backed review for a different checkout than the thread's workspace.",
          });
        }
      }

      // `decider.ts` reads `runtimeMode` and `interactionMode` from the stored
      // thread when executing `thread.turn.start`, so ensure existing threads
      // are switched into supervised default mode before dispatching the turn.
      if (threadShell.runtimeMode !== "approval-required") {
        yield* services.orchestrationEngine.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(`server:provider-review:runtime-mode:${crypto.randomUUID()}`),
          threadId: input.threadId,
          runtimeMode: "approval-required",
          createdAt: reviewRequestedAt,
        });
      }
      if (threadShell.interactionMode !== "default") {
        yield* services.orchestrationEngine.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make(
            `server:provider-review:interaction-mode:${crypto.randomUUID()}`,
          ),
          threadId: input.threadId,
          interactionMode: "default",
          createdAt: reviewRequestedAt,
        });
      }
      // If an already-created empty thread owns a temporary worktree branch,
      // mark it as an existing worktree before the first review turn so first-
      // turn processing never renames the branch being reviewed.
      if (
        threadShell.latestTurn === null &&
        threadShell.worktreePath !== null &&
        (threadShell.worktreeOrigin ?? null) === null &&
        threadShell.branch !== null &&
        isTemporaryWorktreeBranch(threadShell.branch)
      ) {
        yield* services.orchestrationEngine.dispatch({
          type: "thread.checkout.select",
          commandId: CommandId.make(
            `server:provider-review:worktree-origin:${crypto.randomUUID()}`,
          ),
          threadId: input.threadId,
          branch: threadShell.branch,
          worktreePath: threadShell.worktreePath,
          existingWorktree: true,
        });
      }

      yield* services.orchestrationEngine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`server:provider-review:turn-start:${crypto.randomUUID()}`),
        threadId: input.threadId,
        message: {
          messageId: MessageId.make(`review-request:${crypto.randomUUID()}`),
          role: "user",
          text: formatProviderReviewPrompt(input.target),
          attachments: [],
        },
        modelSelection: effectiveModelSelection,
        participantId: null,
        runtimeMode: effectiveRuntimeMode,
        interactionMode: "default",
        createdAt: reviewRequestedAt,
      });

      return {
        threadId: input.threadId,
        turnId: null,
        reviewThreadId: input.threadId,
        delivery: input.delivery ?? "inline",
        mode: "prompt",
      } satisfies ProviderStartReviewResult;
    }

    yield* (services.prepareWorktree?.(input.threadId) ?? Effect.void).pipe(
      Effect.mapError(
        (error) =>
          new ProviderStartReviewError({
            message: error._tag === "GitCommandError" ? error.detail : error.message,
          }),
      ),
    );

    const previousSession = ownSession;
    const reviewSessionBase = {
      threadId: input.threadId,
      // Hands the slot to the thread's own agent for the review.
      participantId: null,
      providerName: reviewInstance.driverKind,
      providerInstanceId: requestedInstanceId,
      providerSessionId: previousSession?.providerSessionId ?? null,
      providerThreadId: previousSession?.providerThreadId ?? null,
      runtimeMode: effectiveRuntimeMode,
      checkoutCwd: previousSession?.checkoutCwd ?? input.cwd,
      pendingBackgroundTaskCount: previousSession?.pendingBackgroundTaskCount ?? 0,
    } as const;
    const refreshReviewSessionBase = () =>
      loadThreadShell().pipe(
        Effect.map((latestThreadShell) => ({
          ...reviewSessionBase,
          providerSessionId:
            (sessionSlotParticipantId(latestThreadShell?.session ?? null) === null
              ? latestThreadShell?.session?.providerSessionId
              : undefined) ?? reviewSessionBase.providerSessionId,
          providerThreadId:
            latestThreadShell?.session?.providerThreadId ?? reviewSessionBase.providerThreadId,
          pendingBackgroundTaskCount:
            latestThreadShell?.session?.pendingBackgroundTaskCount ??
            reviewSessionBase.pendingBackgroundTaskCount,
        })),
        Effect.catch(() => Effect.succeed(reviewSessionBase)),
      );

    // In a room the thread's own agent may be parked in an earlier checkout or
    // access mode while another agent worked. A review must run where the
    // thread is now, so a mismatched runtime is stopped and started fresh.
    if (isRoomThread({ participants: threadShell.participants ?? [] })) {
      const parked = (yield* services.providerService.listSessions()).find(
        (session) => session.threadId === input.threadId,
      );
      const normalize = (value: string | undefined) => value?.replace(/[/\\]+$/, "");
      if (
        parked !== undefined &&
        (normalize(parked.cwd) !== normalize(input.cwd) ||
          parked.runtimeMode !== effectiveRuntimeMode)
      ) {
        yield* services.providerService
          .stopSession({ threadId: input.threadId })
          .pipe(Effect.catch(() => Effect.void));
      }
    }

    // Starting the review waits on an early start still running (which it
    // then uses), or launches the agent's program when no runtime is live:
    // until the review starts, the chat names that instance
    // (OrchestrationSession.startup).
    const earlyInstanceId = yield* services.providerService.earlyStartInFlight(input.threadId);
    const runtimeLive = (yield* services.providerService.listSessions()).some(
      (session) => session.threadId === input.threadId,
    );
    const launchingInstanceId = earlyInstanceId ?? (runtimeLive ? null : requestedInstanceId);

    yield* services.orchestrationEngine.dispatch({
      type: "thread.message.user.record",
      commandId: CommandId.make(`server:provider-review:user-message:${crypto.randomUUID()}`),
      threadId: input.threadId,
      messageId: MessageId.make(`review-request:${crypto.randomUUID()}`),
      text: formatProviderReviewRequest(input.target),
      createdAt: reviewRequestedAt,
    });

    yield* services.orchestrationEngine.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make(`server:provider-review:session-starting:${crypto.randomUUID()}`),
      threadId: input.threadId,
      session: {
        ...reviewSessionBase,
        status: "starting",
        activeTurnId: null,
        startup:
          launchingInstanceId === null
            ? null
            : { phase: "launching", providerInstanceId: launchingInstanceId },
        lastError: null,
        updatedAt: reviewRequestedAt,
      },
      createdAt: reviewRequestedAt,
    });

    // The review is a turn of the thread's own agent: what it writes is
    // stamped with the model it runs on (messageAgentModels), like any turn.
    yield* services.orchestrationEngine
      .dispatch({
        type: "thread.sent-model.record",
        commandId: CommandId.make(`server:provider-review:sent-model:${crypto.randomUUID()}`),
        threadId: input.threadId,
        agentKey: roomAgentKey(null),
        modelSelection: effectiveModelSelection,
        createdAt: reviewRequestedAt,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to record the provider review's model", {
            threadId: input.threadId,
            cause,
          }),
        ),
      );

    const review = yield* services.providerService
      .startReview({
        threadId: input.threadId,
        target: input.target,
        delivery: input.delivery,
        cwd: input.cwd,
        modelSelection: effectiveModelSelection,
        runtimeMode: effectiveRuntimeMode,
        // The user asked for it, so what it found waits for their word.
        suggestionReady: waitsForNextMessage(services.projectionSnapshotQuery, input.threadId),
      })
      .pipe(
        Effect.tapError((cause) =>
          Effect.gen(function* () {
            const [failedAt, latestSessionBase] = yield* Effect.all([
              DateTime.now.pipe(Effect.map(DateTime.formatIso)),
              refreshReviewSessionBase(),
            ]);
            yield* services.orchestrationEngine.dispatch({
              type: "thread.session.set",
              commandId: CommandId.make(
                `server:provider-review:session-error:${crypto.randomUUID()}`,
              ),
              threadId: input.threadId,
              session: {
                ...latestSessionBase,
                status: "error",
                activeTurnId: null,
                startup: null,
                lastError: cause.message || "Failed to start provider review.",
                updatedAt: failedAt,
              },
              createdAt: failedAt,
            });
          }).pipe(
            Effect.catchCause((dispatchCause) =>
              Effect.logWarning("failed to persist provider review startup failure", {
                threadId: input.threadId,
                cause: dispatchCause,
              }),
            ),
          ),
        ),
      );

    const [reviewStartedAt, latestSessionBase] = yield* Effect.all([
      DateTime.now.pipe(Effect.map(DateTime.formatIso)),
      refreshReviewSessionBase(),
    ]);

    yield* services.orchestrationEngine.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make(`server:provider-review:session-running:${crypto.randomUUID()}`),
      threadId: input.threadId,
      session: {
        ...latestSessionBase,
        status: "running",
        activeTurnId: review.turnId,
        startup: null,
        lastError: null,
        updatedAt: reviewStartedAt,
      },
      createdAt: reviewStartedAt,
    });

    if (
      previousSession === null &&
      !Equal.equals(threadShell.modelSelection, effectiveModelSelection)
    ) {
      yield* services.orchestrationEngine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make(`server:provider-review:model-selection:${crypto.randomUUID()}`),
        threadId: input.threadId,
        modelSelection: effectiveModelSelection,
      });
    }
    if (threadShell.runtimeMode !== effectiveRuntimeMode) {
      yield* services.orchestrationEngine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(`server:provider-review:runtime-mode:${crypto.randomUUID()}`),
        threadId: input.threadId,
        runtimeMode: effectiveRuntimeMode,
        createdAt: reviewStartedAt,
      });
    }

    return {
      ...review,
      mode: "native" as const,
    };
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderStartReviewError({
          message: cause.message || "Failed to start provider review.",
          cause,
        }),
    ),
  );
}
