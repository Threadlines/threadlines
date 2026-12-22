import * as Schema from "effect/Schema";

import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProjectScriptIcon } from "./orchestration.ts";

/**
 * Setting up a project's check: finding commands the project already has, and
 * running one once before it is saved as an action.
 */

export const PROJECT_CHECK_SUGGESTIONS_MAX = 5;

/** A command found in the project's own files, with the name its action would get. */
export const ProjectCheckSuggestion = Schema.Struct({
  name: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  icon: ProjectScriptIcon,
});
export type ProjectCheckSuggestion = typeof ProjectCheckSuggestion.Type;

export const ProjectChecksInspectInput = Schema.Struct({ projectId: ProjectId });
export type ProjectChecksInspectInput = typeof ProjectChecksInspectInput.Type;

export const ProjectChecksInspectResult = Schema.Struct({
  /** Quickest feedback first. */
  suggestions: Schema.Array(ProjectCheckSuggestion),
  /** Installs the project's packages in a new worktree. Null when nothing says how. */
  installCommand: Schema.NullOr(TrimmedNonEmptyString),
});
export type ProjectChecksInspectResult = typeof ProjectChecksInspectResult.Type;

export const ProjectChecksTryInput = Schema.Struct({
  projectId: ProjectId,
  command: TrimmedNonEmptyString,
});
export type ProjectChecksTryInput = typeof ProjectChecksTryInput.Type;

export const ProjectChecksTryResult = Schema.Struct({
  outcome: Schema.Literals([
    "passed",
    "failed",
    "timed_out",
    "could_not_start",
    "packages_missing",
  ]),
  durationMs: Schema.Number,
  outputTail: Schema.NullOr(Schema.String),
  /** It didn't pass, and the project folder has edits that aren't committed. */
  uncommittedChanges: Schema.Boolean,
});
export type ProjectChecksTryResult = typeof ProjectChecksTryResult.Type;

export class ProjectChecksError extends Schema.TaggedError<ProjectChecksError>()(
  "ProjectChecksError",
  { detail: TrimmedNonEmptyString },
) {
  override get message(): string {
    return this.detail;
  }
}
