// @effect-diagnostics nodeBuiltinImport:off
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ProjectId } from "@threadlines/contracts";
import { describe, expect, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { makeSecretScrubber, SecretScrubber } from "../secrets/SecretScrubber.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { closeWorktree } from "../vcs/worktreeGate.ts";
import { WorktreePorts } from "../worktreePorts/WorktreePorts.ts";
import { findProjectChecks, makeProjectChecks, passedTrialOf } from "./projectChecks.ts";
import { VerificationRunner, VerificationRunnerLive } from "./VerificationRunner.ts";

const runnerLayer = VerificationRunnerLive.pipe(
  Layer.provide(Layer.sync(SecretScrubber, () => makeSecretScrubber())),
);

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return !isPidAlive(pid);
}

describe("VerificationRunner", () => {
  it("runs a passing command quietly and captures trimmed output", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* VerificationRunner;
        return yield* runner.run({
          command: "echo verification-ok",
          cwd: os.tmpdir(),
          timeoutMs: 10_000,
        });
      }).pipe(Effect.provide(runnerLayer)),
    );

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.cancelled).toBe(false);
    expect(result.outputTail).toBe("verification-ok");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("waits for a clear under way, and keeps the worktree from being cleared while it runs", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "tl-check-gate-"));
    const clear = <A>(effect: Effect.Effect<A>) =>
      closeWorktree(cwd, effect, Effect.succeed("busy" as const));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const runner = yield* VerificationRunner;
          const opened = yield* Deferred.make<void>();
          const clearing = yield* Effect.forkChild(clear(Deferred.await(opened)));
          yield* Effect.sleep("20 millis");
          const check = yield* Effect.forkChild(
            runner.run({
              command: `node -e "require('fs').writeFileSync('ran',''); setTimeout(() => {}, 1500)"`,
              cwd,
              timeoutMs: 10_000,
            }),
          );
          yield* Effect.sleep("300 millis");
          expect(fs.existsSync(path.join(cwd, "ran"))).toBe(false);
          yield* Deferred.succeed(opened, undefined);
          yield* Fiber.join(clearing);
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(fs.existsSync(path.join(cwd, "ran"))).toBe(true), 5_000),
          );
          expect(yield* clear(Effect.succeed("cleared"))).toBe("busy");
          expect((yield* Fiber.join(check)).exitCode).toBe(0);
          expect(yield* clear(Effect.succeed("cleared"))).toBe("cleared");
        }).pipe(Effect.provide(runnerLayer)),
      );
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("keeps quoted words together", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* VerificationRunner;
        return yield* runner.run({
          command: `node -e "console.log(process.argv[1])" "two words"`,
          cwd: os.tmpdir(),
          timeoutMs: 10_000,
        });
      }).pipe(Effect.provide(runnerLayer)),
    );

    expect(result).toMatchObject({ exitCode: 0, outputTail: "two words" });
  });

  it("captures non-zero exit code and combined stderr/stdout", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* VerificationRunner;
        return yield* runner.run({
          command: "echo out-line && echo err-line >&2 && exit 3",
          cwd: os.tmpdir(),
          timeoutMs: 10_000,
        });
      }).pipe(Effect.provide(runnerLayer)),
    );

    expect(result.exitCode).toBe(3);
    expect(result.timedOut).toBe(false);
    expect(result.outputTail).toContain("out-line");
    expect(result.outputTail).toContain("err-line");
  });

  it("tells a command that never ran, and a checkout without its packages, from a failing check", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "verify-packages-"));
    const app = path.join(root, "apps", "web");
    fs.mkdirSync(app, { recursive: true });
    const on = <A>(use: (runner: VerificationRunner["Service"]) => Effect.Effect<A>) =>
      Effect.runPromise(
        Effect.flatMap(Effect.service(VerificationRunner), use).pipe(Effect.provide(runnerLayer)),
      );
    const missing = (command: string) => on((r) => r.packagesMissing({ command, cwd: app }));
    try {
      const result = await on((r) =>
        r.run({ command: "echo hi", cwd: path.join(root, "gone"), timeoutMs: 10_000 }),
      );
      expect(result).toMatchObject({ failedToStart: true, exitCode: null });

      expect(await missing("pnpm test")).toBe(false);
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ devDependencies: { vitest: "1.0.0" } }),
      );
      expect(await missing("cd . && pnpm test")).toBe(true);
      expect(await missing("make test")).toBe(false);
      fs.mkdirSync(path.join(root, "node_modules"));
      expect(await missing("pnpm test")).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("scrubs secrets from verification output", async () => {
    const fakeKey = "sk-ant-api03-TESTSECRETVALUE1234567890ABCDEF";
    const scrubber = makeSecretScrubber();
    expect(scrubber.watch("API_KEY", fakeKey)).toBe(true);
    const scrubbingLayer = VerificationRunnerLive.pipe(
      Layer.provide(Layer.succeed(SecretScrubber, scrubber)),
    );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* VerificationRunner;
        return yield* runner.run({
          command: `echo "token=${fakeKey}"`,
          cwd: os.tmpdir(),
          timeoutMs: 10_000,
        });
      }).pipe(Effect.provide(scrubbingLayer)),
    );

    expect(result.exitCode).toBe(0);
    expect(result.outputTail).not.toBeNull();
    expect(result.outputTail!).toContain("API_KEY");
    expect(result.outputTail!).not.toContain(fakeKey);
  });

  it("fails closed when the secret scrubber throws", async () => {
    const fakeKey = "sk-ant-api03-MUSTNOTLEAK1234567890";
    const brokenScrubber = {
      ...makeSecretScrubber(),
      scrubText: () => {
        throw new Error("scrubber crash");
      },
    };
    const brokenLayer = VerificationRunnerLive.pipe(
      Layer.provide(Layer.succeed(SecretScrubber, brokenScrubber)),
    );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* VerificationRunner;
        return yield* runner.run({
          command: `echo "${fakeKey}"`,
          cwd: os.tmpdir(),
          timeoutMs: 10_000,
        });
      }).pipe(Effect.provide(brokenLayer)),
    );

    expect(result.exitCode).toBe(0);
    expect(result.outputTail).toBe("[Verification output redacted: secret scrubbing failed.]");
    expect(result.outputTail).not.toContain(fakeKey);
  });

  it("caps large output to the clipped 16 KB tail", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* VerificationRunner;
        return yield* runner.run({
          command: `node -e "process.stdout.write('A'.repeat(100000) + 'TAIL_MARKER')"`,
          cwd: os.tmpdir(),
          timeoutMs: 10_000,
        });
      }).pipe(Effect.provide(runnerLayer)),
    );

    expect(result.exitCode).toBe(0);
    expect(result.outputTail).not.toBeNull();
    expect(result.outputTail!).toContain("characters truncated");
    expect(result.outputTail!).toContain("TAIL_MARKER");
    expect(result.outputTail!.length).toBeLessThan(17_000);
  });

  it("kills the descendant process tree on timeout", async () => {
    if (process.platform === "win32") return;
    const pidFile = path.join(os.tmpdir(), `tl-verify-timeout-${Date.now()}-${Math.random()}.pid`);
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const runner = yield* VerificationRunner;
          return yield* runner.run({
            command: `sleep 30 & echo $! > '${pidFile}'; wait`,
            cwd: os.tmpdir(),
            timeoutMs: 400,
          });
        }).pipe(Effect.provide(runnerLayer)),
      );

      expect(result.timedOut).toBe(true);
      expect(fs.existsSync(pidFile)).toBe(true);
      const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(childPid)).toBe(true);
      const exited = await waitForPidExit(childPid);
      expect(exited).toBe(true);
    } finally {
      fs.rmSync(pidFile, { force: true });
    }
  });

  it("kills the descendant process tree when the Effect fiber is interrupted", async () => {
    if (process.platform === "win32") return;
    const pidFile = path.join(
      os.tmpdir(),
      `tl-verify-interrupt-${Date.now()}-${Math.random()}.pid`,
    );
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const runner = yield* VerificationRunner;
          const fiber = yield* Effect.forkChild(
            runner.run({
              command: `sleep 30 & echo $! > '${pidFile}'; wait`,
              cwd: os.tmpdir(),
              timeoutMs: 30_000,
            }),
          );
          yield* Effect.promise(async () => {
            const deadline = Date.now() + 3_000;
            while (!fs.existsSync(pidFile) && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
          });
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(runnerLayer)),
      );

      expect(fs.existsSync(pidFile)).toBe(true);
      const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(childPid)).toBe(true);
      const exited = await waitForPidExit(childPid);
      expect(exited).toBe(true);
    } finally {
      fs.rmSync(pidFile, { force: true });
    }
  });
});

