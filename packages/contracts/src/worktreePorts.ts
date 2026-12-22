import * as Schema from "effect/Schema";

import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { WorktreeVariable } from "./orchestration.ts";

/**
 * Setting up a project's worktree ports: the variables its app probably reads
 * its ports from, and the ports a worktree has.
 */

export const WorktreePortsInspectInput = Schema.Struct({
  projectId: ProjectId,
  /** The folder the chat works in, to say which ports it has. */
  cwd: Schema.optional(TrimmedNonEmptyString),
});
export type WorktreePortsInspectInput = typeof WorktreePortsInspectInput.Type;

export const WorktreePortsInspectResult = Schema.Struct({
  /** Found in the project's `.env` files. */
  suggestions: Schema.Array(WorktreeVariable),
  /** The first of that worktree's ports. Null when `cwd` isn't in a worktree. */
  firstPort: Schema.NullOr(Schema.Int),
});
export type WorktreePortsInspectResult = typeof WorktreePortsInspectResult.Type;

export class WorktreePortsError extends Schema.TaggedError<WorktreePortsError>()(
  "WorktreePortsError",
  { detail: TrimmedNonEmptyString },
) {
  override get message(): string {
    return this.detail;
  }
}
