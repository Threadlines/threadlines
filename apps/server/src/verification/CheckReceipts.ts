/**
 * CheckReceipts - holds a thread's last finished checks against what is true
 * now: whether the files are still the ones that were checked, and whether they
 * are what its pull request holds. Once the user adds the results to a pull
 * request, it keeps that one comment current.
 *
 * Nothing here polls. A thread is looked at when its checks or a turn end, when
 * a window asks, and when the app reads its pull request anyway. A thread that
 * nobody has open and that keeps no comment costs nothing.
 *
 * @module CheckReceipts
 */
import {
  CHECK_RECEIPT_FILES_MAX,
  type CheckReceipt,
  type CheckReceiptAddInput,
  CheckReceiptError,
  type CheckReceiptFiles,
  type CheckReceiptPullRequest,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationVerificationRun,
  type PullRequestActivity,
  type PullRequestComment,
  type PullRequestObservation,
  type PullRequestRef,
  PullRequestServiceError,
  type ThreadId,
} from "@threadlines/contracts";
import { makeKeyedCoalescingWorker } from "@threadlines/shared/KeyedCoalescingWorker";
import { sameCommitSha } from "@threadlines/shared/pullRequestPolling";
import { parseChangeRequestUrl, pullRequestIdentityKey } from "@threadlines/shared/sourceControl";
import { isVerificationLive, provenCode } from "@threadlines/shared/threadVerification";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { makeKeyedLock } from "../links/keyedLock.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  type ProjectionThread,
  ProjectionThreadRepository,
} from "../persistence/Services/ProjectionThreads.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import { PullRequestObservations } from "../pullRequest/PullRequestObservations.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { type CodeComparison, CodeSnapshots } from "./CodeSnapshots.ts";
import {
  type PullRequestReceipt,
  PullRequestReceiptRepository,
} from "./PullRequestReceiptRepository.ts";
import {
  isReceiptComment,
  receiptResultOf,
  renderReceiptComment,
  sameReceiptComment,
  type ReceiptResult,
} from "./receiptComment.ts";

/** Between two reads of a pull request whose newest commit the host has yet to show, and two
 *  tries at a comment the host refused. */
const RETRY_AFTER_MS = 60_000;
/** Reads spent on one pushed commit. It may belong to another pull request altogether. */
const HEAD_READS_PER_PUSH = 3;
const COMPARISONS_KEPT = 256;

export interface CheckReceiptsShape {
  /** Where the thread's results stand, now and after each change. */
  readonly subscribe: (threadId: ThreadId) => Stream.Stream<CheckReceipt>;
  /** Looks at the files again. */
  readonly refresh: (threadId: ThreadId) => Effect.Effect<void>;
  /** Comments a run's results on the pull request, or updates the comment that is there. */
  readonly addToPullRequest: (
    input: CheckReceiptAddInput,
  ) => Effect.Effect<void, CheckReceiptError>;
  /** Resolves once the thread has no look waiting or under way. */
  readonly drain: (threadId: ThreadId) => Effect.Effect<void>;
}

export class CheckReceipts extends Context.Service<CheckReceipts, CheckReceiptsShape>()(
  "threadlines/verification/CheckReceipts",
) {}

const isPullRequestServiceError = Schema.is(PullRequestServiceError);
const isCheckReceiptError = Schema.is(CheckReceiptError);

const problemOf = (error: unknown): string =>
  isPullRequestServiceError(error)
    ? error.detail
    : "Threadlines couldn't save its record of the comment on this pull request. Try again.";

const keyOf = (pullRequest: Parameters<typeof pullRequestIdentityKey>[0]) =>
  pullRequestIdentityKey(pullRequest) ?? pullRequest.url;

const filesOf = (comparison: CodeComparison | null): CheckReceiptFiles | null =>
  comparison?.kind === "different"
    ? {
        paths: comparison.paths.slice(0, CHECK_RECEIPT_FILES_MAX),
        count: comparison.paths.length,
      }
    : null;

/** Finished runs, newest first. */
const finishedRuns = (thread: ProjectionThread): ReadonlyArray<OrchestrationVerificationRun> =>
  (thread.verification?.runs ?? [])
    .filter((run) => run.status === "passed" || run.status === "failed")
    .toReversed();

