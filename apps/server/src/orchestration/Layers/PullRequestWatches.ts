import { randomUUID } from "node:crypto";
import {
  CommandId,
  MessageId,
  type ProjectId,
  type PullRequestRef,
  type ThreadId,
} from "@threadlines/contracts";
import { saferRuntimeMode } from "@threadlines/shared/runtimeMode";
import { changeRequestRepositoryName, repositoryHostOf } from "@threadlines/shared/sourceControl";
import { unansweredThreadActionRequest } from "@threadlines/shared/threadActionRequest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ThreadActionGateShape } from "../../moves/ThreadActionGate.ts";
import type {
  ObservedPullRequestDetail,
  PullRequestServiceShape,
} from "../../pullRequest/PullRequestService.ts";
import { currentAgentModel } from "../messageAgentModels.ts";
import {
  matchesWatchTarget,
  needsWatchRecheck,
  observePullRequest,
  type PullRequestWatch,
  type PullRequestWatchResult,
  type WatchCaller,
  watchMessage,
  WATCH_DURATION_MS,
} from "../pullRequestWatch.ts";
import {
  canWatchPullRequest,
  pullRequestWatchBusy,
  stillOwnsWatch,
} from "../pullRequestWatchGuard.ts";
import { pullRequestWatchStore } from "../pullRequestWatchStore.ts";
import type { OrchestrationEngineShape } from "../Services/OrchestrationEngine.ts";
import type {
  ProjectionSnapshotQueryShape,
  ProjectionThreadState,
} from "../Services/ProjectionSnapshotQuery.ts";
import type { PullRequestAutomationWatcherShape } from "../Services/PullRequestAutomationWatcher.ts";
import { readThreadState } from "../threadState.ts";

const refuse = (detail: string): PullRequestWatchResult => ({ outcome: "refused", detail });
const unavailable = refuse(
  "Only the agent working in a local, independent project thread can watch a pull request.",
);
const MAX_WATCHES = 8;

function ownsTurn(
  thread: ProjectionThreadState | undefined,
  caller: WatchCaller,
): thread is ProjectionThreadState {
  return (
    thread !== undefined &&
    canWatchPullRequest(thread, caller.participantId) &&
    thread.session?.activeTurnId === caller.turnId &&
    (thread.session.providerInstanceId === undefined ||
      thread.session.providerInstanceId ===
        currentAgentModel(thread, caller.participantId).instanceId) &&
    thread.session.stopRequestedTurnId !== caller.turnId &&
    (thread.session.participantId ?? null) === caller.participantId
  );
}

function readKey(ref: PullRequestRef) {
  return [ref.projectId, ref.host ?? "github.com", ref.repository.toLowerCase(), ref.number].join(
    "\n",
  );
}

