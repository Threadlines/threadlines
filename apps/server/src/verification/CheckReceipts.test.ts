import {
  type CheckReceipt,
  EventId,
  type OrchestrationEvent,
  type OrchestrationVerificationRun,
  ProjectId,
  type PullRequestComment,
  PullRequestServiceError,
  ThreadId,
  TurnId,
  VerificationRunId,
} from "@threadlines/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { ProjectionThreadRepository } from "../persistence/Services/ProjectionThreads.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import * as PullRequestObservations from "../pullRequest/PullRequestObservations.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { CheckReceipts, CheckReceiptsLive } from "./CheckReceipts.ts";
import { CodeSnapshots } from "./CodeSnapshots.ts";
import { PullRequestReceiptRepositoryLive } from "./PullRequestReceiptRepository.ts";

const NOW = "2026-12-22T10:00:00.000Z";
const THREAD = ThreadId.make("thread-1");
const OTHER_THREAD = ThreadId.make("thread-2");
const PROJECT = ProjectId.make("project-1");
const TURN = TurnId.make("turn-1");
const URL = "https://github.com/acme/app/pull/12";

/** Commits by name: `a-commit` holds `a-tree`. */
const commit = (name: string) => `${name}-commit`;
const tree = (name: string) => `${name}-tree`;

function makeRun(
  id: string,
  code: string,
  overrides: Partial<OrchestrationVerificationRun> = {},
): OrchestrationVerificationRun {
  return {
    runId: VerificationRunId.make(id),
    turnId: TURN,
    rootTurnId: TURN,
    scriptId: "test",
    scriptName: "Test",
    command: "pnpm test",
    trigger: "auto",
    status: "passed",
    attempt: 0,
    maxRetries: 2,
    startedAt: NOW,
    finishedAt: NOW,
    durationMs: 1000,
    exitCode: 0,
    timedOut: false,
    cwd: "/repo",
    code: { tree: tree(code), headCommit: null },
    ...overrides,
  };
}

/** A pull request on a host, and the thread and files on this computer. */
const makeWorld = () => ({
  files: tree("a") as string | null,
  /** The commit pushed from here. */
  pushed: null as string | null,
  /** Commits this computer has. Others can't be compared. */
  unknownCommits: new Set<string>(),
  head: commit("a"),
  state: "open" as "open" | "merged",
  comments: [] as Array<PullRequestComment>,
  provider: "github" as "github" | "gitlab" | "bitbucket",
  host: "github.com",
  /** False on a host that doesn't say who is signed in, or where a new comment is. */
  viewerKnown: true,
  /** Set to make the host show no comments, and say there are more. */
  commentsCutShort: false,
  /** Set to make the host refuse comment writes. */
  refusal: null as string | null,
  /** Runs right after a comment is stored, before the caller hears of it. */
  crashAfterComment: false,
  hostReads: 0,
  /** Runs while the host answers a read of the comments. */
  duringRead: () => {},
  writes: [] as Array<"add" | "edit">,
  turnRunning: false,
  threads: new Map(
    [THREAD, OTHER_THREAD].map((threadId) => [
      threadId,
      {
        threadId,
        projectId: PROJECT,
        branch: "feature",
        worktreePath: null,
        latestTurnId: TURN,
        archivedAt: null as string | null,
        deletedAt: null as string | null,
        linkedPullRequests: [],
        verification: { paused: false, runs: [makeRun("run-a", "a")] },
      },
    ]),
  ),
});
type World = ReturnType<typeof makeWorld>;

const urlOf = (world: World) =>
  world.host === "github.com" ? URL : `https://${world.host}/acme/app/pulls/12`;

const refused = (detail: string) => new PullRequestServiceError({ operation: "test", detail });

