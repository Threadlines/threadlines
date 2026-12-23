import type { EnvironmentId, ProjectId } from "@threadlines/contracts";

/** What the next new task form opens with: a daily task, saved only once the user saves it. */
export interface NewTaskPrefill {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly name: string;
  readonly prompt: string;
}

let nextPrefill: NewTaskPrefill | null = null;

/** Set just before going to the form, which takes it once. */
export function prefillNewTask(prefill: NewTaskPrefill): void {
  nextPrefill = prefill;
}

/** For the form's first render. It clears it once it is on screen: a render can run twice. */
export const readNewTaskPrefill = (): NewTaskPrefill | null => nextPrefill;

export function clearNewTaskPrefill(): void {
  nextPrefill = null;
}
