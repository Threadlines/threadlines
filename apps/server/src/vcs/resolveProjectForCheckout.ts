import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import type { ProjectId, ServerSettings, WorktreeSubmodulesMode } from "@threadlines/contracts";
import { areFilesystemPathsEqual, isFilesystemPathWithin } from "@threadlines/shared/path";
import { resolveEffectiveSourceControlSettings } from "@threadlines/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import {
  ProjectionProjectRepository,
  type ProjectionProject,
} from "../persistence/Services/ProjectionProjects.ts";

export interface CheckoutProjectCandidate {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly mainCheckoutPath?: string | null;
}

export interface ThreadWorktreeCandidate {
  readonly projectId: ProjectId;
  readonly worktreePath: string;
}

export interface CheckoutProjectResolver {
  readonly resolveProjectId: (input: {
    readonly explicitProjectId?: ProjectId | null | undefined;
    readonly cwd: string;
    readonly projectCwd?: string | null | undefined;
    readonly resolveMainCheckoutPath?: (cwd: string) => Effect.Effect<string | null>;
  }) => Effect.Effect<ProjectId | undefined>;
  readonly resolveWorktreeSubmodulesForRepoRoot: (input: {
    readonly settings: ServerSettings;
    readonly repoRoot: string;
    readonly resolveMainCheckoutPath?: (cwd: string) => Effect.Effect<string | null>;
  }) => Effect.Effect<WorktreeSubmodulesMode>;
}

function normalizedPathLength(filePath: string): number {
  return NodePath.resolve(filePath).replaceAll("\\", "/").replace(/\/+$/u, "").length;
}

function uniqueProjectId(ids: ReadonlyArray<ProjectId>): ProjectId | undefined {
  const unique = new Set(ids);
  if (unique.size !== 1) {
    return undefined;
  }
  return [...unique][0];
}

/**
 * Pure project ownership matcher for a Git checkout path.
 *
 * Resolution priority:
 * 1. Explicit `explicitProjectId` when provided.
 * 2. Exact match against an active thread's `worktreePath` (checkout-specific
 *    evidence, evaluated before workspace containment so a custom worktrees
 *    directory nested inside another project never misattributes a worktree).
 * 3. Exact match of `projectCwd` (when provided) or `cwd` against a unique
 *    active project's `workspaceRoot`.
 * 4. Deepest unambiguous ancestor `workspaceRoot` containing `cwd`, excluding
 *    projects belonging to a different Git main checkout.
 * 5. Unique active project whose repository main checkout matches
 *    `mainCheckoutPath` (e.g. a linked worktree without an active thread row).
 *
 * Returns `undefined` whenever ownership is unknown or ambiguous so callers
 * safely fall back to computer-wide settings.
 */
