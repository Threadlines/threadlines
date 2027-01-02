/**
 * ScheduledTasks: this computer's scheduled tasks and the scheduler that runs
 * them.
 *
 * - Every 30 seconds each active task whose next slot has come is claimed in
 *   one transaction (ScheduledTaskRepository.claimSlot): its next slot moves
 *   on and the slot's run row is recorded, launching or skipped. Of several
 *   slots that passed only the latest runs: on time when it is under 90
 *   seconds late, as the one catch-up run when it is under 7 days late; the
 *   slots before it are recorded as one skipped row ("the computer was off
 *   or asleep").
 * - A launching run copies its task's settings into the row, and launches in
 *   stages from that copy alone, with ids derived from its task and slot: a
 *   new thread through the staged ThreadBootstrap (create, worktree, setup,
 *   turn), or a follow-up queued in the task's thread. A crash anywhere
 *   resumes the launch at startup and never makes a second thread or message.
 * - A run ends with the turn its own message started (ScheduledRunTurnEnds),
 *   or, when that is missed (a session that never started, a restart), with
 *   what the thread's turns say when a sweep looks. One whose turn a restart
 *   cut off waits (holdCutRun), then goes on with the message that continues
 *   it, or ends as interrupted.
 * - `scheduled_run_finish` (the run's agent) records whether there was
 *   anything to report; the run's end applies it, and wraps a new thread
 *   that had nothing to report.
 *
 * Runs work while Threadlines is running on this computer; nothing wakes it.
 * A Mac that woke only for upkeep (SystemWake) is about to sleep again, so
 * nothing starts then: due slots stay unclaimed and launches unresumed until
 * it's fully awake, and a slot claimed then is a catch-up run.
 */
import { isDeepStrictEqual } from "node:util";
import {
  type AgentThreadsMode,
  type ChildThreadLaunch,
  type ChildThreadWorkspace,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  type MessageId,
  type ModelSelection,
  type OrchestrationEvent,
  type OrchestrationSession,
  type OrchestrationThreadShell,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScheduledRun,
  type ScheduledRunProblem,
  ScheduledTaskError,
  type ScheduledTask,
  type ScheduledTaskCheckout,
  type ScheduledTaskProblemSummary,
  type ScheduledTaskClientSupport,
  type ScheduledTaskCreateInput,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskGitHubContext,
  type ScheduledTaskGitHubContextInput,
  ScheduledTaskId,
  type ScheduledTaskIdInput,
  type ScheduledTaskListRunsInput,
  type ScheduledTaskListRunsResult,
  type ScheduledTaskListWebhookEventsInput,
  type ScheduledTaskListWebhookEventsResult,
  type ScheduledTaskRequest,
  type ScheduledTaskRespondRequestInput,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskSetSigningSecretInput,
  type ScheduledTaskSigningSecret,
  type ScheduledTaskTarget,
  type ScheduledTaskTestWebhookInput,
  type ScheduledTaskWebhookAddress,
  type ScheduledTaskWebhookEventInput,
  type ScheduledTaskWebhookState,
  type ScheduledTasksSnapshot,
  type ScheduledTaskUpdateInput,
  type ThreadId,
  type ThreadParticipantId,
  TurnId,
  type WebhookEventDetail,
  type WebhookEventRecord,
} from "@threadlines/contracts";
import { exceedsRuntimeMode, saferRuntimeMode } from "@threadlines/shared/runtimeMode";
import {
  hasProviderAuthError,
  PROVIDER_NOT_READY_FIX,
  providerAgentName,
  providerNotReady,
  providerNotReadySentence,
} from "@threadlines/shared/providerAuth";
import { resolveEffectiveSourceControlSettings } from "@threadlines/shared/serverSettings";
import { resolveNewWorktreeBaseBranch } from "@threadlines/shared/git";
import { agentThreadsMode } from "@threadlines/shared/serverSettings";
import { activeParticipants } from "@threadlines/shared/threadParticipants";
import {
  cadenceSaveRefusal,
  compileCadence,
  describeCadence,
  dueSlots,
  formatWallTime,
  nextSlotOf,
  sameCadence,
  SCHEDULED_TASK_CATCH_UP_WINDOW_MS,
  SCHEDULED_TASK_ON_TIME_MS,
  upcomingSlots,
} from "@threadlines/shared/scheduledTasks";
import { webhookCadenceProblem, webhookKeptHeaders } from "@threadlines/shared/webhookTasks";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { restartAdmission } from "../fleet/restartAdmission.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  ScheduledRunTurnEnds,
  type ScheduledRunTurnEndsShape,
} from "../orchestration/Services/ScheduledRunTurnEnds.ts";
import {
  ScheduledTaskNotes,
  type ScheduledTaskNotesShape,
} from "../orchestration/Services/ScheduledTaskNotes.ts";
import { ThreadBootstrap } from "../orchestration/Services/ThreadBootstrap.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import { checkpointHandover } from "../orchestration/checkpointHandover.ts";
import { derivedUuid } from "../orchestration/childRequestIds.ts";
import { isLinkFenced } from "../orchestration/linkFence.ts";
import { isScheduledTaskError, makeTaskDeletion, type DeleteProposal } from "./taskDeletion.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { SystemWake } from "../power/Services/SystemWake.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { RelayHooks } from "../relay/RelayHooks.ts";
import { EventTaskHookRefusal, makeEventTaskHooks } from "./EventTaskHooks.ts";
import {
  isWorkingRun,
  type ScheduledRunLaunch,
  type ScheduledRunRow,
  type ScheduledTaskChange,
  ScheduledTaskRepository,
  type ScheduledTaskRepositoryShape,
  type ScheduledTaskRequestRow,
  type ScheduledTaskRow,
  validRunProblems,
  WORKING_RUN_STATUSES,
} from "./ScheduledTaskRepository.ts";
import { makeWebhookEvents, type WebhookEvents } from "./WebhookEvents.ts";
import { type TaskWebhookRow, WebhookTaskRepository } from "./WebhookTaskRepository.ts";
import {
  scheduledRunCommandId,
  scheduledRunKey,
  scheduledRunMessageId,
  scheduledRunThreadId,
} from "./scheduledRunIds.ts";

/** How often the scheduler looks for due slots and finished runs. */
export const SCHEDULER_TICK = Duration.seconds(30);
/** Pre-warm upcoming scheduled tasks within this lead window before their slot fires. */
const UPCOMING_WARM_UP_LEAD_MS = 45_000;
/** Cap burst stagger steps so large simultaneous bursts never wait more than ~2 seconds. */
const MAX_BURST_STAGGER_SLOTS = 8;
/**
 * Delay between consecutive launches claimed in the same scheduler tick burst
 * (for example, 2-3 recurring tasks firing on the same :00/:15/:30/:45 mark) so
 * their cold starts and git checkpoints do not pile up synchronously.
 */
export const ScheduledLaunchBurstStagger = Context.Reference<Duration.Duration>(
  "threadlines/ScheduledLaunchBurstStagger",
  { defaultValue: () => Duration.millis(250) },
);

/**
 * Best-effort hint emitted shortly before a scheduled task's slot fires so
 * `ProviderCommandReactor` can pre-warm the target session and scratch index.
 */
export type ScheduledWarmUpHint =
  | {
      readonly kind: "thread";
      readonly taskId: ScheduledTaskId;
      readonly slotUtc: string;
      readonly threadId: ThreadId;
      readonly participantId: ThreadParticipantId | null;
      readonly modelSelection: ModelSelection;
      readonly runtimeMode: RuntimeMode;
    }
  | {
      readonly kind: "new_thread";
      readonly taskId: ScheduledTaskId;
      readonly slotUtc: string;
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly checkout: ScheduledTaskCheckout;
      readonly modelSelection: ModelSelection;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    };
/** A relay connection down this long, with an event task waiting, is shown on the page. */
const EVENTS_UNREACHABLE_AFTER_MS = 10 * 60_000;
/** A run whose turn never started, with its thread idle this long, has failed. */
const NEVER_STARTED_GRACE_MS = 60_000;
/** Give a slow final capture time to arrive after the provider reports idle. */
export const SCHEDULED_CAPTURE_GRACE_MS = 2 * 60_000;
/** Only the scheduler's missing end can release a queue after an error. */
export const scheduledMissingEndId = (threadId: ThreadId, turnId: TurnId) =>
  CommandId.make(`server:scheduled-missing-end:${derivedUuid(threadId, turnId)}`);
const GIT_TIMEOUT_MS = 60_000;
/** An agent's change that nobody answered within a day expires. */
const REQUEST_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_RUN_PAGE = 50;
/** Drivers that take the Threadlines tools on every session (ACP agents only sometimes). */
const NATIVE_TOOL_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
  "cursor",
  "opencode",
  "muse",
  "pi",
]);

export const SKIP_REASON_MISSED = "The computer was off or asleep.";

/** Why a run for a room agent that left the thread never ran. */
const AGENT_LEFT = "Its agent left the thread.";

/** Why a task for a room agent that left stopped, and what the user does about it. */
const AGENT_LEFT_TASK = "Its agent left the thread. Pick another agent or remove the task.";

/** What the user does about a task whose schedule stopped making sense. */
const FIX_SCHEDULE = "Edit it to fix the schedule.";

/** Whether a run's target names a room agent that is no longer in the thread. */
const agentLeft = (
  thread: Pick<OrchestrationThreadShell, "participants">,
  target: ScheduledTaskTarget,
) =>
  target.kind === "thread" &&
  target.participantId !== undefined &&
  !activeParticipants(thread).some((entry) => entry.id === target.participantId);

/**
 * A session's error as one plain sentence for the run's history: its first
 * line, without the error class and call-site prefixes a provider adds
 * ("ProviderValidationError: ... startSession: Provider instance 'codex' is
 * disabled" reads "Provider instance 'codex' is disabled").
 */
export const plainRunError = (error: string | null | undefined, fallback: string): string => {
  const firstLine = error?.split("\n")[0]?.trim() ?? "";
  if (firstLine.length === 0) return fallback;
  const parts = firstLine.split(": ");
  const last = parts.at(-1)?.trim() ?? "";
  const plain = last.length >= 12 ? last : firstLine;
  return plain.length > 300 ? `${plain.slice(0, 297)}...` : plain;
};
const missedReason = (count: number) =>
  count === 1 ? SKIP_REASON_MISSED : `Missed ${count} runs while the computer was off or asleep.`;

