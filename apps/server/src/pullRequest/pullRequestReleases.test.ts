// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";

import {
  compareSemver,
  makePullRequestReleaseTracker,
  parseLsRemoteOutput,
  parseSemverTag,
  releaseCommonDirKey,
} from "./pullRequestReleases.ts";

function git(cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...env,
    },
  }).trim();
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function commitFile(
  cwd: string,
  fileName: string,
  content: string,
  message: string,
  timestampSec: number,
): string {
  fs.writeFileSync(path.join(cwd, fileName), content);
  git(cwd, ["add", fileName]);
  const iso = new Date(timestampSec * 1000).toISOString();
  git(cwd, ["commit", "-m", message], {
    GIT_AUTHOR_DATE: iso,
    GIT_COMMITTER_DATE: iso,
  });
  return git(cwd, ["rev-parse", "HEAD"]);
}

function initRemoteAndClone(): {
  readonly root: string;
  readonly bareRemote: string;
  readonly cloneDir: string;
  readonly cleanup: () => void;
} {
  const root = makeTempDir("tl-pr-releases-");
  const bareRemote = path.join(root, "remote.git");
  const cloneDir = path.join(root, "work");
  fs.mkdirSync(bareRemote);
  git(bareRemote, ["init", "--bare", "--initial-branch=main"]);
  git(root, ["clone", bareRemote, cloneDir]);
  git(cloneDir, ["checkout", "-B", "main"]);
  return {
    root,
    bareRemote,
    cloneDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

it("shares release keys across Windows worktree path aliases and preserves POSIX case", () => {
  const main = path.win32.resolve("C:/Source/Repo", ".git");
  assert.equal(
    releaseCommonDirKey(main, "win32"),
    releaseCommonDirKey("c:/source/repo/.git", "win32"),
  );
  assert.notEqual(
    releaseCommonDirKey("/src/Repo/.git", "linux"),
    releaseCommonDirKey("/src/repo/.git", "linux"),
  );
});

describe("parseSemverTag and compareSemver", () => {
  it("parses stable and prerelease semver tags and rejects non-semver tags", () => {
    const stable = parseSemverTag("v0.13.2");
    assert.isNotNull(stable);
    assert.equal(stable?.kind, "stable");
    assert.equal(stable?.major, 0);
    assert.equal(stable?.minor, 13);
    assert.equal(stable?.patch, 2);

    const nightly = parseSemverTag("v0.14.0-nightly.20261208.437");
    assert.isNotNull(nightly);
    assert.equal(nightly?.kind, "prerelease");
    assert.deepEqual(nightly?.prerelease, ["nightly", "20261208", "437"]);

    const bare = parseSemverTag("1.2.0-rc.1");
    assert.isNotNull(bare);
    assert.equal(bare?.kind, "prerelease");

    assert.isNull(parseSemverTag("deploy-prod"));
    assert.isNull(parseSemverTag("v01.2.3"));
    assert.isNull(parseSemverTag("v1.2.3-01"));
    assert.isNotNull(parseSemverTag("v1.2.3-01a"));
    assert.isNull(parseSemverTag("nightly-20261208"));
  });

  it("orders semver tags per SemVer 2.0.0", () => {
    const a = parseSemverTag("v0.14.0-nightly.20261208.9")!;
    const b = parseSemverTag("v0.14.0-nightly.20261208.10")!;
    const stable = parseSemverTag("v0.14.0")!;
    assert.isBelow(compareSemver(a, b), 0);
    assert.isBelow(compareSemver(b, stable), 0);
  });
});

describe("parseLsRemoteOutput", () => {
  it("extracts symref default branch, heads, and peeled annotated tags", () => {
    const shaMain = "1".repeat(40);
    const shaTagObj = "2".repeat(40);
    const shaPeeled = "3".repeat(40);
    const shaLight = "4".repeat(40);
    const parsed = parseLsRemoteOutput(
      [
        `ref: refs/heads/main\tHEAD`,
        `${shaMain}\tHEAD`,
        `${shaMain}\trefs/heads/main`,
        `${shaTagObj}\trefs/tags/v0.13.2`,
        `${shaPeeled}\trefs/tags/v0.13.2^{}`,
        `${shaLight}\trefs/tags/v0.14.0-nightly.20261208.437`,
        `${shaLight}\trefs/tags/non-semver-bookmark`,
      ].join("\n"),
    );

    assert.equal(parsed.defaultBranch, "main");
    assert.equal(parsed.heads.get("main"), shaMain);
    assert.equal(parsed.tags.length, 2);
    assert.equal(parsed.tags.find((t) => t.tag === "v0.13.2")?.commitSha, shaPeeled);
    assert.equal(
      parsed.tags.find((t) => t.tag === "v0.14.0-nightly.20261208.437")?.commitSha,
      shaLight,
    );
  });
});

describe("makePullRequestReleaseTracker", () => {
  const projectId = ProjectId.make("proj-1");

  it.effect(
    "classifies unreleased, multiple prereleases, and stable commits while ignoring same-commit superseded prerelease and side-branch hotfix tags",
    () =>
      Effect.gen(function* () {
        const repo = initRemoteAndClone();
        try {
          const baseTime = 1_765_000_000;
          const c0 = commitFile(repo.cloneDir, "f.txt", "0", "c0", baseTime);
          const c1 = commitFile(repo.cloneDir, "f.txt", "1", "c1", baseTime + 60);
          // Same commit tagged with both stable v0.13.2 and superseded nightly .433
          git(repo.cloneDir, ["tag", "v0.13.2", c1]);
          git(repo.cloneDir, ["tag", "v0.13.3-nightly.20261206.433", c1]);

          // Side hotfix branch with a higher patch tag NOT on main's first-parent chain
          git(repo.cloneDir, ["checkout", "-b", "release/0.12", c0]);
          const hotfixSha = commitFile(repo.cloneDir, "hotfix.txt", "h", "hotfix", baseTime + 90);
          git(repo.cloneDir, ["tag", "v0.13.9", hotfixSha]);
          git(repo.cloneDir, ["checkout", "main"]);

          const c2 = commitFile(repo.cloneDir, "f.txt", "2", "c2", baseTime + 120);
          const c3 = commitFile(repo.cloneDir, "f.txt", "3", "c3", baseTime + 180);
          git(repo.cloneDir, ["tag", "v0.14.0-nightly.20261208.436", c3]);

          const c4 = commitFile(repo.cloneDir, "f.txt", "4", "c4", baseTime + 240);
          commitFile(repo.cloneDir, "f.txt", "5", "c5", baseTime + 300);
          const c6 = commitFile(repo.cloneDir, "f.txt", "6", "c6", baseTime + 360);
          git(repo.cloneDir, ["tag", "v0.14.0-nightly.20261208.437", c6]);

          const c7 = commitFile(repo.cloneDir, "f.txt", "7", "c7", baseTime + 420);

          git(repo.cloneDir, ["push", "-u", "origin", "main", "release/0.12", "--tags"]);

          const tracker = yield* makePullRequestReleaseTracker();
          const state = yield* tracker.resolveForProject({
            projectId,
            workspaceRoot: repo.cloneDir,
            remoteName: "origin",
          });
          assert.isNotNull(state);
          const resolved = state!;

          assert.equal(resolved.track.defaultBranch, "main");
          assert.equal(resolved.track.headSha, c7);
          assert.equal(resolved.track.unreleasedCommitCount, 1);
          assert.equal(resolved.track.prereleaseCommitCount, 5);
          assert.equal(resolved.track.latestStable?.tag, "v0.13.2");
          assert.equal(resolved.track.latestStable?.commitIndex, 6);
          assert.deepEqual(
            resolved.track.prereleases.map((p) => ({
              tag: p.tag,
              commitIndex: p.commitIndex,
              commitCount: p.commitCount,
            })),
            [
              { tag: "v0.14.0-nightly.20261208.437", commitIndex: 1, commitCount: 3 },
              { tag: "v0.14.0-nightly.20261208.436", commitIndex: 4, commitCount: 2 },
            ],
          );

          const rUnreleased = yield* resolved.classify({
            baseBranch: "main",
            mergeCommitShas: [c7],
          });
          assert.deepEqual(rUnreleased.release, { channel: "unreleased", commitIndex: 0 });

          // Short 12-char Bitbucket-style SHA resolves cleanly
          const rNightly437 = yield* resolved.classify({
            baseBranch: "main",
            mergeCommitShas: [c4.slice(0, 12)],
          });
          assert.equal(rNightly437.mergeCommitSha, c4);
          assert.deepEqual(rNightly437.release, {
            channel: "prerelease",
            tag: "v0.14.0-nightly.20261208.437",
            commitIndex: 3,
          });

          const rNightly436 = yield* resolved.classify({
            baseBranch: "main",
            mergeCommitShas: [c2],
          });
          assert.deepEqual(rNightly436.release, {
            channel: "prerelease",
            tag: "v0.14.0-nightly.20261208.436",
            commitIndex: 5,
          });

          const rStable = yield* resolved.classify({
            baseBranch: "main",
            mergeCommitShas: [c1],
          });
          assert.deepEqual(rStable.release, {
            channel: "stable",
            tag: "v0.13.2",
            commitIndex: 6,
          });

          // Non-default branch PR stays untagged
          const rOtherBranch = yield* resolved.classify({
            baseBranch: "release/0.12",
            mergeCommitShas: [hotfixSha],
          });
          assert.isUndefined(rOtherBranch.release);
        } finally {
          repo.cleanup();
        }
      }),
  );

  it.effect(
    "preserves local-only tags even with fetch.prune=true and fetch.pruneTags=true, and ignores upstream tags on an untagged fork",
    () =>
      Effect.gen(function* () {
        const repo = initRemoteAndClone();
        const upstreamBare = path.join(repo.root, "upstream.git");
        const secondClone = path.join(repo.root, "second");
        try {
          fs.mkdirSync(upstreamBare);
          git(upstreamBare, ["init", "--bare", "--initial-branch=main"]);
          git(repo.cloneDir, ["remote", "add", "upstream", upstreamBare]);
          git(repo.cloneDir, ["config", "fetch.prune", "true"]);
          git(repo.cloneDir, ["config", "fetch.pruneTags", "true"]);

          const baseTime = 1_765_100_000;
          const c0 = commitFile(repo.cloneDir, "a.txt", "0", "init", baseTime);
          git(repo.cloneDir, ["push", "-u", "origin", "main"]);
          git(repo.cloneDir, ["push", "upstream", "main"]);

          // Tag exists locally and on upstream, NOT on origin (fork)
          git(repo.cloneDir, ["tag", "v1.0.0", c0]);
          git(repo.cloneDir, ["push", "upstream", "v1.0.0"]);
          git(repo.cloneDir, ["tag", "v9.9.9-local-only", c0]);

          // Advance origin from another clone so our fetch path actually executes
          git(repo.root, ["clone", repo.bareRemote, secondClone]);
          git(secondClone, ["checkout", "main"]);
          commitFile(secondClone, "b.txt", "1", "remote advance", baseTime + 60);
          git(secondClone, ["push", "origin", "main"]);

          const tracker = yield* makePullRequestReleaseTracker();
          const forkState = yield* tracker.resolveForProject({
            projectId,
            workspaceRoot: repo.cloneDir,
            remoteName: "origin",
          });
          // Origin has zero tags, so untagged fork returns null (does not inherit upstream v1.0.0)
          assert.isNull(forkState);

          // Local-only tag MUST still exist
          const localTags = git(repo.cloneDir, ["tag", "--list"]).split(/\r?\n/u);
          assert.include(localTags, "v9.9.9-local-only");
        } finally {
          repo.cleanup();
        }
      }),
  );

  it.effect(
    "prefers merge_commit_sha over squash_commit_sha on GitLab merge-commit + squash repos",
    () =>
      Effect.gen(function* () {
        const repo = initRemoteAndClone();
        try {
          const baseTime = 1_765_200_000;
          const c0 = commitFile(repo.cloneDir, "a.txt", "0", "base", baseTime);
          git(repo.cloneDir, ["tag", "v1.0.0", c0]);

          // Simulate GitLab squash + merge commit: squashed commit sits on second parent
          git(repo.cloneDir, ["checkout", "-b", "feat/gl"]);
          const squashSha = commitFile(
            repo.cloneDir,
            "feat.txt",
            "1",
            "squashed feature",
            baseTime + 60,
          );
          git(repo.cloneDir, ["checkout", "main"]);
          git(repo.cloneDir, ["merge", "--no-ff", "feat/gl", "-m", "Merge branch feat/gl"]);
          const mergeCommitSha = git(repo.cloneDir, ["rev-parse", "HEAD"]);
          git(repo.cloneDir, ["push", "-u", "origin", "main", "--tags"]);

          const tracker = yield* makePullRequestReleaseTracker();
          const state = yield* tracker.resolveForProject({
            projectId,
            workspaceRoot: repo.cloneDir,
            remoteName: "origin",
          });
          assert.isNotNull(state);

          // merge_commit_sha is on main's first-parent chain (index 0)
          const classified = yield* state!.classify({
            baseBranch: "main",
            mergeCommitShas: [mergeCommitSha, squashSha],
          });
          assert.equal(classified.mergeCommitSha, mergeCommitSha);
          assert.deepEqual(classified.release, { channel: "unreleased", commitIndex: 0 });
        } finally {
          repo.cleanup();
        }
      }),
  );

  it.effect("invalidating project cache picks up a newly pushed remote tag immediately", () =>
    Effect.gen(function* () {
      const repo = initRemoteAndClone();
      const publisherClone = path.join(repo.root, "publisher");
      try {
        const baseTime = 1_765_300_000;
        const c0 = commitFile(repo.cloneDir, "a.txt", "0", "base", baseTime);
        git(repo.cloneDir, ["tag", "v1.0.0", c0]);
        const c1 = commitFile(repo.cloneDir, "a.txt", "1", "next", baseTime + 60);
        git(repo.cloneDir, ["push", "-u", "origin", "main", "--tags"]);

        const tracker = yield* makePullRequestReleaseTracker();
        const [first, ...others] = yield* Effect.all(
          Array.from({ length: 4 }, () =>
            tracker.resolveForProject({
              projectId,
              workspaceRoot: repo.cloneDir,
              remoteName: "origin",
            }),
          ),
          { concurrency: "unbounded" },
        );
        for (const other of others) assert.strictEqual(other, first);
        assert.equal(first?.track.unreleasedCommitCount, 1);
        const project = { projectId, workspaceRoot: repo.cloneDir, remoteName: "origin" };
        const missing = yield* tracker.resolveForProject(project, {
          expectedShas: ["a".repeat(40)],
        });
        assert.strictEqual(missing, first);

        // Another machine tags c1 as a nightly and pushes to origin
        git(repo.root, ["clone", repo.bareRemote, publisherClone]);
        git(publisherClone, ["tag", "v1.0.1-nightly.20261208.1", c1]);
        git(publisherClone, ["push", "origin", "v1.0.1-nightly.20261208.1"]);

        // A successful snapshot stays fresh across the next few page polls.
        yield* TestClock.adjust("4 minutes");
        const cached = yield* tracker.resolveForProject({
          projectId,
          workspaceRoot: repo.cloneDir,
          remoteName: "origin",
        });
        assert.equal(cached?.track.unreleasedCommitCount, 1);

        // A refresh from a linked worktree also invalidates the main checkout.
        const linked = path.join(repo.root, "linked");
        git(repo.cloneDir, ["worktree", "add", "--detach", linked, "HEAD"]);
        yield* tracker.invalidateProjects([{ workspaceRoot: linked, remoteName: "origin" }]);
        const refreshed = yield* tracker.resolveForProject({
          projectId,
          workspaceRoot: repo.cloneDir,
          remoteName: "origin",
        });
        assert.equal(refreshed?.track.unreleasedCommitCount, 0);
        assert.equal(refreshed?.track.prereleases[0]?.tag, "v1.0.1-nightly.20261208.1");
      } finally {
        repo.cleanup();
      }
    }),
  );

  it.effect(
    "holds a failed remote read through missing SHA probes and recovers after a minute",
    () =>
      Effect.gen(function* () {
        const repo = initRemoteAndClone();
        try {
          const sha = commitFile(repo.cloneDir, "a.txt", "0", "base", 1_765_300_000);
          git(repo.cloneDir, ["tag", "v1.0.0", sha]);
          git(repo.cloneDir, ["push", "-u", "origin", "main", "--tags"]);
          const tracker = yield* makePullRequestReleaseTracker();
          const project = { projectId, workspaceRoot: repo.cloneDir, remoteName: "origin" };
          git(repo.cloneDir, ["remote", "set-url", "origin", path.join(repo.root, "missing.git")]);
          let failures = 0;
          const onRefreshFailure = () => {
            failures++;
          };
          const local = yield* tracker.resolveForProject(project, { onRefreshFailure });
          assert.equal(failures, 1);
          assert.equal(local?.track.latestStable?.tag, "v1.0.0");
          git(repo.cloneDir, ["remote", "set-url", "origin", repo.bareRemote]);
          git(repo.cloneDir, ["tag", "v1.0.1", sha]);
          git(repo.cloneDir, ["push", "origin", "v1.0.1"]);
          yield* TestClock.adjust("15 seconds");
          const held = yield* tracker.resolveForProject(project, {
            expectedShas: ["b".repeat(40)],
          });
          assert.strictEqual(held, local);
          yield* TestClock.adjust("45 seconds");
          const recovered = yield* tracker.resolveForProject(project, { onRefreshFailure });
          assert.equal(failures, 1);
          assert.equal(recovered?.track.latestStable?.tag, "v1.0.1");
        } finally {
          repo.cleanup();
        }
      }),
  );

  it.effect("discovers non-main default branches like trunk via ls-remote HEAD symref", () =>
    Effect.gen(function* () {
      const root = makeTempDir("tl-pr-releases-trunk-");
      const bareRemote = path.join(root, "remote.git");
      const cloneDir = path.join(root, "work");
      try {
        fs.mkdirSync(bareRemote);
        git(bareRemote, ["init", "--bare", "--initial-branch=trunk"]);
        git(root, ["clone", bareRemote, cloneDir]);
        git(cloneDir, ["checkout", "-B", "trunk"]);
        const baseTime = 1_765_400_000;
        const c0 = commitFile(cloneDir, "a.txt", "0", "base", baseTime);
        git(cloneDir, ["tag", "v2.0.0", c0]);
        const c1 = commitFile(cloneDir, "a.txt", "1", "next", baseTime + 60);
        git(cloneDir, ["push", "-u", "origin", "trunk", "--tags"]);
        try {
          git(cloneDir, ["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
        } catch {
          // Already absent on a fresh empty clone.
        }

        const tracker = yield* makePullRequestReleaseTracker();
        const state = yield* tracker.resolveForProject({
          projectId,
          workspaceRoot: cloneDir,
          remoteName: "origin",
        });
        assert.isNotNull(state);
        assert.equal(state?.track.defaultBranch, "trunk");
        assert.equal(state?.track.unreleasedCommitCount, 1);
        assert.equal(state?.track.latestStable?.tag, "v2.0.0");

        const classified = yield* state!.classify({
          baseBranch: "trunk",
          mergeCommitShas: [c1],
        });
        assert.deepEqual(classified.release, { channel: "unreleased", commitIndex: 0 });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect(
    "counts the latest stable release from the one before it, and keeps older releases out of its bucket",
    () =>
      Effect.gen(function* () {
        const repo = initRemoteAndClone();
        const publisherClone = path.join(repo.root, "publisher");
        try {
          const baseTime = 1_765_500_000;
          const c0 = commitFile(repo.cloneDir, "f.txt", "0", "c0", baseTime);
          git(repo.cloneDir, ["tag", "v1.0.0", c0]);
          const c1 = commitFile(repo.cloneDir, "f.txt", "1", "c1", baseTime + 60);
          git(repo.cloneDir, ["push", "-u", "origin", "main", "--tags"]);
          // v1.0.1 was cut on a release branch from another computer, so its
          // tag is not on main and this clone has never seen its commit.
          git(repo.root, ["clone", repo.bareRemote, publisherClone]);
          git(publisherClone, ["checkout", "-b", "release/1.0"]);
          const patch = commitFile(publisherClone, "patch.txt", "p", "patch", baseTime + 90);
          git(publisherClone, ["tag", "v1.0.1", patch]);
          git(publisherClone, ["push", "origin", "release/1.0", "--tags"]);
          const c2 = commitFile(repo.cloneDir, "f.txt", "2", "c2", baseTime + 120);
          const c3 = commitFile(repo.cloneDir, "f.txt", "3", "c3", baseTime + 180);
          git(repo.cloneDir, ["tag", "v1.1.0", c3]);
          const c4 = commitFile(repo.cloneDir, "f.txt", "4", "c4", baseTime + 240);
          git(repo.cloneDir, ["push", "origin", "main", "--tags"]);

          const tracker = yield* makePullRequestReleaseTracker();
          const state = (yield* tracker.resolveForProject({
            projectId,
            workspaceRoot: repo.cloneDir,
            remoteName: "origin",
          }))!;
          assert.equal(state.track.latestStable?.tag, "v1.1.0");
          assert.equal(state.track.latestStable?.commitCount, 2);

          const releaseOf = (sha: string) =>
            state
              .classify({ baseBranch: "main", mergeCommitShas: [sha] })
              .pipe(Effect.map(({ release }) => release));
          assert.deepEqual(yield* releaseOf(c2), {
            channel: "stable",
            tag: "v1.1.0",
            commitIndex: 2,
          });
          assert.deepEqual(yield* releaseOf(c1), {
            channel: "stable",
            tag: "v1.0.1",
            commitIndex: 3,
            superseded: true,
          });
          assert.deepEqual(yield* releaseOf(c0), {
            channel: "stable",
            tag: "v1.0.0",
            commitIndex: 4,
            superseded: true,
          });

          const stable = (yield* state.readBucket("stable"))!;
          assert.isBelow(Date.parse(stable.mergedSince), (baseTime + 120) * 1000);
          assert.isAbove(Date.parse(stable.mergedUntil), (baseTime + 180) * 1000);
          assert.deepEqual(stable.place([c2.slice(0, 12)]), {
            mergeCommitSha: c2,
            release: { channel: "stable", tag: "v1.1.0", commitIndex: 2 },
          });
          assert.isNull(stable.place([c1]));
          assert.isNull(stable.place([c4]));
          assert.isNotNull((yield* state.readBucket("unreleased"))?.place([c4]) ?? null);
          assert.isNull(yield* state.readBucket("prerelease"));
        } finally {
          repo.cleanup();
        }
      }),
  );
});