/** Put away, or on its way to another computer: nothing is written for it here. */
const isPutAway = (thread: ProjectionThread) =>
  thread.deletedAt !== null ||
  thread.archivedAt !== null ||
  (thread.move ?? null) !== null ||
  (thread.pendingMove ?? null) !== null;

type FoundComment =
  | { readonly kind: "found"; readonly comment: PullRequestComment }
  /** It is there, and somebody edited it. */
  | { readonly kind: "edited" }
  /** It is there, and another account wrote it than the one signed in now. */
  | { readonly kind: "theirs" }
  | { readonly kind: "gone" }
  /** It may be there. The host doesn't say. */
  | { readonly kind: "unknown"; readonly problem: string };

const TOO_MANY_COMMENTS = {
  kind: "unknown",
  problem:
    "This pull request has too many comments for Threadlines to read, so it can't add or update a receipt.",
} as const;
const WHOSE_COMMENT = {
  kind: "unknown",
  problem:
    "This pull request already has a receipt, and Threadlines couldn't tell who posted it. If it's yours, delete it and try again.",
} as const;

/**
 * A kept comment among a pull request's, by its id or address. One that has
 * neither, or that isn't kept here, is looked for by its words.
 */
function findComment(
  activity: PullRequestActivity,
  provider: PullRequestObservation["provider"],
  known: Pick<PullRequestReceipt, "commentId" | "commentUrl" | "body"> | null,
): FoundComment {
  const comments = activity.comments.filter((comment) => comment.kind === "issue-comment");
  // GitHub always lists every comment. What it cuts short is reviews.
  const cutShort = activity.truncated === true && provider !== "github";
  const authorsUnknown = activity.viewerKnown === false;
  const { commentId = null, commentUrl = null } = known ?? {};
  if (commentId !== null || commentUrl !== null) {
    const comment = comments.find(
      (entry) => entry.id === commentId || (commentUrl !== null && entry.url === commentUrl),
    );
    if (comment === undefined) return cutShort ? TOO_MANY_COMMENTS : { kind: "gone" };
    if (!comment.viewerIsAuthor && !authorsUnknown) return { kind: "theirs" };
    return isReceiptComment(comment.body) ? { kind: "found", comment } : { kind: "edited" };
  }
  const receipts = comments.filter((entry) => isReceiptComment(entry.body));
  const own = receipts.findLast(
    (entry) =>
      entry.viewerIsAuthor ||
      (authorsUnknown && known !== null && sameReceiptComment(entry.body, known.body)),
  );
  if (own !== undefined) return { kind: "found", comment: own };
  if (cutShort) return TOO_MANY_COMMENTS;
  return authorsUnknown && known === null && receipts.length > 0 ? WHOSE_COMMENT : { kind: "gone" };
}