export interface ScheduledTasksShape {
  readonly snapshot: Effect.Effect<ScheduledTasksSnapshot, ScheduledTaskError>;
  /** The snapshot now, then again after every change. */
  readonly changes: Stream.Stream<ScheduledTasksSnapshot, ScheduledTaskError>;
  /** Upcoming scheduled slots entering their pre-warm lead window. */
  readonly upcomingWarmUps?: Stream.Stream<ScheduledWarmUpHint>;
  readonly listRuns: (
    input: ScheduledTaskListRunsInput,
  ) => Effect.Effect<ScheduledTaskListRunsResult, ScheduledTaskError>;
  readonly create: (
    input: ScheduledTaskCreateInput,
  ) => Effect.Effect<ScheduledTask, ScheduledTaskError>;
  readonly update: (
    input: ScheduledTaskUpdateInput,
  ) => Effect.Effect<ScheduledTask, ScheduledTaskError>;
  /**
   * Deletes a task and its history. Returns the threads its runs started
   * (never a continued thread) that exist, for `archiveRunThreads`.
   */
  readonly remove: (
    input: ScheduledTaskDeleteInput,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ScheduledTaskError>;
  readonly runNow: (
    input: ScheduledTaskRunNowInput,
  ) => Effect.Effect<ScheduledRun, ScheduledTaskError>;
  /**
   * An agent's change to the tasks (schedule_create, schedule_update, schedule_delete),
   * checked first: applied at once (`auto`) or recorded for the user to
   * answer (`ask`). Deletion always asks and shares one request id per
   * thread and turn. Other changes get one id per distinct call.
   */
  readonly propose: (input: {
    readonly requestId: string;
    readonly threadId: ThreadId;
    /** The room agent asking; null for the thread's own. */
    readonly participantId: ThreadParticipantId | null;
    /**
     * "Agents can start threads", read live: after the change is checked
     * and right before it is written, so a setting changed meanwhile wins.
     */
    readonly mode: Effect.Effect<AgentThreadsMode>;
    /** The asking agent's own access: a task with more is the user's to change. */
    readonly callerRuntimeMode: RuntimeMode;
    /** Deletion always asks, including in Automatic mode. */
    readonly change: ScheduledTaskChange | DeleteProposal;
  }) => Effect.Effect<
    | { readonly outcome: "off" }
    | { readonly outcome: "applied"; readonly task: ScheduledTask }
    | {
        readonly outcome: "asked_user";
        readonly requestId: string;
        /** The task the card is about. */
        readonly taskId: ScheduledTaskId;
        readonly name: string;
      },
    ScheduledTaskError
  >;
  /**
   * What the user answered to one agent's changes since its last turn: one
   * line each, for that turn to carry (ScheduledTaskNotes).
   */
  readonly pendingNotes: ScheduledTaskNotesShape["pendingFor"];
  /** Those answers went out with a turn the provider took. */
  readonly notesDelivered: ScheduledTaskNotesShape["delivered"];
  /** The threads whose agent's change waits for the user; none on a failed read. */
  readonly waitingThreadIds: Effect.Effect<ReadonlySet<ThreadId>>;
  /** The user allows or denies an agent's change. */
  readonly respondRequest: (
    input: ScheduledTaskRespondRequestInput,
  ) => Effect.Effect<void, ScheduledTaskError>;
  /** A task by id, as the snapshot has it. */
  readonly getTask: (
    id: ScheduledTaskId,
  ) => Effect.Effect<ScheduledTask | undefined, ScheduledTaskError>;
  /**
   * What a run's agent said (`scheduled_run_finish`), from the turn
   * `turnId` in `threadId`. Accepted only from the run's own turn: the turn
   * its message started.
   */
  readonly recordFinish: (input: {
    readonly dispatchMessageId?: MessageId;
    readonly participantId?: ThreadParticipantId | null;
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly nothingToReport: boolean;
    readonly summary: string | null;
    readonly problems?: ReadonlyArray<ScheduledRunProblem> | undefined;
  }) => Effect.Effect<
    "recorded" | "recorded_with_problems" | "not_a_run" | "not_this_turn" | "already_ended"
  >;
  /**
   * Whether the run `messageId` started has nothing to report, which its
   * agent can say before the turn ends. False on a failed read.
   */
  readonly nothingToReport: (threadId: ThreadId, messageId: MessageId) => Effect.Effect<boolean>;
  readonly beforeCaptureEnd: ScheduledRunTurnEndsShape["beforeCaptureEnd"];
  readonly onTurnEnd: ScheduledRunTurnEndsShape["onTurnEnd"];
  /**
   * Which threads still have a turn a restart cut off to be continued or
   * noted. A run for one of them launches on a later pass: sent now, it would
   * take that turn's place.
   */
  readonly waitForThreads: (waiting: (threadId: ThreadId) => boolean) => Effect.Effect<void>;
  /**
   * A restart cut off the turn one of `messageIds` started. The run it
   * belongs to is left as it is until `cutRunDealtWith`. Called before
   * `start`, whose first pass would end it. Its task, or null for a turn that
   * is no run's.
   */
  readonly holdCutRun: (input: {
    readonly threadId: ThreadId;
    readonly messageIds: ReadonlyArray<MessageId>;
  }) => Effect.Effect<ScheduledTaskId | null>;
  /**
   * The held run goes on with the turn `continuedWith` starts, or (null) ends
   * as interrupted. `turnId` is the turn that was cut off, null when its
   * agent hadn't taken it yet.
   */
  readonly cutRunDealtWith: (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId | null;
    readonly continuedWith: MessageId | null;
  }) => Effect.Effect<void>;
  // Event tasks ---------------------------------
  /** An event task's addresses: through the relay (once it gave one), and on this computer. */
  readonly webhookAddress: (
    input: ScheduledTaskIdInput,
  ) => Effect.Effect<ScheduledTaskWebhookAddress, ScheduledTaskError>;
  /** A new address; the old one stops taking events at once. */
  readonly rotateWebhookAddress: (
    input: ScheduledTaskIdInput,
  ) => Effect.Effect<ScheduledTaskWebhookAddress, ScheduledTaskError>;
  /** A new signing secret, given or generated (a generated one comes back, this once). */
  readonly setWebhookSigningSecret: (
    input: ScheduledTaskSetSigningSecretInput,
  ) => Effect.Effect<ScheduledTaskSigningSecret, ScheduledTaskError>;
  readonly revealWebhookSigningSecret: (
    input: ScheduledTaskIdInput,
  ) => Effect.Effect<ScheduledTaskSigningSecret, ScheduledTaskError>;
  /** A project's GitHub repository and who `gh` is signed in as. */
  readonly gitHubContext: (
    input: ScheduledTaskGitHubContextInput,
  ) => Effect.Effect<ScheduledTaskGitHubContext, ScheduledTaskError>;
  /** "Add to GitHub": a webhook on the task's repository. */
  readonly connectGitHub: (
    input: ScheduledTaskIdInput,
  ) => Effect.Effect<ScheduledTask, ScheduledTaskError>;
  /** Removes the webhook Threadlines added on GitHub; the task keeps its address. */
  readonly disconnectGitHub: (
    input: ScheduledTaskIdInput,
  ) => Effect.Effect<ScheduledTask, ScheduledTaskError>;
  /** "Got it" on a changed address: the user has given the sender the new one. */
  readonly dismissWebhookAddressChange: (
    input: ScheduledTaskIdInput,
  ) => Effect.Effect<ScheduledTask, ScheduledTaskError>;
  readonly listWebhookEvents: (
    input: ScheduledTaskListWebhookEventsInput,
  ) => Effect.Effect<ScheduledTaskListWebhookEventsResult, ScheduledTaskError>;
  readonly webhookEvent: (
    input: ScheduledTaskWebhookEventInput,
  ) => Effect.Effect<WebhookEventDetail, ScheduledTaskError>;
  /** "Send a test event": a dry run unless `startRun`. */
  readonly testWebhook: (
    input: ScheduledTaskTestWebhookInput,
  ) => Effect.Effect<WebhookEventDetail, ScheduledTaskError>;
  /** "Run with this event": the event again, as a new one past the duplicate check. */
  readonly runWithWebhookEvent: (
    input: ScheduledTaskWebhookEventInput,
  ) => Effect.Effect<WebhookEventRecord, ScheduledTaskError>;
  /**
   * An event sent to this computer's own port (`/api/hooks/{task}/{token}`):
   * the HTTP status to answer. The body is read only once the token passed.
   */
  readonly receiveLocalEvent: (input: {
    readonly taskId: string;
    readonly token: string;
    readonly method: string;
    readonly query: string;
    readonly headers: Readonly<Record<string, string | undefined>>;
    readonly contentLength: number | null;
    readonly readBody: Effect.Effect<Uint8Array, "too_large">;
  }) => Effect.Effect<202 | 404 | 413 | 429 | 503>;
  /**
   * One scheduler pass now: runs that ended, then due slots, then launches to
   * resume, then every event task's queue.
   */
  readonly tick: Effect.Effect<void>;
  /** Settle what the previous process left, then tick every 30 seconds. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class ScheduledTasks extends Context.Service<ScheduledTasks, ScheduledTasksShape>()(
  "threadlines/scheduled/ScheduledTasks",
) {}

const taskError = (detail: string) => new ScheduledTaskError({ detail });

/** Why an agent's change to a task waits for the user even when agents may act alone. */
const ABOVE_CALLER_DETAIL = "This task runs with more access than the agent asking to change it.";

/** An edit that only pauses the task. */
const isPauseOnly = (input: ScheduledTaskUpdateInput): boolean =>
  input.status === "paused" &&
  Object.entries(input).every(
    ([key, value]) => key === "id" || key === "status" || value === undefined,
  );

/** Why an agent's change to an event task is refused. */
export const AGENT_EVENT_CREATE = "Only a person can set up an event task.";
export const AGENT_EVENT_CONVERT = "Only a person can make a task start on events.";
export const AGENT_EVENT_CHANGE =
  "Only a person can change an event task. Agents can pause or resume it.";

/**
 * The one check on an agent's change to the tasks, where it enters (before it
 * is asked about or applied) and again when a person allows it: agents never
 * set up an event task, never turn a task into one, and change one only by
 * pausing or resuming it. `current` is the task an update changes, as it is
 * now. Null when the change may go on.
 */
export const refuseAgentEventChange = (
  current: Pick<ScheduledTaskRow, "cadence"> | null,
  proposed: ScheduledTaskChange,
): string | null => {
  if (proposed.kind === "create") {
    return proposed.draft.cadence.kind === "webhook" ? AGENT_EVENT_CREATE : null;
  }
  if (current?.cadence.kind === "webhook") {
    const onlyStatus = Object.entries(proposed.input).every(
      ([key, value]) => key === "id" || key === "status" || value === undefined,
    );
    return onlyStatus ? null : AGENT_EVENT_CHANGE;
  }
  return proposed.input.cadence?.kind === "webhook" ? AGENT_EVENT_CONVERT : null;
};

/**
 * The snapshot as a client sees it: one that can't show event tasks (no
 * "webhook" in `supports`, an app older than them) gets none, and no event
 * run as a task's last run, so it never meets a cadence or trigger it can't
 * read.
 */
export const snapshotForClient = (
  snapshot: ScheduledTasksSnapshot,
  supports: ScheduledTaskClientSupport | undefined,
  deleteRequests = false,
): ScheduledTasksSnapshot => {
  // Older clients only understand create/update and have a generic Allow button.
  const requests = deleteRequests
    ? snapshot.requests
    : snapshot.requests.filter((request) => request.action !== "delete");
  return supports?.includes("webhook") === true
    ? { ...snapshot, requests }
    : {
        requests,
        timeZone: snapshot.timeZone,
        tasks: snapshot.tasks.flatMap((task) => {
          if (task.cadence.kind === "webhook") return [];
          const { webhook: _webhook, ...rest } = task;
          return [
            rest.lastRun?.trigger === "webhook" || rest.lastRun?.event !== undefined
              ? { ...rest, lastRun: null }
              : rest,
          ];
        }),
      };
};

/** Headers an event task's hook may keep beyond the usual ones (RelayHookKeptHeaders). */
const MAX_KEPT_HEADERS = 32;

/** Tries at saving an edit over a task other writes keep moving. */
const SAVE_ATTEMPTS = 3;
const KEPT_CHANGING = "The task kept changing while it was being saved. Try again.";

/** An edit's save lost to another write: its transaction rolls back. */
class EditLost extends Data.TaggedError("EditLost")<{}> {}

const toRun = (row: ScheduledRunRow): ScheduledRun => {
  const problems = validRunProblems(row);
  return {
    taskId: row.taskId,
    slotUtc: row.slotUtc,
    trigger: row.trigger,
    status: row.status,
    reason: row.reason,
    threadId: row.threadId,
    summary: row.summary,
    ...(problems.length > 0 ? { problems } : {}),
    ...(row.launch?.event !== undefined ? { event: row.launch.event } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
};

/** An event task's address and connection, as the snapshot shows them. */
const webhookState = (
  address: TaskWebhookRow | undefined,
  signingSecretSet: boolean,
  extra: { readonly githubProblem: string | null; readonly eventsChangedAt: string | null } = {
    githubProblem: null,
    eventsChangedAt: null,
  },
): ScheduledTaskWebhookState => ({
  address: address?.relayUrl != null ? "ready" : "waiting_for_relay",
  addressChanged: address?.addressChanged ?? false,
  github: address?.githubHookId != null,
  signingSecretSet,
  lastEventAt: address?.lastEventAt ?? null,
  ...(extra.githubProblem !== null ? { githubProblem: extra.githubProblem } : {}),
  // The address row changes with every change to the address (and a few
  // others): reason enough to read it again.
  ...(address !== undefined ? { addressVersion: address.updatedAt } : {}),
  ...(extra.eventsChangedAt !== null ? { eventsChangedAt: extra.eventsChangedAt } : {}),
});

/** Only show instructions for the task and history the user would remove. */
const toRequest = (
  row: ScheduledTaskRequestRow,
  tasks: ReadonlyArray<ScheduledTaskRow>,
  historyKeys: ReadonlyMap<ScheduledTaskId, string | null>,
): ScheduledTaskRequest => {
  const change = row.payload.change;
  const review =
    change.kind === "delete" && historyKeys.get(change.review.id) === change.historyKey
      ? change.review
      : undefined;
  const task =
    review && tasks.find((entry) => entry.id === review.id && entry.revision === review.revision);
  return {
    requestId: row.requestId,
    threadId: row.threadId,
    action: row.action,
    taskId: row.taskId,
    name: row.payload.name,
    details: row.payload.details,
    createdAt: row.createdAt,
    ...(review && task ? { deletion: { ...review, prompt: task.prompt } } : {}),
  };
};

/** What a new task would be, in plain lines for the user's yes. */
const createDetails = (row: ScheduledTaskRow): ReadonlyArray<string> => [
  describeCadence(row.cadence),
  row.target.kind === "thread"
    ? "Each run continues this thread"
    : row.checkout === "worktree"
      ? "Each run starts a new thread in a new worktree"
      : "Each run starts a new thread in the project folder",
  `Instructions: ${row.prompt.length > 160 ? `${row.prompt.slice(0, 157)}...` : row.prompt}`,
];

/** What an edit would change, in plain lines for the user's yes. */
const updateDetails = (current: ScheduledTaskRow, row: ScheduledTaskRow): ReadonlyArray<string> => {
  const lines: Array<string> = [];
  if (row.name !== current.name) lines.push(`Rename it from "${current.name}"`);
  // A done task made active again is rescheduled: its new schedule says so.
  if (row.status !== current.status && current.status !== "done") {
    lines.push(row.status === "paused" ? "Pause it" : "Resume it");
  }
  const schedule = describeCadence(row.cadence);
  if (schedule !== describeCadence(current.cadence)) {
    lines.push(`Run it ${schedule.charAt(0).toLowerCase()}${schedule.slice(1)}`);
  }
  if (row.timeZone !== current.timeZone) lines.push(`Use the ${row.timeZone} time zone`);
  if (row.prompt !== current.prompt) {
    lines.push(
      `New instructions: ${row.prompt.length > 160 ? `${row.prompt.slice(0, 157)}...` : row.prompt}`,
    );
  }
  if (row.checkout !== current.checkout) {
    lines.push(row.checkout === "worktree" ? "Run in a new worktree" : "Run in the project folder");
  }
  return lines.length > 0 ? lines : ["No change"];
};

const toTask = (
  row: ScheduledTaskRow,
  summary:
    | {
        readonly last: ScheduledRunRow | null;
        readonly working: number;
        readonly recentProblems?: ScheduledTaskProblemSummary | null;
      }
    | undefined,
  webhook?: ScheduledTaskWebhookState,
): ScheduledTask => ({
  id: row.id,
  name: row.name,
  prompt: row.prompt,
  projectId: row.projectId,
  checkout: row.checkout,
  modelSelection: row.modelSelection,
  runtimeMode: row.runtimeMode,
  interactionMode: row.interactionMode,
  cadence: row.cadence,
  timeZone: row.timeZone,
  target: row.target,
  status: row.status,
  error: row.error,
  nextRunAt: row.status === "active" ? row.nextSlotUtc : null,
  lastRun: summary?.last ? toRun(summary.last) : null,
  ...(summary?.recentProblems != null ? { recentProblems: summary.recentProblems } : {}),
  workingRuns: summary?.working ?? 0,
  originThreadId: row.originThreadId,
  ...(row.cadence.kind === "webhook" ? { webhook: webhook ?? webhookState(undefined, false) } : {}),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const launchOf = (task: ScheduledTaskRow, projectRoot: string | null): ScheduledRunLaunch => ({
  taskName: task.name,
  prompt: task.prompt,
  projectId: task.projectId,
  checkout: task.checkout,
  workspace: null,
  modelSelection: task.modelSelection,
  runtimeMode: task.runtimeMode,
  interactionMode: task.interactionMode,
  target: task.target,
  projectRoot,
});

/**
 * The first message of a new-thread run: a short note, then the task's own
 * words. An event run's message was rendered from its event when claimed.
 */
export const runMessageText = (launch: ScheduledRunLaunch, withFinishTool: boolean) =>
  launch.event !== undefined
    ? launch.prompt
    : [
        `Scheduled task: ${launch.taskName}.${
          withFinishTool
            ? " If there is nothing to report, call scheduled_run_finish with nothing_to_report: true. If broken credentials, missing environment setup, an unclear task, or a failing tool got in the way, call scheduled_run_finish with problems."
            : ""
        }`,
        "",
        launch.prompt,
      ].join("\n");

const make = Effect.gen(function* () {
  const repo = yield* ScheduledTaskRepository;
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const bootstrap = yield* ThreadBootstrap;
  const turns = yield* ProjectionTurnRepository;
  const providers = yield* ProviderRegistry;
  const git = yield* GitVcsDriver;
  const gitWorkflow = yield* GitWorkflowService;
  const settings = yield* ServerSettingsService;
  const environment = yield* ServerEnvironment;
  const webhooks = yield* WebhookTaskRepository;
  const relayHooks = yield* RelayHooks;
  const systemWake = yield* SystemWake;
  const burstStagger = yield* ScheduledLaunchBurstStagger;
  /** When the relay connection went down while an event task existed; null while up. */
  let relayDownSince: number | null = null;
  let eventsUnreachable = false;

  const changed = yield* PubSub.sliding<void>(1);
  const notify = PubSub.publish(changed, undefined).pipe(Effect.asVoid);
  const warmUpHints = yield* PubSub.sliding<ScheduledWarmUpHint>(64);
  const upcomingWarmUps: ScheduledTasksShape["upcomingWarmUps"] = Stream.fromPubSub(warmUpHints);
  const hooks = yield* makeEventTaskHooks(notify);

  /** Launches running in this process, so a tick never starts a second one. */
  const launching = new Set<string>();
  /**
   * Runs whose turn a restart cut off: nothing settles or launches them
   * (holdCutRun). `continuedWith` is the message each goes on with, once known.
   */
  const cutRuns = new Map<
    string,
    { readonly run: ScheduledRunRow; readonly continuedWith: MessageId | null }
  >();
  /** Threads a run isn't sent into yet (waitForThreads). */
  let threadWaits: (threadId: ThreadId) => boolean = () => false;
  const waitForThreads: ScheduledTasksShape["waitForThreads"] = (waiting) =>
    Effect.sync(() => {
      threadWaits = waiting;
    });
  /** Slots we already emitted a pre-warm hint for, mapped to their UTC slot timestamp. */
  const warmedSlots = new Map<string, number>();
  /** Threads with a run still working: the domain events worth reading. */
  let workingThreads = new Set<ThreadId>();

  const runKey = (run: Pick<ScheduledRunRow, "taskId" | "slotUtc">) =>
    `${run.taskId}\u0000${run.slotUtc}`;

  const nowMillis = Clock.currentTimeMillis;
  const nowIso = Effect.map(nowMillis, (millis) => new Date(millis).toISOString());

  const storageError = (what: string) => () => taskError(`Couldn't ${what}.`);

  const refreshWorkingThreads = repo.listWorkingRunRefs.pipe(
    Effect.map((runs) => {
      workingThreads = new Set(
        runs.flatMap((run) => (run.threadId !== null ? [run.threadId] : [])),
      );
    }),
    Effect.ignore,
  );

  /** After any write: the index of working threads, and the clients' snapshot. */
  const changedRuns = refreshWorkingThreads.pipe(Effect.andThen(notify));

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  /** Each event task's address and connection, by task. */
  const webhookStates = Effect.gen(function* () {
    const [addresses, withSecret, problems, eventsChanged] = yield* Effect.all([
      webhooks.listTaskWebhooks,
      webhooks.tasksWithSecret,
      hooks.githubProblems,
      webhooks.eventsChangedAt,
    ]);
    const byTask = new Map(addresses.map((address) => [address.taskId, address]));
    return (taskId: ScheduledTaskId) =>
      webhookState(byTask.get(taskId), withSecret.has(taskId), {
        githubProblem: problems.get(taskId) ?? null,
        eventsChangedAt: eventsChanged.get(taskId) ?? null,
      });
  });

  const snapshot: ScheduledTasksShape["snapshot"] = Effect.gen(function* () {
    const [tasks, summaries, requests, states] = yield* Effect.all([
      repo.listTasks,
      repo.runSummaries,
      repo.listWaitingRequests,
      webhookStates,
    ]);
    // Run now and edits to older run records can leave the task revision unchanged.
    // Check only pending deletions and share the result across chats on this snapshot.
    const historyKeys = new Map<ScheduledTaskId, string | null>();
    for (const { payload } of requests) {
      const { change } = payload;
      if (change.kind !== "delete") continue;
      const { id, revision, lastRunAt } = change.review;
      if (historyKeys.has(id)) continue;
      const summary = summaries.get(id);
      if (
        summary?.working ||
        (summary?.last?.slotUtc ?? null) !== lastRunAt ||
        !tasks.some((task) => task.id === id && task.revision === revision)
      )
        continue;
      const history = yield* repo.deletionHistory(id).pipe(Effect.orElseSucceed(() => null));
      historyKeys.set(
        id,
        history && !history.busy && !history.hasEvents ? history.historyKey : null,
      );
    }
    return {
      tasks: tasks.map((task) => toTask(task, summaries.get(task.id), states(task.id))),
      requests: requests.map((request) => toRequest(request, tasks, historyKeys)),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(eventsUnreachable ? { eventsUnreachable: true } : {}),
    };
  }).pipe(Effect.mapError(storageError("read the scheduled tasks")));

  /** A task as the snapshot shows it, just after a write. */
  const savedTask = (row: ScheduledTaskRow) =>
    Effect.gen(function* () {
      const summaries = yield* repo.runSummaries.pipe(Effect.orElseSucceed(() => new Map()));
      const states = yield* webhookStates.pipe(Effect.orElseSucceed(() => null));
      return toTask(row, summaries.get(row.id), states?.(row.id));
    });

  const getTask: ScheduledTasksShape["getTask"] = (id) =>
    snapshot.pipe(Effect.map((current) => current.tasks.find((task) => task.id === id)));

  const changes: ScheduledTasksShape["changes"] = Stream.concat(
    Stream.make(undefined),
    Stream.fromPubSub(changed),
  ).pipe(
    Stream.debounce(Duration.millis(100)),
    Stream.mapEffect(() => snapshot),
  );

  const listRuns: ScheduledTasksShape["listRuns"] = (input) =>
    Effect.gen(function* () {
      const limit = Math.min(input.limit ?? DEFAULT_RUN_PAGE, 200);
      // A client that can't show event tasks gets none of their runs.
      const withEvents = input.supports?.includes("webhook") === true;
      if (!withEvents) {
        const task = yield* repo.getTask(input.id);
        if (Option.isSome(task) && task.value.cadence.kind === "webhook") {
          return { runs: [], hasMore: false };
        }
      }
      const rows = yield* repo.listRuns({
        taskId: input.id,
        before: input.before,
        limit: limit + 1,
        withoutEvents: !withEvents,
      });
      return { runs: rows.slice(0, limit).map(toRun), hasMore: rows.length > limit };
    }).pipe(Effect.mapError(storageError("read the task's runs")));

  // ---------------------------------------------------------------------------
  // Saving
  // ---------------------------------------------------------------------------

  const readThread = (threadId: ThreadId) =>
    snapshots.listThreadShells({ threadIds: [threadId], includeArchived: true }).pipe(
      Effect.map((threads) => {
        const shell = threads[0];
        return shell === undefined ? undefined : { ...shell, deletedAt: null as string | null };
      }),
      Effect.orElseSucceed(() => undefined),
    );

  const hasThreadMessage = (threadId: ThreadId, messageId: MessageId) =>
    snapshots.getThreadMessage({ threadId, messageId }).pipe(Effect.map(Option.isSome));

  const readProject = (projectId: ProjectId) =>
    snapshots.getProjectShellById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );

  /** The task's next slot after `now`, or why it can't be saved. */
  const firstSlot = (task: Pick<ScheduledTaskRow, "cadence" | "timeZone">, now: number) => {
    const refusal = cadenceSaveRefusal(task.cadence, task.timeZone, new Date(now));
    if (refusal !== null) return Result.fail(refusal);
    const next = upcomingSlots(task.cadence, task.timeZone, new Date(now), 1);
    return Result.isFailure(next)
      ? Result.fail(next.failure)
      : Result.succeed(next.success[0]?.toISOString() ?? null);
  };

  /** Refuses a task whose project, agent or thread this computer doesn't have. */
  const checkDraft = (task: ScheduledTaskRow) =>
    Effect.gen(function* () {
      if (task.cadence.kind === "webhook") {
        const problem = webhookCadenceProblem(task.cadence, task.prompt);
        if (problem !== null) return yield* taskError(problem);
        // The relay keeps at most this many extra headers per hook (RelayHookKeptHeaders).
        if (webhookKeptHeaders(task.cadence, task.prompt).length > MAX_KEPT_HEADERS) {
          return yield* taskError(
            `This task reads too many different headers. Use at most ${MAX_KEPT_HEADERS}.`,
          );
        }
      }
      const project = yield* readProject(task.projectId);
      if (project === undefined) {
        return yield* taskError("That project isn't on this computer.");
      }
      if (project.kind === "general-chat" && task.checkout === "worktree") {
        return yield* taskError("General Chats has no repository to make a worktree in.");
      }
      const all = yield* providers.getProviders;
      const matchedProvider = all.find(
        (provider) => provider.instanceId === task.modelSelection.instanceId,
      );
      if (
        !matchedProvider ||
        !matchedProvider.enabled ||
        matchedProvider.availability === "unavailable"
      ) {
        return yield* taskError("That agent isn't set up on this computer.");
      }
      if (task.target.kind === "thread") {
        const thread = yield* readThread(task.target.threadId);
        if (thread === undefined || thread.deletedAt !== null || thread.archivedAt !== null) {
          return yield* taskError("The thread it should continue isn't open on this computer.");
        }
        if (thread.projectId !== task.projectId) {
          return yield* taskError("The thread it should continue is in another project.");
        }
        if (isLinkFenced(thread)) {
          return yield* taskError(
            (thread.remoteOrigin ?? null) !== null
              ? "A thread another computer started can't be continued on a schedule."
              : "A thread that moved here can't be continued on a schedule until you send it a message here.",
          );
        }
        if (agentLeft(thread, task.target)) return yield* taskError(AGENT_LEFT_TASK);
      }
    });

  /** The task with its schedule worked out from now: active, paused, or an error. */
  const scheduled = (
    task: ScheduledTaskRow,
    now: number,
  ): Effect.Effect<ScheduledTaskRow, ScheduledTaskError> => {
    // One that won't run (paused) needs a schedule that parses, not a next
    // run: a one-time task whose time passed can still be paused.
    if (task.status !== "active") {
      const compiled = compileCadence(task.cadence, task.timeZone);
      return Result.isFailure(compiled)
        ? Effect.fail(taskError(compiled.failure))
        : Effect.succeed({ ...task, error: null, nextSlotUtc: null });
    }
    const first = firstSlot(task, now);
    if (Result.isFailure(first)) return Effect.fail(taskError(first.failure));
    return Effect.succeed({
      ...task,
      error: null,
      nextSlotUtc: task.status === "active" ? first.success : null,
    });
  };

  /**
   * A new task from its settings, checked and scheduled from now; not saved.
   * `origin` is the thread whose agent set it up, if one did.
   */
  const prepareCreate = (
    input: ScheduledTaskCreateInput,
    now: number,
    made?: { readonly id: ScheduledTaskId; readonly origin: ThreadId },
  ) =>
    Effect.gen(function* () {
      const at = new Date(now).toISOString();
      const draft: ScheduledTaskRow = {
        ...input,
        id: made?.id ?? ScheduledTaskId.make(crypto.randomUUID()),
        status: "active",
        error: null,
        nextSlotUtc: null,
        originThreadId: made?.origin ?? null,
        revision: 0,
        createdAt: at,
        updatedAt: at,
      };
      yield* checkDraft(draft);
      return yield* scheduled(draft, now);
    });

  /** A task as an edit leaves it, checked and scheduled; not saved. */
  const prepareUpdate = (
    input: ScheduledTaskUpdateInput,
    now: number,
    /**
     * Refuses the edit from the very read it is worked out from (and saved
     * over, at its revision): an agent's change to a task that is an event
     * task in that read.
     */
    guard?: (current: ScheduledTaskRow) => string | null,
  ) =>
    Effect.gen(function* () {
      const found = yield* repo
        .getTask(input.id)
        .pipe(Effect.mapError(storageError("read the task")));
      if (Option.isNone(found)) return yield* taskError("That task was deleted.");
      const current = found.value;
      const refusal = guard?.(current) ?? null;
      if (refusal !== null) return yield* taskError(refusal);
      const { id: _id, status, ...rawFields } = input;
      // Preserve a GHES host when an older client edits another field of a
      // GitHub webhook task without knowing about `cadence.github.host`.
      const fields =
        rawFields.cadence?.kind === "webhook" &&
        rawFields.cadence.source === "github" &&
        rawFields.cadence.github !== undefined &&
        rawFields.cadence.github.host === undefined &&
        current.cadence.kind === "webhook" &&
        current.cadence.source === "github" &&
        current.cadence.github?.host !== undefined &&
        rawFields.cadence.github.repository.toLowerCase() ===
          current.cadence.github.repository.toLowerCase()
          ? {
              ...rawFields,
              cadence: {
                ...rawFields.cadence,
                github: {
                  ...rawFields.cadence.github,
                  host: current.cadence.github.host,
                },
              },
            }
          : rawFields;
      // A schedule sent back as it was (a form sends every field) is no change.
      const timesChanged =
        (fields.cadence !== undefined && !sameCadence(fields.cadence, current.cadence)) ||
        (fields.timeZone !== undefined && fields.timeZone !== current.timeZone);
      const edited: ScheduledTaskRow = {
        ...current,
        ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
        // A paused task stays paused through an edit; saving an errored one
        // resumes it, and so does giving a done one a new schedule.
        status:
          status ??
          (current.status === "error" || (current.status === "done" && timesChanged)
            ? "active"
            : current.status),
        updatedAt: new Date(now).toISOString(),
      };
      const settingsChanged = Object.values(fields).some((value) => value !== undefined);
      // Checked when it changes, and when it starts running again: a task
      // never resumes into a thread or an agent that is gone.
      const resumes = edited.status === "active" && current.status !== "active";
      if (settingsChanged || resumes) yield* checkDraft(edited);
      // The next slot is worked out again when the schedule or the status
      // changed; otherwise it stays, so a rename never skips a due slot.
      const scheduleChanged =
        timesChanged || edited.status !== current.status || current.status === "error";
      const row = scheduleChanged ? yield* scheduled(edited, now) : edited;
      return { current, row };
    });

  /**
   * What follows an event task's save: a GitHub one gets its first signing
   * secret, the relay the whole list of hooks, and a webhook Threadlines
   * added on GitHub the task's events, address and secret.
   */
  const afterEventSave = (row: ScheduledTaskRow) =>
    Effect.gen(function* () {
      if (row.cadence.kind === "webhook" && row.cadence.source === "github") {
        yield* hooks.ensureSecret(row.id).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("event tasks: couldn't make a task's signing secret", {
              taskId: row.id,
              cause: Cause.pretty(cause),
            }),
          ),
        );
      }
      yield* hooks.syncActive;
      yield* hooks.syncGitHub(row.id);
    });

  /**
   * Saves a new task. An event task gets its address in the same write: a
   * local token, and a relay hook when the relay answers (minted later
   * otherwise, the task "waiting for the relay").
   */
  const insertNew = (row: ScheduledTaskRow) =>
    Effect.gen(function* () {
      if (row.cadence.kind !== "webhook") {
        return yield* repo.insertTask(row).pipe(Effect.mapError(storageError("save the task")));
      }
      const address = yield* hooks.newAddress({
        id: row.id,
        cadence: row.cadence,
        prompt: row.prompt,
      });
      yield* webhooks
        .transact(
          Effect.gen(function* () {
            yield* repo.insertTask(row);
            yield* hooks.storeAddress(address);
          }),
        )
        .pipe(Effect.mapError(storageError("save the task")));
      yield* afterEventSave(row);
    });

  const create: ScheduledTasksShape["create"] = (input) =>
    Effect.gen(function* () {
      const row = yield* prepareCreate(input, yield* nowMillis);
      yield* insertNew(row);
      yield* notify;
      return yield* savedTask(row);
    });

  /**
   * Saves an edit over `current` (only while it is still at its revision;
   * false when another write came first). A task that becomes an event task
   * gets its address in the same write, one that stops being one has it
   * retired, and one that stays has its hook's kept headers brought up to
   * date. The relay and GitHub hear about it after.
   */
  const saveEdit = (current: ScheduledTaskRow, row: ScheduledTaskRow) =>
    Effect.gen(function* () {
      const was = current.cadence.kind === "webhook";
      const cadence = row.cadence;
      if (!was && cadence.kind !== "webhook") {
        return yield* repo.saveTask(row).pipe(Effect.mapError(storageError("save the task")));
      }
      const address =
        !was && cadence.kind === "webhook"
          ? yield* hooks.newAddress({ id: row.id, cadence, prompt: row.prompt })
          : null;
      const before = was
        ? Option.getOrNull(
            yield* webhooks.getTaskWebhook(row.id).pipe(Effect.orElseSucceed(() => Option.none())),
          )
        : null;
      const now = new Date(yield* nowMillis).toISOString();
      const saved = yield* webhooks
        .transact(
          Effect.gen(function* () {
            if (!(yield* repo.saveTask(row))) return yield* new EditLost();
            if (address !== null) {
              yield* hooks.storeAddress(address);
            } else if (cadence.kind !== "webhook") {
              yield* webhooks.forgetTask({ taskId: row.id, everything: false, now });
            } else {
              yield* hooks.updateKeptHeaders(row.id, cadence, row.prompt);
            }
          }),
        )
        .pipe(
          Effect.as(true),
          Effect.catchTag("EditLost", () => Effect.succeed(false)),
          Effect.mapError(storageError("save the task")),
        );
      if (!saved) return false;
      if (cadence.kind === "webhook") {
        yield* afterEventSave(row);
      } else {
        // No longer an event task: its hook retired, and its GitHub webhook goes.
        yield* hooks.syncActive;
        if (before !== null) yield* hooks.removeGitHubHook(before);
      }
      return true;
    });

  /**
   * An edit, saved only over the task it was worked out from: one that lost
   * to another write (a slot claimed meanwhile) is worked out again from a
   * fresh read, so neither undoes the other.
   */
  const update: ScheduledTasksShape["update"] = (input) =>
    Effect.gen(function* () {
      for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt += 1) {
        const { current, row } = yield* prepareUpdate(input, yield* nowMillis);
        if (!(yield* saveEdit(current, row))) continue;
        yield* notify;
        return yield* savedTask(row);
      }
      return yield* taskError(KEPT_CHANGING);
    });

  /** The task an agent's create makes: one per request, whatever retries. */
  const requestTaskId = (requestId: string) =>
    ScheduledTaskId.make(derivedUuid("scheduled-task-request", requestId));

  /** Saves an agent's new task (from a thread's agent), checked again now: one per request. */
  const applyCreate = (requestId: string, draft: ScheduledTaskCreateInput, origin: ThreadId) =>
    Effect.gen(function* () {
      const id = requestTaskId(requestId);
      const existing = yield* repo.getTask(id).pipe(Effect.mapError(storageError("read the task")));
      if (Option.isSome(existing)) return toTask(existing.value, undefined);
      const row = yield* prepareCreate(draft, yield* nowMillis, { id, origin });
      yield* repo.insertTask(row).pipe(Effect.mapError(storageError("save the task")));
      yield* notify;
      return toTask(row, undefined);
    });

  const deletion = yield* makeTaskDeletion;

  /** Records an agent's change for the user to answer from a card. */
  const recordRequest = (
    input: Parameters<ScheduledTasksShape["propose"]>[0],
    change: ScheduledTaskRequestRow["payload"]["change"],
    preview: {
      readonly name: string;
      readonly details: ReadonlyArray<string>;
      readonly taskId: ScheduledTaskId | null;
    },
    now: number,
  ) =>
    Effect.gen(function* () {
      const stored = yield* repo
        .insertRequest({
          requestId: input.requestId,
          threadId: input.threadId,
          participantId: input.participantId,
          action: change.kind,
          taskId: preview.taskId,
          payload: { change, name: preview.name, details: preview.details },
          createdAt: new Date(now).toISOString(),
        })
        .pipe(Effect.mapError(storageError("record the request")));
      if (change.kind === "delete") {
        const original = stored.payload.change;
        if (
          stored.taskId !== preview.taskId ||
          stored.participantId !== input.participantId ||
          original.kind !== "delete" ||
          original.turnId !== change.turnId
        ) {
          return yield* taskError(
            "Only one task per turn can be proposed for deletion. A different task needs a new user message.",
          );
        }
        // Retries can only reuse the original review, with its original deadline.
        const { expiresAt } = original.review;
        const current = { ...change, review: { ...change.review, expiresAt } };
        const checkedAt = yield* nowMillis;
        if (
          !(Date.parse(expiresAt) > checkedAt) ||
          stored.payload.name !== preview.name ||
          !isDeepStrictEqual(original, current)
        ) {
          return yield* taskError("That review is out of date. The user can ask in a new turn.");
        }
      }
      if (stored.status !== "waiting")
        return yield* taskError("That request was already answered or replaced.");
      return {
        outcome: "asked_user" as const,
        requestId: input.requestId,
        taskId: stored.taskId ?? requestTaskId(input.requestId),
        name: stored.payload.name,
      };
    });

  const propose: ScheduledTasksShape["propose"] = (input) =>
    Effect.gen(function* () {
      const { change } = input;
      if (change.kind === "delete") {
        if ((yield* input.mode) === "off") return { outcome: "off" as const };
        // An older turn must not finish its checks late and retire a newer card.
        // Check the active turn and replace the previous request in one transaction.
        return yield* webhooks
          .transact(
            Effect.gen(function* () {
              const now = yield* nowMillis;
              const checked = yield* deletion.prepare(input, change, now + REQUEST_TTL_MS);
              return yield* recordRequest(
                input,
                checked.change,
                { name: checked.name, details: [], taskId: change.id },
                now,
              );
            }),
            notify,
          )
          .pipe(
            Effect.mapError((error) =>
              isScheduledTaskError(error) ? error : taskError("Couldn't record the request."),
            ),
          );
      }
      // Agents never set up or change event tasks beyond pausing them,
      // whichever way the setting would take the change. An edit is checked
      // in each attempt below, against the read that attempt saves over.
      if (change.kind === "create") {
        const refusal = refuseAgentEventChange(null, change);
        if (refusal !== null) return yield* taskError(refusal);
        if (exceedsRuntimeMode(change.draft.runtimeMode, input.callerRuntimeMode)) {
          return yield* taskError(
            "A task can't run with more access than the agent setting it up.",
          );
        }
        const now = yield* nowMillis;
        // Checked before anyone is asked: the user only sees changes that can be made.
        const row = yield* prepareCreate(change.draft, now);
        const mode = yield* input.mode;
        if (mode === "off") return { outcome: "off" as const };
        if (mode === "auto") {
          return {
            outcome: "applied" as const,
            task: yield* applyCreate(input.requestId, change.draft, input.threadId),
          };
        }
        return yield* recordRequest(
          input,
          change,
          { name: row.name, details: createDetails(row), taskId: null },
          now,
        ).pipe(Effect.tap(() => notify));
      }
      // An edit is checked, and decided, against the very task its save
      // writes over: a task whose access went up since an earlier read, or
      // a setting turned off, is seen here, never after the save.
      for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt += 1) {
        const now = yield* nowMillis;
        const { current, row } = yield* prepareUpdate(change.input, now, (read) =>
          refuseAgentEventChange(read, change),
        );
        // Pausing only takes work away; anything else on a task with more
        // access than the agent asking is the user's call. So is any change
        // to a task that stopped: the user sees why it stopped, and how it
        // gets going again.
        const aboveCaller =
          exceedsRuntimeMode(current.runtimeMode, input.callerRuntimeMode) &&
          !isPauseOnly(change.input);
        const stopped = current.status === "error";
        const mode = yield* input.mode;
        if (mode === "off") return { outcome: "off" as const };
        if (mode === "ask" || aboveCaller || stopped) {
          const details = updateDetails(current, row);
          return yield* recordRequest(
            input,
            change,
            {
              name: row.name,
              details: [
                ...(stopped && current.error !== null ? [`It stopped: ${current.error}`] : []),
                ...details,
                ...(aboveCaller ? [ABOVE_CALLER_DETAIL] : []),
              ],
              taskId: row.id,
            },
            now,
          ).pipe(Effect.tap(() => notify));
        }
        const saved = yield* repo
          .saveTask(row)
          .pipe(Effect.mapError(storageError("save the task")));
        if (!saved) continue;
        yield* notify;
        const summaries = yield* repo.runSummaries.pipe(Effect.orElseSucceed(() => new Map()));
        return { outcome: "applied" as const, task: toTask(row, summaries.get(row.id)) };
      }
      return yield* taskError(KEPT_CHANGING);
    });

  /** What allowing an agent's request writes, checked from now: the new task or the edit. */
  const allowedWrite = (
    request: ScheduledTaskRequestRow,
    now: number,
  ): Effect.Effect<
    Parameters<ScheduledTaskRepositoryShape["allowRequest"]>[0]["write"],
    ScheduledTaskError
  > =>
    Effect.gen(function* () {
      const change = request.payload.change;
      if (change.kind === "delete") return yield* taskError("Confirm deletion in the task dialog.");
      // Checked again as the task is now, in the read the approval saves
      // over: one that became an event task since the agent asked stays the
      // user's own.
      if (change.kind === "create") {
        const refusal = refuseAgentEventChange(null, change);
        if (refusal !== null) return yield* taskError(refusal);
        const row = yield* prepareCreate(change.draft, now, {
          id: requestTaskId(request.requestId),
          origin: request.threadId,
        });
        return { kind: "insert", row };
      }
      const { row } = yield* prepareUpdate(change.input, now, (read) =>
        refuseAgentEventChange(read, change),
      );
      return { kind: "save", row };
    });

  const respondRequest: ScheduledTasksShape["respondRequest"] = (input) =>
    Effect.gen(function* () {
      const found = yield* repo
        .getRequest(input.requestId)
        .pipe(Effect.mapError(storageError("read the request")));
      if (Option.isNone(found)) return yield* taskError("That request is gone.");
      const request = found.value;
      if (request.status !== "waiting") {
        return yield* taskError("That request was already answered or replaced.");
      }
      const decide = (status: "allowed" | "denied" | "failed", detail: string | null) =>
        Effect.gen(function* () {
          const claimed = yield* webhooks
            .transact(
              repo.decideRequest({
                requestId: request.requestId,
                status,
                detail,
                now: yield* nowIso,
              }),
              notify,
            )
            .pipe(Effect.mapError(storageError("record the answer")));
          if (!claimed) return yield* taskError("That request was already answered or replaced.");
        });
      if (!input.allow) return yield* decide("denied", null);
      if (request.payload.change.kind === "delete") {
        const refusal = yield* deletion.respond(
          request,
          request.payload.change,
          input.deleteTaskId,
          changedRuns,
        );
        if (refusal !== null) return yield* taskError(refusal);
        return;
      }
      if (input.deleteTaskId !== undefined || request.action === "delete") {
        return yield* taskError("That answer doesn't match the request.");
      }
      // The answer and the change are one write, so they can never disagree:
      // an answer that came first (Not now, a day passing) leaves the tasks
      // as they were, and a change that can't be made is the answer.
      for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt += 1) {
        const now = yield* nowMillis;
        const prepared = yield* allowedWrite(request, now).pipe(Effect.result);
        if (Result.isFailure(prepared)) {
          yield* decide("failed", prepared.failure.detail);
          return yield* Effect.fail(prepared.failure);
        }
        // Read after the change was checked, right before it is written: a
        // setting turned off meanwhile wins.
        const mode = yield* settings.getSettings.pipe(
          Effect.map(agentThreadsMode),
          Effect.orElseSucceed(() => "off" as const),
        );
        if (mode === "off") {
          const detail =
            "Agents can't change scheduled tasks while starting threads is turned off.";
          yield* decide("denied", detail);
          return yield* taskError(detail);
        }
        const outcome = yield* repo
          .allowRequest({
            requestId: request.requestId,
            write: prepared.success,
            now: new Date(now).toISOString(),
          })
          .pipe(Effect.mapError(storageError("allow the request")));
        if (outcome === "answered") return yield* taskError("That request was already answered.");
        if (outcome === "allowed") {
          yield* notify;
          return;
        }
      }
      return yield* taskError(KEPT_CHANGING);
    });

