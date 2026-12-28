// @effect-diagnostics nodeBuiltinImport:off
import { execFile } from "node:child_process";
import * as path from "node:path";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  type ProjectId,
  type PullRequestEntryRelease,
  type PullRequestProjectReleaseTrack,
  PullRequestReleaseChannel,
} from "@threadlines/contracts";
import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";
import { pullRequestReleaseBucketRange } from "@threadlines/shared/pullRequestReleases";
import { resolveCommandPath } from "@threadlines/shared/shell";

const RELEASE_REFRESH_TTL_MS = Duration.toMillis(Duration.minutes(5));
const FAILED_REFRESH_TTL_MS = Duration.toMillis(Duration.seconds(60));
const MISSING_SHA_REFETCH_COOLDOWN_MS = Duration.toMillis(Duration.seconds(10));
const REMOTE_COMMAND_TIMEOUT_MS = 5_000;
const LOCAL_COMMAND_TIMEOUT_MS = 5_000;
const FIRST_PARENT_WALK_LIMIT = 500;
/** Earlier stable tags off the default branch that Git measures, newest version first. */
const RELEASE_BRANCH_TAG_READS = 5;
/**
 * A pull request merges when its commit reaches the branch, which can be after
 * the commit was made (a merge queue tests it first). The window a host is
 * asked about is widened by these, and the commits decide what stays.
 */
const BUCKET_WINDOW_BEFORE_SEC = 60 * 60;
const BUCKET_WINDOW_AFTER_SEC = 24 * 60 * 60;
const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const DEFAULT_BASE_BRANCH_CANDIDATES = ["main", "master"] as const;

function buildBackgroundGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GCM_INTERACTIVE: "Never",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    SSH_ASKPASS_REQUIRE: "never",
  };
}

const SEMVER_TAG_PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

export interface ParsedSemverTag {
  readonly tag: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: ReadonlyArray<string>;
  readonly kind: "stable" | "prerelease";
}

export interface RemoteTagRef {
  readonly tag: string;
  readonly parsed: ParsedSemverTag;
  readonly commitSha: string;
  /** Local annotated/commit creator timestamp in seconds, when read from local refs. */
  readonly creatorTimeSec?: number;
}

export interface LsRemoteSnapshot {
  readonly defaultBranch: string | null;
  readonly heads: ReadonlyMap<string, string>;
  readonly tags: ReadonlyArray<RemoteTagRef>;
}

export interface PullRequestReleaseProjectInput {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly remoteName: string;
  readonly preferredDefaultBranch?: string | null;
}

export interface PullRequestReleaseEntryInput {
  readonly baseBranch: string;
  readonly mergeCommitShas?: ReadonlyArray<string>;
}

/** Git knows how many commits a bucket has but could not list them. */
export class PullRequestReleaseReadError extends Schema.TaggedError<PullRequestReleaseReadError>()(
  "PullRequestReleaseReadError",
  { channel: PullRequestReleaseChannel },
) {}

/** The commits in one release bucket, and when a host should be asked about them. */
export interface PullRequestReleaseBucketCommits {
  readonly commitCount: number;
  /** ISO times around when the bucket's pull requests merged. */
  readonly mergedSince: string;
  readonly mergedUntil: string;
  /** Where a pull request sits in the bucket, or null when none of its commits are in it. */
  readonly place: (mergeCommitShas: ReadonlyArray<string>) => {
    readonly mergeCommitSha: string;
    readonly release: PullRequestEntryRelease;
  } | null;
}

export interface ResolvedProjectReleaseState {
  readonly track: PullRequestProjectReleaseTrack;
  /** Null for a bucket with no commits, or one Git could not count. */
  readonly readBucket: (
    channel: PullRequestReleaseChannel,
  ) => Effect.Effect<PullRequestReleaseBucketCommits | null, PullRequestReleaseReadError>;
  readonly classify: (entry: PullRequestReleaseEntryInput) => Effect.Effect<{
    readonly mergeCommitSha?: string;
    readonly release?: PullRequestEntryRelease;
  }>;
}

export interface PullRequestReleaseTrackerShape {
  readonly resolveForProject: (
    project: PullRequestReleaseProjectInput,
    options?: {
      /** The caller can shorten its own cache lifetime even when local tags provide a fallback. */
      readonly onRefreshFailure?: () => void;
      readonly force?: boolean;
      readonly expectedShas?: ReadonlyArray<string>;
    },
  ) => Effect.Effect<ResolvedProjectReleaseState | null>;
  readonly invalidateProjects: (
    projects?: ReadonlyArray<Pick<PullRequestReleaseProjectInput, "workspaceRoot" | "remoteName">>,
  ) => Effect.Effect<void>;
}

export class PullRequestReleaseTracker extends Context.Service<
  PullRequestReleaseTracker,
  PullRequestReleaseTrackerShape
>()("threadlines/pullRequest/PullRequestReleaseTracker") {}

export function parseSemverTag(tag: string): ParsedSemverTag | null {
  const match = SEMVER_TAG_PATTERN.exec(tag.trim());
  if (!match) {
    return null;
  }
  const [, majorRaw, minorRaw, patchRaw, prereleaseRaw] = match;
  if (!majorRaw || !minorRaw || !patchRaw) {
    return null;
  }
  const prerelease = prereleaseRaw ? prereleaseRaw.split(".") : [];
  if (prerelease.some((part) => part.length === 0 || /^0\d+$/u.test(part))) {
    return null;
  }
  return {
    tag: tag.trim(),
    major: Number(majorRaw),
    minor: Number(minorRaw),
    patch: Number(patchRaw),
    prerelease,
    kind: prerelease.length > 0 ? "prerelease" : "stable",
  };
}