export function matchProjectIdForCheckout(input: {
  readonly explicitProjectId?: ProjectId | null | undefined;
  readonly cwd: string;
  readonly projectCwd?: string | null | undefined;
  readonly mainCheckoutPath?: string | null | undefined;
  readonly projects: ReadonlyArray<CheckoutProjectCandidate>;
  readonly threadWorktrees: ReadonlyArray<ThreadWorktreeCandidate>;
}): ProjectId | undefined {
  if (input.explicitProjectId) {
    return input.explicitProjectId;
  }
  if (input.projects.length === 0) {
    return undefined;
  }

  const activeProjectIds = new Set(input.projects.map((project) => project.projectId));

  // 1. Checkout-specific thread worktree match (exact or deepest unambiguous
  //    worktree ancestor so subdirectories inside a linked worktree still map
  //    to the thread's owning project).
  const matchingThreadWorktrees = input.threadWorktrees.filter(
    (entry) =>
      activeProjectIds.has(entry.projectId) &&
      (areFilesystemPathsEqual(entry.worktreePath, input.cwd) ||
        isFilesystemPathWithin(input.cwd, entry.worktreePath)),
  );
  if (matchingThreadWorktrees.length > 0) {
    let maxDepth = -1;
    let deepest: ThreadWorktreeCandidate[] = [];
    for (const candidate of matchingThreadWorktrees) {
      const depth = normalizedPathLength(candidate.worktreePath);
      if (depth > maxDepth) {
        maxDepth = depth;
        deepest = [candidate];
      } else if (depth === maxDepth) {
        deepest.push(candidate);
      }
    }
    return uniqueProjectId(deepest.map((candidate) => candidate.projectId));
  }

  // 2. Exact workspace root match (checking explicit projectCwd before cwd).
  const exactTargets = [...(input.projectCwd ? [input.projectCwd] : []), input.cwd];
  for (const target of exactTargets) {
    const exactMatches = input.projects
      .filter((project) => areFilesystemPathsEqual(project.workspaceRoot, target))
      .map((project) => project.projectId);
    if (exactMatches.length > 0) {
      return uniqueProjectId(exactMatches);
    }
  }

  // 3. Deepest unambiguous ancestor workspace root in the same repository.
  const ancestorMatches = input.projects.filter((project) => {
    if (!isFilesystemPathWithin(input.cwd, project.workspaceRoot)) {
      return false;
    }
    if (input.mainCheckoutPath && project.mainCheckoutPath !== undefined) {
      if (project.mainCheckoutPath === null) {
        if (!isFilesystemPathWithin(input.mainCheckoutPath, project.workspaceRoot)) {
          return false;
        }
      } else if (!areFilesystemPathsEqual(input.mainCheckoutPath, project.mainCheckoutPath)) {
        return false;
      }
    }
    return true;
  });
  if (ancestorMatches.length > 0) {
    let maxDepth = -1;
    let deepest: CheckoutProjectCandidate[] = [];
    for (const candidate of ancestorMatches) {
      const depth = normalizedPathLength(candidate.workspaceRoot);
      if (depth > maxDepth) {
        maxDepth = depth;
        deepest = [candidate];
      } else if (depth === maxDepth) {
        deepest.push(candidate);
      }
    }
    return uniqueProjectId(deepest.map((candidate) => candidate.projectId));
  }

  // 4. Unique active project sharing the same repository main checkout
  //    (e.g. linked worktree without an active thread row).
  if (input.mainCheckoutPath) {
    const mainMatches = input.projects
      .filter((project) => {
        const candidateMain =
          project.mainCheckoutPath === undefined ? project.workspaceRoot : project.mainCheckoutPath;
        return (
          candidateMain !== null && areFilesystemPathsEqual(candidateMain, input.mainCheckoutPath!)
        );
      })
      .map((project) => project.projectId);
    if (mainMatches.length > 0) {
      return uniqueProjectId(mainMatches);
    }
  }

  return undefined;
}

const canonicalizePath = (filePath: string): Effect.Effect<string> =>
  Effect.promise(() => NodeFs.realpath(filePath).catch(() => NodePath.resolve(filePath)));

/**
 * Captures optional projection persistence services at layer construction time
 * so returned methods always see the server's live SQLite repositories while
 * remaining optional for lower-layer or standalone callers.
 */