  /** What one answered request tells the agent that asked. */
  const noteFor = (request: ScheduledTaskRequestRow, tasks: ReadonlyArray<ScheduledTaskRow>) => {
    const name = `"${request.payload.name}"`;
    if (request.action === "delete") {
      switch (request.status) {
        case "allowed":
          return `The user deleted the scheduled task ${name} (id ${request.taskId}) and its run records. Threads and project files were kept.`;
        case "denied":
          return `The user closed the request to delete ${name} without approving it.`;
        case "expired":
          return `The request to delete ${name} expired. Nothing was deleted.`;
        case "failed":
          // Recovery instructions belong on the user's card, not in the agent's next turn.
          return `The request to delete ${name} failed. Nothing was deleted by this request.`;
        case "waiting":
          return null;
      }
    }
    const subject =
      request.action === "create" ? `your scheduled task ${name}` : `your change to ${name}`;
    const detail = request.detail !== null ? ` ${request.detail}` : "";
    switch (request.status) {
      case "allowed": {
        if (request.action === "update") return `The user allowed ${subject}.`;
        const task = tasks.find((entry) => entry.id === requestTaskId(request.requestId));
        const next =
          task?.status === "active" && task.nextSlotUtc !== null
            ? `, next run ${formatWallTime(new Date(task.nextSlotUtc), task.timeZone)} (${task.timeZone})`
            : "";
        return `The user allowed ${subject}: it's on the Scheduled page (id ${requestTaskId(request.requestId)})${next}.`;
      }
      case "denied":
        return `The user said no to ${subject}.${detail}`;
      case "expired":
        return `Nobody answered about ${subject} within a day, so nothing changed.`;
      case "failed":
        return `The user allowed ${subject}, but it couldn't be saved.${detail}`;
      case "waiting":
        return null;
    }
  };

