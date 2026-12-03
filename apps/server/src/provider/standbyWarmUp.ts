/**
 * Bounded, thread-scoped standby pre-warming registry.
 *
 * Holds pre-initialized provider runtimes (process spawned and initialized,
 * before `session/new` or `thread/start` creates any provider conversation on
 * disk) strictly scoped to one `sessionKey` and one exact `fingerprint` of all
 * launch inputs (cwd, runtimeMode, interactionMode, MCP/room grants, settings,
 * overlay inputs). Mismatches, idle expiry, LRU eviction, and shutdown all
 * close the standby's own `Scope.Closeable`, terminating its child process and
 * revoking any scoped credentials cleanly.
 *
 * @module provider/standbyWarmUp
 */
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

export const DEFAULT_STANDBY_MAX_ENTRIES = 2;
export const DEFAULT_STANDBY_IDLE_MS = 2 * 60_000;

export interface StandbyHandle<A> {
  readonly value: A;
  readonly scope: Scope.Closeable;
}

interface ReadyStandby<A> {
  readonly fingerprint: string;
  readonly value: A;
  readonly scope: Scope.Closeable;
  idleFiber: Fiber.Fiber<void, never>;
  taken: boolean;
}

interface InFlightStandby {
  readonly fingerprint: string;
  readonly scope: Scope.Closeable;
  readonly done: Deferred.Deferred<void>;
  fiber: Fiber.Fiber<void, never> | undefined;
  cancelled: boolean;
}

export interface StandbyRegistry<A> {
  /**
   * Pre-warms or renews a standby for `sessionKey` + `fingerprint` in the
   * background. Never throws to callers.
   */
  readonly warmUp: <E, R>(
    sessionKey: string,
    fingerprint: string,
    build: (scope: Scope.Closeable) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<void, never, R>;

  /**
   * Adopts a ready (or waits on a matching in-flight) standby for `sessionKey`
   * + `fingerprint`. Transfers ownership of `scope` to the caller on hit;
   * closes any mismatched standby for `sessionKey` and returns `undefined`.
   */
  readonly take: (
    sessionKey: string,
    fingerprint: string,
  ) => Effect.Effect<StandbyHandle<A> | undefined>;

  /** Closes and removes any ready or in-flight standby for `sessionKey`. */
  readonly discard: (sessionKey: string) => Effect.Effect<void>;

  /** Closes all ready and in-flight standbys. */
  readonly closeAll: Effect.Effect<void>;
}

export const makeStandbyRegistry = <A>(options?: {
  readonly maxEntries?: number;
  readonly idleMs?: number;
}): Effect.Effect<StandbyRegistry<A>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const parentScope = yield* Effect.scope;
    const maxEntries = options?.maxEntries ?? DEFAULT_STANDBY_MAX_ENTRIES;
    const idleMs = options?.idleMs ?? DEFAULT_STANDBY_IDLE_MS;

    const ready = new Map<string, ReadyStandby<A>>();
    const inFlight = new Map<string, InFlightStandby>();

    const closeReady = (entry: ReadyStandby<A>): Effect.Effect<void> =>
      Fiber.interrupt(entry.idleFiber).pipe(
        Effect.andThen(Scope.close(entry.scope, Exit.void)),
        Effect.ignore,
      );

