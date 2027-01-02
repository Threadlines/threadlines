import * as Crypto from "node:crypto";

import {
  ChildThreadWorkspace,
  IsoDateTime,
  MessageId,
  ModelSelection,
  NonNegativeInt,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  SCHEDULED_RUN_PROBLEM_MAX_COUNT,
  ScheduledRunProblem,
  type ScheduledRunProblemKind,
  ScheduledRunStatus,
  ScheduledRunTrigger,
  ScheduledTaskCadence,
  ScheduledTaskCheckout,
  ScheduledTaskDeletionReview,
  ScheduledTaskDraft,
  ScheduledTaskId,
  type ScheduledTaskProblemKindSummary,
  type ScheduledTaskProblemSummary,
  ScheduledTaskRequest,
  ScheduledTaskStatus,
  ScheduledTaskTarget,
  ScheduledTaskUpdateInput,
  ThreadId,
  ThreadParticipantId,
  TrimmedNonEmptyString,
  TurnId,
} from "@threadlines/contracts";
import { SCHEDULED_TASK_RUN_CAP } from "@threadlines/shared/scheduledTasks";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

/**
 * Scheduled tasks and their runs, one
 * computer's own. A due slot is claimed in one transaction: the task's next
 * slot moves on only if it is still the one the scheduler read, the slot's
 * run row is inserted (unique on task and slot), and the run is decided
 * there too, launching or skipped, against every run still working. So a
 * slot runs at most once, whatever crashes or races with an edit or Run now.
 */

