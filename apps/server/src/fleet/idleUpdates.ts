import {
  type AuthSessionId,
  type FleetIdleTarget,
  type FleetIdleUpdate,
  type FleetUpdateRequest,
  FleetUpdateError,
} from "@threadlines/contracts";
import { randomUUIDv4Sync } from "@threadlines/shared/uuid";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";

type Schedule = Extract<FleetUpdateRequest["command"], { action: "schedule" }>;
type Viewer = { readonly sessionId: AuthSessionId; readonly role: "owner" | "client" };
type Phase = FleetIdleUpdate["phase"];
type Poll<E = never> = (job: IdleJob) => Effect.Effect<void, E>;

export class IdleJob {
  readonly requestId = randomUUIDv4Sync();
  readonly expiresAt: number;
  private quietSince: number | null = null;
  private lastSeen = 0;
  private revision: number | null = null;
  private state: Phase = "waiting";
  private waitingFor: string | undefined;
  private downloaded = false;

  readonly viewer: Viewer;
  readonly target: FleetIdleTarget;
  /** Busy terminals don't hold the restart up. */
  readonly stopTerminals: boolean;
  private readonly now: () => number;
  constructor(
    viewer: Viewer,
    target: FleetIdleTarget,
    hours: Schedule["hours"],
    now: () => number,
    stopTerminals = false,
  ) {
    this.viewer = { sessionId: viewer.sessionId, role: viewer.role };
    this.target = target;
    this.stopTerminals = stopTerminals;
    this.now = now;
    this.expiresAt = now() + hours * 3_600_000;
  }

  get phase() {
    if ((this.state === "waiting" || this.state === "downloading") && this.now() >= this.expiresAt)
      this.state = "expired";
    return this.state;
  }
  get pending() {
    return this.phase === "waiting" || this.phase === "downloading";
  }
  // Never count time asleep or activity between samples towards the quiet period.
  quiet(revision: number | null, waitingFor?: string) {
    this.waitingFor = waitingFor;
    const now = this.now();
    if (revision === null || this.revision !== revision || now - this.lastSeen > 25_000)
      this.quietSince = null;
    this.lastSeen = now;
    this.revision = revision;
    if (revision === null) return false;
    this.quietSince ??= now;
    return this.pending && now - this.quietSince >= 30_000;
  }

  startDownload() {
    if (this.phase !== "waiting" || this.downloaded) return false;
    this.state = "downloading";
    return true;
  }

  downloadReady() {
    this.downloaded = true;
    if (this.phase === "downloading") this.state = "waiting";
  }

  deferForCheck() {
    if (this.phase !== "installing" && this.phase !== "downloading") return;
    this.state = "waiting";
    this.quiet(null, "a fresh update check");
  }

  claim() {
    if (!this.pending) return false;
    this.state = "installing";
    return true;
  }

  finish(phase: Exclude<Phase, "waiting" | "downloading" | "installing">) {
    if (this.pending || this.phase === "installing") this.state = phase;
  }

  status(viewer: Viewer): FleetIdleUpdate {
    return {
      requestId: this.requestId,
      target: this.target,
      expiresAt: this.expiresAt,
      ...(this.waitingFor && this.pending ? { waitingFor: this.waitingFor } : {}),
      ...(this.stopTerminals ? { stopTerminals: true } : {}),
      phase: this.phase,
      canCancel:
        this.pending && (viewer.role === "owner" || viewer.sessionId === this.viewer.sessionId),
    };
  }
}

// One slot per running server. A closed browser leaves the request intact.
// A new server never inherits permission to run an old installation.
export class IdleUpdates {
  private job: IdleJob | null = null;
  private poll: Poll | null = null;
  private readonly now: () => number;
  constructor(now: () => number) {
    this.now = now;
  }

  get active() {
    return !!this.job && (this.job.pending || this.job.phase === "installing");
  }

  status(viewer: Viewer) {
    return this.job ? { idleUpdate: this.job.status(viewer) } : {};
  }

  schedule<E>(viewer: Viewer, command: Schedule, poll: Poll<E>) {
    if (this.active)
      return new FleetUpdateError({
        message: "An update is already scheduled on this computer.",
        refused: true,
      });
    this.job = new IdleJob(viewer, command.target, command.hours, this.now, command.stopTerminals);
    this.poll = (job) =>
      poll(job).pipe(Effect.catchCause(() => Effect.sync(() => job.finish("failed"))));
    return null;
  }

  cancel(viewer: Viewer, requestId: string) {
    if (this.job?.requestId !== requestId || !this.job.status(viewer).canCancel) return false;
    // A poll may still be awaiting the final work or permission check.
    this.job.finish("revoked");
    this.job = null;
    this.poll = null;
    return true;
  }

  revoke(sessionId: AuthSessionId) {
    if (
      this.job?.pending &&
      this.job.viewer.sessionId === sessionId &&
      this.job.target.kind === "app"
    )
      this.job.finish("revoked");
  }

  readonly tick = Effect.suspend(() => {
    const job = this.job;
    if (!job?.pending || !this.poll) {
      this.poll = null;
      return Effect.void;
    }
    return this.poll(job).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (this.job === job && !job.pending) this.poll = null;
        }),
      ),
    );
  });
}

export const makeIdleUpdates = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const idle = new IdleUpdates(() => clock.currentTimeMillisUnsafe());
  yield* Effect.sleep("10 seconds").pipe(
    Effect.andThen(idle.tick),
    Effect.forever,
    Effect.forkScoped,
  );
  return idle;
});
