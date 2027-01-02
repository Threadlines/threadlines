import type {
  MessageId,
  OrchestrationEvent,
  OrchestrationReadModel,
  OrchestrationThread,
  ProjectId,
  ThreadId,
} from "@threadlines/contracts";
import { OrchestrationCommand } from "@threadlines/contracts";
import { hasWaitingCommandCard } from "@threadlines/shared/goalWaitPause";
import { unansweredThreadActionRequest } from "@threadlines/shared/threadActionRequest";
import { performance, type EventLoopUtilization } from "node:perf_hooks";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { restartAdmission } from "../../fleet/restartAdmission.ts";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import {
  metricAttributes,
  orchestrationCommandAckDuration,
  orchestrationCommandsTotal,
  orchestrationCommandDuration,
} from "../../observability/Metrics.ts";
import { timeStartupStep } from "../../observability/startupStepTimers.ts";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import {
  PictureStore,
  PictureStoreLive,
  type PreparedCommand,
} from "../../pictures/PictureStore.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import { readUsageSwitchConfiguration, ServerSettingsService } from "../../serverSettings.ts";
import { type LastAttempt, UsageRouting } from "../usageRouting.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepository } from "../../persistence/Services/OrchestrationCommandReceipts.ts";
import {
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
  type OrchestrationDispatchError,
  type OrchestrationProjectorDecodeError,
} from "../Errors.ts";
import { confirmQuietFollowUp } from "../quietFollowUp.ts";
import { cancelWatchesForEvent, claimPullRequestWatch } from "../pullRequestWatchStore.ts";
import { isSingleUseCommandId } from "../singleUseCommandId.ts";
import { decideOrchestrationCommand, findRetryTargetMessage } from "../decider.ts";
import { staleThreadAction } from "../threadActionDecisions.ts";
import { checkoutOf } from "../threadMoveDecisions.ts";
import { createEmptyReadModel, projectEvent } from "../projector.ts";
import { OrchestrationProjectionPipeline } from "../Services/ProjectionPipeline.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  OrchestrationEngineService,
  type OrchestrationDispatchResult,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
const isOrchestrationCommandPreviouslyRejectedError = Schema.is(
  OrchestrationCommandPreviouslyRejectedError,
);
const isOrchestrationCommandInvariantError = Schema.is(OrchestrationCommandInvariantError);

/** A phone clock can be ahead of the scheduler. Keep host receipt separate from display time. */
function withMessageReceipt(
  event: Omit<OrchestrationEvent, "sequence">,
  model: OrchestrationReadModel,
  envelope: CommandEnvelope,
): Omit<OrchestrationEvent, "sequence"> {
  if (
    event.type !== "thread.message-sent" &&
    event.type !== "thread.follow-up-submitted" &&
    event.type !== "thread.follow-up-queued"
  ) {
    return event;
  }
  const { command, startedAtMs } = envelope;
  const payload = event.payload;
  if ("followUp" in payload) {
    const followUp = payload.followUp;
    if (followUp.ingestedAt || (!followUp.composer && !followUp.sentFrom)) return event;
    // A failed steer can return to the queue. Never give it a later receipt.
    const ingestedAt =
      command.type === "thread.follow-up.submit" && command.requeued
        ? command.requeuedIngestedAt
        : new Date(startedAtMs).toISOString();
    if (!ingestedAt) return event;
    return {
      ...event,
      payload: { ...payload, followUp: { ...followUp, ingestedAt } },
    };
  }
  if (
    !("messageId" in payload) ||
    !("role" in payload) ||
    payload.role !== "user" ||
    !("composer" in payload || "sentFrom" in payload)
  ) {
    return event;
  }
  // Sending a queued message stamps it with a new display time. Use the original
  // receipt, even when the same command has already taken it out of the queue.
  const queued = model.threads
    .find((thread) => thread.id === event.aggregateId)
    ?.queuedFollowUps?.find((entry) => entry.messageId === payload.messageId);
  const ingestedAt = queued ? queued.ingestedAt : new Date(startedAtMs).toISOString();
  return ingestedAt ? { ...event, metadata: { ...event.metadata, ingestedAt } } : event;
}

interface CommandEnvelope {
  command: OrchestrationCommand;
  /** Its pictures, on their way to files; null when it has none. */
  pictures: PreparedCommand | null;
  result: Deferred.Deferred<OrchestrationDispatchResult, OrchestrationDispatchError>;
  startedAtMs: number;
  /** The engine's counters when the command joined the line. */
  joined: CommandLineMark;
}

/**
 * Every command runs in one line, one at a time. These counters, read when a
 * command joins the line and again when its turn comes, say what its wait
 * went to: the commands ahead of it, or a main loop held by other work.
 * Times are on the monotonic clock, so a clock change can't skew them.
 */
interface CommandLineMark {
  readonly atMs: number;
  readonly commandsDone: number;
  /** Includes what the running command had done by then. */
  readonly commandWorkMs: number;
  readonly loop: EventLoopUtilization;
}

interface CommandWait {
  readonly waitMs: number;
  readonly commandsAhead: number;
  /** Time the line spent on other commands while this one waited. */
  readonly aheadWorkMs: number;
  /** The share of the wait the main loop was busy, with that work or any other. */
  readonly loopBusyShare: number;
}

/** A wait this long is written to the log, which outlives the trace files. */
const SLOW_COMMAND_WAIT_MS = 1_000;
/** At most one such warning this often; a backed-up line would write hundreds. */
const SLOW_COMMAND_WAIT_LOG_INTERVAL_MS = 5_000;

/**
 * Commands whose decider and projector operate exclusively on shell state and
 * never read any of the five deferred per-thread collections (`messages`,
 * `proposedPlans`, `pages`, `commandRequests`, `commandRuns`). Exempting them
 * prevents startup recovery (for example `thread.workflow-run.record`) and
 * frequent shell updates from hydrating large thread families.
 */
