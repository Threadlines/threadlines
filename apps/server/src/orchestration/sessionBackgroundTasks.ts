import type {
  AwaitedWorkflowProgress,
  OrchestrationAwaitedBackgroundTask,
  OrchestrationBackgroundTaskKind,
  OrchestrationSession,
  RuntimeTaskId,
} from "@threadlines/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";

/**
 * The background-task fields of a thread's session, kept together: every
 * place that rebuilds a session either carries all of them or resets all of
 * them, so a count never outlives the list that describes it.
 */
export interface SessionBackgroundTasks {
  readonly pendingBackgroundTaskCount: number;
  readonly awaitedBackgroundTaskCount: number;
  readonly awaitedBackgroundTasks: ReadonlyArray<OrchestrationAwaitedBackgroundTask>;
  readonly leftRunningTasks: ReadonlyArray<OrchestrationAwaitedBackgroundTask>;
}

/** The runtime that held the tasks is gone, or never had any. */
export const NO_BACKGROUND_TASKS: SessionBackgroundTasks = {
  pendingBackgroundTaskCount: 0,
  awaitedBackgroundTaskCount: 0,
  awaitedBackgroundTasks: [],
  leftRunningTasks: [],
};

/**
 * A session's background tasks, carried unchanged into a rebuilt session.
 * Sessions written before the awaited split awaited every pending task.
 */
export function carriedBackgroundTasks(
  session:
    | Pick<
        OrchestrationSession,
        | "pendingBackgroundTaskCount"
        | "awaitedBackgroundTaskCount"
        | "awaitedBackgroundTasks"
        | "leftRunningTasks"
      >
    | null
    | undefined,
): SessionBackgroundTasks {
  return {
    pendingBackgroundTaskCount: session?.pendingBackgroundTaskCount ?? 0,
    awaitedBackgroundTaskCount:
      session?.awaitedBackgroundTaskCount ?? session?.pendingBackgroundTaskCount ?? 0,
    awaitedBackgroundTasks: session?.awaitedBackgroundTasks ?? [],
    leftRunningTasks: session?.leftRunningTasks ?? [],
  };
}

/**
 * Whether a session has background work running: `awaited`, the tasks its
 * agent waits on (it wakes when they finish); `any`, every task its runtime
 * holds, a dev server it left running included. Stopping the runtime kills
 * them all.
 */
export function hasBackgroundWork(
  session:
    | Pick<OrchestrationSession, "pendingBackgroundTaskCount" | "awaitedBackgroundTaskCount">
    | null
    | undefined,
  which: "awaited" | "any",
): boolean {
  const { pendingBackgroundTaskCount, awaitedBackgroundTaskCount } =
    carriedBackgroundTasks(session);
  return which === "awaited"
    ? awaitedBackgroundTaskCount > 0
    : pendingBackgroundTaskCount > 0 || awaitedBackgroundTaskCount > 0;
}

/**
 * How long a thread keeps reading as waiting after the last task its agent
 * waited on ends. The provider wakes the agent with the result by itself, up to
 * about a second later, and until then the thread is not finished: read as
 * idle, it would show as completed, start its checks, or hand the slot to a
 * queued message just as the agent comes back.
 */
export const BackgroundWakeGrace = Context.Reference<Duration.Duration>(
  "threadlines/BackgroundWakeGrace",
  { defaultValue: () => Duration.seconds(3) },
);

/**
 * Whether going from `current` to `next` ends the last task an idle agent
 * waited on, so the provider is about to wake it. A task the agent only stopped
 * waiting on (a dev server it marked, a slot released to another agent) is
 * still there and wakes nobody.
 */
export function endsAwaitedWork(
  session: Pick<OrchestrationSession, "status" | "activeTurnId">,
  current: SessionBackgroundTasks,
  next: SessionBackgroundTasks,
): boolean {
  return (
    session.status === "ready" &&
    session.activeTurnId === null &&
    current.awaitedBackgroundTaskCount > 0 &&
    next.awaitedBackgroundTaskCount === 0 &&
    next.pendingBackgroundTaskCount < current.pendingBackgroundTaskCount
  );
}

/** Longest task description a session carries. The provider allows far more
 *  (Claude: 1000 characters), and the sidebar shows one line of it. */
const AWAITED_TASK_DESCRIPTION_MAX_LENGTH = 120;

/** One task as the session carries it: its kind, a clipped
 *  description, how to stop it on its own when its driver can, and a
 *  workflow's progress. */
export function toAwaitedBackgroundTask(task: {
  readonly kind?: OrchestrationBackgroundTaskKind | undefined;
  readonly description?: string | undefined;
  readonly taskId?: RuntimeTaskId | undefined;
  readonly toolUseId?: string | undefined;
  readonly stoppable?: boolean | undefined;
  readonly workflow?: AwaitedWorkflowProgress | undefined;
}): OrchestrationAwaitedBackgroundTask {
  const description = task.description?.trim();
  const toolUseId = task.toolUseId?.trim();
  return {
    kind: task.kind ?? "other",
    ...(task.taskId !== undefined ? { taskId: task.taskId } : {}),
    ...(toolUseId ? { toolUseId } : {}),
    ...(task.stoppable === true ? { stoppable: true } : {}),
    ...(task.workflow !== undefined ? { workflow: task.workflow } : {}),
    ...(description
      ? {
          description:
            description.length > AWAITED_TASK_DESCRIPTION_MAX_LENGTH
              ? `${description.slice(0, AWAITED_TASK_DESCRIPTION_MAX_LENGTH - 1).trimEnd()}…`
              : description,
        }
      : {}),
  };
}

export { sameAwaitedBackgroundTasks } from "@threadlines/shared/awaitedBackgroundTasks";
