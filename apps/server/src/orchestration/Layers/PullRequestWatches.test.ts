import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
  type OrchestrationCommand,
  type PullRequestCheck,
  type RuntimeMode,
} from "@threadlines/contracts";
import { messageAuthor, agentAuthor } from "@threadlines/shared/messageAuthor";
import { isUserWrittenMessage } from "@threadlines/shared/roomAgentRequests";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { ServerConfig } from "../../config.ts";
import { makePullRequestWatchHandler } from "../../mcp/pullRequestWatchTools.ts";
import { roomToolsFor } from "../../mcp/roomToolAccess.ts";
import { makeThreadActionGate } from "../../moves/ThreadActionGate.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolver } from "../../project/Services/RepositoryIdentityResolver.ts";
import type { ObservedPullRequestDetail } from "../../pullRequest/PullRequestService.ts";
import { pullRequestWatchStore } from "../pullRequestWatchStore.ts";
import { observePullRequest, WATCH_DURATION_MS } from "../pullRequestWatch.ts";
import { OrchestrationLayerLive } from "../runtimeLayer.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { makePullRequestWatches } from "./PullRequestWatches.ts";

const projectId = ProjectId.make("widgets");
const threadId = ThreadId.make("thread");
const participant = ThreadParticipantId.make("8bbe334b-d499-4e1e-b061-1ea250fb30c0");
const turnId = TurnId.make("working");
const headSha = "a".repeat(40);
const createdAt = "2026-01-01T00:00:00.000Z";
const now = Date.parse(createdAt) + 90_000;
const known = { rulesKnown: true, queueKnown: true, queueExitId: null };
const check: PullRequestCheck = {
  name: "Untrusted check name",
  description: null,
  url: null,
  status: "success",
};
const result: ObservedPullRequestDetail = {
  provider: "github",
  projectId,
  projectTitle: "Widgets",
  workspaceRoot: "/test",
  repository: "acme/widgets",
  number: 42,
  title: "Untrusted title",
  body: "Untrusted body",
  url: "https://github.com/acme/widgets/pull/42",
  author: null,
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  headBranch: "Untrusted branch",
  headSha,
  baseBranch: "main",
  createdAt,
  updatedAt: createdAt,
  mergedAt: null,
  closedAt: null,
  autoMergeEnabled: false,
  viewerIsAuthor: false,
  reviewers: [],
  labels: [],
  checks: [check],
  checksState: "success",
  viewer: { canWrite: false, canReview: false, canManage: false },
  mergeMethods: [],
  capabilities: {
    diff: true,
    comment: false,
    actions: [],
    mergeMethods: [],
    updateMethods: [],
    reactions: false,
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { pullRequest: false, comment: false },
  },
  baseComparison: "up-to-date",
  behindBy: 0,
  isStacked: false,
  defaultBranch: "main",
  gitHubObservation: known,
};

const withDb = (dbPath?: string) =>
  OrchestrationLayerLive.pipe(
    Layer.provide(
      Layer.succeed(RepositoryIdentityResolver, {
        resolve: () =>
          Effect.succeed({
            canonicalKey: "github|acme/widgets",
            displayName: "acme/widgets",
            provider: "github",
            owner: "acme",
            name: "widgets",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/acme/widgets.git",
            },
          }),
      }),
    ),
    Layer.provideMerge(
      dbPath
        ? makeSqlitePersistenceLive(dbPath, { backgroundWalCheckpoint: false })
        : SqlitePersistenceMemory,
    ),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "pr-watch-" })),
    Layer.provide(NodeServices.layer),
  );

const layer = withDb();

