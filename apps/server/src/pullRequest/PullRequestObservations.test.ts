import type { PullRequestObservation } from "@threadlines/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  make,
  type PullRequestRead,
  recordPullRequestRead,
  type StoredPullRequestRecord,
} from "./PullRequestObservations.ts";

const read = (overrides: Partial<PullRequestRead> = {}): PullRequestRead => ({
  provider: "github",
  repository: "owner/repo",
  number: 42,
  title: "Fix it",
  url: "https://github.com/owner/repo/pull/42",
  headBranch: "fix-it",
  state: "open",
  ...overrides,
});

const after = (
  previous: StoredPullRequestRecord | undefined,
  next: PullRequestRead,
  atMs: number,
) => recordPullRequestRead(previous, next, atMs);

it.effect("only shares a fresh, unambiguous open head from the same host, repo and commit", () =>
  Effect.gen(function* () {
    const service = yield* make;
    const row = { ...read(), isCrossRepository: false, baseBranch: "main", headSha: "abc" };
    const { observedAt } = yield* service.observe(Effect.succeed([row]), (rows) => rows);
    const input = {
      repositoryKey: "github.com/owner/repo",
      headSha: "abc",
      branch: "fix-it",
      sinceMs: -1,
    };
    const list = (rows: readonly (typeof row)[]) =>
      service.rememberOpenList(input.repositoryKey, rows, observedAt);
    list([{ ...row, isCrossRepository: true }]);
    assert.isNull(yield* service.listedPullRequest(input));
    list([row, { ...row, number: 43 }]);
    assert.isNull(yield* service.listedPullRequest(input));
    list([row]);
    assert.equal((yield* service.listedPullRequest(input))?.number, 42);
    assert.isNull(yield* service.listedPullRequest({ ...input, headSha: "def" }));
    assert.isNull(yield* service.listedPullRequest({ ...input, sinceMs: Date.parse(observedAt) }));
    assert.isNull(
      yield* service.listedPullRequest({
        ...input,
        repositoryKey: "github.example.com/owner/repo",
      }),
    );
    yield* TestClock.adjust("1 second");
    yield* service.observe(Effect.succeed([read({ state: "merged" })]), (rows) => rows);
    assert.isNull(yield* service.listedPullRequest(input));
  }),
);

it.effect("a newer open list rules out an omitted open lookup but keeps settled history", () =>
  Effect.gen(function* () {
    const input = {
      repositoryKey: "github.com/owner/repo",
      branch: "fix-it",
      headSha: "abc",
      sinceMs: -1,
      openOnly: false,
    };
    const head = { isCrossRepository: false, baseBranch: "main", headSha: input.headSha };
    for (const state of ["open", "merged", "closed"] as const) {
      const service = yield* make;
      const answer = { ...read({ state }), ...head };
      const branches = new Map([[input.branch, answer]]);
      yield* service.observe(Effect.succeed({ branches }), () => [answer]);
      yield* TestClock.adjust("20 seconds");
      const empty = yield* service.observe(Effect.succeed([]), (rows) => rows);
      service.rememberOpenList(input.repositoryKey, [], empty.observedAt);
      assert.isNull(yield* service.listedPullRequest(input));
      assert.isNull(yield* service.branchPullRequest({ ...input, openOnly: true }));
      const observed = yield* service.branchPullRequest(input);
      if (state === "open") assert.isNull(observed);
      else assert.include(observed, { number: 42, state });

      const next = {
        ...read({ number: 43, url: "https://github.com/owner/repo/pull/43" }),
        ...head,
      };
      const list = yield* service.observe(Effect.succeed([next]), (rows) => rows);
      service.rememberOpenList(input.repositoryKey, [next], list.observedAt);
      assert.include(yield* service.branchPullRequest(input), { number: 43, state: "open" });
      // Ambiguous heads still block the older lookup.
      service.rememberOpenList(
        input.repositoryKey,
        [next, { ...next, number: 44 }],
        list.observedAt,
      );
      assert.isNull(yield* service.branchPullRequest(input));
    }
  }),
);

