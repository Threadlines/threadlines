/**
 * Rooms: the barrier between one agent's turn being recorded and the next
 * agent writing to the same checkout (docs/design/rooms-slice-2.md, Part B,
 * "Handover checkpoint barrier").
 *
 * A turn is registered as owing its final capture as soon as it is accepted
 * (and again when the checkpoint reactor sees it start), whether or not its
 * thread is a room yet. The checkpoint reactor marks it finished once its
 * final capture is done, skipped, or not needed; a turn marked finished
 * before it registered stays finished. Every capture runs under its
 * thread's lock and refuses a turn that is closed. Handing the thread to
 * another agent names the previous turn: it waits for that turn to finish,
 * for a bounded time, then closes it for good under the same lock, which
 * waits out a capture already running. So the next agent is never let in
 * while the previous turn is being captured, and no capture of it can start
 * afterwards, not even a repeated one.
 *
 * In memory: captures and provider turns do not outlive the process, so a
 * turn this process never saw has nothing in flight and is closed at once.
 */
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

/**
 * How long a turn for another agent waits for the previous turn's checkpoint
 * before closing that turn anyway. A test without the checkpoint reactor sets
 * it to zero.
 */
export const HandoverCaptureWait = Context.Reference<Duration.Duration>(
  "threadlines/HandoverCaptureWait",
  { defaultValue: () => Duration.seconds(10) },
);

export interface LatestPreTurnCapture {
  readonly cwd: string;
  readonly turnCount: number;
  readonly requestKey: string;
  readonly checkpointRef: string;
  /** HEAD commit oid when captured (null for unborn repo; undefined if unavailable). */
  readonly headCommit?: string | null | undefined;
  sentToProvider: boolean;
  consumedByTurnId: string | null;
}

export type PreTurnClaimHandle =
  | {
      readonly claimed: true;
      readonly isInvalidated: () => boolean;
    }
  | {
      readonly claimed: false;
      readonly waitForInFlight: Effect.Effect<void>;
    };

export interface PreTurnCaptureGate {
  readonly getLatest: () => LatestPreTurnCapture | null;
  readonly setLatest: (capture: LatestPreTurnCapture) => void;
  readonly clearLatest: () => void;
}

interface InFlightPreTurnClaim {
  readonly done: Deferred.Deferred<void>;
  invalidated: boolean;
}

interface ThreadGate {
  readonly lock: Semaphore.Semaphore;
  readonly preTurnLock: Semaphore.Semaphore;
  latestPreTurn: LatestPreTurnCapture | null;
  /** Active single-flight pre-turn captures keyed by requestKey. */
  readonly inFlightPreTurn: Map<string, InFlightPreTurnClaim>;
  /** Turns owing their final capture, each with what finishing it resolves. */
  readonly pending: Map<string, Deferred.Deferred<void>>;
  /** Turns whose final capture is done, so a late registration owes nothing. */
  readonly finished: Set<string>;
  readonly closed: Set<string>;
}

const MAX_TURNS_PER_THREAD = 64;
const gates = new Map<string, ThreadGate>();

const getOrCreateGate = (threadId: string): ThreadGate => {
  const existing = gates.get(threadId);
  if (existing !== undefined) {
    return existing;
  }
  const created: ThreadGate = {
    lock: Semaphore.makeUnsafe(1),
    preTurnLock: Semaphore.makeUnsafe(1),
    latestPreTurn: null,
    inFlightPreTurn: new Map(),
    pending: new Map(),
    finished: new Set(),
    closed: new Set(),
  };
  gates.set(threadId, created);
  return created;
};

const gateFor = (threadId: string) => Effect.sync(() => getOrCreateGate(threadId));

const remember = <T>(entries: Map<string, T> | Set<string>) => {
  if (entries.size > MAX_TURNS_PER_THREAD) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
};