function setup(
  participantId: ThreadParticipantId | null = null,
  runtimeMode: RuntimeMode = "full-access",
) {
  return Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const engine = yield* OrchestrationEngineService;
    const snapshots = yield* ProjectionSnapshotQuery;
    const sql = yield* SqlClient.SqlClient;
    const store = pullRequestWatchStore(sql);
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" };
    let next = 0;
    const id = () => CommandId.make("command-" + ++next);
    const modes = { runtimeMode, interactionMode: "default" } as const;
    yield* engine.dispatch({
      type: "project.create",
      projectId,
      commandId: id(),
      title: "Widgets",
      defaultModelSelection: modelSelection,
      workspaceRoot: "/test",
      createdAt,
    });
    yield* engine.dispatch({
      type: "thread.create",
      threadId,
      commandId: id(),
      projectId,
      title: "Watch",
      modelSelection,
      ...modes,
      branch: null,
      worktreePath: null,
      createdAt,
    });
    if (participantId !== null)
      yield* engine.dispatch({
        type: "thread.participant.add",
        threadId,
        commandId: id(),
        participant: { id: participantId, handle: "Reviewer", modelSelection },
        createdAt,
      });
    const messageId = MessageId.make("request");
    yield* engine.dispatch({
      type: "thread.turn.start",
      commandId: id(),
      threadId,
      participantId,
      ...modes,
      message: { messageId, role: "user", text: "Watch this PR.", attachments: [] },
      composer: "typed",
      createdAt,
    });
    const session = {
      threadId,
      participantId,
      providerName: "codex",
      providerInstanceId: modelSelection.instanceId,
      providerSessionId: "original",
      runtimeMode,
      lastError: null,
      updatedAt: createdAt,
    };
    yield* engine.dispatch({
      type: "thread.session.set",
      threadId,
      commandId: id(),
      session: { ...session, status: "running", activeTurnId: turnId },
      turnStartedBy: { turnId, messageId },
      createdAt,
    });
    const finish = Effect.gen(function* () {
      yield* engine.dispatch({
        type: "thread.turn.complete",
        threadId,
        commandId: id(),
        turnId,
        createdAt,
        state: "completed",
        completedAt: createdAt,
      });
      yield* engine.dispatch({
        type: "thread.session.set",
        threadId,
        commandId: id(),
        session: { ...session, status: "ready", activeTurnId: null },
        createdAt,
      });
    });
    const state = snapshots.getThreadDetailById(threadId).pipe(Effect.map(Option.getOrThrow));
    let detail = result;
    let reads = 0;
    const restart = (
      dispatch = engine.dispatch,
      autoFixPending: () => Effect.Effect<boolean> = () => Effect.succeed(false),
    ) =>
      makePullRequestWatches({
        sql,
        snapshots,
        engine: { dispatch },
        gate: makeThreadActionGate(),
        autoFixPending,
        pullRequests: {
          detail: (ref) =>
            Effect.sync(() => {
              assert.deepEqual(ref, {
                projectId,
                host: "github.com",
                repository: "acme/widgets",
                number: 42,
                force: true,
              });
              reads++;
              return detail;
            }),
        },
      });
    const watcher = restart();
    const caller = { threadId, participantId, turnId };
    const watch = (until: "merge" | "checks" | "cancel") =>
      watcher.watch(caller, { number: 42, until }, Effect.succeed(true));
    const stop = () =>
      engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: id(),
        threadId,
        turnId,
        createdAt,
      });
    const access = (mode: RuntimeMode) =>
      engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: id(),
        threadId,
        runtimeMode: mode,
        createdAt,
      });
    return {
      caller,
      watcher,
      watch,
      engine,
      id,
      stop,
      store,
      snapshots,
      state,
      finish,
      access,
      restart,
      session,
      reads: () => reads,
      host: (changes: Partial<ObservedPullRequestDetail>) => {
        detail = { ...result, ...changes };
      },
      sweep: (instance = watcher) => instance.withWatches(true, Effect.succeed(0)),
    };
  });
}

it.effect(
  "resumes the caller once after a busy turn and a restart, with the user's narrower access",
  () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig;
      yield* Effect.gen(function* () {
        const h = yield* setup(participant);
        assert.equal((yield* h.watch("checks")).outcome, "watching");
        assert.equal((yield* h.watch("checks")).outcome, "watching");
        assert.equal(yield* h.sweep(), 0);
        const [claimed] = yield* h.store.list();
        assert.equal(claimed?.result, "passed");
        yield* h.finish;
        yield* h.access("approval-required");
        assert.equal(h.reads(), 3);
      }).pipe(Effect.provide(withDb(dbPath)));
      // Close both the engine and the database before trying to deliver the saved result.
      yield* Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const sql = yield* SqlClient.SqlClient;
        const snapshots = yield* ProjectionSnapshotQuery;
        const calls: OrchestrationCommand[] = [];
        const resumed = makePullRequestWatches({
          sql,
          snapshots,
          gate: makeThreadActionGate(),
          autoFixPending: () => Effect.succeed(false),
          engine: {
            dispatch: (cmd) => {
              calls.push(cmd);
              return engine.dispatch(cmd);
            },
          },
          pullRequests: {
            detail: () => Effect.succeed(result),
          },
        });
        const sweep = resumed.withWatches(true, Effect.succeed(0));
        assert.equal(yield* sweep, 1);
        assert.equal(yield* sweep, 0);
        assert.lengthOf(calls, 1);
        assert.include(calls[0], {
          type: "thread.turn.start",
          participantId: participant,
          runtimeMode: "approval-required",
        });
        const thread = Option.getOrThrow(yield* snapshots.getThreadDetailById(threadId));
        const update = thread.messages.at(-1)!;
        assert.equal(update.text, "Checks passed for PR #42 at aaaaaaa.");
        assert.equal(update.pullRequestWatch, true);
        assert.isFalse(isUserWrittenMessage(update));
        const names = { agentName: () => "Agent", threadTitle: () => undefined };
        assert.equal(messageAuthor(update, names).author, "Threadlines");
        assert.isUndefined(agentAuthor(update, names));
        assert.deepEqual(update.requestCeiling, {
          runtimeMode: "approval-required",
          interactionMode: "default",
        });
        const shell = Option.getOrThrow(yield* snapshots.getThreadShellById(threadId));
        assert.equal(shell.latestUserMessageAt, createdAt);
        assert.isFalse(thread.pullRequestAutoFix);
        assert.isNull(thread.pullRequestAutoMerge);
        assert.isEmpty(yield* pullRequestWatchStore(sql).list());
      }).pipe(Effect.provide(withDb(dbPath)));
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "pr-watch-restart-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);