const environment = (world: World) =>
  Effect.gen(function* () {
    const events = yield* PubSub.unbounded<OrchestrationEvent>();
    const host = Layer.effect(
      PullRequestService,
      Effect.gen(function* () {
        const observations = yield* PullRequestObservations.PullRequestObservations;
        const read = Effect.sync(() => {
          world.hostReads += 1;
          return { headSha: world.head, state: world.state };
        });
        return yield* PullRequestService.pipe(
          Effect.provide(
            Layer.mock(PullRequestService)({
              detail: () =>
                observations
                  .observe(read, ({ headSha, state }) => [
                    {
                      provider: world.provider,
                      host: world.host,
                      repository: "acme/app",
                      number: 12,
                      title: "Feature",
                      url: urlOf(world),
                      headBranch: "feature",
                      state,
                      checks: { headSha, state: null },
                    },
                  ])
                  .pipe(Effect.map(({ result }) => result as never)),
              activity: () =>
                Effect.sync(() => {
                  world.duringRead();
                  const comments = world.comments.map((comment) => ({
                    ...comment,
                    viewerIsAuthor: world.viewerKnown && comment.viewerIsAuthor,
                  }));
                  return {
                    comments: world.commentsCutShort ? [] : comments,
                    truncated: world.commentsCutShort,
                    viewerKnown: world.viewerKnown,
                    reviewThreads: [],
                    commits: [],
                  } as never;
                }),
              comment: ({ body }) =>
                Effect.suspend(() => {
                  if (world.refusal !== null) return Effect.fail(refused(world.refusal));
                  world.writes.push("add");
                  const id = `comment-${world.writes.length}`;
                  world.comments.push(makeComment(id, body));
                  return world.crashAfterComment
                    ? Effect.fail(refused("The connection dropped."))
                    : Effect.succeed({ url: world.viewerKnown ? `${URL}#${id}` : null });
                }),
              updateComment: ({ commentId, body }) =>
                Effect.suspend(() => {
                  if (world.refusal !== null) return Effect.fail(refused(world.refusal));
                  world.writes.push("edit");
                  world.comments = world.comments.map((comment) =>
                    comment.id === commentId ? { ...comment, body } : comment,
                  );
                  return Effect.void;
                }),
            }),
          ),
        );
      }),
    );
    const layer = CheckReceiptsLive.pipe(
      Layer.provideMerge(host),
      Layer.provideMerge(PullRequestObservations.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(OrchestrationEngineService)({
            subscribeDomainEvents: Stream.fromPubSub(events).pipe(Effect.succeed),
          }),
          Layer.mock(ProjectionThreadRepository)({
            getById: ({ threadId }) =>
              Effect.sync(() => Option.fromNullishOr(world.threads.get(threadId) as never)),
          }),
          Layer.mock(ProjectionTurnRepository)({
            getByTurnId: () =>
              Effect.sync(() =>
                Option.some({ state: world.turnRunning ? "running" : "completed" } as never),
              ),
          }),
          Layer.mock(ProjectionSnapshotQuery)({
            getProjectShellById: () =>
              Effect.succeed(
                Option.some({
                  id: PROJECT,
                  kind: "workspace",
                  workspaceRoot: "/repo",
                  repositoryIdentity: { canonicalKey: `${world.host}/acme/app` },
                } as never),
              ),
          }),
          Layer.mock(CodeSnapshots)({
            capture: () =>
              Effect.sync(() =>
                world.files === null ? null : { tree: world.files, headCommit: null },
              ),
            pushedHead: () => Effect.sync(() => world.pushed),
            compareCommit: (input) =>
              Effect.sync(() =>
                world.unknownCommits.has(input.commit)
                  ? null
                  : input.commit.replace("commit", "tree") === input.tree
                    ? { kind: "same" as const }
                    : { kind: "different" as const, paths: ["local.txt"] },
              ),
          }),
        ),
      ),
    );
    return { events, layer };
  });

const makeComment = (id: string, body: string, viewerIsAuthor = true): PullRequestComment => ({
  id,
  kind: "issue-comment",
  author: null,
  body,
  createdAt: NOW,
  url: `${URL}#${id}`,
  reviewState: null,
  reactions: [],
  viewerIsAuthor,
});

