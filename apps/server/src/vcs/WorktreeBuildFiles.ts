/**
 * Clears packages and build files inside worktrees that stay
 * (docs/design/storage-page.md, "Clearing build files and keeping the worktree").
 *
 * @module vcs/WorktreeBuildFiles
 */
import type { GitCommandError } from "@threadlines/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/** `packages` need installing again. `build` is made again by the next build. */
export type BuildFilesKind = "packages" | "build";

export interface ClearableFolder {
  readonly path: string;
  readonly kind: BuildFilesKind;
}

export interface WorktreeBuildFilesSurvey {
  readonly path: string;
  readonly projectTitle: string;
  readonly branch: string | null;
  /** Newest sign of use, in epoch ms. */
  readonly lastUsedMs: number;
  /** Folders that passed their tool's marker and hold no personal files. Empty when `blocked`. */
  readonly folders: ReadonlyArray<ClearableFolder>;
  /** Why it can't be cleared now, as a sentence. */
  readonly blocked: string | null;
}

export interface ClearWorktreeInput {
  readonly path: string;
  readonly kinds: ReadonlyArray<BuildFilesKind>;
}

export type ClearWorktreeResult =
  | { readonly status: "cleared"; readonly path: string; readonly folders: ReadonlyArray<string> }
  | { readonly status: "skipped" | "failed"; readonly path: string; readonly reason: string };

export interface ClearProjectInput {
  /** A project's main checkout. */
  readonly path: string;
  /** The folders the user was shown, as in `surveyProjects`. Any other stays. */
  readonly folders: ReadonlyArray<string>;
}

export interface WorktreeBuildFilesShape {
  /**
   * Every worktree of the open projects, wherever it is on disk. Reads Git and
   * markers only; `StorageMeasure` has the sizes.
   */
  readonly survey: Effect.Effect<ReadonlyArray<WorktreeBuildFilesSurvey>, GitCommandError>;
  /** Checks everything again first. Returns once the folders are gone from the disk. */
  readonly clear: (input: ClearWorktreeInput) => Effect.Effect<ClearWorktreeResult>;
  /** The main checkouts of the open projects, with only their Rust `target` folders in `folders`. */
  readonly surveyProjects: Effect.Effect<ReadonlyArray<WorktreeBuildFilesSurvey>, GitCommandError>;
  /** The user confirmed it. Checks everything again first. */
  readonly clearProject: (input: ClearProjectInput) => Effect.Effect<ClearWorktreeResult>;
  /**
   * False when a program stands in the worktree, on Windows, where nothing else
   * tells. Elsewhere always true: the working directories of programs do.
   * Needs the worktree closed to everything else, because it moves it for a moment.
   */
  readonly isFolderFree: (path: string) => Effect.Effect<boolean>;
}

export class WorktreeBuildFiles extends Context.Service<
  WorktreeBuildFiles,
  WorktreeBuildFilesShape
>()("threadlines/vcs/WorktreeBuildFiles") {}

/** Anything that lists worktree folders skips these. */
export { HOLDING_PREFIX as CLEARING_FOLDER_PREFIX } from "../storage/removeFolder.ts";
