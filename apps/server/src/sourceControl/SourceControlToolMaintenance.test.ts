import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";
import {
  SOURCE_CONTROL_TOOL_PREFLIGHT_MESSAGE,
  SourceControlToolUpdateError,
  VcsProcessExitError,
} from "@threadlines/contracts";

import { ServerConfig } from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as SourceControlToolMaintenance from "./SourceControlToolMaintenance.ts";
import * as SourceControlWinGet from "./SourceControlWinGet.ts";

const processOutput: VcsProcess.VcsProcessOutput = {
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout: "Successfully installed",
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
};

it("parses and normalizes the latest versions reported by WinGet", () => {
  assert.strictEqual(
    SourceControlWinGet.parseLatestWinGetVersion(
      "git",
      "Found Git [Git.Git]\r\nVersion\r\n--------\r\n2.55.0.3\r\n2.55.0.2\r\n",
    ),
    "2.55.0.windows.3",
  );
  assert.strictEqual(
    SourceControlWinGet.parseLatestWinGetVersion(
      "github-cli",
      "Found GitHub CLI [GitHub.cli]\nVersion\n-------\n2.98.0\n2.97.0\n",
    ),
    "2.98.0",
  );
});

it.effect("treats Git for Windows exit code 2 as an installer launch", () => {
  const calls: VcsProcess.VcsProcessInput[] = [];
  const layer = Layer.effect(
    SourceControlToolMaintenance.SourceControlToolMaintenance,
    SourceControlToolMaintenance.make({
      platform: "win32",
      commandAvailable: (command) => command === "git",
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "source-tool-update-test-" })),
    Layer.provide(
      Layer.mock(VcsProcess.VcsProcess)({
        run: (input) => {
          calls.push(input);
          return Effect.succeed({
            ...processOutput,
            exitCode: ChildProcessSpawner.ExitCode(2),
            stderr: "Update 2.55.0.windows.5 is available",
          });
        },
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

  return Effect.gen(function* () {
    const maintenance = yield* SourceControlToolMaintenance.SourceControlToolMaintenance;
    const result = yield* maintenance.update({ target: "git" });

    assert.deepStrictEqual(result, { status: "started" });
    assert.deepStrictEqual(calls[0]?.args, ["update-git-for-windows", "--yes"]);
  }).pipe(Effect.provide(layer));
});

it.effect("explains a cancelled or failed Windows installer and lets the user retry", () => {
  const cancelled =
    "Git installation was cancelled. Try again and approve the Windows permission prompt.";
  const reasons = [
    cancelled,
    cancelled,
    "The installer didn't finish. Check your internet connection and try again, or get it from https://git-scm.com/downloads.",
  ];
  const failedExitCodes = [0x8a15010c, 0x8a15010c - 2 ** 32, 0x8a15000f];
  const layer = Layer.effect(
    SourceControlToolMaintenance.SourceControlToolMaintenance,
    SourceControlToolMaintenance.make({
      platform: "win32",
      commandAvailable: (command) => command === "winget",
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "source-tool-update-test-" })),
    Layer.provide(
      Layer.mock(VcsProcess.VcsProcess)({
        run: (input) => {
          const exitCode = failedExitCodes.shift();
          return exitCode === undefined
            ? Effect.succeed(processOutput)
            : Effect.fail(
                new VcsProcessExitError({
                  operation: input.operation,
                  command: [input.command, ...input.args].join(" "),
                  cwd: input.cwd,
                  exitCode,
                  detail: "Installer transcript",
                }),
              );
        },
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

  return Effect.gen(function* () {
    const maintenance = yield* SourceControlToolMaintenance.SourceControlToolMaintenance;
    for (const reason of reasons) {
      const result = yield* Effect.result(
        maintenance.update({ target: "git", operation: "install" }),
      );
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.strictEqual(result.failure.reason, reason);
        assert.strictEqual((yield* maintenance.getState)[0]?.message, result.failure.reason);
      }
    }
    yield* maintenance.update({ target: "git", operation: "install" });
    assert.strictEqual((yield* maintenance.getState)[0]?.status, "succeeded");
  }).pipe(Effect.provide(layer));
});

it.effect(
  "queues different tools, rejects duplicates, and keeps installing after the caller leaves",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let calls = 0;
      const layer = Layer.effect(
        SourceControlToolMaintenance.SourceControlToolMaintenance,
        SourceControlToolMaintenance.make({
          platform: "win32",
          commandAvailable: (command) => command === "winget" || command === "git",
        }),
      ).pipe(
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "source-tool-update-test-" }),
        ),
        Layer.provide(
          Layer.mock(VcsProcess.VcsProcess)({
            run: () => {
              calls += 1;
              return Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(processOutput),
              );
            },
          }),
        ),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const maintenance = yield* SourceControlToolMaintenance.SourceControlToolMaintenance;
        const first = yield* maintenance.update({ target: "github-cli" }).pipe(Effect.forkScoped);
        yield* Deferred.await(started);

        const duplicate = yield* Effect.result(maintenance.update({ target: "github-cli" }));
        assert.strictEqual(duplicate._tag, "Failure");
        const second = yield* maintenance.update({ target: "git" }).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        assert.deepStrictEqual(
          (yield* maintenance.getState).map((state) => [state.target, state.status]),
          [
            ["github-cli", "running"],
            ["git", "queued"],
          ],
        );
        assert.strictEqual(calls, 1);

        yield* Fiber.interrupt(first);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(second);
        assert.strictEqual(calls, 2);
        assert.deepStrictEqual(
          (yield* maintenance.getState).map((state) => state.status),
          ["succeeded", "succeeded"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "shows the job as queued while the caller checks it, and frees the slot if that fails",
  () => {
    let installs = 0;
    const layer = Layer.effect(
      SourceControlToolMaintenance.SourceControlToolMaintenance,
      SourceControlToolMaintenance.make({
        platform: "win32",
        commandAvailable: (command) => command === "winget",
      }),
    ).pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "source-tool-update-test-" })),
      Layer.provide(
        Layer.mock(VcsProcess.VcsProcess)({
          run: () => {
            installs += 1;
            return Effect.succeed(processOutput);
          },
        }),
      ),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const maintenance = yield* SourceControlToolMaintenance.SourceControlToolMaintenance;
      const checking = yield* Deferred.make<void>();
      const verdict = yield* Deferred.make<boolean>();
      const preflight = Deferred.succeed(checking, undefined).pipe(
        Effect.andThen(Deferred.await(verdict)),
        Effect.flatMap((offered) =>
          offered
            ? Effect.void
            : Effect.fail(
                new SourceControlToolUpdateError({ target: "github-cli", reason: "Not offered." }),
              ),
        ),
      );

      const refused = yield* maintenance
        .update({ target: "github-cli" }, { preflight })
        .pipe(Effect.result, Effect.forkScoped);
      yield* Deferred.await(checking);
      // A setup poll during the caller's check already sees the job.
      assert.deepStrictEqual(yield* maintenance.getState, [
        {
          target: "github-cli",
          operation: "update",
          status: "queued",
          message: SOURCE_CONTROL_TOOL_PREFLIGHT_MESSAGE,
        },
      ]);

      yield* Deferred.succeed(verdict, false);
      const result = yield* Fiber.join(refused);
      assert.strictEqual(result._tag, "Failure");
      assert.deepStrictEqual(yield* maintenance.getState, []);

      // The caller leaving mid-check frees the slot too.
      const abandonedCheck = yield* Deferred.make<void>();
      const abandoned = yield* maintenance
        .update(
          { target: "github-cli" },
          {
            preflight: Deferred.succeed(abandonedCheck, undefined).pipe(
              Effect.andThen(Effect.never),
            ),
          },
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(abandonedCheck);
      yield* Fiber.interrupt(abandoned);
      assert.deepStrictEqual(yield* maintenance.getState, []);
      assert.strictEqual(installs, 0);

      yield* maintenance.update({ target: "github-cli" }, { preflight: Effect.void });
      assert.deepStrictEqual(
        (yield* maintenance.getState).map((state) => state.status),
        ["succeeded"],
      );
      assert.strictEqual(installs, 1);
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);