it.effect("shares only verified branch answers and drops them on invalidation", () =>
  Effect.gen(function* () {
    const service = yield* make;
    const input = {
      repositoryKey: "github.com/owner/repo",
      branch: "fix-it",
      headSha: "abc",
      sinceMs: -1,
      openOnly: false,
    };
    const row = {
      ...read({
        repository: "Owner/Repo",
        host: "GitHub.COM",
        isCrossRepository: false,
        autoMergeEnabled: true,
      }),
      headSha: "abc",
      baseBranch: "main",
    };
    const lookup = (answer: typeof row) =>
      service.observe(Effect.succeed({ branches: new Map([[answer.headBranch, answer]]) }), () => [
        answer,
      ]);
    const find = service.branchPullRequest;
    yield* service.observe(
      Effect.succeed({ numbers: new Map([[42, row]]), branches: new Map() }),
      () => [row],
    );
    assert.isNull(yield* find(input));
    for (const invalid of [
      { ...row, isCrossRepository: true },
      { ...row, isCrossRepository: undefined },
      { ...row, headSha: "" },
      { ...row, provider: "gitlab" as const },
    ]) {
      yield* lookup(invalid);
      assert.isNull(yield* find(input));
    }
    const { observedAt } = yield* lookup(row);
    assert.include(yield* find({ ...input, openOnly: true }), {
      number: 42,
      state: "open",
      autoMergeEnabled: true,
      baseRef: "main",
    });
    for (const wrong of [
      { headSha: "def" },
      { branch: "Fix-it" },
      { repositoryKey: "github.com/other/repo" },
      { repositoryKey: "github.example.com/owner/repo" },
      { sinceMs: Date.parse(observedAt) },
    ]) {
      assert.isNull(yield* find({ ...input, ...wrong }));
    }
    yield* TestClock.adjust("1 second");
    yield* lookup({ ...row, state: "closed" });
    assert.equal((yield* find(input))?.state, "closed");
    assert.isNull(yield* find({ ...input, openOnly: true }));
    yield* TestClock.adjust("1 second");
    yield* service.observe(Effect.succeed(row), () => [row]);
    assert.isNull(yield* find(input));
    yield* lookup(row);
    service.discardOpenLists();
    assert.isNull(yield* find(input));
    yield* lookup(row);
    yield* service.clear;
    assert.isNull(yield* find(input));
  }),
);

describe("recordPullRequestRead", () => {
  it("keeps the newer state when a read that began earlier lands later", () => {
    const merged = after(undefined, read({ state: "merged" }), 2_000).record;
    const lateOpen = after(merged, read({ state: "open" }), 1_000);
    assert.strictEqual(lateOpen.record.observation.state, "merged");
    assert.isFalse(lateOpen.changed);
  });

  it("keeps what a read did not cover: drafts, auto-merge and checks", () => {
    const full = after(
      undefined,
      read({
        isDraft: true,
        autoMergeEnabled: true,
        checks: { headSha: "abc123", state: "pending" },
      }),
      1_000,
    ).record;
    // A checkout's status read: no draft flag, no checks.
    const status = after(full, read({ title: "Fix it properly" }), 2_000);
    assert.isTrue(status.changed);
    assert.strictEqual(status.record.observation.title, "Fix it properly");
    assert.strictEqual(status.record.observation.isDraft, true);
    assert.strictEqual(status.record.observation.autoMergeEnabled, true);
    assert.deepStrictEqual(status.record.observation.checks?.headSha, "abc123");
    assert.deepStrictEqual(status.record.observation.checks?.state, "pending");
  });

  it("weighs the draft flag only against reads that could tell", () => {
    const draft = after(undefined, read({ isDraft: true }), 1_000).record;
    // A checkout's status read began later but cannot tell drafts apart...
    const status = after(draft, read({}), 3_000).record;
    // ...so a listing that began before it and saw the pull request ready still counts.
    const ready = after(status, read({ isDraft: false }), 2_000);
    assert.strictEqual(ready.record.observation.isDraft, false);
  });

  it("takes checks only from a read that has them, and says nothing changed when nothing did", () => {
    const first = after(
      undefined,
      read({ checks: { headSha: "abc123", state: "pending" } }),
      1_000,
    );
    const passing = after(
      first.record,
      read({ checks: { headSha: "abc123", state: "success" } }),
      2_000,
    );
    assert.isTrue(passing.changed);
    assert.strictEqual(passing.record.observation.checks?.state, "success");
    const again = after(
      passing.record,
      read({ checks: { headSha: "abc123", state: "success" } }),
      3_000,
    );
    assert.isFalse(again.changed);
  });

  it("keeps newer queue results through shallow and out-of-order reads", () => {
    const failed = after(undefined, read({ mergeQueueStatus: "failed" }), 2_000);
    const earlier = after(failed.record, read({ mergeQueueStatus: "enabled" }), 1_000);
    const shallow = after(earlier.record, read({}), 3_000);
    assert.strictEqual(shallow.record.observation.mergeQueueStatus, "failed");
    const queued = after(shallow.record, read({ mergeQueueStatus: "queued" }), 4_000);
    assert.strictEqual(queued.record.observation.mergeQueueStatus, "queued");
    assert.strictEqual(queued.changed, true);
  });

  it("tracks mergeGate and needsBranchUpdate independently and clears them when the pull request settles or becomes clear", () => {
    const behind = after(undefined, read({ mergeGate: "behind", needsBranchUpdate: true }), 1_000);
    assert.isTrue(behind.changed);
    assert.strictEqual(behind.record.observation.mergeGate, "behind");
    assert.strictEqual(behind.record.observation.needsBranchUpdate, true);

    // A shallow read that omits mergeGate / needsBranchUpdate preserves them.
    const shallow = after(behind.record, read({ title: "Updated title" }), 2_000);
    assert.strictEqual(shallow.record.observation.mergeGate, "behind");
    assert.strictEqual(shallow.record.observation.needsBranchUpdate, true);

    // Updating the branch clears needsBranchUpdate when the gate becomes clear.
    const cleared = after(
      shallow.record,
      read({ title: "Updated title", mergeGate: "clear", needsBranchUpdate: false }),
      3_000,
    );
    assert.isTrue(cleared.changed);
    assert.strictEqual(cleared.record.observation.mergeGate, "clear");
    assert.strictEqual(cleared.record.observation.needsBranchUpdate, false);

    // Settling a PR clears stale gate/branch-update flags even if the read omits them.
    const merged = after(behind.record, read({ state: "merged" }), 4_000);
    assert.strictEqual(merged.record.observation.mergeGate, undefined);
    assert.strictEqual(merged.record.observation.needsBranchUpdate, undefined);
  });
});

