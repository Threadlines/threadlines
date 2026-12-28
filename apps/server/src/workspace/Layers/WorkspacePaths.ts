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
  type WorkspaceRootCreateFailure,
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

function createFailureOf(cause: unknown): WorkspaceRootCreateFailure {
  switch (getErrnoCode(cause)) {
    case "EACCES":
    case "EPERM":
    case "EROFS":
      return "noAccess";
    case "ENOSPC":
    case "EDQUOT":
      return "diskFull";
    case "EEXIST":
    case "ENOTDIR":
      return "fileInTheWay";
    case "ENAMETOOLONG":
      return "nameTooLong";
    default:
      return "unknown";
  }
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
          parentDirectory: path.dirname(workspaceRoot.trim()),
          failure: "unknown",
        }),
    });
    const normalizedWorkspaceRoot = path.resolve(expandedWorkspaceRoot);
    let workspaceStat = yield* fileSystem
      .stat(normalizedWorkspaceRoot)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    let created = false;
    if (!workspaceStat && options?.createIfMissing) {
      const parentDirectory = path.dirname(normalizedWorkspaceRoot);
      // Create the leaf directory non-recursively so EEXIST atomically tells us
      // whether another caller already created it before we did.
      const createOutcome = yield* Effect.tryPromise({
        try: async (): Promise<"created" | "exists"> => {
          try {
            await fsPromises.mkdir(normalizedWorkspaceRoot).catch(async (error: unknown) => {
              if (getErrnoCode(error) !== "ENOENT") throw error;
              await fsPromises.mkdir(parentDirectory, { recursive: true }).catch((cause) => {
                // Windows gets here when a parent is a file. The new folder doesn't exist then.
                if (getErrnoCode(cause) !== "EEXIST") throw cause;
                throw Object.assign(new Error("A parent is a file.", { cause }), {
                  code: "ENOTDIR",
                });
              });
              await fsPromises.mkdir(normalizedWorkspaceRoot);
            });
            return "created";
          } catch (error) {
            if (getErrnoCode(error) === "EEXIST") {
              return "exists";
            }
            throw error;
          }
        },
        catch: (cause) => ({ cause }),
      }).pipe(
        Effect.tapError(({ cause }) =>
          Effect.logWarning("creating a project folder failed", { normalizedWorkspaceRoot, cause }),
        ),
        Effect.mapError(
          ({ cause }) =>
            new WorkspaceRootCreateFailedError({
              workspaceRoot,
              normalizedWorkspaceRoot,
              parentDirectory,
              failure: createFailureOf(cause),
            }),
        ),
      );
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