it.effect("replaces a stored failure when the agent watches a rerun on the same head", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    h.host({ checksState: "failure", checks: [{ ...check, status: "failure" }] });
    yield* h.watch("checks");
    yield* h.sweep();
    assert.equal((yield* h.store.list())[0]?.result, "failed");
    h.host({ checksState: "pending", checks: [{ ...check, status: "pending" }] });
    yield* h.watch("checks");
    assert.isNull((yield* h.store.list())[0]?.result);
    yield* h.finish;
    assert.equal(yield* h.sweep(), 0);
    h.host({});
    assert.equal(yield* h.sweep(), 0);
    assert.equal(yield* h.sweep(), 1);
    assert.include((yield* h.state).messages.at(-1)!.text, "Checks passed");
  }).pipe(Effect.provide(layer)),
);

it.effect("reports a new head instead of an old pass waiting on the agent", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    yield* h.watch("checks");
    yield* h.sweep();
    yield* h.finish;
    h.host({ headSha: "b".repeat(40) });
    assert.equal(yield* h.sweep(), 1);
    assert.include((yield* h.state).messages.at(-1)!.text, "different commit");
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a confirmed result through a missed read and the watch deadline", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    h.host({ headSha: headSha.toUpperCase() });
    assert.equal(
      (yield* h.watcher.watch(
        h.caller,
        { number: 42, until: "checks", headSha },
        Effect.succeed(true),
      )).outcome,
      "watching",
    );
    yield* h.sweep();
    yield* h.finish;
    h.host({ gitHubObservation: { ...known, rulesKnown: false } });
    assert.equal(yield* h.sweep(), 0);
    assert.equal((yield* h.store.list())[0]?.result, "passed");
    yield* TestClock.setTime(now + WATCH_DURATION_MS);
    h.host({});
    assert.equal(yield* h.sweep(), 1);
    assert.include((yield* h.state).messages.at(-1)!.text, "Checks passed");
  }).pipe(Effect.provide(layer)),
);

it.effect("waits for an approval without polling a saved verdict", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    yield* h.watch("checks");
    yield* h.sweep();
    yield* h.finish;
    const approval = (kind: "approval.requested" | "approval.resolved") =>
      h.engine.dispatch({
        type: "thread.activity.append",
        commandId: h.id(),
        threadId,
        activity: {
          id: EventId.make(kind),
          tone: "approval",
          kind,
          summary: "Command approval",
          payload: { requestKind: "command", requestId: "request" },
          turnId: null,
          createdAt: new Date(now).toISOString(),
        },
        createdAt: new Date(now).toISOString(),
      });
    yield* approval("approval.requested");
    assert.equal(yield* h.sweep(), 0);
    assert.equal(h.reads(), 2);
    yield* approval("approval.resolved");
    assert.equal(yield* h.sweep(), 1);
    assert.equal(h.reads(), 3);
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses a running turn after its account picker changes", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    yield* h.engine.dispatch({
      type: "thread.meta.update",
      commandId: h.id(),
      threadId,
      modelSelection: { instanceId: ProviderInstanceId.make("second"), model: "gpt-5-codex" },
    });
    assert.equal((yield* h.watch("checks")).outcome, "refused");
    assert.equal(h.reads(), 0);
    assert.isEmpty(yield* h.store.list());
  }).pipe(Effect.provide(layer)),
);

