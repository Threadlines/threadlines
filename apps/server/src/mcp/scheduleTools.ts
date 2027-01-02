/**
 * The schedule tools, described to a model.
 *
 * They live on the room endpoint beside the thread tools and follow the same
 * house rules (roomTools.ts): every decision is an `outcome`, never an
 * error. "Agents can start threads" must be on to list or change tasks.
 * Automatic applies creates and updates. Deletion always needs the user's
 * confirmation in this thread. `scheduled_run_finish` is a scheduled run's
 * own: the handler checks the runtime and dispatch.
 */
import {
  ScheduledRunProblem,
  ScheduledRunProblemKind,
  ScheduledRunStatus,
  ScheduledTaskCadence,
  ScheduledTaskClock,
  ScheduledTaskDate,
  ScheduledTaskProblemSummary,
  ScheduledTaskStatus,
} from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import { reasoningParameter, ROOM_REASONING } from "./threadTools.ts";
import { DEFERRED_TOOL_CALL_NAME, DEFERRED_TOOL_HELP_NAME } from "./deferredToolDispatch.ts";
import { loadedOnDemand } from "./toolLoading.ts";

export const AgentScheduledTask = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** The schedule in a few words ("Weekdays at 9:00"). */
  schedule: Schema.String,
  cadence: ScheduledTaskCadence,
  timeZone: Schema.String,
  status: ScheduledTaskStatus,
  /** Why it stopped, when `status` is `error`. */
  error: Schema.optional(Schema.String),
  nextRun: Schema.NullOr(Schema.String),
  lastRun: Schema.NullOr(
    Schema.Struct({
      at: Schema.String,
      status: ScheduledRunStatus,
      reason: Schema.optional(Schema.String),
      threadId: Schema.optional(Schema.String),
      problems: Schema.optional(Schema.Array(ScheduledRunProblem)),
    }),
  ),
  recentProblems: Schema.optional(ScheduledTaskProblemSummary),
  /** `this_thread`: each run continues the thread that set it up. */
  eachRun: Schema.Literals(["new_thread", "this_thread", "another_thread"]),
  runsIn: Schema.Literals(["local", "worktree"]),
  /** What each run runs on; `reasoning` absent: its provider's default. */
  agent: Schema.Struct({
    instanceId: Schema.String,
    model: Schema.String,
    reasoning: Schema.optional(Schema.String),
  }),
  prompt: Schema.String,
});
export type AgentScheduledTask = typeof AgentScheduledTask.Type;

export const ScheduleListResult = Schema.Struct({
  outcome: Schema.Literals(["ok", "off", "not_allowed", "refused"]),
  detail: Schema.optional(Schema.String),
  tasks: Schema.Array(AgentScheduledTask),
  /** The time now on this computer, for working out "tomorrow at 8". */
  now: Schema.optional(
    Schema.Struct({
      /** "2026-10-21 14:05, Wednesday", wall time in `timeZone`. */
      localTime: Schema.String,
      timeZone: Schema.String,
    }),
  ),
});
export type ScheduleListResult = typeof ScheduleListResult.Type;

export const ScheduleChangeResult = Schema.Struct({
  /**
   * `created` / `updated`: done. `asked_user`: a card in this thread asks
   * the user, and the change is made when they allow it.
   */
  outcome: Schema.Literals([
    "created",
    "updated",
    "asked_user",
    "off",
    "not_allowed",
    "refused",
    "failed",
  ]),
  detail: Schema.optional(Schema.String),
  task: Schema.optional(AgentScheduledTask),
  /** `asked_user`: the request the card answers and the task it concerns. */
  requestId: Schema.optional(Schema.String),
  taskId: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
});
export type ScheduleChangeResult = typeof ScheduleChangeResult.Type;

export const ScheduledRunFinishResult = Schema.Struct({
  outcome: Schema.Literals([
    "recorded",
    "not_a_run",
    "not_this_turn",
    "already_ended",
    "not_allowed",
  ]),
  detail: Schema.optional(Schema.String),
});
export type ScheduledRunFinishResult = typeof ScheduledRunFinishResult.Type;

