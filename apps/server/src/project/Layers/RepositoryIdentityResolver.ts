import type { RepositoryIdentity, SourceControlProviderKind } from "@threadlines/contracts";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import {
  detectSourceControlProviderFromGitRemoteUrl,
  normalizeGitRemoteUrl,
} from "@threadlines/shared/git";
import {
  areFilesystemPathsEqual,
  normalizeFilesystemPathForComparison,
} from "@threadlines/shared/path";
import {
  canonicalHostFromUrl,
  canonicalSourceControlHost,
} from "@threadlines/shared/sourceControl";

import { ServerSecretStore } from "../../auth/Services/ServerSecretStore.ts";
import * as ProcessRunner from "../../processRunner.ts";
import {
  matchConfiguredGiteaHost,
  readAllConfiguredGiteaHosts,
  type GiteaConfiguredHost,
} from "../../sourceControl/GiteaApi.ts";
import { THREADLINES_GITHUB_CLI_ENV } from "../../sourceControl/GitHubCliEnvironment.ts";
import {
  hasAuthenticatedGitHubHost,
  hasConfiguredGitHubHost,
  parseGitHubAuthStatus,
  type GitHubAuthStatusAccount,
} from "../../sourceControl/gitHubAuthStatus.ts";
import {
  parseGitLabAuthStatusHosts,
  type GitLabAuthStatusHost,
} from "../../sourceControl/gitLabAuthStatus.ts";
import {
  captureGitConfigFingerprint,
  gitConfigFingerprintStillHolds,
  type GitConfigFingerprint,
} from "../../vcs/gitConfigFingerprint.ts";
import { checkoutPresence } from "../../vcs/CheckoutPresence.ts";
import { findNearestVcsMarker, resolveJjWorkspaceLayout } from "../../vcs/jjLayout.ts";
import { parseJjRemoteList } from "../../vcs/jjParsers.ts";
import {
  RepositoryIdentityResolver,
  type RepositoryIdentityResolverShape,
} from "../Services/RepositoryIdentityResolver.ts";

export function parseRemoteFetchUrls(stdout: string): Map<string, string> {
  const remotes = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(trimmed);
    if (!match) continue;
    const [, remoteName = "", remoteUrl = "", direction = ""] = match;
    if (direction !== "fetch" || remoteName.length === 0 || remoteUrl.length === 0) {
      continue;
    }
    remotes.set(remoteName, remoteUrl);
  }
  return remotes;
}

export function pickPrimaryRemote(
  remotes: ReadonlyMap<string, string>,
): { readonly remoteName: string; readonly remoteUrl: string } | null {
  for (const preferredRemoteName of ["origin", "upstream"] as const) {
    const remoteUrl = remotes.get(preferredRemoteName);
    if (remoteUrl) {
      return { remoteName: preferredRemoteName, remoteUrl };
    }
  }

  const [remoteName, remoteUrl] =
    [...remotes.entries()].toSorted(([left], [right]) => left.localeCompare(right))[0] ?? [];
  return remoteName && remoteUrl ? { remoteName, remoteUrl } : null;
}

interface AuthenticatedHostInventory {
  readonly githubAccounts: ReadonlyArray<GitHubAuthStatusAccount>;
  readonly gitlabHosts: ReadonlyArray<GitLabAuthStatusHost>;
  readonly giteaHosts: ReadonlyArray<GiteaConfiguredHost>;
}

interface RefinedRemoteProvider {
  readonly provider: SourceControlProviderKind;
  /** Exact HTTPS API authority when an SSH remote uniquely matched a configured host. */
  readonly host?: string;
}

const AUTH_HOST_PROBE_TIMEOUT = Duration.seconds(3);