function isNumericIdentifier(part: string): boolean {
  return /^(0|[1-9]\d*)$/u.test(part);
}

/** Standard SemVer 2.0.0 comparison (< 0 when left < right). */
export function compareSemver(left: ParsedSemverTag, right: ParsedSemverTag): number {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;

  if (left.prerelease.length === 0 && right.prerelease.length === 0) {
    return 0;
  }
  if (left.prerelease.length === 0) return 1;
  if (right.prerelease.length === 0) return -1;

  const shared = Math.min(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < shared; i += 1) {
    const lPart = left.prerelease[i]!;
    const rPart = right.prerelease[i]!;
    if (lPart === rPart) continue;
    const lNum = isNumericIdentifier(lPart);
    const rNum = isNumericIdentifier(rPart);
    if (lNum && rNum) {
      return Number(lPart) - Number(rPart);
    }
    if (lNum !== rNum) {
      return lNum ? -1 : 1;
    }
    return lPart < rPart ? -1 : 1;
  }

  return left.prerelease.length - right.prerelease.length;
}

/**
 * Parses `git ls-remote --symref --heads --tags <remote>` output into the
 * remote's default branch, head SHAs, and peeled semver tags.
 */
export function parseLsRemoteOutput(stdout: string): LsRemoteSnapshot {
  let defaultBranch: string | null = null;
  const heads = new Map<string, string>();
  const rawTags = new Map<string, string>();
  const peeledTags = new Map<string, string>();

  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;

    if (line.startsWith("ref: ")) {
      const tabIndex = line.indexOf("\t");
      if (tabIndex === -1) continue;
      const targetRef = line.slice("ref: ".length, tabIndex).trim();
      const symName = line.slice(tabIndex + 1).trim();
      if (symName === "HEAD" && targetRef.startsWith("refs/heads/")) {
        defaultBranch = targetRef.slice("refs/heads/".length);
      }
      continue;
    }

    const tabIndex = line.indexOf("\t");
    if (tabIndex === -1) continue;
    const sha = line.slice(0, tabIndex).trim().toLowerCase();
    const refName = line.slice(tabIndex + 1).trim();
    if (!/^[0-9a-f]{40}$/u.test(sha)) continue;

    if (refName.startsWith("refs/heads/")) {
      heads.set(refName.slice("refs/heads/".length), sha);
      continue;
    }

    if (refName.startsWith("refs/tags/")) {
      const rest = refName.slice("refs/tags/".length);
      if (rest.endsWith("^{}")) {
        peeledTags.set(rest.slice(0, -3), sha);
      } else {
        rawTags.set(rest, sha);
      }
    }
  }

  const tags: RemoteTagRef[] = [];
  for (const [tag, rawSha] of rawTags) {
    const parsed = parseSemverTag(tag);
    if (!parsed) continue;
    const commitSha = peeledTags.get(tag) ?? rawSha;
    tags.push({ tag, parsed, commitSha });
  }

  return { defaultBranch, heads, tags };
}

function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
  options?: { readonly timeoutMs?: number },
): Effect.Effect<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  // A Mac without Apple's developer tools has only a stand-in for git, which
  // opens their installer; the lookup leaves it out.
  const git = process.platform === "darwin" ? resolveCommandPath("git") : "git";
  if (git === null) return Effect.succeed({ exitCode: 1, stdout: "", stderr: "" });
  return Effect.callback((resume) => {
    const child = execFile(
      git,
      args,
      {
        cwd,
        env: buildBackgroundGitEnv(),
        timeout: options?.timeoutMs ?? LOCAL_COMMAND_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resume(Effect.succeed({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) }));
          return;
        }
        const code =
          typeof (error as { readonly code?: unknown }).code === "number"
            ? (error as { readonly code: number }).code
            : 1;
        resume(Effect.succeed({ exitCode: code, stdout: String(stdout), stderr: String(stderr) }));
      },
    );

    return Effect.sync(() => {
      if (!child.killed) {
        child.kill();
      }
    });
  });
}

function runGitStdout(
  cwd: string,
  args: ReadonlyArray<string>,
  options?: { readonly timeoutMs?: number },
): Effect.Effect<string | null> {
  return runGit(cwd, args, options).pipe(
    Effect.map((result) => (result.exitCode === 0 ? result.stdout : null)),
  );
}

function unixSecondsToIso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

interface RefreshCacheEntry {
  readonly refreshedAtMs: number;
  readonly failed: boolean;
  readonly projects: Map<string, Effect.Effect<ResolvedProjectReleaseState | null>>;
  readonly remoteSnapshot: LsRemoteSnapshot | null;
}

interface WalkCommit {
  readonly sha: string;
  readonly committedAtSec: number;
  readonly index: number;
}

// Git for Windows can spell the shared directory differently across worktrees.
// Only map keys use this form. Git commands keep the resolved path.
export function releaseCommonDirKey(gitCommonDir: string, platform = process.platform): string {
  return platform === "win32" ? normalizeFilesystemPathForComparison(gitCommonDir) : gitCommonDir;
}

function releaseRefreshKey(gitCommonDir: string, remoteName: string): string {
  return `${releaseCommonDirKey(gitCommonDir)}\0${remoteName}`;
}

/** The first candidate found among `commits`, by full SHA or an unambiguous short one. */
function findCommit<C extends { readonly sha: string }>(
  candidates: ReadonlyArray<string>,
  commits: ReadonlyArray<C>,
  bySha: ReadonlyMap<string, C>,
): C | null {
  for (const rawCandidate of candidates) {
    const candidate = rawCandidate.trim().toLowerCase();
    if (candidate.length === 0) continue;
    const exact = bySha.get(candidate);
    if (exact !== undefined) return exact;
    if (candidate.length >= 7 && candidate.length < 40 && /^[0-9a-f]+$/u.test(candidate)) {
      const matches = commits.filter((commit) => commit.sha.startsWith(candidate));
      if (matches.length === 1) return matches[0]!;
    }
  }
  return null;
}