/** Runs a scene against one computer: `restart` builds the service again over the same table. */
const scene = <A, E>(
  world: World,
  play: (stage: Stage) => Effect.Effect<A, E, never>,
  options: { readonly restarts?: ReadonlyArray<(stage: Stage) => Effect.Effect<void>> } = {},
) =>
  Effect.gen(function* () {
    yield* runMigrations();
    const run = <B, F>(act: (stage: Stage) => Effect.Effect<B, F, never>) =>
      Effect.gen(function* () {
        const { events, layer } = yield* environment(world);
        return yield* Effect.gen(function* () {
          const receipts = yield* CheckReceipts;
          const pullRequests = yield* PullRequestService;
          const seen: Array<CheckReceipt> = [];
          const settle = Effect.gen(function* () {
            for (let turn = 0; turn < 5; turn += 1) {
              yield* Effect.yieldNow;
              yield* receipts.drain(THREAD);
              yield* receipts.drain(OTHER_THREAD);
            }
          });
          // Lets the service start listening.
          yield* settle;
          return yield* act({
            open: receipts.subscribe(THREAD).pipe(
              Stream.runForEach((receipt) => Effect.sync(() => seen.push(receipt))),
              Effect.forkScoped,
              Effect.andThen(settle),
            ),
            now: () => seen.at(-1),
            readPullRequest: pullRequests
              .detail({} as never)
              .pipe(Effect.orDie, Effect.andThen(settle)),
            add: (runId, threadId = THREAD) =>
              receipts
                .addToPullRequest({
                  threadId,
                  runId: VerificationRunId.make(runId),
                  pullRequestUrl: urlOf(world),
                })
                .pipe(
                  Effect.as(null),
                  Effect.catch((error) => Effect.succeed(error.message)),
                  Effect.tap(() => settle),
                ),
            emit: (type, threadId = THREAD) =>
              PubSub.publish(events, {
                type,
                eventId: EventId.make("event"),
                payload: { threadId },
              } as unknown as OrchestrationEvent).pipe(Effect.andThen(settle)),
          } as Stage);
        }).pipe(Effect.provide(layer), Effect.scoped);
      });
    const result = yield* run(play);
    for (const restart of options.restarts ?? []) yield* run(restart);
    return result;
  }).pipe(
    Effect.provide(
      PullRequestReceiptRepositoryLive.pipe(Layer.provideMerge(NodeSqliteClient.layerMemory())),
    ),
  );

interface Stage {
  readonly open: Effect.Effect<void>;
  readonly now: () => CheckReceipt | undefined;
  /** The app reads the pull request for reasons of its own. */
  readonly readPullRequest: Effect.Effect<void>;
  readonly add: (runId: string, threadId?: ThreadId) => Effect.Effect<string | null>;
  readonly emit: (type: OrchestrationEvent["type"], threadId?: ThreadId) => Effect.Effect<void>;
}

/** The agent commits and pushes other code, and its checks finish with `status`. */
const checkNewCode = (
  world: World,
  name: string,
  overrides: Partial<OrchestrationVerificationRun> = {},
) => {
  world.files = tree(name);
  world.pushed = commit(name);
  world.head = commit(name);
  const { verification } = world.threads.get(THREAD)!;
  verification.runs.push(makeRun(`run-${name}`, name, overrides));
};