function sanitizeRemoteUrlForIdentity(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//iu.test(trimmed)) {
    return rawUrl;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.username.length === 0 && parsed.password.length === 0) {
      return rawUrl;
    }
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function matchGitLabHost(hosts: ReadonlyArray<GitLabAuthStatusHost>, targetHost: string): boolean {
  const normalizedTarget = canonicalSourceControlHost(targetHost) ?? targetHost.toLowerCase();
  const targetHostname = normalizedTarget.replace(/:\d+$/u, "");
  return hosts.some((entry) => {
    if (entry.account === null) {
      return false;
    }
    const entryHost = canonicalSourceControlHost(entry.host) ?? entry.host.toLowerCase();
    if (entryHost === normalizedTarget) {
      return true;
    }
    // Never let a default-port CLI entry mask an explicit non-default HTTPS port
    // (or vice versa), while still matching bare SSH hostnames.
    if (entryHost.includes(":") || normalizedTarget.includes(":")) {
      return false;
    }
    return entryHost.replace(/:\d+$/u, "") === targetHostname;
  });
}

function refineProviderFromAuthInventory(
  remoteUrl: string,
  host: string,
  inventory: AuthenticatedHostInventory,
): RefinedRemoteProvider | null {
  const isExplicitPortHttp = /^https?:\/\//iu.test(remoteUrl.trim()) && host.includes(":");
  if (isExplicitPortHttp) {
    const exactGitea = matchConfiguredGiteaHost(remoteUrl, inventory.giteaHosts);
    if (exactGitea !== null) {
      return { provider: "gitea", host: exactGitea.host };
    }
  }
  if (hasAuthenticatedGitHubHost(inventory.githubAccounts, host)) {
    return { provider: "github" };
  }
  if (matchGitLabHost(inventory.gitlabHosts, host)) {
    return { provider: "gitlab" };
  }
  const matchedGitea = matchConfiguredGiteaHost(remoteUrl, inventory.giteaHosts);
  if (matchedGitea !== null) {
    return { provider: "gitea", host: matchedGitea.host };
  }
  if (hasConfiguredGitHubHost(inventory.githubAccounts, host)) {
    return { provider: "github" };
  }
  return null;
}

const probeAuthenticatedHostInventory = Effect.fn("probeAuthenticatedHostInventory")(function* (
  secretStore: Option.Option<Context.Service.Shape<typeof ServerSecretStore>>,
) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const [ghResult, glabResult, giteaHosts] = yield* Effect.all(
    [
      processRunner
        .run({
          command: "gh",
          args: ["auth", "status", "--json", "hosts"],
          env: THREADLINES_GITHUB_CLI_ENV,
          timeout: AUTH_HOST_PROBE_TIMEOUT,
          maxOutputBytes: 131_072,
          timeoutBehavior: "timedOutResult",
        })
        .pipe(Effect.option),
      processRunner
        .run({
          command: "glab",
          args: ["auth", "status"],
          timeout: AUTH_HOST_PROBE_TIMEOUT,
          maxOutputBytes: 131_072,
          timeoutBehavior: "timedOutResult",
        })
        .pipe(Effect.option),
      readAllConfiguredGiteaHosts(secretStore),
    ],
    { concurrency: 3 },
  );

  const githubAccounts =
    ghResult._tag === "Some" && !ghResult.value.timedOut && !ghResult.value.stdoutTruncated
      ? parseGitHubAuthStatus(ghResult.value.stdout).accounts
      : [];
  const gitlabHosts =
    glabResult._tag === "Some" &&
    !glabResult.value.timedOut &&
    !glabResult.value.stdoutTruncated &&
    !glabResult.value.stderrTruncated
      ? parseGitLabAuthStatusHosts(`${glabResult.value.stdout}\n${glabResult.value.stderr}`)
      : [];

  return { githubAccounts, gitlabHosts, giteaHosts } satisfies AuthenticatedHostInventory;
});