function parseWalk(stdout: string, startIndex = 0): ReadonlyArray<WalkCommit> {
  const commits: WalkCommit[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    if (line.length === 0) continue;
    const [shaRaw, timeRaw] = line.split("\0");
    const sha = shaRaw?.trim().toLowerCase() ?? "";
    const committedAtSec = Number(timeRaw ?? "");
    if (!/^[0-9a-f]{40}$/u.test(sha) || !Number.isFinite(committedAtSec)) continue;
    commits.push({ sha, committedAtSec, index: startIndex + commits.length });
  }
  return commits;
}

export function makePullRequestReleaseTracker(): Effect.Effect<PullRequestReleaseTrackerShape> {
  return Effect.sync(() => {
    const refreshCache = new Map<string, RefreshCacheEntry>();
    const commonDirPermits = new Map<string, Semaphore.Semaphore>();

    const permitForCommonDir = (gitCommonDir: string): Semaphore.Semaphore => {
      const key = releaseCommonDirKey(gitCommonDir);
      let existing = commonDirPermits.get(key);
      if (!existing) {
        existing = Semaphore.makeUnsafe(1);
        commonDirPermits.set(key, existing);
      }
      return existing;
    };

    const resolveGitCommonDir = (cwd: string): Effect.Effect<string | null> =>
      runGitStdout(cwd, ["rev-parse", "--git-common-dir"]).pipe(
        Effect.map((raw) => {
          const trimmed = raw?.trim() ?? "";
          if (trimmed.length === 0) return null;
          return path.resolve(cwd, trimmed);
        }),
      );

    const resolveRemoteDefaultBranchLocal = (
      cwd: string,
      remoteName: string,
    ): Effect.Effect<string | null> =>
      runGitStdout(cwd, [
        "symbolic-ref",
        "--quiet",
        "--short",
        `refs/remotes/${remoteName}/HEAD`,
      ]).pipe(
        Effect.map((raw) => {
          const trimmed = raw?.trim() ?? "";
          const prefix = `${remoteName}/`;
          if (trimmed.startsWith(prefix) && trimmed.length > prefix.length) {
            return trimmed.slice(prefix.length);
          }
          return null;
        }),
      );

    const resolveRefCommitSha = (cwd: string, ref: string): Effect.Effect<string | null> =>
      runGitStdout(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).pipe(
        Effect.map((raw) => {
          const trimmed = raw?.trim().toLowerCase() ?? "";
          return /^[0-9a-f]{40}$/u.test(trimmed) ? trimmed : null;
        }),
      );

    const isAncestor = (
      cwd: string,
      ancestorSha: string,
      descendantSha: string,
    ): Effect.Effect<boolean> =>
      runGit(cwd, ["merge-base", "--is-ancestor", ancestorSha, descendantSha]).pipe(
        Effect.map((result) => result.exitCode === 0),
      );

    const countFirstParentCommits = (
      cwd: string,
      rangeSpec: string,
    ): Effect.Effect<number | null> =>
      runGitStdout(cwd, ["rev-list", "--first-parent", "--count", rangeSpec]).pipe(
        Effect.map((raw) => {
          // A failed read is not a count of zero, which is what Number("") says.
          const parsed = Number.parseInt(raw?.trim() ?? "", 10);
          return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
        }),
      );

    /**
     * Brings in the commit of a tag this clone does not hold, without writing
     * the tag itself: the default branch is fetched without its tags, so one
     * made on a release branch elsewhere is missing here.
     */
    const fetchTagCommit = (cwd: string, remoteName: string, tag: string): Effect.Effect<boolean> =>
      runGit(
        cwd,
        [
          "-c",
          "gc.auto=0",
          "fetch",
          "--quiet",
          "--no-write-fetch-head",
          "--no-tags",
          "--no-prune",
          remoteName,
          `refs/tags/${tag}`,
        ],
        { timeoutMs: REMOTE_COMMAND_TIMEOUT_MS },
      ).pipe(Effect.map((result) => result.exitCode === 0));

    const readCommitTimestampSec = (cwd: string, sha: string): Effect.Effect<number | null> =>
      runGitStdout(cwd, ["show", "-s", "--format=%ct", sha]).pipe(
        Effect.map((raw) => {
          const parsed = Number(raw?.trim() ?? "");
          return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
        }),
      );

    const readLocalSemverTags = (cwd: string): Effect.Effect<ReadonlyArray<RemoteTagRef>> =>
      runGitStdout(cwd, [
        "for-each-ref",
        "--format=%(refname:short)%00%(objectname)%00%(*objectname)%00%(creatordate:unix)",
        "refs/tags/v[0-9]*",
        "refs/tags/[0-9]*",
      ]).pipe(
        Effect.map((stdout) => {
          if (!stdout) return [];
          const tags: RemoteTagRef[] = [];
          for (const line of stdout.split(/\r?\n/u)) {
            if (line.length === 0) continue;
            const [tag, objSha, peeledSha, creatorSecRaw] = line.split("\0");
            if (!tag || !objSha) continue;
            const parsed = parseSemverTag(tag);
            if (!parsed) continue;
            const commitSha = (peeledSha && peeledSha.length > 0 ? peeledSha : objSha)
              .trim()
              .toLowerCase();
            if (!/^[0-9a-f]{40}$/u.test(commitSha)) continue;
            const creatorSec = Number(creatorSecRaw ?? "");
            tags.push({
              tag,
              parsed,
              commitSha,
              ...(Number.isFinite(creatorSec) && creatorSec > 0
                ? { creatorTimeSec: creatorSec }
                : {}),
            });
          }
          return tags;
        }),
      );

    const readLocalTagTimestamps = (cwd: string): Effect.Effect<ReadonlyMap<string, number>> =>
      runGitStdout(cwd, [
        "for-each-ref",
        "--format=%(refname:short)%00%(creatordate:unix)",
        "refs/tags/v[0-9]*",
        "refs/tags/[0-9]*",
      ]).pipe(
        Effect.map((stdout) => {
          const map = new Map<string, number>();
          if (!stdout) return map;
          for (const line of stdout.split(/\r?\n/u)) {
            if (line.length === 0) continue;
            const [tag, secRaw] = line.split("\0");
            const sec = Number(secRaw ?? "");
            if (tag && Number.isFinite(sec) && sec > 0) {
              map.set(tag, sec);
            }
          }
          return map;
        }),
      );

    const listRemoteNames = (cwd: string): Effect.Effect<ReadonlyArray<string>> =>
      runGitStdout(cwd, ["remote"]).pipe(
        Effect.map((stdout) =>
          (stdout ?? "")
            .split(/\r?\n/u)
            .map((name) => name.trim())
            .filter((name) => name.length > 0),
        ),
      );

    const refreshRemote = (input: {
      readonly cwd: string;
      readonly gitCommonDir: string;
      readonly remoteName: string;
      readonly preferredDefaultBranch: string | null;
      readonly force: boolean;
      readonly expectedShas: ReadonlyArray<string>;
    }): Effect.Effect<RefreshCacheEntry> =>
      Effect.gen(function* () {
        const cacheKey = releaseRefreshKey(input.gitCommonDir, input.remoteName);
        const nowMs = yield* Clock.currentTimeMillis;
        const cached = refreshCache.get(cacheKey);

        let needsMissingShaRefresh = false;
        if (
          !input.force &&
          cached !== undefined &&
          !cached.failed &&
          nowMs - cached.refreshedAtMs < RELEASE_REFRESH_TTL_MS &&
          nowMs - cached.refreshedAtMs >= MISSING_SHA_REFETCH_COOLDOWN_MS &&
          input.expectedShas.length > 0
        ) {
          // If a brand-new merged PR's commit is not yet present locally, allow
          // one early refresh past the short cooldown.
          for (const sha of input.expectedShas.slice(0, 5)) {
            const exists = yield* resolveRefCommitSha(input.cwd, sha);
            if (exists === null) {
              needsMissingShaRefresh = true;
              break;
            }
          }
        }

        if (
          !input.force &&
          !needsMissingShaRefresh &&
          cached !== undefined &&
          nowMs - cached.refreshedAtMs <
            (cached.failed ? FAILED_REFRESH_TTL_MS : RELEASE_REFRESH_TTL_MS)
        ) {
          return cached;
        }

        const lsRemoteStdout = yield* runGitStdout(
          input.cwd,
          ["ls-remote", "--symref", input.remoteName, "HEAD", "refs/heads/*", "refs/tags/*"],
          { timeoutMs: REMOTE_COMMAND_TIMEOUT_MS },
        );

        if (lsRemoteStdout === null) {
          // Preserve a previously observed remote snapshot (for example, an
          // untagged fork seen online earlier) instead of falling back to
          // local refs/tags/* while offline.
          const preservedSnapshot = cached?.remoteSnapshot ?? null;
          const entry: RefreshCacheEntry = {
            refreshedAtMs: yield* Clock.currentTimeMillis,
            projects: new Map(),
            failed: true,
            remoteSnapshot: preservedSnapshot,
          };
          refreshCache.set(cacheKey, entry);
          return entry;
        }

        const snapshot = parseLsRemoteOutput(lsRemoteStdout);
        const branchName =
          input.preferredDefaultBranch ??
          snapshot.defaultBranch ??
          (yield* resolveRemoteDefaultBranchLocal(input.cwd, input.remoteName)) ??
          DEFAULT_BASE_BRANCH_CANDIDATES.find((candidate) => snapshot.heads.has(candidate)) ??
          null;

        let failed = false;
        if (branchName !== null) {
          const remoteHeadSha = snapshot.heads.get(branchName) ?? null;
          const localRemoteRef = `refs/remotes/${input.remoteName}/${branchName}`;
          const localRemoteSha = yield* resolveRefCommitSha(input.cwd, localRemoteRef);

          if (remoteHeadSha !== null && remoteHeadSha !== localRemoteSha) {
            const fetchCwd =
              path.basename(input.gitCommonDir) === ".git"
                ? path.dirname(input.gitCommonDir)
                : input.gitCommonDir;
            const fetch = yield* runGit(
              fetchCwd,
              [
                "--git-dir",
                input.gitCommonDir,
                "-c",
                "fetch.prune=false",
                "-c",
                "fetch.pruneTags=false",
                "-c",
                "gc.auto=0",
                "fetch",
                "--quiet",
                "--no-write-fetch-head",
                "--no-tags",
                "--no-prune",
                input.remoteName,
                `+refs/heads/${branchName}:refs/remotes/${input.remoteName}/${branchName}`,
              ],
              { timeoutMs: REMOTE_COMMAND_TIMEOUT_MS },
            );
            failed = fetch.exitCode !== 0;
          }
        }

        const entry: RefreshCacheEntry = {
          refreshedAtMs: yield* Clock.currentTimeMillis,
          projects: new Map(),
          failed,
          remoteSnapshot: snapshot,
        };
        refreshCache.set(cacheKey, entry);
        return entry;
      });

    const resolveDefaultBranchAndTip = (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly preferredDefaultBranch: string | null;
      readonly remoteSnapshot: LsRemoteSnapshot | null;
    }): Effect.Effect<{
      readonly defaultBranch: string;
      readonly tipRef: string;
      readonly headSha: string;
    } | null> =>
      Effect.gen(function* () {
        const localRemoteHead = yield* resolveRemoteDefaultBranchLocal(input.cwd, input.remoteName);
        const candidates = [
          input.preferredDefaultBranch,
          input.remoteSnapshot?.defaultBranch ?? null,
          localRemoteHead,
          ...DEFAULT_BASE_BRANCH_CANDIDATES,
        ].filter(
          (branch, index, all): branch is string =>
            branch !== null && branch.trim().length > 0 && all.indexOf(branch) === index,
        );

        for (const branch of candidates) {
          const remoteRef = `refs/remotes/${input.remoteName}/${branch}`;
          const remoteSha = yield* resolveRefCommitSha(input.cwd, remoteRef);
          if (remoteSha !== null) {
            return { defaultBranch: branch, tipRef: remoteRef, headSha: remoteSha };
          }
        }

        for (const branch of candidates) {
          const localRef = `refs/heads/${branch}`;
          const localSha = yield* resolveRefCommitSha(input.cwd, localRef);
          if (localSha !== null) {
            return { defaultBranch: branch, tipRef: localRef, headSha: localSha };
          }
        }

        return null;
      });

    const buildReleaseState = (
      project: PullRequestReleaseProjectInput,
      remoteSnapshot: LsRemoteSnapshot | null,
    ): Effect.Effect<ResolvedProjectReleaseState | null> =>
      Effect.gen(function* () {
        const branchInfo = yield* resolveDefaultBranchAndTip({
          cwd: project.workspaceRoot,
          remoteName: project.remoteName,
          preferredDefaultBranch: project.preferredDefaultBranch ?? null,
          remoteSnapshot,
        });
        if (branchInfo === null) {
          return null;
        }

        // Only fall back to local refs/tags/* when ls-remote failed (offline)
        // and the repository has a single remote, so an untagged fork online
        // never inherits upstream tags from shared local refs/tags/*.
        let candidateTags: ReadonlyArray<RemoteTagRef>;
        if (remoteSnapshot !== null) {
          candidateTags = remoteSnapshot.tags;
        } else {
          const remotes = yield* listRemoteNames(project.workspaceRoot);
          candidateTags =
            remotes.length <= 1 ? yield* readLocalSemverTags(project.workspaceRoot) : [];
        }

        if (candidateTags.length === 0) {
          return null;
        }

        const [shallowRaw, logStdout, localTagTimes] = yield* Effect.all([
          runGitStdout(project.workspaceRoot, ["rev-parse", "--is-shallow-repository"]),
          runGitStdout(project.workspaceRoot, [
            "log",
            "--first-parent",
            "--format=%H%x00%ct",
            `-n`,
            String(FIRST_PARENT_WALK_LIMIT),
            branchInfo.tipRef,
          ]),
          readLocalTagTimestamps(project.workspaceRoot),
        ]);

        if (!logStdout) {
          return null;
        }

        const isShallow = shallowRaw?.trim() === "true";
        const commits = parseWalk(logStdout);
        const commitBySha = new Map(commits.map((commit) => [commit.sha, commit]));

        if (commits.length === 0) {
          return null;
        }

        const resolveTagTimeSec = (tag: RemoteTagRef): Effect.Effect<number> => {
          const fromWalk = commitBySha.get(tag.commitSha)?.committedAtSec;
          const fromLocal = tag.creatorTimeSec ?? localTagTimes.get(tag.tag);
          if (fromLocal !== undefined) {
            return Effect.succeed(fromLocal);
          }
          if (fromWalk !== undefined) {
            return Effect.succeed(fromWalk);
          }
          return readCommitTimestampSec(project.workspaceRoot, tag.commitSha).pipe(
            Effect.map((sec) => sec ?? commits[0]!.committedAtSec),
          );
        };

        const inWalkStable: Array<{ readonly ref: RemoteTagRef; readonly index: number }> = [];
        const outOfWalkStable: Array<RemoteTagRef> = [];
        const inWalkPrerelease: Array<{ readonly ref: RemoteTagRef; readonly index: number }> = [];
        const outOfWalkPrerelease: Array<RemoteTagRef> = [];

        for (const tagRef of candidateTags) {
          const index = commitBySha.get(tagRef.commitSha)?.index;
          if (tagRef.parsed.kind === "stable") {
            if (index !== undefined) {
              inWalkStable.push({ ref: tagRef, index });
            } else {
              outOfWalkStable.push(tagRef);
            }
          } else {
            if (index !== undefined) {
              inWalkPrerelease.push({ ref: tagRef, index });
            } else {
              outOfWalkPrerelease.push(tagRef);
            }
          }
        }

        // When the 500-commit walk missed either latestStable or older prereleases,
        // read the full first-parent SHA chain in one fast git rev-list call so
        // tags at arbitrary depth (>500 commits) are resolved without an arbitrary
        // candidate cap.
        let fullFirstParentIndexBySha: Map<string, number> | null = null;
        const getFullFirstParentIndexBySha = (): Effect.Effect<ReadonlyMap<string, number>> =>
          Effect.gen(function* () {
            if (fullFirstParentIndexBySha !== null) {
              return fullFirstParentIndexBySha;
            }
            const revListStdout = yield* runGitStdout(project.workspaceRoot, [
              "rev-list",
              "--first-parent",
              branchInfo.tipRef,
            ]);
            const map = new Map<string, number>();
            if (revListStdout) {
              let index = 0;
              for (const line of revListStdout.split(/\r?\n/u)) {
                const sha = line.trim().toLowerCase();
                if (/^[0-9a-f]{40}$/u.test(sha)) {
                  map.set(sha, index);
                  index += 1;
                }
              }
            }
            fullFirstParentIndexBySha = map;
            return map;
          });

        // Resolve latest stable on the default branch.
        let latestStable: {
          readonly tag: string;
          readonly sha: string;
          readonly taggedAt: string;
          readonly commitIndex: number;
          readonly commitCount?: number;
        } | null = null;
        let latestStableRef: ParsedSemverTag | null = null;

        if (inWalkStable.length > 0) {
          inWalkStable.sort(
            (left, right) =>
              left.index - right.index || compareSemver(right.ref.parsed, left.ref.parsed),
          );
          const winner = inWalkStable[0]!;
          const timeSec = yield* resolveTagTimeSec(winner.ref);
          latestStableRef = winner.ref.parsed;
          latestStable = {
            tag: winner.ref.tag,
            sha: winner.ref.commitSha,
            taggedAt: unixSecondsToIso(timeSec),
            commitIndex: winner.index,
          };
        } else if (outOfWalkStable.length > 0) {
          const fullIndex = yield* getFullFirstParentIndexBySha();
          const matchedOutOfWalk = outOfWalkStable
            .flatMap((candidate) => {
              const index = fullIndex.get(candidate.commitSha);
              return index === undefined ? [] : [{ ref: candidate, index }];
            })
            .toSorted(
              (left, right) =>
                left.index - right.index || compareSemver(right.ref.parsed, left.ref.parsed),
            );
          const winner = matchedOutOfWalk[0];
          if (winner) {
            const timeSec = yield* resolveTagTimeSec(winner.ref);
            latestStableRef = winner.ref.parsed;
            latestStable = {
              tag: winner.ref.tag,
              sha: winner.ref.commitSha,
              taggedAt: unixSecondsToIso(timeSec),
              commitIndex: winner.index,
            };
          }
        }

        // Where each earlier stable release ends on the default branch, newest
        // version first. The first one is where the latest release began. A tag
        // can sit on a release branch, so Git measures how much of the latest
        // release it is missing rather than looking the tag up on the branch.
        const earlierStable: Array<{ readonly ref: RemoteTagRef; readonly index: number }> = [];
        /** Set when a release older than the ones above could not be measured. */
        let earlierStableUnknown = false;
        if (latestStable !== null && latestStableRef !== null) {
          const latest = latestStable;
          const latestParsed = latestStableRef;
          const older = candidateTags
            .filter(
              (tag) => tag.parsed.kind === "stable" && compareSemver(tag.parsed, latestParsed) < 0,
            )
            .toSorted((left, right) => compareSemver(right.parsed, left.parsed));
          let branchTagReads = 0;
          for (const ref of older) {
            const inWalk = commitBySha.get(ref.commitSha);
            let count: number | null;
            if (inWalk !== undefined) {
              count = inWalk.index - latest.commitIndex;
            } else if (isShallow || branchTagReads >= RELEASE_BRANCH_TAG_READS) {
              // A shallow clone ends early, so it would count too few or too many.
              count = null;
            } else {
              branchTagReads += 1;
              const range = `${ref.commitSha}..${latest.sha}`;
              count = yield* countFirstParentCommits(project.workspaceRoot, range);
              if (count === null && earlierStable.length === 0 && remoteSnapshot !== null) {
                const fetched = yield* fetchTagCommit(
                  project.workspaceRoot,
                  project.remoteName,
                  ref.tag,
                );
                if (fetched) count = yield* countFirstParentCommits(project.workspaceRoot, range);
              }
            }
            if (count === null) {
              earlierStableUnknown = true;
              break;
            }
            // Two tags on one commit are the same release.
            if (count <= 0) continue;
            const index = latest.commitIndex + count;
            earlierStable.push({ ref, index });
            // Everything the walk reaches is placed by now.
            if (index >= commits.length) break;
          }
          const previous = earlierStable[0];
          const commitCount =
            previous !== undefined
              ? previous.index - latest.commitIndex
              : earlierStableUnknown || isShallow
                ? null
                : // A first release holds everything before it.
                  yield* countFirstParentCommits(project.workspaceRoot, latest.sha);
          if (commitCount !== null) latestStable = { ...latest, commitCount };
        }
        const previousStableSha = earlierStable[0]?.ref.commitSha ?? null;
        // Stable, so tags that end on one commit stay newest version first.
        const earlierStableByIndex = earlierStable.toSorted(
          (left, right) => left.index - right.index,
        );

        // Keep prereleases strictly ahead of latestStable; deduplicate ties on the same commit.
        // Also inspect out-of-walk prereleases whenever latestStable is beyond the 500-commit
        // walk (or absent), so a prerelease 550 commits back ahead of a 700-commit-old stable
        // tag is never erased.
        const prereleaseByIndex = new Map<number, RemoteTagRef>();
        for (const item of inWalkPrerelease) {
          if (latestStable !== null && item.index >= latestStable.commitIndex) {
            continue;
          }
          const existing = prereleaseByIndex.get(item.index);
          if (!existing || compareSemver(item.ref.parsed, existing.parsed) > 0) {
            prereleaseByIndex.set(item.index, item.ref);
          }
        }

        if (
          outOfWalkPrerelease.length > 0 &&
          (latestStable === null || latestStable.commitIndex >= commits.length)
        ) {
          const fullIndex = yield* getFullFirstParentIndexBySha();
          for (const candidate of outOfWalkPrerelease) {
            const index = fullIndex.get(candidate.commitSha);
            if (index === undefined) continue;
            if (latestStable !== null && index >= latestStable.commitIndex) {
              continue;
            }
            const existing = prereleaseByIndex.get(index);
            if (!existing || compareSemver(candidate.parsed, existing.parsed) > 0) {
              prereleaseByIndex.set(index, candidate);
            }
          }
        }

        const orderedInWalkPrereleases = [...prereleaseByIndex.entries()]
          .toSorted(([leftIndex], [rightIndex]) => leftIndex - rightIndex)
          .map(([index, ref]) => ({ index, ref }));

        if (latestStable === null && orderedInWalkPrereleases.length === 0) {
          return null;
        }

        const prereleases: Array<{
          readonly tag: string;
          readonly sha: string;
          readonly taggedAt: string;
          readonly commitIndex: number;
          readonly commitCount: number;
        }> = [];

        for (let i = 0; i < orderedInWalkPrereleases.length; i += 1) {
          const current = orderedInWalkPrereleases[i]!;
          const nextBoundaryIndex =
            orderedInWalkPrereleases[i + 1]?.index ?? latestStable?.commitIndex ?? null;
          let commitCount = 0;
          if (nextBoundaryIndex !== null) {
            commitCount = Math.max(0, nextBoundaryIndex - current.index);
          } else {
            const totalToRoot = yield* countFirstParentCommits(
              project.workspaceRoot,
              current.ref.commitSha,
            );
            commitCount = totalToRoot ?? Math.max(0, commits.length - current.index);
          }
          const timeSec = yield* resolveTagTimeSec(current.ref);
          prereleases.push({
            tag: current.ref.tag,
            sha: current.ref.commitSha,
            taggedAt: unixSecondsToIso(timeSec),
            commitIndex: current.index,
            commitCount,
          });
        }

        const newestTagIndex = prereleases[0]?.commitIndex ?? latestStable!.commitIndex;
        const unreleasedCommitCount = Math.max(0, newestTagIndex);

        let prereleaseCommitCount = 0;
        if (prereleases.length > 0) {
          if (latestStable !== null) {
            prereleaseCommitCount = Math.max(
              0,
              latestStable.commitIndex - prereleases[0]!.commitIndex,
            );
          } else {
            prereleaseCommitCount = prereleases.reduce((sum, item) => sum + item.commitCount, 0);
          }
        }

        const track: PullRequestProjectReleaseTrack = {
          projectId: project.projectId,
          defaultBranch: branchInfo.defaultBranch,
          headSha: branchInfo.headSha,
          unreleasedCommitCount,
          prereleaseCommitCount,
          ...(latestStable === null ? {} : { latestStable }),
          prereleases,
          isShallow,
        };

        // Cached reachable out-of-window prereleases (computed lazily only when needed).
        const outOfWindowPrereleases = yield* Effect.cached(
          Effect.gen(function* () {
            const sorted = outOfWalkPrerelease.toSorted((left, right) =>
              compareSemver(left.parsed, right.parsed),
            );
            const reachable: RemoteTagRef[] = [];
            for (const candidate of sorted) {
              const onDefault = yield* isAncestor(
                project.workspaceRoot,
                candidate.commitSha,
                branchInfo.headSha,
              );
              if (!onDefault) continue;
              if (latestStable !== null) {
                const alreadyInStable = yield* isAncestor(
                  project.workspaceRoot,
                  candidate.commitSha,
                  latestStable.sha,
                );
                if (alreadyInStable) continue;
              }
              reachable.push(candidate);
            }
            return reachable;
          }),
        );

        /** The bucket a commit falls in, by its distance from the branch tip. */
        const releaseAt = (index: number): PullRequestEntryRelease => {
          if (index < newestTagIndex) {
            return { channel: "unreleased", commitIndex: index };
          }
          if (latestStable === null || index < latestStable.commitIndex) {
            // The oldest prerelease that includes this commit (largest commitIndex <= index).
            const shipping = prereleases.findLast((pre) => pre.commitIndex <= index);
            return {
              channel: "prerelease",
              ...(shipping === undefined ? {} : { tag: shipping.tag }),
              commitIndex: index,
            };
          }
          const { commitCount, commitIndex, tag } = latestStable;
          if (commitCount === undefined || index < commitIndex + commitCount) {
            return { channel: "stable", tag, commitIndex: index };
          }
          // Older than the latest release: the oldest stable tag that includes
          // it. Past the last tag Git measured, an older one may have it too.
          const shipping = earlierStableByIndex.findLast((stable) => stable.index <= index);
          const isCertain = !earlierStableUnknown || shipping !== earlierStableByIndex.at(-1);
          return {
            channel: "stable",
            ...(shipping !== undefined && isCertain ? { tag: shipping.ref.tag } : {}),
            commitIndex: index,
            superseded: true,
          };
        };

        const readBucket: ResolvedProjectReleaseState["readBucket"] = (channel) =>
          Effect.gen(function* () {
            const range = pullRequestReleaseBucketRange(track, channel);
            if (!range?.commitCount) return null;
            const stdout = yield* runGitStdout(project.workspaceRoot, [
              "log",
              "--first-parent",
              "--format=%H%x00%ct",
              "-n",
              String(range.commitCount),
              range.sha,
            ]);
            const bucket = parseWalk(stdout ?? "", range.commitIndex);
            if (bucket.length === 0) return yield* new PullRequestReleaseReadError({ channel });
            // A fast-forward merge keeps its commit's older date, so a tag's own
            // date, or now for work without a tag, can be the later end.
            const taggedAt =
              channel === "unreleased"
                ? undefined
                : channel === "prerelease"
                  ? track.prereleases[0]?.taggedAt
                  : track.latestStable?.taggedAt;
            let newestSec =
              (taggedAt === undefined ? yield* Clock.currentTimeMillis : Date.parse(taggedAt)) /
              1000;
            let oldestSec = Number.POSITIVE_INFINITY;
            for (const { committedAtSec } of bucket) {
              oldestSec = Math.min(oldestSec, committedAtSec);
              newestSec = Math.max(newestSec, committedAtSec);
            }
            const bySha = new Map(bucket.map((commit) => [commit.sha, commit]));
            return {
              commitCount: range.commitCount,
              mergedSince: unixSecondsToIso(oldestSec - BUCKET_WINDOW_BEFORE_SEC),
              mergedUntil: unixSecondsToIso(newestSec + BUCKET_WINDOW_AFTER_SEC),
              place: (mergeCommitShas) => {
                const commit = findCommit(mergeCommitShas, bucket, bySha);
                return commit === null
                  ? null
                  : { mergeCommitSha: commit.sha, release: releaseAt(commit.index) };
              },
            };
          });

        const classify: ResolvedProjectReleaseState["classify"] = (entry) =>
          Effect.gen(function* () {
            const candidates = entry.mergeCommitShas ?? [];
            const fallbackSha = candidates[0]?.trim() || undefined;
            if (entry.baseBranch !== branchInfo.defaultBranch || candidates.length === 0) {
              return fallbackSha === undefined ? {} : { mergeCommitSha: fallbackSha };
            }

            const inWalk = findCommit(candidates, commits, commitBySha);
            if (inWalk !== null) {
              return { mergeCommitSha: inWalk.sha, release: releaseAt(inWalk.index) };
            }

            // Out-of-window fallback: verify local commit existence and check ancestry cleanly.
            for (const rawCandidate of candidates) {
              const resolvedSha = yield* resolveRefCommitSha(project.workspaceRoot, rawCandidate);
              if (resolvedSha === null) continue;

              if (latestStable !== null) {
                const inStable = yield* isAncestor(
                  project.workspaceRoot,
                  resolvedSha,
                  latestStable.sha,
                );
                if (inStable) {
                  const superseded =
                    previousStableSha !== null &&
                    (yield* isAncestor(project.workspaceRoot, resolvedSha, previousStableSha));
                  return {
                    mergeCommitSha: resolvedSha,
                    release: superseded
                      ? { channel: "stable", superseded }
                      : { channel: "stable", tag: latestStable.tag },
                  };
                }
              }

              // Check prereleases oldest-to-newest (including out-of-window prereleases)
              // so a commit >500 commits back on a long-lived prerelease line keeps its tag.
              const olderPrereleases = yield* outOfWindowPrereleases;
              for (const pre of olderPrereleases) {
                const inPre = yield* isAncestor(project.workspaceRoot, resolvedSha, pre.commitSha);
                if (inPre) {
                  return {
                    mergeCommitSha: resolvedSha,
                    release: {
                      channel: "prerelease",
                      tag: pre.tag,
                    },
                  };
                }
              }
              for (let i = prereleases.length - 1; i >= 0; i -= 1) {
                const pre = prereleases[i]!;
                const inPre = yield* isAncestor(project.workspaceRoot, resolvedSha, pre.sha);
                if (inPre) {
                  return {
                    mergeCommitSha: resolvedSha,
                    release: {
                      channel: "prerelease",
                      tag: pre.tag,
                    },
                  };
                }
              }

              const onDefaultBranch = yield* isAncestor(
                project.workspaceRoot,
                resolvedSha,
                branchInfo.headSha,
              );
              if (onDefaultBranch) {
                return {
                  mergeCommitSha: resolvedSha,
                  release: {
                    channel: "unreleased",
                  },
                };
              }
            }

            return fallbackSha === undefined ? {} : { mergeCommitSha: fallbackSha };
          });

        return { track, classify, readBucket };
      });

    const resolveForProject: PullRequestReleaseTrackerShape["resolveForProject"] = (
      project,
      options,
    ) =>
      Effect.gen(function* () {
        const gitCommonDir = yield* resolveGitCommonDir(project.workspaceRoot);
        if (gitCommonDir === null) {
          options?.onRefreshFailure?.();
          return null;
        }

        // Check freshness inside the permit. A caller waiting for a fetch
        // must see its result before deciding whether to fetch again.
        const entry = yield* permitForCommonDir(gitCommonDir).withPermits(1)(
          refreshRemote({
            cwd: project.workspaceRoot,
            gitCommonDir,
            remoteName: project.remoteName,
            preferredDefaultBranch: project.preferredDefaultBranch ?? null,
            force: options?.force === true,
            expectedShas: options?.expectedShas ?? [],
          }),
        );

        if (entry.failed) options?.onRefreshFailure?.();

        // The history walk belongs to the snapshot. A missing SHA during
        // cooldown reuses it, as do concurrent lists with different filters.
        const key = JSON.stringify([
          project.projectId,
          project.workspaceRoot,
          project.preferredDefaultBranch,
        ]);
        let state = entry.projects.get(key);
        if (!state) {
          state = yield* Effect.cached(buildReleaseState(project, entry.remoteSnapshot));
          entry.projects.set(key, state);
        }
        return yield* state;
      });

    const invalidateProjects: PullRequestReleaseTrackerShape["invalidateProjects"] = (projects) =>
      Effect.gen(function* () {
        if (projects === undefined) {
          refreshCache.clear();
          return;
        }
        for (const project of projects) {
          const gitCommonDir = yield* resolveGitCommonDir(project.workspaceRoot);
          if (gitCommonDir === null) continue;
          refreshCache.delete(releaseRefreshKey(gitCommonDir, project.remoteName));
        }
      });

    return PullRequestReleaseTracker.of({
      resolveForProject,
      invalidateProjects,
    });
  });
}

export const PullRequestReleaseTrackerLive = Layer.effect(
  PullRequestReleaseTracker,
  makePullRequestReleaseTracker(),
);
