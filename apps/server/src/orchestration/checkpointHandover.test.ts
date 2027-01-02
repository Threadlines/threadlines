import {
  VcsOutputDecodeError,
  VcsProcessExitError,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
  VcsRepositoryDetectionError,
  VcsUnsupportedOperationError,
} from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { checkpointHandover, classifyCheckpointFailureCause } from "./checkpointHandover.ts";

const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect);

describe("checkpointHandover", () => {
  it("lets the next agent in only after the previous turn's capture, and refuses a later one", async () => {
    const thread = "thread-barrier-1";
    await run(checkpointHandover.turnStarted(thread, "turn-a"));

    const order: string[] = [];
    await run(
      Effect.gen(function* () {
        const captureStarted = yield* Deferred.make<void>();
        const releaseCapture = yield* Deferred.make<void>();
        // A's final capture is under way when the thread is handed over.
        const capture = yield* checkpointHandover
          .capture(
            thread,
            "turn-a",
            Effect.gen(function* () {
              yield* Deferred.succeed(captureStarted, undefined);
              yield* Deferred.await(releaseCapture);
              order.push("captured");
            }),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(captureStarted);
        // The wait runs out, but closing still waits for the capture in progress.
        const handOver = yield* checkpointHandover
          .handOver(thread, "turn-a", Duration.millis(10))
          .pipe(
            Effect.tap(() => Effect.sync(() => order.push("handed over"))),
            Effect.forkChild,
          );
        yield* Effect.sleep(Duration.millis(30));
        expect(order).toEqual([]);
        yield* Deferred.succeed(releaseCapture, undefined);
        yield* Fiber.join(capture);
        yield* Fiber.join(handOver);
      }),
    );
    expect(order).toEqual(["captured", "handed over"]);

    // A capture of the closed turn that comes afterwards is refused.
    const late = await run(checkpointHandover.capture(thread, "turn-a", Effect.succeed("late")));
    expect(Option.isNone(late)).toBe(true);
  });

  it("closes a turn that was already recorded, so a repeated capture cannot publish", async () => {
    const thread = "thread-barrier-2";
    await run(checkpointHandover.turnStarted(thread, "turn-a"));
    await run(checkpointHandover.finalCaptureFinished(thread, "turn-a"));
    await run(checkpointHandover.handOver(thread, "turn-a", Duration.seconds(10)));
    const repeated = await run(
      checkpointHandover.capture(thread, "turn-a", Effect.succeed("recaptured")),
    );
    expect(Option.isNone(repeated)).toBe(true);
  });

  it("does not reopen a turn captured before its acceptance was registered", async () => {
    const thread = "thread-barrier-4";
    // A fast turn: its final capture finishes before the reactor registers it.
    await run(checkpointHandover.finalCaptureFinished(thread, "turn-a"));
    await run(checkpointHandover.turnStarted(thread, "turn-a"));
    const started = Date.now();
    await run(checkpointHandover.handOver(thread, "turn-a", Duration.seconds(10)));
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("does not wait for a turn this process never started", async () => {
    const thread = "thread-barrier-3";
    const started = Date.now();
    // A turn from before a restart: nothing of it is in flight.
    await run(checkpointHandover.handOver(thread, "turn-before-restart", Duration.seconds(10)));
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("holds the next message for a turn that ended, but never for long", async () => {
    const thread = "thread-barrier-5";
    const timedWait = (wait: Duration.Input) =>
      run(Effect.timed(checkpointHandover.waitForDueCaptures(thread, wait))).then(([took]) =>
        Duration.toMillis(took),
      );
    await run(checkpointHandover.turnStarted(thread, "turn-a"));
    // Still working: not a turn this wait is for.
    expect(await timedWait(Duration.seconds(10))).toBeLessThan(1_000);

    // Its agent never reports the end. The wait counts from the stop.
    await run(checkpointHandover.finalCaptureDue(thread, "turn-a"));
    await run(Effect.sleep(Duration.millis(60)));
    // A revert preview goes on too, without closing the turn.
    const [previewWait] = await run(
      Effect.timed(checkpointHandover.awaitDueCaptures(thread, Duration.millis(50))),
    );
    expect(Duration.toMillis(previewWait)).toBeLessThan(40);
    expect(await run(checkpointHandover.isClosed(thread, "turn-a"))).toBe(false);
    expect(await timedWait(Duration.millis(50))).toBeLessThan(40);

    // The end comes after all, with the next turn already editing: no capture,
    // and no second message waits for it.
    await run(checkpointHandover.turnStarted(thread, "turn-a"));
    await run(checkpointHandover.finalCaptureDue(thread, "turn-a"));
    expect(await timedWait(Duration.seconds(10))).toBeLessThan(1_000);
    const late = await run(checkpointHandover.capture(thread, "turn-a", Effect.succeed("late")));
    expect(Option.isNone(late)).toBe(true);
  });

  it("serializes pre-turn capture coordination per thread and clears it on reset", async () => {
    const thread = "thread-preturn-1";
    const events: string[] = [];
    await run(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const first = yield* checkpointHandover
          .withPreTurnLock(thread, (gate) =>
            Effect.gen(function* () {
              events.push("first-enter");
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
              gate.setLatest({
                cwd: "/repo",
                turnCount: 1,
                requestKey: "cmd-1:msg-1:t1",
                checkpointRef: "refs/t3/checkpoints/thread-preturn-1/pre/turn/1",
                sentToProvider: false,
                consumedByTurnId: null,
              });
              events.push("first-exit");
            }),
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(entered);
        const second = yield* checkpointHandover
          .withPreTurnLock(thread, (gate) =>
            Effect.sync(() => {
              events.push(`second-saw:${gate.getLatest()?.requestKey ?? "none"}`);
            }),
          )
          .pipe(Effect.forkChild);

        yield* Effect.sleep(Duration.millis(15));
        expect(events).toEqual(["first-enter"]);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
      }),
    );

    expect(events).toEqual(["first-enter", "first-exit", "second-saw:cmd-1:msg-1:t1"]);

    await run(checkpointHandover.clearPreTurn(thread));
    const afterClear = await run(
      checkpointHandover.withPreTurnLock(thread, (gate) => Effect.succeed(gate.getLatest())),
    );
    expect(afterClear).toBeNull();
  });

  it("coordinates single-flight pre-turn claims across concurrent callers, interruption, and clearPreTurn invalidation", async () => {
    const thread = "thread-preturn-single-flight";
    const key = "cmd-sf:msg-sf:t1";
    const order: string[] = [];

    // Interruption of an active claimant releases the claim so waiters never hang.
    await run(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const owner = yield* checkpointHandover
          .withPreTurnClaim(thread, key, (claim) =>
            Effect.gen(function* () {
              expect(claim.claimed).toBe(true);
              yield* Deferred.succeed(entered, undefined);
              return yield* Effect.never;
            }),
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(entered);

        const waiter = yield* checkpointHandover
          .withPreTurnClaim(thread, key, (claim) =>
            Effect.gen(function* () {
              expect(claim.claimed).toBe(false);
              if (claim.claimed) return;
              const outcome = yield* claim.waitForInFlight;
              order.push(`waiter-resumed:${outcome}`);
            }),
          )
          .pipe(Effect.forkChild);

        yield* Effect.sleep(Duration.millis(15));
        expect(order).toEqual([]);

        order.push("owner-interrupted");
        yield* Fiber.interrupt(owner);
        yield* Fiber.join(waiter);
      }),
    );
    expect(order).toEqual(["owner-interrupted", "waiter-resumed:interrupted"]);

    // clearPreTurn invalidates an active claim so a late owner will not repopulate latest.
    await run(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let invalidatedAfterClear = false;
        const owner = yield* checkpointHandover
          .withPreTurnClaim(thread, key, (claim) =>
            Effect.gen(function* () {
              expect(claim.claimed).toBe(true);
              if (!claim.claimed) return;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
              invalidatedAfterClear = claim.isInvalidated();
            }),
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(entered);
        yield* checkpointHandover.clearPreTurn(thread);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(owner);
        expect(invalidatedAfterClear).toBe(true);
      }),
    );

    // Once latest matches this unconsumed requestKey, duplicate events skip immediately.
    await run(
      checkpointHandover.withPreTurnClaim(thread, key, (claim) =>
        Effect.gen(function* () {
          expect(claim.claimed).toBe(true);
          yield* checkpointHandover.withPreTurnLock(thread, (gate) =>
            Effect.sync(() => {
              gate.setLatest({
                cwd: "/repo",
                turnCount: 1,
                requestKey: key,
                checkpointRef:
                  "refs/threadlines/checkpoints/thread-preturn-single-flight/pre/turn/1",
                headCommit: "abc123",
                sentToProvider: false,
                consumedByTurnId: null,
              });
            }),
          );
        }),
      ),
    );
    const duplicateClaimed = await run(
      checkpointHandover.withPreTurnClaim(thread, key, (claim) => Effect.succeed(claim.claimed)),
    );
    expect(duplicateClaimed).toBe(false);
    await run(checkpointHandover.clearPreTurn(thread));
  });

  it("propagates failed pre-turn claim outcomes to concurrent waiters and later duplicates without blocking new request keys", async () => {
    const thread = "thread-preturn-failure-propagation";
    const keyFailedThrow = "cmd-fail-1:msg-fail-1:t1";
    const keyFailedMarked = "cmd-fail-2:msg-fail-2:t2";
    const keyNext = "cmd-next:msg-next:t3";

    // Non-interrupt error fails the claim, wakes concurrent waiters with "failed",
    // and suppresses duplicate retries for the same requestKey.
    const waiterOutcome = await run(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const waiterEntered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const owner = yield* checkpointHandover
          .withPreTurnClaim(thread, keyFailedThrow, (claim) =>
            Effect.gen(function* () {
              expect(claim.claimed).toBe(true);
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
              return yield* Effect.fail("git-timeout" as const);
            }),
          )
          .pipe(Effect.result, Effect.forkChild);

        yield* Deferred.await(entered);

        const waiter = yield* checkpointHandover
          .withPreTurnClaim(thread, keyFailedThrow, (claim) =>
            Effect.gen(function* () {
              expect(claim.claimed).toBe(false);
              if (claim.claimed) return "claimed" as const;
              yield* Deferred.succeed(waiterEntered, undefined);
              return yield* claim.waitForInFlight;
            }),
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(waiterEntered);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(owner);
        return yield* Fiber.join(waiter);
      }),
    );
    expect(waiterOutcome).toBe("failed");

    const duplicateAfterFailure = await run(
      checkpointHandover.withPreTurnClaim(thread, keyFailedThrow, (claim) =>
        claim.claimed ? Effect.succeed("claimed" as const) : claim.waitForInFlight,
      ),
    );
    expect(duplicateAfterFailure).toBe("failed");

    // Calling markFailed() inside a handled claim also prevents duplicate retries.
    await run(
      checkpointHandover.withPreTurnClaim(thread, keyFailedMarked, (claim) =>
        Effect.sync(() => {
          expect(claim.claimed).toBe(true);
          if (claim.claimed) claim.markFailed();
        }),
      ),
    );
    const duplicateAfterMarkFailed = await run(
      checkpointHandover.withPreTurnClaim(thread, keyFailedMarked, (claim) =>
        claim.claimed ? Effect.succeed("claimed" as const) : claim.waitForInFlight,
      ),
    );
    expect(duplicateAfterMarkFailed).toBe("failed");

    // A waiter whose fallback recapture fails can also call markFailed() to suppress retries.
    const keyWaiterFailed = "cmd-waiter-fail:msg-waiter-fail:t2b";
    await run(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const waiterEntered = yield* Deferred.make<void>();
        const owner = yield* checkpointHandover
          .withPreTurnClaim(thread, keyWaiterFailed, (claim) =>
            Effect.gen(function* () {
              expect(claim.claimed).toBe(true);
              yield* Deferred.succeed(entered, undefined);
              return yield* Effect.never;
            }),
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(entered);
        const waiter = yield* checkpointHandover
          .withPreTurnClaim(thread, keyWaiterFailed, (claim) =>
            Effect.gen(function* () {
              expect(claim.claimed).toBe(false);
              if (claim.claimed) return;
              yield* Deferred.succeed(waiterEntered, undefined);
              expect(yield* claim.waitForInFlight).toBe("interrupted");
              claim.markFailed();
            }),
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(waiterEntered);
        yield* Fiber.interrupt(owner);
        yield* Fiber.join(waiter);
      }),
    );
    const duplicateAfterWaiterFailed = await run(
      checkpointHandover.withPreTurnClaim(thread, keyWaiterFailed, (claim) =>
        claim.claimed ? Effect.succeed("claimed" as const) : claim.waitForInFlight,
      ),
    );
    expect(duplicateAfterWaiterFailed).toBe("failed");

    // A new turn-start request key still claims normally.
    const freshKeyClaimed = await run(
      checkpointHandover.withPreTurnClaim(thread, keyNext, (claim) =>
        Effect.succeed(claim.claimed),
      ),
    );
    expect(freshKeyClaimed).toBe(true);
  });

  it("classifies checkpoint failure causes into coarse categories and propagates them to waiters", async () => {
    expect(
      classifyCheckpointFailureCause(
        Cause.fail(
          new VcsProcessTimeoutError({
            operation: "stageCheckpoint",
            command: "git status",
            cwd: "/repo",
            timeoutMs: 30_000,
          }),
        ),
      ),
    ).toBe("timeout");
    expect(
      classifyCheckpointFailureCause(
        Cause.fail({ detail: "git timed out after 30000ms" }),
        "stage",
      ),
    ).toBe("timeout");
    expect(
      classifyCheckpointFailureCause(
        Cause.fail(
          new VcsProcessSpawnError({
            operation: "stageCheckpoint",
            command: "git",
            cwd: "/repo",
            cause: "ENOENT",
          }),
        ),
      ),
    ).toBe("spawn");
    expect(
      classifyCheckpointFailureCause(
        Cause.fail(
          new VcsProcessExitError({
            operation: "publishCheckpointRefs",
            command: "git update-ref --stdin",
            cwd: "/repo",
            exitCode: 128,
            detail: "fatal: Unable to create 'packed-refs.lock': File exists.",
          }),
        ),
        "publish",
      ),
    ).toBe("lock");
    expect(
      classifyCheckpointFailureCause(
        Cause.fail(
          new VcsProcessExitError({
            operation: "stageCheckpoint",
            command: "git add -A -- .",
            cwd: "/repo",
            exitCode: 128,
            detail: "error: open('locked.db'): Permission denied\nerror: unable to index file",
          }),
        ),
        "stage",
      ),
    ).toBe("permission");
    expect(
      classifyCheckpointFailureCause(
        Cause.fail(
          new VcsProcessExitError({
            operation: "GitVcsDriver.checkpoints.publishCheckpointRefs",
            command: "git update-ref --stdin",
            cwd: "/repo",
            exitCode: 128,
            detail: "fatal: invalid ref format",
          }),
        ),
        "publish",
      ),
    ).toBe("publish");
    expect(
      classifyCheckpointFailureCause(
        Cause.fail(
          new VcsRepositoryDetectionError({
            operation: "resolve",
            cwd: "/repo",
            detail: "fatal: detected dubious ownership in repository",
          }),
        ),
      ),
    ).toBe("repo");
    expect(
      classifyCheckpointFailureCause(
        Cause.fail(
          new VcsUnsupportedOperationError({
            operation: "stageCheckpoint",
            kind: "unknown",
            detail: "Driver does not support staged checkpoint capture.",
          }),
        ),
      ),
    ).toBe("unsupported");
    expect(
      classifyCheckpointFailureCause(
        Cause.fail(
          new VcsOutputDecodeError({
            operation: "stageCheckpoint",
            command: "git status",
            cwd: "/repo",
            detail: "invalid utf-8",
          }),
        ),
      ),
    ).toBe("exit");
    expect(
      classifyCheckpointFailureCause(
        Cause.fail({
          _tag: "VcsProcessExitError",
          detail: "fatal: Access is denied while updating index",
        }),
      ),
    ).toBe("permission");
    expect(
      classifyCheckpointFailureCause(
        Cause.fail({
          _tag: "VcsProcessExitError",
          detail: "fatal: Another git process seems to be running in this repository: index.lock",
        }),
      ),
    ).toBe("lock");
    expect(
      classifyCheckpointFailureCause(
        Cause.die(Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" })),
      ),
    ).toBe("filesystem");
    expect(
      classifyCheckpointFailureCause(
        Cause.fail({
          _tag: "CheckpointInvariantError",
          detail: "inconsistent state",
        }),
      ),
    ).toBe("invariant");
    expect(
      classifyCheckpointFailureCause(
        Cause.fail(
          new VcsUnsupportedOperationError({
            operation: "CheckpointStore.publishCheckpointRefs",
            kind: "unknown",
            detail: "Driver does not support publishing staged checkpoint refs.",
          }),
        ),
        "publish",
      ),
    ).toBe("publish");

    const thread = "thread-preturn-fail-kind";
    const key = "cmd-kind:msg-kind:t1";
    await run(
      checkpointHandover
        .withPreTurnClaim(thread, key, () =>
          Effect.fail(
            new VcsProcessTimeoutError({
              operation: "stageCheckpoint",
              command: "git add -A -- .",
              cwd: "/repo",
              timeoutMs: 30_000,
            }),
          ),
        )
        .pipe(Effect.result),
    );
    const waiterKind = await run(
      checkpointHandover.withPreTurnClaim(thread, key, (claim) =>
        Effect.succeed(claim.claimed ? undefined : claim.getFailureKind()),
      ),
    );
    expect(waiterKind).toBe("timeout");
  });
});