function buildRepositoryIdentity(input: {
  readonly remoteName: string;
  readonly remoteUrl: string;
  readonly rootPath: string;
  readonly refined?: RefinedRemoteProvider | null;
}): RepositoryIdentity {
  const safeRemoteUrl = sanitizeRemoteUrlForIdentity(input.remoteUrl);
  const normalizedKey = normalizeGitRemoteUrl(safeRemoteUrl);
  const sourceControlProvider = detectSourceControlProviderFromGitRemoteUrl(safeRemoteUrl);
  const host = input.refined?.host ?? canonicalHostFromUrl(safeRemoteUrl);
  const provider =
    sourceControlProvider?.kind === "unknown" && input.refined
      ? input.refined.provider
      : sourceControlProvider?.kind;
  const repositoryPath = normalizedKey.split("/").slice(1).join("/");
  const canonicalKey =
    provider === "gitea" && host && host.includes(":") && repositoryPath.length > 0
      ? `${host}/${repositoryPath}`
      : normalizedKey;
  const repositoryPathSegments = repositoryPath.split("/").filter((segment) => segment.length > 0);
  const [owner] = repositoryPathSegments;
  const repositoryName = repositoryPathSegments.at(-1);

  return {
    canonicalKey,
    locator: {
      source: "git-remote",
      remoteName: input.remoteName,
      remoteUrl: safeRemoteUrl,
    },
    rootPath: input.rootPath,
    ...(repositoryPath ? { displayName: repositoryPath } : {}),
    ...(provider ? { provider } : {}),
    ...(host ? { host } : {}),
    ...(owner ? { owner } : {}),
    ...(repositoryName ? { name: repositoryName } : {}),
  };
}

const DEFAULT_REPOSITORY_IDENTITY_CACHE_CAPACITY = 512;
const DEFAULT_POSITIVE_CACHE_TTL = Duration.minutes(1);
const DEFAULT_NEGATIVE_CACHE_TTL = Duration.minutes(1);
/**
 * How long a remembered repository root is reused before git is asked again,
 * even while its `.git` check still passes. A safety net for the changes the
 * check can't see, such as a folder's owner changing or `core.worktree`
 * being set.
 */
const DEFAULT_ROOT_RECHECK_INTERVAL = Duration.minutes(10);

interface RepositoryIdentityResolverOptions {
  readonly cacheCapacity?: number;
  readonly positiveCacheTtl?: Duration.Input;
  readonly negativeCacheTtl?: Duration.Input;
  readonly rootRecheckInterval?: Duration.Input;
}

/**
 * The entries on disk that decided git's answer for one folder: a `.git` in
 * the top level, and no repository in any folder below it (no `.git`, and no
 * `HEAD`, which marks a bare repository). While each is still as recorded, git
 * would give the same answer, so the answer is reused without starting git.
 */
interface DirectoryCheckEntry {
  readonly path: string;
  /**
   * Recorded directory mtimeMs when it was safely outside the racy-clean
   * window (`recordedAtMs - mtimeMs > RACY_DIR_MTIME_WINDOW_MS`), so a single
   * `stat(dir)` proves no `.git`, `.jj`, or `HEAD` was added since recording.
   */
  readonly stableMtimeMs: number | null;
}

const RACY_DIR_MTIME_WINDOW_MS = 2_000;
const NON_INTERACTIVE_READ_GIT_ENV: NodeJS.ProcessEnv = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
};

interface RepositoryRootCheck {
  /** The folder with symlinks resolved, as it was when VCS root was resolved. */
  readonly realCwd: string;
  /** The folder and its parents, up to the top level, that held no repository. */
  readonly withoutGit: ReadonlyArray<DirectoryCheckEntry>;
  /** The top level, whose `.git` or `.jj` must still exist; null outside a repository. */
  readonly withGit: string | null;
  /** Which marker existed at `withGit` when recorded. */
  readonly marker: ".git" | ".jj" | null;
}

/**
 * Which repository root a folder belongs to. `root` keys the identity cache:
 * the repository top level, or the folder itself outside a repository. `check`
 * is null when the answer must not be reused: the VCS check didn't finish, or
 * the entries on disk don't explain its answer.
 */
interface RepositoryRootLookup {
  readonly root: string;
  readonly check: RepositoryRootCheck | null;
  /** True when `cwd` was confirmed missing on disk before probing VCS commands. */
  readonly missing?: boolean;
}

