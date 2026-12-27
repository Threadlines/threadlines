// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import { assert, it, describe } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import { VcsProcessSpawnError } from "@threadlines/contracts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VcsProcess from "./VcsProcess.ts";
import * as VcsProjectConfig from "./VcsProjectConfig.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";

const processOutput = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const normalizeGitArgs = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
  args[0] === "-C" && args.length >= 2 ? args.slice(2) : args;

describe("VcsDriverRegistry", () => {
  it.effect("routes directly by VCS driver kind for non-repository workflows", () => {
    const layer = Layer.effect(VcsDriverRegistry.VcsDriverRegistry, VcsDriverRegistry.make()).pipe(
      Layer.provide(NodeServices.layer),
      Layer.provide(
        Layer.mock(VcsProjectConfig.VcsProjectConfig)({
          resolveKind: (input) => Effect.succeed(input.requestedKind ?? "auto"),
        }),
      ),
      Layer.provide(
        Layer.mock(VcsProcess.VcsProcess)({
          run: () => Effect.succeed(processOutput("")),
        }),
      ),
    );

    return Effect.gen(function* () {
      const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
      const driver = yield* registry.get("git");

      assert.strictEqual(driver.capabilities.kind, "git");
    }).pipe(Effect.provide(layer));
  });

  it.effect("caches repository detection for repeated resolves in the same cwd and kind", () => {
    const calls: VcsProcess.VcsProcessInput[] = [];
    const layer = Layer.effect(VcsDriverRegistry.VcsDriverRegistry, VcsDriverRegistry.make()).pipe(
      Layer.provide(NodeServices.layer),
      Layer.provide(
        Layer.mock(VcsProjectConfig.VcsProjectConfig)({
          resolveKind: (input) => Effect.succeed(input.requestedKind ?? "auto"),
        }),
      ),
      Layer.provide(
        Layer.mock(VcsProcess.VcsProcess)({
          run: (input) =>
            Effect.sync(() => {
              calls.push(input);
              const normalizedArgs =
                input.args[0] === "-C" && input.args.length >= 2 ? input.args.slice(2) : input.args;
              const command = normalizedArgs.join(" ");
              if (command === "rev-parse --is-inside-work-tree --show-toplevel --git-common-dir") {
                return processOutput("true\n/repo\n/repo/.git\n");
              }
              return processOutput("");
            }),
        }),
      ),
    );

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const repoDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "vcs-registry-cache-",
      });
      const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
      const first = yield* registry.resolve({ cwd: repoDir, requestedKind: "git" });
      const second = yield* registry.resolve({ cwd: repoDir, requestedKind: "git" });

      assert.equal(first.repository.rootPath, "/repo");
      assert.equal(second.repository.rootPath, "/repo");
      assert.deepStrictEqual(
        calls.map((call) => normalizeGitArgs(call.args).join(" ")),
        ["rev-parse --is-inside-work-tree --show-toplevel --git-common-dir"],
      );
    }).pipe(Effect.provide(Layer.mergeAll(layer, NodeServices.layer)));
  });

  it.effect(
    "consults project config when multiple drivers are registered, supports explicit jj routing, and skips jj on pure git repositories",
    () => {
      let resolveKindCalls = 0;
      const commands: string[] = [];
      const layer = Layer.effect(
        VcsDriverRegistry.VcsDriverRegistry,
        VcsDriverRegistry.make(),
      ).pipe(
        Layer.provide(NodeServices.layer),
        Layer.provide(
          Layer.mock(VcsProjectConfig.VcsProjectConfig)({
            resolveKind: (input) => {
              resolveKindCalls += 1;
              return Effect.succeed(input.requestedKind ?? "auto");
            },
          }),
        ),
        Layer.provide(
          Layer.mock(VcsProcess.VcsProcess)({
            run: (input) =>
              Effect.sync(() => {
                commands.push(input.command);
                if (input.command === "jj" && input.args.includes("root")) {
                  return processOutput("/repo\n");
                }
                const command = normalizeGitArgs(input.args).join(" ");
                if (
                  command === "rev-parse --is-inside-work-tree --show-toplevel --git-common-dir"
                ) {
                  return processOutput("true\n/repo\n/repo/.git\n");
                }
                return processOutput("");
              }),
          }),
        ),
      );

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const repoDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "vcs-registry-routing-",
        });
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        const detected = yield* registry.detect({ cwd: repoDir });
        assert.strictEqual(detected?.kind, "git");
        assert.strictEqual(resolveKindCalls, 1);
        assert.deepStrictEqual(commands, ["git"]);

        const jjDetected = yield* registry.detect({ cwd: repoDir, requestedKind: "jj" });
        assert.strictEqual(jjDetected?.kind, "jj");
        assert.strictEqual(jjDetected?.repository.rootPath, "/repo");

        const unknownExit = yield* Effect.exit(
          registry.detect({ cwd: repoDir, requestedKind: "unknown" }),
        );
        assert.strictEqual(unknownExit._tag, "Success");
      }).pipe(Effect.provide(Layer.mergeAll(layer, NodeServices.layer)));
    },
  );

  it.effect("finds a repository the moment one is made in a folder that had none", () => {
    let isRepository = false;
    let detections = 0;
    const layer = Layer.effect(VcsDriverRegistry.VcsDriverRegistry, VcsDriverRegistry.make()).pipe(
      Layer.provide(NodeServices.layer),
      Layer.provide(
        Layer.mock(VcsProjectConfig.VcsProjectConfig)({
          resolveKind: () => Effect.succeed("auto"),
        }),
      ),
      Layer.provide(
        Layer.mock(VcsProcess.VcsProcess)({
          run: () =>
            Effect.sync(() => {
              detections += 1;
              return processOutput(isRepository ? "true\n/repo\n/repo/.git\n" : "");
            }),
        }),
      ),
    );

    // No time passes on the test clock, so nothing here is remembered for too long.
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: "vcs-registry-init-" });
      const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
      assert.isNull(yield* registry.detect({ cwd: folder }));
      assert.isNull(yield* registry.detect({ cwd: folder }));
      assert.equal(detections, 1);

      yield* fileSystem.makeDirectory(`${folder}/.git`);
      isRepository = true;
      assert.equal((yield* registry.detect({ cwd: folder }))?.kind, "git");
    }).pipe(Effect.provide(Layer.mergeAll(layer, NodeServices.layer)));
  });

  it.effect("short-circuits missing directories without spawning git or jj", () => {
    const commands: string[] = [];
    const layer = Layer.effect(VcsDriverRegistry.VcsDriverRegistry, VcsDriverRegistry.make()).pipe(
      Layer.provide(NodeServices.layer),
      Layer.provide(
        Layer.mock(VcsProjectConfig.VcsProjectConfig)({
          resolveKind: () => Effect.succeed("auto"),
        }),
      ),
      Layer.provide(
        Layer.mock(VcsProcess.VcsProcess)({
          run: (input) =>
            Effect.sync(() => {
              commands.push(input.command);
              return processOutput("");
            }),
        }),
      ),
    );

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const parent = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "vcs-registry-missing-",
      });
      const missingDir = `${parent}/deleted-worktree`;
      const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
      const detected = yield* registry.detect({ cwd: missingDir });
      assert.isNull(detected);
      assert.deepStrictEqual(commands, []);
    }).pipe(Effect.provide(Layer.mergeAll(layer, NodeServices.layer)));
  });

  it.effect(
    "auto-detects colocated .jj + .git repos with jj, falls back to git only on default ENOENT, and preserves configured jjBinaryPath errors",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-colocated-registry-" });
        yield* fs.makeDirectory(path.join(repoDir, ".jj", "repo", "store"), { recursive: true });
        yield* fs.makeDirectory(path.join(repoDir, ".git"), { recursive: true });
        yield* fs.writeFileString(
          path.join(repoDir, ".jj", "repo", "store", "git_target"),
          "../../../.git",
        );

        const makeRegistryLayer = (run: VcsProcess.VcsProcessShape["run"], jjBinaryPath = "") =>
          Layer.effect(VcsDriverRegistry.VcsDriverRegistry, VcsDriverRegistry.make()).pipe(
            Layer.provide(NodeServices.layer),
            Layer.provide(ServerSettingsService.layerTest({ jjBinaryPath })),
            Layer.provide(
              Layer.mock(VcsProjectConfig.VcsProjectConfig)({
                resolveKind: (input) => Effect.succeed(input.requestedKind ?? "auto"),
              }),
            ),
            Layer.provide(Layer.mock(VcsProcess.VcsProcess)({ run })),
          );

        const gitRevParseOutput = `true\n${repoDir}\n${path.join(repoDir, ".git")}\n`;

        // 1. Default colocated detection prefers jj when jj succeeds.
        const jjPreferred = yield* Effect.gen(function* () {
          const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
          return yield* registry.detect({ cwd: repoDir });
        }).pipe(
          Effect.provide(
            makeRegistryLayer((input) =>
              input.command === "jj"
                ? Effect.succeed(processOutput(`${repoDir}\n`))
                : Effect.succeed(processOutput(gitRevParseOutput)),
            ),
          ),
        );
        assert.strictEqual(jjPreferred?.kind, "jj");

        // 2. Falls back to git on ENOENT when no custom jjBinaryPath is configured.
        const enoentFallback = yield* Effect.gen(function* () {
          const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
          return yield* registry.detect({ cwd: repoDir });
        }).pipe(
          Effect.provide(
            makeRegistryLayer((input) =>
              input.command === "jj"
                ? Effect.fail(
                    new VcsProcessSpawnError({
                      operation: input.operation,
                      command: input.command,
                      cwd: input.cwd,
                      cause: Object.assign(new Error("spawn jj ENOENT"), { code: "ENOENT" }),
                    }),
                  )
                : Effect.succeed(processOutput(gitRevParseOutput)),
            ),
          ),
        );
        assert.strictEqual(enoentFallback?.kind, "git");

        // 3. Does NOT swallow EACCES permission failures into Git fallback.
        const eaccesResult = yield* Effect.gen(function* () {
          const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
          return yield* registry.detect({ cwd: repoDir });
        }).pipe(
          Effect.provide(
            makeRegistryLayer((input) =>
              input.command === "jj"
                ? Effect.fail(
                    new VcsProcessSpawnError({
                      operation: input.operation,
                      command: input.command,
                      cwd: input.cwd,
                      cause: Object.assign(new Error("spawn jj EACCES"), { code: "EACCES" }),
                    }),
                  )
                : Effect.succeed(processOutput(gitRevParseOutput)),
            ),
          ),
          Effect.result,
        );
        assert.strictEqual(eaccesResult._tag, "Failure");

        // 4. Does NOT swallow ENOENT when a custom jjBinaryPath was explicitly configured.
        const customPathResult = yield* Effect.gen(function* () {
          const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
          return yield* registry.detect({ cwd: repoDir });
        }).pipe(
          Effect.provide(
            makeRegistryLayer(
              (input) =>
                input.command === "jj"
                  ? Effect.fail(
                      new VcsProcessSpawnError({
                        operation: input.operation,
                        command: input.command,
                        cwd: input.cwd,
                        cause: Object.assign(new Error("spawn /custom/jj ENOENT"), {
                          code: "ENOENT",
                        }),
                      }),
                    )
                  : Effect.succeed(processOutput(gitRevParseOutput)),
              "/custom/jj",
            ),
          ),
          Effect.result,
        );
        assert.strictEqual(customPathResult._tag, "Failure");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses validated positive Git detection past 2s and invalidates on symlink retarget, nested bare repo, colocation, or jj fallback",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-registry-valid-" });
        const repoA = path.join(base, "repo-a");
        const subA = path.join(repoA, "sub");
        const repoB = path.join(base, "repo-b");
        const linkPath = path.join(base, "active-link");
        yield* fs.makeDirectory(path.join(repoA, ".git"), { recursive: true });
        yield* fs.makeDirectory(subA, { recursive: true });
        yield* fs.makeDirectory(path.join(repoB, ".git"), { recursive: true });
        yield* Effect.promise(() => NodeFs.symlink(repoA, linkPath));

        let gitDetectCalls = 0;
        let jjDetectCalls = 0;
        const layer = Layer.effect(
          VcsDriverRegistry.VcsDriverRegistry,
          VcsDriverRegistry.make(),
        ).pipe(
          Layer.provide(NodeServices.layer),
          Layer.provide(
            Layer.mock(VcsProjectConfig.VcsProjectConfig)({
              resolveKind: (input) => Effect.succeed(input.requestedKind ?? "auto"),
            }),
          ),
          Layer.provide(
            Layer.mock(VcsProcess.VcsProcess)({
              run: (input) =>
                Effect.gen(function* () {
                  if (input.command === "git") {
                    gitDetectCalls += 1;
                    const realCwd = yield* fs
                      .realPath(input.cwd)
                      .pipe(Effect.orElseSucceed(() => input.cwd));
                    const realRepoA = yield* fs
                      .realPath(repoA)
                      .pipe(Effect.orElseSucceed(() => repoA));
                    const realRepoB = yield* fs
                      .realPath(repoB)
                      .pipe(Effect.orElseSucceed(() => repoB));
                    const root = realCwd.startsWith(realRepoB) ? realRepoB : realRepoA;
                    return processOutput(`true\n${root}\n${path.join(root, ".git")}\n`);
                  }
                  if (input.command === "jj") {
                    jjDetectCalls += 1;
                    return yield* Effect.fail(
                      new VcsProcessSpawnError({
                        operation: input.operation,
                        command: input.command,
                        cwd: input.cwd,
                        cause: Object.assign(new Error("spawn jj ENOENT"), { code: "ENOENT" }),
                      }),
                    );
                  }
                  return processOutput("");
                }),
            }),
          ),
        );

        const registry = yield* VcsDriverRegistry.VcsDriverRegistry.pipe(Effect.provide(layer));

        // 1. Reuse past 2s fast-hit TTL without re-spawning git.
        const first = yield* registry.detect({ cwd: subA });
        assert.strictEqual(first?.kind, "git");
        assert.strictEqual(gitDetectCalls, 1);

        yield* TestClock.adjust(Duration.seconds(10));
        const second = yield* registry.detect({ cwd: subA });
        assert.strictEqual(second?.kind, "git");
        assert.strictEqual(gitDetectCalls, 1);

        // 2. Creating a nested bare repo (`HEAD`) in subA invalidates immediately past 2s.
        yield* fs.writeFileString(path.join(subA, "HEAD"), "ref: refs/heads/main\n");
        yield* TestClock.adjust(Duration.seconds(3));
        yield* registry.detect({ cwd: subA });
        assert.strictEqual(gitDetectCalls, 2);
        yield* fs.remove(path.join(subA, "HEAD"));

        // 3. Symlink retargeting from repoA to repoB invalidates immediately past 2s.
        const linkedA = yield* registry.detect({ cwd: linkPath });
        assert.strictEqual(linkedA?.repository.rootPath, yield* fs.realPath(repoA));
        const callsBeforeRetarget = gitDetectCalls;

        yield* fs.remove(linkPath);
        yield* Effect.promise(() => NodeFs.symlink(repoB, linkPath));
        yield* TestClock.adjust(Duration.seconds(3));
        const linkedB = yield* registry.detect({ cwd: linkPath });
        assert.strictEqual(linkedB?.repository.rootPath, yield* fs.realPath(repoB));
        assert.isAbove(gitDetectCalls, callsBeforeRetarget);

        // 4. Colocating `.jj/repo` at repoB invalidates and keeps the fallback on the 2s TTL.
        yield* fs.makeDirectory(path.join(repoB, ".jj", "repo"), { recursive: true });
        yield* TestClock.adjust(Duration.seconds(3));
        const colocatedFallback = yield* registry.detect({ cwd: linkPath });
        assert.strictEqual(colocatedFallback?.kind, "git");
        const jjCallsAfterFirstFallback = jjDetectCalls;
        assert.isAbove(jjCallsAfterFirstFallback, 0);

        // Fallback must NOT extend past 2s TTL so installing `jj` is picked up promptly.
        yield* TestClock.adjust(Duration.seconds(3));
        yield* registry.detect({ cwd: linkPath });
        assert.isAbove(jjDetectCalls, jjCallsAfterFirstFallback);
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, TestClock.layer()))),
  );

  it.effect("invalidates cached Jujutsu detection when .jj/repo is removed while .jj remains", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-registry-jj-repo-" });
      const realRepoDir = yield* fs.realPath(repoDir);
      yield* fs.makeDirectory(path.join(repoDir, ".git"), { recursive: true });
      yield* fs.makeDirectory(path.join(repoDir, ".jj", "repo"), { recursive: true });

      const layer = Layer.effect(
        VcsDriverRegistry.VcsDriverRegistry,
        VcsDriverRegistry.make(),
      ).pipe(
        Layer.provide(NodeServices.layer),
        Layer.provide(
          Layer.mock(VcsProjectConfig.VcsProjectConfig)({
            resolveKind: (input) => Effect.succeed(input.requestedKind ?? "auto"),
          }),
        ),
        Layer.provide(
          Layer.mock(VcsProcess.VcsProcess)({
            run: (input) =>
              Effect.succeed(
                input.command === "jj"
                  ? processOutput(`${realRepoDir}\n`)
                  : processOutput(`true\n${realRepoDir}\n${path.join(realRepoDir, ".git")}\n`),
              ),
          }),
        ),
      );

      const registry = yield* VcsDriverRegistry.VcsDriverRegistry.pipe(Effect.provide(layer));
      const initial = yield* registry.detect({ cwd: repoDir });
      assert.strictEqual(initial?.kind, "jj");

      // Removing `.jj/repo` while leaving empty `.jj` behind must route back to Git.
      yield* fs.remove(path.join(repoDir, ".jj", "repo"), { recursive: true });
      yield* TestClock.adjust(Duration.seconds(3));
      const afterRemoval = yield* registry.detect({ cwd: repoDir });
      assert.strictEqual(afterRemoval?.kind, "git");
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, TestClock.layer()))),
  );
});
