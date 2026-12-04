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

export interface StandbyDiscardOptions {
  readonly awaitInterrupt?: boolean;
}

export interface StandbyRegistry<A> {
  /**
   * Pre-warms or renews a thread-scoped standby for `sessionKey` +
   * `fingerprint` in the background. Never throws to callers.
   */
  readonly warmUp: <E, R>(
    sessionKey: string,
    fingerprint: string,
    build: (scope: Scope.Closeable) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<void, never, R>;

  /**
   * Pre-warms or renews a transferable pool standby keyed by `poolKey` in the
   * background, sharing the same `maxEntries` and `idleMs` budget as
   * thread-scoped standbys. Never throws to callers.
   */
  readonly warmUpPool: <E, R>(
    poolKey: string,
    build: (scope: Scope.Closeable) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<void, never, R>;

  /**
   * Adopts a ready (or waits on a matching in-flight) thread-scoped standby
   * for `sessionKey` + `fingerprint`. When none matches and `poolKey` is
   * provided, falls back to adopting a ready or in-flight pool standby for
   * `poolKey`. Transfers ownership of `scope` to the caller on hit; closes any
   * mismatched thread-scoped standby for `sessionKey` and returns `undefined`.
   */
  readonly take: (
    sessionKey: string,
    fingerprint: string,
    poolKey?: string,
    onAdopt?: (scope: Scope.Closeable) => void,
  ) => Effect.Effect<StandbyHandle<A> | undefined>;

  /** Closes and removes any ready or in-flight thread-scoped standby for `sessionKey`. */
  readonly discard: (sessionKey: string, options?: StandbyDiscardOptions) => Effect.Effect<void>;

  /** Closes and removes any ready or in-flight pool standby for `poolKey`. */
  readonly discardPool: (poolKey: string, options?: StandbyDiscardOptions) => Effect.Effect<void>;

  /** Closes and removes all ready and in-flight pool standbys. */
  readonly discardAllPools: Effect.Effect<void>;

  /** Closes and removes all ready and in-flight pool standbys, awaiting in-flight interruption. */
  readonly discardAllPoolsAwaiting: Effect.Effect<void>;

  /** Closes and removes ready and in-flight pool standbys whose `poolKey` matches `predicate`. */
  readonly discardPoolsMatching: (
    predicate: (poolKey: string) => boolean,
    options?: StandbyDiscardOptions,
  ) => Effect.Effect<void>;

  /** Closes all ready and in-flight standbys (thread-scoped and pooled). */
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
    const threadSlotKey = (sessionKey: string) => `t:${sessionKey}`;
    const poolSlotKey = (poolKey: string) => `p:${poolKey}`;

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

    const discardSlot = (slotKey: string, options?: StandbyDiscardOptions) =>
      Effect.gen(function* () {
        const pending = inFlight.get(slotKey);
        if (pending !== undefined) {
          inFlight.delete(slotKey);
          yield* cancelPending(pending, options?.awaitInterrupt === true);
        }
        const existing = ready.get(slotKey);
        if (existing !== undefined) {
          ready.delete(slotKey);
          yield* closeReady(existing);
        }
      });

    const discard: StandbyRegistry<A>["discard"] = (sessionKey, options) =>
      discardSlot(threadSlotKey(sessionKey), options);

    const discardPool: StandbyRegistry<A>["discardPool"] = (poolKey, options) =>
      discardSlot(poolSlotKey(poolKey), options);

    const discardAllPoolsWithOptions = (options?: StandbyDiscardOptions): Effect.Effect<void> =>
      Effect.gen(function* () {
        const poolKeys = new Set<string>();
        for (const key of inFlight.keys()) {
          if (key.startsWith("p:")) poolKeys.add(key);
        }
        for (const key of ready.keys()) {
          if (key.startsWith("p:")) poolKeys.add(key);
        }
        yield* Effect.forEach(Array.from(poolKeys), (slotKey) => discardSlot(slotKey, options), {
          concurrency: "unbounded",
          discard: true,
        });
      });

    const discardAllPools: Effect.Effect<void> = discardAllPoolsWithOptions();
    const discardAllPoolsAwaiting: Effect.Effect<void> = discardAllPoolsWithOptions({
      awaitInterrupt: true,
    });

    const discardPoolsMatching: StandbyRegistry<A>["discardPoolsMatching"] = (predicate, options) =>
      Effect.gen(function* () {
        const matchingSlots = new Set<string>();
        for (const key of inFlight.keys()) {
          if (key.startsWith("p:") && predicate(key.slice(2))) matchingSlots.add(key);
        }
        for (const key of ready.keys()) {
          if (key.startsWith("p:") && predicate(key.slice(2))) matchingSlots.add(key);
        }
        yield* Effect.forEach(
          Array.from(matchingSlots),
          (slotKey) => discardSlot(slotKey, options),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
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

    const warmUpSlot = <E, R>(
      slotKey: string,
      fingerprint: string,
      build: (scope: Scope.Closeable) => Effect.Effect<A, E, R>,
    ): Effect.Effect<void, never, R> =>
      Effect.gen(function* () {
        const existingReady = ready.get(slotKey);
        if (
          existingReady !== undefined &&
          !existingReady.taken &&
          existingReady.fingerprint === fingerprint
        ) {
          // Renew idle expiry and refresh LRU order, re-checking after yields so a
          // concurrent `take` can never have its adopted scope put back under an idle timer.
          const oldIdleFiber = existingReady.idleFiber;
          yield* Fiber.interrupt(oldIdleFiber).pipe(Effect.ignore);
          if (existingReady.taken || ready.get(slotKey) !== existingReady) {
            return;
          }
          const nextIdleFiber = yield* scheduleIdleEviction(slotKey, existingReady.scope);
          if (existingReady.taken || ready.get(slotKey) !== existingReady) {
            yield* Fiber.interrupt(nextIdleFiber).pipe(Effect.ignore);
            return;
          }
          existingReady.idleFiber = nextIdleFiber;
          ready.delete(slotKey);
          ready.set(slotKey, existingReady);
          return;
        }

        const existingPending = inFlight.get(slotKey);
        if (existingPending !== undefined && existingPending.fingerprint === fingerprint) {
          return;
        }

        if (existingReady !== undefined || existingPending !== undefined) {
          yield* discardSlot(slotKey);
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
        inFlight.set(slotKey, pending);

        pending.fiber = yield* build(standbyScope).pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              if (Exit.isSuccess(exit)) {
                if (pending.cancelled || inFlight.get(slotKey) !== pending) {
                  yield* Scope.close(standbyScope, Exit.void).pipe(Effect.ignore);
                  return;
                }
                inFlight.delete(slotKey);
                const idleFiber = yield* scheduleIdleEviction(slotKey, standbyScope);
                ready.set(slotKey, {
                  fingerprint,
                  value: exit.value,
                  scope: standbyScope,
                  idleFiber,
                  taken: false,
                });
                return;
              }
              // Typed failure, defect (Die), or interruption: always close scope.
              if (inFlight.get(slotKey) === pending) {
                inFlight.delete(slotKey);
              }
              yield* Scope.close(standbyScope, Exit.void).pipe(Effect.ignore);
            }),
          ),
          Effect.ensuring(
            Effect.suspend(() => {
              if (inFlight.get(slotKey) === pending) {
                inFlight.delete(slotKey);
              }
              return Deferred.succeed(done, undefined).pipe(Effect.ignore);
            }),
          ),
          Effect.ignoreCause({ log: false }),
          Effect.forkIn(parentScope),
        );
      });

    const warmUp: StandbyRegistry<A>["warmUp"] = (sessionKey, fingerprint, build) =>
      warmUpSlot(threadSlotKey(sessionKey), fingerprint, build);

    const warmUpPool: StandbyRegistry<A>["warmUpPool"] = (poolKey, build) =>
      warmUpSlot(poolSlotKey(poolKey), poolKey, build);

    const takeSlot = (
      slotKey: string,
      fingerprint: string,
      cancelOnMismatch: boolean,
      onAdopt?: (scope: Scope.Closeable) => void,
    ): Effect.Effect<StandbyHandle<A> | undefined> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const pending = inFlight.get(slotKey);
          if (pending !== undefined) {
            if (pending.fingerprint === fingerprint) {
              yield* restore(Deferred.await(pending.done));
            } else if (cancelOnMismatch) {
              inFlight.delete(slotKey);
              yield* cancelPending(pending, false);
            }
          }
          const entry = ready.get(slotKey);
          if (entry === undefined) {
            return undefined;
          }
          if (entry.fingerprint !== fingerprint) {
            if (!cancelOnMismatch) {
              return undefined;
            }
            entry.taken = true;
            ready.delete(slotKey);
            yield* Fiber.interrupt(entry.idleFiber).pipe(Effect.ignore);
            yield* Scope.close(entry.scope, Exit.void).pipe(Effect.ignore);
            return undefined;
          }
          entry.taken = true;
          ready.delete(slotKey);
          // Hand scope ownership to the caller's finalizer inside the same
          // uninterruptible mask before interrupting the idle timer or exiting
          // the mask so cancellation can never strand the adopted process.
          onAdopt?.(entry.scope);
          yield* Fiber.interrupt(entry.idleFiber).pipe(Effect.ignore);
          return { value: entry.value, scope: entry.scope };
        }),
      );

    const take: StandbyRegistry<A>["take"] = (sessionKey, fingerprint, poolKey, onAdopt) =>
      Effect.gen(function* () {
        const threadHit = yield* takeSlot(threadSlotKey(sessionKey), fingerprint, true, onAdopt);
        if (threadHit !== undefined || poolKey === undefined) {
          return threadHit;
        }
        return yield* takeSlot(poolSlotKey(poolKey), poolKey, false, onAdopt);
      });

    return {
      warmUp,
      warmUpPool,
      take,
      discard,
      discardPool,
      discardAllPools,
      discardAllPoolsAwaiting,
      discardPoolsMatching,
      closeAll,
    } satisfies StandbyRegistry<A>;
  });
