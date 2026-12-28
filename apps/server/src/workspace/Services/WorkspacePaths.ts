/**
 * WorkspacePaths - Effect service contract for workspace path handling.
 *
 * Owns normalization and validation of workspace roots plus safe resolution of
 * workspace-root-relative paths.
 *
 * @module WorkspacePaths
 */
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export class WorkspaceRootNotExistsError extends Schema.TaggedError<WorkspaceRootNotExistsError>()(
  "WorkspaceRootNotExistsError",
  {
    workspaceRoot: Schema.String,
    normalizedWorkspaceRoot: Schema.String,
  },
) {
  override get message(): string {
    return `The folder ${this.normalizedWorkspaceRoot} doesn't exist. It may have been moved, renamed or deleted.`;
  }
}

/** Why a folder couldn't be made, as far as the system said. */
export const WorkspaceRootCreateFailure = Schema.Literals([
  "noAccess",
  "diskFull",
  "fileInTheWay",
  "nameTooLong",
  "unknown",
]);
export type WorkspaceRootCreateFailure = typeof WorkspaceRootCreateFailure.Type;

export class WorkspaceRootCreateFailedError extends Schema.TaggedError<WorkspaceRootCreateFailedError>()(
  "WorkspaceRootCreateFailedError",
  {
    workspaceRoot: Schema.String,
    normalizedWorkspaceRoot: Schema.String,
    /** The folder the new one was to go in. */
    parentDirectory: Schema.String,
    failure: WorkspaceRootCreateFailure,
  },
) {
  override get message(): string {
    switch (this.failure) {
      case "noAccess":
        return `You don't have permission to create a folder in ${this.parentDirectory}. Pick another folder.`;
      case "diskFull":
        return "The disk is full. Free up some space, or pick a folder on another disk.";
      case "fileInTheWay":
        return `Part of ${this.parentDirectory} is a file, not a folder. Pick another folder.`;
      case "nameTooLong":
        return "The folder's name or path is too long. Pick a shorter one.";
      case "unknown":
        return `Threadlines couldn't create a folder in ${this.parentDirectory}. Check the path, or pick another folder.`;
    }
  }
}

export class WorkspaceRootNotDirectoryError extends Schema.TaggedError<WorkspaceRootNotDirectoryError>()(
  "WorkspaceRootNotDirectoryError",
  {
    workspaceRoot: Schema.String,
    normalizedWorkspaceRoot: Schema.String,
  },
) {
  override get message(): string {
    return `${this.normalizedWorkspaceRoot} is a file, not a folder. Pick another name or folder.`;
  }
}

export class WorkspacePathOutsideRootError extends Schema.TaggedError<WorkspacePathOutsideRootError>()(
  "WorkspacePathOutsideRootError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file path must be relative to the project root: ${this.relativePath}`;
  }
}

export const WorkspacePathsError = Schema.Union([
  WorkspaceRootNotExistsError,
  WorkspaceRootCreateFailedError,
  WorkspaceRootNotDirectoryError,
  WorkspacePathOutsideRootError,
]);
export type WorkspacePathsError = typeof WorkspacePathsError.Type;

/**
 * WorkspacePathsShape - Service API for workspace path normalization and guards.
 */
export interface WorkspacePathsShape {
  /**
   * Normalize a user-provided workspace root and verify it exists as a directory.
   */
  readonly normalizeWorkspaceRoot: (
    workspaceRoot: string,
    options?: { readonly createIfMissing?: boolean },
  ) => Effect.Effect<
    string,
    WorkspaceRootNotExistsError | WorkspaceRootCreateFailedError | WorkspaceRootNotDirectoryError
  >;

  /**
   * Normalize a user-provided workspace root, optionally creating it if missing,
   * and report whether this call created the final directory itself.
   */
  readonly ensureWorkspaceRoot: (
    workspaceRoot: string,
    options?: { readonly createIfMissing?: boolean },
  ) => Effect.Effect<
    { readonly workspaceRoot: string; readonly created: boolean },
    WorkspaceRootNotExistsError | WorkspaceRootCreateFailedError | WorkspaceRootNotDirectoryError
  >;

  /**
   * Resolve a relative path within a validated workspace root.
   *
   * Rejects absolute paths and traversal attempts outside the workspace root.
   */
  readonly resolveRelativePathWithinRoot: (input: {
    workspaceRoot: string;
    relativePath: string;
  }) => Effect.Effect<
    { absolutePath: string; relativePath: string },
    WorkspacePathOutsideRootError
  >;
}

/**
 * WorkspacePaths - Service tag for workspace path normalization and resolution.
 */
export class WorkspacePaths extends Context.Service<WorkspacePaths, WorkspacePathsShape>()(
  "threadlines/workspace/Services/WorkspacePaths",
) {}
