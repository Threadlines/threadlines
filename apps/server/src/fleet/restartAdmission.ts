import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

interface ReserveWaiter {
  readonly deferred: Deferred.Deferred<(() => void) | null>;
  claimed: (() => void) | null;
}

// One bundled server process belongs to one desktop. A restart must never queue
// behind work and then run later without a fresh confirmation.
export class RestartAdmission {
  private active = 0;
  private revision = 0;
  private criticalActive = 0;
  private criticalRevision = 0;
  private hold: Promise<void> | null = null;
  private readonly waiters: ReserveWaiter[] = [];

  get restarting() {
    return this.hold !== null;
  }

  private failWaiters() {
    if (this.waiters.length === 0) return;
    const pending = this.waiters.splice(0);
    for (const waiter of pending) {
      Deferred.doneUnsafe(waiter.deferred, Effect.succeed(null));
    }
  }

  reserve(): (() => void) | null {
    if (this.active || this.hold) return null;
    let release!: () => void;
    const hold = (this.hold = new Promise<void>((resolve) => {
      release = resolve;
    }));
    this.failWaiters();
    return () => {
      if (this.hold !== hold) return;
      this.hold = null;
      release();
    };
  }

  // Forced restarts allow active threads, whose events briefly enter `admit`.
  // Wait briefly for in-flight non-critical work to finish without setting the
  // hold early (which would deadlock nested orchestration dispatches), while
  // immediately declining if a restart or critical operation is active.
  reserveWhenClear(waitMs: number): Effect.Effect<(() => void) | null> {
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen({ self: this }, function* () {
        if (this.hold || this.criticalActive > 0) return null;
        const immediate = this.reserve();
        if (immediate) return immediate;
        if (waitMs <= 0) return null;
        const waiter: ReserveWaiter = {
          deferred: yield* Deferred.make<(() => void) | null>(),
          claimed: null,
        };
        this.waiters.push(waiter);
        const result = yield* restore(Deferred.await(waiter.deferred)).pipe(
          Effect.timeoutOption(Duration.millis(waitMs)),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              waiter.claimed?.();
              waiter.claimed = null;
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              const index = this.waiters.indexOf(waiter);
              if (index >= 0) this.waiters.splice(index, 1);
            }),
          ),
        );
        if (Option.isSome(result)) {
          waiter.claimed = null;
          return result.value;
        }
        if (waiter.claimed) {
          waiter.claimed();
          waiter.claimed = null;
        }
        return null;
      }),
    );
  }

  // A task can start and finish between two reads of the work snapshot.
  // Invalidate that inspection even if the task has already left the gate.
  idleRevision() {
    return this.active || this.hold ? null : this.revision;
  }

  // Same guarantee scoped to non-forceable work (transfers, agent updates,
  // worktree bootstrap) so active-thread events do not mask a new transfer.
  criticalIdleRevision() {
    return this.criticalActive || this.hold ? null : this.criticalRevision;
  }

  private admitInternal = <A, E, R>(
    critical: boolean,
    work: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const hold = this.hold;
      if (hold)
        return Effect.promise(() => hold).pipe(Effect.andThen(this.admitInternal(critical, work)));
      this.revision++;
      this.active++;
      if (critical) {
        this.criticalRevision++;
        this.criticalActive++;
        this.failWaiters();
      }
      return work.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            this.active--;
            if (critical) this.criticalActive--;
            if (this.active === 0 && this.criticalActive === 0 && this.hold === null) {
              const waiter = this.waiters.shift();
              if (waiter) {
                const release = this.reserve();
                waiter.claimed = release;
                Deferred.doneUnsafe(waiter.deferred, Effect.succeed(release));
              }
            }
          }),
        ),
      );
    });

  // Work arriving during the final check can continue if the check fails.
  readonly admit = <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    this.admitInternal(false, work);

  readonly guard =
    <Args extends unknown[], A, E, R>(work: (...args: Args) => Effect.Effect<A, E, R>) =>
    (...args: Args) =>
      this.admit(work(...args));

  // Operations that must never be interrupted by a forced restart (transfers,
  // agent updates, git worktree bootstrap).
  readonly admitCritical = <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    this.admitInternal(true, work);

  readonly guardCritical =
    <Args extends unknown[], A, E, R>(work: (...args: Args) => Effect.Effect<A, E, R>) =>
    (...args: Args) =>
      this.admitCritical(work(...args));
}

export const restartAdmission = new RestartAdmission();