describe("PullRequestObservations", () => {
  it.effect("sends what it has, then each change a read brings, but nothing a read repeats", () =>
    Effect.gen(function* () {
      const observations = yield* make;
      yield* observations.observe(Effect.succeed(1), () => [read()]);

      const heard = yield* observations.stream.pipe(
        Stream.take(3),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust(1_000);
      yield* observations.observe(Effect.succeed(2), () => [read()]);
      yield* observations.observe(Effect.succeed(3), () => [read({ state: "merged" })]);
      yield* observations.observe(Effect.succeed(4), () => [read({ number: 7, url: "u7" })]);

      const records: ReadonlyArray<PullRequestObservation> = yield* Fiber.join(heard);
      assert.deepStrictEqual(
        records.map((record) => [record.number, record.state]),
        [
          [42, "open"],
          [42, "merged"],
          [7, "open"],
        ],
      );
      assert.isTrue(records[1]!.sequence > records[0]!.sequence);
    }),
  );

  it.effect("records nothing for a read that failed", () =>
    Effect.gen(function* () {
      const observations = yield* make;
      const failed = yield* observations
        .observe(Effect.fail("host down" as const), () => [read()])
        .pipe(Effect.flip);
      assert.strictEqual(failed, "host down");
      yield* observations.observe(Effect.succeed(1), () => [read({ number: 7, url: "u7" })]);
      const first = yield* observations.stream.pipe(Stream.take(1), Stream.runCollect);
      assert.strictEqual(first[0]?.number, 7);
    }),
  );

  it.effect("finds a branch's pull request only in the same repository on the same host", () =>
    Effect.gen(function* () {
      const observations = yield* make;
      const gitlab = (path: string, number: number): PullRequestRead =>
        read({
          provider: "gitlab",
          repository: path,
          number,
          url: `https://gitlab.com/${path}/-/merge_requests/${number}`,
        });
      yield* observations.observe(Effect.succeed(1), () => [
        gitlab("org/app", 1),
        gitlab("org/public/app", 2),
        read({ number: 3, url: "https://ghe.example.com/org/app/pull/3", repository: "org/app" }),
      ]);
      const numbersAt = (repositoryKey: string) =>
        observations
          .known({ repositoryKey, branch: "fix-it", urls: [] })
          .pipe(Effect.map((known) => known.map((entry) => entry.number)));
      assert.deepStrictEqual(yield* numbersAt("gitlab.com/org/public/app"), [2]);
      assert.deepStrictEqual(yield* numbersAt("gitlab.com/org/app"), [1]);
      assert.deepStrictEqual(yield* numbersAt("github.com/org/app"), []);
    }),
  );

  it.effect(
    "keeps identical owner/repo#number separate across GitHub hosts and reconciles Azure bare vs qualified names",
    () =>
      Effect.gen(function* () {
        const observations = yield* make;
        yield* observations.observe(Effect.void, () => [
          {
            provider: "github",
            host: "github.com",
            repository: "acme/app",
            number: 42,
            title: "Cloud PR",
            url: "https://github.com/acme/app/pull/42",
            headBranch: "feat/shared",
            state: "open",
          },
          {
            provider: "github",
            host: "github.acme.internal",
            repository: "acme/app",
            number: 42,
            title: "Enterprise PR",
            url: "https://github.acme.internal/acme/app/pull/42",
            headBranch: "feat/shared",
            state: "open",
          },
          {
            provider: "azure-devops",
            host: "dev.azure.com",
            repository: "tools",
            number: 7,
            title: "Org A bare",
            url: "https://dev.azure.com/orgA/proj1/_git/tools/pullrequest/7",
            headBranch: "feat/a",
            state: "open",
          },
          {
            provider: "azure-devops",
            host: "dev.azure.com",
            repository: "orgA/proj1/tools",
            number: 7,
            title: "Org A qualified",
            url: "https://dev.azure.com/orgA/proj1/_git/tools/pullrequest/7",
            headBranch: "feat/a",
            state: "merged",
          },
          {
            provider: "azure-devops",
            host: "dev.azure.com",
            repository: "orgB/proj2/tools",
            number: 7,
            title: "Org B qualified",
            url: "https://dev.azure.com/orgB/proj2/_git/tools/pullrequest/7",
            headBranch: "feat/b",
            state: "open",
          },
        ]);

        const com = yield* observations.known({
          repositoryKey: "github.com/acme/app",
          branch: "feat/shared",
          urls: [],
        });
        const ghes = yield* observations.known({
          repositoryKey: "github.acme.internal/acme/app",
          branch: "feat/shared",
          urls: [],
        });
        const azure = yield* observations.known({
          repositoryKey: null,
          branch: null,
          urls: [
            "https://dev.azure.com/orgA/proj1/_git/tools/pullrequest/7",
            "https://dev.azure.com/orgB/proj2/_git/tools/pullrequest/7",
          ],
        });

        assert.deepStrictEqual(
          com.map((entry) => ({ host: entry.host, title: entry.title })),
          [{ host: "github.com", title: "Cloud PR" }],
        );
        assert.deepStrictEqual(
          ghes.map((entry) => ({ host: entry.host, title: entry.title })),
          [{ host: "github.acme.internal", title: "Enterprise PR" }],
        );
        assert.deepStrictEqual(
          azure.map((entry) => ({ repo: entry.repository, state: entry.state })),
          [
            { repo: "orgA/proj1/tools", state: "merged" },
            { repo: "orgB/proj2/tools", state: "open" },
          ],
        );

        // Matches Azure DevOps observations across `visualstudio.com` and `dev.azure.com`
        // URL aliases for both explicit links and branch lookups.
        const azureByVisualStudioLink = yield* observations.known({
          repositoryKey: null,
          branch: null,
          urls: ["https://orgA.visualstudio.com/proj1/_git/tools/pullrequest/7"],
        });
        assert.deepStrictEqual(
          azureByVisualStudioLink.map((entry) => ({ repo: entry.repository, state: entry.state })),
          [{ repo: "orgA/proj1/tools", state: "merged" }],
        );

        const azureByVisualStudioBranch = yield* observations.known({
          repositoryKey: "orgb.visualstudio.com/proj2/_git/tools",
          branch: "feat/b",
          urls: [],
        });
        assert.deepStrictEqual(
          azureByVisualStudioBranch.map((entry) => ({
            repo: entry.repository,
            state: entry.state,
          })),
          [{ repo: "orgB/proj2/tools", state: "open" }],
        );

        // Fork PRs recorded from list/detail never match unlinked local branches,
        // while explicit URL lookups still return them.
        yield* observations.observe(Effect.void, () => [
          {
            provider: "azure-devops",
            host: "dev.azure.com",
            repository: "orgB/proj2/tools",
            number: 88,
            title: "External fork PR",
            url: "https://dev.azure.com/orgB/proj2/_git/tools/pullrequest/88",
            headBranch: "feat/fork-collision",
            state: "open",
            isCrossRepository: true,
          },
        ]);
        const forkByBranch = yield* observations.known({
          repositoryKey: "dev.azure.com/orgb/proj2/_git/tools",
          branch: "feat/fork-collision",
          urls: [],
        });
        assert.deepStrictEqual(forkByBranch, []);
        const forkByUrl = yield* observations.known({
          repositoryKey: null,
          branch: null,
          urls: ["https://orgB.visualstudio.com/proj2/_git/tools/pullrequest/88"],
        });
        assert.deepStrictEqual(
          forkByUrl.map((entry) => entry.number),
          [88],
        );
      }),
  );

  it.effect(
    "clears stored observations and discards in-flight reads started before an auth change",
    () =>
      Effect.gen(function* () {
        const observations = yield* make;
        const inFlightStarted = yield* Deferred.make<void>();
        const releaseInFlight = yield* Deferred.make<void>();

        yield* observations.observe(Effect.void, () => [read({ title: "Before clear" })]);

        const inFlightFiber = yield* observations
          .observe(
            Effect.gen(function* () {
              yield* Deferred.succeed(inFlightStarted, undefined);
              yield* Deferred.await(releaseInFlight);
            }),
            () => [
              read({
                number: 99,
                title: "Stale in-flight PR",
                url: "https://github.com/owner/repo/pull/99",
              }),
            ],
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(inFlightStarted);
        yield* observations.clear!;

        // A subscriber connecting after clear gets no stale snapshot, and late in-flight reads are ignored.
        const receivedFiber = yield* observations.stream.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* Deferred.succeed(releaseInFlight, undefined);
        yield* Fiber.join(inFlightFiber);

        const knownAfterClear = yield* observations.known({
          repositoryKey: "github.com/owner/repo",
          branch: "fix-it",
          urls: ["https://github.com/owner/repo/pull/42", "https://github.com/owner/repo/pull/99"],
        });
        assert.deepStrictEqual(knownAfterClear, []);

        // New observations after clear still flow to both known() and subscribers.
        yield* observations.observe(Effect.void, () => [
          read({
            number: 100,
            title: "New account PR",
            url: "https://github.com/owner/repo/pull/100",
          }),
        ]);
        const streamed = Array.from(yield* Fiber.join(receivedFiber));
        assert.deepStrictEqual(
          streamed.map((entry) => ({ number: entry.number, title: entry.title })),
          [{ number: 100, title: "New account PR" }],
        );
      }),
  );

  it.effect(
    "matches custom-port Gitea repository keys without port collapse and excludes unconfirmed/fork branch matches",
    () =>
      Effect.gen(function* () {
        const observations = yield* make;
        yield* observations.observe(Effect.void, () => [
          {
            provider: "gitea",
            host: "git.corp.internal:8443",
            repository: "team/app",
            number: 12,
            title: "Custom port same-repo PR",
            url: "https://git.corp.internal:8443/team/app/pulls/12",
            headBranch: "feat/gitea",
            state: "open",
            isCrossRepository: false,
          },
          {
            provider: "gitea",
            host: "git.corp.internal",
            repository: "team/app",
            number: 13,
            title: "Default port same-repo PR",
            url: "https://git.corp.internal/team/app/pulls/13",
            headBranch: "feat/gitea",
            state: "open",
            isCrossRepository: false,
          },
          {
            provider: "gitea",
            host: "git.corp.internal:8443",
            repository: "team/app",
            number: 14,
            title: "Fork or indeterminate PR",
            url: "https://git.corp.internal:8443/team/app/pulls/14",
            headBranch: "feat/fork-only",
            state: "open",
          },
        ]);

        const port8443 = yield* observations.known({
          repositoryKey: "git.corp.internal:8443/team/app",
          branch: "feat/gitea",
          urls: [],
        });
        assert.deepStrictEqual(
          port8443.map((entry) => entry.number),
          [12],
        );

        const port443 = yield* observations.known({
          repositoryKey: "git.corp.internal/team/app",
          branch: "feat/gitea",
          urls: [],
        });
        assert.deepStrictEqual(
          port443.map((entry) => entry.number),
          [13],
        );

        // Omitted isCrossRepository must not match by branch on Gitea,
        // while an explicit PR URL (even with /files suffix) still matches.
        const unconfirmedByBranch = yield* observations.known({
          repositoryKey: "git.corp.internal:8443/team/app",
          branch: "feat/fork-only",
          urls: [],
        });
        assert.deepStrictEqual(unconfirmedByBranch, []);

        const byUrl = yield* observations.known({
          repositoryKey: "git.corp.internal:8443/team/app",
          branch: null,
          urls: ["https://git.corp.internal:8443/team/app/pulls/14/files"],
        });
        assert.deepStrictEqual(
          byUrl.map((entry) => entry.number),
          [14],
        );
      }),
  );
});