export const ScheduledTaskRow = Schema.Struct({
  id: ScheduledTaskId,
  name: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  projectId: ProjectId,
  checkout: ScheduledTaskCheckout,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  cadence: ScheduledTaskCadence,
  timeZone: TrimmedNonEmptyString,
  target: ScheduledTaskTarget,
  status: ScheduledTaskStatus,
  error: Schema.NullOr(Schema.String),
  /** The next slot due, a UTC instant; null for manual, paused, errored and done tasks. */
  nextSlotUtc: Schema.NullOr(IsoDateTime),
  /** The thread whose agent set it up; null for a task a person made. Set once. */
  originThreadId: Schema.NullOr(ThreadId),
  /** Goes up with every write; a write from an older read is refused. */
  revision: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ScheduledTaskRow = typeof ScheduledTaskRow.Type;

/**
 * Everything one run launches with, copied from its task when its slot was
 * claimed: a resumed launch reads only this, never the task as edited since.
 * `workspace` is where a new thread works, settled at the launch's first
 * stage and saved before anything is created.
 */
export const ScheduledRunLaunch = Schema.Struct({
  taskName: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  projectId: ProjectId,
  checkout: ScheduledTaskCheckout,
  workspace: Schema.NullOr(ChildThreadWorkspace),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  target: ScheduledTaskTarget,
  /**
   * The project's folder when the run was claimed: a launch (or a resumed
   * one) whose project moved since is refused rather than run elsewhere.
   * Absent on a run stored before it was recorded: not checked.
   */
  projectRoot: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * An event task's run: the event it is for. Its `prompt` is then the whole
   * first message, rendered from the event when the run was claimed.
   */
  event: Schema.optional(Schema.Struct({ eventId: TrimmedNonEmptyString, summary: Schema.String })),
});
export type ScheduledRunLaunch = typeof ScheduledRunLaunch.Type;

/** What a run's agent said with `scheduled_run_finish`, applied when its turn ends. */
export const ScheduledRunFinish = Schema.Struct({
  nothingToReport: Schema.Boolean,
  summary: Schema.NullOr(Schema.String),
  turnId: TurnId,
  /** Present only for a follow-up whose runtime and dispatch both matched. */
  followUpMessageId: Schema.optionalKey(MessageId),
  /** When a follow-up's latest finish call was recorded. A reply before it always shows. */
  recordedAt: Schema.optionalKey(IsoDateTime),
  providerCompleted: Schema.optionalKey(Schema.Boolean),
  quietConfirmed: Schema.optionalKey(Schema.Boolean),
  problems: Schema.optionalKey(Schema.Array(ScheduledRunProblem)),
});
export type ScheduledRunFinish = typeof ScheduledRunFinish.Type;

/**
 * Merges newly reported problems with any already recorded on the same turn so
 * overlapping or follow-up `scheduled_run_finish` calls without `problems`
 * never drop an earlier report. Deduplicates exact `(kind, detail)` pairs and
 * keeps up to `SCHEDULED_RUN_PROBLEM_MAX_COUNT` items.
 */
export function mergeScheduledRunProblems(
  existing: ReadonlyArray<ScheduledRunProblem> | undefined,
  incoming: ReadonlyArray<ScheduledRunProblem> | undefined,
): ReadonlyArray<ScheduledRunProblem> {
  const combined = [...(existing ?? []), ...(incoming ?? [])];
  if (combined.length === 0) return [];
  const seen = new Set<string>();
  const unique: Array<ScheduledRunProblem> = [];
  for (const item of combined) {
    const key = `${item.kind}\u0000${item.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  return unique.length <= SCHEDULED_RUN_PROBLEM_MAX_COUNT
    ? unique
    : unique.slice(unique.length - SCHEDULED_RUN_PROBLEM_MAX_COUNT);
}

/**
 * Problems reported by a run's own turn, or empty when none were reported or
 * the finish came from a different turn.
 */
export function validRunProblems(
  row: Pick<ScheduledRunRow, "turnId" | "finish">,
): ReadonlyArray<ScheduledRunProblem> {
  if (
    row.finish === null ||
    row.turnId === null ||
    row.finish.turnId !== row.turnId ||
    row.finish.problems === undefined ||
    row.finish.problems.length === 0
  ) {
    return [];
  }
  return row.finish.problems;
}

const RECENT_PROBLEMS_WINDOW = 20;

/**
 * Summarizes the newest consecutive streak of terminal runs (ordered newest
 * first) that reported problems. Stops at the first clean run so fixed issues
 * clear automatically.
 */
export function summarizeRecentRunProblems(
  rowsNewestFirst: ReadonlyArray<Pick<ScheduledRunRow, "slotUtc" | "turnId" | "finish">>,
): ScheduledTaskProblemSummary | null {
  let consecutiveRuns = 0;
  let latestAt: string | null = null;
  const byKind = new Map<
    ScheduledRunProblemKind,
    { runs: number; readonly latestDetail: ScheduledRunProblem["detail"] }
  >();
  for (const row of rowsNewestFirst) {
    const problems = validRunProblems(row);
    if (problems.length === 0) break;
    consecutiveRuns += 1;
    if (latestAt === null) latestAt = row.slotUtc;
    const seenKinds = new Set<ScheduledRunProblemKind>();
    for (const problem of problems) {
      if (seenKinds.has(problem.kind)) continue;
      seenKinds.add(problem.kind);
      const entry = byKind.get(problem.kind);
      if (entry === undefined) {
        byKind.set(problem.kind, { runs: 1, latestDetail: problem.detail });
      } else {
        entry.runs += 1;
      }
    }
  }
  if (consecutiveRuns === 0 || latestAt === null) return null;
  return {
    consecutiveRuns,
    byKind: [...byKind.entries()].map(([kind, entry]): ScheduledTaskProblemKindSummary => ({
      kind,
      runs: entry.runs,
      latestDetail: entry.latestDetail,
    })),
    latestAt,
  };
}

/** How far a run's launch got. */
export const ScheduledRunStage = Schema.Literals([
  "workspace",
  "create",
  "worktree",
  "setup",
  "turn",
  "submit",
]);
export type ScheduledRunStage = typeof ScheduledRunStage.Type;

export const ScheduledRunRow = Schema.Struct({
  taskId: ScheduledTaskId,
  slotUtc: IsoDateTime,
  trigger: ScheduledRunTrigger,
  status: ScheduledRunStatus,
  stage: Schema.NullOr(ScheduledRunStage),
  reason: Schema.NullOr(Schema.String),
  launch: Schema.NullOr(ScheduledRunLaunch),
  threadId: Schema.NullOr(ThreadId),
  messageId: Schema.NullOr(MessageId),
  turnId: Schema.NullOr(TurnId),
  finish: Schema.NullOr(ScheduledRunFinish),
  summary: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ScheduledRunRow = typeof ScheduledRunRow.Type;

/** An agent's create or edit, kept whole until the user answers. */
export const ScheduledTaskChange = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("create"), draft: ScheduledTaskDraft }),
  Schema.Struct({ kind: Schema.Literal("update"), input: ScheduledTaskUpdateInput }),
]);
export type ScheduledTaskChange = typeof ScheduledTaskChange.Type;

const ScheduledTaskRequestPayload = Schema.Struct({
  /** The first deletion in a series of corrections owns the card's place in the queue. */
  queueStartId: Schema.optionalKey(TrimmedNonEmptyString),
  change: Schema.Union([
    ScheduledTaskChange,
    // A deletion request outlives the task. Never copy the prompt into it.
    Schema.Struct({
      kind: Schema.Literal("delete"),
      review: ScheduledTaskDeletionReview,
      historyKey: Schema.String,
      turnId: TurnId,
      mode: Schema.Literals(["ask", "auto"]),
    }),
  ]),
  name: TrimmedNonEmptyString,
  details: Schema.Array(Schema.String),
});

export const ScheduledTaskRequestStatus = Schema.Literals([
  "waiting",
  "allowed",
  "denied",
  "expired",
  "failed",
]);
export type ScheduledTaskRequestStatus = typeof ScheduledTaskRequestStatus.Type;

export const ScheduledTaskRequestRow = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  threadId: ThreadId,
  /** The room agent that asked; null for the thread's own. */
  participantId: Schema.NullOr(ThreadParticipantId),
  action: ScheduledTaskRequest.fields.action,
  taskId: Schema.NullOr(ScheduledTaskId),
  payload: ScheduledTaskRequestPayload,
  status: ScheduledTaskRequestStatus,
  detail: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  decidedAt: Schema.NullOr(IsoDateTime),
  /** When the agent that asked was told the answer (at its next turn). */
  notedAt: Schema.NullOr(IsoDateTime),
});
export type ScheduledTaskRequestRow = typeof ScheduledTaskRequestRow.Type;

const RequestDbRow = Schema.Struct({
  ...ScheduledTaskRequestRow.fields,
  payload: Schema.fromJsonString(ScheduledTaskRequestPayload),
});
const encodeRequestPayload = Schema.encodeSync(Schema.fromJsonString(ScheduledTaskRequestPayload));

const TaskDbRow = Schema.Struct({
  ...ScheduledTaskRow.fields,
  modelSelection: Schema.fromJsonString(ModelSelection),
  cadence: Schema.fromJsonString(ScheduledTaskCadence),
  target: Schema.fromJsonString(ScheduledTaskTarget),
});
const RunDbRow = Schema.Struct({
  ...ScheduledRunRow.fields,
  launch: Schema.NullOr(Schema.fromJsonString(ScheduledRunLaunch)),
  finish: Schema.NullOr(Schema.fromJsonString(ScheduledRunFinish)),
});
const RecentRunProblemDbRow = Schema.Struct({
  taskId: ScheduledTaskId,
  slotUtc: IsoDateTime,
  turnId: Schema.NullOr(TurnId),
  finish: Schema.NullOr(Schema.fromJsonString(ScheduledRunFinish)),
});

const encodeModelSelection = Schema.encodeSync(Schema.fromJsonString(ModelSelection));
const encodeCadence = Schema.encodeSync(Schema.fromJsonString(ScheduledTaskCadence));
const encodeTarget = Schema.encodeSync(Schema.fromJsonString(ScheduledTaskTarget));
const encodeLaunch = Schema.encodeSync(Schema.fromJsonString(ScheduledRunLaunch));
const encodeFinish = Schema.encodeSync(Schema.fromJsonString(ScheduledRunFinish));

/** Runs that are not done: they count against overlap and the computer's cap. */
export const WORKING_RUN_STATUSES: ReadonlyArray<ScheduledRunStatus> = [
  "launching",
  "queued",
  "started",
];
export const isWorkingRun = (run: Pick<ScheduledRunRow, "status">) =>
  WORKING_RUN_STATUSES.includes(run.status);

export const SKIP_REASON_PREVIOUS_WORKING = "The previous run was still working.";
/** An event task's runs that may work at once. */
export const EVENT_TASK_RUN_CAP = 2;
export const SKIP_REASON_CAP = `${SCHEDULED_TASK_RUN_CAP} scheduled runs were already working.`;

const working = `('launching', 'queued', 'started')`;

export class ScheduledTaskRepositoryError extends Data.TaggedError("ScheduledTaskRepositoryError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

/** A run to record for a slot: launched with this snapshot, unless overlap skips it. */
export interface ScheduledRunClaim {
  readonly slotUtc: string;
  readonly trigger: ScheduledRunTrigger;
  readonly launch: ScheduledRunLaunch;
}

/** The history a deletion would erase and any work or event records that prevent it. */
interface DeletionHistory {
  readonly historyKey: string;
  readonly runCount: number;
  readonly lastRunAt: string | null;
  readonly busy: boolean;
  readonly hasEvents: boolean;
}

/** A recurring task may wait longer than either inactivity timer between runs. */
export function protectedScheduleThreads(repository: ScheduledTaskRepositoryShape) {
  return Effect.all([repository.listTasks, repository.listWaitingRequests]).pipe(
    Effect.map(
      ([tasks, requests]) =>
        new Set([
          ...requests.map((request) => request.threadId),
          ...tasks.flatMap((task) => (task.target.kind === "thread" ? [task.target.threadId] : [])),
        ]),
    ),
  );
}

export interface ScheduledTaskRepositoryShape {
  readonly listTasks: Effect.Effect<ReadonlyArray<ScheduledTaskRow>, ScheduledTaskRepositoryError>;
  readonly getTask: (
    id: ScheduledTaskId,
  ) => Effect.Effect<Option.Option<ScheduledTaskRow>, ScheduledTaskRepositoryError>;
  readonly insertTask: (row: ScheduledTaskRow) => Effect.Effect<void, ScheduledTaskRepositoryError>;
  /**
   * Writes the whole task over the stored one, only while the stored one is
   * still at `row.revision`; false when another write came first.
   */
  readonly saveTask: (
    row: ScheduledTaskRow,
  ) => Effect.Effect<boolean, ScheduledTaskRepositoryError>;
  /**
   * Allows an agent's waiting request and makes its change in one go: the
   * new task inserted, or the edited one saved (only at its revision).
   * `answered`: someone answered it first, and nothing changed; `changed`:
   * the task moved on since `write` was worked out, and nothing changed.
   */
  readonly allowRequest: (input: {
    readonly requestId: string;
    readonly write:
      | { readonly kind: "insert"; readonly row: ScheduledTaskRow }
      | { readonly kind: "save"; readonly row: ScheduledTaskRow };
    readonly now: string;
  }) => Effect.Effect<"allowed" | "answered" | "changed", ScheduledTaskRepositoryError>;
  /** Deletes the task and its run history; returns the runs it had. */
  readonly deleteTask: (
    id: ScheduledTaskId,
  ) => Effect.Effect<ReadonlyArray<ScheduledRunRow>, ScheduledTaskRepositoryError>;
  /** Reads all slots, including manual runs that leave the task revision unchanged. */
  readonly deletionHistory: (
    id: ScheduledTaskId,
  ) => Effect.Effect<DeletionHistory, ScheduledTaskRepositoryError>;
  /** Delete without collecting threads. Recheck the review in the same transaction first. */
  readonly deleteTaskAndHistory: (
    id: ScheduledTaskId,
  ) => Effect.Effect<void, ScheduledTaskRepositoryError>;
  /**
   * Claims a task's due slot: only while the task is still active at
   * `expectedRevision` with its next slot at `expectedNextSlotUtc`, moves it
   * to `nextSlotUtc` (and to `done` when that was its last slot), records the
   * slots it missed as one skipped row, and records the run. None when the
   * task moved on meanwhile (edited, paused, deleted), and with
   * `waitWhenBusy`, when overlap would skip the run: the slot stays due.
   */
  readonly claimSlot: (input: {
    readonly taskId: ScheduledTaskId;
    readonly expectedRevision: number;
    readonly expectedNextSlotUtc: string;
    readonly nextSlotUtc: string | null;
    readonly done: boolean;
    /** A one-time task's only run waits for room rather than being skipped. */
    readonly waitWhenBusy: boolean;
    readonly missed: { readonly slotUtc: string; readonly reason: string } | null;
    readonly run: ScheduledRunClaim | { readonly slotUtc: string; readonly skipReason: string };
    readonly now: string;
  }) => Effect.Effect<Option.Option<ScheduledRunRow>, ScheduledTaskRepositoryError>;
  /**
   * Records a run asked for by hand (Run now): skipped too when overlap says
   * so. None when the task is gone or moved past `expectedRevision` (deleted
   * or edited since it was read), so no launch outlives its task.
   */
  readonly claimManualRun: (input: {
    readonly taskId: ScheduledTaskId;
    readonly expectedRevision: number;
    readonly run: ScheduledRunClaim;
    readonly now: string;
  }) => Effect.Effect<Option.Option<ScheduledRunRow>, ScheduledTaskRepositoryError>;
  /**
   * Sets a task's next slot, status and error (an error found at a tick),
   * only while it is still at `expectedRevision`.
   */
  readonly setTaskSchedule: (input: {
    readonly taskId: ScheduledTaskId;
    readonly expectedRevision: number;
    readonly status: ScheduledTaskRow["status"];
    readonly error: string | null;
    readonly nextSlotUtc: string | null;
    readonly now: string;
  }) => Effect.Effect<void, ScheduledTaskRepositoryError>;
  readonly getRun: (input: {
    readonly taskId: ScheduledTaskId;
    readonly slotUtc: string;
  }) => Effect.Effect<Option.Option<ScheduledRunRow>, ScheduledTaskRepositoryError>;
  /** A task's runs, newest slot first; `withoutEvents` leaves event runs out. */
  readonly listRuns: (input: {
    readonly taskId: ScheduledTaskId;
    readonly before?: string | undefined;
    readonly limit: number;
    readonly withoutEvents?: boolean;
  }) => Effect.Effect<ReadonlyArray<ScheduledRunRow>, ScheduledTaskRepositoryError>;
  /** How many runs events started for the task since `since` (when they were claimed). */
  readonly countEventRunsSince: (input: {
    readonly taskId: ScheduledTaskId;
    readonly since: string;
  }) => Effect.Effect<number, ScheduledTaskRepositoryError>;
  /**
   * Claims a run for an event, in one
   * transaction: only while the task is still active at `expectedRevision`,
   * the event still queued, and the issue's subject row as it was read
   * (`changed` otherwise, and nothing is written). It needs fewer than 2 of
   * the task's runs working and fewer than 3 scheduled runs working on the
   * computer (`busy` otherwise). Claimed: the run row (its slot the event's
   * receive time, a millisecond on for each one taken), the subject reserved
   * for its new thread or touched for a follow-up, the duplicate key
   * recorded, and the event `ran` (a new thread) or `joined` (a follow-up).
   */
  readonly claimEventRun: (input: {
    readonly taskId: ScheduledTaskId;
    readonly expectedRevision: number;
    readonly eventId: string;
    readonly receivedAt: string;
    readonly launch: ScheduledRunLaunch;
    readonly subject: {
      readonly key: string;
      readonly projectId: ProjectId;
      /** The row as read (null: there was none). */
      readonly expected: {
        readonly threadId: string | null;
        readonly reservedByRun: string | null;
        readonly updatedAt: string;
      } | null;
      /** Reserve it for this run's new thread; otherwise the run follows its thread. */
      readonly reserve: boolean;
    } | null;
    readonly dedupeHash: string | null;
    readonly missingFields: ReadonlyArray<string>;
    /** Whether its signature passed (or the task checks none). */
    readonly verified: boolean;
    /** Whether that pass checked a signature (false: the task checks none). */
    readonly signatureChecked: boolean;
    readonly now: string;
  }) => Effect.Effect<
    | { readonly kind: "claimed"; readonly run: ScheduledRunRow }
    | { readonly kind: "busy"; readonly reason: "task" | "computer" }
    | { readonly kind: "changed" },
    ScheduledTaskRepositoryError
  >;
  /** Each task's newest run, working count, and active streak of runs with reported problems. */
  readonly runSummaries: Effect.Effect<
    ReadonlyMap<
      ScheduledTaskId,
      {
        readonly last: ScheduledRunRow | null;
        readonly working: number;
        readonly recentProblems: ScheduledTaskProblemSummary | null;
      }
    >,
    ScheduledTaskRepositoryError
  >;
  /** Every run still launching, queued or started. */
  readonly listWorkingRuns: Effect.Effect<
    ReadonlyArray<ScheduledRunRow>,
    ScheduledTaskRepositoryError
  >;
  /** Runs still eligible for launch recovery, in creation order. */
  readonly listLaunchingRuns: ScheduledTaskRepositoryShape["listWorkingRuns"];
  /** One reference per active run, including concurrent runs of one task. */
  readonly listWorkingRunRefs: Effect.Effect<
    ReadonlyArray<Pick<ScheduledRunRow, "taskId" | "threadId">>,
    ScheduledTaskRepositoryError
  >;
  readonly listRunsByThread: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ScheduledRunRow>, ScheduledTaskRepositoryError>;
  /**
   * Moves one run on; only from `from` when given. True when it changed.
   * Null fields clear, absent ones stay.
   */
  readonly updateRun: (input: {
    readonly taskId: ScheduledTaskId;
    readonly slotUtc: string;
    readonly from?: ReadonlyArray<ScheduledRunStatus>;
    /** Only while the run still follows this message. */
    readonly fromMessageId?: MessageId | null;
    readonly status?: ScheduledRunStatus;
    readonly stage?: ScheduledRunStage | null;
    readonly reason?: string | null;
    readonly launch?: ScheduledRunLaunch;
    readonly threadId?: ThreadId | null;
    readonly messageId?: MessageId | null;
    readonly turnId?: TurnId | null;
    readonly finish?: ScheduledRunFinish | null;
    readonly summary?: string | null;
    readonly now: string;
  }) => Effect.Effect<boolean, ScheduledTaskRepositoryError>;
  /**
   * Atomically records a working run's `scheduled_run_finish` payload, merging
   * any problems already recorded for the same `turnId` inside a transaction.
   */
  readonly completeFollowUp: (
    threadId: ThreadId,
    messageId: MessageId,
    turnId: TurnId,
  ) => Effect.Effect<void, ScheduledTaskRepositoryError>;
  readonly recordRunFinish: (input: {
    readonly messageId: MessageId;
    readonly threadId: ThreadId;
    readonly participantId: ThreadParticipantId | null;
    readonly taskId: ScheduledTaskId;
    readonly slotUtc: string;
    readonly turnId: TurnId;
    readonly nothingToReport: boolean;
    readonly summary: string | null;
    readonly problems?: ReadonlyArray<ScheduledRunProblem> | undefined;
    readonly now: string;
  }) => Effect.Effect<
    "recorded" | "recorded_with_problems" | "already_ended",
    ScheduledTaskRepositoryError
  >;
  /** Keep the first proposal for each id. Only the latest deletion in a chat can be answered. */
  readonly insertRequest: (
    row: Omit<ScheduledTaskRequestRow, "status" | "detail" | "decidedAt" | "notedAt">,
  ) => Effect.Effect<ScheduledTaskRequestRow, ScheduledTaskRepositoryError>;
  /** A thread's answered requests whose agent hasn't been told yet, oldest answer first. */
  readonly listUnnotedRequests: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ScheduledTaskRequestRow>, ScheduledTaskRepositoryError>;
  /** Records that the agents that asked were told these answers. */
  readonly markRequestsNoted: (input: {
    readonly requestIds: ReadonlyArray<string>;
    readonly now: string;
  }) => Effect.Effect<void, ScheduledTaskRepositoryError>;
  readonly getRequest: (
    requestId: string,
  ) => Effect.Effect<Option.Option<ScheduledTaskRequestRow>, ScheduledTaskRepositoryError>;
  readonly listWaitingRequests: Effect.Effect<
    ReadonlyArray<ScheduledTaskRequestRow>,
    ScheduledTaskRepositoryError
  >;
  /** Answers a waiting request; false when it was already answered. */
  readonly decideRequest: (input: {
    readonly requestId: string;
    readonly status: Exclude<ScheduledTaskRequestStatus, "waiting">;
    readonly detail: string | null;
    readonly now: string;
  }) => Effect.Effect<boolean, ScheduledTaskRepositoryError>;
}

export class ScheduledTaskRepository extends Context.Service<
  ScheduledTaskRepository,
  ScheduledTaskRepositoryShape
>()("threadlines/scheduled/ScheduledTaskRepository") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const wrap =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.mapError((cause) => new ScheduledTaskRepositoryError({ operation, cause })),
      );

  const selectTask = `
    SELECT
      task_id AS "id",
      name AS "name",
      prompt AS "prompt",
      project_id AS "projectId",
      checkout AS "checkout",
      model_selection_json AS "modelSelection",
      runtime_mode AS "runtimeMode",
      interaction_mode AS "interactionMode",
      cadence_json AS "cadence",
      time_zone AS "timeZone",
      target_json AS "target",
      status AS "status",
      error AS "error",
      next_slot_utc AS "nextSlotUtc",
      origin_thread_id AS "originThreadId",
      revision AS "revision",
      created_at AS "createdAt",
      updated_at AS "updatedAt"
    FROM scheduled_tasks
  `;

  const runColumns = `
      task_id AS "taskId",
      slot_utc AS "slotUtc",
      run_trigger AS "trigger",
      status AS "status",
      stage AS "stage",
      reason AS "reason",
      launch_json AS "launch",
      thread_id AS "threadId",
      message_id AS "messageId",
      turn_id AS "turnId",
      finish_json AS "finish",
      summary AS "summary",
      created_at AS "createdAt",
      updated_at AS "updatedAt"
  `;
  const selectRun = `SELECT ${runColumns} FROM scheduled_runs`;

  const findTasks = (where: string, params: ReadonlyArray<string>) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: TaskDbRow,
      execute: () => sql.unsafe(`${selectTask} ${where}`, [...params]),
    })(undefined);

  const findRuns = (where: string, params: ReadonlyArray<string | number>) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: RunDbRow,
      execute: () => sql.unsafe(`${selectRun} ${where}`, [...params]),
    })(undefined);

  const listTasks: ScheduledTaskRepositoryShape["listTasks"] = findTasks(
    "ORDER BY created_at, task_id",
    [],
  ).pipe(wrap("listTasks"));

  const getTask: ScheduledTaskRepositoryShape["getTask"] = (id) =>
    findTasks("WHERE task_id = ?", [id]).pipe(
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
      wrap("getTask"),
    );

  const taskValues = (row: ScheduledTaskRow) => [
    row.name,
    row.prompt,
    row.projectId,
    row.checkout,
    encodeModelSelection(row.modelSelection),
    row.runtimeMode,
    row.interactionMode,
    encodeCadence(row.cadence),
    row.timeZone,
    encodeTarget(row.target),
    row.status,
    row.error,
    row.nextSlotUtc,
  ];

  const insertTaskRow = (row: ScheduledTaskRow) =>
    sql.unsafe(
      `INSERT INTO scheduled_tasks (
         task_id, name, prompt, project_id, checkout, model_selection_json, runtime_mode,
         interaction_mode, cadence_json, time_zone, target_json, status, error, next_slot_utc,
         origin_thread_id, revision, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id) DO NOTHING`,
      [row.id, ...taskValues(row), row.originThreadId, row.revision, row.createdAt, row.updatedAt],
    );

  const insertTask: ScheduledTaskRepositoryShape["insertTask"] = (row) =>
    insertTaskRow(row).pipe(Effect.asVoid, wrap("insertTask"));

  /** The whole row over the stored one at `row.revision`; true when it was still there. */
  const saveTaskRow = (row: ScheduledTaskRow) =>
    sql
      .unsafe<{ readonly id: string }>(
        `UPDATE scheduled_tasks SET
           name = ?, prompt = ?, project_id = ?, checkout = ?, model_selection_json = ?,
           runtime_mode = ?, interaction_mode = ?, cadence_json = ?, time_zone = ?,
           target_json = ?, status = ?, error = ?, next_slot_utc = ?, updated_at = ?,
           revision = revision + 1
         WHERE task_id = ? AND revision = ?
         RETURNING task_id AS "id"`,
        [...taskValues(row), row.updatedAt, row.id, row.revision],
      )
      .pipe(Effect.map((rows) => rows.length > 0));

  const saveTask: ScheduledTaskRepositoryShape["saveTask"] = (row) =>
    saveTaskRow(row).pipe(wrap("saveTask"));

  /** Ends a transaction that must not commit: nothing it did is kept. */
  class RolledBack extends Data.TaggedError("RolledBack")<{
    readonly outcome: "answered" | "changed";
  }> {}

  const allowRequest: ScheduledTaskRepositoryShape["allowRequest"] = (input) =>
    Effect.gen(function* () {
      const answered = yield* sql<{ readonly id: string }>`
        UPDATE scheduled_task_requests
        SET status = 'allowed', detail = NULL, decided_at = ${input.now}
        WHERE request_id = ${input.requestId} AND status = 'waiting'
        RETURNING request_id AS "id"
      `;
      if (answered.length === 0) return yield* new RolledBack({ outcome: "answered" });
      if (input.write.kind === "insert") {
        yield* insertTaskRow(input.write.row);
      } else if (!(yield* saveTaskRow(input.write.row))) {
        return yield* new RolledBack({ outcome: "changed" });
      }
      return "allowed" as const;
    }).pipe(
      sql.withTransaction,
      Effect.catchTag("RolledBack", (rolledBack) => Effect.succeed(rolledBack.outcome)),
      wrap("allowRequest"),
    );

  const deletionHistory: ScheduledTaskRepositoryShape["deletionHistory"] = (id) =>
    Effect.gen(function* () {
      // A task switched away from webhooks can still have deliveries, secrets or cleanup pending.
      const [related] = yield* sql<{ readonly found: number }>`
        SELECT EXISTS (
          SELECT 1 FROM scheduled_task_webhooks WHERE task_id = ${id}
          UNION ALL SELECT 1 FROM webhook_hooks WHERE task_id = ${id}
          UNION ALL SELECT 1 FROM webhook_secrets WHERE task_id = ${id}
          UNION ALL SELECT 1 FROM webhook_events WHERE task_id = ${id}
          UNION ALL SELECT 1 FROM webhook_seen WHERE task_id = ${id}
          UNION ALL SELECT 1 FROM scheduled_webhook_subjects WHERE task_id = ${id}
          UNION ALL SELECT 1 FROM webhook_github_removals WHERE task_id = ${id}
        ) AS found
      `;
      let hasEvents = related?.found !== 0;
      let busy = false;
      let runCount = 0;
      let lastRunAt: string | null = null;

      // Hash every column in slot order. A changed older run can have the same timestamp.
      // Read a page at a time so only a bounded number of launch prompts are in memory.
      const hash = Crypto.createHash("sha256");
      const pageSize = 32;
      // The query also returns every persisted field for the fingerprint.
      type HistoryRow = {
        readonly slot_utc: string;
        readonly status: ScheduledRunStatus;
        readonly eventRun: number;
      };
      while (true) {
        const after = lastRunAt === null ? sql`` : sql`AND slot_utc > ${lastRunAt}`;
        const rows: ReadonlyArray<HistoryRow> = yield* sql<HistoryRow>`
          SELECT *, (run_trigger = 'webhook' OR event_id IS NOT NULL
            OR json_type(launch_json, '$.event') IS NOT NULL) AS "eventRun"
          FROM scheduled_runs WHERE task_id = ${id} ${after}
          ORDER BY slot_utc LIMIT ${pageSize}
        `;
        for (const row of rows) {
          hash.update(JSON.stringify(row));
          busy ||= isWorkingRun(row);
          hasEvents ||= row.eventRun !== 0;
          lastRunAt = row.slot_utc;
        }
        runCount += rows.length;
        if (rows.length < pageSize) break;
      }
      return { historyKey: hash.digest("hex"), runCount, lastRunAt, busy, hasEvents };
    }).pipe(sql.withTransaction, wrap("deletionHistory"));

  const deleteRows = (id: ScheduledTaskId) =>
    Effect.gen(function* () {
      yield* sql`DELETE FROM scheduled_runs WHERE task_id = ${id}`;
      yield* sql`DELETE FROM scheduled_tasks WHERE task_id = ${id}`;
    });

  const deleteTaskAndHistory: ScheduledTaskRepositoryShape["deleteTaskAndHistory"] = (id) =>
    deleteRows(id).pipe(sql.withTransaction, wrap("deleteTaskAndHistory"));

  const deleteTask: ScheduledTaskRepositoryShape["deleteTask"] = (id) =>
    Effect.gen(function* () {
      const runs = yield* findRuns("WHERE task_id = ?", [id]);
      yield* deleteRows(id);
      return runs;
    }).pipe(sql.withTransaction, wrap("deleteTask"));

  const getRunRow = (taskId: string, slotUtc: string) =>
    findRuns("WHERE task_id = ? AND slot_utc = ?", [taskId, slotUtc]).pipe(
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
    );

  const insertSkipped = (
    taskId: string,
    trigger: string,
    slotUtc: string,
    reason: string,
    now: string,
  ) =>
    sql`
      INSERT INTO scheduled_runs (
        task_id, slot_utc, run_trigger, status, reason, created_at, updated_at
      ) VALUES (${taskId}, ${slotUtc}, ${trigger}, 'skipped', ${reason}, ${now}, ${now})
      ON CONFLICT(task_id, slot_utc) DO NOTHING
    `;

  /**
   * Records `run` for a slot, decided against every working run: skipped
   * while the task's own previous run works, or the computer's cap is full.
   * Call inside a transaction.
   */
  /** Why a new run of the task would be skipped now (overlap, or the cap); null if it wouldn't. */
  const busyReason = (taskId: string) =>
    Effect.gen(function* () {
      const counts = yield* sql<{ readonly task: number | null; readonly all: number }>`
        SELECT
          SUM(CASE WHEN task_id = ${taskId} THEN 1 ELSE 0 END) AS "task",
          COUNT(*) AS "all"
        FROM scheduled_runs
        WHERE status IN ('launching', 'queued', 'started')
      `;
      const taskWorking = Number(counts[0]?.task ?? 0);
      const allWorking = Number(counts[0]?.all ?? 0);
      return taskWorking > 0
        ? SKIP_REASON_PREVIOUS_WORKING
        : allWorking >= SCHEDULED_TASK_RUN_CAP
          ? SKIP_REASON_CAP
          : null;
    });

  const insertDecidedRun = (taskId: string, run: ScheduledRunClaim, now: string) =>
    Effect.gen(function* () {
      const skipReason = yield* busyReason(taskId);
      if (skipReason !== null) {
        yield* insertSkipped(taskId, run.trigger, run.slotUtc, skipReason, now);
      } else {
        yield* sql`
          INSERT INTO scheduled_runs (
            task_id, slot_utc, run_trigger, status, launch_json, created_at, updated_at
          ) VALUES (
            ${taskId}, ${run.slotUtc}, ${run.trigger}, 'launching', ${encodeLaunch(run.launch)},
            ${now}, ${now}
          )
          ON CONFLICT(task_id, slot_utc) DO NOTHING
        `;
      }
      return Option.getOrThrow(yield* getRunRow(taskId, run.slotUtc));
    });

  const claimSlot: ScheduledTaskRepositoryShape["claimSlot"] = (input) =>
    Effect.gen(function* () {
      if (input.waitWhenBusy && !("skipReason" in input.run)) {
        if ((yield* busyReason(input.taskId)) !== null) return Option.none();
      }
      const moved = yield* sql<{ readonly id: string }>`
        UPDATE scheduled_tasks SET
          next_slot_utc = ${input.nextSlotUtc},
          status = ${input.done ? "done" : "active"},
          revision = revision + 1,
          updated_at = ${input.now}
        WHERE task_id = ${input.taskId}
          AND status = 'active'
          AND revision = ${input.expectedRevision}
          AND next_slot_utc = ${input.expectedNextSlotUtc}
        RETURNING task_id AS "id"
      `;
      if (moved.length === 0) return Option.none();
      if (input.missed !== null) {
        yield* insertSkipped(
          input.taskId,
          "catch_up",
          input.missed.slotUtc,
          input.missed.reason,
          input.now,
        );
      }
      if ("skipReason" in input.run) {
        yield* insertSkipped(
          input.taskId,
          "schedule",
          input.run.slotUtc,
          input.run.skipReason,
          input.now,
        );
        return yield* getRunRow(input.taskId, input.run.slotUtc);
      }
      return Option.some(yield* insertDecidedRun(input.taskId, input.run, input.now));
    }).pipe(sql.withTransaction, wrap("claimSlot"));

  const claimManualRun: ScheduledTaskRepositoryShape["claimManualRun"] = (input) =>
    Effect.gen(function* () {
      const current = yield* sql<{ readonly id: string }>`
        SELECT task_id AS "id" FROM scheduled_tasks
        WHERE task_id = ${input.taskId} AND revision = ${input.expectedRevision}
      `;
      if (current.length === 0) return Option.none();
      return Option.some(yield* insertDecidedRun(input.taskId, input.run, input.now));
    }).pipe(sql.withTransaction, wrap("claimManualRun"));

  const setTaskSchedule: ScheduledTaskRepositoryShape["setTaskSchedule"] = (input) =>
    sql`
      UPDATE scheduled_tasks SET
        status = ${input.status},
        error = ${input.error},
        next_slot_utc = ${input.nextSlotUtc},
        revision = revision + 1,
        updated_at = ${input.now}
      WHERE task_id = ${input.taskId} AND revision = ${input.expectedRevision}
    `.pipe(Effect.asVoid, wrap("setTaskSchedule"));

  const getRun: ScheduledTaskRepositoryShape["getRun"] = (input) =>
    getRunRow(input.taskId, input.slotUtc).pipe(wrap("getRun"));

  const listRuns: ScheduledTaskRepositoryShape["listRuns"] = (input) => {
    const events = input.withoutEvents === true ? " AND run_trigger != 'webhook'" : "";
    return (
      input.before === undefined
        ? findRuns(`WHERE task_id = ?${events} ORDER BY slot_utc DESC LIMIT ?`, [
            input.taskId,
            input.limit,
          ])
        : findRuns(`WHERE task_id = ? AND slot_utc < ?${events} ORDER BY slot_utc DESC LIMIT ?`, [
            input.taskId,
            input.before,
            input.limit,
          ])
    ).pipe(wrap("listRuns"));
  };

  const countEventRunsSince: ScheduledTaskRepositoryShape["countEventRunsSince"] = (input) =>
    sql<{ readonly count: number }>`
      SELECT COUNT(*) AS "count" FROM scheduled_runs
      WHERE task_id = ${input.taskId} AND run_trigger = 'webhook' AND created_at >= ${input.since}
    `.pipe(
      Effect.map((rows) => Number(rows[0]?.count ?? 0)),
      wrap("countEventRunsSince"),
    );

  const claimEventRun: ScheduledTaskRepositoryShape["claimEventRun"] = (input) =>
    Effect.gen(function* () {
      const task = yield* sql<{ readonly id: string }>`
        SELECT task_id AS "id" FROM scheduled_tasks
        WHERE task_id = ${input.taskId} AND revision = ${input.expectedRevision}
          AND status = 'active'
      `;
      if (task.length === 0) return yield* new RolledBack({ outcome: "changed" });
      const queued = yield* sql<{ readonly id: string }>`
        SELECT event_id AS "id" FROM webhook_events
        WHERE event_id = ${input.eventId} AND status IN ('received', 'waiting')
      `;
      if (queued.length === 0) return yield* new RolledBack({ outcome: "changed" });
      const counts = yield* sql<{ readonly task: number | null; readonly all: number }>`
        SELECT
          SUM(CASE WHEN task_id = ${input.taskId} THEN 1 ELSE 0 END) AS "task",
          COUNT(*) AS "all"
        FROM scheduled_runs
        WHERE status IN ('launching', 'queued', 'started')
      `;
      if (Number(counts[0]?.task ?? 0) >= EVENT_TASK_RUN_CAP) {
        return { kind: "busy" as const, reason: "task" as const };
      }
      if (Number(counts[0]?.all ?? 0) >= SCHEDULED_TASK_RUN_CAP) {
        return { kind: "busy" as const, reason: "computer" as const };
      }
      // The first free slot from the event's receive time, a millisecond on per clash.
      let slotMillis = Date.parse(input.receivedAt);
      for (let attempt = 0; attempt < 1000; attempt += 1) {
        const taken = yield* sql<{ readonly id: string }>`
          SELECT task_id AS "id" FROM scheduled_runs
          WHERE task_id = ${input.taskId} AND slot_utc = ${new Date(slotMillis).toISOString()}
        `;
        if (taken.length === 0) break;
        slotMillis += 1;
      }
      const slotUtc = new Date(slotMillis).toISOString();
      if (input.subject !== null) {
        const subject = input.subject;
        const rows = yield* sql<{
          readonly threadId: string | null;
          readonly reservedByRun: string | null;
          readonly updatedAt: string;
        }>`
          SELECT thread_id AS "threadId", reserved_by_run AS "reservedByRun",
            updated_at AS "updatedAt"
          FROM scheduled_webhook_subjects
          WHERE task_id = ${input.taskId} AND subject = ${subject.key}
        `;
        const current = rows[0] ?? null;
        const same =
          current === null || subject.expected === null
            ? current === subject.expected
            : current.threadId === subject.expected.threadId &&
              current.reservedByRun === subject.expected.reservedByRun &&
              current.updatedAt === subject.expected.updatedAt;
        if (!same) return yield* new RolledBack({ outcome: "changed" });
        if (subject.reserve) {
          yield* sql`
            INSERT INTO scheduled_webhook_subjects (
              task_id, subject, project_id, thread_id, reserved_by_run, updated_at
            ) VALUES (
              ${input.taskId}, ${subject.key}, ${subject.projectId}, NULL, ${slotUtc}, ${input.now}
            )
            ON CONFLICT(task_id, subject) DO UPDATE SET
              project_id = excluded.project_id,
              thread_id = NULL,
              reserved_by_run = excluded.reserved_by_run,
              updated_at = excluded.updated_at
          `;
        } else {
          yield* sql`
            UPDATE scheduled_webhook_subjects SET updated_at = ${input.now}
            WHERE task_id = ${input.taskId} AND subject = ${subject.key}
          `;
        }
      }
      yield* sql`
        INSERT INTO scheduled_runs (
          task_id, slot_utc, run_trigger, status, launch_json, event_id, created_at, updated_at
        ) VALUES (
          ${input.taskId}, ${slotUtc}, 'webhook', 'launching', ${encodeLaunch(input.launch)},
          ${input.eventId}, ${input.now}, ${input.now}
        )
      `;
      if (input.dedupeHash !== null) {
        yield* sql`
          INSERT INTO webhook_seen (task_id, key_hash, seen_at)
          VALUES (${input.taskId}, ${input.dedupeHash}, ${input.now})
          ON CONFLICT(task_id, key_hash) DO UPDATE SET seen_at = excluded.seen_at
        `;
      }
      yield* sql`
        UPDATE webhook_events SET
          status = ${input.launch.target.kind === "thread" ? "joined" : "ran"},
          reason = NULL,
          verified = ${input.verified ? 1 : 0},
          signature_checked = ${input.signatureChecked ? 1 : 0},
          missing_fields_json = ${JSON.stringify(input.missingFields)},
          run_slot_utc = ${slotUtc},
          updated_at = ${input.now}
        WHERE event_id = ${input.eventId}
      `;
      const run = yield* getRunRow(input.taskId, slotUtc);
      return { kind: "claimed" as const, run: Option.getOrThrow(run) };
    }).pipe(
      sql.withTransaction,
      Effect.catchTag("RolledBack", () => Effect.succeed({ kind: "changed" as const })),
      wrap("claimEventRun"),
    );

  const runSummaries: ScheduledTaskRepositoryShape["runSummaries"] = Effect.gen(function* () {
    const latest = yield* findRuns(
      `WHERE slot_utc = (
         SELECT MAX(newer.slot_utc) FROM scheduled_runs AS newer
         WHERE newer.task_id = scheduled_runs.task_id
       )`,
      [],
    );
    const counts = yield* sql<{ readonly taskId: string; readonly working: number }>`
      SELECT task_id AS "taskId", COUNT(*) AS "working"
      FROM scheduled_runs
      WHERE status IN ('launching', 'queued', 'started')
      GROUP BY task_id
    `;
    const recentTerminal = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: RecentRunProblemDbRow,
      execute: () =>
        sql.unsafe(
          `SELECT
             task_id AS "taskId",
             slot_utc AS "slotUtc",
             turn_id AS "turnId",
             finish_json AS "finish"
           FROM (
             SELECT
               task_id,
               slot_utc,
               turn_id,
               finish_json,
               ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY slot_utc DESC) AS rn
             FROM scheduled_runs
             WHERE status IN ('finished', 'nothing_to_report', 'failed', 'interrupted')
           )
           WHERE rn <= ?
           ORDER BY task_id, slot_utc DESC`,
          [RECENT_PROBLEMS_WINDOW],
        ),
    })(undefined);
    const terminalByTask = new Map<ScheduledTaskId, Array<typeof RecentRunProblemDbRow.Type>>();
    for (const row of recentTerminal) {
      const list = terminalByTask.get(row.taskId);
      if (list === undefined) {
        terminalByTask.set(row.taskId, [row]);
      } else {
        list.push(row);
      }
    }
    const summaries = new Map<
      ScheduledTaskId,
      {
        readonly last: ScheduledRunRow | null;
        working: number;
        recentProblems: ScheduledTaskProblemSummary | null;
      }
    >();
    for (const run of latest) {
      summaries.set(run.taskId, {
        last: run,
        working: 0,
        recentProblems: summarizeRecentRunProblems(terminalByTask.get(run.taskId) ?? []),
      });
    }
    for (const count of counts) {
      const taskId = ScheduledTaskId.make(count.taskId);
      const entry = summaries.get(taskId) ?? {
        last: null,
        working: 0,
        recentProblems: summarizeRecentRunProblems(terminalByTask.get(taskId) ?? []),
      };
      entry.working = Number(count.working);
      summaries.set(taskId, entry);
    }
    return summaries;
  }).pipe(wrap("runSummaries"));

  const listWorkingRuns: ScheduledTaskRepositoryShape["listWorkingRuns"] = findRuns(
    `WHERE status IN ${working} ORDER BY created_at`,
    [],
  ).pipe(wrap("listWorkingRuns"));

  // Keep the partial index predicate so SQLite can skip finished runs.
  const listLaunchingRuns: ScheduledTaskRepositoryShape["listLaunchingRuns"] = findRuns(
    `WHERE status IN ${working} AND status = 'launching' ORDER BY created_at`,
    [],
  ).pipe(wrap("listLaunchingRuns"));

  // Membership and capacity checks do not need launch snapshots or results.
  const listWorkingRunRefs: ScheduledTaskRepositoryShape["listWorkingRunRefs"] = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({
      taskId: ScheduledRunRow.fields.taskId,
      threadId: ScheduledRunRow.fields.threadId,
    }),
    execute: () =>
      sql.unsafe(
        `SELECT task_id AS "taskId", thread_id AS "threadId"
         FROM scheduled_runs WHERE status IN ${working}`,
        [],
      ),
  })(undefined).pipe(wrap("listWorkingRunRefs"));

  const listRunsByThread: ScheduledTaskRepositoryShape["listRunsByThread"] = (threadId) =>
    findRuns("WHERE thread_id = ? ORDER BY slot_utc", [threadId]).pipe(wrap("listRunsByThread"));

  const updateRun: ScheduledTaskRepositoryShape["updateRun"] = (input) =>
    Effect.gen(function* () {
      const sets: Array<string> = ["updated_at = ?"];
      const values: Array<string | null> = [input.now];
      const set = (column: string, value: string | null) => {
        sets.push(`${column} = ?`);
        values.push(value);
      };
      if (input.status !== undefined) set("status", input.status);
      if (input.stage !== undefined) set("stage", input.stage);
      if (input.reason !== undefined) set("reason", input.reason);
      if (input.launch !== undefined) set("launch_json", encodeLaunch(input.launch));
      if (input.threadId !== undefined) set("thread_id", input.threadId);
      if (input.messageId !== undefined) set("message_id", input.messageId);
      if (input.turnId !== undefined) set("turn_id", input.turnId);
      if (input.finish !== undefined) {
        set("finish_json", input.finish === null ? null : encodeFinish(input.finish));
      }
      if (input.summary !== undefined) set("summary", input.summary);
      const from = input.from ?? [];
      const guard =
        (from.length === 0 ? "" : ` AND status IN (${from.map(() => "?").join(", ")})`) +
        (input.fromMessageId === undefined ? "" : " AND message_id IS ?");
      const rows = yield* sql.unsafe<{ readonly taskId: string }>(
        `UPDATE scheduled_runs SET ${sets.join(", ")}
         WHERE task_id = ? AND slot_utc = ?${guard}
         RETURNING task_id AS "taskId"`,
        [
          ...values,
          input.taskId,
          input.slotUtc,
          ...from,
          ...(input.fromMessageId === undefined ? [] : [input.fromMessageId]),
        ],
      );
      return rows.length > 0;
    }).pipe(wrap("updateRun"));

  // Only ingestion can acknowledge a fully drained provider turn. A capture
  // arriving before this point stays visible, as does a failed or stopped turn.
  const completeFollowUp: ScheduledTaskRepositoryShape["completeFollowUp"] = (
    threadId,
    messageId,
    turnId,
  ) =>
    sql`UPDATE scheduled_runs SET finish_json = json_set(finish_json, '$.providerCompleted', json('true'))
        WHERE thread_id = ${threadId} AND message_id = ${messageId}
          AND status IN ('launching', 'queued', 'started')
          AND json_extract(finish_json, '$.followUpMessageId') = message_id
          AND json_extract(finish_json, '$.turnId') = ${turnId}`.pipe(
      Effect.asVoid,
      wrap("completeFollowUp"),
    );

  const recordRunFinish: ScheduledTaskRepositoryShape["recordRunFinish"] = (input) =>
    Effect.gen(function* () {
      const current = yield* getRunRow(input.taskId, input.slotUtc);
      if (Option.isNone(current) || !isWorkingRun(current.value)) {
        return "already_ended" as const;
      }
      const run = current.value;
      if (
        run.threadId !== input.threadId ||
        run.messageId !== input.messageId ||
        (run.finish !== null && run.finish.turnId !== input.turnId) ||
        run.finish?.providerCompleted
      )
        return "already_ended" as const;
      const continued = run.launch?.target.kind === "thread";
      if (continued) {
        // Scope and turn are checked again under the same lock as the write.
        const active = yield* sql`
          SELECT 1 FROM projection_turns t JOIN projection_thread_sessions s USING (thread_id)
          WHERE t.thread_id = ${input.threadId} AND t.turn_id = ${input.turnId}
            AND t.pending_message_id = ${input.messageId} AND t.state = 'running'
            AND s.active_turn_id = t.turn_id AND s.participant_id IS ${input.participantId}
            AND s.status = 'running' AND s.stop_requested_turn_id IS NULL
        `;
        if (active.length !== 1) return "already_ended" as const;
      }
      const existingProblems =
        current.value.finish !== null && current.value.finish.turnId === input.turnId
          ? current.value.finish.problems
          : undefined;
      const mergedProblems = mergeScheduledRunProblems(existingProblems, input.problems);
      const nextFinish: ScheduledRunFinish = {
        ...(continued ? { followUpMessageId: input.messageId, recordedAt: input.now } : {}),
        nothingToReport: input.nothingToReport,
        summary: input.summary,
        turnId: input.turnId,
        ...(mergedProblems.length > 0 ? { problems: mergedProblems } : {}),
      };
      const updated = yield* sql<{ readonly taskId: string }>`
        UPDATE scheduled_runs
        SET finish_json = ${encodeFinish(nextFinish)}, updated_at = ${input.now}
        WHERE thread_id = ${input.threadId} AND message_id = ${input.messageId} AND task_id = ${input.taskId}
          AND slot_utc = ${input.slotUtc}
          AND status IN ('launching', 'queued', 'started')
        RETURNING task_id AS "taskId"
      `;
      if (updated.length === 0) return "already_ended" as const;
      return mergedProblems.length > 0
        ? ("recorded_with_problems" as const)
        : ("recorded" as const);
    }).pipe(sql.withTransaction, wrap("recordRunFinish"));

  const selectRequest = `
    SELECT
      request_id AS "requestId",
      thread_id AS "threadId",
      participant_id AS "participantId",
      action AS "action",
      task_id AS "taskId",
      payload_json AS "payload",
      status AS "status",
      detail AS "detail",
      created_at AS "createdAt",
      decided_at AS "decidedAt",
      noted_at AS "notedAt"
    FROM scheduled_task_requests
  `;
  const findRequests = (where: string, params: ReadonlyArray<string>) =>
    SqlSchema.findAll({
      Request: Schema.Void,
      Result: RequestDbRow,
      execute: () => sql.unsafe(`${selectRequest} ${where}`, [...params]),
    })(undefined);

  const getRequest: ScheduledTaskRepositoryShape["getRequest"] = (requestId) =>
    findRequests("WHERE request_id = ?", [requestId]).pipe(
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
      wrap("getRequest"),
    );

  // The composer shows the first request in each chat. A correction must keep
  // a waiting edit's Allow button from taking the place of Delete task.
  const waitingRequests = `
    LEFT JOIN (
      SELECT request_id AS first_id, created_at AS first_at, rowid AS first_position
      FROM scheduled_task_requests
    ) ON first_id = json_extract(payload_json, '$.queueStartId')
    WHERE status = 'waiting'`;
  // Use insertion order for ties without changing the timestamp used for expiry.
  const queueOrder = `
    ORDER BY COALESCE(first_at, created_at), COALESCE(first_position, scheduled_task_requests.rowid)`;

  const insertRequest: ScheduledTaskRepositoryShape["insertRequest"] = (row) =>
    Effect.gen(function* () {
      const [previous] =
        row.action === "delete"
          ? yield* findRequests(
              `${waitingRequests} AND thread_id = ? AND action = 'delete' ${queueOrder} LIMIT 1`,
              [row.threadId],
            )
          : [];
      const payload = previous
        ? { ...row.payload, queueStartId: previous.payload.queueStartId ?? previous.requestId }
        : row.payload;
      const inserted = yield* sql`
        INSERT INTO scheduled_task_requests (
          request_id, thread_id, participant_id, action, task_id, payload_json, status, created_at
        ) VALUES (
          ${row.requestId}, ${row.threadId}, ${row.participantId}, ${row.action}, ${row.taskId},
          ${encodeRequestPayload(payload)}, 'waiting', ${row.createdAt}
        )
        ON CONFLICT(request_id) DO NOTHING
        RETURNING request_id
      `;
      // A correction can name a different task. Retire every earlier deletion in
      // this chat, but never let a retry of an old card replace a newer one.
      if (inserted.length > 0 && previous) {
        yield* sql`
          UPDATE scheduled_task_requests
          SET status = 'failed', detail = 'Replaced by a newer request.',
              decided_at = ${row.createdAt}, noted_at = ${row.createdAt}
          WHERE thread_id = ${row.threadId}
            AND action = 'delete' AND status = 'waiting' AND request_id != ${row.requestId}
        `;
      }
      const stored = yield* findRequests("WHERE request_id = ?", [row.requestId]);
      return stored[0]!;
    }).pipe(sql.withTransaction, wrap("insertRequest"));

  const listWaitingRequests: ScheduledTaskRepositoryShape["listWaitingRequests"] = findRequests(
    `${waitingRequests} ${queueOrder}`,
    [],
  ).pipe(wrap("listWaitingRequests"));

  const listUnnotedRequests: ScheduledTaskRepositoryShape["listUnnotedRequests"] = (threadId) =>
    findRequests(
      "WHERE thread_id = ? AND status != 'waiting' AND noted_at IS NULL ORDER BY decided_at, request_id",
      [threadId],
    ).pipe(wrap("listUnnotedRequests"));

  const markRequestsNoted: ScheduledTaskRepositoryShape["markRequestsNoted"] = (input) =>
    input.requestIds.length === 0
      ? Effect.void
      : sql`
          UPDATE scheduled_task_requests SET noted_at = ${input.now}
          WHERE noted_at IS NULL AND ${sql.in("request_id", input.requestIds)}
        `.pipe(Effect.asVoid, wrap("markRequestsNoted"));

  const decideRequest: ScheduledTaskRepositoryShape["decideRequest"] = (input) =>
    sql<{ readonly requestId: string }>`
      UPDATE scheduled_task_requests
      SET status = ${input.status}, detail = ${input.detail}, decided_at = ${input.now}
      WHERE request_id = ${input.requestId} AND status = 'waiting'
      RETURNING request_id AS "requestId"
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      wrap("decideRequest"),
    );

  return ScheduledTaskRepository.of({
    insertRequest,
    getRequest,
    listWaitingRequests,
    listUnnotedRequests,
    markRequestsNoted,
    decideRequest,
    allowRequest,
    listTasks,
    getTask,
    insertTask,
    saveTask,
    deleteTask,
    deletionHistory,
    deleteTaskAndHistory,
    claimSlot,
    claimManualRun,
    setTaskSchedule,
    getRun,
    listRuns,
    countEventRunsSince,
    claimEventRun,
    runSummaries,
    listWorkingRuns,
    listLaunchingRuns,
    listWorkingRunRefs,
    listRunsByThread,
    updateRun,
    recordRunFinish,
    completeFollowUp,
  });
});

export const ScheduledTaskRepositoryLive = Layer.effect(ScheduledTaskRepository, make);
