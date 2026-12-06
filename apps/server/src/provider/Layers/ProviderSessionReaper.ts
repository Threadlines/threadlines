import { randomUUID } from "node:crypto";

import {
  CommandId,
  EventId,
  type OrchestrationCheckBack,
  type OrchestrationSession,
  type OrchestrationThreadShell,
  type ProviderSession,
  type ThreadId,
  type ThreadParticipantId,
} from "@threadlines/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import {
  markCheckBacksDormant,
  runtimeCheckBackOwed,
  sameCheckBacks,
} from "@threadlines/shared/checkBacks";
import { hasLiveSideTurn } from "@threadlines/shared/sideTurns";
import {
  parseParticipantSessionKey,
  parseSessionKey,
  sessionKeyThreadId,
  sessionSlotParticipantId,
} from "@threadlines/shared/threadParticipants";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { pauseActiveThreadGoalForStop } from "../../orchestration/threadGoalLifecycle.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBindingWithMetadata,
} from "../Services/ProviderSessionDirectory.ts";
import {
  ProviderSessionReaper,
  type ProviderSessionReaperShape,
} from "../Services/ProviderSessionReaper.ts";
import { ProviderService } from "../Services/ProviderService.ts";

const DEFAULT_INACTIVITY_THRESHOLD_MS = 30 * 60 * 1000;
const DEFAULT_RESUMABLE_INACTIVITY_THRESHOLD_MS = 5 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 1000;
const DEFAULT_MAX_IDLE_RESUMABLE_SESSIONS = 5;
const DEFAULT_LRU_STARTUP_GRACE_MS = 30 * 1000;
const DEFAULT_BACKGROUND_TASK_GRACE_MS = 4 * 60 * 60 * 1000;

const hasPayloadFlag = (
  runtimePayload: ProviderRuntimeBindingWithMetadata["runtimePayload"],
  key: "earlyUnused" | "historyOwed",
): boolean =>
  runtimePayload !== null &&
  typeof runtimePayload === "object" &&
  !Array.isArray(runtimePayload) &&
  key in runtimePayload &&
  (runtimePayload as Readonly<Record<string, unknown>>)[key] === true;

const hasNonEmptyResumeCursor = (cursor: unknown): boolean => {
  if (cursor === null || cursor === undefined) {
    return false;
  }
  if (typeof cursor === "string") {
    return cursor.trim().length > 0;
  }
  if (typeof cursor === "object") {
    return Object.keys(cursor).length > 0;
  }
  return true;
};

const isResumableIdleBinding = (
  binding: ProviderRuntimeBindingWithMetadata,
  liveSession: ProviderSession | undefined,
): boolean => {
  if (parseSessionKey(binding.threadId).kind === "side") {
    return false;
  }
  if (
    hasPayloadFlag(binding.runtimePayload, "earlyUnused") ||
    hasPayloadFlag(binding.runtimePayload, "historyOwed")
  ) {
    return false;
  }
  if (liveSession?.sessionPersistenceDisabled === true || liveSession?.resumeFailed === true) {
    return false;
  }
  return hasNonEmptyResumeCursor(binding.resumeCursor ?? liveSession?.resumeCursor);
};

/**
 * Checks active goal ownership against the unmasked thread shell so non-slot
 * room bindings do not misattribute a legacy goal whose owner falls back to
 * the session slot holder.
 */
const ownsActiveGoal = (
  binding: ProviderRuntimeBindingWithMetadata,
  rawThread: OrchestrationThreadShell | undefined,
): boolean => {
  if (rawThread?.goal?.status !== "active") {
    return false;
  }
  const target = parseParticipantSessionKey(binding.threadId);
  const ownerParticipantId =
    rawThread.goal.participantId !== undefined
      ? rawThread.goal.participantId
      : sessionSlotParticipantId(rawThread.session ?? null);
  if (ownerParticipantId !== target.participantId) {
    return false;
  }
  if (
    ownerParticipantId === sessionSlotParticipantId(rawThread.session ?? null) &&
    rawThread.session?.status === "stopped"
  ) {
    return false;
  }
  return true;
};

const hasBlockingThreadInteraction = (rawThread: OrchestrationThreadShell | undefined): boolean => {
  if (rawThread === undefined) {
    return false;
  }
  return (
    rawThread.hasPendingApprovals ||
    rawThread.hasPendingUserInput ||
    rawThread.hasBlockingUserInput === true ||
    rawThread.pendingChildApproval ||
    rawThread.pendingSettingsChange ||
    rawThread.pendingSecretRequest ||
    rawThread.voiceActive === true ||
    hasLiveSideTurn(rawThread)
  );
};

