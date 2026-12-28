import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { expandHomePath } from "../homePath.ts";
import { WorkspacePaths } from "../Services/WorkspacePaths.ts";
import { WorkspacePathsLive } from "./WorkspacePaths.ts";

const TestLayer = Layer.empty.pipe(
  Layer.provideMerge(WorkspacePathsLive),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.fn("makeTempDir")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "threadlines-project-paths-",
  });
});

it.layer(TestLayer)("WorkspacePathsLive", (it) => {
  describe("normalizeWorkspaceRoot", () => {
    it.effect("reports whether ensureWorkspaceRoot created the final directory", () =>
      Effect.gen(function* () {
        const workspacePaths = yield* WorkspacePaths;
        const cwd = yield* makeTempDir();
        const path = yield* Path.Path;
        const targetPath = path.join(cwd, "nested", "brand-new");

        const first = yield* workspacePaths.ensureWorkspaceRoot(targetPath, {
          createIfMissing: true,
        });
        const second = yield* workspacePaths.ensureWorkspaceRoot(targetPath, {
          createIfMissing: true,
        });

        expect(first).toEqual({ workspaceRoot: targetPath, created: true });
        expect(second).toEqual({ workspaceRoot: targetPath, created: false });
      }),
    );

    it.effect("says why a project folder couldn't be used, in plain words", () =>
      Effect.gen(function* () {
        const workspacePaths = yield* WorkspacePaths;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir();
        const file = path.join(cwd, "notes");
        yield* fileSystem.writeFileString(file, "");
        const messageFor = (target: string, createIfMissing = true) =>
          workspacePaths.ensureWorkspaceRoot(target, { createIfMissing }).pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          );

        expect(yield* messageFor(file)).toBe(
          `${file} is a file, not a folder. Pick another name or folder.`,
        );
        expect(yield* messageFor(path.join(file, "app"))).toBe(
          `Part of ${file} is a file, not a folder. Pick another folder.`,
        );
        const gone = path.join(cwd, "gone");
        expect(yield* messageFor(gone, false)).toBe(
          `The folder ${gone} doesn't exist. It may have been moved, renamed or deleted.`,
        );
        // Windows ignores the mode, and root may write anywhere.
        if (process.platform !== "win32" && process.getuid?.() !== 0) {
          const locked = path.join(cwd, "locked");
          yield* fileSystem.makeDirectory(locked);
          yield* fileSystem.chmod(locked, 0o555);
          expect(yield* messageFor(path.join(locked, "app"))).toBe(
            `You don't have permission to create a folder in ${locked}. Pick another folder.`,
          );
        }
      }),
    );

    it.effect("expands Windows OneDrive known home folders for workspace paths", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const winPath = {
          join: (...parts: string[]) => parts.join("\\").replaceAll("/", "\\"),
          resolve: (...parts: string[]) => parts.join("\\").replaceAll("/", "\\"),
        };
        const resolved = yield* Effect.promise(() =>
          expandHomePath("~\\Desktop\\my-app", winPath, {
            platform: "win32",
            homeDirectory: "C:\\Users\\will",
            env: { OneDrive: "C:\\Users\\will\\OneDrive" },
            directoryExists: async (candidate) =>
              candidate === "C:\\Users\\will\\OneDrive\\Desktop",
          }),
        );
        expect(resolved).toBe("C:\\Users\\will\\OneDrive\\Desktop\\my-app");

        const posixPath = {
          join: (...parts: string[]) => parts.join("/"),
          resolve: (...parts: string[]) => parts.join("/"),
        };
        const posixWithBackslash = yield* Effect.promise(() =>
          expandHomePath("~/a\\b", posixPath, {
            platform: "darwin",
            homeDirectory: "/Users/will",
          }),
        );
        expect(posixWithBackslash).toBe("/Users/will/a\\b");
        // Keep `path` imported and verified on host platform too.
        expect(typeof path.sep).toBe("string");
      }),
    );
  });

  describe("resolveRelativePathWithinRoot", () => {
    it.effect("rejects paths that escape the workspace root", () =>
      Effect.gen(function* () {
        const workspacePaths = yield* WorkspacePaths;
        const cwd = yield* makeTempDir();

        const error = yield* workspacePaths
          .resolveRelativePathWithinRoot({
            workspaceRoot: cwd,
            relativePath: "../escape.md",
          })
          .pipe(Effect.flip);

        expect(error.message).toContain(
          "Workspace file path must be relative to the project root: ../escape.md",
        );
      }),
    );
  });
});