describe("CheckReceipts", () => {
  it.effect("says when the files or the pull request are no longer what was checked", () => {
    const world = makeWorld();
    return scene(world, ({ open, now, readPullRequest, emit }) =>
      Effect.gen(function* () {
        yield* open;
        expect(now()).toEqual({
          threadId: THREAD,
          runId: "run-a",
          code: "same",
          changed: null,
          commit: null,
          pullRequest: null,
        });

        yield* readPullRequest;
        expect(now()?.pullRequest).toMatchObject({ number: 12, match: "exact", comment: null });

        world.files = tree("edited");
        yield* emit("thread.turn-completed");
        expect(now()).toMatchObject({
          code: "changed",
          changed: { paths: ["local.txt"], count: 1 },
          pullRequest: { match: "exact" },
        });

        world.head = commit("b");
        yield* readPullRequest;
        expect(now()?.pullRequest).toMatchObject({
          match: "differs",
          differing: { paths: ["local.txt"], count: 1 },
        });

        world.files = null;
        world.unknownCommits.add(commit("c"));
        world.head = commit("c");
        yield* readPullRequest;
        yield* emit("thread.turn-completed");
        expect(now()).toMatchObject({ code: "unknown", pullRequest: { match: "unknown" } });
        expect(world.writes).toEqual([]);
      }),
    );
  });

  it.effect("adds one comment when asked, then edits it after later checks", () => {
    const world = makeWorld();
    return scene(world, ({ open, now, readPullRequest, add, emit }) =>
      Effect.gen(function* () {
        yield* open;
        yield* readPullRequest;
        expect(yield* add("run-a")).toBeNull();
        expect(world.comments.map((comment) => comment.body)).toEqual([
          expect.stringMatching(/^### Receipt: check passed\n[^]*`a-commi`/),
        ]);
        expect(now()?.pullRequest).toMatchObject({
          writing: false,
          comment: { url: `${URL}#comment-1`, runId: "run-a", outdated: false },
        });

        checkNewCode(world, "b", { status: "failed", exitCode: 1 });
        // Pushed from here, so the pull request is read again without anybody asking.
        yield* emit("thread.verification-finished");
        expect(world.comments).toHaveLength(1);
        expect(world.comments[0]?.body).toMatch(/^### Receipt: check failed\n/);
        expect(now()?.pullRequest?.comment).toMatchObject({ runId: "run-b", outdated: false });

        // Checked once more with the same outcome: nothing new to say there.
        const { verification } = world.threads.get(THREAD)!;
        verification.runs.push({ ...verification.runs.at(-1)!, runId: "run-b2" as never });
        yield* emit("thread.verification-finished");
        expect(now()?.pullRequest?.comment).toMatchObject({ runId: "run-b2" });
        yield* readPullRequest;
        expect(world.writes).toEqual(["add", "edit"]);
      }),
    );
  });

  it.effect("marks the comment out of date once the pull request moves on unchecked", () => {
    const world = makeWorld();
    return scene(world, ({ readPullRequest, add, emit }) =>
      Effect.gen(function* () {
        yield* readPullRequest;
        yield* add("run-a");

        // The agent is still at it: its checks may well cover the new commit.
        world.head = commit("b");
        world.turnRunning = true;
        yield* readPullRequest;
        expect(world.writes).toEqual(["add"]);

        world.turnRunning = false;
        yield* emit("thread.turn-completed");
        expect(world.comments[0]?.body).toMatch(
          /^### Receipt: out of date\n[^]*results are for `a-commi`/,
        );

        // Files that changed while the checks ran prove nothing about the new commit.
        checkNewCode(world, "b", {
          code: { tree: tree("b"), headCommit: null, disturbedBy: "changes" },
        });
        yield* emit("thread.verification-finished");
        expect(world.writes).toEqual(["add", "edit"]);

        checkNewCode(world, "b");
        yield* emit("thread.verification-finished");
        expect(world.comments[0]?.body).toMatch(/^### Receipt: check passed\n/);
      }),
    );
  });

  it.effect("adds nothing unless the pull request holds exactly the checked files", () => {
    const world = makeWorld();
    return scene(world, ({ readPullRequest, add }) =>
      Effect.gen(function* () {
        yield* readPullRequest;
        // Somebody pushed since the app last read it.
        world.head = commit("b");
        expect(yield* add("run-a")).toContain("don't match the pull request");
        world.head = commit("c");
        world.unknownCommits.add(commit("c"));
        expect(yield* add("run-a")).toContain("couldn't compare");
        world.head = commit("a");
        world.threads.get(THREAD)!.verification.runs = [
          makeRun("run-a", "a", { status: "failed", failureCause: "tests_changed" }),
        ];
        expect(yield* add("run-a")).toContain("can't tell which files");
        world.state = "merged";
        world.threads.get(THREAD)!.verification.runs = [makeRun("run-a", "a")];
        expect(yield* add("run-a")).toContain("no longer open");
        expect(world.writes).toEqual([]);
      }),
    );
  });

  it.effect("stops for good when the user deletes the comment or edits it", () => {
    const world = makeWorld();
    return scene(world, ({ open, now, readPullRequest, add, emit }) =>
      Effect.gen(function* () {
        yield* open;
        yield* readPullRequest;
        yield* add("run-a");
        world.comments = [];
        checkNewCode(world, "b");
        yield* emit("thread.verification-finished");
        expect(now()?.pullRequest).toMatchObject({ comment: null, problem: null });
        checkNewCode(world, "c");
        yield* emit("thread.verification-finished");
        expect(world.writes).toEqual(["add"]);

        // Asking again adds a new one.
        expect(yield* add("run-c")).toBeNull();
        expect(world.comments).toHaveLength(1);

        const [comment] = world.comments;
        world.comments = [{ ...comment!, body: `${comment!.body}\n\nThanks, all!` }];
        checkNewCode(world, "d");
        yield* emit("thread.verification-finished");
        expect(world.comments[0]?.body).toContain("Thanks, all!");
        expect(now()?.pullRequest).toMatchObject({
          comment: null,
          problem: expect.stringContaining("The receipt comment was edited"),
        });
        expect(world.writes).toEqual(["add", "add"]);

        // The edited one stays as it is, whatever is added next.
        expect(yield* add("run-d")).toBeNull();
        const [edited, added] = world.comments;
        world.comments = [edited!, { ...added!, body: added!.body.replace("Passed", "Flaky") }];
        expect(yield* add("run-d")).toBeNull();
        expect(world.comments.map(({ body }) => /Thanks, all!|Flaky/.exec(body)?.[0])).toEqual([
          "Thanks, all!",
          "Flaky",
          undefined,
        ]);
        expect(world.writes).toEqual(["add", "add", "add", "add"]);
      }),
    );
  });

  it.effect("takes over a receipt that is there, and leaves other people's alone", () => {
    const world = makeWorld();
    return scene(world, ({ readPullRequest, add, emit }) =>
      Effect.gen(function* () {
        yield* readPullRequest;
        yield* add("run-a");
        const receipt = world.comments[0]!.body;
        world.comments.unshift(makeComment("theirs", receipt, false));

        // Another thread on the same branch: the same comment, now its own.
        expect(yield* add("run-a", OTHER_THREAD)).toBeNull();
        expect(world.comments).toHaveLength(2);
        expect(world.comments[0]).toMatchObject({ id: "theirs", body: receipt });

        checkNewCode(world, "b", { status: "failed", exitCode: 1 });
        yield* emit("thread.verification-finished");
        // The first thread's results no longer count. The second has none for the new commit.
        yield* readPullRequest;
        expect(world.comments[1]?.body).toMatch(/^### Receipt: out of date/);
      }),
    );
  });

  it.effect("finds a comment again that it lost track of, instead of adding a second", () => {
    const world = makeWorld();
    world.crashAfterComment = true;
    return scene(
      world,
      ({ readPullRequest, add }) =>
        Effect.gen(function* () {
          yield* readPullRequest;
          expect(yield* add("run-a")).toBe("The connection dropped.");
          expect(world.comments).toHaveLength(1);
        }),
      {
        restarts: [
          ({ open, now, readPullRequest }) =>
            Effect.gen(function* () {
              world.crashAfterComment = false;
              yield* open;
              yield* readPullRequest;
              expect(now()?.pullRequest?.comment).toMatchObject({
                url: `${URL}#comment-1`,
                runId: "run-a",
              });
              expect(world.writes).toEqual(["add"]);
            }),
          ({ emit }) =>
            Effect.gen(function* () {
              // Kept across restarts, with nobody looking at the thread or the pull request.
              checkNewCode(world, "b");
              yield* emit("thread.verification-finished");
              expect(world.comments).toHaveLength(1);
              expect(world.comments[0]?.body).toContain("`b-commi`");
              expect(world.writes).toEqual(["add", "edit"]);
            }),
        ],
      },
    );
  });

  it.effect("forgets a comment that never arrived", () => {
    const world = makeWorld();
    return scene(world, ({ open, now, readPullRequest, add, emit }) =>
      Effect.gen(function* () {
        yield* open;
        yield* readPullRequest;
        world.refusal = "Sign in to GitHub again.";
        expect(yield* add("run-a")).toBe("Sign in to GitHub again.");
        world.refusal = null;
        checkNewCode(world, "b");
        yield* emit("thread.verification-finished");
        expect(now()?.pullRequest).toMatchObject({ comment: null, problem: null });
        expect(world.writes).toEqual([]);
      }),
    );
  });

  it.effect("never shows results for a commit that is no longer the newest", () => {
    const world = makeWorld();
    return scene(world, ({ readPullRequest, add, emit }) =>
      Effect.gen(function* () {
        yield* readPullRequest;
        yield* add("run-a");
        checkNewCode(world, "b");
        world.turnRunning = true;
        yield* readPullRequest;
        // Pushed by somebody else since the app read it.
        world.head = commit("c");
        world.turnRunning = false;
        yield* emit("thread.verification-finished");
        expect(world.comments[0]?.body).toMatch(/^### Receipt: out of date\n/);
        expect(world.writes).toEqual(["add", "edit"]);
      }),
    );
  });

  it.effect("updates once the agent can't be asked for a fix after all", () => {
    const world = makeWorld();
    return scene(world, ({ readPullRequest, add, emit }) =>
      Effect.gen(function* () {
        yield* readPullRequest;
        yield* add("run-a");
        checkNewCode(world, "b", {
          status: "failed",
          exitCode: 1,
          willRetry: true,
          retryMessageId: "retry" as never,
        });
        yield* emit("thread.verification-finished");
        expect(world.writes).toEqual(["add"]);
        const { runs } = world.threads.get(THREAD)!.verification;
        runs.push({ ...runs.pop()!, willRetry: false });
        yield* emit("thread.verification-retry-failed");
        expect(world.comments[0]?.body).toMatch(/^### Receipt: check failed\n/);
      }),
    );
  });

  it.effect("updates once a retry turn ends without its checks", () => {
    const world = makeWorld();
    return scene(world, ({ readPullRequest, add, emit }) =>
      Effect.gen(function* () {
        yield* readPullRequest;
        yield* add("run-a");
        checkNewCode(world, "b", {
          status: "failed",
          exitCode: 1,
          willRetry: true,
          retryMessageId: "retry" as never,
        });
        yield* emit("thread.turn-completed");
        expect(world.writes).toEqual(["add"]);
        const { runs } = world.threads.get(THREAD)!.verification;
        runs.push({ ...runs.pop()!, willRetry: false });
        yield* emit("thread.verification-skipped");
        expect(world.comments[0]?.body).toMatch(/^### Receipt: check failed\n/);
      }),
    );
  });

  it.effect("keeps the comment honest after the run it shows is gone", () => {
    const world = makeWorld();
    return scene(world, ({ open, now, readPullRequest, add, emit }) =>
      Effect.gen(function* () {
        yield* open;
        yield* readPullRequest;
        yield* add("run-a");
        world.threads.get(THREAD)!.verification.runs = [];
        yield* emit("thread.reverted");
        expect(now()).toMatchObject({ runId: null, pullRequest: null });
        world.head = commit("b");
        yield* readPullRequest;
        expect(world.comments[0]?.body).toMatch(/^### Receipt: out of date\n[^]*for `a-commi`/);
        // Pushed back to what was checked.
        world.head = commit("a");
        yield* readPullRequest;
        expect(world.comments[0]?.body).toMatch(/^### Receipt: check passed\n/);
        expect(world.writes).toEqual(["add", "edit", "edit"]);
      }),
    );
  });

  it.effect("adds nothing if somebody pushes while it looks for its comment", () => {
    const world = makeWorld();
    return scene(world, ({ readPullRequest, add }) =>
      Effect.gen(function* () {
        yield* readPullRequest;
        world.duringRead = () => {
          world.head = commit("b");
        };
        expect(yield* add("run-a")).toContain("don't match the pull request");
        expect(world.writes).toEqual([]);
      }),
    );
  });

  it.effect("notices a deleted comment when checks run again with the same outcome", () => {
    const world = makeWorld();
    return scene(world, ({ open, now, readPullRequest, add, emit }) =>
      Effect.gen(function* () {
        yield* open;
        yield* readPullRequest;
        yield* add("run-a");
        world.comments = [];
        world.threads.get(THREAD)!.verification.runs.push(makeRun("run-a2", "a"));
        yield* emit("thread.verification-finished");
        expect(now()).toMatchObject({ runId: "run-a2", pullRequest: { comment: null } });
        expect(yield* add("run-a2")).toBeNull();
        expect(world.writes).toEqual(["add", "add"]);
      }),
    );
  });

  it.effect("leaves the comment of the account that was signed in before", () => {
    const world = makeWorld();
    return scene(world, ({ open, now, readPullRequest, add, emit }) =>
      Effect.gen(function* () {
        yield* open;
        yield* readPullRequest;
        yield* add("run-a");
        world.comments = world.comments.map((entry) => ({ ...entry, viewerIsAuthor: false }));
        checkNewCode(world, "b");
        yield* emit("thread.verification-finished");
        expect(now()?.pullRequest?.problem).toContain("Another account");
        expect(world.comments[0]?.body).toContain("`a-commi`");
        // Asked for again, it adds one of the account's own.
        expect(yield* add("run-b")).toBeNull();
        expect(world.writes).toEqual(["add", "add"]);
      }),
    );
  });

  it.effect("tells its comment by its words where the host doesn't say who is signed in", () => {
    const world = makeWorld();
    world.provider = "bitbucket";
    world.viewerKnown = false;
    return scene(world, ({ open, now, readPullRequest, add, emit }) =>
      Effect.gen(function* () {
        yield* open;
        yield* readPullRequest;
        expect(yield* add("run-a")).toBeNull();
        checkNewCode(world, "b");
        yield* emit("thread.verification-finished");
        expect(world.comments[0]?.body).toContain("`b-commi`");
        expect(world.writes).toEqual(["add", "edit"]);

        // Deleted, so forgotten. Then a receipt that may be a colleague's.
        const receipt = world.comments[0]!.body;
        world.comments = [];
        checkNewCode(world, "c");
        yield* emit("thread.verification-finished");
        expect(now()?.pullRequest).toMatchObject({ comment: null, problem: null });
        world.comments = [makeComment("whose", receipt)];
        expect(yield* add("run-c")).toContain("couldn't tell who posted it");
        expect(world.writes).toEqual(["add", "edit"]);
      }),
    );
  });

  it.effect("finds a self-hosted pull request again after a restart, port and all", () => {
    const world = makeWorld();
    world.host = "git.acme.dev:8443";
    return scene(
      world,
      ({ readPullRequest, add }) =>
        Effect.gen(function* () {
          yield* readPullRequest;
          expect(yield* add("run-a")).toBeNull();
        }),
      {
        restarts: [
          ({ emit }) =>
            Effect.gen(function* () {
              checkNewCode(world, "b");
              yield* emit("thread.verification-finished");
              expect(world.comments[0]?.body).toContain("`b-commi`");
            }),
        ],
      },
    );
  });

  it.effect("leaves a comment alone that the host doesn't show, and says so", () => {
    const world = makeWorld();
    world.provider = "gitlab";
    return scene(world, ({ open, now, readPullRequest, add, emit }) =>
      Effect.gen(function* () {
        yield* open;
        yield* readPullRequest;
        // It adds none it couldn't keep up to date.
        world.commentsCutShort = true;
        expect(yield* add("run-a")).toContain("too many comments");
        world.commentsCutShort = false;
        expect(yield* add("run-a")).toBeNull();
        world.commentsCutShort = true;
        checkNewCode(world, "b");
        yield* emit("thread.verification-finished");
        expect(now()?.pullRequest).toMatchObject({
          comment: { runId: "run-a" },
          problem: expect.stringContaining("too many comments"),
        });
        expect(yield* add("run-b")).toContain("too many comments");
        expect(world.writes).toEqual(["add"]);

        world.commentsCutShort = false;
        yield* TestClock.adjust("2 minutes");
        yield* emit("thread.turn-completed");
        expect(world.comments[0]?.body).toContain("`b-commi`");
        expect(now()?.pullRequest?.problem).toBeNull();
      }),
    );
  });

  it.effect("shows why an update failed and tries again later, not at once", () => {
    const world = makeWorld();
    return scene(world, ({ open, now, readPullRequest, add, emit }) =>
      Effect.gen(function* () {
        yield* open;
        yield* readPullRequest;
        yield* add("run-a");
        world.refusal = "Sign in to GitHub again.";
        checkNewCode(world, "b", { status: "failed", exitCode: 1 });
        yield* emit("thread.verification-finished");
        expect(now()?.pullRequest).toMatchObject({
          problem: "Sign in to GitHub again.",
          comment: { runId: "run-a" },
        });
        world.refusal = null;
        yield* emit("thread.turn-completed");
        expect(world.writes).toEqual(["add"]);
        yield* TestClock.adjust("2 minutes");
        yield* emit("thread.turn-completed");
        expect(world.writes).toEqual(["add", "edit"]);
        expect(now()?.pullRequest?.problem).toBeNull();
      }),
    );
  });

  it.effect("asks the host nothing for threads nobody watches, and little for the rest", () => {
    const world = makeWorld();
    return scene(world, ({ open, readPullRequest, emit }) =>
      Effect.gen(function* () {
        yield* readPullRequest;
        checkNewCode(world, "b");
        yield* emit("thread.verification-finished");
        expect(world.hostReads).toBe(1);

        yield* open;
        expect(world.hostReads).toBe(2);
        // A push that never shows up there (another branch's, say) is given up on.
        world.pushed = commit("elsewhere");
        for (let round = 0; round < 6; round += 1) {
          yield* emit("thread.turn-completed");
          yield* TestClock.adjust("2 minutes");
        }
        expect(world.hostReads).toBe(5);
      }),
    );
  });

  it.effect("writes nothing for an archived thread and forgets a deleted one's comment", () => {
    const world = makeWorld();
    return scene(world, ({ readPullRequest, add, emit }) =>
      Effect.gen(function* () {
        yield* readPullRequest;
        yield* add("run-a");
        world.threads.get(THREAD)!.archivedAt = NOW;
        checkNewCode(world, "b", { status: "failed", exitCode: 1 });
        yield* readPullRequest;
        expect(yield* add("run-b")).toContain("archived");
        expect(world.writes).toEqual(["add"]);

        world.threads.get(THREAD)!.archivedAt = null;
        yield* emit("thread.deleted");
        yield* emit("thread.verification-finished");
        expect(world.writes).toEqual(["add"]);
      }),
    );
  });
});