describe("projectChecks", () => {
  const scripts = (entries: Record<string, string>) => JSON.stringify({ scripts: entries });
  const cases: ReadonlyArray<{
    readonly files: Record<string, string>;
    readonly commands: ReadonlyArray<string>;
    readonly install?: string;
  }> = [
    { files: { "README.md": "" }, commands: [] },
    {
      files: {
        "package.json": scripts({ lint: "eslint .", test: "vitest", tsc: "tsc", dev: "vite" }),
        "pnpm-lock.yaml": "",
      },
      commands: ["pnpm run tsc", "pnpm test", "pnpm run lint"],
      install: "pnpm install",
    },
    {
      // Watchers never end, a fixer rewrites files, and `bun test` isn't the script.
      files: {
        "package.json": scripts({
          test: "jest --watch",
          "test:ci": "jest --watch=false",
          lint: "eslint --fix .",
          "lint:check": "eslint .",
          typecheck: "tsc --noEmit -w",
          tsc: "tsc",
          pretsc: "prettier -w src",
        }),
        "bun.lock": "",
      },
      commands: ["bun run test:ci", "bun run lint:check"],
      install: "bun install",
    },
    {
      files: { "package.json": scripts({ test: 'echo "Error: no test specified" && exit 1' }) },
      commands: [],
    },
    {
      files: { "package.json": "{ not json", "go.mod": "" },
      commands: ["go vet ./...", "go test ./..."],
    },
    {
      files: {
        "pyproject.toml": "[tool.ruff]\n[dependency-groups]\ndev = ['pytest']",
        "uv.lock": "",
      },
      commands: ["uv run pytest", "uv run ruff check ."],
    },
    {
      files: {
        Makefile: "test := 1\n.PHONY: check\ncheck: build\n\ttrue\n",
        justfile: "lint path:\n  true\ntypecheck:\n  true\n\n  eslint --fix .\ntest:\n  true\n",
      },
      commands: ["just test", "make check"],
    },
  ];

  it("finds the commands a project already has, without the ones that can't be a check", () => {
    for (const { files, commands, install } of cases) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-checks-"));
      try {
        fs.mkdirSync(path.join(root, ".git"));
        for (const [name, text] of Object.entries(files)) {
          fs.writeFileSync(path.join(root, name), text);
        }
        const found = findProjectChecks(root);
        expect(found.suggestions.map((entry) => entry.command)).toEqual(commands);
        expect(found.installCommand).toBe(install ?? null);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("tries a command in the project folder and says how it went", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "project-try-")));
    fs.writeFileSync(path.join(root, "here.txt"), "");
    const projectId = ProjectId.make("project-1");
    const services = Layer.mergeAll(
      runnerLayer,
      Layer.mock(ProjectionSnapshotQuery)({
        getProjectShellById: (id) =>
          Effect.succeed(
            id === projectId
              ? Option.some({ kind: "workspace", workspaceRoot: root } as never)
              : Option.none(),
          ),
      }),
      Layer.mock(VcsStatusBroadcaster)({
        refreshLocalStatus: () => Effect.succeed({ hasWorkingTreeChanges: true } as never),
      }),
      Layer.mock(WorktreePorts)({ environmentFor: () => Effect.succeed({}) }),
    );
    const attempt = (command: string, id = projectId) =>
      Effect.runPromise(
        Effect.flatMap(makeProjectChecks, (checks) =>
          checks.tryCommand({ projectId: id, command }),
        ).pipe(Effect.provide(services)),
      );
    try {
      const command = `node -e "require('fs').accessSync('here.txt')"`;
      expect(await attempt(command)).toMatchObject({
        outcome: "passed",
        uncommittedChanges: false,
      });
      expect(passedTrialOf({ command, cwd: root })).toMatchObject({ outcome: "passed" });
      expect(passedTrialOf({ command: "exit 3", cwd: root })).toBeUndefined();
      expect(await attempt("exit 3")).toMatchObject({
        outcome: "failed",
        uncommittedChanges: true,
      });
      expect(passedTrialOf({ command, cwd: root })).toMatchObject({ outcome: "passed" });
      fs.rmSync(path.join(root, "here.txt"));
      expect(await attempt(command)).toMatchObject({ outcome: "failed" });
      expect(passedTrialOf({ command, cwd: root })).toBeUndefined();
      expect(await attempt("no-such-command-here")).toMatchObject({ outcome: "could_not_start" });
      await expect(attempt("exit 0", ProjectId.make("gone"))).rejects.toThrow("folder");
      fs.rmSync(root, { recursive: true });
      await expect(attempt("exit 0")).rejects.toThrow("folder");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