it.effect("a Stop that races delivery cancels the turn in the dispatch transaction", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    yield* h.watch("checks");
    yield* h.finish;
    let tried = false;
    const racing = h.restart((command) => {
      tried = true;
      return h.stop().pipe(Effect.andThen(h.engine.dispatch(command)));
    });
    assert.equal(yield* h.sweep(racing), 0);
    assert.isTrue(tried);
    assert.isEmpty(yield* h.store.list());
    assert.lengthOf((yield* h.state).messages, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("does not start a later turn with increased permissions", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    yield* h.watch("checks");
    yield* h.access("approval-required");
    assert.equal((yield* h.watch("checks")).outcome, "watching");
    yield* h.finish;
    yield* h.access("full-access");
    assert.equal(yield* h.sweep(), 0);
    assert.isEmpty(yield* h.store.list());
    assert.lengthOf((yield* h.state).messages, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a provider session replaced during dispatch cannot receive the old session's result",
  () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.watch("checks");
      yield* h.finish;
      let replaced = false;
      const racing = h.restart((command) =>
        Effect.gen(function* () {
          yield* h.engine.dispatch({
            type: "thread.session.set",
            threadId,
            commandId: h.id(),
            session: {
              ...h.session,
              status: "ready",
              activeTurnId: null,
              providerSessionId: "another",
            },
            createdAt,
          });
          replaced = true;
          return yield* h.engine.dispatch(command);
        }),
      );
      assert.equal(yield* h.sweep(racing), 0);
      assert.isTrue(replaced);
      assert.equal(yield* h.sweep(), 0);
      assert.isEmpty(yield* h.store.list());
      assert.lengthOf((yield* h.state).messages, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect("an auto-fix turn that reports the same failure consumes the watch once", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    yield* h.engine.dispatch({
      type: "thread.pull-request-automation.set",
      threadId,
      commandId: h.id(),
      autoFix: true,
      pullRequestNumber: 42,
      pullRequestUrl: result.url,
    });
    h.host({ checksState: "failure", checks: [{ ...check, status: "failure", required: true }] });
    yield* h.watch("checks");
    yield* h.finish;
    // Auto-fix can't start while another thread has its checkout. No
    // independent watch turn should race that deferred fix.
    assert.equal(yield* h.sweep(h.restart(h.engine.dispatch, () => Effect.succeed(true))), 0);
    assert.equal((yield* h.store.list())[0]?.result, "failed");
    const fixing = h.restart(h.engine.dispatch, () =>
      h.engine
        .dispatch({
          type: "thread.turn.start",
          commandId: h.id(),
          threadId,
          message: {
            messageId: MessageId.make("auto-fix"),
            role: "user",
            text: "Fix the failing check.",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt,
          pullRequestFailure: {
            number: 42,
            headSha,
            checks: true,
            required: true,
            queueExitId: null,
          },
        })
        .pipe(Effect.as(true), Effect.orDie),
    );
    yield* h.sweep(fixing);
    assert.isEmpty(yield* h.store.list());
    assert.equal(yield* h.sweep(h.restart()), 0);
    assert.deepEqual(
      (yield* h.state).messages.map((m) => m.id),
      ["request", "auto-fix"],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses a watch if its credential expires during the GitHub read", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    let live = true;
    const answer = yield* h.watcher.watch(
      h.caller,
      { number: 42, until: "merge" },
      Effect.sync(() => {
        const wasLive = live;
        live = false;
        return wasLive;
      }),
    );
    assert.equal(answer.outcome, "refused");
    assert.equal(h.reads(), 1);
    assert.isEmpty(yield* h.store.list());
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "keeps a merge watch through passing checks, optional failures and the queue, then reports the merge",
  () =>
    Effect.gen(function* () {
      const h = yield* setup();
      h.host({ gitHubObservation: { ...known, queueExitId: "old" } });
      yield* h.watch("merge");
      yield* h.finish;
      assert.equal(yield* h.sweep(), 0);
      h.host({ checksState: "failure", checks: [{ ...check, status: "failure" }] });
      assert.equal(yield* h.sweep(), 0);
      assert.equal(yield* h.sweep(), 0);
      h.host({ mergeQueue: { position: 1 } });
      assert.equal(yield* h.sweep(), 0);
      h.host({ state: "merged" });
      assert.equal(yield* h.sweep(), 1);
      assert.include((yield* h.state).messages.at(-1)?.text ?? "", "merged PR #42");
    }).pipe(Effect.provide(layer)),
);

it.effect("shares fresh reads with automation but ignores reads that predate the watch", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    yield* h.watch("merge");
    yield* h.finish;
    const sweepWith = (observedAt: string) =>
      h.watcher.withWatches(
        true,
        Effect.sync(() => {
          h.watcher.remember(result, { ...result, observedAt, state: "merged" });
          return 0;
        }),
      );
    assert.equal(yield* sweepWith(createdAt), 0);
    assert.equal(h.reads(), 2);
    assert.equal(yield* sweepWith(new Date(now).toISOString()), 1);
    assert.equal(h.reads(), 2);
  }).pipe(Effect.provide(layer)),
);

it.effect("distinguishes manual and failed queue exits from stale or incomplete queue reads", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    h.host({ gitHubObservation: { ...known, rulesKnown: false } });
    assert.equal((yield* h.watch("checks")).outcome, "refused");
    assert.equal((yield* h.watch("merge")).outcome, "refused");
    h.host({ gitHubObservation: { ...known, queueKnown: false } });
    assert.equal((yield* h.watch("merge")).outcome, "refused");
    h.host({ gitHubObservation: { ...known, queueExitId: "old" } });
    yield* h.watch("merge");
    const [watch] = yield* h.store.list();
    assert.equal(
      observePullRequest(watch!, { ...result, headSha: "b".repeat(40), state: "merged" }, now)
        .result,
      "mergedAfterPush",
    );
    const queueExit = { ...result, gitHubObservation: { ...known, queueExitId: "new" } };
    assert.equal(
      observePullRequest(
        watch!,
        { ...queueExit, gitHubObservation: { ...known, queueKnown: false } },
        now,
      ).result,
      null,
    );
    assert.equal(observePullRequest(watch!, queueExit, now).result, "removed");
    assert.equal(
      observePullRequest(
        watch!,
        {
          ...queueExit,
          mergeQueue: {
            position: null,
            removal: { id: "new", removedAt: createdAt, failedChecks: [] },
          },
        },
        now,
      ).result,
      "queueFailed",
    );
    const failed = {
      ...result,
      checks: [{ ...check, status: "failure" as const, required: true }],
    };
    assert.equal(
      observePullRequest(observePullRequest(watch!, failed, now), failed, now + 20_000).result,
      "failed",
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("requires known rules, settled checks and a matching head before reporting a pass", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    yield* h.watch("checks");
    const [w] = yield* h.store.list();
    for (const read of [
      { ...result, checks: [] },
      { ...result, checks: [{ ...check, status: "skipped" as const }] },
      { ...result, checks: [check, { ...check, expected: true, status: "pending" as const }] },
      { ...result, updatedAt: new Date(now).toISOString() },
      { ...result, gitHubObservation: { ...known, rulesKnown: false } },
      { ...result, url: "https://github.com/other/widgets/pull/42" },
      null,
    ])
      assert.isNull(observePullRequest(w!, read, now).result);
    assert.equal(
      observePullRequest(w!, { ...result, headSha: "b".repeat(40) }, now).result,
      "changed",
    );
    assert.equal(observePullRequest(w!, null, now + WATCH_DURATION_MS).result, "expired");
    assert.equal((yield* h.watch("cancel")).outcome, "cancelled");
    assert.isEmpty(yield* h.store.list());
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses shared, scheduled, side and expired credentials before reading the PR", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    const scope = {
      threadId,
      sessionKey: threadId,
      participantId: null,
      generation: 1,
      agentId: "owner",
      roomTools: new Set(roomToolsFor(undefined)),
      browser: false,
      commands: false,
      device: false,
      pages: false,
      computer: false,
    };
    const tool = makePullRequestWatchHandler({
      watcher: h.watcher,
      readThread: () => h.state.pipe(Effect.orDie),
      isLive: (s) => Effect.succeed(s.generation === 1),
    });
    const input = { number: 42, until: "checks" } as const;
    for (const bad of [
      { ...scope, generation: 2 },
      { ...scope, toolDirectory: "shared" },
      { ...scope, roomTools: new Set(roomToolsFor(undefined, { scheduledRun: true })) },
      { ...scope, roomTools: new Set(roomToolsFor("review")) },
    ]) {
      assert.equal((yield* tool(bad, input)).outcome, "refused");
    }
    assert.equal(h.reads(), 0);
    assert.equal((yield* tool(scope, { ...input, headSha: "b".repeat(40) })).outcome, "refused");
    h.host({ url: "https://github.com/other/widgets/pull/42" });
    assert.equal((yield* tool(scope, input)).outcome, "refused");
    assert.isEmpty(yield* h.store.list());
    h.host({});
    assert.equal((yield* tool(scope, input)).outcome, "watching");
  }).pipe(Effect.provide(layer)),
);
