import * as Effect from "effect/Effect";

// One bundled server process belongs to one desktop. A restart must never queue
// behind work and then run later without a fresh confirmation.
export class RestartAdmission {
  private active = 0;
  private revision = 0;
  private hold: Promise<void> | null = null;

  get restarting() {
    return this.hold !== null;
  }

  reserve(): (() => void) | null {
    if (this.active || this.hold) return null;
    let release!: () => void;
    const hold = (this.hold = new Promise<void>((resolve) => {
      release = resolve;
    }));
    return () => {
      if (this.hold !== hold) return;
      this.hold = null;
      release();
    };
  }

  // A task can start and finish between two reads of the work snapshot.
  // Invalidate that inspection even if the task has already left the gate.
  idleRevision() {
    return this.active || this.hold ? null : this.revision;
  }

  // Work arriving during the final check can continue if the check fails.
  readonly admit = <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const hold = this.hold;
      if (hold) return Effect.promise(() => hold).pipe(Effect.andThen(this.admit(work)));
      this.revision++;
      this.active++;
      return work.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            this.active--;
          }),
        ),
      );
    });

  readonly guard =
    <Args extends unknown[], A, E, R>(work: (...args: Args) => Effect.Effect<A, E, R>) =>
    (...args: Args) =>
      this.admit(work(...args));
}

export const restartAdmission = new RestartAdmission();
