import { randomUUID } from "node:crypto";

import { CommandId, type OrchestrationThreadShell, type ThreadId } from "@threadlines/contracts";
import {
  isAutoArchiveProtectedThread,
  selectAutoArchiveCandidates,
} from "@threadlines/shared/threadAutoArchive";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  ScheduledTaskRepository,
  protectedScheduleThreads,
} from "../../scheduled/ScheduledTaskRepository.ts";
import { ScheduledTasks } from "../../scheduled/ScheduledTasks.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { threadsArchivedWith } from "../archivedWithParent.ts";
import {
  ThreadAutoArchiveSweeper,
  type ThreadAutoArchiveSweeperShape,
} from "../Services/ThreadAutoArchiveSweeper.ts";

const DEFAULT_SWEEP_INTERVAL_MS = 15 * 60 * 1_000;

export interface ThreadAutoArchiveSweeperLiveOptions {
  readonly sweepIntervalMs?: number;
}

const makeThreadAutoArchiveSweeper = (options?: ThreadAutoArchiveSweeperLiveOptions) =>
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettingsService;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const scheduledTaskRepository = yield* Effect.serviceOption(ScheduledTaskRepository);
    const scheduledTasks = yield* Effect.serviceOption(ScheduledTasks);
    const lastObservedInactiveDaysRef = yield* Ref.make<number | null>(null);
    const sweepIntervalMs = Math.max(1, options?.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
    // The interval fiber, the settings-change fiber, and `sweepNow` all reach
    // for the same candidate set. Serialize them so two sweeps can't both
    // dispatch `thread.archive` for one thread and leave the loser logging a
    // rejected-command warning.
    const sweepSemaphore = yield* Semaphore.make(1);

    const readScheduleWaitingThreadIds: Effect.Effect<ReadonlySet<ThreadId> | null> = Option.isSome(
      scheduledTaskRepository,
    )
      ? protectedScheduleThreads(scheduledTaskRepository.value).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread.auto-archive.schedule-requests-read-failed", {
              cause,
            }).pipe(Effect.as(null)),
          ),
        )
      : Option.isSome(scheduledTasks)
        ? scheduledTasks.value.waitingThreadIds
        : Effect.succeed(new Set<ThreadId>() as ReadonlySet<ThreadId>);

    const runSweep = Effect.gen(function* () {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("thread.auto-archive.settings-read-failed", { cause }).pipe(
            Effect.as(null),
          ),
        ),
      );
      if (settings === null || settings.autoArchiveInactiveThreadsDays === 0) {
        return {
          archivedCount: 0,
          inactiveDays: settings?.autoArchiveInactiveThreadsDays ?? 0,
        };
      }

      const inactiveDays = settings.autoArchiveInactiveThreadsDays;
      const snapshot = yield* projectionSnapshotQuery
        .getShellSnapshot({ includeRepositoryIdentities: false })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread.auto-archive.snapshot-query-failed", { cause }).pipe(
              Effect.as(null),
            ),
          ),
        );
      if (snapshot === null) {
        return { archivedCount: 0, inactiveDays };
      }

      const scheduleWaitingThreadIds = yield* readScheduleWaitingThreadIds;
      if (scheduleWaitingThreadIds === null) {
        return { archivedCount: 0, inactiveDays };
      }

      const nowMs = yield* Clock.currentTimeMillis;
      const decorateThread = (
        thread: OrchestrationThreadShell,
        leadThreadIds: ReadonlySet<ThreadId>,
        waitingScheduleIds: ReadonlySet<ThreadId>,
      ) => ({
        ...thread,
        ...(leadThreadIds.has(thread.id) ? { lead: true } : {}),
        ...(waitingScheduleIds.has(thread.id) ? { pendingScheduleApproval: true } : {}),
      });
      const leadThreadIds = new Set(
        snapshot.projects.flatMap((project) =>
          project.leadThreadId != null ? [project.leadThreadId] : [],
        ),
      );
      const decoratedThreads = snapshot.threads.map((thread) =>
        decorateThread(thread, leadThreadIds, scheduleWaitingThreadIds),
      );
      // Child threads: a parent whose family still has work going stays; so
      // does one whose threads still owe it answers (the shared protection).
      const liveChildParents = new Set(
        decoratedThreads
          .filter(
            (thread) =>
              thread.parentThreadId !== null &&
              thread.attachedToParent &&
              // At work, waiting on the user or set to check back (a pin is
              // not work).
              isAutoArchiveProtectedThread({ ...thread, pinnedAt: null }, nowMs) &&
              thread.archivedAt === null,
          )
          .map((thread) => thread.parentThreadId),
      );
      // A thread the user put others under holds their group together: it stays
      // until they are archived.
      const groupParents = new Set(
        decoratedThreads.flatMap((thread) =>
          thread.archivedAt === null && thread.placedUnderThreadId != null
            ? [thread.placedUnderThreadId]
            : [],
        ),
      );
      const candidates = selectAutoArchiveCandidates({
        threads: decoratedThreads,
        inactiveDays,
        nowMs,
        isExcluded: (thread) => liveChildParents.has(thread.id) || groupParents.has(thread.id),
      });
      let archivedCount = 0;

      for (const thread of candidates) {
        // Read again right before: since the snapshot it may have started
        // working or set a check-back. A child that did is the decider's to
        // keep out of the archive (childArchivePlan).
        const latest = yield* projectionSnapshotQuery.getThreadShellById(thread.id).pipe(
          Effect.map(Option.getOrNull),
          Effect.catch(() => Effect.succeed(null)),
        );
        if (latest === null) {
          continue;
        }
        const latestScheduleWaitingThreadIds = yield* readScheduleWaitingThreadIds;
        if (latestScheduleWaitingThreadIds === null) {
          continue;
        }
        let latestParent: OrchestrationThreadShell | null = null;
        if (latest.parentThreadId !== null && latest.attachedToParent) {
          const parentResult = yield* projectionSnapshotQuery
            .getThreadShellById(latest.parentThreadId)
            .pipe(Effect.result);
          if (Result.isFailure(parentResult)) {
            yield* Effect.logWarning("thread.auto-archive.parent-recheck-failed", {
              threadId: latest.id,
              parentThreadId: latest.parentThreadId,
              error: parentResult.failure,
            });
            continue;
          }
          latestParent = Option.getOrNull(parentResult.success);
        }
        const latestDecorated = decorateThread(
          latest,
          leadThreadIds,
          latestScheduleWaitingThreadIds,
        );
        const recheckThreads =
          latestParent !== null && latestParent.id !== latest.id
            ? [
                latestDecorated,
                decorateThread(latestParent, leadThreadIds, latestScheduleWaitingThreadIds),
              ]
            : [latestDecorated];
        if (
          selectAutoArchiveCandidates({
            threads: recheckThreads,
            inactiveDays,
            nowMs,
            isExcluded: (entry) => entry.id !== latest.id,
          }).length === 0
        ) {
          continue;
        }
        // `thread.archive` carries no timestamp: the decider stamps
        // `archivedAt` from its own clock when it accepts the command.
        const command = {
          type: "thread.archive" as const,
          commandId: CommandId.make(`thread-auto-archive:${thread.id}:${randomUUID()}`),
          threadId: thread.id,
        };
        // Where the event log stood before the archive, so the children it
        // took along can be read back from what it wrote.
        const cursor = yield* projectionSnapshotQuery.getSnapshotSequence().pipe(
          Effect.map(({ snapshotSequence }) => snapshotSequence),
          Effect.catch(() => Effect.succeed(null)),
        );
        const archived = yield* orchestrationEngine.dispatch(command).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread.auto-archive.dispatch-failed", {
              threadId: thread.id,
              cause,
            }).pipe(Effect.as(null)),
          ),
        );
        if (archived !== null) {
          archivedCount += 1;
          // Archiving stops what the thread had running, as it does from the
          // sidebar: its runtimes and those of the settled children the
          // archive took with it. A child it separated keeps running.
          const takenAlong =
            cursor === null
              ? []
              : yield* threadsArchivedWith(orchestrationEngine, {
                  commandId: command.commandId,
                  threadId: thread.id,
                  fromSequenceExclusive: cursor,
                  throughSequence: archived.sequence,
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("thread.auto-archive.archived-children-read-failed", {
                      threadId: thread.id,
                      cause,
                    }).pipe(Effect.as([])),
                  ),
                );
          const family = [thread.id, ...takenAlong];
          for (const threadId of family) {
            yield* orchestrationEngine
              .dispatch({
                type: "thread.session.stop",
                // Cleanup: the sweeper's stop leaves no Stop hold.
                cause: "cleanup",
                commandId: CommandId.make(`thread-auto-archive-stop:${threadId}:${randomUUID()}`),
                threadId,
                createdAt: new Date(nowMs).toISOString(),
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("thread.auto-archive.session-stop-failed", { threadId, cause }),
                ),
              );
          }
        }
      }

      if (archivedCount > 0) {
        yield* Effect.logInfo("thread.auto-archive.sweep-complete", {
          archivedCount,
          inactiveDays,
        });
      }

      return { archivedCount, inactiveDays };
    });

    const sweep = sweepSemaphore.withPermits(1)(runSweep);

    const sweepNow: ThreadAutoArchiveSweeperShape["sweepNow"] = () =>
      sweep.pipe(Effect.map(({ archivedCount }) => archivedCount));

    const start: ThreadAutoArchiveSweeperShape["start"] = () =>
      Effect.gen(function* () {
        const initialSettings = yield* serverSettings.getSettings.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread.auto-archive.settings-read-failed", { cause }).pipe(
              Effect.as(null),
            ),
          ),
        );
        if (initialSettings !== null) {
          yield* Ref.set(
            lastObservedInactiveDaysRef,
            initialSettings.autoArchiveInactiveThreadsDays,
          );
        }

        yield* Effect.forkScoped(
          sweep.pipe(Effect.repeat(Schedule.spaced(Duration.millis(sweepIntervalMs)))),
        );
        yield* Effect.forkScoped(
          Stream.runForEach(serverSettings.streamChanges, (settings) =>
            Effect.gen(function* () {
              const changed = yield* Ref.modify(lastObservedInactiveDaysRef, (previous) => [
                previous !== settings.autoArchiveInactiveThreadsDays,
                settings.autoArchiveInactiveThreadsDays,
              ]);
              if (changed) {
                yield* sweep;
              }
            }),
          ),
        );

        yield* Effect.logInfo("thread.auto-archive.started", {
          sweepIntervalMs,
        });
      });

    return {
      start,
      sweepNow,
    } satisfies ThreadAutoArchiveSweeperShape;
  });

export const makeThreadAutoArchiveSweeperLive = (options?: ThreadAutoArchiveSweeperLiveOptions) =>
  Layer.effect(ThreadAutoArchiveSweeper, makeThreadAutoArchiveSweeper(options));

export const ThreadAutoArchiveSweeperLive = makeThreadAutoArchiveSweeperLive();
