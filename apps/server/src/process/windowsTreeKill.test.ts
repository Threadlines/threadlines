// @effect-diagnostics nodeBuiltinImport:off
import { EventEmitter } from "node:events";
import fsPromises from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it, vi } from "@effect/vitest";
import { isProcessAlive, signalProcessSilently } from "@threadlines/shared/processTree";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { timeTaskkillLaunches } from "../observability/taskkillLaunchTime.ts";
import * as ChildEnvironment from "./childEnvironment.ts";
import { type KillTree, makeKillTree, withWindowsTreeKill } from "./windowsTreeKill.ts";

class FakeWorker extends EventEmitter {
  readonly sent: Array<{ readonly id: number; readonly pids: ReadonlyArray<number> }> = [];
  postMessage(message: { readonly id: number; readonly pids: ReadonlyArray<number> }) {
    this.sent.push(message);
  }
  ref() {}
  unref() {}
  terminate() {
    this.emit("exit", 1);
  }
}

const running = () => true;
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("makeKillTree", () => {
  it("ends what comes due during a launch with one more, without the commands that exited", async () => {
    const worker = new FakeWorker();
    const killTree = makeKillTree(() => worker);
    let fourRuns = true;
    let nineRuns = true;

    const exitedEarly = killTree(9, () => nineRuns);
    const first = [killTree(1, running), killTree(2, running)];
    await nextTurn();
    nineRuns = false;
    worker.emit("message", { type: "ready" });
    expect((await exitedEarly).gone).toBe(true);
    const later = [killTree(3, running), killTree(4, () => fourRuns), killTree(5, running)];
    await nextTurn();
    expect(worker.sent.map((batch) => batch.pids)).toEqual([[1, 2]]);

    // Its id may belong to another program by the time the launch returns.
    fourRuns = false;
    worker.emit("message", { type: "launched", id: worker.sent[0]!.id, launchMs: 4_000 });
    expect(worker.sent.map((batch) => batch.pids)).toEqual([
      [1, 2],
      [3, 5],
    ]);

    worker.emit("message", { type: "done", id: worker.sent[0]!.id, left: [2] });
    worker.emit("message", { type: "launched", id: worker.sent[1]!.id, launchMs: 20 });
    worker.emit("message", { type: "done", id: worker.sent[1]!.id, left: [] });
    expect(await Promise.all(first)).toEqual([
      { gone: true, launchMs: 4_000 },
      { gone: false, launchMs: 4_000 },
    ]);
    expect((await Promise.all(later)).map((result) => result.gone)).toEqual([true, true, true]);
  });

  it("answers every kill when its worker dies or goes silent, and starts another for the next", async () => {
    const workers: FakeWorker[] = [];
    const killTree = makeKillTree(() => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    }, 50);

    const sent = killTree(1, running);
    await nextTurn();
    workers[0]!.emit("message", { type: "ready" });
    const waiting = killTree(2, running);
    workers[0]!.emit("exit", 1);
    expect(await sent).toEqual({ gone: false, launchMs: 0, workerLost: "it stopped" });
    expect((await waiting).gone).toBe(false);

    const unanswered = killTree(3, running);
    await nextTurn();
    workers[1]!.emit("message", { type: "ready" });
    expect(workers[1]!.sent.map((batch) => batch.pids)).toEqual([[3]]);
    expect((await unanswered).workerLost).toBe("it went silent");

    void killTree(4, running);
    await nextTurn();
    expect(workers).toHaveLength(3);
    workers[2]!.emit("exit", 0);
  });
});

const IDLE = "setInterval(() => {}, 1_000)";
const STARTS_ANOTHER = `
  const { spawn } = require("node:child_process");
  const child = spawn(process.execPath, ["-e", ${JSON.stringify(IDLE)}], { stdio: "ignore" });
  console.log(child.pid);
  ${IDLE};
`;

const untilGone = (pid: number) =>
  Effect.promise(async () => {
    const deadline = Date.now() + 10_000;
    while (isProcessAlive(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return !isProcessAlive(pid);
  });

it.layer(ChildEnvironment.layer.pipe(Layer.provideMerge(NodeServices.layer)), {
  excludeTestServices: true,
})("a command the server started", (it) => {
  it.effect("is ended with what it started, with no taskkill launch on this thread", () =>
    Effect.gen(function* () {
      const launches: number[] = [];
      yield* timeTaskkillLaunches((startedAt) => launches.push(startedAt));
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const pids = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(process.execPath, ["-e", STARTS_ANOTHER]),
          );
          const line = yield* handle.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runHead,
          );
          return [handle.pid, Number(Option.getOrThrow(line))];
        }),
      );

      for (const pid of pids) assert.isTrue(yield* untilGone(pid));
      expect(launches).toEqual([]);
    }),
  );

  it.effect("is ended the same way when its time runs out while it starts", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const steps: string[] = [];
      let running = true;
      const slowToStart = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          yield* Effect.acquireRelease(Effect.sleep(Duration.millis(100)), () =>
            Effect.sync(() => steps.push(`Effect's cleanup, running: ${running}`)),
          );
          const handle = yield* spawner.spawn(command);
          return ChildProcessSpawner.makeHandle({
            ...handle,
            isRunning: Effect.sync(() => running),
          });
        }),
      );
      const killTree: KillTree = async () => {
        steps.push("tree ended");
        running = false;
        return { gone: true, launchMs: 0 };
      };

      yield* withWindowsTreeKill(slowToStart, killTree)
        .spawn(ChildProcess.make(process.execPath, ["-e", IDLE]))
        .pipe(Effect.andThen(Effect.never), Effect.scoped, Effect.timeoutOption("20 millis"));
      expect(steps).toEqual(["tree ended", "Effect's cleanup, running: false"]);
    }),
  );

  it.effect("never starts when its time runs out before its folder answers", () =>
    Effect.gen(function* () {
      let started = 0;
      const spawner = withWindowsTreeKill(
        ChildProcessSpawner.make(() => {
          started += 1;
          return Effect.die("the command started");
        }),
      );
      let answer = () => {};
      const access = vi
        .spyOn(fsPromises, "access")
        .mockReturnValue(new Promise((resolve) => (answer = resolve)));
      yield* spawner
        .spawn(ChildProcess.make("git", ["clean", "-fd"], { cwd: "Z:\\repo" }))
        .pipe(Effect.scoped, Effect.timeoutOption("20 millis"));
      answer();
      yield* Effect.sleep("20 millis");
      access.mockRestore();
      expect(started).toBe(0);
    }),
  );

  it.effect("is ended alone, with no second launch, when taskkill fails", () =>
    Effect.gen(function* () {
      const launches: number[] = [];
      yield* timeTaskkillLaunches((startedAt) => launches.push(startedAt));
      const spawner = withWindowsTreeKill(
        yield* ChildProcessSpawner.ChildProcessSpawner,
        async () => ({ gone: false, launchMs: 0 }),
      );
      const pid = yield* Effect.scoped(
        spawner
          .spawn(ChildProcess.make(process.execPath, ["-e", IDLE]))
          .pipe(Effect.map((handle) => handle.pid)),
      );
      assert.isTrue(yield* untilGone(pid));
      expect(launches).toEqual([]);
    }),
  );

  // An editor opened from the app outlives the command that opened it.
  it.effect("keeps running once it is let go", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const pid = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(process.execPath, ["-e", IDLE], {
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          );
          yield* Effect.asVoid(handle.unref);
          return handle.pid;
        }),
      );
      const alive = isProcessAlive(pid);
      signalProcessSilently(pid, "SIGKILL");
      assert.isTrue(alive);
    }),
  );
});