// Flat parameter schema for agent schedule inputs: avoids duplicating the
// 7-branch union and clock struct across create/update while keeping exact
// field types and bounds. Handlers validate the per-kind shape against
// ScheduledTaskClockCadence, and ScheduledTasks refuses webhook cadences.
export const AgentScheduleCadenceInput = Schema.Struct({
  kind: Schema.Literals(["manual", "once", "hourly", "daily", "weekdays", "weekly", "custom"]),
  date: Schema.optionalKey(
    ScheduledTaskDate.annotate({
      description: "once: YYYY-MM-DD (schedule_list gives local time).",
    }),
  ),
  time: Schema.optionalKey(
    ScheduledTaskClock.annotate({
      description: "once/daily/weekdays/weekly.",
    }),
  ),
  minute: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 59 })).annotate({
      description: "hourly: 0-59.",
    }),
  ),
  weekday: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 })).annotate({
      description: "weekly: 0=Sun..6=Sat.",
    }),
  ),
  cron: Schema.optionalKey(
    // Plain Schema.String here so Tool.getJsonSchema emits the description
    // (transformation schemas like TrimmedNonEmptyString drop annotations on the
    // encoded JSON Schema side). parseScheduleCadence validates TrimmedNonEmptyString.
    Schema.String.annotate({
      description: "custom: 5-field cron.",
    }),
  ),
});
export type AgentScheduleCadenceInput = typeof AgentScheduleCadenceInput.Type;

const CadenceParameter = AgentScheduleCadenceInput.annotate({
  description: "Schedule in task time zone.",
});

const TimeZoneParameter = Schema.String.annotate({
  description: 'IANA zone (e.g. "Europe/Madrid"); omit for local.',
});

const changesSchedules = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.OpenWorld, false) as T;

export const ScheduleListTool = loadedOnDemand(
  Tool.make("schedule_list", {
    description:
      "List this project's scheduled tasks on this computer (id, name, schedule, status, next/last run, prompt) plus current local date and time.",
    // No `parameters`: Tool.make's default lists as an empty object. An empty
    // `Schema.Struct({})` lists as "object or array", and Claude then rejects
    // the whole room endpoint's tool list.
    success: ScheduleListResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.OpenWorld, false)
    .annotate(Tool.Title, "List scheduled tasks"),
);

export const ScheduleCreateTool = loadedOnDemand(
  changesSchedules(
    Tool.make("schedule_create", {
      description:
        'Create a scheduled task on the Scheduled page. Runs start a new thread with self-contained `prompt` (or follow up here with `each_run: "this_thread"`), using your model/access unless `agent` is set (1 catch-up if missed). May return `asked_user`; tell the user if awaiting approval.',
      parameters: Schema.Struct({
        name: Schema.String,
        prompt: Schema.String,
        schedule: CadenceParameter,
        time_zone: Schema.optionalKey(TimeZoneParameter),
        each_run: Schema.optionalKey(Schema.Literals(["new_thread", "this_thread"])),
        runs_in: Schema.optionalKey(
          Schema.Literals(["local", "worktree"]).annotate({
            description: 'Default "local" or "worktree" per run.',
          }),
        ),
        agent: Schema.optionalKey(
          Schema.Struct({
            instanceId: Schema.String,
            model: Schema.String,
            reasoning: Schema.optionalKey(reasoningParameter("thread_agents", ROOM_REASONING)),
          }).annotate({ description: "From thread_agents (omit for yours)." }),
        ),
      }),
      success: ScheduleChangeResult,
    }).annotate(Tool.Title, "Create a scheduled task"),
  ),
);

export const ScheduleUpdateTool = loadedOnDemand(
  changesSchedules(
    Tool.make("schedule_update", {
      description:
        "Update, pause, or resume a scheduled task (id from schedule_list). Omitted fields stay unchanged. May return `asked_user` for approval.",
      parameters: Schema.Struct({
        id: Schema.String.annotate({ description: "Task id from schedule_list." }),
        name: Schema.optionalKey(Schema.String),
        prompt: Schema.optionalKey(Schema.String),
        schedule: Schema.optionalKey(CadenceParameter),
        time_zone: Schema.optionalKey(TimeZoneParameter),
        runs_in: Schema.optionalKey(Schema.Literals(["local", "worktree"])),
        paused: Schema.optionalKey(
          Schema.Boolean.annotate({ description: "true pauses, false resumes." }),
        ),
      }),
      success: ScheduleChangeResult,
    }).annotate(Tool.Title, "Change a scheduled task"),
  ),
);

/** Only the user can authorize a deletion, including in Automatic mode. */
export const ScheduleDeleteTool = loadedOnDemand(
  Tool.make("schedule_delete", {
    description:
      "Only on direct user request. One time-based task per turn, already paused when this computer received the first message, even if queued. Clarify ambiguous matches. Never pause to delete. A new card replaces any pending deletion in this chat. `asked_user` means awaiting confirmation.",
    parameters: Schema.Struct({
      id: Schema.String.annotate({ description: "One full task id from schedule_list." }),
    }),
    success: ScheduleChangeResult,
  })
    // Reject extra arguments before the MCP decoder can discard a second id or edit.
    .annotate(Tool.Strict, true)
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.OpenWorld, false)
    .annotate(Tool.Title, "Request scheduled task deletion"),
);

