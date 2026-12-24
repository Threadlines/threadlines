import {
  type ChildRequestId,
  type ChildThreadCheckout,
  CommandId,
  isProviderAvailable,
  type MessageId,
  type OrchestrationChildRequest,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationThread,
  type OwedReportKey,
  type ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
  type TurnId,
} from "@threadlines/contracts";
import { makeDrainableWorker } from "@threadlines/shared/DrainableWorker";
import { agentThreadsMode, agentThreadsShareWorktrees } from "@threadlines/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import { ProjectionThreadRepositoryLive } from "../../persistence/Layers/ProjectionThreads.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { ProjectionThreadRepository } from "../../persistence/Services/ProjectionThreads.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  effectiveRequestCeiling,
  isOwedReport,
  narrowerModeCeiling,
  owedReportKeyOf,
} from "@threadlines/shared/childThreads";
import { verifyProjectScripts } from "@threadlines/shared/projectScripts";
import { hasTerminalVerificationForTurn } from "@threadlines/shared/threadVerification";
import { isAgentOrigin } from "@threadlines/shared/roomAgentRequests";
import { childModelRefusal } from "../childThreadAgents.ts";
import {
  childHasLiveWork,
  childReportMessageId,
  clampLaunchToCeiling,
} from "../childThreadDecisions.ts";
import { familyWorkStopped } from "../threadMoveCarry.ts";
import { readThreadState } from "../threadState.ts";
import {
  childDeliveryAfterRestart,
  childDeliveryForQuietCandidate,
  childReportAfterRestart,
  childReportForTurnEnd,
  failedTurnMessage,
  finishedTurnAfterRestart,
  isHeldByContinueAtReset,
  isQuietCandidate,
  stoppedBeforeFinishedText,
} from "../childThreadDelivery.ts";
import {
  ChildThreadReactor,
  type ChildThreadReactorShape,
} from "../Services/ChildThreadReactor.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { ThreadBootstrap } from "../Services/ThreadBootstrap.ts";
import { VerificationReactor } from "../Services/VerificationReactor.ts";

/**
 * How long a child that was finishing its own background work has to stay
 * quiet before its answer so far stands. Background work that finishes starts
 * a follow-up turn on its own, a beat after the last task is reported done;
 * this keeps that beat from cutting the real answer off.
 */
const QUIET_GRACE = Duration.seconds(15);

/**
 * How long a child session that stopped mid-answer gets for its turn's own
 * end to arrive (which settles the request with whatever it said) before the
 * request is settled from the stop.
 */
const STOP_GRACE = Duration.seconds(5);

/**
 * How long an errored child whose answering turn hasn't ended yet gets for
 * that end before its request is settled from the error. A provider can
 * report the session's error first and the turn's end, with a usage limit's
 * reset time, later: Codex refreshes usage first and gives up on that after
 * 15 s (freshProviderSnapshot). The turn's end decides whether the request
 * waits to continue at the reset.
 */
const LATE_TURN_END_GRACE = Duration.seconds(20);

/** How long a child waits for its provider's check before it gives up. */
const PROVIDER_CHECK_WAIT = Duration.minutes(2);

/** How often a pending check re-reads the registry as a backstop to `streamChanges`. */
const PENDING_CHECK_POLL_INTERVAL = Duration.seconds(1);

/** Whether a provider says its check is still running. */
const isPendingCheck = (provider: ServerProvider): boolean =>
  provider.enabled &&
  isProviderAvailable(provider) &&
  provider.auth.status !== "unauthenticated" &&
  provider.statusReason === "provider_probe_pending";

/** Whether a provider says its check is still running or timed out. */
const hasUnfinishedCheck = (provider: ServerProvider): boolean =>
  provider.enabled &&
  isProviderAvailable(provider) &&
  provider.auth.status !== "unauthenticated" &&
  (provider.statusReason === "provider_probe_pending" ||
    provider.statusReason === "provider_probe_timeout");

/**
 * Whether another check could settle a provider's sign-in and billing: its
 * check is unfinished, or its sign-in is unknown. Some providers report a
 * timed-out check as a plain warning or error. An agent that is ready with a
 * sign-in nobody can verify is not checked again.
 */
const isUnchecked = (
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
): boolean => {
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  return (
    provider !== undefined &&
    provider.enabled &&
    isProviderAvailable(provider) &&
    (hasUnfinishedCheck(provider) ||
      (provider.auth.status === "unknown" && provider.status !== "ready"))
  );
};

const isStillPending = (
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
): boolean => {
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  return provider !== undefined && isPendingCheck(provider);
};

type ReactorEvent = Extract<
  OrchestrationEvent,
  {
    type:
      | "thread.child-request-submitted"
      | "thread.child-request-updated"
      | "thread.session-set"
      | "thread.verification-finished"
      | "thread.verification-skipped"
      | "thread.verification-cancelled"
      | "thread.verification-retry-failed";
  }
>;

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

/**
 * The newest turn a message started: only for a request from before it kept
 * its turn (`answeringTurnId`), never the first listed.
 */
const newestTurnFor = <
  Turn extends {
    readonly turnId: TurnId | null;
    readonly pendingMessageId: MessageId | null;
    readonly requestedAt: string;
  },
>(
  turns: ReadonlyArray<Turn>,
  messageId: MessageId,
): Turn | undefined =>
  turns
    .filter((turn) => turn.turnId !== null && turn.pendingMessageId === messageId)
    .toSorted((left, right) => left.requestedAt.localeCompare(right.requestedAt))
    .at(-1);