  const pendingNotes: ScheduledTasksShape["pendingNotes"] = (threadId, participantId) =>
    Effect.gen(function* () {
      const requests = yield* repo.listUnnotedRequests(threadId);
      const mine = requests.filter((request) => request.participantId === participantId);
      if (mine.length === 0) return [];
      const tasks = mine.some(
        (request) => request.action === "create" && request.status === "allowed",
      )
        ? yield* repo.listTasks
        : [];
      return mine.flatMap((request) => {
        const text = noteFor(request, tasks);
        return text === null ? [] : [{ requestId: request.requestId, text }];
      });
    }).pipe(Effect.orElseSucceed(() => []));

  const notesDelivered: ScheduledTasksShape["notesDelivered"] = (requestIds) =>
    Effect.gen(function* () {
      yield* repo.markRequestsNoted({ requestIds, now: yield* nowIso });
    }).pipe(Effect.ignore);

  const waitingThreadIds: ScheduledTasksShape["waitingThreadIds"] = repo.listWaitingRequests.pipe(
    Effect.map((requests): ReadonlySet<ThreadId> => new Set(requests.map((row) => row.threadId))),
    Effect.orElseSucceed(() => new Set<ThreadId>()),
  );

  /** Agents' changes nobody answered within a day. */
  const expireRequests = Effect.gen(function* () {
    const now = yield* nowMillis;
    const waiting = yield* repo.listWaitingRequests.pipe(Effect.orElseSucceed(() => []));
    let expired = false;
    for (const request of waiting) {
      if (Date.parse(request.createdAt) + REQUEST_TTL_MS > now) continue;
      expired =
        (yield* repo
          .decideRequest({
            requestId: request.requestId,
            status: "expired",
            detail: "Nobody answered within a day.",
            now: new Date(now).toISOString(),
          })
          .pipe(Effect.orElseSucceed(() => false))) || expired;
    }
    if (expired) yield* notify;
  });