const ScheduledRunProblemInput = Schema.Struct({
  kind: ScheduledRunProblemKind,
  detail: Schema.String.annotate({ description: "Short, specific description." }),
});

// Both schedule launch paths name the tool when needed. Keep the definition
// out of the initial context of every ordinary chat.
export const ScheduledRunFinishTool = loadedOnDemand(
  changesSchedules(
    Tool.make("scheduled_run_finish", {
      description:
        "Current scheduled run only. For follow-ups include the dispatch and skip progress messages or the check stays visible. For no news set nothing_to_report: true and leave the reply empty only if recorded. Only new chats can be filed away as read. Report instruction, setup, credential or tool problems and keep actionable results visible.",
      parameters: Schema.Struct({
        nothing_to_report: Schema.Boolean,
        dispatch: Schema.optionalKey(
          Schema.String.annotate({
            description:
              "Exact value from this scheduled follow-up only. Never reuse a previous value.",
          }),
        ),
        summary: Schema.optionalKey(
          Schema.String.annotate({ description: "One-line summary for task history." }),
        ),
        problems: Schema.optionalKey(
          Schema.Array(ScheduledRunProblemInput).annotate({
            description: "Task or environment problems hit during this run.",
          }),
        ),
      }),
      success: ScheduledRunFinishResult,
    }).annotate(Tool.Title, "Finish a scheduled run"),
  ),
);

/**
 * The short note a thread's own runtime gets at session start when it has
 * the room tools: work the user wants done later or on a schedule belongs in
 * Threadlines' scheduled tasks, where the user sees it. The rules are in the
 * tools' descriptions. Never for a side runtime, which has no schedule tools.
 */
export function buildScheduleInstructions(input: {
  /** What precedes the tools' names for this provider. */
  readonly toolPrefix: string;
  /** True when schedule tools live behind `tool_help` and `tool_call` on the room endpoint. */
  readonly compactDeferredTools?: boolean;
  /** Claude: its own schedulers would keep the work out of Threadlines. */
  readonly claude?: boolean;
}): string {
  const tool = (name: string) => `\`${input.toolPrefix}${name}\``;
  const firstLine =
    input.compactDeferredTools === true
      ? `When the user wants work done later or on a schedule ("every weekday at 9", "each Monday", "tomorrow at 8am"), make it a Threadlines scheduled task by inspecting \`schedule_create\` with ${tool(DEFERRED_TOOL_HELP_NAME)} and calling it via ${tool(DEFERRED_TOOL_CALL_NAME)}. At each time it starts an agent on your prompt while Threadlines is running on this computer, and the user sees and manages it on the Scheduled page. \`schedule_list\` and \`schedule_update\` (via the same dispatcher) find, change, pause and resume the ones that exist.`
      : `When the user wants work done later or on a schedule ("every weekday at 9", "each Monday", "tomorrow at 8am"), make it a Threadlines scheduled task with ${tool("schedule_create")}. At each time it starts an agent on your prompt while Threadlines is running on this computer, and the user sees and manages it on the Scheduled page. ${tool("schedule_list")} and ${tool("schedule_update")} find, change, pause and resume the ones that exist.`;
  const lines = [
    firstLine,
    `Only when the user directly asks, ${input.compactDeferredTools ? "`schedule_delete`" : tool("schedule_delete")} requests confirmation for one already paused task per turn. Clarify ambiguous matches first. Never pause to delete.`,
    ...(input.claude === true
      ? [
          "Don't use CronCreate, ScheduleWakeup or cloud routines (the schedule skill) for that: they live only in this conversation or outside Threadlines, where the user won't find them. They are still the way to check back on your own work later in this conversation.",
        ]
      : []),
  ];
  return `<threadlines_schedules>\n${lines.join("\n")}\n</threadlines_schedules>`;
}

export const ScheduleToolkit = Toolkit.make(
  ScheduleListTool,
  ScheduleCreateTool,
  ScheduleUpdateTool,
  ScheduleDeleteTool,
  ScheduledRunFinishTool,
);