export const checkpointHandover = {
  /**
   * A turn was accepted or started: its final capture is now owed, unless it
   * already finished (a fast turn can be captured before its acceptance is
   * registered). Idempotent.
   */
  turnStarted: (threadId: string, turnId: string) =>
    Effect.gen(function* () {
      const gate = yield* gateFor(threadId);
      if (gate.pending.has(turnId) || gate.finished.has(turnId) || gate.closed.has(turnId)) {
        return;
      }
      gate.pending.set(turnId, yield* Deferred.make<void>());
      remember(gate.pending);
    }),

  /** The turn's final capture is done, or will not happen. Idempotent. */
  finalCaptureFinished: (threadId: string, turnId: string) =>
    Effect.gen(function* () {
      const gate = yield* gateFor(threadId);
      gate.finished.add(turnId);
      remember(gate.finished);
      const owed = gate.pending.get(turnId);
      if (owed === undefined) {
        return;
      }
      gate.pending.delete(turnId);
      yield* Deferred.succeed(owed, undefined);
    }),

  /**
   * Run a capture of a turn under its thread's lock. A turn closed by a
   * handover is not captured: None.
   */
  capture: <A, E, R>(threadId: string, turnId: string, run: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const gate = yield* gateFor(threadId);
      return yield* gate.lock.withPermits(1)(
        gate.closed.has(turnId)
          ? Effect.logInfo("checkpoint capture skipped: the thread was handed to another agent", {
              threadId,
              turnId,
            }).pipe(Effect.as(Option.none<A>()))
          : run.pipe(Effect.map(Option.some)),
      );
    }),

  /**
   * The thread goes to another agent after `turnId`: wait for that turn to be
   * recorded, at most `wait`, then close it for good under the lock.
   */
  handOver: (threadId: string, turnId: string, wait: Duration.Input) =>
    Effect.gen(function* () {
      const gate = yield* gateFor(threadId);
      const finished = gate.pending.get(turnId);
      if (finished !== undefined) {
        const recorded = yield* Deferred.await(finished).pipe(Effect.timeoutOption(wait));
        if (Option.isNone(recorded)) {
          yield* Effect.logWarning(
            "handover did not wait any longer for the previous turn's checkpoint",
            { threadId, turnId },
          );
        }
      }
      yield* gate.lock.withPermits(1)(
        Effect.gen(function* () {
          gate.closed.add(turnId);
          remember(gate.closed);
          const stillOwed = gate.pending.get(turnId);
          gate.pending.delete(turnId);
          if (stillOwed !== undefined) {
            yield* Deferred.succeed(stillOwed, undefined);
          }
        }),
      );
    }),

  /**
   * Bracketed single-flight claim for a turn start's pre-turn capture across
   * CheckpointReactor and ProviderCommandReactor. Lookup, insertion, and
   * release are atomic and interrupt-safe via `Effect.acquireUseRelease`, so
   * only one reactor owns `(threadId, requestKey)` and interruption can never
   * leave a waiter blocked forever.
   */
  withPreTurnClaim: <A, E, R>(
    threadId: string,
    requestKey: string,
    run: (claim: PreTurnClaimHandle) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const gate = getOrCreateGate(threadId);
        const existingInFlight = gate.inFlightPreTurn.get(requestKey);
        if (existingInFlight !== undefined) {
          return {
            claimed: false as const,
            waitForInFlight: Deferred.await(existingInFlight.done),
          };
        }
        if (
          gate.latestPreTurn !== null &&
          gate.latestPreTurn.requestKey === requestKey &&
          gate.latestPreTurn.consumedByTurnId === null
        ) {
          return {
            claimed: false as const,
            waitForInFlight: Effect.void,
          };
        }
        const entry: InFlightPreTurnClaim = {
          done: Deferred.makeUnsafe<void>(),
          invalidated: false,
        };
        gate.inFlightPreTurn.set(requestKey, entry);
        return {
          claimed: true as const,
          gate,
          entry,
          isInvalidated: () => entry.invalidated,
        };
      }),
      (acquired) =>
        run(
          acquired.claimed
            ? { claimed: true, isInvalidated: acquired.isInvalidated }
            : { claimed: false, waitForInFlight: acquired.waitForInFlight },
        ),
      (acquired) =>
        acquired.claimed
          ? Effect.suspend(() => {
              if (acquired.gate.inFlightPreTurn.get(requestKey) === acquired.entry) {
                acquired.gate.inFlightPreTurn.delete(requestKey);
              }
              return Deferred.succeed(acquired.entry.done, undefined).pipe(Effect.asVoid);
            })
          : Effect.void,
    ),

  /**
   * Serializes pre-turn baseline captures for one thread across
   * ProviderCommandReactor and CheckpointReactor so the same turn start is
   * captured once instead of three times.
   */
  withPreTurnLock: <A, E, R>(
    threadId: string,
    run: (gate: PreTurnCaptureGate) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const gate = yield* gateFor(threadId);
      const preTurnGate: PreTurnCaptureGate = {
        getLatest: () => gate.latestPreTurn,
        setLatest: (capture) => {
          gate.latestPreTurn = capture;
        },
        clearLatest: () => {
          gate.latestPreTurn = null;
        },
      };
      return yield* gate.preTurnLock.withPermits(1)(run(preTurnGate));
    }),

  /** Marks the latest pre-turn capture as actively dispatched to a provider. */
  markPreTurnSent: (threadId: string, requestKey: string) =>
    Effect.gen(function* () {
      const gate = gates.get(threadId);
      if (gate === undefined) {
        return;
      }
      yield* gate.preTurnLock.withPermits(1)(
        Effect.sync(() => {
          if (gate.latestPreTurn !== null && gate.latestPreTurn.requestKey === requestKey) {
            gate.latestPreTurn.sentToProvider = true;
          }
        }),
      );
    }),

  /** Clears remembered pre-turn capture state after a revert, abort, or failed start. */
  clearPreTurn: (threadId: string) =>
    Effect.gen(function* () {
      const gate = gates.get(threadId);
      if (gate === undefined) {
        return;
      }
      yield* gate.preTurnLock.withPermits(1)(
        Effect.sync(() => {
          gate.latestPreTurn = null;
          for (const entry of gate.inFlightPreTurn.values()) {
            entry.invalidated = true;
          }
        }),
      );
    }),
};