  /**
   * Deletes a task and its history. An event task's address retires with it,
   * its events and secrets go, and a webhook Threadlines added on GitHub for
   * it is removed (always: the delete carries no choice about it).
   */
  const remove: ScheduledTasksShape["remove"] = (input) =>
    Effect.gen(function* () {
      const address = Option.getOrNull(
        yield* webhooks.getTaskWebhook(input.id).pipe(Effect.orElseSucceed(() => Option.none())),
      );
      const now = new Date(yield* nowMillis).toISOString();
      const [runs, secrets] = yield* webhooks
        .transact(
          Effect.all([
            repo.deleteTask(input.id),
            webhooks.forgetTask({ taskId: input.id, everything: true, now }),
          ]),
        )
        .pipe(Effect.mapError(storageError("delete the task")));
      yield* changedRuns;
      if (address !== null) {
        yield* hooks.dropSecrets(secrets);
        yield* hooks.syncActive;
        yield* hooks.removeGitHubHook(address);
      }
      const threadIds = new Set<ThreadId>();
      for (const run of runs) {
        if (run.threadId === null || run.launch?.target.kind !== "new_thread") continue;
        threadIds.add(run.threadId);
      }
      const existing: Array<ThreadId> = [];
      for (const threadId of threadIds) {
        const thread = yield* readThread(threadId);
        if (thread !== undefined && thread.deletedAt === null && thread.archivedAt === null) {
          existing.push(threadId);
        }
      }
      return existing;
    });

  // ---------------------------------------------------------------------------
  // Claiming slots
  // ---------------------------------------------------------------------------

  /**
   * Marks a task errored with the reason, which says what to do about it: it
   * stops running until it is saved again.
   */
  const failTask = (
    task: ScheduledTaskRow,
    reason: string,
    /** The revision the task is at; an edit since wins. */
    revision: number = task.revision,
  ) =>
    Effect.gen(function* () {
      yield* repo.setTaskSchedule({
        taskId: task.id,
        expectedRevision: revision,
        status: "error",
        error: reason,
        nextSlotUtc: null,
        now: yield* nowIso,
      });
      yield* Effect.logWarning("a scheduled task stopped", {
        taskId: task.id,
        reason,
      });
      yield* notify;
    }).pipe(Effect.ignore);

  /**
   * Stops a task whose run found its room agent gone, while the task still
   * points at that agent: it would only fail again at every slot. A task
   * already pointed elsewhere, or not running, is left as it is.
   */
  const stopTaskForLeftAgent = (taskId: ScheduledTaskId) =>
    Effect.gen(function* () {
      const found = yield* repo.getTask(taskId);
      if (Option.isNone(found)) return;
      const task = found.value;
      if (task.status !== "active" || task.target.kind !== "thread") return;
      const thread = yield* readThread(task.target.threadId);
      if (thread === undefined || !agentLeft(thread, task.target)) return;
      yield* failTask(task, AGENT_LEFT_TASK);
    }).pipe(Effect.ignore);

  /** Claims the task's due slot, if it has one; returns the run to launch. */
  const claimDue = (task: ScheduledTaskRow, now: number) =>
    Effect.gen(function* () {
      if (task.status !== "active" || task.nextSlotUtc === null) return null;
      const compiled = compileCadence(task.cadence, task.timeZone);
      if (Result.isFailure(compiled)) {
        yield* failTask(task, `${compiled.failure} ${FIX_SCHEDULE}`);
        return null;
      }
      const schedule = compiled.success;
      if (schedule === null) {
        // Manual: nothing is due. A stale slot is cleared.
        yield* repo.setTaskSchedule({
          taskId: task.id,
          expectedRevision: task.revision,
          status: task.status,
          error: null,
          nextSlotUtc: null,
          now: new Date(now).toISOString(),
        });
        return null;
      }
      const due = dueSlots(schedule, new Date(task.nextSlotUtc), new Date(now));
      if (Result.isFailure(due)) {
        yield* failTask(task, `${due.failure} ${FIX_SCHEDULE}`);
        return null;
      }
      if (due.success === null) return null;
      const { latest, earlier, firstEarlier } = due.success;
      const after = nextSlotOf(schedule, latest);
      const nextSlotUtc = Result.isSuccess(after) ? (after.success?.toISOString() ?? null) : null;
      const lateness = now - latest.getTime();
      const at = new Date(now).toISOString();
      const tooLate = lateness > SCHEDULED_TASK_CATCH_UP_WINDOW_MS;
      // A one-time task has had its one slot.
      const done = Result.isSuccess(after) && after.success === null;
      // Where it runs, as of now: a launch later checks it still is.
      const projectRoot = (yield* readProject(task.projectId))?.workspaceRoot ?? null;
      const claimed = yield* repo.claimSlot({
        taskId: task.id,
        // Claimed from the task as this tick read it: an edit since wins,
        // and the next tick claims with the edited settings.
        expectedRevision: task.revision,
        expectedNextSlotUtc: task.nextSlotUtc,
        nextSlotUtc,
        done,
        // Its only run waits for room (until the catch-up window passes)
        // rather than being skipped.
        waitWhenBusy: done,
        // Too late to catch up: every missed slot is one skipped row.
        missed:
          !tooLate && earlier > 0 && firstEarlier !== null
            ? { slotUtc: firstEarlier.toISOString(), reason: missedReason(earlier) }
            : null,
        run: tooLate
          ? {
              slotUtc: (firstEarlier ?? latest).toISOString(),
              skipReason: missedReason(earlier + 1),
            }
          : {
              slotUtc: latest.toISOString(),
              trigger: lateness <= SCHEDULED_TASK_ON_TIME_MS ? "schedule" : "catch_up",
              launch: launchOf(task, projectRoot),
            },
        now: at,
      });
      if (Option.isSome(claimed) && Result.isFailure(after)) {
        yield* failTask(
          task,
          `This schedule doesn't run again. ${FIX_SCHEDULE}`,
          task.revision + 1,
        );
      }
      return Option.getOrNull(claimed);
    });

  // ---------------------------------------------------------------------------
  // Launching
  // ---------------------------------------------------------------------------