export function makePullRequestWatches(deps: {
  readonly sql: SqlClient.SqlClient;
  readonly snapshots: ProjectionSnapshotQueryShape;
  readonly engine: Pick<OrchestrationEngineShape, "dispatch">;
  readonly pullRequests: Pick<PullRequestServiceShape, "detail">;
  readonly gate: ThreadActionGateShape;
  readonly autoFixPending: (
    threadId: ThreadId,
    detail: ObservedPullRequestDetail,
    failure: "failed" | "queueFailed",
  ) => Effect.Effect<boolean>;
}) {
  const { sql, snapshots, gate } = deps;
  const store = pullRequestWatchStore(sql);
  const state = (id: ThreadId) =>
    readThreadState(snapshots, id).pipe(Effect.map(Option.getOrUndefined));
  const project = (projectId: ProjectId) =>
    Effect.gen(function* () {
      const entry = Option.getOrUndefined(yield* snapshots.getProjectShellById(projectId));
      const identity = entry?.repositoryIdentity;
      if (entry?.kind !== "workspace" || identity?.provider !== "github") return null;
      const repository = changeRequestRepositoryName(identity);
      return repository
        ? { projectId, host: repositoryHostOf(identity) ?? "github.com", repository }
        : null;
    });
  const read = ({ number, projectId, host, repository }: PullRequestRef) =>
    deps.pullRequests
      .detail({ number, projectId, repository, ...(host ? { host } : {}), force: true })
      .pipe(
        Effect.timeout("12 seconds"),
        Effect.orElseSucceed(() => null),
      );

  const watch: PullRequestAutomationWatcherShape["watch"] = (caller, input, isLive) =>
    Effect.gen(function* () {
      const { threadId, participantId } = caller;
      const thread = yield* state(threadId);
      if (!ownsTurn(thread, caller) || !(yield* isLive)) return unavailable;
      if (input.until === "cancel") {
        yield* store.cancel(threadId, participantId, input.number);
        return { outcome: "cancelled" as const, detail: `Stopped watching PR #${input.number}.` };
      }
      const repo = yield* project(thread.projectId);
      if (!repo) return refuse("This project needs a GitHub repository.");
      const target = { ...repo, number: input.number };
      const detail = yield* read(target);
      if (!detail || !matchesWatchTarget(target, detail))
        return refuse(
          "GitHub could not confirm this pull request and its head commit. No watch started.",
        );
      if (input.headSha && input.headSha.toLowerCase() !== detail.headSha.toLowerCase()) {
        return refuse(
          "GitHub shows a different head commit. Make sure the push finished, then try again in a few seconds.",
        );
      }
      if (
        input.until === "merge" &&
        detail.state === "open" &&
        !detail.gitHubObservation?.queueKnown
      ) {
        return refuse("GitHub could not confirm the merge queue. No watch started.");
      }
      if (detail.state === "open" && !detail.gitHubObservation?.rulesKnown) {
        return refuse("GitHub could not confirm which checks are required. No watch started.");
      }
      const { until } = input;
      const now = yield* Clock.currentTimeMillis;
      const record = observePullRequest(
        {
          ...target,
          threadId,
          participantId,
          until,
          id: randomUUID(),
          epoch: thread.agentRequests.chainEpoch,
          ceiling: {
            runtimeMode: saferRuntimeMode(
              thread.runtimeMode,
              thread.session?.runtimeMode ?? thread.runtimeMode,
            ),
            interactionMode: thread.interactionMode,
          },
          instanceId:
            thread.session?.providerInstanceId ??
            currentAgentModel(thread, participantId).instanceId,
          providerSessionId: thread.session?.providerSessionId ?? null,
          providerThreadId: thread.session?.providerThreadId ?? null,
          headSha: detail.headSha.toLowerCase(),
          armedAt: now,
          previousExitId: detail.gitHubObservation?.queueExitId ?? null,
          confirming: null,
          result: null,
        },
        detail,
        now,
      );
      // A Stop, move or session replacement can arrive during the network read.
      return yield* gate.withThread(
        threadId,
        sql.withTransaction(
          Effect.gen(function* () {
            const latest = yield* state(threadId);
            if (!ownsTurn(latest, caller) || !stillOwnsWatch(latest, record) || !(yield* isLive))
              return unavailable;
            if (record.result) {
              yield* store.cancel(threadId, participantId, record.number);
              return { outcome: "finished" as const, detail: watchMessage(record, record.result) };
            }
            const active = yield* store.list(threadId);
            const prior = active.find(
              (w) => w.participantId === participantId && w.number === input.number,
            );
            if (!prior && active.length >= MAX_WATCHES)
              return refuse(
                `This thread already has ${MAX_WATCHES} watches. Cancel one with until="cancel" first.`,
              );
            // Re-arming replaces this agent's watch, including its deadline,
            // access ceiling and any result from a previous run of the same SHA.
            yield* store.put(record);
            return {
              outcome: "watching" as const,
              detail: `Watching PR #${input.number} at ${record.headSha} for up to 24 hours. Continue working or end this turn. Threadlines will send you the result when you are free. Stop, an account change or an access increase cancels the watch.${until === "checks" && detail.checks.every((c) => c.status === "skipped") ? " A pass requires at least one successful check. None have passed yet." : ""}`,
            };
          }),
        ),
      );
    }).pipe(
      Effect.orElseSucceed(() => refuse("Could not save the pull request watch. Try again.")),
    );

  // Don't refresh an already confirmed result on every tick while a user card is open.
  const readyShell = (thread: ProjectionThreadState) =>
    Effect.gen(function* () {
      if (pullRequestWatchBusy(thread)) return;
      const shell = Option.getOrUndefined(yield* snapshots.getThreadShellById(thread.id));
      if (
        !shell ||
        shell.latestTurn?.state === "running" ||
        shell.session?.activeTurnId != null ||
        shell.session?.status === "starting" ||
        shell.session?.status === "running" ||
        shell.hasPendingApprovals ||
        shell.hasPendingUserInput ||
        shell.hasActionableProposedPlan
      )
        return;
      const turnId = thread.latestTurn?.turnId;
      if (
        turnId &&
        (yield* store.hasReview(thread.id, turnId)) &&
        unansweredThreadActionRequest(
          yield* snapshots.getTurnActivities({ threadId: thread.id, turnId }),
          turnId,
        )
      )
        return;
      return shell;
    });

  const deliver = (watch: PullRequestWatch, text: string) =>
    gate.withThread(
      watch.threadId,
      Effect.gen(function* () {
        const thread = yield* state(watch.threadId);
        if (!thread || !stillOwnsWatch(thread, watch)) {
          yield* store.remove(watch.id);
          return 0;
        }
        if (pullRequestWatchBusy(thread)) return 0;
        const now = yield* Clock.currentTimeMillis;
        // Invariant rejections leave receipts. New attempts may retry after a race.
        // The engine consumes the watch and starts its turn in one transaction.
        yield* deps.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`server:pr-watch:${watch.id}:${now}`),
          threadId: thread.id,
          participantId: watch.participantId,
          pullRequestWatchId: watch.id,
          message: { messageId: MessageId.make(watch.id), role: "user", text, attachments: [] },
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          requestCeiling: {
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
          },
          createdAt: new Date(now).toISOString(),
        });
        return 1;
      }),
    );

  // Reuse fresh reads from the same automation sweep. Never reuse a cached PR
  // page or a read from the previous sweep to confirm a check result.
  let reads: Map<string, ObservedPullRequestDetail> | undefined;
  const sweep = (full: boolean) =>
    Effect.gen(function* () {
      const watches = yield* store.list();
      if (watches.length === 0) return 0;
      const now = yield* Clock.currentTimeMillis;
      // Share each project lookup and each network read, including failed reads.
      // Bound concurrency so an unreachable host doesn't stall unrelated watches.
      const projects = new Map<ProjectId, ReturnType<typeof project>>();
      const details = new Map<string, ReturnType<typeof read>>();
      for (const watch of watches) {
        if (!projects.has(watch.projectId))
          projects.set(watch.projectId, yield* Effect.cached(project(watch.projectId)));
        const key = readKey(watch);
        if (!details.has(key)) details.set(key, yield* Effect.cached(read(watch)));
      }
      const results = yield* Effect.forEach(
        watches,
        (watch) =>
          Effect.gen(function* () {
            const age = now - watch.armedAt;
            // Check long waits on the regular two-minute sweep.
            if (!full && age > 30 * 60_000 && !watch.result) return 0;
            const thread = yield* state(watch.threadId);
            if (!thread || !stillOwnsWatch(thread, watch) || age >= WATCH_DURATION_MS * 2) {
              yield* store.remove(watch.id);
              return 0;
            }
            const repo = yield* projects.get(watch.projectId)!;
            if (!repo) return 0; // A temporarily unavailable checkout can recover.
            if (
              repo.repository.toLowerCase() !== watch.repository.toLowerCase() ||
              repo.host !== watch.host
            ) {
              yield* store.remove(watch.id);
              return 0;
            }
            const saved = watch.result;
            const ready = saved ? yield* readyShell(thread) : undefined;
            if (saved && !ready) return 0;
            // A new push or rerun can overtake a result while its agent is busy.
            // Recheck live verdicts even when delivery outlasts the 24-hour watch.
            const recheck = needsWatchRecheck(watch);
            const key = readKey(watch);
            const shared = reads?.get(key);
            const detail =
              !recheck && (saved || age >= WATCH_DURATION_MS)
                ? null
                : shared?.observedAt && Date.parse(shared.observedAt) >= watch.armedAt
                  ? shared
                  : yield* details.get(key)!;
            if (recheck) {
              if (!detail || !matchesWatchTarget(watch, detail)) return 0;
              // Missing rules or queue data say nothing about the saved result.
              if (
                detail.state === "open" &&
                detail.headSha.toLowerCase() === watch.headSha &&
                (!detail.gitHubObservation?.rulesKnown ||
                  (watch.until === "merge" && !detail.gitHubObservation.queueKnown))
              )
                return 0;
            }
            const next = observePullRequest(watch, detail, now);
            if (next.result !== saved || next.confirming !== watch.confirming)
              yield* store.update(next);
            if (!next.result) return 0;
            const shell = ready ?? (yield* readyShell(thread));
            if (!shell) return 0;
            if (
              detail &&
              watch.participantId === null &&
              (next.result === "failed" || next.result === "queueFailed")
            ) {
              if (
                shell.pullRequestAutoFix ||
                shell.linkedPullRequests.some((pr) => pr.number === watch.number && pr.autoFix)
              ) {
                if (yield* deps.autoFixPending(watch.threadId, detail, next.result)) return 0;
              }
            }
            return yield* deliver(next, watchMessage(next, next.result));
          }).pipe(
            Effect.catchCause(() =>
              Effect.logWarning("pull-request.watch.retry", {
                threadId: watch.threadId,
                number: watch.number,
              }).pipe(Effect.as(0)),
            ),
          ),
        { concurrency: 3 },
      );
      return results.reduce<number>((total, count) => total + count, 0);
    }).pipe(
      Effect.catchCause(() =>
        Effect.logWarning("pull-request.watch.sweep-failed").pipe(Effect.as(0)),
      ),
    );

  return {
    watch,
    remember: (ref: PullRequestRef, detail: ObservedPullRequestDetail) =>
      reads?.set(readKey(ref), detail),
    withWatches: (full: boolean, automation: Effect.Effect<number>) =>
      Effect.gen(function* () {
        reads = new Map();
        const started = yield* automation;
        return started + (yield* sweep(full));
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            reads = undefined;
          }),
        ),
      ),
  };
}
