import type { OrchestrationAwaitedBackgroundTask } from "@threadlines/contracts";

import { sameAwaitedWorkflowProgress } from "./workflowRuns.ts";

/**
 * Whether two lists of the tasks a session waits on say the same thing, in
 * order, field by field. The server decides from this whether a provider
 * snapshot changes the session, and the client whether an update changes its
 * copy: if they disagree on a field, one side keeps a stale list (a Stop aimed
 * at a task that already ended).
 */
export function sameAwaitedBackgroundTasks(
  left: ReadonlyArray<OrchestrationAwaitedBackgroundTask> | undefined,
  right: ReadonlyArray<OrchestrationAwaitedBackgroundTask> | undefined,
): boolean {
  if (left === right) return true;
  const leftTasks = left ?? [];
  const rightTasks = right ?? [];
  return (
    leftTasks.length === rightTasks.length &&
    leftTasks.every((task, index) => {
      const other = rightTasks[index];
      return (
        other !== undefined &&
        task.kind === other.kind &&
        task.description === other.description &&
        task.taskId === other.taskId &&
        task.toolUseId === other.toolUseId &&
        task.stoppable === other.stoppable &&
        sameAwaitedWorkflowProgress(task.workflow, other.workflow)
      );
    })
  );
}

/**
 * The commands an agent left running on purpose, like a dev server, and in a
 * room those of every agent. Nothing waits for them, so a thread with one can
 * still be idle. `tasks` names them, short of any the server sent only as a
 * count.
 */
export function leftRunningCommands(
  session:
    | {
        readonly pendingBackgroundTaskCount?: number | undefined;
        readonly awaitedBackgroundTaskCount?: number | undefined;
        readonly leftRunningTasks?: ReadonlyArray<OrchestrationAwaitedBackgroundTask> | undefined;
        readonly otherAgentsLeftRunningTasks?:
          | ReadonlyArray<OrchestrationAwaitedBackgroundTask>
          | undefined;
      }
    | null
    | undefined,
): {
  readonly count: number;
  readonly tasks: ReadonlyArray<OrchestrationAwaitedBackgroundTask>;
} {
  const pending = session?.pendingBackgroundTaskCount ?? 0;
  const count = Math.max(0, pending - (session?.awaitedBackgroundTaskCount ?? pending));
  const tasks = session?.leftRunningTasks ?? [];
  const others = session?.otherAgentsLeftRunningTasks ?? [];
  return {
    count: count + others.length,
    tasks: [...(tasks.length === count ? tasks : []), ...others],
  };
}
