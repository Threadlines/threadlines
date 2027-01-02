/**
 * Rooms: the barrier between one agent's turn being recorded and the next
 * agent writing to the same checkout.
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
 * The same agent's next turn waits too, but only for a turn that is over with
 * its capture still to come (`waitForDueCaptures`): a message sent right after
 * a stop would otherwise have the agent editing before that capture is taken.
 *
 * In memory: captures and provider turns do not outlive the process, so a
 * turn this process never saw has nothing in flight and is closed at once. One
 * that a restart cut off is registered again at startup, already due.
 */
import type { ProviderTurnHandoffCheckpointFailKind } from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

/**
 * How long the next turn waits for the previous turn's checkpoint. Another
 * agent's turn then closes the previous one anyway. A test without the
 * checkpoint reactor sets it to zero.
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

export type PreTurnClaimOutcome = "succeeded" | "failed" | "interrupted";

export const classifyCheckpointFailureCause = (
  cause: Cause.Cause<unknown>,
  phase?: "stage" | "publish" | "capture",
): ProviderTurnHandoffCheckpointFailKind => {
  const errorOption = Cause.findErrorOption(cause);
  const error = Option.isSome(errorOption) ? errorOption.value : Cause.squash(cause);
  if (typeof error === "object" && error !== null) {
    const tag = "_tag" in error && typeof error._tag === "string" ? error._tag : "";
    const reason =
      "reason" in error && typeof error.reason === "string" ? error.reason.toLowerCase() : "";
    const code = "code" in error && typeof error.code === "string" ? error.code.toLowerCase() : "";
    const operation =
      "operation" in error && typeof error.operation === "string"
        ? error.operation.toLowerCase()
        : "";
    const detail =
      "detail" in error && typeof error.detail === "string"
        ? error.detail.toLowerCase()
        : "message" in error && typeof error.message === "string"
          ? error.message.toLowerCase()
          : "";
    if (
      tag === "VcsProcessTimeoutError" ||
      tag === "ProcessTimeoutError" ||
      /\btimed out\b/u.test(detail)
    ) {
      return "timeout";
    }
    if (tag === "VcsProcessSpawnError" || tag === "ProcessSpawnError") {
      return "spawn";
    }
    const mentionsLock =
      detail.includes("cannot lock ref") ||
      detail.includes("packed-refs.lock") ||
      detail.includes("another git process") ||
      detail.includes(".lock");
    const isLockContention =
      mentionsLock &&
      (detail.includes("file exists") ||
        detail.includes("permission denied") ||
        detail.includes("access is denied") ||
        detail.includes("another git process") ||
        detail.includes("resource temporarily unavailable") ||
        detail.includes("being used by another process"));
    if (isLockContention) {
      return "lock";
    }
    if (
      reason === "permissiondenied" ||
      code === "ebusy" ||
      code === "eacces" ||
      code === "eperm" ||
      detail.includes("permission denied") ||
      detail.includes("access is denied") ||
      detail.includes("sharing violation") ||
      detail.includes("being used by another process") ||
      detail.includes("device or resource busy") ||
      detail.includes("unable to index file") ||
      detail.includes("ebusy") ||
      detail.includes("eacces") ||
      detail.includes("eperm")
    ) {
      return "permission";
    }
    if (phase === "publish" || operation.includes("publishcheckpointrefs")) {
      return "publish";
    }
    if (
      tag === "VcsRepositoryDetectionError" ||
      detail.includes("not a git repository") ||
      detail.includes("dubious ownership")
    ) {
      return "repo";
    }
    if (tag === "VcsUnsupportedOperationError") {
      return "unsupported";
    }
    if (
      tag === "CheckpointInvariantError" ||
      tag === "CheckpointUnavailableError" ||
      tag === "ProjectionRepositoryError"
    ) {
      return "invariant";
    }
    if (
      tag === "PlatformError" ||
      tag === "SystemError" ||
      code === "enoent" ||
      code === "enotdir" ||
      code === "emfile" ||
      code === "enfile" ||
      code === "enospc" ||
      detail.includes("enoent") ||
      detail.includes("enotdir") ||
      detail.includes("emfile") ||
      detail.includes("enospc")
    ) {
      return "filesystem";
    }
    if (tag === "VcsProcessExitError" || tag === "VcsOutputDecodeError") {
      return "exit";
    }
  }
  return phase === "publish" ? "publish" : "other";
};

export type PreTurnClaimHandle =
  | {
      readonly claimed: true;
      readonly isInvalidated: () => boolean;
      /** Marks this claim's capture as failed so waiting or duplicate callers do not retry it. */
      readonly markFailed: (failKind?: ProviderTurnHandoffCheckpointFailKind) => void;
    }
  | {
      readonly claimed: false;
      readonly waitForInFlight: Effect.Effect<PreTurnClaimOutcome>;
      /** Marks this request key as failed after a fallback recapture fails so duplicate callers do not retry it. */
      readonly markFailed: (failKind?: ProviderTurnHandoffCheckpointFailKind) => void;
      /** Coarse category recorded when the prior attempt failed, if available. */
      readonly getFailureKind: () => ProviderTurnHandoffCheckpointFailKind | undefined;
    };

