import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { assert, describe, it } from "@effect/vitest";

import { makeStandbyRegistry } from "./standbyWarmUp.ts";

describe("makeStandbyRegistry", () => {
  it.effect(
    "adopts a ready standby on exact key and fingerprint match and transfers scope ownership",
    () =>
      Effect.gen(function* () {
        const closed: Array<string> = [];
        let builds = 0;
        const registry = yield* makeStandbyRegistry<string>({ maxEntries: 2, idleMs: 60_000 });

        yield* registry.warmUp("thread-1", "fp-a", (scope) =>
          Effect.gen(function* () {
            builds += 1;
            yield* Scope.addFinalizer(
              scope,
              Effect.sync(() => {
                closed.push(`build-${builds}`);
              }),
            );
            return `handle-${builds}`;
          }),
        );
        yield* TestClock.adjust(Duration.millis(1));

        // Renewing with the same fingerprint does not rebuild or close.
        yield* registry.warmUp("thread-1", "fp-a", () => Effect.succeed("should-not-run"));
        assert.equal(builds, 1);
        assert.deepEqual(closed, []);

        const adopted = yield* registry.take("thread-1", "fp-a");
        assert.isDefined(adopted);
        assert.equal(adopted?.value, "handle-1");
        assert.deepEqual(closed, []);

        // Idle timer must no longer close the adopted scope.
        yield* TestClock.adjust(Duration.millis(120_000));
        assert.deepEqual(closed, []);

        // Caller now owns scope cleanup.
        yield* Scope.close(adopted!.scope, Exit.void);
        assert.deepEqual(closed, ["build-1"]);
      }).pipe(Effect.scoped),
  );

  it.effect("joins a matching in-flight build and discards a mismatched one", () =>
    Effect.gen(function* () {
      const closed: Array<string> = [];
      const gate = yield* Deferred.make<void>();
      const registry = yield* makeStandbyRegistry<string>({ maxEntries: 2, idleMs: 60_000 });

      yield* registry.warmUp("thread-join", "fp-1", (scope) =>
        Effect.gen(function* () {
          yield* Scope.addFinalizer(
            scope,
            Effect.sync(() => {
              closed.push("join");
            }),
          );
          yield* Deferred.await(gate);
          return "ready-join";
        }),
      );

      const takeFiber = yield* registry.take("thread-join", "fp-1").pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(1));
      yield* Deferred.succeed(gate, undefined);
      const joined = yield* Fiber.await(takeFiber);
      assert.equal(joined._tag, "Success");
      if (joined._tag === "Success") {
        assert.equal(joined.value?.value, "ready-join");
        yield* Scope.close(joined.value!.scope, Exit.void);
      }
      assert.deepEqual(closed, ["join"]);

      // Mismatch while in-flight cancels and closes the old scope immediately.
      const stuckGate = yield* Deferred.make<void>();
      yield* registry.warmUp("thread-mismatch", "fp-old", (scope) =>
        Effect.gen(function* () {
          yield* Scope.addFinalizer(
            scope,
            Effect.sync(() => {
              closed.push("mismatch");
            }),
          );
          yield* Deferred.await(stuckGate);
          return "stale";
        }),
      );
      yield* TestClock.adjust(Duration.millis(1));
      const missed = yield* registry.take("thread-mismatch", "fp-new");
      assert.isUndefined(missed);
      assert.deepEqual(closed, ["join", "mismatch"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces maxEntries LRU eviction, idle expiry, and parent-scope shutdown cleanup",
    () =>
      Effect.gen(function* () {
        const closed: Array<string> = [];
        const outer = yield* Scope.make("sequential");
        const registry = yield* makeStandbyRegistry<string>({ maxEntries: 2, idleMs: 10_000 }).pipe(
          Effect.provideService(Scope.Scope, outer),
        );

        const buildNamed = (label: string) => (scope: Scope.Closeable) =>
          Scope.addFinalizer(
            scope,
            Effect.sync(() => {
              closed.push(label);
            }),
          ).pipe(Effect.as(label));

        yield* registry.warmUp("t1", "fp", buildNamed("t1"));
        yield* registry.warmUp("t2", "fp", buildNamed("t2"));
        yield* TestClock.adjust(Duration.millis(1));

        // Adding a 3rd evicts the oldest ready entry (t1).
        yield* registry.warmUp("t3", "fp", buildNamed("t3"));
        yield* TestClock.adjust(Duration.millis(1));
        assert.deepEqual(closed, ["t1"]);

        // Renew t2 after 6s so t3 expires at 10s while t2 stays alive.
        yield* TestClock.adjust(Duration.millis(6_000));
        yield* registry.warmUp("t2", "fp", buildNamed("t2-ignored"));
        yield* TestClock.adjust(Duration.millis(5_000));
        assert.deepEqual(closed, ["t1", "t3"]);

        // Closing the parent scope cleans up remaining standbys.
        yield* Scope.close(outer, Exit.void);
        assert.deepEqual(closed, ["t1", "t3", "t2"]);
      }),
  );

  it.effect("closes build scope on defects and never resurrects a taken standby on renewal", () =>
    Effect.gen(function* () {
      const closed: Array<string> = [];
      const registry = yield* makeStandbyRegistry<string>({ maxEntries: 2, idleMs: 5_000 });

      // Defect inside build must still close the standby scope.
      yield* registry.warmUp("defect-thread", "fp", (scope) =>
        Effect.gen(function* () {
          yield* Scope.addFinalizer(
            scope,
            Effect.sync(() => {
              closed.push("defect");
            }),
          );
          return yield* Effect.die("unexpected defect");
        }),
      );
      yield* TestClock.adjust(Duration.millis(1));
      assert.deepEqual(closed, ["defect"]);

      // Concurrent renewal + take must never re-register an adopted scope under an idle timer.
      yield* registry.warmUp("race-thread", "fp", (scope) =>
        Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            closed.push("race");
          }),
        ).pipe(Effect.as("live")),
      );
      yield* TestClock.adjust(Duration.millis(1));

      const renewFiber = yield* registry
        .warmUp("race-thread", "fp", () => Effect.succeed("unused"))
        .pipe(Effect.forkChild);
      const adopted = yield* registry.take("race-thread", "fp");
      yield* Fiber.await(renewFiber);
      assert.equal(adopted?.value, "live");

      // Advance well past idleMs: adopted scope must still be open.
      yield* TestClock.adjust(Duration.millis(20_000));
      assert.deepEqual(closed, ["defect"]);

      yield* Scope.close(adopted!.scope, Exit.void);
      assert.deepEqual(closed, ["defect", "race"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "pools transferable standbys across threads, joins in-flight pool builds, shares maxEntries, and discards all pools",
    () =>
      Effect.gen(function* () {
        const closed: Array<string> = [];
        const registry = yield* makeStandbyRegistry<string>({ maxEntries: 2, idleMs: 60_000 });
        const buildNamed = (label: string) => (scope: Scope.Closeable) =>
          Scope.addFinalizer(
            scope,
            Effect.sync(() => {
              closed.push(label);
            }),
          ).pipe(Effect.as(label));

        // Warm pool A and adopt it from any thread via poolKey fallback.
        yield* registry.warmUpPool("pool-a", buildNamed("pool-a"));
        yield* TestClock.adjust(Duration.millis(1));
        const adopted = yield* registry.take("thread-any", "", "pool-a");
        assert.equal(adopted?.value, "pool-a");
        assert.deepEqual(closed, []);
        yield* Scope.close(adopted!.scope, Exit.void);
        assert.deepEqual(closed, ["pool-a"]);

        // Join an in-flight pool build.
        const gate = yield* Deferred.make<void>();
        yield* registry.warmUpPool("pool-inflight", (scope) =>
          Effect.gen(function* () {
            yield* Scope.addFinalizer(
              scope,
              Effect.sync(() => {
                closed.push("pool-inflight");
              }),
            );
            yield* Deferred.await(gate);
            return "joined-pool";
          }),
        );
        const joinFiber = yield* registry
          .take("thread-join", "", "pool-inflight")
          .pipe(Effect.forkChild);
        yield* TestClock.adjust(Duration.millis(1));
        yield* Deferred.succeed(gate, undefined);
        const joinExit = yield* Fiber.await(joinFiber);
        assert.equal(joinExit._tag, "Success");
        if (joinExit._tag === "Success") {
          assert.equal(joinExit.value?.value, "joined-pool");
          yield* Scope.close(joinExit.value!.scope, Exit.void);
        }

        // Pool entries share maxEntries with thread-scoped entries and close on discardAllPools.
        yield* registry.warmUp("thread-1", "fp-1", buildNamed("thread-1"));
        yield* registry.warmUpPool("pool-1", buildNamed("pool-1"));
        yield* TestClock.adjust(Duration.millis(1));
        yield* registry.warmUpPool("pool-2", buildNamed("pool-2"));
        yield* TestClock.adjust(Duration.millis(1));
        assert.include(closed, "thread-1");

        yield* registry.discardAllPools;
        assert.include(closed, "pool-1");
        assert.include(closed, "pool-2");
      }).pipe(Effect.scoped),
  );
});