  const runGit = (cwd: string, args: ReadonlyArray<string>) =>
    git
      .execute({
        operation: "ScheduledTasks.resolveWorkspace",
        cwd,
        args,
        allowNonZeroExit: true,
        timeoutMs: GIT_TIMEOUT_MS,
        maxOutputBytes: 16_384,
      })
      .pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)),
        Effect.orElseSucceed(() => null),
      );

  /**
   * The branch a new worktree starts from by this computer's "New worktrees
   * from" setting, the same rule the composer follows; null when the
   * repository names no branch to start from. Refs that can't be read fail:
   * starting elsewhere would quietly ignore the setting.
   */
  const newWorktreeBaseBranch = (projectId: ProjectId, projectCwd: string) =>
    Effect.gen(function* () {
      const base = yield* settings.getSettings.pipe(
        Effect.map(
          (current) => resolveEffectiveSourceControlSettings(current, projectId).newWorktreeBase,
        ),
        Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS.newWorktreeBase),
      );
      const listed = yield* gitWorkflow.listRefs({ cwd: projectCwd, refresh: true });
      // Exact matches lead a search, so the named branch is on its first page.
      const named =
        base.from === "named" && base.branch.length > 0
          ? (yield* gitWorkflow.listRefs({ cwd: projectCwd, query: base.branch })).refs
          : [];
      return resolveNewWorktreeBaseBranch({
        base,
        refs: [...listed.refs, ...named],
        currentBranch: listed.refs.find((ref) => ref.current)?.name ?? null,
      });
    });

  /**
   * Where a new-thread run works: the project folder (Local checkout, or a
   * project without git), or a new worktree off the branch "New worktrees
   * from" names, at its upstream's latest when that is ahead. A refusal when
   * that branch can't be worked out.
   */
  const resolveWorkspace = (
    projectId: ProjectId,
    projectCwd: string,
    checkout: ScheduledRunLaunch["checkout"],
  ) =>
    Effect.gen(function* () {
      if (checkout === "local") return { kind: "project_folder" } satisfies ChildThreadWorkspace;
      if ((yield* runGit(projectCwd, ["rev-parse", "--is-inside-work-tree"])) !== "true") {
        return { kind: "project_folder" } satisfies ChildThreadWorkspace;
      }
      const lookup = yield* Effect.result(newWorktreeBaseBranch(projectId, projectCwd));
      if (lookup._tag === "Failure") {
        return {
          refusal: `Couldn't read the project's branches to pick where its worktree starts: ${lookup.failure.detail}`,
        } as const;
      }
      const branch = lookup.success;
      if (branch !== null) {
        const fresh = yield* gitWorkflow
          .resolveFreshWorktreeBase({ cwd: projectCwd, branch })
          .pipe(Effect.orElseSucceed(() => ({ refName: branch })));
        return {
          kind: "worktree",
          projectCwd,
          baseRef: fresh.refName,
        } satisfies ChildThreadWorkspace;
      }
      const head = yield* runGit(projectCwd, ["rev-parse", "--verify", "HEAD^{commit}"]);
      return head === null
        ? ({ kind: "project_folder" } satisfies ChildThreadWorkspace)
        : ({ kind: "worktree", projectCwd, baseRef: head } satisfies ChildThreadWorkspace);
    });

  /**
   * The run's project, still where the run was planned to work: a launch
   * (or one resumed after a restart) never goes somewhere else. A run stored
   * before the folder was recorded isn't checked.
   */
  const plannedProject = (launch: ScheduledRunLaunch) =>
    Effect.gen(function* () {
      const project = yield* readProject(launch.projectId);
      if (project === undefined) {
        return { refusal: "Its project isn't on this computer any more." } as const;
      }
      if (launch.projectRoot != null && project.workspaceRoot !== launch.projectRoot) {
        return {
          refusal: "Its project moved to another folder since this run was planned.",
        } as const;
      }
      return { project } as const;
    });

  /**
   * Ends a run that couldn't launch, unless something ended it first. An
   * event run's event is marked failed, the issue it reserved (without a
   * thread yet) is freed, and the events waiting for room try again.
   */
  const failLaunch = (run: ScheduledRunRow, reason: string) =>
    Effect.gen(function* () {
      const now = yield* nowIso;
      yield* repo
        .updateRun({
          taskId: run.taskId,
          slotUtc: run.slotUtc,
          from: ["launching"],
          status: "failed",
          reason,
          now,
        })
        .pipe(Effect.ignore);
      if (run.trigger === "webhook") {
        yield* webhooks
          .failRunEvent({
            taskId: run.taskId,
            runSlotUtc: run.slotUtc,
            reason: `Its run couldn't start: ${reason}`,
            now,
          })
          .pipe(Effect.ignore);
        yield* webhooks
          .releaseSubject({ taskId: run.taskId, runSlotUtc: run.slotUtc })
          .pipe(Effect.ignore);
      }
      yield* changedRuns;
      yield* events.wakeWaiting;
    });

  /**
   * An event run's first message is in its new thread: an issue it reserved
   * now runs in that thread, and the events waiting for it go. Never sooner:
   * a follow-up into a thread whose first run hasn't sent its message (or set
   * up its worktree) could start before it.
   */
  const subjectThreadStarted = (run: ScheduledRunRow, threadId: ThreadId) =>
    run.trigger !== "webhook"
      ? Effect.void
      : Effect.gen(function* () {
          const filled = yield* webhooks.fillSubjectThread({
            taskId: run.taskId,
            runSlotUtc: run.slotUtc,
            threadId,
            now: yield* nowIso,
          });
          if (filled) yield* events.wake(run.taskId);
        }).pipe(Effect.ignore);

  /** Whether the run is still launching, recording how far it got. */
  const stillLaunching = (run: ScheduledRunRow, stage: NonNullable<ScheduledRunRow["stage"]>) =>
    Effect.gen(function* () {
      return yield* repo.updateRun({
        taskId: run.taskId,
        slotUtc: run.slotUtc,
        from: ["launching"],
        stage,
        now: yield* nowIso,
      });
    }).pipe(Effect.orElseSucceed(() => false));

  const takesFinishTool = (launch: ScheduledRunLaunch) =>
    launch.target.kind !== "new_thread"
      ? Effect.succeed(false)
      : providers.getProviders.pipe(
          Effect.map((all) => {
            const driver = all.find(
              (provider) => provider.instanceId === launch.modelSelection.instanceId,
            )?.driver;
            return driver !== undefined && NATIVE_TOOL_DRIVERS.has(driver);
          }),
        );

  /** A new thread for the run, set up in stages by ThreadBootstrap. */
  const launchNewThread = (row: ScheduledRunRow, initial: ScheduledRunLaunch) =>
    Effect.gen(function* () {
      const planned = yield* plannedProject(initial);
      if ("refusal" in planned) return yield* failLaunch(row, planned.refusal);
      const { project } = planned;
      let launch = initial;
      if (launch.workspace === null) {
        if (!(yield* stillLaunching(row, "workspace"))) return;
        const workspace = yield* resolveWorkspace(
          project.id,
          project.workspaceRoot,
          launch.checkout,
        );
        if ("refusal" in workspace) return yield* failLaunch(row, workspace.refusal);
        launch = { ...launch, workspace };
        // Saved before anything is created: a resumed launch uses this base.
        yield* repo.updateRun({
          taskId: row.taskId,
          slotUtc: row.slotUtc,
          from: ["launching"],
          launch,
          now: yield* nowIso,
        });
      }
      const workspace = launch.workspace ?? ({ kind: "project_folder" } as const);
      const liveProviders = yield* providers.getProviders;
      const launchProvider = liveProviders.find(
        (provider) => provider.instanceId === launch.modelSelection.instanceId,
      );
      if (
        !launchProvider ||
        !launchProvider.enabled ||
        launchProvider.availability === "unavailable"
      ) {
        return yield* failLaunch(
          row,
          "That agent is no longer available on this computer. Edit the task to pick another agent.",
        );
      }
      const threadId = scheduledRunThreadId(row.taskId, row.slotUtc);
      const messageId = scheduledRunMessageId(row.taskId, row.slotUtc);
      yield* repo.updateRun({
        taskId: row.taskId,
        slotUtc: row.slotUtc,
        from: ["launching"],
        messageId,
        now: yield* nowIso,
      });
      const childLaunch: ChildThreadLaunch = {
        title: launch.taskName,
        prompt: runMessageText(launch, yield* takesFinishTool(launch)),
        modelSelection: launch.modelSelection,
        runtimeMode: launch.runtimeMode,
        interactionMode: launch.interactionMode,
        reportBack: false,
        runSetup: true,
        workspace,
      };
      const exit = yield* Effect.exit(
        bootstrap.startChild({
          lineage: {
            kind: "scheduled",
            scheduledRun: {
              taskId: row.taskId,
              taskName: launch.taskName,
              slotUtc: row.slotUtc,
              // "Event · <task>" in the inbox.
              ...(launch.event !== undefined ? { event: true } : {}),
            },
          },
          projectId: launch.projectId,
          requestId: scheduledRunKey(row.taskId, row.slotUtc),
          childThreadId: threadId,
          childMessageId: messageId,
          launch: childLaunch,
          createdAt: row.createdAt,
          checkpoint: (stage) =>
            Effect.gen(function* () {
              const going = yield* stillLaunching(row, stage);
              // Its start makes the thread with its first turn: the run links
              // to it first, so the turn's end always finds the run by it.
              if (going && stage === "turn") {
                yield* repo
                  .updateRun({
                    taskId: row.taskId,
                    slotUtc: row.slotUtc,
                    from: ["launching"],
                    threadId,
                    now: yield* nowIso,
                  })
                  .pipe(Effect.ignore);
                yield* refreshWorkingThreads;
              }
              return going;
            }),
        }),
      );
      if (exit._tag === "Failure") {
        // Cut off (the server stopping): it resumes from its stage later.
        if (Cause.hasInterruptsOnly(exit.cause)) return;
        const failure = Cause.findErrorOption(exit.cause);
        const created = yield* readThread(threadId);
        if (created !== undefined) {
          yield* repo
            .updateRun({
              taskId: row.taskId,
              slotUtc: row.slotUtc,
              from: ["launching"],
              threadId,
              now: yield* nowIso,
            })
            .pipe(Effect.ignore);
        }
        return yield* failLaunch(
          row,
          Option.isSome(failure) ? failure.value.detail : "Its thread couldn't be set up.",
        );
      }
      // Its turn may have ended already (then the run did too): never back.
      yield* repo.updateRun({
        taskId: row.taskId,
        slotUtc: row.slotUtc,
        from: ["launching"],
        status: "started",
        stage: "turn",
        threadId,
        now: yield* nowIso,
      });
      yield* subjectThreadStarted(row, threadId);
      yield* changedRuns;
    });

  /** A follow-up in the task's thread: it waits behind the thread's own work. */
  const launchFollowUp = (
    row: ScheduledRunRow,
    launch: ScheduledRunLaunch & {
      readonly target: { readonly kind: "thread"; readonly threadId: ThreadId };
    },
  ) =>
    Effect.gen(function* () {
      const planned = yield* plannedProject(launch);
      if ("refusal" in planned) return yield* failLaunch(row, planned.refusal);
      const threadId = launch.target.threadId;
      const thread = yield* readThread(threadId);
      if (thread === undefined || thread.deletedAt !== null || thread.archivedAt !== null) {
        return yield* failLaunch(row, "The thread it continues isn't open any more.");
      }
      // Never into another project's thread (the task, or its issue's thread, moved).
      if (thread.projectId !== launch.projectId) {
        return yield* failLaunch(row, "The thread it continues is in another project.");
      }
      const messageId = scheduledRunMessageId(row.taskId, row.slotUtc);
      const alreadySent =
        (thread.queuedFollowUps ?? []).some((queued) => queued.messageId === messageId) ||
        (yield* hasThreadMessage(threadId, messageId));
      if (!alreadySent && threadWaits(threadId)) return;
      if (!alreadySent) {
        const liveProviders = yield* providers.getProviders;
        const launchProvider = liveProviders.find(
          (provider) => provider.instanceId === launch.modelSelection.instanceId,
        );
        if (
          !launchProvider ||
          !launchProvider.enabled ||
          launchProvider.availability === "unavailable"
        ) {
          return yield* failLaunch(
            row,
            "That agent is no longer available on this computer. Edit the task to pick another agent.",
          );
        }
      }
      if (!(yield* stillLaunching(row, "submit"))) return;
      yield* repo.updateRun({
        taskId: row.taskId,
        slotUtc: row.slotUtc,
        from: ["launching"],
        threadId,
        messageId,
        now: yield* nowIso,
      });
      yield* refreshWorkingThreads;
      if (!alreadySent) {
        // In a room, the agent that set the task up, never handed to another.
        if (agentLeft(thread, launch.target)) {
          yield* failLaunch(row, AGENT_LEFT);
          return yield* stopTaskForLeftAgent(row.taskId);
        }
        const sent = yield* engine
          .dispatch({
            type: "thread.follow-up.submit",
            commandId: scheduledRunCommandId(row.taskId, row.slotUtc, "submit"),
            threadId,
            // Queued, never steered: the run is a turn of its own.
            turnId:
              thread.session?.activeTurnId ??
              TurnId.make(`scheduled-run:${scheduledRunKey(row.taskId, row.slotUtc)}`),
            message: { messageId, role: "user", text: launch.prompt, attachments: [] },
            delivery: "queue",
            // The task's saved model, and never more access than the task
            // has, nor than the thread has when the turn starts: the decider
            // clamps a scheduled run's message again when it leaves the
            // queue. The thread keeps its own interaction mode.
            modelSelection: launch.modelSelection,
            runtimeMode: saferRuntimeMode(launch.runtimeMode, thread.runtimeMode),
            scheduledTaskId: row.taskId,
            // In a room, for the agent that set the task up; otherwise the
            // thread's own agent, named outright (null), so the message never
            // goes to whichever agent holds the session when it fires.
            participantId: launch.target.participantId ?? null,
            createdAt: yield* nowIso,
          })
          .pipe(Effect.result);
        if (Result.isFailure(sent)) {
          const reread = yield* readThread(threadId);
          const landed =
            (reread?.queuedFollowUps ?? []).some((queued) => queued.messageId === messageId) ||
            (yield* hasThreadMessage(threadId, messageId));
          if (!landed) {
            return yield* failLaunch(row, "The thread it continues didn't take the message.");
          }
        }
      }
      // Its turn may have started or ended already: never back.
      yield* repo.updateRun({
        taskId: row.taskId,
        slotUtc: row.slotUtc,
        from: ["launching"],
        status: "queued",
        now: yield* nowIso,
      });
      yield* changedRuns;
      yield* settleThreadRuns(threadId);
    });

  /** Executes one claimed launch once it is registered in `launching`. */
  const runLaunchBody = (run: Pick<ScheduledRunRow, "taskId" | "slotUtc">) =>
    Effect.gen(function* () {
      const found = yield* repo.getRun(run);
      if (Option.isNone(found) || found.value.status !== "launching") return;
      const row = found.value;
      const launch = row.launch;
      if (launch === null) return yield* failLaunch(row, "It had nothing to launch.");
      if (launch.target.kind === "thread") {
        return yield* launchFollowUp(row, { ...launch, target: launch.target });
      }
      return yield* launchNewThread(row, launch);
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("a scheduled run could not launch", {
              taskId: run.taskId,
              slotUtc: run.slotUtc,
              cause: Cause.pretty(cause),
            }),
      ),
      restartAdmission.admit,
    );

  /**
   * Launches (or resumes) one run, once per process at a time. Registers the
   * key in `launching` before forking so an immediate `resumeLaunches` pass
   * cannot race a freshly forked or staggered launch.
   */
  const forkLaunchRun = (
    run: Pick<ScheduledRunRow, "taskId" | "slotUtc">,
    delay: Duration.Duration = Duration.zero,
  ) =>
    Effect.gen(function* () {
      const key = runKey(run);
      if (launching.has(key)) return;
      launching.add(key);
      const launchEffect = Duration.isGreaterThan(delay, Duration.zero)
        ? Effect.sleep(delay).pipe(Effect.andThen(runLaunchBody(run)))
        : runLaunchBody(run);
      yield* launchEffect.pipe(
        Effect.ensuring(Effect.sync(() => launching.delete(key))),
        Effect.forkDetach,
        Effect.onExit((exit) =>
          Exit.isFailure(exit) ? Effect.sync(() => launching.delete(key)) : Effect.void,
        ),
      );
    });

  const runNow: ScheduledTasksShape["runNow"] = (input) =>
    Effect.gen(function* () {
      // A capture may have committed before its event reaches our subscriber.
      // Free ended slots before checking overlap and the global cap.
      if (workingThreads.size > 0) yield* sweepRuns(true);
      // Claimed only from the task as it is: one deleted or edited since it
      // was read is read again (or is gone), never launched from the old read.
      for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt += 1) {
        const found = yield* repo
          .getTask(input.id)
          .pipe(Effect.mapError(storageError("read the task")));
        if (Option.isNone(found)) return yield* taskError("That task was deleted.");
        const task = found.value;
        if (task.cadence.kind === "webhook") return yield* taskError("Send a test event instead.");
        const projectRoot = (yield* readProject(task.projectId))?.workspaceRoot ?? null;
        const now = yield* nowIso;
        const claimed = yield* repo
          .claimManualRun({
            taskId: task.id,
            expectedRevision: task.revision,
            run: { slotUtc: now, trigger: "manual", launch: launchOf(task, projectRoot) },
            now,
          })
          .pipe(Effect.mapError(storageError("start the run")));
        if (Option.isNone(claimed)) continue;
        return yield* startedManually(claimed.value);
      }
      return yield* taskError(KEPT_CHANGING);
    });

  /** A run claimed by hand: launched unless overlap skipped it. */
  const startedManually = (row: ScheduledRunRow) =>
    Effect.gen(function* () {
      yield* changedRuns;
      if (row.status === "launching") yield* forkLaunchRun(row);
      return toRun(row);
    });

  // ---------------------------------------------------------------------------
  // Ending runs
  // ---------------------------------------------------------------------------

  /**
   * Ends a run with its turn: its agent's word on it applies when it came
   * from that turn. A new thread that had nothing to report is wrapped and
   * marked seen; a continued thread never is.
   */
  /**
   * A failed run's reason, in plain words when its agent can't run here (as
   * the server reports it, or as its error says): "Claude isn't signed in
   * on Denys's MacBook Pro. Sign in under Settings › Providers, then run it
   * again." Otherwise the reason as it was.
   */
  const failedRunReason = (run: ScheduledRunRow, reason: string | null) =>
    Effect.gen(function* () {
      const instanceId = run.launch?.modelSelection.instanceId;
      if (instanceId === undefined) return reason;
      const provider = (yield* providers.getProviders.pipe(Effect.orElseSucceed(() => []))).find(
        (entry) => entry.instanceId === instanceId,
      );
      const notReady =
        providerNotReady(provider) ?? (hasProviderAuthError(reason) ? "signed_out" : null);
      if (notReady === null) return reason;
      const computer = (yield* environment.getDescriptor).label;
      return `${providerNotReadySentence(notReady, providerAgentName(provider, instanceId), computer)} ${PROVIDER_NOT_READY_FIX[notReady]}, then run it again.`;
    });

  /** A run that reported a problem has something to report, whatever else it said. */
  const saysNothingToReport = (finish: ScheduledRunRow["finish"]) =>
    finish?.nothingToReport === true && (finish.problems?.length ?? 0) === 0;

  const endRun = (
    run: ScheduledRunRow,
    end: {
      readonly turnId: TurnId | null;
      readonly outcome: "completed" | "failed" | "interrupted";
      readonly reason: string | null;
    },
  ) =>
    Effect.gen(function* () {
      // A sweep can list the run before capture and read its turn afterwards.
      // Reload only once the terminal state (and its quiet decision) is committed.
      const current =
        run.launch?.target.kind === "thread" && end.outcome === "completed"
          ? yield* repo.getRun(run).pipe(Effect.orElseSucceed(() => Option.none()))
          : Option.some(run);
      if (Option.isNone(current) || current.value.messageId !== run.messageId) return;
      const receipt = current.value.finish;
      const finish =
        receipt !== null && end.turnId !== null && receipt.turnId === end.turnId ? receipt : null;
      const status =
        end.outcome === "completed"
          ? saysNothingToReport(finish) &&
            (run.launch?.target.kind === "new_thread" ||
              (finish?.followUpMessageId === run.messageId && finish?.quietConfirmed === true))
            ? "nothing_to_report"
            : "finished"
          : end.outcome === "failed"
            ? "failed"
            : "interrupted";
      const at = yield* nowIso;
      const ended = yield* repo
        .updateRun({
          taskId: run.taskId,
          slotUtc: run.slotUtc,
          from: WORKING_RUN_STATUSES,
          // Read before a restart's continue took it over: that turn ends it.
          fromMessageId: run.messageId,
          status,
          reason: status === "failed" ? yield* failedRunReason(run, end.reason) : end.reason,
          ...(end.turnId !== null ? { turnId: end.turnId } : {}),
          summary: finish?.summary ?? null,
          now: at,
        })
        .pipe(Effect.orElseSucceed(() => false));
      if (!ended) return;
      if (
        status === "nothing_to_report" &&
        run.launch?.target.kind === "new_thread" &&
        run.threadId !== null &&
        run.messageId !== null &&
        end.turnId !== null &&
        // A card waiting there needs the user; the thread stays in front.
        !(yield* waitingThreadIds).has(run.threadId)
      ) {
        const threadId = run.threadId;
        const messageId = run.messageId;
        // Wrapped and seen in one step, only while the run's own turn and
        // message are still the last thing in the thread.
        yield* engine
          .dispatch({
            type: "thread.done-override.set",
            commandId: scheduledRunCommandId(run.taskId, run.slotUtc, "wrap"),
            threadId,
            state: "done",
            at,
            whileQuietAfter: { turnId: end.turnId, messageId },
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logInfo("a scheduled run could not wrap its thread", {
                threadId,
                detail: String(error),
              }),
            ),
          );
      }
      yield* changedRuns;
      // A place freed up: events waiting for one try again.
      yield* events.wakeWaiting;
    });

  // Capture and ingestion subscribe independently. Register before reading the
  // receipt so an acknowledgement between the read and the wait is never lost.
  // A missing acknowledgement must not stall the checkpoint or silence the turn.
  const captures = new Set<{
    threadId: ThreadId;
    turnId: TurnId;
    ready: Deferred.Deferred<void>;
  }>();
  const beforeCaptureEnd: ScheduledTasksShape["beforeCaptureEnd"] = (threadId, turnId) =>
    Effect.gen(function* () {
      if (!workingThreads.has(threadId)) return;
      const ready = yield* Deferred.make<void>();
      const capture = { threadId, turnId, ready };
      yield* Effect.acquireUseRelease(
        Effect.sync(() => captures.add(capture)),
        () =>
          Effect.gen(function* () {
            const working = yield* repo.listWorkingRuns;
            if (
              working.some(
                (run) =>
                  run.threadId === threadId &&
                  run.finish?.turnId === turnId &&
                  run.finish.followUpMessageId === run.messageId &&
                  !run.finish.providerCompleted &&
                  saysNothingToReport(run.finish),
              )
            )
              yield* Deferred.await(ready).pipe(Effect.timeoutOption(Duration.seconds(2)));
          }),
        () => Effect.sync(() => captures.delete(capture)),
      ).pipe(Effect.ignore);
    });

  const onTurnEnd: ScheduledTasksShape["onTurnEnd"] = (input) =>
    Effect.gen(function* () {
      if (input.pendingMessageId === null || !workingThreads.has(input.threadId)) return;
      const runs = yield* repo.listRunsByThread(input.threadId);
      for (const run of runs) {
        if (!isWorkingRun(run) || run.messageId !== input.pendingMessageId) continue;
        if (
          run.launch?.target.kind === "thread" &&
          input.outcome === "completed" &&
          run.finish?.followUpMessageId === input.pendingMessageId
        ) {
          // A checkout can still fail at final capture. The regular scheduler
          // pass settles this run from the committed turn, including on restart.
          yield* repo.completeFollowUp(input.threadId, input.pendingMessageId, input.turnId);
          continue;
        }
        yield* endRun(run, {
          turnId: input.turnId,
          outcome: input.outcome,
          reason:
            input.outcome === "failed"
              ? plainRunError(input.error, "Its turn failed.")
              : input.outcome === "interrupted"
                ? "Its turn was stopped before it finished."
                : null,
        });
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("scheduled tasks could not record a turn's end", {
          cause: Cause.pretty(cause),
        }),
      ),
      Effect.ensuring(
        Effect.gen(function* () {
          for (const capture of captures) {
            if (capture.threadId === input.threadId && capture.turnId === input.turnId)
              yield* Deferred.succeed(capture.ready, undefined);
          }
        }),
      ),
    );

  /**
   * Settles a queued or started run from what its thread says now: its
   * message's turn when there is one, else a thread that's gone, a message
   * taken back, or a turn that never started.
   */
  /**
   * How a run ends, from the turn its message started, once that turn ended;
   * null while it hasn't.
   */
  const endFromTurn = (
    turn: { readonly turnId: TurnId | null; readonly state: string },
    session: OrchestrationSession | null,
  ) => {
    if (turn.turnId === null) return null;
    switch (turn.state) {
      case "completed":
        return { turnId: turn.turnId, outcome: "completed" as const, reason: null };
      case "error":
        return {
          turnId: turn.turnId,
          outcome: "failed" as const,
          reason: plainRunError(session?.lastError, "Its turn failed."),
        };
      case "interrupted":
        return {
          turnId: turn.turnId,
          outcome: "interrupted" as const,
          reason:
            session?.status === "interrupted"
              ? "A restart cut its turn off."
              : "Its turn was stopped before it finished.",
        };
      default:
        return null;
    }
  };

  /**
   * A run still marked launching whose message the previous process already
   * delivered, and whose turn already ended: settled now, so it never counts
   * against the slots claimed next. One not delivered is left to
   * resumeLaunches.
   */
  const settleDeliveredLaunch = (run: ScheduledRunRow) =>
    Effect.gen(function* () {
      if (launching.has(runKey(run))) return;
      if (run.threadId === null || run.messageId === null) return;
      const thread = yield* readThread(run.threadId);
      if (thread === undefined) return;
      const messageId = run.messageId;
      const threadTurns = yield* turns.listByThreadId({ threadId: thread.id });
      const turn = threadTurns.find((entry) => entry.pendingMessageId === messageId);
      const end = turn === undefined ? null : endFromTurn(turn, thread.session);
      if (end !== null) yield* endRun(run, end);
    });

  /**
   * A held run goes on with the turn `continuedWith` starts, without what the
   * turn that was cut off reported. Held until that is stored, or it would end
   * with that turn: the next pass tries again.
   */
  const followContinue = (run: ScheduledRunRow, continuedWith: MessageId) =>
    Effect.gen(function* () {
      yield* repo.updateRun({
        taskId: run.taskId,
        slotUtc: run.slotUtc,
        from: WORKING_RUN_STATUSES,
        fromMessageId: run.messageId,
        // One still marked launching had its message delivered, so it is
        // never launched again.
        status: "started",
        messageId: continuedWith,
        finish: null,
        now: yield* nowIso,
      });
      cutRuns.delete(runKey(run));
      if (run.status === "launching" && run.threadId !== null) {
        yield* subjectThreadStarted(run, run.threadId);
      }
      yield* changedRuns;
    });

  const settleRun = (run: ScheduledRunRow, now: number) =>
    Effect.gen(function* () {
      const cut = cutRuns.get(runKey(run));
      if (cut !== undefined) {
        if (cut.continuedWith !== null) yield* followContinue(cut.run, cut.continuedWith);
        return;
      }
      if (run.status === "launching") return yield* settleDeliveredLaunch(run);
      if (run.status !== "queued" && run.status !== "started") return;
      if (run.threadId === null || run.messageId === null) return;
      const thread = yield* readThread(run.threadId);
      if (thread === undefined || thread.deletedAt !== null) {
        return yield* endRun(run, {
          turnId: null,
          outcome: "failed",
          reason: "Its thread was deleted.",
        });
      }
      const messageId = run.messageId;
      if ((thread.queuedFollowUps ?? []).some((queued) => queued.messageId === messageId)) return;
      const threadTurns = yield* turns.listByThreadId({ threadId: thread.id });
      const turn = threadTurns.find((entry) => entry.pendingMessageId === messageId);
      if (turn !== undefined && turn.turnId !== null) {
        const end = endFromTurn(turn, thread.session);
        if (end !== null) return yield* endRun(run, end);
        // A provider can go idle without delivering a turn end. An unanswered
        // check must stay visible and must not occupy every future slot.
        const newerTurn = thread.latestTurn?.turnId !== turn.turnId ? thread.latestTurn : null;
        const inactiveSince =
          newerTurn?.startedAt ??
          (thread.session?.status === "ready" && thread.session.activeTurnId === null
            ? thread.session.updatedAt
            : null);
        if (
          run.launch?.target.kind === "thread" &&
          turn.state === "running" &&
          inactiveSince != null &&
          now - Date.parse(inactiveSince) >= SCHEDULED_CAPTURE_GRACE_MS
        ) {
          // The provider may have confirmed completion since this sweep
          // listed the run. A slow checkout still owns the final decision.
          const current = yield* repo.getRun(run);
          if (
            Option.isNone(current) ||
            !isWorkingRun(current.value) ||
            current.value.messageId !== messageId
          )
            return;
          const stopped = thread.session?.stopRequestedTurnId === turn.turnId;
          const confirmed =
            current.value.finish?.providerCompleted === true &&
            current.value.finish.turnId === turn.turnId &&
            current.value.finish.followUpMessageId === messageId;
          // A turn is registered when it starts, even if its end is lost.
          // Wait only when the capture worker received the end.
          if (!stopped && (yield* checkpointHandover.isFinalCaptureDue(thread.id, turn.turnId)))
            return;
          // A newer turn owns the thread. Only settle the older scheduled run.
          if (newerTurn != null) {
            return yield* endRun(run, {
              turnId: turn.turnId,
              outcome: confirmed ? "completed" : "failed",
              reason: confirmed ? null : "The provider did not confirm the end of this check.",
            });
          }
          // No capture survives a restart. Preserve an acknowledged result
          // visibly without manufacturing evidence of a clean checkout.
          const at = new Date(now).toISOString();
          yield* engine.dispatch({
            type: "thread.turn.complete",
            commandId: scheduledMissingEndId(thread.id, turn.turnId),
            threadId: thread.id,
            turnId: turn.turnId,
            checkpointFallback: true,
            state: stopped ? "interrupted" : confirmed ? "completed" : "error",
            completedAt: at,
            createdAt: at,
          });
          // A real completion may have won the race. Use the committed outcome.
          const settled = yield* turns.getByTurnId({ threadId: thread.id, turnId: turn.turnId });
          if (Option.isSome(settled)) {
            const actual = endFromTurn(settled.value, thread.session);
            if (actual) return yield* endRun(run, actual);
          }
          return;
        }
        if (run.status === "queued") {
          yield* repo.updateRun({
            taskId: run.taskId,
            slotUtc: run.slotUtc,
            from: ["queued"],
            status: "started",
            now: new Date(now).toISOString(),
          });
          yield* changedRuns;
        }
        return;
      }
      if (thread.archivedAt !== null) {
        return yield* endRun(run, {
          turnId: null,
          outcome: "failed",
          reason: "Its thread was archived before it ran.",
        });
      }
      const message = yield* snapshots.getThreadMessage({ threadId: thread.id, messageId });
      if (Option.isNone(message)) {
        if (run.status === "queued") {
          // Delivered, then neither waiting nor sent: its agent left the
          // room (which takes back what waited for it, and stops the task
          // while it still points there), or the user took it back.
          if (run.launch !== null && agentLeft(thread, run.launch.target)) {
            yield* endRun(run, { turnId: null, outcome: "failed", reason: AGENT_LEFT });
            return yield* stopTaskForLeftAgent(run.taskId);
          }
          if (thread.session?.stopRequestedTurnId != null) {
            return yield* endRun(run, {
              turnId: null,
              outcome: "interrupted",
              reason: "Its thread was stopped before the check started.",
            });
          }
          return yield* endRun(run, {
            turnId: null,
            outcome: "failed",
            reason: "Its message was taken back before it ran.",
          });
        }
        return;
      }
      // The user wrote before the message that continues it was sent, and
      // theirs went instead.
      if (message.value.trigger === "serverRestart" && message.value.notSent === true) {
        return yield* endRun(run, {
          turnId: null,
          outcome: "interrupted",
          reason: "A restart cut its turn off.",
        });
      }
      if (run.status === "queued") {
        yield* repo.updateRun({
          taskId: run.taskId,
          slotUtc: run.slotUtc,
          from: ["queued"],
          status: "started",
          now: new Date(now).toISOString(),
        });
        yield* changedRuns;
      }
      // Sent, but no turn of its own yet: wait while the thread works.
      const session = thread.session;
      const working =
        session !== null &&
        (session.status === "starting" ||
          session.status === "running" ||
          session.activeTurnId !== null);
      if (working || now - Date.parse(run.updatedAt) < NEVER_STARTED_GRACE_MS) return;
      return yield* endRun(run, {
        turnId: null,
        outcome: session?.status === "interrupted" ? "interrupted" : "failed",
        reason:
          session?.status === "interrupted"
            ? "Interrupted before its turn started."
            : plainRunError(session?.lastError, "Its turn never started."),
      });
    });

  // Additional settlement triggers are only for continued checks awaiting
  // capture. In particular a new chat still gets the provider's own error.
  const awaitingCapture = (run: ScheduledRunRow) =>
    run.launch?.target.kind === "thread" &&
    run.finish?.followUpMessageId != null &&
    run.finish.providerCompleted === true;

  const settleThreadRuns = (threadId: ThreadId, capturesOnly = false) =>
    Effect.gen(function* () {
      const now = yield* nowMillis;
      const runs = yield* repo.listRunsByThread(threadId);
      for (const run of runs) {
        if (isWorkingRun(run) && (!capturesOnly || awaitingCapture(run)))
          yield* settleRun(run, now);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("scheduled tasks could not settle a thread's runs", {
          threadId,
          cause: Cause.pretty(cause),
        }),
      ),
    );

  const nothingToReport: ScheduledTasksShape["nothingToReport"] = (threadId, messageId) =>
    repo.listRunsByThread(threadId).pipe(
      Effect.map((runs) =>
        runs.some(
          (run) =>
            run.messageId === messageId &&
            (run.status === "nothing_to_report" ||
              (isWorkingRun(run) && saysNothingToReport(run.finish))),
        ),
      ),
      Effect.orElseSucceed(() => false),
    );

  const holdCutRun: ScheduledTasksShape["holdCutRun"] = ({ threadId, messageIds }) =>
    repo.listRunsByThread(threadId).pipe(
      Effect.retry({ times: 5, schedule: Schedule.spaced("1 second") }),
      Effect.map((runs) => {
        const run = runs.find(
          (entry) =>
            isWorkingRun(entry) && entry.messageId !== null && messageIds.includes(entry.messageId),
        );
        if (run === undefined) return null;
        cutRuns.set(runKey(run), { run, continuedWith: null });
        return run.taskId;
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("scheduled tasks could not read a run a restart cut off", {
          threadId,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(null)),
      ),
    );

  const cutRunDealtWith: ScheduledTasksShape["cutRunDealtWith"] = (input) =>
    Effect.gen(function* () {
      for (const [key, { run }] of cutRuns) {
        if (run.threadId !== input.threadId) continue;
        if (input.continuedWith === null) {
          cutRuns.delete(key);
          yield* endRun(run, {
            turnId: input.turnId,
            outcome: "interrupted",
            reason:
              input.turnId === null
                ? "A restart cut it off before its turn started."
                : "A restart cut its turn off.",
          });
          continue;
        }
        cutRuns.set(key, { run, continuedWith: input.continuedWith });
        yield* followContinue(run, input.continuedWith);
        // Its turn may have ended already.
        yield* settleThreadRuns(input.threadId);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("scheduled tasks could not go on with a run a restart cut off", {
          threadId: input.threadId,
          cause: Cause.pretty(cause),
        }),
      ),
    );

  const recordFinish: ScheduledTasksShape["recordFinish"] = (input) =>
    Effect.gen(function* () {
      const runs = yield* repo.listRunsByThread(input.threadId);
      if (runs.length === 0) return "not_a_run" as const;
      const turn = yield* turns
        .getByTurnId({ threadId: input.threadId, turnId: input.turnId })
        .pipe(Effect.map(Option.getOrUndefined));
      const matching = runs.filter(
        (entry) => entry.messageId !== null && entry.messageId === turn?.pendingMessageId,
      );
      const run = matching[0];
      if (matching.length !== 1 || !run?.messageId || !run.launch) return "not_this_turn" as const;
      const target = run.launch.target;
      if (
        target.kind === "thread"
          ? input.dispatchMessageId !== run.messageId ||
            target.threadId !== input.threadId ||
            (target.participantId ?? null) !== input.participantId
          : input.dispatchMessageId !== undefined
      )
        return "not_this_turn" as const;
      if (!isWorkingRun(run)) return "already_ended" as const;
      return yield* repo.recordRunFinish({
        threadId: input.threadId,
        messageId: run.messageId,
        participantId: input.participantId ?? null,
        taskId: run.taskId,
        slotUtc: run.slotUtc,
        turnId: input.turnId,
        nothingToReport: input.nothingToReport,
        summary: input.summary,
        ...(input.problems !== undefined ? { problems: input.problems } : {}),
        now: yield* nowIso,
      });
    }).pipe(Effect.orElseSucceed(() => "not_a_run" as const));

  // ---------------------------------------------------------------------------
  // The scheduler
  // ---------------------------------------------------------------------------

  /**
   * Runs still launching that nobody here is launching: resumed. Ones that
   * started on their own wait for the computer to be fully awake; a run
   * the user started ("Run now") doesn't.
   */
  const resumeLaunches = Effect.gen(function* () {
    // Read again after settling old runs and claiming new slots in this pass.
    const launches = yield* repo.listLaunchingRuns.pipe(Effect.orElseSucceed(() => []));
    const stalled = launches.filter(
      (run) => !launching.has(runKey(run)) && !cutRuns.has(runKey(run)),
    );
    if (stalled.length === 0) return;
    const awake = stalled.every((run) => run.trigger === "manual")
      ? true
      : yield* systemWake.fullyAwake;
    let scheduledResumed = 0;
    for (const run of stalled) {
      if (!awake && run.trigger !== "manual") continue;
      const delay =
        run.trigger !== "manual" &&
        scheduledResumed > 0 &&
        Duration.isGreaterThan(burstStagger, Duration.zero)
          ? Duration.times(burstStagger, Math.min(scheduledResumed, MAX_BURST_STAGGER_SLOTS))
          : Duration.zero;
      if (run.trigger !== "manual") scheduledResumed += 1;
      yield* forkLaunchRun(run, delay);
    }
  });

  /**
   * Emits best-effort pre-warm hints for active tasks whose next slot falls
   * within UPCOMING_WARM_UP_LEAD_MS, so cold sessions and scratch indexes can
   * warm before the slot fires.
   */
  const emitUpcomingWarmUps = (tasks: ReadonlyArray<ScheduledTaskRow>, now: number) =>
    Effect.gen(function* () {
      for (const [key, slotMs] of warmedSlots) {
        if (slotMs <= now) warmedSlots.delete(key);
      }
      const candidates = tasks.filter((task) => {
        if (task.status !== "active" || task.nextSlotUtc === null) return false;
        const slotMs = Date.parse(task.nextSlotUtc);
        if (!Number.isFinite(slotMs) || slotMs <= now || slotMs > now + UPCOMING_WARM_UP_LEAD_MS) {
          return false;
        }
        return !warmedSlots.has(scheduledRunKey(task.id, task.nextSlotUtc));
      });
      if (candidates.length === 0) return;
      if (!(yield* systemWake.fullyAwake)) return;
      const [workingRuns, liveProviders] = yield* Effect.all(
        [
          repo.listWorkingRunRefs.pipe(Effect.orElseSucceed(() => [])),
          providers.getProviders.pipe(Effect.orElseSucceed(() => [])),
        ],
        { concurrency: "unbounded" },
      );
      const workingTaskIds = new Set(workingRuns.map((run) => run.taskId));
      for (const task of candidates) {
        const slotUtc = task.nextSlotUtc;
        if (slotUtc === null || workingTaskIds.has(task.id)) continue;
        const slotMs = Date.parse(slotUtc);
        const slotKey = scheduledRunKey(task.id, slotUtc);
        const launchProvider = liveProviders.find(
          (provider) => provider.instanceId === task.modelSelection.instanceId,
        );
        if (
          !launchProvider ||
          !launchProvider.enabled ||
          launchProvider.availability === "unavailable"
        ) {
          continue;
        }
        if (task.target.kind === "thread") {
          const thread = yield* readThread(task.target.threadId);
          if (
            thread === undefined ||
            thread.deletedAt !== null ||
            thread.archivedAt !== null ||
            thread.projectId !== task.projectId ||
            isLinkFenced(thread) ||
            agentLeft(thread, task.target)
          ) {
            warmedSlots.set(slotKey, slotMs);
            continue;
          }
          const session = thread.session;
          if (
            session !== null &&
            (session.status === "starting" ||
              session.status === "running" ||
              session.activeTurnId !== null)
          ) {
            continue;
          }
          warmedSlots.set(slotKey, slotMs);
          yield* PubSub.publish(warmUpHints, {
            kind: "thread",
            taskId: task.id,
            slotUtc,
            threadId: task.target.threadId,
            participantId: task.target.participantId ?? null,
            modelSelection: task.modelSelection,
            runtimeMode: saferRuntimeMode(task.runtimeMode, thread.runtimeMode),
          });
          continue;
        }
        warmedSlots.set(slotKey, slotMs);
        yield* PubSub.publish(warmUpHints, {
          kind: "new_thread",
          taskId: task.id,
          slotUtc,
          threadId: scheduledRunThreadId(task.id, slotUtc),
          projectId: task.projectId,
          checkout: task.checkout,
          modelSelection: task.modelSelection,
          runtimeMode: task.runtimeMode,
          interactionMode: task.interactionMode,
        });
      }
    });

  /**
   * Working runs checked against their threads, launching ones from a
   * previous process included.
   */
  const sweepRuns = (capturesOnly = false) =>
    Effect.gen(function* () {
      const now = yield* nowMillis;
      const working = yield* repo.listWorkingRuns.pipe(Effect.result);
      // A partial recovery query can succeed even if a queued run broke this read.
      // Wait for a complete sweep before retrying a possibly delivered launch.
      if (Result.isFailure(working)) {
        yield* Effect.logWarning(
          "scheduled tasks deferred recovery after a failed working-run read",
        );
        return false;
      }
      // A failed turn lookup does not tell us whether the message was sent.
      // Let the launch path check the queue and saved messages as usual.
      for (const run of working.success) {
        if (capturesOnly && !awaitingCapture(run)) continue;
        yield* settleRun(run, now).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("scheduled tasks could not check a run", {
              taskId: run.taskId,
              slotUtc: run.slotUtc,
              cause: Cause.pretty(cause),
            }),
          ),
        );
      }
      return true;
    });

  /**
   * Whether events can reach this computer: with an event task, a relay
   * connection down for EVENTS_UNREACHABLE_AFTER_MS says so on the page.
   */
  const checkEventsReachable = (tasks: ReadonlyArray<ScheduledTaskRow>, now: number) =>
    Effect.gen(function* () {
      const hasEventTask = tasks.some((task) => task.cadence.kind === "webhook");
      const connected = hasEventTask ? yield* relayHooks.connected : true;
      relayDownSince = connected ? null : (relayDownSince ?? now);
      const next = relayDownSince !== null && now - relayDownSince >= EVENTS_UNREACHABLE_AFTER_MS;
      if (next !== eventsUnreachable) {
        eventsUnreachable = next;
        yield* notify;
      }
    });

  const tick: ScheduledTasksShape["tick"] = Effect.gen(function* () {
    // Runs whose turns ended (one the previous process never saw end, say)
    // are settled first, so they never count against overlap or the cap of
    // the slots claimed next.
    const readWorkingRuns = yield* sweepRuns();
    const now = yield* nowMillis;
    const tasks = yield* repo.listTasks.pipe(Effect.orElseSucceed(() => []));
    yield* checkEventsReachable(tasks, now);
    let claimedAny = false;
    let launchedInBurst = 0;
    for (const task of tasks) {
      // A due slot waits, unclaimed, while the computer is only half awake.
      const due =
        task.status === "active" &&
        task.nextSlotUtc !== null &&
        Date.parse(task.nextSlotUtc) <= now;
      if (due && !(yield* systemWake.fullyAwake)) continue;
      const claimed = yield* claimDue(task, now).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("a scheduled task's slot could not be claimed", {
            taskId: task.id,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(null)),
        ),
      );
      if (claimed === null) continue;
      claimedAny = true;
      if (claimed.status === "launching") {
        const delay =
          launchedInBurst > 0 && Duration.isGreaterThan(burstStagger, Duration.zero)
            ? Duration.times(burstStagger, Math.min(launchedInBurst, MAX_BURST_STAGGER_SLOTS))
            : Duration.zero;
        launchedInBurst += 1;
        yield* forkLaunchRun(claimed, delay);
      }
    }
    if (claimedAny) yield* changedRuns;
    if (readWorkingRuns) yield* resumeLaunches;
    yield* expireRequests;
    yield* emitUpcomingWarmUps(tasks, now);
    // Event tasks' queues, after the runs that ended were settled: what
    // waited for room, and what the previous process left received.
    yield* events.drainAll;
    yield* events.prune;
    // GitHub updates that failed (gh signed out, say), every 5 minutes.
    yield* hooks.retryGitHubUpdates.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("event tasks: couldn't retry GitHub updates", {
          cause: Cause.pretty(cause),
        }),
      ),
    );
  });

  /** Events that can end, start or take back a run in a thread that has one. */
  const onEvent = (event: OrchestrationEvent) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "thread.turn-start-requested":
        case "thread.follow-up-unqueued":
        case "thread.session-set":
        case "thread.turn-completed":
        case "thread.turn-diff-completed":
        case "thread.archived":
        case "thread.deleted": {
          const threadId = event.payload.threadId;
          if (!workingThreads.has(threadId)) return;
          if (event.type === "thread.turn-diff-completed" && !event.payload.completesTurn) return;
          yield* settleThreadRuns(threadId, event.type === "thread.turn-diff-completed");
          return;
        }
        default:
          return;
      }
    });

  const start: ScheduledTasksShape["start"] = () =>
    Effect.gen(function* () {
      yield* Effect.logInfo("scheduled tasks: scheduler started");
      // Event tasks: addresses that wait on the relay, and its deliveries.
      yield* hooks.start();
      yield* events.start();
      const domainEvents = yield* engine.subscribeDomainEvents;
      yield* refreshWorkingThreads;
      yield* Effect.forkScoped(
        Stream.runForEach(domainEvents, (event) =>
          onEvent(event).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("scheduled tasks could not handle an event", {
                    eventType: event.type,
                    cause: Cause.pretty(cause),
                  }),
            ),
          ),
        ),
      );
      // The first pass settles what the previous process left (launches
      // resume, ended turns end their runs) and claims what came due while
      // it was off; then one every 30 seconds.
      yield* Effect.forkScoped(
        tick.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("the scheduler's pass failed", { cause: Cause.pretty(cause) }),
          ),
          Effect.repeat(Schedule.spaced(SCHEDULER_TICK)),
        ),
      );
    });

  // ---------------------------------------------------------------------------
  // Event tasks
  // ---------------------------------------------------------------------------

  // Typed outright: the pipeline launches through forkLaunchRun, and launches
  // wake the pipeline.
  const events: WebhookEvents = yield* makeWebhookEvents({
    hooks,
    launchRun: (run) => forkLaunchRun(run).pipe(Effect.asVoid),
    launchOf,
    takesFinishTool: (launch) => takesFinishTool(launch).pipe(Effect.orElseSucceed(() => false)),
    readThread,
    projectRoot: (task) =>
      readProject(task.projectId).pipe(Effect.map((project) => project?.workspaceRoot ?? null)),
    changed: changedRuns,
    fullyAwake: systemWake.fullyAwake,
  });

  /** An event-task call's failure in plain words: its own refusal, or what couldn't be done. */
  const eventTaskError =
    (what: string) =>
    (error: { readonly _tag: string }): ScheduledTaskError =>
      error instanceof EventTaskHookRefusal
        ? taskError(error.detail)
        : taskError(`Couldn't ${what}.`);

  /** The event task, or a refusal for any other. */
  const requireEventTask = (id: ScheduledTaskId) =>
    Effect.gen(function* () {
      const found = yield* repo.getTask(id).pipe(Effect.mapError(storageError("read the task")));
      if (Option.isNone(found)) return yield* taskError("That task was deleted.");
      if (found.value.cadence.kind !== "webhook") {
        return yield* taskError("This task doesn't start on events.");
      }
      return found.value;
    });

  const webhookAddress: ScheduledTasksShape["webhookAddress"] = (input) =>
    Effect.gen(function* () {
      yield* requireEventTask(input.id);
      // The task's detail is open: a look at its GitHub webhook, in the background.
      yield* hooks.checkGitHubHookSoon(input.id);
      return yield* hooks
        .address(input.id)
        .pipe(Effect.mapError(eventTaskError("read the address")));
    });

  const rotateWebhookAddress: ScheduledTasksShape["rotateWebhookAddress"] = (input) =>
    Effect.gen(function* () {
      yield* requireEventTask(input.id);
      const address = yield* hooks
        .rotate(input.id)
        .pipe(Effect.mapError(eventTaskError("give the task a new address")));
      yield* notify;
      return address;
    });

  const setWebhookSigningSecret: ScheduledTasksShape["setWebhookSigningSecret"] = (input) =>
    Effect.gen(function* () {
      yield* requireEventTask(input.id);
      const secret = yield* hooks
        .setSecret(input.id, input.secret)
        .pipe(Effect.mapError(eventTaskError("save the signing secret")));
      yield* notify;
      return secret;
    });

  const revealWebhookSigningSecret: ScheduledTasksShape["revealWebhookSigningSecret"] = (input) =>
    Effect.gen(function* () {
      yield* requireEventTask(input.id);
      return yield* hooks
        .revealSecret(input.id)
        .pipe(Effect.mapError(eventTaskError("read the signing secret")));
    });

  const gitHubContext: ScheduledTasksShape["gitHubContext"] = (input) =>
    hooks
      .gitHubContext(input.projectId)
      .pipe(Effect.mapError(eventTaskError("read the project's GitHub repository")));

  /** A GitHub connection change, then the task as the snapshot shows it. */
  const changeGitHub = (
    id: ScheduledTaskId,
    change: (id: ScheduledTaskId) => Effect.Effect<void, { readonly _tag: string }>,
    what: string,
  ) =>
    Effect.gen(function* () {
      yield* requireEventTask(id);
      yield* change(id).pipe(Effect.mapError(eventTaskError(what)));
      yield* notify;
      return yield* savedTask(yield* requireEventTask(id));
    });

  const connectGitHub: ScheduledTasksShape["connectGitHub"] = (input) =>
    changeGitHub(input.id, hooks.connectGitHub, "add the webhook to GitHub");

  const disconnectGitHub: ScheduledTasksShape["disconnectGitHub"] = (input) =>
    changeGitHub(input.id, hooks.disconnectGitHub, "remove the webhook from GitHub");

  const dismissWebhookAddressChange: ScheduledTasksShape["dismissWebhookAddressChange"] = (input) =>
    changeGitHub(input.id, hooks.dismissAddressChange, "save that");

  const listWebhookEvents: ScheduledTasksShape["listWebhookEvents"] = (input) =>
    events.listEvents(input).pipe(Effect.mapError(storageError("read the task's events")));

  const webhookEvent: ScheduledTasksShape["webhookEvent"] = (input) =>
    Effect.gen(function* () {
      const detail = yield* events
        .eventDetail(input)
        .pipe(Effect.mapError(storageError("read the event")));
      if (detail === null) return yield* taskError("That event is no longer in the log.");
      return detail;
    });

  const testWebhook: ScheduledTasksShape["testWebhook"] = (input) =>
    Effect.gen(function* () {
      const tested = yield* events
        .testEvent(input)
        .pipe(Effect.mapError(eventTaskError("send a test event")));
      if ("refusal" in tested) return yield* taskError(tested.refusal);
      if (input.startRun) yield* notify;
      return tested.detail;
    });

  const runWithWebhookEvent: ScheduledTasksShape["runWithWebhookEvent"] = (input) =>
    Effect.gen(function* () {
      const replayed = yield* events
        .replayEvent(input)
        .pipe(Effect.mapError(eventTaskError("run the event again")));
      if ("refusal" in replayed) return yield* taskError(replayed.refusal);
      yield* notify;
      return replayed.record;
    });

  const receiveLocalEvent: ScheduledTasksShape["receiveLocalEvent"] = (input) =>
    events.receiveLocal(input).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("event tasks: a local event couldn't be stored", {
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(503 as const)),
      ),
    );

  return ScheduledTasks.of({
    snapshot,
    changes,
    upcomingWarmUps,
    listRuns,
    create,
    update,
    remove,
    runNow,
    propose,
    pendingNotes,
    notesDelivered,
    waitingThreadIds,
    respondRequest,
    getTask,
    recordFinish,
    nothingToReport,
    beforeCaptureEnd,
    onTurnEnd,
    waitForThreads,
    holdCutRun,
    cutRunDealtWith,
    webhookAddress,
    rotateWebhookAddress,
    setWebhookSigningSecret,
    revealWebhookSigningSecret,
    gitHubContext,
    connectGitHub,
    disconnectGitHub,
    dismissWebhookAddressChange,
    listWebhookEvents,
    webhookEvent,
    testWebhook,
    runWithWebhookEvent,
    receiveLocalEvent,
    tick,
    start,
  });
});

export const ScheduledTasksLive = Layer.effect(ScheduledTasks, make);

/** The provider command reactor's source of answers for agents: see ScheduledTaskNotes. */
export const ScheduledTaskNotesLive = Layer.effect(
  ScheduledTaskNotes,
  Effect.gen(function* () {
    const scheduledTasks = yield* ScheduledTasks;
    return ScheduledTaskNotes.of({
      pendingFor: scheduledTasks.pendingNotes,
      delivered: scheduledTasks.notesDelivered,
    });
  }),
);

/** Runtime ingestion's hook for turns that end: see ScheduledRunTurnEnds. */
export const ScheduledRunTurnEndsLive = Layer.effect(
  ScheduledRunTurnEnds,
  Effect.gen(function* () {
    const scheduledTasks = yield* ScheduledTasks;
    return ScheduledRunTurnEnds.of({
      onTurnEnd: scheduledTasks.onTurnEnd,
      beforeCaptureEnd: scheduledTasks.beforeCaptureEnd,
    });
  }),
);