    const scheduleIdleEviction = (
      sessionKey: string,
      scope: Scope.Closeable,
    ): Effect.Effect<Fiber.Fiber<void, never>> =>
      Effect.sleep(Duration.millis(idleMs)).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const current = ready.get(sessionKey);
            if (current === undefined || current.scope !== scope) {
              return Effect.void;
            }
            ready.delete(sessionKey);
            return Scope.close(current.scope, Exit.void);
          }),
        ),
        Effect.ignore,
        Effect.forkIn(parentScope),
      );

    const cancelPending = (
      pending: InFlightStandby,
      awaitInterrupt: boolean,
    ): Effect.Effect<void> => {
      pending.cancelled = true;
      const interruptFiber =
        pending.fiber !== undefined
          ? awaitInterrupt
            ? Fiber.interrupt(pending.fiber).pipe(Effect.ignore)
            : Fiber.interrupt(pending.fiber).pipe(
                Effect.ignore,
                Effect.forkIn(parentScope),
                Effect.asVoid,
              )
          : Effect.void;
      return interruptFiber.pipe(
        Effect.andThen(Scope.close(pending.scope, Exit.void).pipe(Effect.ignore)),
      );
    };

    const discard: StandbyRegistry<A>["discard"] = (sessionKey) =>
      Effect.gen(function* () {
        const pending = inFlight.get(sessionKey);
        if (pending !== undefined) {
          inFlight.delete(sessionKey);
          yield* cancelPending(pending, false);
        }
        const existing = ready.get(sessionKey);
        if (existing !== undefined) {
          ready.delete(sessionKey);
          yield* closeReady(existing);
        }
      });

    const closeAll: Effect.Effect<void> = Effect.gen(function* () {
      const pendingList = Array.from(inFlight.values());
      inFlight.clear();
      const readyList = Array.from(ready.values());
      ready.clear();
      yield* Effect.all(
        [
          ...pendingList.map((pending) => cancelPending(pending, true)),
          ...readyList.map((entry) => closeReady(entry)),
        ],
        { concurrency: "unbounded", discard: true },
      );
    });

    yield* Scope.addFinalizer(parentScope, closeAll);

    const evictOldestIfFull = Effect.gen(function* () {
      while (ready.size + inFlight.size >= maxEntries) {
        const oldestKey = ready.keys().next().value;
        if (oldestKey === undefined) {
          return false;
        }
        const oldest = ready.get(oldestKey);
        ready.delete(oldestKey);
        if (oldest !== undefined) {
          yield* closeReady(oldest);
        }
      }
      return true;
    });

    const warmUp: StandbyRegistry<A>["warmUp"] = (sessionKey, fingerprint, build) =>
      Effect.gen(function* () {
        const existingReady = ready.get(sessionKey);
        if (
          existingReady !== undefined &&
          !existingReady.taken &&
          existingReady.fingerprint === fingerprint
        ) {
          // Renew idle expiry and refresh LRU order, re-checking after yields so a
          // concurrent `take` can never have its adopted scope put back under an idle timer.
          const oldIdleFiber = existingReady.idleFiber;
          yield* Fiber.interrupt(oldIdleFiber).pipe(Effect.ignore);
          if (existingReady.taken || ready.get(sessionKey) !== existingReady) {
            return;
          }
          const nextIdleFiber = yield* scheduleIdleEviction(sessionKey, existingReady.scope);
          if (existingReady.taken || ready.get(sessionKey) !== existingReady) {
            yield* Fiber.interrupt(nextIdleFiber).pipe(Effect.ignore);
            return;
          }
          existingReady.idleFiber = nextIdleFiber;
          ready.delete(sessionKey);
          ready.set(sessionKey, existingReady);
          return;
        }

        const existingPending = inFlight.get(sessionKey);
        if (existingPending !== undefined && existingPending.fingerprint === fingerprint) {
          return;
        }

        if (existingReady !== undefined || existingPending !== undefined) {
          yield* discard(sessionKey);
        }

        const hasSlot = yield* evictOldestIfFull;
        if (!hasSlot) {
          return;
        }

        const standbyScope = yield* Scope.make("sequential");
        const done = yield* Deferred.make<void>();
        const pending: InFlightStandby = {
          fingerprint,
          scope: standbyScope,
          done,
          fiber: undefined,
          cancelled: false,
        };
        inFlight.set(sessionKey, pending);

        pending.fiber = yield* build(standbyScope).pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              if (Exit.isSuccess(exit)) {
                if (pending.cancelled || inFlight.get(sessionKey) !== pending) {
                  yield* Scope.close(standbyScope, Exit.void).pipe(Effect.ignore);
                  return;
                }
                inFlight.delete(sessionKey);
                const idleFiber = yield* scheduleIdleEviction(sessionKey, standbyScope);
                ready.set(sessionKey, {
                  fingerprint,
                  value: exit.value,
                  scope: standbyScope,
                  idleFiber,
                  taken: false,
                });
                return;
              }
              // Typed failure, defect (Die), or interruption: always close scope.
              if (inFlight.get(sessionKey) === pending) {
                inFlight.delete(sessionKey);
              }
              yield* Scope.close(standbyScope, Exit.void).pipe(Effect.ignore);
            }),
          ),
          Effect.ensuring(
            Effect.suspend(() => {
              if (inFlight.get(sessionKey) === pending) {
                inFlight.delete(sessionKey);
              }
              return Deferred.succeed(done, undefined).pipe(Effect.ignore);
            }),
          ),
          Effect.ignoreCause({ log: false }),
          Effect.forkIn(parentScope),
        );
      });

    const take: StandbyRegistry<A>["take"] = (sessionKey, fingerprint) =>
      Effect.gen(function* () {
        const pending = inFlight.get(sessionKey);
        if (pending !== undefined) {
          if (pending.fingerprint === fingerprint) {
            yield* Deferred.await(pending.done);
          } else {
            inFlight.delete(sessionKey);
            yield* cancelPending(pending, false);
          }
        }
        const entry = ready.get(sessionKey);
        if (entry === undefined) {
          return undefined;
        }
        entry.taken = true;
        ready.delete(sessionKey);
        yield* Fiber.interrupt(entry.idleFiber).pipe(Effect.ignore);
        if (entry.fingerprint !== fingerprint) {
          yield* Scope.close(entry.scope, Exit.void).pipe(Effect.ignore);
          return undefined;
        }
        return { value: entry.value, scope: entry.scope };
      });

    return {
      warmUp,
      take,
      discard,
      closeAll,
    } satisfies StandbyRegistry<A>;
  });
