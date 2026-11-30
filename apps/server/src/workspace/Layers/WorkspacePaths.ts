// @effect-diagnostics nodeBuiltinImport:off
import fsPromises from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { expandHomePath } from "../homePath.ts";
import {
  WorkspacePaths,
  WorkspacePathOutsideRootError,
  WorkspaceRootCreateFailedError,
  WorkspaceRootNotDirectoryError,
  WorkspaceRootNotExistsError,
  type WorkspacePathsShape,
} from "../Services/WorkspacePaths.ts";

function toPosixRelativePath(input: string): string {
  return input.replaceAll("\\", "/");
}

function getErrnoCode(cause: unknown): string | undefined {
  if (typeof cause === "object" && cause !== null && "code" in cause) {
    const code = (cause as { readonly code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export const makeWorkspacePaths = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const ensureWorkspaceRoot: WorkspacePathsShape["ensureWorkspaceRoot"] = Effect.fn(
    "WorkspacePaths.ensureWorkspaceRoot",
  )(function* (workspaceRoot, options) {
    const expandedWorkspaceRoot = yield* Effect.tryPromise({
      try: () => expandHomePath(workspaceRoot.trim(), path),
      catch: () =>
        new WorkspaceRootCreateFailedError({
          workspaceRoot,
          normalizedWorkspaceRoot: workspaceRoot.trim(),
        }),
    });
    const normalizedWorkspaceRoot = path.resolve(expandedWorkspaceRoot);
    let workspaceStat = yield* fileSystem
      .stat(normalizedWorkspaceRoot)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    let created = false;
    if (!workspaceStat && options?.createIfMissing) {
      const parentDirectory = path.dirname(normalizedWorkspaceRoot);
      if (parentDirectory !== normalizedWorkspaceRoot) {
        yield* fileSystem.makeDirectory(parentDirectory, { recursive: true }).pipe(
          Effect.mapError(
            () =>
              new WorkspaceRootCreateFailedError({
                workspaceRoot,
                normalizedWorkspaceRoot,
              }),
          ),
        );
      }
      // Create the leaf directory non-recursively so EEXIST atomically tells us
      // whether another caller already created it before we did.
      const createOutcome = yield* Effect.tryPromise({
        try: async (): Promise<"created" | "exists"> => {
          try {
            await fsPromises.mkdir(normalizedWorkspaceRoot);
            return "created";
          } catch (error) {
            if (getErrnoCode(error) === "EEXIST") {
              return "exists";
            }
            throw error;
          }
        },
        catch: () =>
          new WorkspaceRootCreateFailedError({
            workspaceRoot,
            normalizedWorkspaceRoot,
          }),
      });
      created = createOutcome === "created";
      workspaceStat = yield* fileSystem
        .stat(normalizedWorkspaceRoot)
        .pipe(Effect.catch(() => Effect.succeed(null)));
    }
    if (!workspaceStat) {
      return yield* new WorkspaceRootNotExistsError({
        workspaceRoot,
        normalizedWorkspaceRoot,
      });
    }
    if (workspaceStat.type !== "Directory") {
      return yield* new WorkspaceRootNotDirectoryError({
        workspaceRoot,
        normalizedWorkspaceRoot,
      });
    }
    return { workspaceRoot: normalizedWorkspaceRoot, created };
  });

  const normalizeWorkspaceRoot: WorkspacePathsShape["normalizeWorkspaceRoot"] = Effect.fn(
    "WorkspacePaths.normalizeWorkspaceRoot",
  )(function* (workspaceRoot, options) {
    const result = yield* ensureWorkspaceRoot(workspaceRoot, options);
    return result.workspaceRoot;
  });

  const resolveRelativePathWithinRoot: WorkspacePathsShape["resolveRelativePathWithinRoot"] =
    Effect.fn("WorkspacePaths.resolveRelativePathWithinRoot")(function* (input) {
      const normalizedInputPath = input.relativePath.trim();
      if (path.isAbsolute(normalizedInputPath)) {
        return yield* new WorkspacePathOutsideRootError({
          workspaceRoot: input.workspaceRoot,
          relativePath: input.relativePath,
        });
      }

      const absolutePath = path.resolve(input.workspaceRoot, normalizedInputPath);
      const relativeToRoot = toPosixRelativePath(path.relative(input.workspaceRoot, absolutePath));
      if (
        relativeToRoot.length === 0 ||
        relativeToRoot === "." ||
        relativeToRoot.startsWith("../") ||
        relativeToRoot === ".." ||
        path.isAbsolute(relativeToRoot)
      ) {
        return yield* new WorkspacePathOutsideRootError({
          workspaceRoot: input.workspaceRoot,
          relativePath: input.relativePath,
        });
      }

      return {
        absolutePath,
        relativePath: relativeToRoot,
      };
    });

  return {
    normalizeWorkspaceRoot,
    ensureWorkspaceRoot,
    resolveRelativePathWithinRoot,
  } satisfies WorkspacePathsShape;
});

export const WorkspacePathsLive = Layer.effect(WorkspacePaths, makeWorkspacePaths);