export interface PreTurnCaptureGate {
  readonly getLatest: () => LatestPreTurnCapture | null;
  readonly setLatest: (capture: LatestPreTurnCapture) => void;
  readonly clearLatest: () => void;
  /** Whether the kept snapshot of this turn's number belongs to an earlier request; asked once. */
  readonly takeLeftover: () => boolean;
}

interface InFlightPreTurnClaim {
  readonly done: Deferred.Deferred<PreTurnClaimOutcome>;
  invalidated: boolean;
  failed: boolean;
  failKind: ProviderTurnHandoffCheckpointFailKind | undefined;
}

interface ThreadGate {
  readonly lock: Semaphore.Semaphore;
  readonly preTurnLock: Semaphore.Semaphore;
  latestPreTurn: LatestPreTurnCapture | null;
  /** A message went out without its snapshot, so one kept under its turn's number is not its own. */
  leftoverPreTurn: boolean;
  /** Active single-flight pre-turn captures keyed by requestKey. */
  readonly inFlightPreTurn: Map<string, InFlightPreTurnClaim>;
  /** Request keys whose pre-turn capture already failed, mapped to coarse failure category. */
  readonly failedPreTurn: Map<string, ProviderTurnHandoffCheckpointFailKind>;
  /** Turns owing their final capture, each with what finishing it resolves. */
  readonly pending: Map<string, Deferred.Deferred<void>>;
  /** Pending turns that are over, each with when that was noted (epoch ms). */
  readonly due: Map<string, number>;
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
    leftoverPreTurn: false,
    inFlightPreTurn: new Map(),
    failedPreTurn: new Map(),
    pending: new Map(),
    due: new Map(),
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
      gate.due.delete(turnId);
      const owed = gate.pending.get(turnId);
      if (owed === undefined) {
        return;
      }
      gate.pending.delete(turnId);
      yield* Deferred.succeed(owed, undefined);
    }),

  /** Whether the turn still owes its final capture. */
  owesFinalCapture: (threadId: string, turnId: string) =>
    Effect.map(gateFor(threadId), (gate) => gate.pending.has(turnId)),

  /** Only a reported end can have a capture queued or in progress. */
  isFinalCaptureDue: (threadId: string, turnId: string) =>
    Effect.map(gateFor(threadId), (gate) => gate.due.has(turnId) && gate.pending.has(turnId)),

  /**
   * The turn is over, so its final capture is about to happen. Counts from the
   * first call; does nothing for a turn that is finished or closed.
   */
  finalCaptureDue: (threadId: string, turnId: string) =>
    Effect.gen(function* () {
      // It can end before the checkpoint reactor has seen it start.
      yield* checkpointHandover.turnStarted(threadId, turnId);
      const gate = yield* gateFor(threadId);
      if (gate.pending.has(turnId) && !gate.due.has(turnId)) {
        gate.due.set(turnId, yield* Clock.currentTimeMillis);
      }
    }),

  /**
   * Waits for the final captures of turns that are over, each for at most
   * `wait` from when it ended. A turn that takes longer is closed: the next
   * one is about to edit, so a capture started later would hold its edits too.
   */
  waitForDueCaptures: (threadId: string, wait: Duration.Input) =>
    Effect.gen(function* () {
      const gate = yield* gateFor(threadId);
      // Only those over by now: one that ends meanwhile must not stretch this.
      for (const [turnId, since] of Array.from(gate.due)) {
        const owed = gate.pending.get(turnId);
        if (owed !== undefined) {
          const left = since + Duration.toMillis(wait) - (yield* Clock.currentTimeMillis);
          const recorded = yield* Deferred.await(owed).pipe(
            Effect.timeoutOption(Math.max(0, left)),
          );
          if (Option.isNone(recorded)) {
            yield* Effect.logWarning(
              "the next turn did not wait any longer for the previous turn's checkpoint",
              { threadId, turnId },
            );
            gate.closed.add(turnId);
            remember(gate.closed);
            gate.pending.delete(turnId);
          }
        }
        gate.due.delete(turnId);
      }
    }),

  /**
   * The same wait for someone who only reads: a turn that takes longer stays open,
   * so its capture can still come.
   */
  awaitDueCaptures: (threadId: string, wait: Duration.Input) =>
    Effect.gen(function* () {
      const gate = yield* gateFor(threadId);
      for (const [turnId, since] of Array.from(gate.due)) {
        const owed = gate.pending.get(turnId);
        if (owed === undefined) continue;
        const left = since + Duration.toMillis(wait) - (yield* Clock.currentTimeMillis);
        yield* Deferred.await(owed).pipe(Effect.timeoutOption(Math.max(0, left)));
      }
    }),

  /** Whether the next turn went ahead without this one's capture. */
  isClosed: (threadId: string, turnId: string) =>
    Effect.map(gateFor(threadId), (gate) => gate.closed.has(turnId)),

  /**
   * Run a capture of a turn under its thread's lock. A turn closed by a
   * handover is not captured: None.
   */
  capture: <A, E, R>(threadId: string, turnId: string, run: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const gate = yield* gateFor(threadId);
      // Asked once the lock is held: the turn can be closed while this waits.
      return yield* gate.lock.withPermits(1)(
        Effect.suspend(() =>
          gate.closed.has(turnId)
            ? Effect.logInfo("checkpoint capture skipped: the next turn has the checkout", {
                threadId,
                turnId,
              }).pipe(Effect.as(Option.none<A>()))
            : run.pipe(Effect.map(Option.some)),
        ),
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
          gate.due.delete(turnId);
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
        const markWaiterFailed = (failKind: ProviderTurnHandoffCheckpointFailKind = "other") => {
          gate.failedPreTurn.set(requestKey, failKind);
          remember(gate.failedPreTurn);
        };
        const getFailureKind = () => gate.failedPreTurn.get(requestKey);
        const existingInFlight = gate.inFlightPreTurn.get(requestKey);
        if (existingInFlight !== undefined) {
          return {
            claimed: false as const,
            waitForInFlight: Deferred.await(existingInFlight.done),
            markFailed: markWaiterFailed,
            getFailureKind,
          };
        }
        if (gate.failedPreTurn.has(requestKey)) {
          return {
            claimed: false as const,
            waitForInFlight: Effect.succeed<PreTurnClaimOutcome>("failed"),
            markFailed: markWaiterFailed,
            getFailureKind,
          };
        }
        if (
          gate.latestPreTurn !== null &&
          gate.latestPreTurn.requestKey === requestKey &&
          gate.latestPreTurn.consumedByTurnId === null
        ) {
          return {
            claimed: false as const,
            waitForInFlight: Effect.succeed<PreTurnClaimOutcome>("succeeded"),
            markFailed: markWaiterFailed,
            getFailureKind,
          };
        }
        const entry: InFlightPreTurnClaim = {
          done: Deferred.makeUnsafe<PreTurnClaimOutcome>(),
          invalidated: false,
          failed: false,
          failKind: undefined,
        };
        gate.inFlightPreTurn.set(requestKey, entry);
        return {
          claimed: true as const,
          gate,
          entry,
          isInvalidated: () => entry.invalidated,
          markFailed: (failKind?: ProviderTurnHandoffCheckpointFailKind) => {
            entry.failed = true;
            if (failKind !== undefined) {
              entry.failKind = failKind;
            }
          },
        };
      }),
      (acquired) =>
        run(
          acquired.claimed
            ? {
                claimed: true,
                isInvalidated: acquired.isInvalidated,
                markFailed: acquired.markFailed,
              }
            : {
                claimed: false,
                waitForInFlight: acquired.waitForInFlight,
                markFailed: acquired.markFailed,
                getFailureKind: acquired.getFailureKind,
              },
        ),
      (acquired, exit) =>
        acquired.claimed
          ? Effect.suspend(() => {
              if (acquired.gate.inFlightPreTurn.get(requestKey) === acquired.entry) {
                acquired.gate.inFlightPreTurn.delete(requestKey);
              }
              const outcome: PreTurnClaimOutcome = acquired.entry.failed
                ? "failed"
                : Exit.isFailure(exit)
                  ? Cause.hasInterruptsOnly(exit.cause)
                    ? "interrupted"
                    : "failed"
                  : "succeeded";
              if (outcome === "failed") {
                const failKind =
                  acquired.entry.failKind ??
                  (Exit.isFailure(exit) ? classifyCheckpointFailureCause(exit.cause) : "other");
                acquired.gate.failedPreTurn.set(requestKey, failKind);
                remember(acquired.gate.failedPreTurn);
              }
              return Deferred.succeed(acquired.entry.done, outcome).pipe(Effect.asVoid);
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
          gate.leftoverPreTurn = false;
        },
        clearLatest: () => {
          gate.latestPreTurn = null;
        },
        takeLeftover: () => {
          const leftover = gate.leftoverPreTurn;
          gate.leftoverPreTurn = false;
          return leftover;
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

  /**
   * The same without waiting for the lock, for a message on its way: what
   * holds the lock may be the very capture it gave up on. Captures still
   * running see their claim invalidated and record nothing. `sentWithout`:
   * the message goes out with no snapshot of its own.
   */
  dropPreTurn: (threadId: string, options?: { readonly sentWithout?: boolean }) =>
    Effect.sync(() => {
      const gate = gates.get(threadId);
      if (gate === undefined) {
        return;
      }
      gate.latestPreTurn = null;
      if (options?.sentWithout === true) gate.leftoverPreTurn = true;
      for (const entry of gate.inFlightPreTurn.values()) {
        entry.invalidated = true;
      }
    }),
};