const SHELL_ONLY_COMMAND_TYPES: ReadonlySet<OrchestrationCommand["type"]> = new Set([
  "project.create",
  "project.meta.update",
  "project.general-chats.relocate",
  "project.lead.set",
  "thread.workflow-run.record",
  "thread.activity.append",
  "thread.seen.set",
  "thread.unarchive",
  "thread.pin",
  "thread.unpin",
  "thread.place",
  "thread.child-order.set",
  "thread.meta.update",
  "thread.runtime-mode.set",
  "thread.interaction-mode.set",
  "thread.goal.state.set",
  "thread.move.progress",
  "thread.effective-cwd.set",
  "thread.check-backs.set",
  "thread.other-agent-tasks.set",
  "thread.check-back.cancel",
  "thread.pull-request-automation.set",
  "thread.pull-request.link",
  "thread.pull-request.dismiss",
  "thread.realtime.state.set",
  "thread.error.dismiss",
  "thread.outside-work.clear",
  "thread.diffstat.rebase",
  "thread.turn.diff.summary.update",
  "thread.sent-model.record",
  "thread.child-request.update",
  "thread.remote-child.update",
]);

function isShellOnlyCommand(
  command: OrchestrationCommand,
  readModel: OrchestrationReadModel,
): boolean {
  // A pick saved after a send depends on what became of that message.
  if (command.type === "thread.meta.update" && command.sentWith !== undefined) {
    return false;
  }
  if (SHELL_ONLY_COMMAND_TYPES.has(command.type)) {
    return true;
  }
  if (command.type === "thread.session.set") {
    if (
      command.peerDelivery !== undefined ||
      command.turnStartedBy !== undefined ||
      command.sourceProposedPlan !== undefined ||
      command.usageLimit !== undefined ||
      (command.session.lastErrorUsageLimit ?? null) !== null
    ) {
      return false;
    }
    const thread = readModel.threads.find((entry) => entry.id === command.threadId);
    if (thread === undefined) {
      return false;
    }
    // A session that changes accounts can be a move to a backup, which only the messages show.
    if (
      thread.session?.providerInstanceId != null &&
      thread.session.providerInstanceId !== command.session.providerInstanceId
    ) {
      return false;
    }
    if (
      (thread.session?.continueAtReset ?? null) !== null ||
      (thread.session?.lastErrorUsageLimit?.pendingSwitch ?? null) !== null
    ) {
      return false;
    }
    if (
      command.session.status === "running" &&
      command.session.activeTurnId !== null &&
      thread.parentThreadId !== null
    ) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * A turn reads its own chat and any plan source it names. Starting it can
 * also settle a parent's open request, which checks the parent's messages
 * before delivering a report. A decider that starts reading another chat's
 * messages, plans, pages or commands needs a case here: an unloaded chat
 * looks empty and nothing fails.
 */
function needsOnlyNamedThreadDetails(
  command: OrchestrationCommand,
  threadById: ReadonlyMap<string, OrchestrationThread>,
): boolean {
  switch (command.type) {
    case "thread.turn.start":
    case "thread.session.set": {
      const parentId = threadById.get(command.threadId)?.parentThreadId;
      const parent = parentId == null ? undefined : threadById.get(parentId);
      return !parent?.childRequests.open.some(
        (request) => request.childThreadId === command.threadId,
      );
    }
    case "thread.message.assistant.delta":
    case "thread.message.assistant.complete":
    case "thread.turn.diff.complete":
    case "thread.turn.complete":
      return true;
    default:
      return false;
  }
}

function collectKnownThreadIdsInValue(
  value: unknown,
  knownThreadIds: ReadonlyMap<string, OrchestrationThread>,
  maxThreadIdLength: number,
  out: Set<ThreadId>,
): void {
  if (typeof value === "string") {
    if (value.length <= maxThreadIdLength) {
      const matched = knownThreadIds.get(value);
      if (matched !== undefined) {
        out.add(matched.id);
      }
    }
    return;
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      collectKnownThreadIdsInValue(value[index], knownThreadIds, maxThreadIdLength, out);
    }
    return;
  }
  for (const entryValue of Object.values(value as Record<string, unknown>)) {
    collectKnownThreadIdsInValue(entryValue, knownThreadIds, maxThreadIdLength, out);
  }
}

function expandConnectedThreadIds(
  readModel: OrchestrationReadModel,
  seeds: ReadonlySet<ThreadId>,
  threadById: ReadonlyMap<string, OrchestrationThread>,
): Set<ThreadId> {
  if (seeds.size === 0) {
    return new Set();
  }
  const childrenByParent = new Map<ThreadId, Array<ThreadId>>();
  const threadsByMoveFamily = new Map<string, Array<ThreadId>>();
  for (const thread of readModel.threads) {
    if (thread.parentThreadId !== null) {
      const siblings = childrenByParent.get(thread.parentThreadId);
      if (siblings) {
        siblings.push(thread.id);
      } else {
        childrenByParent.set(thread.parentThreadId, [thread.id]);
      }
    }
    const moveFamilyId = thread.move?.family?.id;
    if (moveFamilyId !== undefined) {
      const members = threadsByMoveFamily.get(moveFamilyId);
      if (members) {
        members.push(thread.id);
      } else {
        threadsByMoveFamily.set(moveFamilyId, [thread.id]);
      }
    }
    const pendingFamilyId = thread.pendingMove?.family?.id;
    if (pendingFamilyId !== undefined && pendingFamilyId !== moveFamilyId) {
      const members = threadsByMoveFamily.get(pendingFamilyId);
      if (members) {
        members.push(thread.id);
      } else {
        threadsByMoveFamily.set(pendingFamilyId, [thread.id]);
      }
    }
  }

  const visited = new Set<ThreadId>();
  const queue: ThreadId[] = [];
  const enqueue = (threadId: ThreadId | null | undefined) => {
    if (threadId === null || threadId === undefined || visited.has(threadId)) {
      return;
    }
    if (!threadById.has(threadId)) {
      return;
    }
    visited.add(threadId);
    queue.push(threadId);
  };

  for (const seed of seeds) {
    enqueue(seed);
  }

  while (queue.length > 0) {
    const currentId = queue.pop()!;
    const thread = threadById.get(currentId);
    if (!thread) {
      continue;
    }
    enqueue(thread.parentThreadId);
    for (const childId of childrenByParent.get(currentId) ?? []) {
      enqueue(childId);
    }
    const moveFamilyId = thread.move?.family?.id;
    if (moveFamilyId !== undefined) {
      for (const memberId of threadsByMoveFamily.get(moveFamilyId) ?? []) {
        enqueue(memberId);
      }
    }
    const pendingFamilyId = thread.pendingMove?.family?.id;
    if (pendingFamilyId !== undefined) {
      for (const memberId of threadsByMoveFamily.get(pendingFamilyId) ?? []) {
        enqueue(memberId);
      }
    }
    if (thread.latestTurn !== null) {
      const openAction = unansweredThreadActionRequest(thread.activities, thread.latestTurn.turnId);
      if (openAction !== null && openAction !== undefined) {
        enqueue(openAction.targetThreadId);
        for (const child of openAction.children) {
          enqueue(child.threadId);
        }
      }
    }
    for (const queued of thread.queuedFollowUps ?? []) {
      enqueue(queued.fromThread?.threadId);
    }
    for (const openChild of thread.childRequests.open) {
      enqueue(openChild.childThreadId);
    }
    if (thread.peerMessages !== undefined) {
      for (const proposal of thread.peerMessages.pending) {
        enqueue(proposal.senderThreadId);
        enqueue(proposal.targetThreadId);
      }
      for (const incoming of thread.peerMessages.inbox) {
        enqueue(incoming.senderThreadId);
        enqueue(incoming.targetThreadId);
      }
    }
    if (thread.worktreeOrigin?.kind === "thread") {
      enqueue(thread.worktreeOrigin.threadId);
    }
  }

  return visited;
}

function commandToAggregateRef(command: OrchestrationCommand): {
  readonly aggregateKind: "project" | "thread";
  readonly aggregateId: ProjectId | ThreadId;
} {
  switch (command.type) {
    case "project.create":
    case "project.meta.update":
    case "project.lead.set":
    case "project.general-chats.relocate":
    case "project.delete":
      return {
        aggregateKind: "project",
        aggregateId: command.projectId,
      };
    default:
      return {
        aggregateKind: "thread",
        aggregateId: command.threadId,
      };
  }
}

const makeOrchestrationEngine = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventStore = yield* OrchestrationEventStore;
  const commandReceiptRepository = yield* OrchestrationCommandReceiptRepository;
  const projectionPipeline = yield* OrchestrationProjectionPipeline;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;

  // Some offline consumers build only the event store. Never fetch usage from a
  // provider while holding the command queue. Both reads use the server cache.
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  const registry = yield* Effect.serviceOption(ProviderRegistry);
  const engineScope = yield* Effect.scope;
  let lastStaleRefreshAtMs = Number.NEGATIVE_INFINITY;
  const STALE_USAGE_REFRESH_COOLDOWN_MS = 30_000;
  const readUsageRouting = Effect.fnUntraced(function* (
    command: OrchestrationCommand,
    lastAttempt: LastAttempt | undefined,
  ) {
    if (Option.isNone(settings) || Option.isNone(registry)) return null;
    const config = yield* readUsageSwitchConfiguration(settings.value);
    if ("blocked" in config) return config;
    const { accounts, backups } = config;
    // Explicit switches still need a shared history check when automatic switching is off.
    const pickedRetry =
      (command.type === "thread.turn.retry" && command.retryAccount !== undefined) ||
      lastAttempt?.accountPick === "retry" ||
      !!lastAttempt?.pickedInstanceId;
    if (
      accounts.length === 0 &&
      backups.length === 0 &&
      !(command.type === "thread.turn.start" && command.trigger === "accountSwitch") &&
      !pickedRetry
    )
      return null;
    const providers = yield* registry.value.getProviders;
    const nowMs = yield* Clock.currentTimeMillis;
    const reg = registry.value;
    const onStaleUsage = Effect.suspend(() => {
      if (nowMs - lastStaleRefreshAtMs < STALE_USAGE_REFRESH_COOLDOWN_MS) return Effect.void;
      lastStaleRefreshAtMs = nowMs;
      return Effect.forEach(
        accounts,
        (account) => reg.refreshInstance(account.instanceId).pipe(Effect.ignoreCause()),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.forkIn(engineScope), Effect.asVoid);
    });
    return { accounts, backups, providers, nowMs, onStaleUsage };
  });

  /** How a message was last sent. Its account can come from a pick or a move that never got a turn. */
  const readLastAttempt = (threadId: ThreadId, messageId: MessageId) =>
    sql<
      Omit<LastAttempt, "ran" | "retrySwitch"> & {
        readonly handoff: number | null;
        readonly retrySwitch: number;
        readonly ran: number;
      }
    >`
      SELECT
        json_extract(start.payload_json, '$.modelSelection.instanceId') AS "instanceId",
        json_extract(start.payload_json, '$.usageBinding.sourceInstanceId') AS "sourceInstanceId",
        json_extract(start.payload_json, '$.usageBinding.accountPick') AS "accountPick",
        json_extract(start.payload_json, '$.usageBinding.pickedInstanceId') AS "pickedInstanceId",
        json_extract(start.payload_json, '$.usageBinding.handoff') AS "handoff",
        json_extract(start.payload_json, '$.usageBinding.manualHandoffFrom') AS "manualHandoffFrom",
        json_extract(start.payload_json, '$.providerMessageId') IS NOT NULL
          AND json_extract(start.payload_json, '$.requireSharedHistory') IS 1 AS "retrySwitch",
        EXISTS (
          SELECT 1
          FROM orchestration_events AS later
          WHERE later.aggregate_kind = 'thread'
            AND later.event_type = 'thread.session-set'
            AND later.stream_id = start.stream_id
            AND later.sequence > start.sequence
            AND json_extract(later.payload_json, '$.session.activeTurnId') IS NOT NULL
        ) AS "ran"
      FROM orchestration_events AS start
      WHERE start.aggregate_kind = 'thread'
        AND start.event_type = 'thread.turn-start-requested'
        AND start.stream_id = ${threadId}
        AND json_extract(start.payload_json, '$.messageId') = ${messageId}
      ORDER BY start.sequence DESC
      LIMIT 1
    `.pipe(
      Effect.mapError(toPersistenceSqlError("OrchestrationEngine.readLastAttempt:query")),
      Effect.map(([row]): LastAttempt | undefined =>
        row?.sourceInstanceId && row.instanceId && row.handoff === null
          ? {
              instanceId: row.instanceId,
              sourceInstanceId: row.sourceInstanceId,
              accountPick: row.accountPick,
              pickedInstanceId: row.pickedInstanceId,
              manualHandoffFrom: row.manualHandoffFrom ?? null,
              retrySwitch: row.retrySwitch === 1,
              ran: row.ran === 1,
            }
          : undefined,
      ),
    );

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  let commandReadModel = createEmptyReadModel(yield* nowIso);
  const unhydratedThreadIds = new Set<ThreadId>();

  const hydrateThreadsByIds = (threadIds: ReadonlyArray<ThreadId>) =>
    Effect.gen(function* () {
      if (
        !projectionSnapshotQuery.getCommandThreadDetails ||
        unhydratedThreadIds.size === 0 ||
        threadIds.length === 0
      ) {
        return;
      }
      const pending: ThreadId[] = [];
      for (const threadId of threadIds) {
        if (unhydratedThreadIds.has(threadId)) {
          pending.push(threadId);
        }
      }
      if (pending.length === 0) {
        return;
      }
      const detailsByThread = yield* projectionSnapshotQuery.getCommandThreadDetails(pending);
      commandReadModel = {
        ...commandReadModel,
        threads: commandReadModel.threads.map((thread) => {
          const details = detailsByThread.get(thread.id);
          if (details === undefined) {
            return thread;
          }
          return {
            ...thread,
            messages: details.messages,
            proposedPlans: details.proposedPlans,
            pages: details.pages,
            commandRequests: details.commandRequests,
            commandRuns: details.commandRuns,
          };
        }),
      };
      for (const threadId of pending) {
        unhydratedThreadIds.delete(threadId);
      }
    });

  const hydrateThreadsForCommand = (command: OrchestrationCommand) =>
    Effect.gen(function* () {
      // Cross-thread message ID collision check for `thread.import` runs against
      // both live queued follow-ups (already in the shell) and SQLite messages so
      // neither unsent queued messages nor messages older than the 2,000-message
      // cap can be silently reassigned on conflict.
      if (
        command.type === "thread.import" &&
        !commandReadModel.threads.some((thread) => thread.id === command.threadId)
      ) {
        const incomingMessageIds: MessageId[] = [
          ...command.messages.map((message) => message.messageId),
          ...(command.queuedFollowUps ?? []).map((entry) => entry.messageId),
          ...(command.arrival?.message !== undefined ? [command.arrival.message.messageId] : []),
        ];
        if (incomingMessageIds.length > 0) {
          const incomingSet = new Set<string>(incomingMessageIds);
          const collidesQueued = commandReadModel.threads.some(
            (thread) =>
              thread.id !== command.threadId &&
              (thread.queuedFollowUps ?? []).some((entry) => incomingSet.has(entry.messageId)),
          );
          if (collidesQueued) {
            return yield* new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: "A message it brings is already another thread's here.",
            });
          }
          if (projectionSnapshotQuery.findThreadIdsByMessageIds) {
            const conflictingThreads = yield* projectionSnapshotQuery.findThreadIdsByMessageIds(
              incomingMessageIds,
              { excludeThreadId: command.threadId },
            );
            if (conflictingThreads.length > 0) {
              return yield* new OrchestrationCommandInvariantError({
                commandType: command.type,
                detail: "A message it brings is already another thread's here.",
              });
            }
          }
        }
      }

      if (unhydratedThreadIds.size === 0 || isShellOnlyCommand(command, commandReadModel)) {
        return;
      }

      const threadById = new Map<string, OrchestrationThread>();
      let maxThreadIdLength = 0;
      for (const thread of commandReadModel.threads) {
        threadById.set(thread.id, thread);
        if (thread.id.length > maxThreadIdLength) {
          maxThreadIdLength = thread.id.length;
        }
      }

      const seeds = new Set<ThreadId>();
      collectKnownThreadIdsInValue(command, threadById, maxThreadIdLength, seeds);
      if (command.type === "project.delete" && command.force === true) {
        for (const thread of commandReadModel.threads) {
          if (thread.projectId === command.projectId && thread.deletedAt === null) {
            seeds.add(thread.id);
          }
        }
      }

      const toHydrate = needsOnlyNamedThreadDetails(command, threadById)
        ? seeds
        : expandConnectedThreadIds(commandReadModel, seeds, threadById);

      // Move checks inspect unrelated non-moving threads sharing the same
      // checkout for waiting plans and unsettled command runs (`busyInFolder`).
      // Filter in SQL first so idle historical threads in the main repo
      // checkout stay unhydrated.
      if (
        command.type.startsWith("thread.move.") &&
        toHydrate.size > 0 &&
        projectionSnapshotQuery.findThreadIdsWithOpenPlansOrLiveCommandRuns
      ) {
        const checkouts = new Set<string>();
        for (const threadId of toHydrate) {
          const thread = threadById.get(threadId);
          if (thread === undefined || thread.deletedAt !== null) {
            continue;
          }
          const checkout = checkoutOf(commandReadModel, thread);
          if (checkout !== null) {
            checkouts.add(checkout);
          }
        }
        if (checkouts.size > 0) {
          const sameCheckoutUnhydrated: ThreadId[] = [];
          for (const candidate of commandReadModel.threads) {
            if (
              candidate.deletedAt !== null ||
              (candidate.move ?? null) !== null ||
              toHydrate.has(candidate.id) ||
              !unhydratedThreadIds.has(candidate.id)
            ) {
              continue;
            }
            const checkout = checkoutOf(commandReadModel, candidate);
            if (checkout !== null && checkouts.has(checkout)) {
              sameCheckoutUnhydrated.push(candidate.id);
            }
          }
          if (sameCheckoutUnhydrated.length > 0) {
            const busyCheckoutCandidates =
              yield* projectionSnapshotQuery.findThreadIdsWithOpenPlansOrLiveCommandRuns(
                sameCheckoutUnhydrated,
              );
            for (const threadId of busyCheckoutCandidates) {
              toHydrate.add(threadId);
            }
          }
        }
      }

      if (toHydrate.size > 0) {
        yield* hydrateThreadsByIds([...toHydrate]);
      }
    });

  const hydrateThreadsForEvents = (events: ReadonlyArray<OrchestrationEvent>) =>
    Effect.gen(function* () {
      if (unhydratedThreadIds.size === 0 || events.length === 0) {
        return;
      }
      const threadById = new Map<string, OrchestrationThread>();
      let maxThreadIdLength = 0;
      for (const thread of commandReadModel.threads) {
        threadById.set(thread.id, thread);
        if (thread.id.length > maxThreadIdLength) {
          maxThreadIdLength = thread.id.length;
        }
      }
      const eventThreadIds = new Set<ThreadId>();
      for (const event of events) {
        if (event.aggregateKind === "thread") {
          eventThreadIds.add(event.aggregateId as ThreadId);
        }
        collectKnownThreadIdsInValue(event.payload, threadById, maxThreadIdLength, eventThreadIds);
      }
      if (eventThreadIds.size > 0) {
        yield* hydrateThreadsByIds([...eventThreadIds]);
      }
    });

  const pictureStore = yield* PictureStore;
  const commandQueue = yield* Queue.unbounded<CommandEnvelope>();
  let commandsDone = 0;
  let commandWorkMs = 0;
  /** When the command now running was picked up; null between commands. */
  let commandRunningSinceMs: number | null = null;
  let slowWaitLoggedAtMs = Number.NEGATIVE_INFINITY;
  let slowWaitsSinceLog = 0;
  const markCommandLine = (): CommandLineMark => {
    const atMs = performance.now();
    return {
      atMs,
      commandsDone,
      commandWorkMs:
        commandWorkMs + (commandRunningSinceMs === null ? 0 : atMs - commandRunningSinceMs),
      loop: performance.eventLoopUtilization(),
    };
  };
  const readCommandWait = (joined: CommandLineMark, pickedUpAtMs: number): CommandWait => ({
    waitMs: Math.round(Math.max(0, pickedUpAtMs - joined.atMs)),
    commandsAhead: commandsDone - joined.commandsDone,
    aheadWorkMs: Math.round(Math.max(0, commandWorkMs - joined.commandWorkMs)),
    loopBusyShare:
      Math.round(performance.eventLoopUtilization(joined.loop).utilization * 100) / 100,
  });
  // Written once the command's turn is over, so the log can never hold it up.
  const logSlowWait = (command: OrchestrationCommand, wait: CommandWait, nowMs: number) => {
    if (wait.waitMs < SLOW_COMMAND_WAIT_MS) return Effect.void;
    slowWaitsSinceLog += 1;
    if (nowMs - slowWaitLoggedAtMs < SLOW_COMMAND_WAIT_LOG_INTERVAL_MS) return Effect.void;
    slowWaitLoggedAtMs = nowMs;
    const slowWaitsSinceLastWarning = slowWaitsSinceLog;
    slowWaitsSinceLog = 0;
    return Effect.logWarning("orchestration command waited in line", {
      commandType: command.type,
      commandId: command.commandId,
      ...wait,
      // This one included.
      slowWaitsSinceLastWarning,
    }).pipe(Effect.catchCause(() => Effect.void));
  };
  const eventPubSub = yield* PubSub.unbounded<OrchestrationEvent>();

  const projectEventsOntoReadModel = (
    baseReadModel: OrchestrationReadModel,
    events: ReadonlyArray<OrchestrationEvent>,
  ): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError, never> =>
    Effect.gen(function* () {
      let nextReadModel = baseReadModel;
      for (const event of events) {
        nextReadModel = yield* projectEvent(nextReadModel, event);
      }
      return nextReadModel;
    });

  // The decider has verified the card and its current scope. Check the interval
  // too, in this same serialized command, before committing the answer. A peer
  // can look identical after e.g. archive + restore. Idle session cleanup is
  // harmless, but a checkout switch also emits a separate, disqualifying event.
  const verifyReviewInterval = Effect.fn("verifyReviewInterval")(function* (
    command: Extract<OrchestrationCommand, { type: "thread.action.respond" }>,
  ) {
    const source = commandReadModel.threads.find((thread) => thread.id === command.sourceThreadId);
    const request =
      source?.latestTurn &&
      unansweredThreadActionRequest(source.activities, source.latestTurn.turnId);
    const from = source?.activities.find((item) => item.id === command.activityId)?.eventSequence;
    const stale = new OrchestrationCommandInvariantError({
      commandType: command.type,
      detail: staleThreadAction,
    });
    if (!request || from === undefined || from > commandReadModel.snapshotSequence)
      return yield* stale;
    const affected = [request.targetThreadId, ...request.children.map((child) => child.threadId)];
    for (const threadId of affected) {
      if (threadId === command.sourceThreadId) continue;
      // The per-thread index avoids replaying the rest of the workspace.
      // Bound even an unusually long succession of stop notifications.
      const limit = 16;
      const events = yield* eventStore.readThreadEvents({
        threadId,
        fromSequenceExclusive: from,
        toSequenceInclusive: commandReadModel.snapshotSequence,
        limit,
      });
      if (
        events.length === limit ||
        events.some(
          (event) =>
            event.type !== "thread.seen-set" &&
            (event.type !== "thread.session-set" ||
              event.payload.session.status !== "stopped" ||
              event.payload.session.activeTurnId !== null ||
              event.payload.turnStartedBy !== undefined),
        )
      )
        return yield* stale;
    }
  });

  const processEnvelope = (envelope: CommandEnvelope): Effect.Effect<void> => {
    const dispatchStartSequence = commandReadModel.snapshotSequence;
    let processingStartedAtMs = 0;
    let pickedUpAtMs = 0;
    let wait: CommandWait | null = null;
    // The command's whole turn in the line, failure handling included.
    const endTurn = Effect.suspend(() => {
      if (wait === null) return Effect.void;
      const endedAtMs = performance.now();
      commandsDone += 1;
      commandWorkMs += endedAtMs - pickedUpAtMs;
      commandRunningSinceMs = null;
      return logSlowWait(envelope.command, wait, endedAtMs);
    });
    const aggregateRef = commandToAggregateRef(envelope.command);
    const keepsReceipt = !isSingleUseCommandId(envelope.command.commandId);
    const baseMetricAttributes = {
      commandType: envelope.command.type,
      aggregateKind: aggregateRef.aggregateKind,
    } as const;
    const reconcileReadModelAfterDispatchFailure = Effect.gen(function* () {
      const persistedEvents = yield* Stream.runCollect(
        eventStore.readFromSequence(dispatchStartSequence),
      ).pipe(Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)));
      if (persistedEvents.length === 0) {
        return;
      }

      yield* hydrateThreadsForEvents(persistedEvents);
      commandReadModel = yield* projectEventsOntoReadModel(commandReadModel, persistedEvents);

      for (const persistedEvent of persistedEvents) {
        yield* PubSub.publish(eventPubSub, persistedEvent);
      }
    });

    return Effect.exit(
      Effect.gen(function* () {
        processingStartedAtMs = yield* Clock.currentTimeMillis;
        pickedUpAtMs = performance.now();
        commandRunningSinceMs = pickedUpAtMs;
        const currentWait = readCommandWait(envelope.joined, pickedUpAtMs);
        wait = currentWait;
        yield* Effect.annotateCurrentSpan({
          "orchestration.command_id": envelope.command.commandId,
          "orchestration.command_type": envelope.command.type,
          "orchestration.aggregate_kind": aggregateRef.aggregateKind,
          "orchestration.aggregate_id": aggregateRef.aggregateId,
          "orchestration.queue_wait_ms": currentWait.waitMs,
          "orchestration.queue_commands_ahead": currentWait.commandsAhead,
          "orchestration.queue_ahead_work_ms": currentWait.aheadWorkMs,
          "orchestration.queue_loop_busy_share": currentWait.loopBusyShare,
        });

        const existingReceipt = keepsReceipt
          ? yield* commandReceiptRepository.getByCommandId({
              commandId: envelope.command.commandId,
            })
          : Option.none();
        if (Option.isSome(existingReceipt)) {
          if (existingReceipt.value.status === "accepted") {
            return {
              sequence: existingReceipt.value.resultSequence,
              ...(envelope.command.type === "thread.action.respond" &&
              (envelope.command.action === "archive" || envelope.command.action === "delete")
                ? { replayed: true }
                : {}),
            };
          }
          return yield* new OrchestrationCommandPreviouslyRejectedError({
            commandId: envelope.command.commandId,
            detail: existingReceipt.value.error ?? "Previously rejected.",
          });
        }

        // Hydrate any untouched threads referenced by this command on demand
        // before running decider invariants.
        yield* hydrateThreadsForCommand(envelope.command);

        const retrySourceProposedPlan = yield* Effect.gen(function* () {
          const command = envelope.command;
          if (command.type !== "thread.turn.retry" && command.type !== "thread.turn.resend") {
            return undefined;
          }
          const thread = commandReadModel.threads.find((entry) => entry.id === command.threadId);
          if (thread === undefined) {
            return undefined;
          }
          const targetMessage = findRetryTargetMessage(thread, command);
          if (
            targetMessage?.eventSequence === undefined ||
            targetMessage.eventSequence > commandReadModel.snapshotSequence
          ) {
            return undefined;
          }
          const events = yield* eventStore.readThreadEvents({
            threadId: thread.id,
            fromSequenceExclusive: targetMessage.eventSequence - 1,
            toSequenceInclusive: commandReadModel.snapshotSequence,
            limit: 32,
          });
          const messageEvent = events.find(
            (event) =>
              event.sequence === targetMessage.eventSequence &&
              event.type === "thread.message-sent" &&
              event.payload.messageId === targetMessage.id,
          );
          if (messageEvent === undefined) {
            return undefined;
          }
          const startEvent = events.find(
            (event) =>
              event.type === "thread.turn-start-requested" &&
              event.payload.threadId === thread.id &&
              event.payload.messageId === targetMessage.id &&
              event.causationEventId === messageEvent.eventId &&
              event.commandId === messageEvent.commandId,
          );
          return startEvent?.type === "thread.turn-start-requested"
            ? startEvent.payload.sourceProposedPlan
            : undefined;
        });

        const lastAttempt = yield* Effect.gen(function* () {
          const command = envelope.command;
          if (command.type !== "thread.turn.retry" && command.type !== "thread.turn.resend") {
            return undefined;
          }
          const thread = commandReadModel.threads.find((entry) => entry.id === command.threadId);
          const message = thread && findRetryTargetMessage(thread, command);
          return message && (yield* readLastAttempt(command.threadId, message.id));
        });

        // A limit continuation chooses and stamps the account in the same decision.
        // Use one lazy snapshot for both. Dispatch reads it again after startup.
        const routing = yield* Effect.cached(readUsageRouting(envelope.command, lastAttempt));
        const eventBase = yield* decideOrchestrationCommand({
          command: envelope.command,
          readModel: commandReadModel,
          ...(retrySourceProposedPlan !== undefined ? { retrySourceProposedPlan } : {}),
          ...(lastAttempt !== undefined ? { lastAttempt } : {}),
        }).pipe(Effect.provideService(UsageRouting, routing));
        if (
          envelope.command.type === "thread.action.respond" &&
          envelope.command.action !== "dismiss"
        ) {
          yield* verifyReviewInterval(envelope.command);
        }
        const eventBases = Array.isArray(eventBase) ? eventBase : [eventBase];
        const committedCommand = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const committedEvents: OrchestrationEvent[] = [];
              let nextCommandReadModel = commandReadModel;

              const command = envelope.command;
              if (
                command.type === "thread.turn.start" &&
                (command.pullRequestWatchId || command.pullRequestFailure)
              ) {
                yield* claimPullRequestWatch(
                  sql,
                  command,
                  commandReadModel.threads.find((t) => t.id === command.threadId),
                );
              }
              for (const nextEvent of eventBases) {
                let event = nextEvent;
                // Match the inbox before the first check. The newest message
                // by time can be trimmed or followed by one with an older clock.
                if (
                  nextEvent.type === "thread.message-sent" &&
                  nextEvent.payload.scheduledAttention &&
                  !nextCommandReadModel.threads.find((t) => t.id === nextEvent.payload.threadId)
                    ?.scheduledAttention
                ) {
                  const [prior] = yield* sql<{ lastAt: string | null }>`
                    SELECT latest_user_message_at AS lastAt FROM projection_threads
                    WHERE thread_id = ${nextEvent.payload.threadId}
                  `;
                  if (
                    prior?.lastAt &&
                    prior.lastAt !== nextEvent.payload.scheduledAttention.previousUserMessageAt
                  ) {
                    const held = nextEvent.payload.scheduledAttention;
                    event = {
                      ...nextEvent,
                      payload: {
                        ...nextEvent.payload,
                        scheduledAttention: {
                          ...held,
                          previousUserMessageAt: prior.lastAt,
                          previousActivityAt:
                            Date.parse(prior.lastAt) > Date.parse(held.previousActivityAt)
                              ? prior.lastAt
                              : held.previousActivityAt,
                        },
                      },
                    };
                  }
                }
                if (
                  ((nextEvent.type === "thread.turn-completed" &&
                    nextEvent.payload.state === "completed" &&
                    command.type === "thread.turn.complete" &&
                    !command.checkpointFallback) ||
                    (nextEvent.type === "thread.turn-diff-completed" &&
                      nextEvent.payload.completesTurn &&
                      nextEvent.payload.status === "ready" &&
                      command.type === "thread.turn.diff.complete" &&
                      command.confirmedEmptyDiff === true &&
                      nextEvent.payload.files.length === 0)) &&
                  nextCommandReadModel.threads.some(
                    (thread) =>
                      thread.id === nextEvent.payload.threadId &&
                      thread.scheduledAttention?.turnId === nextEvent.payload.turnId &&
                      // Completion commands hydrate Run cards here. The shell omits them.
                      !hasWaitingCommandCard(thread),
                  ) &&
                  (yield* confirmQuietFollowUp(
                    sql,
                    projectionSnapshotQuery,
                    nextEvent.payload.threadId,
                    nextEvent.payload.turnId,
                    nextEvent.type === "thread.turn-diff-completed",
                  ))
                ) {
                  event = { ...nextEvent, payload: { ...nextEvent.payload, quietFollowUp: true } };
                }
                const savedEvent = yield* eventStore.append(
                  withMessageReceipt(event, commandReadModel, envelope),
                );
                nextCommandReadModel = yield* projectEvent(nextCommandReadModel, savedEvent);
                yield* projectionPipeline.projectEvent(savedEvent);
                const cancellation = cancelWatchesForEvent(sql, savedEvent, command);
                if (cancellation) yield* cancellation;
                committedEvents.push(savedEvent);
              }

              const lastSavedEvent = committedEvents.at(-1) ?? null;
              if (lastSavedEvent === null) {
                return yield* new OrchestrationCommandInvariantError({
                  commandType: envelope.command.type,
                  detail: "Command produced no events.",
                });
              }

              if (keepsReceipt) {
                yield* commandReceiptRepository.upsert({
                  commandId: envelope.command.commandId,
                  aggregateKind: lastSavedEvent.aggregateKind,
                  aggregateId: lastSavedEvent.aggregateId,
                  acceptedAt: lastSavedEvent.occurredAt,
                  resultSequence: lastSavedEvent.sequence,
                  status: "accepted",
                  error: null,
                });
              }

              return {
                committedEvents,
                lastSequence: lastSavedEvent.sequence,
                nextCommandReadModel,
              } as const;
            }),
          )
          .pipe(
            Effect.catchTag("SqlError", (sqlError) =>
              Effect.fail(
                toPersistenceSqlError("OrchestrationEngine.processEnvelope:transaction")(sqlError),
              ),
            ),
          );

        commandReadModel = committedCommand.nextCommandReadModel;
        for (const [index, event] of committedCommand.committedEvents.entries()) {
          yield* PubSub.publish(eventPubSub, event);
          if (index === 0) {
            yield* Metric.update(
              Metric.withAttributes(
                orchestrationCommandAckDuration,
                metricAttributes({
                  ...baseMetricAttributes,
                  ackEventType: event.type,
                }),
              ),
              Duration.millis(Math.max(0, (yield* Clock.currentTimeMillis) - envelope.startedAtMs)),
            );
          }
        }
        return { sequence: committedCommand.lastSequence };
      }).pipe(Effect.withSpan(`orchestration.command.${envelope.command.type}`)),
    ).pipe(
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          const processingMs = Math.max(
            0,
            (yield* Clock.currentTimeMillis) - processingStartedAtMs,
          );
          const outcome = Exit.isSuccess(exit)
            ? "success"
            : Cause.hasInterruptsOnly(exit.cause)
              ? "interrupt"
              : "failure";
          yield* Metric.update(
            Metric.withAttributes(
              orchestrationCommandDuration,
              metricAttributes(baseMetricAttributes),
            ),
            Duration.millis(processingMs),
          );
          yield* Metric.update(
            Metric.withAttributes(
              orchestrationCommandsTotal,
              metricAttributes({
                ...baseMetricAttributes,
                outcome,
              }),
            ),
            1,
          );

          if (Exit.isSuccess(exit)) {
            yield* Deferred.succeed(envelope.result, exit.value);
            return;
          }

          const error = Cause.squash(exit.cause) as OrchestrationDispatchError;
          if (!isOrchestrationCommandPreviouslyRejectedError(error)) {
            yield* reconcileReadModelAfterDispatchFailure.pipe(
              Effect.catch(() =>
                Effect.logWarning(
                  "failed to reconcile orchestration read model after dispatch failure",
                ).pipe(
                  Effect.annotateLogs({
                    commandId: envelope.command.commandId,
                    snapshotSequence: commandReadModel.snapshotSequence,
                  }),
                ),
              ),
            );

            if (keepsReceipt && isOrchestrationCommandInvariantError(error)) {
              yield* commandReceiptRepository
                .upsert({
                  commandId: envelope.command.commandId,
                  aggregateKind: aggregateRef.aggregateKind,
                  aggregateId: aggregateRef.aggregateId,
                  acceptedAt: yield* nowIso,
                  resultSequence: commandReadModel.snapshotSequence,
                  status: "rejected",
                  error: error.message,
                })
                .pipe(Effect.catch(() => Effect.void));
            }
          }

          yield* Deferred.fail(envelope.result, error);
        }),
      ),
      Effect.ensuring(endTurn),
    );
  };

  // The window waits for this. `startupReads.test.ts` keeps it off chat history.
  yield* Effect.gen(function* () {
    yield* projectionPipeline.bootstrap;
    if (
      projectionSnapshotQuery.getCommandReadModelShell &&
      projectionSnapshotQuery.getCommandThreadDetails
    ) {
      commandReadModel = yield* projectionSnapshotQuery.getCommandReadModelShell();
      for (const thread of commandReadModel.threads) {
        unhydratedThreadIds.add(thread.id);
      }
    } else {
      commandReadModel = yield* projectionSnapshotQuery.getCommandReadModel();
    }
  }).pipe(timeStartupStep("chatsMs"));

  // A step's pictures are on disk before the command that names them commits.
  // The write began when the command joined the line, so it is mostly done.
  const awaitPictures = (envelope: CommandEnvelope, pictures: PreparedCommand) =>
    Effect.promise(() => pictures.ready).pipe(
      Effect.tap(({ failure }) =>
        failure === undefined
          ? Effect.void
          : Effect.logWarning("kept a picture in the database: its file could not be written", {
              commandId: envelope.command.commandId,
              cause: String(failure),
            }),
      ),
      Effect.map(({ command }): CommandEnvelope => ({ ...envelope, command })),
    );
  const runEnvelope = restartAdmission.guard(processEnvelope);
  const worker = Effect.forever(
    Queue.take(commandQueue).pipe(
      Effect.flatMap((envelope) => {
        const pictures = envelope.pictures;
        return pictures === null
          ? runEnvelope(envelope)
          : awaitPictures(envelope, pictures).pipe(
              Effect.flatMap(runEnvelope),
              Effect.ensuring(Effect.sync(pictures.settle)),
            );
      }),
    ),
  );
  yield* Effect.forkScoped(worker);
  yield* Effect.logDebug("orchestration engine started").pipe(
    Effect.annotateLogs({ sequence: commandReadModel.snapshotSequence }),
  );

  const readEvents: OrchestrationEngineShape["readEvents"] = (fromSequenceExclusive) =>
    eventStore.readFromSequence(fromSequenceExclusive);

  const readThreadEvents: OrchestrationEngineShape["readThreadEvents"] = (input) =>
    eventStore.readThreadEvents(input);

  const dispatch: OrchestrationEngineShape["dispatch"] = (command) =>
    Effect.gen(function* () {
      const result = yield* Deferred.make<
        OrchestrationDispatchResult,
        OrchestrationDispatchError
      >();
      yield* Queue.offer(commandQueue, {
        command,
        pictures: pictureStore.prepare(command),
        result,
        startedAtMs: yield* Clock.currentTimeMillis,
        joined: markCommandLine(),
      });
      return yield* Deferred.await(result);
    });

  const getCommandReceipt: OrchestrationEngineShape["getCommandReceipt"] = (commandId) =>
    commandReceiptRepository.getByCommandId({ commandId });

  return {
    readEvents,
    readThreadEvents,
    dispatch: restartAdmission.guard(dispatch),
    getCommandReceipt,
    // Each access creates a fresh PubSub subscription so that multiple
    // consumers (wsServer, ProviderRuntimeIngestion, CheckpointReactor, etc.)
    // each independently receive all domain events.
    get streamDomainEvents(): OrchestrationEngineShape["streamDomainEvents"] {
      return Stream.fromPubSub(eventPubSub);
    },
    subscribeDomainEvents: Effect.map(PubSub.subscribe(eventPubSub), Stream.fromSubscription),
  } satisfies OrchestrationEngineShape;
});

export const OrchestrationEngineLive = Layer.effect(
  OrchestrationEngineService,
  makeOrchestrationEngine,
).pipe(Layer.provideMerge(PictureStoreLive));