export const makeCheckoutProjectResolver = Effect.fn("makeCheckoutProjectResolver")(
  function* (): Effect.fn.Return<CheckoutProjectResolver> {
    const projectRepoOpt = yield* Effect.serviceOption(ProjectionProjectRepository);
    const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);

    const listActiveWorkspaceProjects = (): Effect.Effect<ReadonlyArray<ProjectionProject>> => {
      if (Option.isNone(projectRepoOpt)) {
        return Effect.succeed([]);
      }
      return projectRepoOpt.value.listAll().pipe(
        Effect.map((rows) =>
          rows.filter((row) => row.deletedAt === null && row.kind !== "general-chat"),
        ),
        Effect.catch(() => Effect.succeed([] as ReadonlyArray<ProjectionProject>)),
      );
    };

    const listActiveThreadWorktrees = (): Effect.Effect<ReadonlyArray<ThreadWorktreeCandidate>> => {
      if (Option.isNone(sqlOpt)) {
        return Effect.succeed([]);
      }
      return sqlOpt.value<{
        readonly projectId: ProjectId;
        readonly worktreePath: string;
      }>`
      SELECT DISTINCT project_id AS "projectId", worktree_path AS "worktreePath"
      FROM projection_threads
      WHERE deleted_at IS NULL AND worktree_path IS NOT NULL
    `.pipe(
        Effect.flatMap((rows) =>
          Effect.forEach(
            rows,
            (row) =>
              canonicalizePath(row.worktreePath).pipe(
                Effect.map((worktreePath) => ({ projectId: row.projectId, worktreePath })),
              ),
            { concurrency: 8 },
          ),
        ),
        Effect.catch(() => Effect.succeed([] as ReadonlyArray<ThreadWorktreeCandidate>)),
      );
    };

    const resolveProjectId: CheckoutProjectResolver["resolveProjectId"] = Effect.fn(
      "CheckoutProjectResolver.resolveProjectId",
    )(function* (input) {
      if (input.explicitProjectId) {
        return input.explicitProjectId;
      }

      const activeProjects = yield* listActiveWorkspaceProjects();
      if (activeProjects.length === 0) {
        return undefined;
      }

      const [canonicalCwd, canonicalProjectCwd, threadWorktrees, rawMainCheckout] =
        yield* Effect.all([
          canonicalizePath(input.cwd),
          input.projectCwd ? canonicalizePath(input.projectCwd) : Effect.succeed(null),
          listActiveThreadWorktrees(),
          input.resolveMainCheckoutPath
            ? input.resolveMainCheckoutPath(input.cwd)
            : Effect.succeed(null),
        ]);
      const mainCheckoutPath = rawMainCheckout ? yield* canonicalizePath(rawMainCheckout) : null;

      const projectCandidates = yield* Effect.forEach(
        activeProjects,
        (project) =>
          Effect.gen(function* () {
            const workspaceRoot = yield* canonicalizePath(project.workspaceRoot);
            const needsMainCheckoutCheck =
              mainCheckoutPath !== null &&
              input.resolveMainCheckoutPath !== undefined &&
              ((isFilesystemPathWithin(canonicalCwd, workspaceRoot) &&
                !areFilesystemPathsEqual(canonicalCwd, workspaceRoot)) ||
                (isFilesystemPathWithin(workspaceRoot, mainCheckoutPath) &&
                  !areFilesystemPathsEqual(workspaceRoot, mainCheckoutPath)));
            const projectMain =
              needsMainCheckoutCheck && input.resolveMainCheckoutPath
                ? yield* input
                    .resolveMainCheckoutPath(workspaceRoot)
                    .pipe(
                      Effect.flatMap((resolved) =>
                        resolved ? canonicalizePath(resolved) : Effect.succeed(null),
                      ),
                    )
                : undefined;
            return {
              projectId: project.projectId,
              workspaceRoot,
              ...(projectMain !== undefined ? { mainCheckoutPath: projectMain } : {}),
            } satisfies CheckoutProjectCandidate;
          }),
        { concurrency: 8 },
      );

      return matchProjectIdForCheckout({
        explicitProjectId: input.explicitProjectId,
        cwd: canonicalCwd,
        projectCwd: canonicalProjectCwd,
        mainCheckoutPath,
        projects: projectCandidates,
        threadWorktrees,
      });
    });

    const resolveWorktreeSubmodulesForRepoRoot: CheckoutProjectResolver["resolveWorktreeSubmodulesForRepoRoot"] =
      Effect.fn("CheckoutProjectResolver.resolveWorktreeSubmodulesForRepoRoot")(function* (input) {
        if (Object.keys(input.settings.sourceControlProjectOverrides).length === 0) {
          return input.settings.worktreeSubmodules;
        }
        const activeProjects = yield* listActiveWorkspaceProjects();
        if (activeProjects.length === 0) {
          return input.settings.worktreeSubmodules;
        }
        const canonicalRepoRoot = yield* canonicalizePath(input.repoRoot);
        const matchingProjects = yield* Effect.forEach(
          activeProjects,
          (project) =>
            Effect.gen(function* () {
              const workspaceRoot = yield* canonicalizePath(project.workspaceRoot);
              if (areFilesystemPathsEqual(workspaceRoot, canonicalRepoRoot)) {
                return { projectId: project.projectId, workspaceRoot };
              }
              if (!isFilesystemPathWithin(workspaceRoot, canonicalRepoRoot)) {
                return null;
              }
              if (input.resolveMainCheckoutPath) {
                const nestedMain = yield* input.resolveMainCheckoutPath(workspaceRoot).pipe(
                  Effect.flatMap((resolved) =>
                    resolved ? canonicalizePath(resolved) : Effect.succeed(null),
                  ),
                  Effect.catch(() => Effect.succeed(null)),
                );
                if (
                  nestedMain === null ||
                  !areFilesystemPathsEqual(nestedMain, canonicalRepoRoot)
                ) {
                  return null;
                }
              }
              return { projectId: project.projectId, workspaceRoot };
            }),
          { concurrency: 8 },
        ).pipe(
          Effect.map((entries) =>
            entries.filter(
              (entry): entry is { readonly projectId: ProjectId; readonly workspaceRoot: string } =>
                entry !== null,
            ),
          ),
        );
        if (matchingProjects.length === 0) {
          return input.settings.worktreeSubmodules;
        }
        let effectiveMode: WorktreeSubmodulesMode = "none";
        for (const project of matchingProjects) {
          const resolved = resolveEffectiveSourceControlSettings(
            input.settings,
            project.projectId,
          ).worktreeSubmodules;
          if (resolved === "recursive") {
            return "recursive";
          }
          if (resolved === "top-level") {
            effectiveMode = "top-level";
          }
        }
        return effectiveMode;
      });

    return {
      resolveProjectId,
      resolveWorktreeSubmodulesForRepoRoot,
    };
  },
);
