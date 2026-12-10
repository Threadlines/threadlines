import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import {
  isWindowsTransientFsError,
  renameWithWindowsRetry,
  writeFileStringAtomically,
} from "./desktopAtomicWrite.ts";

function makeErrnoPlatformError(code: string, path: string): PlatformError.PlatformError {
  const err = Object.assign(new Error(`${code}: ${path}`), { code });
  const _tag =
    code === "EBUSY"
      ? ("Busy" as const)
      : code === "EPERM" || code === "EACCES"
        ? ("PermissionDenied" as const)
        : ("Unknown" as const);
  return PlatformError.systemError({
    _tag,
    module: "FileSystem",
    method: "rename",
    pathOrDescriptor: path,
    description: `${code}: ${path}`,
    cause: err,
  });
}

describe("desktopAtomicWrite", () => {
  it("classifies Windows transient NTFS lock codes accurately", () => {
    assert.isTrue(isWindowsTransientFsError(makeErrnoPlatformError("EBUSY", "a")));
    assert.isTrue(isWindowsTransientFsError(makeErrnoPlatformError("EPERM", "a")));
    assert.isTrue(isWindowsTransientFsError(makeErrnoPlatformError("EACCES", "a")));
    assert.isFalse(isWindowsTransientFsError(makeErrnoPlatformError("ENOENT", "a")));
  });

  it.effect("retries transient Windows NTFS rename locks and leaves no temp files", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "desktop-atomic-write-" });
      const targetPath = path.join(dir, "settings.json");

      let renameAttempts = 0;
      const flakyFs: FileSystem.FileSystem = {
        ...realFs,
        rename: (oldPath, newPath) => {
          renameAttempts += 1;
          if (renameAttempts <= 2) {
            return Effect.fail(
              makeErrnoPlatformError(renameAttempts === 1 ? "EBUSY" : "EPERM", newPath),
            );
          }
          return realFs.rename(oldPath, newPath);
        },
      };

      yield* writeFileStringAtomically({
        fileSystem: flakyFs,
        path,
        filePath: targetPath,
        contents: '{"ok":true}\n',
        platform: "win32",
        retryDelaysMs: [1, 1, 1],
      });

      assert.equal(renameAttempts, 3);
      assert.equal(yield* realFs.readFileString(targetPath), '{"ok":true}\n');
      assert.deepEqual(yield* realFs.readDirectory(dir), ["settings.json"]);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("cleans up the sibling temp file when rename fails permanently", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "desktop-atomic-cleanup-" });
      const targetPath = path.join(dir, "settings.json");

      let renameAttempts = 0;
      const failingFs: FileSystem.FileSystem = {
        ...realFs,
        rename: (_oldPath, newPath) => {
          renameAttempts += 1;
          return Effect.fail(makeErrnoPlatformError("EPERM", newPath));
        },
      };

      const exit = yield* writeFileStringAtomically({
        fileSystem: failingFs,
        path,
        filePath: targetPath,
        contents: '{"ok":false}\n',
        platform: "win32",
        retryDelaysMs: [1, 1],
      }).pipe(Effect.exit);

      assert.equal(exit._tag, "Failure");
      assert.equal(renameAttempts, 3);
      assert.deepEqual(yield* realFs.readDirectory(dir), []);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("does not retry rename on non-Windows platforms", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "desktop-atomic-posix-" });
      const src = path.join(dir, "a.tmp");
      const dst = path.join(dir, "a.log");
      yield* realFs.writeFileString(src, "log");

      let attempts = 0;
      const failingFs: FileSystem.FileSystem = {
        ...realFs,
        rename: (_oldPath, newPath) => {
          attempts += 1;
          return Effect.fail(makeErrnoPlatformError("EPERM", newPath));
        },
      };

      const exit = yield* renameWithWindowsRetry(failingFs, src, dst, {
        platform: "darwin",
        retryDelaysMs: [1, 1],
      }).pipe(Effect.exit);

      assert.equal(exit._tag, "Failure");
      assert.equal(attempts, 1);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