const makeRepositoryRootChecks = Effect.fn("makeRepositoryRootChecks")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  /** Null when the disk can't be read, which counts as a change. */
  const hasEntry = (directory: string, name: ".git" | ".jj" | "HEAD") =>
    fileSystem.exists(path.join(directory, name)).pipe(Effect.orElseSucceed(() => null));

  const readDirMtimeMs = (directory: string) =>
    fileSystem.stat(directory).pipe(
      Effect.map((info) => (info.mtime._tag === "Some" ? info.mtime.value.getTime() : null)),
      Effect.orElseSucceed(() => null),
    );

  const directoryHasNoMarker = (directory: string) =>
    Effect.all(
      [
        hasEntry(directory, ".git").pipe(Effect.map((exists) => exists === false)),
        hasEntry(directory, ".jj").pipe(Effect.map((exists) => exists === false)),
        hasEntry(directory, "HEAD").pipe(Effect.map((exists) => exists === false)),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.map((results) => results.every(Boolean)));

  /** Whether the entries recorded in `check` are all as they were. */
  const stillHolds = Effect.fn("RepositoryRootCheck.stillHolds")(function* (
    cwd: string,
    check: RepositoryRootCheck,
  ) {
    const checks: Array<Effect.Effect<boolean>> = [
      fileSystem.realPath(cwd).pipe(
        Effect.orElseSucceed(() => null),
        Effect.map((realCwd) => realCwd === check.realCwd),
      ),
    ];
    for (const entry of check.withoutGit) {
      if (entry.stableMtimeMs !== null) {
        // 1 stat syscall instead of 3 exists syscalls for unmodified ancestors.
        checks.push(
          readDirMtimeMs(entry.path).pipe(
            Effect.flatMap((mtimeMs) =>
              mtimeMs !== null && mtimeMs === entry.stableMtimeMs
                ? Effect.succeed(true)
                : directoryHasNoMarker(entry.path),
            ),
          ),
        );
      } else {
        checks.push(directoryHasNoMarker(entry.path));
      }
    }
    if (check.withGit !== null && check.marker !== null) {
      checks.push(
        hasEntry(check.withGit, check.marker).pipe(Effect.map((exists) => exists === true)),
      );
    }
    const results = yield* Effect.all(checks, { concurrency: "unbounded" });
    return results.every(Boolean);
  });

  /**
   * Records the folders between `cwd` and the repository top level, or every
   * parent of `cwd` when no repository was found. Null when the top level is
   * not one of those folders or when the disk disagrees right now.
   */
  const record = Effect.fn("RepositoryRootCheck.record")(function* (
    cwd: string,
    topLevel: string | null,
    marker: ".git" | ".jj" | null = topLevel !== null ? ".git" : null,
  ) {
    const realCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => null));
    if (realCwd === null) {
      return null;
    }
    // Git prints `/` on Windows, `C:/repo` and `//server/share/repo`.
    const topLevelHere = topLevel?.replaceAll("/", path.sep) ?? null;
    const withoutGitDirs: Array<string> = [];
    let withGit: string | null = null;
    let directory = realCwd;
    while (true) {
      if (topLevelHere !== null && areFilesystemPathsEqual(directory, topLevelHere)) {
        withGit = directory;
        break;
      }
      withoutGitDirs.push(directory);
      const parent = path.dirname(directory);
      if (parent === directory) {
        if (topLevelHere !== null) {
          return null;
        }
        break;
      }
      directory = parent;
    }
    const recordedAtMs = Date.now();
    const [markerStates, withGitOk] = yield* Effect.all(
      [
        Effect.forEach(
          withoutGitDirs,
          (dir) =>
            Effect.all([directoryHasNoMarker(dir), readDirMtimeMs(dir)], {
              concurrency: "unbounded",
            }).pipe(
              Effect.map(([clean, mtimeMs]) => ({
                clean,
                entry: {
                  path: dir,
                  stableMtimeMs:
                    mtimeMs !== null && recordedAtMs - mtimeMs > RACY_DIR_MTIME_WINDOW_MS
                      ? mtimeMs
                      : null,
                } satisfies DirectoryCheckEntry,
              })),
            ),
          { concurrency: "unbounded" },
        ),
        withGit !== null && marker !== null
          ? hasEntry(withGit, marker).pipe(Effect.map((exists) => exists === true))
          : Effect.succeed(true),
      ],
      { concurrency: "unbounded" },
    );
    if (!withGitOk || !markerStates.every((state) => state.clean)) {
      return null;
    }
    return {
      realCwd,
      withoutGit: markerStates.map((state) => state.entry),
      withGit,
      marker,
    } satisfies RepositoryRootCheck;
  });

  return { record, stillHolds };
});

