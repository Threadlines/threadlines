import { assert, it, describe } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";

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
      const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
      const first = yield* registry.resolve({ cwd: "/repo", requestedKind: "git" });
      const second = yield* registry.resolve({ cwd: "/repo", requestedKind: "git" });

      assert.equal(first.repository.rootPath, "/repo");
      assert.equal(second.repository.rootPath, "/repo");
      assert.deepStrictEqual(
        calls.map((call) => normalizeGitArgs(call.args).join(" ")),
        ["rev-parse --is-inside-work-tree --show-toplevel --git-common-dir"],
      );
    }).pipe(Effect.provide(layer));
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
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        const detected = yield* registry.detect({ cwd: "/repo" });
        assert.strictEqual(detected?.kind, "git");
        assert.strictEqual(resolveKindCalls, 1);
        assert.deepStrictEqual(commands, ["git"]);

        const jjDetected = yield* registry.detect({ cwd: "/repo", requestedKind: "jj" });
        assert.strictEqual(jjDetected?.kind, "jj");
        assert.strictEqual(jjDetected?.repository.rootPath, "/repo");

        const unknownExit = yield* Effect.exit(
          registry.detect({ cwd: "/repo", requestedKind: "unknown" }),
        );
        assert.strictEqual(unknownExit._tag, "Success");
      }).pipe(Effect.provide(layer));
    },
  );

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
});