const make = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const threads = yield* ProjectionThreadRepository;
  const turns = yield* ProjectionTurnRepository;
  const snapshots = yield* ProjectionSnapshotQuery;
  const code = yield* CodeSnapshots;
  const pullRequests = yield* PullRequestService;
  const observations = yield* PullRequestObservations;
  const repository = yield* PullRequestReceiptRepository;
  const scope = yield* Effect.scope;

  const published = yield* PubSub.unbounded<CheckReceipt>();
  const writeLock = makeKeyedLock();
  /** Open windows per thread. */
  const viewers = new Map<ThreadId, number>();
  const latest = new Map<ThreadId, CheckReceipt>();
  /** The last look at a thread's files. */
  const trees = new Map<ThreadId, string | null>();
  /** What a watched thread's pull requests are known by, to tell whose a read is. */
  const watched = new Map<
    ThreadId,
    { readonly branch: string | null; readonly urls: Set<string> }
  >();
  /** The comments kept here, by pull request. The table, in memory. */
  const kept = new Map<string, PullRequestReceipt>();
  const writing = new Set<string>();
  const problems = new Map<string, { readonly text: string; readonly atMs: number }>();
  const headReads = new Map<string, { pushed: string; count: number; atMs: number }>();
  /** When a kept comment's pull request was last read because nobody had. */
  const firstReads = new Map<string, number>();
  const comparisons = new Map<string, CodeComparison>();

  for (const receipt of yield* repository.list.pipe(
    Effect.catch((error) =>
      Effect.logWarning("CheckReceipts could not read the kept comments", { error }).pipe(
        Effect.as([]),
      ),
    ),
  )) {
    kept.set(receipt.key, receipt);
  }
  const save = (receipt: PullRequestReceipt) =>
    repository
      .save(receipt)
      .pipe(Effect.andThen(Effect.sync(() => kept.set(receipt.key, receipt))));
  const forget = (key: string) =>
    repository.remove(key).pipe(Effect.andThen(Effect.sync(() => kept.delete(key))));
  const keptBy = (threadId: ThreadId) =>
    [...kept.values()].filter((receipt) => receipt.threadId === threadId);

  const readThread = (threadId: ThreadId) =>
    threads.getById({ threadId }).pipe(Effect.map(Option.getOrUndefined));
  const readProject = (thread: ProjectionThread) =>
    snapshots.getProjectShellById(thread.projectId).pipe(Effect.map(Option.getOrUndefined));

  /** Two trees never change, so neither does their comparison. A commit stands for its tree. */
  const compare = (cwd: string, commit: string, tree: string) =>
    Effect.gen(function* () {
      const cacheKey = `${commit}:${tree}`;
      const cached = comparisons.get(cacheKey);
      if (cached !== undefined) return cached;
      const comparison = yield* code.compareCommit({ cwd, commit, tree });
      if (comparison !== null) {
        comparisons.set(cacheKey, comparison);
        if (comparisons.size > COMPARISONS_KEPT) {
          comparisons.delete(comparisons.keys().next().value!);
        }
      }
      return comparison;
    });

  const publish = (receipt: CheckReceipt) =>
    Effect.suspend(() => {
      if (!viewers.has(receipt.threadId)) return Effect.void;
      if (JSON.stringify(latest.get(receipt.threadId)) === JSON.stringify(receipt)) {
        return Effect.void;
      }
      latest.set(receipt.threadId, receipt);
      return Effect.asVoid(PubSub.publish(published, receipt));
    });

  const refOf = (projectId: PullRequestRef["projectId"], pullRequest: PullRequestObservation) => ({
    projectId,
    repository: pullRequest.repository,
    number: pullRequest.number,
    ...(pullRequest.host === undefined ? {} : { host: pullRequest.host }),
  });

  /**
   * Reads a pull request the host last showed at an older commit than the one
   * pushed from here. What it finds arrives as an observation, which leads back
   * to the thread.
   */
  const readNewHead = (
    projectId: PullRequestRef["projectId"],
    pullRequest: PullRequestObservation,
    pushed: string,
  ) =>
    Effect.gen(function* () {
      const head = pullRequest.checks?.headSha ?? null;
      if (head !== null && sameCommitSha(head, pushed)) return;
      const key = keyOf(pullRequest);
      const nowMs = yield* Clock.currentTimeMillis;
      const last = headReads.get(key);
      const count = last?.pushed === pushed ? last.count : 0;
      if (
        count >= HEAD_READS_PER_PUSH ||
        (count > 0 && last !== undefined && nowMs - last.atMs < RETRY_AFTER_MS)
      ) {
        return;
      }
      headReads.set(key, { pushed, count: count + 1, atMs: nowMs });
      yield* pullRequests
        .detail({ ...refOf(projectId, pullRequest), expectedHeadSha: pushed })
        .pipe(Effect.ignoreCause);
    });

  /** Reads the pull request of a kept comment that nobody has read since this app started. */
  const readKept = (projectId: PullRequestRef["projectId"], receipt: PullRequestReceipt) =>
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      if (nowMs - (firstReads.get(receipt.key) ?? -RETRY_AFTER_MS) < RETRY_AFTER_MS) return;
      const url = receipt.pullRequestUrl;
      const parsed = URL.canParse(url)
        ? parseChangeRequestUrl(url, { allowedHosts: new Set([new URL(url).host]) })
        : null;
      if (parsed === null) return;
      firstReads.set(receipt.key, nowMs);
      const { repository, number, host } = parsed;
      yield* pullRequests.detail({ projectId, repository, number, host }).pipe(Effect.ignoreCause);
    });

  /** The open pull requests a thread may have results for, its own branch's first. */
  const openPullRequests = (thread: ProjectionThread, project: OrchestrationProjectShell) =>
    Effect.gen(function* () {
      const urls = [
        ...keptBy(thread.threadId).map((receipt) => receipt.pullRequestUrl),
        // The one linked last is the likeliest to be worked on.
        ...(thread.linkedPullRequests ?? []).map((linked) => linked.url).toReversed(),
      ];
      watched.set(thread.threadId, { branch: thread.branch, urls: new Set(urls) });
      const known = yield* observations.known({
        repositoryKey: project.repositoryIdentity?.canonicalKey ?? null,
        branch: thread.branch,
        urls,
      });
      const rank = (pullRequest: PullRequestObservation) =>
        pullRequest.headBranch === thread.branch ? -1 : urls.indexOf(pullRequest.url);
      const seen = new Set(known.map(keyOf));
      return {
        open: known
          .filter((pullRequest) => pullRequest.state === "open")
          .toSorted((left, right) => rank(left) - rank(right)),
        unread: keptBy(thread.threadId).filter((receipt) => !seen.has(receipt.key)),
      };
    });

  const describe = (
    pullRequest: PullRequestObservation,
    comparison: CodeComparison | null,
    threadId: ThreadId,
  ): CheckReceiptPullRequest => {
    const key = keyOf(pullRequest);
    const receipt = kept.get(key);
    return {
      number: pullRequest.number,
      url: pullRequest.url,
      match: comparison === null ? "unknown" : comparison.kind === "same" ? "exact" : "differs",
      differing: filesOf(comparison),
      comment:
        receipt?.status === "posted" && receipt.threadId === threadId
          ? {
              url: receipt.commentUrl,
              runId: receipt.result.runId as OrchestrationVerificationRun["runId"],
              outdated: receipt.outdated,
            }
          : null,
      writing: writing.has(key),
      problem: problems.get(key)?.text ?? null,
    };
  };

  /** Works out and publishes where the thread's results stand. */
  const look = (threadId: ThreadId, atFiles: boolean) =>
    Effect.gen(function* () {
      const thread = yield* readThread(threadId);
      if (thread === undefined || thread.deletedAt !== null) return null;
      const project = yield* readProject(thread);
      const [run] = finishedRuns(thread);
      if (project?.kind !== "workspace" || run === undefined) {
        yield* publish({
          threadId,
          runId: null,
          code: "unknown",
          changed: null,
          commit: null,
          pullRequest: null,
        });
        // A comment outlives its run, which goes when the thread is reverted and after enough others.
        if (project?.kind !== "workspace" || keptBy(threadId).length === 0) return null;
        const { open, unread } = yield* openPullRequests(thread, project);
        const cwd = thread.worktreePath ?? project.workspaceRoot;
        return { thread, project, cwd, open, unread, chosen: null };
      }
      const cwd = run.cwd ?? thread.worktreePath ?? project.workspaceRoot;
      if (atFiles) trees.set(threadId, (yield* code.capture(cwd))?.tree ?? null);
      const tree = trees.get(threadId) ?? null;
      const checked = run.code;

      const { open, unread } = yield* openPullRequests(thread, project);
      const compared = yield* Effect.forEach(open, (pullRequest) => {
        const head = pullRequest.checks?.headSha ?? null;
        return checked === undefined || head === null
          ? Effect.succeed({ pullRequest, comparison: null })
          : compare(cwd, head, checked.tree).pipe(
              Effect.map((comparison) => ({ pullRequest, comparison })),
            );
      });
      const chosen =
        compared.find(({ comparison }) => comparison?.kind === "same") ?? compared[0] ?? null;
      yield* publish({
        threadId,
        runId: run.runId,
        code:
          checked === undefined || tree === null
            ? "unknown"
            : tree === checked.tree
              ? "same"
              : "changed",
        changed:
          checked === undefined || tree === null || tree === checked.tree
            ? null
            : filesOf(yield* compare(cwd, checked.tree, tree)),
        commit:
          checked?.headCommit != null &&
          (yield* compare(cwd, checked.headCommit, checked.tree))?.kind === "same"
            ? checked.headCommit
            : null,
        pullRequest:
          chosen === null ? null : describe(chosen.pullRequest, chosen.comparison, threadId),
      });
      return { thread, project, cwd, open, unread, chosen };
    });

  /** What a comment should show for the pull request's newest commit. */
  const currentComment = (
    thread: ProjectionThread,
    cwd: string,
    receipt: PullRequestReceipt,
    head: string,
  ) =>
    Effect.gen(function* () {
      for (const run of finishedRuns(thread)) {
        const proven = provenCode(run);
        if (proven === null) continue;
        if ((yield* compare(cwd, head, proven.tree))?.kind === "same") {
          return { result: receiptResultOf(run, head), outdated: false };
        }
      }
      // No run here speaks for this commit. The results shown may.
      return { result: receipt.result, outdated: !sameCommitSha(receipt.result.commit, head) };
    });

  const write = (input: {
    readonly key: string;
    readonly threadId: ThreadId;
    readonly pullRequestUrl: string;
    readonly result: ReceiptResult;
    readonly outdated: boolean;
    readonly status: PullRequestReceipt["status"];
    readonly commentId: string | null;
    readonly commentUrl: string | null;
    readonly body: string;
  }) =>
    Effect.gen(function* () {
      yield* save({ ...input, updatedAt: DateTime.formatIso(yield* DateTime.now) });
    });

  /** Rewrites a kept comment if a run or the pull request made it say something else. */
  const keepCurrent = (
    thread: ProjectionThread,
    cwd: string,
    pullRequest: PullRequestObservation,
  ) =>
    Effect.gen(function* () {
      const key = keyOf(pullRequest);
      const ref = refOf(thread.projectId, pullRequest);
      const seenHead = pullRequest.checks?.headSha ?? null;
      const receipt = kept.get(key);
      if (seenHead === null || receipt === undefined || receipt.threadId !== thread.threadId) {
        return;
      }
      const problem = problems.get(key);
      const nowMs = yield* Clock.currentTimeMillis;
      const holdsOff = problem !== undefined && nowMs - problem.atMs < RETRY_AFTER_MS;

      const wordsFor = (head: string) =>
        currentComment(thread, cwd, receipt, head).pipe(
          Effect.map((next) => ({
            ...next,
            body: renderReceiptComment({ ...next, platform: process.platform }),
          })),
        );
      const expected = yield* wordsFor(seenHead);
      // Not confirmed: the app stopped before it heard back from the host.
      const confirmed = receipt.status === "posted";
      if (
        confirmed &&
        expected.body === receipt.body &&
        expected.result.runId === receipt.result.runId
      ) {
        problems.delete(key);
        return;
      }
      if (holdsOff) return;

      // Both read anew, also where a new run left the words as they are: the user may have
      // deleted the comment, and somebody else may have pushed.
      const [activity, detail] = yield* Effect.all(
        [
          pullRequests.activity({ ...ref, force: true }),
          pullRequests.detail({ ...ref, force: true }),
        ],
        { concurrency: 2 },
      );
      const found = findComment(activity, pullRequest.provider, receipt);
      if (
        found.kind === "gone" ||
        // One that another computer added since.
        (found.kind === "found" &&
          !confirmed &&
          !sameReceiptComment(found.comment.body, receipt.body))
      ) {
        // The user deleted it, which is how it is turned off, or it never got there.
        problems.delete(key);
        return yield* forget(key);
      }
      if (found.kind === "edited") {
        yield* forget(key);
        problems.set(key, {
          text: "The receipt comment was edited, so Threadlines stopped updating it. Add the results again to post a new one.",
          atMs: nowMs,
        });
        return;
      }
      if (found.kind === "unknown" || found.kind === "theirs") {
        problems.set(key, {
          text:
            found.kind === "unknown"
              ? found.problem
              : "Another account posted the receipt on this pull request, so Threadlines can't update it. Sign in with that account to resume updates.",
          atMs: nowMs,
        });
        return;
      }
      const posted = {
        ...receipt,
        status: "posted" as const,
        commentId: found.comment.id,
        commentUrl: found.comment.url ?? receipt.commentUrl,
      };
      if (!confirmed) yield* write(posted);

      if (detail.state !== "open" || detail.headSha === undefined) return;
      const next = sameCommitSha(detail.headSha, seenHead)
        ? expected
        : yield* wordsFor(detail.headSha);
      if (next.body !== receipt.body) {
        yield* pullRequests.updateComment({
          ...ref,
          commentId: posted.commentId,
          kind: "issue-comment",
          body: next.body,
        });
      }
      yield* write({ ...posted, ...next });
      problems.delete(key);
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("CheckReceipts could not update a comment", {
            threadId: thread.threadId,
            error,
          });
          problems.set(keyOf(pullRequest), {
            text: problemOf(error),
            atMs: yield* Clock.currentTimeMillis,
          });
        }),
      ),
    );

  const turnRunning = (thread: ProjectionThread) =>
    thread.latestTurnId === null
      ? Effect.succeed(false)
      : turns
          .getByTurnId({ threadId: thread.threadId, turnId: thread.latestTurnId })
          .pipe(Effect.map((turn) => Option.isSome(turn) && turn.value.state === "running"));

  const visit = (threadId: ThreadId, { atFiles }: { readonly atFiles: boolean }) =>
    Effect.gen(function* () {
      const seen = yield* look(threadId, atFiles);
      if (seen === null) return;
      const { thread, project, cwd, open, unread, chosen } = seen;
      const mine = open.filter((entry) => kept.get(keyOf(entry))?.threadId === threadId);
      yield* Effect.forEach(unread, (receipt) => readKept(project.id, receipt), { discard: true });

      if (open.length > 0) {
        const pushed = yield* code.pushedHead(cwd);
        if (pushed !== null) {
          const ofInterest = new Set(chosen === null ? mine : [chosen.pullRequest, ...mine]);
          yield* Effect.forEach(
            ofInterest,
            (pullRequest) => readNewHead(project.id, pullRequest, pushed),
            { discard: true },
          );
        }
      }

      // While the agent works or checks run, what comes out of it says more than now.
      if (
        mine.length === 0 ||
        isPutAway(thread) ||
        isVerificationLive(thread.verification) ||
        (yield* turnRunning(thread))
      ) {
        return;
      }
      yield* Effect.forEach(
        mine,
        (pullRequest) => writeLock(keyOf(pullRequest))(keepCurrent(thread, cwd, pullRequest)),
        { discard: true },
      );
      yield* look(threadId, false);
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("CheckReceipts could not look at a thread", {
              threadId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  const worker = yield* makeKeyedCoalescingWorker<
    ThreadId,
    { readonly atFiles: boolean },
    never,
    never
  >({
    merge: (left, right) => ({ atFiles: left.atFiles || right.atFiles }),
    process: visit,
  });

  const concerns = (threadId: ThreadId) => viewers.has(threadId) || keptBy(threadId).length > 0;

  const onEvent = (event: OrchestrationEvent): Effect.Effect<void> => {
    switch (event.type) {
      case "thread.verification-finished":
      case "thread.verification-cancelled":
      case "thread.verification-retry-failed":
      case "thread.verification-skipped":
      case "thread.turn-diff-completed":
      case "thread.turn-completed":
      case "thread.reverted":
        return concerns(event.payload.threadId)
          ? worker.enqueue(event.payload.threadId, { atFiles: true })
          : Effect.void;
      case "thread.pull-request-linked":
        return concerns(event.payload.threadId)
          ? worker.enqueue(event.payload.threadId, { atFiles: false })
          : Effect.void;
      case "thread.deleted":
        return Effect.forEach(
          keptBy(event.payload.threadId),
          (receipt) => writeLock(receipt.key)(forget(receipt.key)),
          { discard: true },
        ).pipe(Effect.ignoreCause({ log: true }));
      default:
        return Effect.void;
    }
  };

  const onObservation = (pullRequest: PullRequestObservation) => {
    const threadIds = new Set<ThreadId>();
    const receipt = kept.get(keyOf(pullRequest));
    if (receipt !== undefined) threadIds.add(receipt.threadId);
    for (const [threadId, { branch, urls }] of watched) {
      if (pullRequest.headBranch === branch || urls.has(pullRequest.url)) threadIds.add(threadId);
    }
    return Effect.forEach(threadIds, (threadId) => worker.enqueue(threadId, { atFiles: false }), {
      discard: true,
    });
  };

  const events = yield* engine.subscribeDomainEvents;
  yield* Effect.forkScoped(Stream.runForEach(events, onEvent));
  yield* Effect.forkScoped(Stream.runForEach(observations.stream, onObservation));

  const subscribe: CheckReceiptsShape["subscribe"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(published);
        yield* Effect.acquireRelease(
          Effect.sync(() => viewers.set(threadId, (viewers.get(threadId) ?? 0) + 1)),
          () =>
            Effect.sync(() => {
              const left = (viewers.get(threadId) ?? 1) - 1;
              if (left > 0) {
                viewers.set(threadId, left);
                return;
              }
              for (const map of [viewers, latest, trees, watched]) map.delete(threadId);
            }),
        );
        const current = latest.get(threadId);
        yield* worker.enqueue(threadId, { atFiles: true });
        return Stream.concat(
          current === undefined ? Stream.empty : Stream.succeed(current),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((receipt) => receipt.threadId === threadId),
          ),
        );
      }),
    );

  const fail = (message: string) => new CheckReceiptError({ message });

  const add = ({ threadId, runId, pullRequestUrl }: CheckReceiptAddInput) =>
    Effect.gen(function* () {
      const thread = yield* readThread(threadId);
      if (thread === undefined || isPutAway(thread)) {
        return yield* fail(
          "This thread is archived or moving to another computer. Unarchive it or wait for the move to finish, then try again.",
        );
      }
      const project = yield* readProject(thread);
      const run = finishedRuns(thread).find((entry) => entry.runId === runId);
      const proven = run === undefined ? null : provenCode(run);
      if (project === undefined || run === undefined || proven === null) {
        return yield* fail(
          "Threadlines can't tell which files these checks ran on. Run them again first.",
        );
      }
      const known = (yield* openPullRequests(thread, project)).open.find(
        (entry) => entry.url === pullRequestUrl,
      );
      if (known === undefined) return yield* fail("This pull request is no longer open.");

      const ref = refOf(project.id, known);
      const key = keyOf(known);
      const post = Effect.gen(function* () {
        writing.add(key);
        yield* look(threadId, false);
        const readComments = pullRequests.activity({ ...ref, force: true });
        // Read here, not before the wait for the lock, so both are news.
        const [activity, detail] = yield* Effect.all(
          [readComments, pullRequests.detail({ ...ref, force: true })],
          { concurrency: 2 },
        );
        const before = kept.get(key) ?? null;
        const itself = findComment(activity, known.provider, before);
        // Where it can't be used any more, the user wants a new one, unless another
        // computer added that already.
        const found =
          itself.kind === "found" || itself.kind === "unknown"
            ? itself
            : findComment(activity, known.provider, null);
        if (found.kind === "unknown") return yield* fail(found.problem);
        if (detail.state !== "open") return yield* fail("This pull request is no longer open.");
        const head = detail.headSha;
        const comparison =
          head === undefined
            ? null
            : yield* compare(
                run.cwd ?? thread.worktreePath ?? project.workspaceRoot,
                head,
                proven.tree,
              );
        if (head === undefined || comparison === null) {
          return yield* fail(
            "Threadlines couldn't compare the files with the pull request's newest commit. Pull its branch, then run the checks again.",
          );
        }
        if (comparison.kind === "different") {
          return yield* fail(
            "The checked files don't match the pull request. Commit and push your changes, or pull and run the checks again.",
          );
        }

        const result = receiptResultOf(run, head);
        const body = renderReceiptComment({ result, outdated: false, platform: process.platform });
        const receipt = { key, threadId, pullRequestUrl, result, outdated: false, body };
        if (found.kind === "found") {
          const { id: commentId, url } = found.comment;
          yield* pullRequests.updateComment({ ...ref, commentId, kind: "issue-comment", body });
          yield* write({
            ...receipt,
            status: "posted",
            commentId,
            commentUrl: url ?? before?.commentUrl ?? null,
          });
        } else {
          yield* write({ ...receipt, status: "posting", commentId: null, commentUrl: null });
          const { url } = yield* pullRequests.comment({ ...ref, body });
          const posted = yield* readComments.pipe(
            Effect.map((after) =>
              findComment(after, known.provider, { commentId: null, commentUrl: url, body }),
            ),
            Effect.map((again) => (again.kind === "found" ? again.comment : null)),
            Effect.orElseSucceed(() => null),
          );
          yield* write({
            ...receipt,
            status: "posted",
            commentId: posted?.id ?? null,
            commentUrl: url ?? posted?.url ?? null,
          });
        }
        problems.delete(key);
      });
      yield* writeLock(key)(post.pipe(Effect.ensuring(Effect.sync(() => writing.delete(key)))));
    }).pipe(
      Effect.ensuring(worker.enqueue(threadId, { atFiles: true })),
      Effect.mapError((error) => (isCheckReceiptError(error) ? error : fail(problemOf(error)))),
    );

  return {
    subscribe,
    refresh: (threadId) =>
      concerns(threadId) ? worker.enqueue(threadId, { atFiles: true }) : Effect.void,
    // Kept going when the window that asked goes away: half a write leaves a
    // comment nobody knows of.
    addToPullRequest: (input) => add(input).pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join)),
    drain: worker.drainKey,
  } satisfies CheckReceiptsShape;
});

export const CheckReceiptsLive = Layer.effect(CheckReceipts, make);