const resolveRepositoryRoot = Effect.fn("resolveRepositoryIdentityCacheKey")(function* (
  cwd: string,
  checks: Effect.Success<ReturnType<typeof makeRepositoryRootChecks>>,
): Effect.fn.Return<
  RepositoryRootLookup,
  never,
  ProcessRunner.ProcessRunner | FileSystem.FileSystem
> {
  if ((yield* checkoutPresence(cwd)) === "missing") {
    return { root: cwd, check: null, missing: true };
  }
  // Check nearest on-disk VCS marker first so a pure `.jj` workspace nested
  // inside an outer Git checkout resolves to its own `.jj` root rather than
  // inheriting the enclosing Git repository's identity.
  const marker = yield* findNearestVcsMarker(cwd);
  if (marker !== null && marker.hasJj && !marker.hasGit) {
    const jjLayout = yield* resolveJjWorkspaceLayout(cwd);
    if (jjLayout !== null) {
      return {
        root: jjLayout.workspaceRoot,
        check: yield* checks.record(cwd, jjLayout.workspaceRoot, ".jj"),
      };
    }
  }

  const processRunner = yield* ProcessRunner.ProcessRunner;
  const topLevelResult = yield* processRunner
    .run({
      command: "git",
      args: ["-C", cwd, "rev-parse", "--show-toplevel"],
      env: NON_INTERACTIVE_READ_GIT_ENV,
      timeoutBehavior: "timedOutResult",
    })
    .pipe(Effect.option);
  if (topLevelResult._tag === "None" || topLevelResult.value.timedOut) {
    const jjLayout = yield* resolveJjWorkspaceLayout(cwd);
    if (jjLayout !== null) {
      return {
        root: jjLayout.workspaceRoot,
        check: yield* checks.record(cwd, jjLayout.workspaceRoot, ".jj"),
      };
    }
    return { root: cwd, check: null };
  }
  if (topLevelResult.value.code !== 0) {
    const jjLayout = yield* resolveJjWorkspaceLayout(cwd);
    if (jjLayout !== null) {
      return {
        root: jjLayout.workspaceRoot,
        check: yield* checks.record(cwd, jjLayout.workspaceRoot, ".jj"),
      };
    }
    return { root: cwd, check: yield* checks.record(cwd, null, null) };
  }
  const topLevel = topLevelResult.value.stdout.trim();
  if (topLevel.length === 0) {
    return { root: cwd, check: null };
  }
  return { root: topLevel, check: yield* checks.record(cwd, topLevel, ".git") };
});