/** The check-backs an agent's runtime keeps alive: ones that die with it. */
const runtimeCheckBacks = (
  thread: { readonly checkBacks?: ReadonlyArray<OrchestrationCheckBack> | undefined } | undefined,
  participantId: ThreadParticipantId | null,
) =>
  (thread?.checkBacks ?? []).filter(
    (checkBack) => checkBack.participantId === participantId && !checkBack.durable,
  );

/** Whether an idle runtime still owes a check-back, so reaping it would
 *  cancel a promise the agent made. */
const holdsForCheckBack = (
  checkBacks: ReadonlyArray<OrchestrationCheckBack>,
  nowMs: number,
  idleDurationMs: number,
) => checkBacks.some((checkBack) => runtimeCheckBackOwed(checkBack, nowMs, idleDurationMs));

type ThreadShellWithSession = {
  readonly session?: OrchestrationSession | null;
  readonly checkBacks?: ReadonlyArray<OrchestrationCheckBack> | undefined;
};

type StopProjectionReason =
  | "inactivity_threshold"
  | "resumable_inactivity_threshold"
  | "idle_lru_cap"
  | "startup_binding_stopped"
  | "startup_orphaned";

const shouldClearProjectedSessionOnStartup = (session: OrchestrationSession) =>
  session.status === "starting" || session.status === "running";

const isSamePreStopSession = (
  beforeSession: OrchestrationSession | null,
  afterSession: OrchestrationSession,
): boolean => {
  if (beforeSession === null || beforeSession.status === "stopped") {
    return false;
  }
  if (afterSession.activeTurnId !== null && beforeSession.activeTurnId === null) {
    return false;
  }
  return (
    afterSession.status === beforeSession.status &&
    afterSession.updatedAt === beforeSession.updatedAt &&
    afterSession.providerName === beforeSession.providerName &&
    afterSession.providerInstanceId === beforeSession.providerInstanceId &&
    (afterSession.participantId ?? null) === (beforeSession.participantId ?? null)
  );
};

const buildStoppedProjectionSession = (input: {
  readonly binding: ProviderRuntimeBindingWithMetadata;
  readonly thread: ThreadShellWithSession | undefined;
  readonly nowIso: string;
}): OrchestrationSession => {
  const session = input.thread?.session ?? null;
  const participantId = parseParticipantSessionKey(input.binding.threadId).participantId;
  return {
    threadId: sessionKeyThreadId(input.binding.threadId),
    status: "stopped",
    providerName: session?.providerName ?? input.binding.provider,
    ...(session?.providerInstanceId !== undefined
      ? { providerInstanceId: session.providerInstanceId }
      : input.binding.providerInstanceId !== undefined
        ? { providerInstanceId: input.binding.providerInstanceId }
        : {}),
    ...(session?.providerSessionId !== undefined
      ? { providerSessionId: session.providerSessionId }
      : {}),
    ...(session?.providerThreadId !== undefined
      ? { providerThreadId: session.providerThreadId }
      : {}),
    participantId,
    runtimeMode: session?.runtimeMode ?? input.binding.runtimeMode ?? "full-access",
    activeTurnId: null,
    lastError: session?.lastError ?? null,
    updatedAt: input.nowIso,
  };
};

export interface ProviderSessionReaperLiveOptions {
  readonly inactivityThresholdMs?: number;
  readonly resumableInactivityThresholdMs?: number;
  readonly sweepIntervalMs?: number;
  readonly backgroundTaskGraceMs?: number;
  readonly maxIdleResumableSessions?: number | null;
  readonly lruStartupGraceMs?: number;
}

