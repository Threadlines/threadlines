/**
 * Thread-to-device lifecycle reactor (docs/design/devices.md):
 * - A thread put away (archived, deleted, or moved) releases its device sessions
 *   and launchers.
 * - On startup, sessions reloaded from claims.json whose thread was put away
 *   while the server was down end the same way.
 * - When a thread's turn ends, any Threadlines-booted device it claims gets its
 *   idle timer refreshed so the full grace period runs after work finishes.
 * - A periodic sweep shuts down Threadlines-booted virtual devices that have no
 *   open viewer channels, no active claiming turn, and have been idle past the
 *   timeout (including crash-recovered devices).
 */
import type { OrchestrationThread, ThreadId } from "@threadlines/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { DeviceService } from "./DeviceService.ts";

const IDLE_SWEEP_INTERVAL = Duration.seconds(60);

const isPutAway = (thread: OrchestrationThread | undefined) =>
  thread === undefined ||
  thread.deletedAt !== null ||
  thread.archivedAt !== null ||
  (thread.move ?? null) !== null;

const isSessionRunning = (thread: OrchestrationThread | undefined) => {
  const status = thread?.session?.status;
  return status === "running" || status === "starting";
};

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const devices = yield* DeviceService;
    const engine = yield* OrchestrationEngineService;
    const snapshots = yield* ProjectionSnapshotQuery;

    const isThreadActive = (threadId: ThreadId): Effect.Effect<boolean> =>
      snapshots.getThreadDetailById(threadId, { includeArchived: true }).pipe(
        Effect.map((detail) => {
          if (Option.isNone(detail)) return false;
          if (isPutAway(detail.value)) return false;
          return isSessionRunning(detail.value);
        }),
        // If we cannot read the thread state, assume it may still be active.
        Effect.orElseSucceed(() => true),
      );

    yield* Stream.runForEach(engine.streamDomainEvents, (event) => {
      switch (event.type) {
        case "thread.archived":
        case "thread.move-started":
        case "thread.deleted":
          return devices.releaseThread(event.payload.threadId);
        case "thread.turn-start-requested":
        case "thread.session-set":
          // Refresh activity both when a turn starts (invalidating an in-flight idle
          // sweep) and when it ends (starting the full grace window after work stops).
          return devices.touchThreadDevices(event.payload.threadId);
        default:
          return Effect.void;
      }
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("device thread cleanup stopped", { cause })),
      Effect.forkScoped,
    );

    yield* Effect.gen(function* () {
      const { sessions } = yield* devices.state;
      const threads = new Set<ThreadId>(sessions.map((session) => session.threadId));
      for (const threadId of threads) {
        const read = yield* snapshots
          .getThreadDetailById(threadId, { includeArchived: true })
          .pipe(Effect.map(Option.getOrUndefined), Effect.result);
        // A thread whose read failed keeps its devices: never released blind.
        if (read._tag === "Failure") continue;
        if (isPutAway(read.success)) yield* devices.releaseThread(threadId);
      }
      // Sweep immediately once startup claim recovery settles (reaps stale boots after a crash).
      yield* devices.reapIdleBootedDevices(isThreadActive);
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("device claim recovery failed", { cause })),
      Effect.forkScoped,
    );

    yield* devices.reapIdleBootedDevices(isThreadActive).pipe(
      Effect.repeat(Schedule.spaced(IDLE_SWEEP_INTERVAL)),
      Effect.delay(IDLE_SWEEP_INTERVAL),
      Effect.catchCause((cause) =>
        Effect.logWarning("device idle shutdown sweep stopped", { cause }),
      ),
      Effect.forkScoped,
    );
  }),
);