const resolveRepositoryIdentityFromCacheKey = Effect.fn("resolveRepositoryIdentityFromCacheKey")(
  function* (
    cacheKey: string,
    getAuthHostInventory: Effect.Effect<AuthenticatedHostInventory>,
  ): Effect.fn.Return<RepositoryIdentity | null, never, ProcessRunner.ProcessRunner> {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    let remoteUrls: Map<string, string> | null = null;
    const marker = yield* findNearestVcsMarker(cacheKey);
    const isPureJjRoot = marker !== null && marker.hasJj && !marker.hasGit;

    if (!isPureJjRoot) {
      const remoteResult = yield* processRunner
        .run({
          command: "git",
          args: ["-C", cacheKey, "remote", "-v"],
          env: NON_INTERACTIVE_READ_GIT_ENV,
          timeoutBehavior: "timedOutResult",
        })
        .pipe(Effect.option);
      if (remoteResult._tag === "Some" && remoteResult.value.code === 0) {
        remoteUrls = parseRemoteFetchUrls(remoteResult.value.stdout);
      }
    }

    if (remoteUrls === null) {
      const jjLayout = yield* resolveJjWorkspaceLayout(cacheKey);
      if (jjLayout?.realBackingGitDir) {
        const backingResult = yield* processRunner
          .run({
            command: "git",
            args: ["--git-dir", jjLayout.realBackingGitDir, "remote", "-v"],
            env: NON_INTERACTIVE_READ_GIT_ENV,
            timeoutBehavior: "timedOutResult",
          })
          .pipe(Effect.option);
        if (backingResult._tag === "Some" && backingResult.value.code === 0) {
          remoteUrls = parseRemoteFetchUrls(backingResult.value.stdout);
        }
      }
      if (remoteUrls === null && jjLayout !== null) {
        const jjRemoteResult = yield* processRunner
          .run({
            command: "jj",
            args: ["--color=never", "--no-pager", "git", "remote", "list", "--ignore-working-copy"],
            cwd: jjLayout.workspaceRoot,
            timeoutBehavior: "timedOutResult",
          })
          .pipe(Effect.option);
        if (jjRemoteResult._tag === "Some" && jjRemoteResult.value.code === 0) {
          remoteUrls = new Map(
            parseJjRemoteList(jjRemoteResult.value.stdout).map((r) => [r.name, r.url]),
          );
        }
      }
    }
    if (remoteUrls === null) {
      return null;
    }

    const remote = pickPrimaryRemote(remoteUrls);
    if (!remote) {
      return null;
    }

    const detected = detectSourceControlProviderFromGitRemoteUrl(remote.remoteUrl);
    const host = canonicalHostFromUrl(remote.remoteUrl);
    let refined: RefinedRemoteProvider | null = null;
    if (host !== null && (detected?.kind === "unknown" || detected?.kind === "gitea")) {
      const inventory = yield* getAuthHostInventory;
      if (detected?.kind === "unknown") {
        refined = refineProviderFromAuthInventory(remote.remoteUrl, host, inventory);
      } else {
        // Even for heuristic Gitea/Forgejo hostnames (e.g. ssh://git@forgejo.local:2222/...),
        // carry the exact configured HTTPS authority when uniquely matched.
        const matchedGitea = matchConfiguredGiteaHost(remote.remoteUrl, inventory.giteaHosts);
        if (matchedGitea !== null) {
          refined = { provider: "gitea", host: matchedGitea.host };
        }
      }
    }

    return buildRepositoryIdentity({ ...remote, rootPath: cacheKey, refined });
  },
);

/**
 * Resolves a folder to the repository identity of the git repository it sits
 * in, in two cached steps.
 *
 * 1. Folder to repository root. Git is asked once; after that the answer is
 *    confirmed by checking the same `.git` entries on disk, so a folder that
 *    is re-resolved every sweep starts no process. A new repository between
 *    the folder and its root (a nested repo, bare or not, or `git init`), or
 *    the root's `.git` disappearing, sends the next resolve back to git at
 *    once. Remembered
 *    roots are re-asked at least every `rootRecheckInterval`.
 * 2. Root to identity, from `git remote -v`, kept for the positive or negative
 *    TTL. A changed remote URL shows up once that TTL runs out.
 *
 * Concurrent resolves of one folder share one git run in each step.
 */