const makeProviderSessionReaper = (options?: ProviderSessionReaperLiveOptions) =>
  Effect.gen(function* () {
    const providerService = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;

    const inactivityThresholdMs = Math.max(
      1,
      options?.inactivityThresholdMs ?? DEFAULT_INACTIVITY_THRESHOLD_MS,
    );
    const resumableInactivityThresholdMs = Math.max(
      1,
      Math.min(
        inactivityThresholdMs,
        options?.resumableInactivityThresholdMs ?? DEFAULT_RESUMABLE_INACTIVITY_THRESHOLD_MS,
      ),
    );
    const sweepIntervalMs = Math.max(1, options?.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
    // Below the inactivity threshold the grace would never apply; clamp so a
    // misconfigured cap degrades to "no extra grace" instead of surprising.
    const backgroundTaskGraceMs = Math.max(
      inactivityThresholdMs,
      options?.backgroundTaskGraceMs ?? DEFAULT_BACKGROUND_TASK_GRACE_MS,
    );
    const maxIdleResumableSessions =
      options?.maxIdleResumableSessions === null
        ? null
        : Math.max(
            0,
            Math.floor(options?.maxIdleResumableSessions ?? DEFAULT_MAX_IDLE_RESUMABLE_SESSIONS),
          );
    const lruStartupGraceMs = Math.max(
      0,
      options?.lruStartupGraceMs ?? DEFAULT_LRU_STARTUP_GRACE_MS,
    );

    const focusedAtByThreadId = new Map<ThreadId, number>();
    let mostRecentlyFocusedThreadId: ThreadId | null = null;

    const noteThreadFocused: NonNullable<ProviderSessionReaperShape["noteThreadFocused"]> = (
      threadId,
    ) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const baseThreadId = sessionKeyThreadId(threadId);
        focusedAtByThreadId.set(baseThreadId, now);
        mostRecentlyFocusedThreadId = baseThreadId;
      });

    const listProviderSessions = providerService
      .listSessions()
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider.session.reaper.list-sessions-failed", { cause }).pipe(
            Effect.as(null),
          ),
        ),
      );

    // Any live session, regardless of activity. Used by startup reconciliation
    // to decide whether a projected session still has a runtime behind it.
    const toLiveProviderThreadIds = (sessions: ReadonlyArray<{ threadId: ThreadId }> | null) =>
      sessions === null ? null : new Set(sessions.map((session) => session.threadId));

    // Only sessions doing work right now. Idle `ready` (and dead `error`/
    // `closed`) sessions must NOT exempt a thread from the inactivity sweep —
    // that would keep one provider subprocess alive per opened thread forever.
    const toBusyProviderThreadIds = (
      sessions: ReadonlyArray<{
        readonly threadId: ThreadId;
        readonly status: string;
        readonly activeTurnId?: unknown;
      }> | null,
    ) =>
      sessions === null
        ? null
        : new Set(
            sessions
              .filter(
                (session) =>
                  session.status === "connecting" ||
                  session.status === "running" ||
                  session.activeTurnId !== undefined,
              )
              .map((session) => session.threadId),
          );

    // A room's agents each have a binding under their own session key, and the
    // thread's projected session belongs to only one of them: the slot holder.
    // `scopedThread` masks `session` for non-slot bindings so reaping or
    // reconciling an idle agent never touches the working agent's state, while
    // `rawThread` preserves unmasked room metadata (goals, pending prompts).
    const resolveBindingThreadState = (binding: ProviderRuntimeBindingWithMetadata) =>
      Effect.gen(function* () {
        const target = parseParticipantSessionKey(binding.threadId);
        const rawThread = yield* projectionSnapshotQuery
          .getThreadShellById(target.threadId)
          .pipe(Effect.map(Option.getOrUndefined));
        if (rawThread === undefined) {
          return {
            rawThread: undefined,
            scopedThread: undefined,
            holdsSessionSlot: false,
          } as const;
        }
        const holdsSessionSlot =
          sessionSlotParticipantId(rawThread.session ?? null) === target.participantId;
        return {
          rawThread,
          scopedThread: holdsSessionSlot ? rawThread : { ...rawThread, session: null },
          holdsSessionSlot,
        } as const;
      });

    const resolveBindingThread = (binding: ProviderRuntimeBindingWithMetadata) =>
      resolveBindingThreadState(binding).pipe(Effect.map((state) => state.scopedThread));

    const markReapedCheckBacksDormant = (input: {
      readonly binding: ProviderRuntimeBindingWithMetadata;
      readonly thread: ThreadShellWithSession | undefined;
      readonly nowIso: string;
    }) =>
      Effect.gen(function* () {
        // The runtime has ended: mark any check-backs still listed for this
        // agent dormant (dropping session-only ones, keeping saved jobs dormant).
        const participantId = parseParticipantSessionKey(input.binding.threadId).participantId;
        const currentCheckBacks = (input.thread?.checkBacks ?? []).filter(
          (checkBack) => checkBack.participantId === participantId,
        );
        if (currentCheckBacks.length === 0) {
          return;
        }
        const dormant = markCheckBacksDormant(input.thread?.checkBacks ?? [], participantId);
        if (sameCheckBacks(currentCheckBacks, dormant)) {
          return;
        }
        yield* orchestrationEngine
          .dispatch({
            type: "thread.check-backs.set",
            commandId: CommandId.make(
              `provider-session-reaper:check-backs-dormant:${input.binding.threadId}:${randomUUID()}`,
            ),
            threadId: sessionKeyThreadId(input.binding.threadId),
            participantId,
            checkBacks: dormant,
            createdAt: input.nowIso,
          })
          .pipe(Effect.asVoid, Effect.ignoreCause({ log: true }));
      });

    const dispatchStoppedProjection = (input: {
      readonly binding: ProviderRuntimeBindingWithMetadata;
      readonly thread: ThreadShellWithSession | undefined;
      readonly nowIso: string;
      readonly reason: StopProjectionReason;
    }) =>
      Effect.gen(function* () {
        const session = input.thread?.session ?? null;
        if (!session || session.status === "stopped") {
          return false;
        }

        const updated = yield* orchestrationEngine
          .dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(
              `provider-session-reaper:${input.reason}:${input.binding.threadId}:${randomUUID()}`,
            ),
            threadId: sessionKeyThreadId(input.binding.threadId),
            session: buildStoppedProjectionSession(input),
            requireCurrentSession: true,
            createdAt: input.nowIso,
          })
          .pipe(
            Effect.as(true),
            Effect.catchTag("OrchestrationCommandInvariantError", (error) =>
              Effect.logDebug("provider.session.reaper.skipped-stale-session-projection", {
                threadId: input.binding.threadId,
                reason: input.reason,
                detail: error.detail,
              }).pipe(Effect.as(false)),
            ),
          );
        yield* markReapedCheckBacksDormant(input);
        return updated;
      });

    /**
     * An agent's check-backs whose runtime is gone (the server stopped with
     * it) can't fire: they are cleared with a note in the chat. Durable ones
     * outlive the runtime and stay listed as dormant until the next run.
     */
    const dropOrphanedCheckBacks = (input: {
      readonly binding: ProviderRuntimeBindingWithMetadata;
      readonly thread: NonNullable<Effect.Success<ReturnType<typeof resolveBindingThread>>>;
      readonly nowIso: string;
    }) =>
      Effect.gen(function* () {
        const participantId = parseParticipantSessionKey(input.binding.threadId).participantId;
        const lost = runtimeCheckBacks(input.thread, participantId);
        const current = (input.thread.checkBacks ?? []).filter(
          (checkBack) => checkBack.participantId === participantId,
        );
        const dormant = markCheckBacksDormant(input.thread.checkBacks ?? [], participantId);
        if (lost.length === 0 && sameCheckBacks(current, dormant)) return;
        const threadId = sessionKeyThreadId(input.binding.threadId);
        yield* orchestrationEngine.dispatch({
          type: "thread.check-backs.set",
          commandId: CommandId.make(
            `provider-session-reaper:check-backs:${input.binding.threadId}:${randomUUID()}`,
          ),
          threadId,
          participantId,
          checkBacks: dormant,
          createdAt: input.nowIso,
        });
        for (const checkBack of lost) {
          yield* orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(
              `provider-session-reaper:check-back-ended:${input.binding.threadId}:${randomUUID()}`,
            ),
            threadId,
            activity: {
              id: EventId.make(randomUUID()),
              tone: "info",
              kind: "check-back.ended",
              summary: "Check-back cancelled",
              payload: {
                scheduledFor: checkBack.scheduledFor,
                recurring: checkBack.recurring,
                ...(checkBack.description ? { description: checkBack.description } : {}),
              },
              turnId: null,
              participantId,
              createdAt: input.nowIso,
            },
            createdAt: input.nowIso,
          });
        }
      }).pipe(Effect.ignoreCause({ log: true }));

    const listStartupBindings = Effect.gen(function* () {
      if (
        !directory.listActiveBindings ||
        !directory.listThreadIdsForThread ||
        !directory.getBindingsByThreadIds ||
        !projectionSnapshotQuery.listThreadIdsNeedingStartupReconciliation
      ) {
        return yield* directory.listBindings();
      }
      const [activeBindings, candidateBaseThreadIds] = yield* Effect.all(
        [
          directory.listActiveBindings(),
          projectionSnapshotQuery.listThreadIdsNeedingStartupReconciliation(),
        ],
        { concurrency: "unbounded" },
      );
      if (candidateBaseThreadIds.length === 0) {
        return activeBindings;
      }
      const seenKeys = new Set<ThreadId>(activeBindings.map((binding) => binding.threadId));
      const candidateKeyLists = yield* Effect.forEach(
        candidateBaseThreadIds,
        (threadId) => directory.listThreadIdsForThread!(threadId),
        { concurrency: 16 },
      );
      const missingKeys: ThreadId[] = [];
      for (const keys of candidateKeyLists) {
        for (const key of keys) {
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            missingKeys.push(key);
          }
        }
      }
      if (missingKeys.length === 0) {
        return activeBindings;
      }
      const extraBindings = yield* directory.getBindingsByThreadIds(missingKeys);
      return [...activeBindings, ...extraBindings];
    });

    const reconcileStartup = Effect.gen(function* () {
      const bindings = yield* listStartupBindings;
      const activeProviderThreadIds = toLiveProviderThreadIds(yield* listProviderSessions);
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      let reconciledCount = 0;
      let orphanedCount = 0;

      for (const binding of bindings) {
        const thread = yield* resolveBindingThread(binding);
        if (
          thread !== undefined &&
          activeProviderThreadIds !== null &&
          !activeProviderThreadIds.has(binding.threadId)
        ) {
          yield* dropOrphanedCheckBacks({ binding, thread, nowIso });
        }
        const session = thread?.session ?? null;
        if (!session || session.status === "stopped") {
          continue;
        }

        if (binding.status === "stopped") {
          const reconciled = yield* dispatchStoppedProjection({
            binding,
            thread,
            nowIso,
            reason: "startup_binding_stopped",
          });
          if (reconciled) {
            reconciledCount += 1;
          }
          continue;
        }

        if (!shouldClearProjectedSessionOnStartup(session)) {
          continue;
        }
        if (activeProviderThreadIds === null || activeProviderThreadIds.has(binding.threadId)) {
          continue;
        }

        const stopped = yield* (
          providerService.stopIdleSession !== undefined
            ? providerService.stopIdleSession({
                threadId: binding.threadId,
                expectNoLiveSession: true,
              })
            : providerService.stopSession({ threadId: binding.threadId }).pipe(Effect.as(true))
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("provider.session.reaper.startup-stop-failed", {
              threadId: binding.threadId,
              provider: binding.provider,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
        if (!stopped) {
          continue;
        }

        const reconciled = yield* dispatchStoppedProjection({
          binding,
          thread,
          nowIso,
          reason: "startup_orphaned",
        });
        if (reconciled) {
          reconciledCount += 1;
        }
        orphanedCount += 1;
      }

      if (reconciledCount > 0 || orphanedCount > 0) {
        yield* Effect.logInfo("provider.session.reaper.startup-reconciled", {
          reconciledCount,
          orphanedCount,
          totalBindings: bindings.length,
        });
      }
    });

    interface SweepCandidate {
      readonly binding: ProviderRuntimeBindingWithMetadata;
      readonly liveSession: ProviderSession | undefined;
      readonly rawThread: OrchestrationThreadShell | undefined;
      readonly lastActivityMs: number;
      readonly idleDurationMs: number;
      readonly resumable: boolean;
      readonly activeGoalOwned: boolean;
      readonly pendingBackgroundTaskCount: number;
    }

    const executeReap = (input: {
      readonly candidate: SweepCandidate;
      readonly reason: "inactivity_threshold" | "resumable_inactivity_threshold" | "idle_lru_cap";
      readonly allowPendingBackgroundTasks: boolean;
      readonly providerSessionsListed: boolean;
      readonly now: number;
      readonly nowIso: string;
    }) =>
      Effect.gen(function* () {
        const {
          candidate,
          reason,
          allowPendingBackgroundTasks,
          providerSessionsListed,
          now,
          nowIso,
        } = input;
        const { binding, liveSession } = candidate;
        const isAccelerated = reason !== "inactivity_threshold";
        const baseThreadId = sessionKeyThreadId(binding.threadId);
        const participantId = parseParticipantSessionKey(binding.threadId).participantId;

        // Re-check shell, focus, background-task, and check-back guards right
        // before touching goals or stopping the runtime.
        const freshBeforeStop = yield* resolveBindingThreadState(binding);
        if (hasBlockingThreadInteraction(freshBeforeStop.rawThread)) {
          return false;
        }
        if (isAccelerated && ownsActiveGoal(binding, freshBeforeStop.rawThread)) {
          return false;
        }
        const freshNow = yield* Clock.currentTimeMillis;
        const freshFocusedAt = focusedAtByThreadId.get(baseThreadId);
        const freshLastActivityMs = Math.max(
          candidate.lastActivityMs,
          freshFocusedAt ?? Number.NEGATIVE_INFINITY,
        );
        const freshIdleDurationMs = Math.max(0, freshNow - freshLastActivityMs);
        if (reason === "inactivity_threshold" && freshIdleDurationMs < inactivityThresholdMs) {
          return false;
        }
        if (
          reason === "resumable_inactivity_threshold" &&
          freshIdleDurationMs < resumableInactivityThresholdMs
        ) {
          return false;
        }
        if (reason === "idle_lru_cap" && mostRecentlyFocusedThreadId === baseThreadId) {
          return false;
        }
        const freshProjectedBackgroundTasks =
          freshBeforeStop.scopedThread?.session != null &&
          freshBeforeStop.scopedThread.session.status !== "stopped"
            ? (freshBeforeStop.scopedThread.session.pendingBackgroundTaskCount ?? 0)
            : 0;
        const effectiveAllowPendingBackgroundTasks =
          allowPendingBackgroundTasks && freshIdleDurationMs >= backgroundTaskGraceMs;
        if (!effectiveAllowPendingBackgroundTasks && freshProjectedBackgroundTasks > 0) {
          return false;
        }
        const freshCheckBacks = runtimeCheckBacks(freshBeforeStop.scopedThread, participantId);
        if (holdsForCheckBack(freshCheckBacks, freshNow, freshIdleDurationMs)) {
          return false;
        }

        const beforeSession = freshBeforeStop.scopedThread?.session ?? null;

        const pauseGoalIfNeeded = isAccelerated
          ? undefined
          : () =>
              pauseActiveThreadGoalForStop({
                threadId: binding.threadId,
                projectionSnapshotQuery,
                providerService,
                orchestrationEngine,
              }).pipe(
                Effect.asVoid,
                Effect.catchCause((cause) =>
                  Effect.logWarning("provider.goal.pause-before-session-reap-failed", {
                    threadId: binding.threadId,
                    provider: binding.provider,
                    cause,
                  }),
                ),
              );

        const finalizeProjectionAfterStop = () =>
          Effect.gen(function* () {
            // Re-read the shell while the provider stop gate is still held so
            // projection updates never overwrite a replacement runtime or a
            // room slot newly claimed by another agent.
            const freshAfterStop = yield* resolveBindingThreadState(binding);
            const scopedThread = freshAfterStop.scopedThread;
            const afterSession = scopedThread?.session ?? null;

            if (afterSession === null || afterSession.status === "stopped") {
              yield* markReapedCheckBacksDormant({ binding, thread: scopedThread, nowIso });
              return;
            }
            if (!isSamePreStopSession(beforeSession, afterSession)) {
              return;
            }
            yield* dispatchStoppedProjection({
              binding,
              thread: scopedThread,
              nowIso,
              reason,
            }).pipe(Effect.asVoid);
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("provider.session.reaper.post-stop-projection-failed", {
                threadId: binding.threadId,
                provider: binding.provider,
                reason,
                cause,
              }),
            ),
          );

        const fallbackCutoffMs = effectiveAllowPendingBackgroundTasks
          ? backgroundTaskGraceMs
          : isAccelerated
            ? resumableInactivityThresholdMs
            : inactivityThresholdMs;
        const maxUpdatedAt =
          liveSession === undefined && !providerSessionsListed
            ? new Date(Math.max(0, now - fallbackCutoffMs)).toISOString()
            : undefined;

        const stopped =
          providerService.stopIdleSession !== undefined
            ? yield* providerService.stopIdleSession({
                threadId: binding.threadId,
                ...(liveSession !== undefined
                  ? {
                      expectedCreatedAt: liveSession.createdAt,
                      expectedUpdatedAt: liveSession.updatedAt,
                    }
                  : providerSessionsListed
                    ? { expectNoLiveSession: true }
                    : maxUpdatedAt !== undefined
                      ? { maxUpdatedAt }
                      : {}),
                allowPendingBackgroundTasks: effectiveAllowPendingBackgroundTasks,
                requireLiveSession: reason === "idle_lru_cap",
                requireResumable: isAccelerated,
                ...(pauseGoalIfNeeded !== undefined ? { beforeStop: pauseGoalIfNeeded } : {}),
                afterStop: finalizeProjectionAfterStop,
              })
            : yield* Effect.gen(function* () {
                if (pauseGoalIfNeeded !== undefined) {
                  yield* pauseGoalIfNeeded();
                }
                yield* providerService.stopSession({ threadId: binding.threadId });
                yield* finalizeProjectionAfterStop();
                return true;
              });

        if (!stopped) {
          return false;
        }

        yield* Effect.logInfo("provider.session.reaped", {
          threadId: binding.threadId,
          provider: binding.provider,
          idleDurationMs: candidate.idleDurationMs,
          reason,
        });

        return true;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider.session.reaper.stop-failed", {
            threadId: input.candidate.binding.threadId,
            provider: input.candidate.binding.provider,
            idleDurationMs: input.candidate.idleDurationMs,
            reason: input.reason,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );

    const sweep = Effect.gen(function* () {
      const bindings = yield* directory.listActiveBindings
        ? directory.listActiveBindings()
        : directory.listBindings();
      const providerSessions = yield* listProviderSessions;
      const busyProviderThreadIds = toBusyProviderThreadIds(providerSessions);
      const liveSessionByThreadId = new Map(
        (providerSessions ?? []).map((session) => [session.threadId, session] as const),
      );
      const now = yield* Clock.currentTimeMillis;
      const nowIso = DateTime.formatIso(yield* DateTime.now);

      // Prune stale focus timestamps only after they can no longer affect the
      // longest grace window (inactivity or background-task grace).
      const focusRetentionMs = Math.max(inactivityThresholdMs, backgroundTaskGraceMs);
      for (const [focusedThreadId, focusedAt] of focusedAtByThreadId) {
        if (now - focusedAt >= focusRetentionMs) {
          focusedAtByThreadId.delete(focusedThreadId);
        }
      }

      let reapedCount = 0;
      let eligibleIdleResumableCount = 0;
      const evictableLruCandidates: SweepCandidate[] = [];

      for (const binding of bindings) {
        if (binding.status === "stopped") {
          continue;
        }

        const bindingLastSeenMs = Date.parse(binding.lastSeenAt);
        if (Number.isNaN(bindingLastSeenMs)) {
          yield* Effect.logWarning("provider.session.reaper.invalid-last-seen", {
            threadId: binding.threadId,
            provider: binding.provider,
            lastSeenAt: binding.lastSeenAt,
          });
          continue;
        }

        const isEarly = yield* providerService
          .isEarlySession(binding.threadId)
          .pipe(Effect.orElseSucceed(() => false));
        if (isEarly) {
          continue;
        }

        const liveSession = liveSessionByThreadId.get(binding.threadId);
        const baseThreadId = sessionKeyThreadId(binding.threadId);
        const liveUpdatedMs =
          liveSession !== undefined ? Date.parse(liveSession.updatedAt) : Number.NaN;
        const focusedAtMs = focusedAtByThreadId.get(baseThreadId);
        const lastActivityMs = Math.max(
          bindingLastSeenMs,
          Number.isNaN(liveUpdatedMs) ? Number.NEGATIVE_INFINITY : liveUpdatedMs,
          focusedAtMs ?? Number.NEGATIVE_INFINITY,
        );
        const idleDurationMs = Math.max(0, now - lastActivityMs);

        if (busyProviderThreadIds?.has(binding.threadId)) {
          yield* Effect.logDebug("provider.session.reaper.skipped-active-turn", {
            threadId: binding.threadId,
            idleDurationMs,
            reason: "provider_session_active",
          });
          continue;
        }

        const { rawThread, scopedThread, holdsSessionSlot } =
          yield* resolveBindingThreadState(binding);

        if (busyProviderThreadIds === null) {
          if (scopedThread?.session?.activeTurnId != null) {
            yield* Effect.logDebug("provider.session.reaper.skipped-active-turn", {
              threadId: binding.threadId,
              activeTurnId: scopedThread.session.activeTurnId,
              idleDurationMs,
              reason: "provider_session_list_unavailable",
            });
            continue;
          }
          // Non-slot room bindings have masked projections; defer when live
          // runtime state could not be listed.
          if (rawThread !== undefined && !holdsSessionSlot) {
            continue;
          }
        }

        if (hasBlockingThreadInteraction(rawThread)) {
          continue;
        }

        // A settled turn can leave provider background tasks (e.g. subagents or
        // dev servers) running inside the session process, and stopping the
        // session kills them. Skip while tasks are pending, up to a hard grace
        // cap so a leaked pending count cannot pin a provider subprocess forever.
        const pendingBackgroundTaskCount = Math.max(
          scopedThread?.session != null && scopedThread.session.status !== "stopped"
            ? (scopedThread.session.pendingBackgroundTaskCount ?? 0)
            : 0,
          liveSession?.pendingBackgroundTaskCount ?? 0,
        );
        if (pendingBackgroundTaskCount > 0) {
          if (idleDurationMs < backgroundTaskGraceMs) {
            yield* Effect.logDebug("provider.session.reaper.skipped-pending-background-tasks", {
              threadId: binding.threadId,
              pendingBackgroundTaskCount,
              idleDurationMs,
            });
            continue;
          }
          yield* Effect.logWarning(
            "provider.session.reaper.reaping-despite-pending-background-tasks",
            {
              threadId: binding.threadId,
              provider: binding.provider,
              pendingBackgroundTaskCount,
              idleDurationMs,
              backgroundTaskGraceMs,
            },
          );
        }

        // A check-back the agent set fires inside this runtime; stopping it
        // would cancel the agent's promise to come back.
        const heldCheckBacks = runtimeCheckBacks(
          scopedThread,
          parseParticipantSessionKey(binding.threadId).participantId,
        );
        if (holdsForCheckBack(heldCheckBacks, now, idleDurationMs)) {
          yield* Effect.logDebug("provider.session.reaper.skipped-pending-check-back", {
            threadId: binding.threadId,
            checkBackCount: heldCheckBacks.length,
            idleDurationMs,
          });
          continue;
        }

        const resumable = isResumableIdleBinding(binding, liveSession);
        const activeGoalOwned = ownsActiveGoal(binding, rawThread);
        const candidate: SweepCandidate = {
          binding,
          liveSession,
          rawThread,
          lastActivityMs,
          idleDurationMs,
          resumable,
          activeGoalOwned,
          pendingBackgroundTaskCount,
        };

        // Active goals keep the long 30-minute threshold; resumable idle
        // sessions without an active goal use the shorter threshold.
        const reachedLongThreshold = idleDurationMs >= inactivityThresholdMs;
        const reachedResumableThreshold =
          resumable && !activeGoalOwned && idleDurationMs >= resumableInactivityThresholdMs;

        if (reachedLongThreshold || reachedResumableThreshold) {
          const reason = reachedLongThreshold
            ? "inactivity_threshold"
            : "resumable_inactivity_threshold";
          const reaped = yield* executeReap({
            candidate,
            reason,
            allowPendingBackgroundTasks: idleDurationMs >= backgroundTaskGraceMs,
            providerSessionsListed: providerSessions !== null,
            now,
            nowIso,
          });
          if (reaped) {
            reapedCount += 1;
          }
          continue;
        }

        // Phase 2 candidate: live, resumable, unprotected idle sessions count
        // toward the cap; only sessions past startup grace and not the most
        // recently focused thread/room are eligible to be evicted.
        if (
          providerSessions !== null &&
          maxIdleResumableSessions !== null &&
          liveSession !== undefined &&
          resumable &&
          !activeGoalOwned &&
          pendingBackgroundTaskCount === 0
        ) {
          eligibleIdleResumableCount += 1;
          const createdAtMs = Date.parse(liveSession.createdAt);
          const pastStartupGrace =
            Number.isNaN(createdAtMs) || now - createdAtMs >= lruStartupGraceMs;
          const isMostRecentlyFocused = mostRecentlyFocusedThreadId === baseThreadId;
          if (pastStartupGrace && !isMostRecentlyFocused) {
            evictableLruCandidates.push(candidate);
          }
        }
      }

      if (
        providerSessions !== null &&
        maxIdleResumableSessions !== null &&
        eligibleIdleResumableCount > maxIdleResumableSessions &&
        evictableLruCandidates.length > 0
      ) {
        evictableLruCandidates.sort(
          (left, right) =>
            left.lastActivityMs - right.lastActivityMs ||
            left.binding.threadId.localeCompare(right.binding.threadId),
        );
        const excessCount = eligibleIdleResumableCount - maxIdleResumableSessions;
        for (const candidate of evictableLruCandidates.slice(0, excessCount)) {
          const reaped = yield* executeReap({
            candidate,
            reason: "idle_lru_cap",
            allowPendingBackgroundTasks: false,
            providerSessionsListed: true,
            now,
            nowIso,
          });
          if (reaped) {
            reapedCount += 1;
          }
        }
      }

      if (reapedCount > 0) {
        yield* Effect.logInfo("provider.session.reaper.sweep-complete", {
          reapedCount,
          totalBindings: bindings.length,
        });
      }
    });

    const start: ProviderSessionReaperShape["start"] = () =>
      Effect.gen(function* () {
        yield* reconcileStartup.pipe(
          Effect.catch((error: unknown) =>
            Effect.logWarning("provider.session.reaper.startup-reconcile-failed", {
              error,
            }),
          ),
          Effect.catchDefect((defect: unknown) =>
            Effect.logWarning("provider.session.reaper.startup-reconcile-defect", {
              defect,
            }),
          ),
        );

        yield* Effect.forkScoped(
          sweep.pipe(
            Effect.catch((error: unknown) =>
              Effect.logWarning("provider.session.reaper.sweep-failed", {
                error,
              }),
            ),
            Effect.catchDefect((defect: unknown) =>
              Effect.logWarning("provider.session.reaper.sweep-defect", {
                defect,
              }),
            ),
            Effect.repeat(Schedule.spaced(Duration.millis(sweepIntervalMs))),
          ),
        );

        yield* Effect.logInfo("provider.session.reaper.started", {
          inactivityThresholdMs,
          resumableInactivityThresholdMs,
          sweepIntervalMs,
          maxIdleResumableSessions,
          lruStartupGraceMs,
        });
      });

    return {
      start,
      noteThreadFocused,
    } satisfies ProviderSessionReaperShape;
  });

export const makeProviderSessionReaperLive = (options?: ProviderSessionReaperLiveOptions) =>
  Layer.effect(ProviderSessionReaper, makeProviderSessionReaper(options));

export const ProviderSessionReaperLive = makeProviderSessionReaperLive();