export const makeChildThreadReactor = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const bootstrap = yield* ThreadBootstrap;
  const settingsService = yield* ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry;
  const threads = yield* ProjectionThreadRepository;
  const turns = yield* ProjectionTurnRepository;
  const verificationReactorOption = yield* Effect.serviceOption(VerificationReactor);

  /** The thread without its history: enough to tell what it is doing. */
  const readThread = (threadId: ThreadId) =>
    readThreadState(snapshots, threadId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );

  /** The thread and its messages, to quote its answer or name the message behind a turn. */
  const readThreadWithHistory = (threadId: ThreadId) =>
    snapshots.getThreadDetailById(threadId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );

  const dispatch = (command: OrchestrationCommand, what: string) =>
    engine.dispatch(command).pipe(
      Effect.asVoid,
      Effect.catch((error) =>
        Effect.logInfo(`child thread reactor could not ${what}`, {
          threadId: "threadId" in command ? command.threadId : undefined,
          detail: String(error),
        }),
      ),
    );

  /**
   * Settles a parent's request, unless the parent's move stopped what acts
   * for its family (familyWorkStopped): a frozen parent would refuse it, and
   * an answer refused there is lost. Its move waited for, or ended, every
   * request it had.
   */
  const settle = (
    parent: Pick<OrchestrationThread, "id" | "pendingMove" | "move">,
    request: OrchestrationChildRequest,
    settlement: {
      readonly outcome: "answered" | "failed" | "stopped" | "cancelled";
      readonly text?: string;
      readonly note?: string;
      readonly error?: string;
    },
  ) =>
    Effect.gen(function* () {
      if (familyWorkStopped(parent)) return;
      yield* dispatch(
        {
          type: "thread.child-request.settle",
          commandId: CommandId.make(`server:child-request:${request.requestId}:settle`),
          threadId: parent.id,
          requestId: request.requestId,
          outcome: settlement.outcome,
          ...(settlement.text !== undefined
            ? {
                reply: {
                  messageId: childReportMessageId(request.requestId),
                  text: settlement.text,
                  turnId: null,
                },
              }
            : {}),
          ...(settlement.note !== undefined ? { note: settlement.note } : {}),
          ...(settlement.error !== undefined ? { error: settlement.error } : {}),
          createdAt: yield* nowIso,
        },
        "settle a child request",
      );
    });

  /**
   * Why a child can't start in the checkout its launch names, or null. The
   * checkout was resolved when it was asked for, and the user's yes may come
   * much later: the setting may be off by then, or the thread it belongs to
   * at work in it again. Its setup looks the folder itself up again
   * (ThreadBootstrap).
   */
  const lentCheckoutBlock = (
    parent: Pick<OrchestrationThread, "id">,
    checkout: ChildThreadCheckout,
  ) =>
    Effect.gen(function* () {
      const allowed = yield* settingsService.getSettings.pipe(
        Effect.map(agentThreadsShareWorktrees),
        Effect.orElseSucceed(() => false),
      );
      if (!allowed) {
        return "putting a thread in another thread's checkout was turned off in Settings.";
      }
      if (checkout.threadId !== parent.id) {
        const owner = yield* readThreadWithHistory(checkout.threadId);
        if (owner !== undefined && childHasLiveWork(owner)) {
          return `'${owner.title}' is working in that checkout now. Start it again once that thread has finished.`;
        }
        if (owner !== undefined && (owner.move ?? null) !== null) {
          return `'${owner.title}' is moving to another computer, so its checkout here can't be shared.`;
        }
      }
      return null;
    });

  /** The parent and its request, while the request's child may still be set up here. */
  const readStarting = (parentId: ThreadId, requestId: ChildRequestId) =>
    Effect.gen(function* () {
      const parent = yield* readThread(parentId);
      const request = parent?.childRequests.open.find((entry) => entry.requestId === requestId);
      // A child on a linked computer is set up there (RemoteChildReactor).
      // A parent whose move stopped its agent starts nothing.
      return parent === undefined ||
        request === undefined ||
        request.status !== "starting" ||
        request.remote !== undefined ||
        familyWorkStopped(parent)
        ? undefined
        : { parent, request };
    });

  // One setup per request at a time: the same request seen twice (its event
  // replayed, a restart resuming it) never runs two. Likewise one pending
  // quiet check per request and one stop check per child, however many
  // session updates arrive meanwhile.
  const settingUp = new Set<ChildRequestId>();
  const quietChecks = new Set<ChildRequestId>();
  const stopChecks = new Set<ThreadId>();
  /**
   * What startup left open for threads whose cut turn may continue, by thread:
   * the requests on it, as they stood, and the reports it owed. Exactly these
   * are settled once the turn was dealt with (`cutTurnDealtWith`); a request
   * made since is not the restart's to end.
   */
  const leftForContinue = new Map<
    ThreadId,
    {
      readonly requests: Map<ChildRequestId, OrchestrationChildRequest["status"]>;
      readonly owedReports: OwedReportKey[];
      queuedReport?: MessageId;
    }
  >();
  // One in-flight refresh per provider instance so a batch of children waiting
  // on one timed-out or failed provider shares a single probe instead of
  // queueing N probes in a row. Detached so a timeout never interrupts an
  // agent's CLI mid sign-in renewal (freshProviderSnapshot).
  const providerRefreshes = new Map<
    ProviderInstanceId,
    Deferred.Deferred<ReadonlyArray<ServerProvider>>
  >();

  /**
   * Waits up to `wait` for an in-flight startup or settings probe to publish,
   * without starting a duplicate probe behind it. Uses `streamChanges` for an
   * immediate wakeup and polls as a backstop if the update landed before
   * subscription; the caller always re-reads `getProviders` afterward so an
   * older stream emission can never authorize a child.
   */
  const waitForPendingCheck = (
    instanceId: ProviderInstanceId,
    wait: Duration.Duration,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const fromStream = providerRegistry.streamChanges.pipe(
        Stream.filter((providers) => !isStillPending(providers, instanceId)),
        Stream.runHead,
        Effect.flatMap(Option.match({ onNone: () => Effect.never, onSome: () => Effect.void })),
      );
      const fromPoll = Effect.gen(function* () {
        while (true) {
          const current = yield* providerRegistry.getProviders;
          if (!isStillPending(current, instanceId)) {
            return;
          }
          yield* Effect.sleep(PENDING_CHECK_POLL_INTERVAL);
        }
      });
      yield* Effect.raceFirst(fromStream, fromPoll).pipe(Effect.timeoutOption(wait));
    });

  /** Runs at most one detached `refreshInstance` at a time per provider. */
  const refreshProviderOnce = (
    instanceId: ProviderInstanceId,
    wait: Duration.Duration,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      // Atomic lookup-or-insert (no yield between get and set) so concurrent
      // children never start two refreshes for the same provider.
      let inflight = providerRefreshes.get(instanceId);
      if (inflight === undefined) {
        const deferred = Deferred.makeUnsafe<ReadonlyArray<ServerProvider>>();
        providerRefreshes.set(instanceId, deferred);
        inflight = deferred;
        const clear = Effect.sync(() => {
          if (providerRefreshes.get(instanceId) === deferred) {
            providerRefreshes.delete(instanceId);
          }
        });
        yield* providerRegistry.refreshInstance(instanceId).pipe(
          Effect.exit,
          Effect.flatMap((exit) =>
            clear.pipe(
              Effect.andThen(
                Exit.isSuccess(exit)
                  ? Deferred.succeed(deferred, exit.value)
                  : Deferred.failCause(deferred, exit.cause),
              ),
            ),
          ),
          Effect.ensuring(clear),
          Effect.forkDetach,
        );
      }
      yield* Deferred.await(inflight).pipe(Effect.timeoutOption(wait));
    });

  /**
   * Set a child up: staged and resumable (ThreadBootstrap.startChild). Its
   * first turn's start marks the request running (the decider does that); a
   * child started on its own owes nothing, so its request ends there; a
   * failure goes back to the agent that asked.
   */
  const setUpChild = (parentId: ThreadId, requestId: ChildRequestId) =>
    Effect.gen(function* () {
      if (settingUp.has(requestId)) {
        return;
      }
      settingUp.add(requestId);
      yield* Effect.gen(function* () {
        let starting = yield* readStarting(parentId, requestId);
        if (starting === undefined) {
          return;
        }
        // Checked once, before the child exists: a setup resumed after its
        // start landed must not fail a thread that is already working. A
        // transient read failure bails out rather than treating an existing
        // child as new.
        const existingChild = yield* readThreadState(
          snapshots,
          starting.request.childThreadId,
        ).pipe(Effect.result);
        if (Result.isFailure(existingChild)) {
          return;
        }
        const isNew = Option.isNone(existingChild.success);
        const instanceId = starting.request.launch?.modelSelection.instanceId;
        let providers = yield* providerRegistry.getProviders;
        if (isNew && instanceId !== undefined && isUnchecked(providers, instanceId)) {
          const deadlineMs =
            (yield* Clock.currentTimeMillis) + Duration.toMillis(PROVIDER_CHECK_WAIT);
          const remainingWait = Effect.map(Clock.currentTimeMillis, (nowMs) =>
            Duration.millis(Math.max(0, deadlineMs - nowMs)),
          );
          if (isStillPending(providers, instanceId)) {
            yield* waitForPendingCheck(instanceId, yield* remainingWait);
            providers = yield* providerRegistry.getProviders;
            // The request may have been stopped while waiting for the startup probe.
            starting = yield* readStarting(parentId, requestId);
            if (starting === undefined) {
              return;
            }
          }
          // If the check is not pending (or the startup probe finished with a
          // timeout or unknown-auth failure), run one shared refresh within
          // the remaining wait budget.
          const wait = yield* remainingWait;
          if (
            Duration.toMillis(wait) > 0 &&
            !isStillPending(providers, instanceId) &&
            isUnchecked(providers, instanceId)
          ) {
            yield* refreshProviderOnce(instanceId, wait);
            providers = yield* providerRegistry.getProviders;
            // The request may have been stopped during the refresh.
            starting = yield* readStarting(parentId, requestId);
            if (starting === undefined) {
              return;
            }
          }
        }
        const { parent, request } = starting;
        const launch = request.launch;
        if (launch === undefined) {
          yield* settle(parent, request, {
            outcome: "failed",
            text: "A thread could not be started: its request was incomplete.",
            error: "The request had no launch details.",
          });
          return;
        }
        // Never more access than the parent has now, whatever it had when it
        // asked (an approval can come much later).
        const allowedLaunch = clampLaunchToCeiling(launch, parent);
        if (isNew) {
          // The agent was checked when it was asked for. Since then it may have
          // been signed out, or moved to a login that is billed per use.
          // A sign-in that still shows from before an unfinished check is not trusted.
          const agent = providers.find(
            (entry) => entry.instanceId === launch.modelSelection.instanceId,
          );
          const agentBlocked =
            agent !== undefined && hasUnfinishedCheck(agent)
              ? "its agent's sign-in could not be checked. Try again in a few minutes."
              : childModelRefusal({
                  selection: launch.modelSelection,
                  providers,
                  interactionMode: allowedLaunch.interactionMode,
                  // Only its provider: the asking agent's own model may be a
                  // custom one its provider doesn't list.
                  knownModel: false,
                });
          const blocked =
            agentBlocked ??
            (launch.checkout !== undefined
              ? yield* lentCheckoutBlock(parent, launch.checkout)
              : null);
          if (blocked !== null) {
            yield* settle(parent, request, {
              outcome: "failed",
              text: `Couldn't start '${launch.title}': ${blocked}`,
              error: blocked,
            });
            return;
          }
        }
        const exit = yield* Effect.exit(
          bootstrap.startChild({
            lineage: {
              kind: "local",
              parentThreadId: parent.id,
              parentTurnId: request.callerTurnId,
            },
            projectId: parent.projectId,
            requestId,
            childThreadId: request.childThreadId,
            childMessageId: request.childMessageId,
            launch: allowedLaunch,
            fromThread: { threadId: parent.id, requestId, kind: "request" },
            requestCeiling: narrowerModeCeiling(
              request.requestCeiling,
              effectiveRequestCeiling(parent),
            ),
            createdAt: request.createdAt,
          }),
        );
        const latest = yield* readThread(parentId);
        const open = latest?.childRequests.open.find((entry) => entry.requestId === requestId);
        if (latest === undefined || open === undefined) {
          return;
        }
        if (Exit.isFailure(exit)) {
          const failure = Cause.squash(exit.cause);
          const detail = failure instanceof Error ? failure.message : "Its setup failed.";
          yield* settle(latest, open, {
            outcome: "failed",
            text: `Couldn't start '${launch.title}': ${detail}`,
            error: detail,
          });
          return;
        }
        if (!launch.reportBack) {
          yield* settle(latest, open, { outcome: "answered" });
        }
      }).pipe(Effect.ensuring(Effect.sync(() => settingUp.delete(requestId))));
    });

  /**
   * A child's session changed. If it had gone quiet while its parent's answer
   * waited on its background work, the answer so far stands once it stays
   * quiet. If it stopped or failed with a request mid-answer and no turn end
   * settled it, it is settled from the stop.
   */
  const onChildSession = (childId: ThreadId) =>
    Effect.gen(function* () {
      const child = yield* readThread(childId);
      if (child === undefined || child.parentThreadId === null) {
        return;
      }
      const parent = yield* readThread(child.parentThreadId);
      const owed =
        parent?.childRequests.open.filter(
          (entry) => entry.childThreadId === childId && entry.remote === undefined,
        ) ?? [];
      if (parent === undefined || owed.length === 0) {
        return;
      }
      for (const request of owed) {
        if (isQuietCandidate(child, request) && !quietChecks.has(request.requestId)) {
          quietChecks.add(request.requestId);
          yield* Effect.sleep(QUIET_GRACE).pipe(
            Effect.andThen(settleIfStillQuiet(parent.id, childId, request.requestId)),
            Effect.ensuring(Effect.sync(() => quietChecks.delete(request.requestId))),
            Effect.forkDetach,
          );
        }
      }
      const status = child.session?.status;
      if ((status === "stopped" || status === "error") && !stopChecks.has(childId)) {
        stopChecks.add(childId);
        yield* Effect.sleep(STOP_GRACE).pipe(
          // An error whose turn hasn't ended yet: its end may still come,
          // with the reset time, up to the bound; then the error settles it.
          Effect.andThen(
            status === "error"
              ? readThread(childId).pipe(
                  Effect.flatMap((latest) =>
                    latest?.latestTurn?.state === "running"
                      ? Effect.sleep(Duration.subtract(LATE_TURN_END_GRACE, STOP_GRACE))
                      : Effect.void,
                  ),
                )
              : Effect.void,
          ),
          Effect.andThen(settleStoppedAnswers(parent.id, childId)),
          Effect.ensuring(Effect.sync(() => stopChecks.delete(childId))),
          Effect.forkDetach,
        );
      }
    });

  const childNeedsVerificationForTurn = (
    child: Pick<OrchestrationThread, "projectId" | "verification" | "interactionMode">,
    turnId: TurnId,
  ) =>
    Effect.gen(function* () {
      if (
        child.verification?.paused === true ||
        child.interactionMode === "plan" ||
        hasTerminalVerificationForTurn(child.verification, turnId)
      ) {
        return false;
      }
      const project = yield* snapshots.getProjectShellById(child.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      return project?.kind === "workspace" && verifyProjectScripts(project.scripts).length > 0;
    });

  const settleIfStillQuiet = (parentId: ThreadId, childId: ThreadId, requestId: ChildRequestId) =>
    Effect.gen(function* () {
      const [parent, child] = [yield* readThread(parentId), yield* readThreadWithHistory(childId)];
      const request = parent?.childRequests.open.find((entry) => entry.requestId === requestId);
      if (parent === undefined || child === undefined || request === undefined) {
        return;
      }
      if (!isQuietCandidate(child, request) || familyWorkStopped(parent)) {
        return;
      }
      if (
        request.candidateTurnId !== undefined &&
        Option.isSome(verificationReactorOption) &&
        (yield* childNeedsVerificationForTurn(child, request.candidateTurnId))
      ) {
        yield* verificationReactorOption.value.ensureTurnVerified(
          child.id,
          request.candidateTurnId,
        );
        return;
      }
      const delivery = childDeliveryForQuietCandidate(child, request);
      if (delivery !== null) {
        yield* dispatch(
          { ...delivery, threadId: parent.id, createdAt: yield* nowIso },
          "deliver a quiet child's answer",
        );
      }
    });

  const onChildVerificationSettled = (childId: ThreadId, settledTurnId: TurnId | null) =>
    Effect.gen(function* () {
      const parentId = (yield* readThread(childId))?.parentThreadId ?? null;
      if (parentId === null) {
        return;
      }
      const child = yield* readThreadWithHistory(childId);
      if (child === undefined) {
        return;
      }
      const parent = yield* readThread(parentId);
      if (parent !== undefined && !familyWorkStopped(parent)) {
        for (const request of parent.childRequests.open) {
          if (
            request.childThreadId !== child.id ||
            request.remote !== undefined ||
            request.status !== "awaiting_background"
          ) {
            continue;
          }
          if (!isQuietCandidate(child, request)) {
            continue;
          }
          const delivery = childDeliveryForQuietCandidate(child, request);
          if (delivery !== null) {
            yield* dispatch(
              { ...delivery, threadId: parent.id, createdAt: yield* nowIso },
              "deliver a child's verified answer",
            );
          }
        }
      }
      const targetTurnId = settledTurnId ?? child.latestTurn?.turnId ?? null;
      if (
        targetTurnId !== null &&
        child.latestTurn?.turnId === targetTurnId &&
        child.latestTurn.state === "completed" &&
        !childHasLiveWork(child) &&
        (child.childRequests.owedReports ?? []).length > 0
      ) {
        const delivery = childReportForTurnEnd({
          child,
          end: { turnId: targetTurnId, outcome: "completed" },
          pendingMessageId: null,
          holdForVerification: false,
        });
        if (delivery !== null) {
          yield* dispatch(
            { ...delivery, threadId: child.id, createdAt: yield* nowIso },
            "deliver a child's verified owed report",
          );
        }
      }
    });

  const reconcileAwaitingBackgroundRequest = (parentId: ThreadId, requestId: ChildRequestId) =>
    Effect.gen(function* () {
      const parent = yield* readThread(parentId);
      if (parent === undefined || familyWorkStopped(parent)) return;
      const request = parent.childRequests.open.find(
        (entry) =>
          entry.requestId === requestId &&
          entry.remote === undefined &&
          entry.status === "awaiting_background",
      );
      if (request === undefined) return;
      const child = yield* readThreadWithHistory(request.childThreadId);
      if (child === undefined || !isQuietCandidate(child, request)) return;
      if (
        request.candidateTurnId !== undefined &&
        Option.isSome(verificationReactorOption) &&
        child.verification?.paused !== true &&
        child.interactionMode !== "plan" &&
        !hasTerminalVerificationForTurn(child.verification, request.candidateTurnId)
      ) {
        const project = yield* snapshots.getProjectShellById(child.projectId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
        if (project?.kind === "workspace" && verifyProjectScripts(project.scripts).length > 0) {
          yield* verificationReactorOption.value.ensureTurnVerified(
            child.id,
            request.candidateTurnId,
          );
          return;
        }
      }
      const delivery = childDeliveryForQuietCandidate(child, request);
      if (delivery !== null) {
        yield* dispatch(
          { ...delivery, threadId: parent.id, createdAt: yield* nowIso },
          "deliver a child's verified answer after awaiting_background landed",
        );
      }
    });

  /**
   * A child's session stopped or errored with a request mid-answer and no
   * turn end settled it. Read as it is now, not as it was when the check was
   * set: an error followed by an exit is a stop. Stopped on purpose only when
   * a Stop named that request's own turn: a runtime that died, or the idle
   * reaper, is never the user's doing (rule 6), and an answer waiting on
   * background work whose runtime simply ended stands as it is (the quiet
   * check settles it answered).
   */
  const settleStoppedAnswers = (parentId: ThreadId, childId: ThreadId) =>
    Effect.gen(function* () {
      const [parent, child] = [yield* readThread(parentId), yield* readThreadWithHistory(childId)];
      if (parent === undefined || child === undefined) {
        return;
      }
      const status = child.session?.status;
      if (status !== "stopped" && status !== "error") {
        return;
      }
      const stopRequestedTurnId = child.session?.stopRequestedTurnId ?? null;
      const childTurns =
        stopRequestedTurnId === null
          ? []
          : yield* turns
              .listByThreadId({ threadId: child.id })
              .pipe(Effect.orElseSucceed(() => [] as const));
      // The turn the request recorded when it started (a retry or resend
      // overwrites it); a request from before that goes by its message's
      // newest turn.
      const requestTurnId = (request: OrchestrationChildRequest) =>
        request.status === "awaiting_background"
          ? (request.candidateTurnId ?? null)
          : (request.answeringTurnId ??
            newestTurnFor(childTurns, request.childMessageId)?.turnId ??
            null);
      for (const request of parent.childRequests.open) {
        if (
          request.childThreadId !== childId ||
          (request.status !== "running" && request.status !== "awaiting_background") ||
          // Waiting to continue at a usage limit's reset: the continue answers it.
          isHeldByContinueAtReset(child, request) ||
          // Waiting for its cut turn to continue (cutTurnDealtWith).
          leftForContinue.get(childId)?.requests.has(request.requestId) === true
        ) {
          continue;
        }
        const stoppedByStop =
          stopRequestedTurnId !== null && requestTurnId(request) === stopRequestedTurnId;
        if (request.status === "awaiting_background" && status === "stopped" && !stoppedByStop) {
          continue;
        }
        yield* settle(
          parent,
          request,
          status === "stopped"
            ? stoppedByStop
              ? {
                  outcome: "stopped",
                  text: `The user stopped '${child.title}' before it finished.`,
                }
              : {
                  outcome: "failed",
                  text: stoppedBeforeFinishedText(child.title, "its session ended"),
                  error: "Its session ended before it finished.",
                }
            : {
                outcome: "failed",
                text: `'${child.title}' failed: ${child.session?.lastError ?? "its session ended with an error."}`,
                error: child.session?.lastError ?? "Its session ended with an error.",
              },
        );
      }
    });

  const parentsWithOpenRequests = snapshots
    .listThreadShells({ with: "openChildRequests", order: "snapshot" })
    .pipe(Effect.orElseSucceed(() => [] as const));

  /** Approvals waiting for the user are taken back when the setting goes off. */
  const cancelAwaitingApprovals = Effect.gen(function* () {
    const parents = yield* parentsWithOpenRequests;
    for (const summary of parents) {
      if (!summary.pendingChildApproval) continue;
      const parent = yield* readThread(summary.id);
      for (const request of parent?.childRequests.open ?? []) {
        if (parent === undefined || request.status !== "awaiting_user") continue;
        yield* settle(parent, request, {
          outcome: "cancelled",
          note: `Starting threads was turned off in Settings, so '${request.launch?.title ?? "a thread"}' was not started.`,
        });
      }
    }
  });

  /**
   * A request the restart ended: its finished answer, or that the restart
   * interrupted it. Its message still queued in the child is taken back, so
   * nothing runs with no one to read it.
   */
  const settleRequestAfterRestart = (
    parentId: ThreadId,
    child: OrchestrationThread,
    request: OrchestrationChildRequest,
    finishedTurnId: TurnId | null,
  ) =>
    Effect.gen(function* () {
      const delivery = childDeliveryAfterRestart(child, request, finishedTurnId);
      yield* dispatch(
        { ...delivery, threadId: parentId, createdAt: yield* nowIso },
        "settle a child request after a restart",
      );
      if (
        (child.queuedFollowUps ?? []).some((queued) => queued.messageId === request.childMessageId)
      ) {
        yield* dispatch(
          {
            type: "thread.follow-up.unqueue",
            commandId: CommandId.make(`server:child-request:${request.requestId}:restart-unqueue`),
            threadId: child.id,
            messageId: request.childMessageId,
            createdAt: yield* nowIso,
          },
          "take back a child's queued request after a restart",
        );
      }
    });

  /**
   * Whatever the previous process left open. A setup that had not reached
   * the child's first turn resumes (every stage is idempotent); an answer that
   * finished durably is delivered; one whose turn may still continue is left
   * for it (`leftForContinue`); anything else was cut off and is reported as
   * interrupted, so the agent that asked can send the child a message to
   * continue.
   */
  const settleFromPreviousProcess = Effect.gen(function* () {
    const parents = yield* parentsWithOpenRequests;
    const mode = agentThreadsMode(
      yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => undefined)),
    );
    for (const summary of parents) {
      if (summary.awaitedChildThreadCount === 0 && !summary.pendingChildApproval) continue;
      const parent = yield* readThread(summary.id);
      // A parent whose move stopped its agent is left as it is (familyWorkStopped).
      if (parent === undefined || familyWorkStopped(parent)) continue;
      for (const request of parent.childRequests.open) {
        if (request.status === "awaiting_user") {
          if (mode === "off") {
            yield* settle(parent, request, {
              outcome: "cancelled",
              note: `Starting threads was turned off in Settings, so '${request.launch?.title ?? "a thread"}' was not started.`,
            });
          }
          continue;
        }
        // Requests to linked computers are RemoteChildReactor's: their child
        // isn't here, and a missing local child means nothing for them.
        if (request.remote !== undefined) {
          continue;
        }
        if (request.status === "starting") {
          yield* setUpChild(parent.id, request.requestId).pipe(Effect.forkDetach);
          continue;
        }
        const child = yield* readThreadWithHistory(request.childThreadId);
        if (child === undefined) {
          yield* settle(parent, request, {
            outcome: "cancelled",
            note: "A thread you started is gone, so its answer won't come back.",
          });
          continue;
        }
        // Still waiting to continue at a usage limit's reset (the wait is
        // kept across a restart): the continue answers it.
        if (isHeldByContinueAtReset(child, request)) {
          continue;
        }
        const childTurns = yield* turns
          .listByThreadId({ threadId: child.id })
          .pipe(Effect.orElseSucceed(() => [] as const));
        const finishedTurnId = finishedTurnAfterRestart(childTurns, request);
        const left = leftForContinue.get(child.id);
        if (
          left !== undefined &&
          finishedTurnId === null &&
          (request.status === "running" || request.status === "queued")
        ) {
          left.requests.set(request.requestId, request.status);
          continue;
        }
        yield* settleRequestAfterRestart(parent.id, child, request, finishedTurnId);
      }
    }
  });

  /**
   * Reports the previous process owed and never settled (rule 14): every
   * entry on every child's owed list made before this process started. A
   * turn that completed is delivered, one that failed delivers its failure,
   * and one the restart cut off, or that never started, says so, unless its
   * turn may still continue (`leftForContinue`). Turns from before the owed
   * list existed have no entry and send nothing.
   */
  const settleOwedReportsFromPreviousProcess = (startedAt: string) =>
    Effect.gen(function* () {
      // Reading every child's history here can load gigabytes on a restart.
      const childIds = yield* threads
        .listChildIdsWithOwedReports()
        .pipe(Effect.orElseSucceed(() => [] as const));
      for (const childId of childIds) {
        const child = yield* readThreadWithHistory(childId);
        if (child === undefined || child.parentThreadId === null || !child.attachedToParent)
          continue;
        const owed = (child.childRequests.owedReports ?? []).filter(
          (entry) => entry.createdAt < startedAt,
        );
        if (owed.length === 0) continue;
        const parent = yield* readThread(child.parentThreadId);
        // A parent whose move stopped its family's work is left as it is.
        if (parent !== undefined && familyWorkStopped(parent)) continue;
        const childTurns = yield* turns
          .listByThreadId({ threadId: child.id })
          .pipe(Effect.orElseSucceed(() => [] as const));
        for (const entry of owed) {
          // An entry is settled against the turn that claimed it, by id; one
          // no turn claimed never started and goes with nothing said.
          const turn =
            "turnId" in entry
              ? childTurns.find((candidate) => candidate.turnId === entry.turnId)
              : undefined;
          const left = leftForContinue.get(child.id);
          if (left !== undefined && turn?.state !== "completed" && turn?.state !== "error") {
            left.owedReports.push(owedReportKeyOf(entry));
            continue;
          }
          const delivery = childReportAfterRestart(child, entry, turn);
          yield* dispatch(
            { ...delivery, threadId: child.id, createdAt: yield* nowIso },
            "settle a child's owed report after a restart",
          );
        }
      }
    });

  /**
   * Reports the previous process queued for a parent but never sent: the
   * normal queue only sends when a turn ends, and there is no turn after a
   * restart. Read before anything is settled, since a report settling writes
   * now goes out the normal way. Skipped when the user's own queued messages
   * come first (those wait for the user, as they always have).
   */
  const reportsQueuedBeforeRestart = Effect.gen(function* () {
    const threadsWithQueue = yield* snapshots
      .listThreadShells({ with: "queuedFollowUps", order: "snapshot" })
      .pipe(Effect.orElseSucceed(() => [] as const));
    return threadsWithQueue.flatMap((summary) => {
      const queued = summary.queuedFollowUps ?? [];
      // The first in line: one put back after its start died is at the front.
      const report = queued.find((entry) => entry.fromThread?.kind === "report");
      const status = summary.session?.status;
      return report === undefined ||
        familyWorkStopped(summary) ||
        queued.some((entry) => !isAgentOrigin(entry)) ||
        status === "running" ||
        status === "starting"
        ? []
        : [{ threadId: summary.id, messageId: report.messageId }];
    });
  });

  /** Sent through the same send that drops a report cancelled meanwhile. */
  const sendReportsQueuedBeforeRestart = (
    reports: ReadonlyArray<{ readonly threadId: ThreadId; readonly messageId: MessageId }>,
  ) =>
    Effect.forEach(
      reports,
      (report) =>
        Effect.gen(function* () {
          // A thread whose own cut turn may continue finishes that first; the
          // report goes out when it ends, like any other.
          const left = leftForContinue.get(report.threadId);
          if (left !== undefined) {
            left.queuedReport = report.messageId;
            return;
          }
          // Its own id each startup: a send an earlier startup tried, whose
          // start then died and was put back, must not replay that receipt.
          const createdAt = yield* nowIso;
          yield* dispatch(
            {
              type: "thread.follow-up.send-queued",
              commandId: CommandId.make(
                `server:child-report-after-restart:${report.messageId}:${createdAt}`,
              ),
              threadId: report.threadId,
              messageId: report.messageId,
              createdAt,
            },
            "send a report queued before a restart",
          );
        }),
      { discard: true },
    );

  const cutTurnDealtWith: ChildThreadReactorShape["cutTurnDealtWith"] = ({
    threadId,
    continuedWith,
  }) =>
    Effect.gen(function* () {
      const left = leftForContinue.get(threadId);
      leftForContinue.delete(threadId);
      const child = left === undefined ? undefined : yield* readThreadWithHistory(threadId);
      if (left === undefined || child === undefined) return;
      // Its queue goes on by itself once the turn it runs now has ended.
      const working =
        continuedWith !== null ||
        child.session?.status === "starting" ||
        child.session?.status === "running";
      const parent =
        child.parentThreadId === null ? undefined : yield* readThread(child.parentThreadId);
      if (parent !== undefined && !familyWorkStopped(parent)) {
        for (const request of parent.childRequests.open) {
          const before = left.requests.get(request.requestId);
          if (before === undefined || request.childThreadId !== threadId) continue;
          const answeredNow =
            // The continue answers it, or its own message was sent again.
            (working &&
              request.childMessageId === (continuedWith ?? failedTurnMessage(child)?.id)) ||
            // Still in line, or its turn came since.
            (working && before === "queued");
          if (answeredNow) continue;
          yield* settleRequestAfterRestart(parent.id, child, request, null);
        }
        const childTurns =
          left.owedReports.length === 0
            ? []
            : yield* turns
                .listByThreadId({ threadId })
                .pipe(Effect.orElseSucceed(() => [] as const));
        for (const entry of child.childRequests.owedReports ?? []) {
          if (!left.owedReports.some((key) => isOwedReport(entry, key))) continue;
          const turn =
            "turnId" in entry
              ? childTurns.find((candidate) => candidate.turnId === entry.turnId)
              : undefined;
          yield* dispatch(
            {
              ...childReportAfterRestart(child, entry, turn),
              threadId,
              createdAt: yield* nowIso,
            },
            "settle a child's owed report after a restart",
          );
        }
      }
      if (left.queuedReport !== undefined && !working) {
        const messageId = left.queuedReport;
        yield* sendReportsQueuedBeforeRestart(
          (yield* reportsQueuedBeforeRestart).filter(
            (report) => report.threadId === threadId && report.messageId === messageId,
          ),
        );
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("child thread reactor could not settle what a cut turn left open", {
          threadId,
          cause: Cause.pretty(cause),
        }),
      ),
    );

  const processEvent = (event: ReactorEvent) =>
    Effect.gen(function* () {
      if (event.type === "thread.session-set") {
        yield* onChildSession(event.payload.threadId);
        return;
      }
      if (event.type === "thread.verification-finished") {
        if (!event.payload.willRetry) {
          yield* onChildVerificationSettled(event.payload.threadId, event.payload.turnId);
        }
        return;
      }
      if (event.type === "thread.verification-skipped") {
        yield* onChildVerificationSettled(event.payload.threadId, event.payload.run.turnId);
        return;
      }
      if (event.type === "thread.verification-cancelled") {
        yield* onChildVerificationSettled(event.payload.threadId, null);
        return;
      }
      if (event.type === "thread.verification-retry-failed") {
        yield* onChildVerificationSettled(event.payload.threadId, event.payload.turnId);
        return;
      }
      if (
        event.type === "thread.child-request-updated" &&
        event.payload.status === "awaiting_background"
      ) {
        yield* reconcileAwaitingBackgroundRequest(event.payload.threadId, event.payload.requestId);
        return;
      }
      const startsNow =
        event.type === "thread.child-request-submitted"
          ? event.payload.request.status === "starting"
            ? event.payload.request.requestId
            : undefined
          : event.payload.status === "starting"
            ? event.payload.requestId
            : undefined;
      if (startsNow !== undefined) {
        yield* setUpChild(event.payload.threadId, startsNow).pipe(Effect.forkDetach);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("child thread reactor failed to process an event", {
              eventType: event.type,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  const worker = yield* makeDrainableWorker(processEvent);

  const start: ChildThreadReactorShape["start"] = Effect.fn("start")(function* (options) {
    for (const threadId of options?.cutByRestart ?? []) {
      leftForContinue.set(threadId, { requests: new Map(), owedReports: [] });
    }
    // Subscribed before the previous process's requests are settled, so the
    // events that settling writes are seen here too.
    const events = yield* engine.subscribeDomainEvents;
    const startedAt = yield* nowIso;
    const queuedBeforeRestart = yield* reportsQueuedBeforeRestart;
    yield* settleFromPreviousProcess.pipe(
      Effect.andThen(settleOwedReportsFromPreviousProcess(startedAt)),
      Effect.andThen(sendReportsQueuedBeforeRestart(queuedBeforeRestart)),
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "child thread reactor could not settle requests from the previous process",
          {
            cause: Cause.pretty(cause),
          },
        ),
      ),
    );
    yield* Effect.forkScoped(
      Stream.runForEach(events, (event) =>
        event.type === "thread.child-request-submitted" ||
        event.type === "thread.child-request-updated" ||
        event.type === "thread.session-set" ||
        event.type === "thread.verification-finished" ||
        event.type === "thread.verification-skipped" ||
        event.type === "thread.verification-cancelled" ||
        event.type === "thread.verification-retry-failed"
          ? worker.enqueue(event)
          : Effect.void,
      ),
    );
    yield* Effect.forkScoped(
      Stream.runForEach(
        settingsService.streamChanges.pipe(
          Stream.map(agentThreadsMode),
          Stream.changes,
          Stream.filter((mode) => mode === "off"),
        ),
        () =>
          cancelAwaitingApprovals.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("child thread reactor could not take back approvals", {
                cause: Cause.pretty(cause),
              }),
            ),
          ),
      ),
    );
  });

  return { start, cutTurnDealtWith, drain: worker.drain } satisfies ChildThreadReactorShape;
});

export const ChildThreadReactorLive = Layer.effect(ChildThreadReactor, makeChildThreadReactor).pipe(
  Layer.provide(ProjectionThreadRepositoryLive),
  Layer.provide(ProjectionTurnRepositoryLive),
);