export const makeRepositoryIdentityResolver = Effect.fn("makeRepositoryIdentityResolver")(
  function* (options: RepositoryIdentityResolverOptions = {}) {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const fileSystem = yield* FileSystem.FileSystem;
    const secretStore = yield* Effect.serviceOption(ServerSecretStore);
    const checks = yield* makeRepositoryRootChecks();
    const capacity = options.cacheCapacity ?? DEFAULT_REPOSITORY_IDENTITY_CACHE_CAPACITY;

    const repositoryRootCache = yield* Cache.makeWith<string, RepositoryRootLookup>(
      (cwd) =>
        resolveRepositoryRoot(cwd, checks).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        ),
      {
        capacity,
        timeToLive: Exit.match({
          onSuccess: (lookup) =>
            lookup.check === null
              ? Duration.zero
              : (options.rootRecheckInterval ?? DEFAULT_ROOT_RECHECK_INTERVAL),
          onFailure: () => Duration.zero,
        }),
      },
    );

    const authHostInventoryCache = yield* Cache.makeWith<string, AuthenticatedHostInventory>(
      () =>
        probeAuthenticatedHostInventory(secretStore).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
        ),
      {
        capacity: 1,
        timeToLive: () => options.positiveCacheTtl ?? DEFAULT_POSITIVE_CACHE_TTL,
      },
    );

    interface CachedRepositoryIdentityEntry {
      readonly identity: RepositoryIdentity | null;
      readonly configFingerprint: GitConfigFingerprint | null;
      verifiedAtMs: number;
    }

    const positiveTtl = Duration.fromInputUnsafe(
      options.positiveCacheTtl ?? DEFAULT_POSITIVE_CACHE_TTL,
    );
    const negativeTtl = Duration.fromInputUnsafe(
      options.negativeCacheTtl ?? DEFAULT_NEGATIVE_CACHE_TTL,
    );
    const rootRecheckInterval = Duration.fromInputUnsafe(
      options.rootRecheckInterval ?? DEFAULT_ROOT_RECHECK_INTERVAL,
    );
    const validatedIdentityTtl = Duration.max(positiveTtl, rootRecheckInterval);

    const repositoryIdentityCache = yield* Cache.makeWith<string, CachedRepositoryIdentityEntry>(
      (cacheKey) =>
        Effect.gen(function* () {
          // Capture before reading remotes and running auth discovery so a remote
          // edit during slow probes cannot bind the old identity to the new config.
          const initialFingerprint = yield* captureGitConfigFingerprint(cacheKey);
          const identity = yield* resolveRepositoryIdentityFromCacheKey(
            cacheKey,
            Cache.get(authHostInventoryCache, "auth-hosts"),
          ).pipe(Effect.provideService(ProcessRunner.ProcessRunner, processRunner));
          // Extend past `positiveTtl` up to `rootRecheckInterval` only when a
          // concrete non-unknown Git identity was resolved and the pre-read
          // fingerprint still holds afterward.
          const configFingerprint =
            initialFingerprint !== null &&
            identity !== null &&
            identity.provider !== "unknown" &&
            (yield* gitConfigFingerprintStillHolds(initialFingerprint))
              ? initialFingerprint
              : null;
          const verifiedAtMs = yield* Clock.currentTimeMillis;
          return {
            identity,
            configFingerprint,
            verifiedAtMs,
          } satisfies CachedRepositoryIdentityEntry;
        }),
      {
        capacity,
        timeToLive: Exit.match({
          onSuccess: (entry) =>
            entry.configFingerprint !== null
              ? validatedIdentityTtl
              : entry.identity === null
                ? negativeTtl
                : positiveTtl,
          onFailure: () => Duration.zero,
        }),
      },
    );

    interface InFlightRootCheck {
      readonly deferred: Deferred.Deferred<boolean>;
      fiber: Fiber.Fiber<void, never> | null;
      waiters: number;
    }
    const inFlightRootChecks = new Map<RepositoryRootLookup, InFlightRootCheck>();

    const checkRootStillHoldsCoalesced = (
      cwd: string,
      remembered: RepositoryRootLookup,
    ): Effect.Effect<boolean> => {
      const check = remembered.check;
      if (check === null) {
        return Effect.succeed(true);
      }
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          let entry = inFlightRootChecks.get(remembered);
          if (entry === undefined) {
            // Allocate synchronously so Effect's cooperative scheduler cannot
            // yield between the map lookup and insertion.
            const deferred = Deferred.makeUnsafe<boolean>();
            const created: InFlightRootCheck = { deferred, fiber: null, waiters: 1 };
            inFlightRootChecks.set(remembered, created);
            created.fiber = yield* Effect.exit(
              Effect.interruptible(checks.stillHolds(cwd, check)),
            ).pipe(
              Effect.flatMap((exit) =>
                Effect.sync(() => {
                  if (inFlightRootChecks.get(remembered) === created) {
                    inFlightRootChecks.delete(remembered);
                  }
                }).pipe(Effect.andThen(Deferred.done(deferred, exit)), Effect.asVoid),
              ),
              Effect.forkDetach,
            );
            entry = created;
          } else {
            entry.waiters += 1;
          }
          const activeEntry = entry;
          return yield* restore(Deferred.await(activeEntry.deferred)).pipe(
            Effect.onInterrupt(() =>
              Effect.suspend(() => {
                activeEntry.waiters -= 1;
                if (
                  activeEntry.waiters <= 0 &&
                  inFlightRootChecks.get(remembered) === activeEntry
                ) {
                  inFlightRootChecks.delete(remembered);
                  return activeEntry.fiber
                    ? Fiber.interrupt(activeEntry.fiber).pipe(Effect.forkDetach, Effect.asVoid)
                    : Effect.void;
                }
                return Effect.void;
              }),
            ),
          );
        }),
      );
    };

    const resolveRoot = Effect.fn("RepositoryIdentityResolver.resolveRoot")(function* (
      cwd: string,
    ) {
      const normalizedKey =
        process.platform === "win32" ? normalizeFilesystemPathForComparison(cwd) : cwd;
      const remembered = yield* Cache.get(repositoryRootCache, normalizedKey);
      if (remembered.missing === true) {
        return remembered;
      }
      if (yield* checkRootStillHoldsCoalesced(cwd, remembered)) {
        return remembered;
      }
      // Drops only the entry just checked, so callers that found the same
      // stale entry together share the one git run that replaces it.
      yield* Cache.invalidateWhen(
        repositoryRootCache,
        normalizedKey,
        (current) => current === remembered,
      );
      return yield* Cache.get(repositoryRootCache, normalizedKey);
    });

    const resolve: RepositoryIdentityResolverShape["resolve"] = Effect.fn(
      "RepositoryIdentityResolver.resolve",
    )(function* (cwd) {
      if (
        (yield* checkoutPresence(cwd).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        )) === "missing"
      ) {
        return null;
      }
      const rootLookup = yield* resolveRoot(cwd);
      if (rootLookup.missing === true) {
        return null;
      }
      const root = rootLookup.root;
      const remembered = yield* Cache.get(repositoryIdentityCache, root);
      if (remembered.configFingerprint === null) {
        return remembered.identity;
      }
      const nowMs = yield* Clock.currentTimeMillis;
      if (nowMs - remembered.verifiedAtMs < Duration.toMillis(positiveTtl)) {
        return remembered.identity;
      }
      if (yield* gitConfigFingerprintStillHolds(remembered.configFingerprint)) {
        remembered.verifiedAtMs = nowMs;
        return remembered.identity;
      }
      yield* Cache.invalidateWhen(
        repositoryIdentityCache,
        root,
        (current) => current === remembered,
      );
      return (yield* Cache.get(repositoryIdentityCache, root)).identity;
    });

    const invalidateAuthCache = Cache.invalidateAll(authHostInventoryCache).pipe(
      Effect.andThen(Cache.invalidateAll(repositoryIdentityCache)),
    );

    return {
      resolve,
      invalidateAuthCache,
    } satisfies RepositoryIdentityResolverShape;
  },
);

export const RepositoryIdentityResolverLive = Layer.effect(
  RepositoryIdentityResolver,
  makeRepositoryIdentityResolver(),
).pipe(Layer.provide(ProcessRunner.layer));
