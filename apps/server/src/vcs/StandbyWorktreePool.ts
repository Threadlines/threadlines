/**
 * StandbyWorktreePool - Bounded pool of pre-created detached worktrees for
 * fast new-worktree thread creation and draft pre-warming.
 *
 * Design invariants:
 * - Explicit ownership: every standby is persisted in SQLite (`standby_worktrees`)
 *   before `git worktree add` runs, locked with a unique per-server, per-entry
 *   lock reason (`threadlines-standby:<stateDirTag>:<entryId>`), and fingerprinted
 *   by directory identity (`dev:ino:birthtime`).
 * - Fixed commit while waiting: a standby stays at its original `baseCommitSha`
 *   until it is claimed. If the base advanced by then, the claim creates the new
 *   branch at the new commit, so Git rewrites only the files that changed. That
 *   needs an untouched checkout, a refreshed index, a new commit that passes the
 *   eligibility gate, and unchanged `.gitattributes`. Otherwise Send falls back
 *   to normal `git worktree add` and the old standby is retired.
 * - Zero data loss: before any claim, retirement, or startup recovery, the pool
 *   verifies thread usage (including symlink aliases), `.git` pointer, directory
 *   identity, exact lock reason, detached HEAD === baseCommitSha, clean working
 *   tree (including untracked and ignored files), and clean index flags (no
 *   `--assume-unchanged` or `--skip-worktree`). Any unexpected state disowns the
 *   entry (unlocking only if our exact lock reason still matches) so it appears
 *   in Worktree Cleanup instead of deleting user work. Clean retirement always
 *   runs `git worktree unlock` + `git worktree remove` with zero `--force` flags.
 * - Checkout-scoped warm-ups: background scratch-index and provider standby
 *   fibers are tracked per standby entry and interrupted/awaited (with provider
 *   standby + cwd cache teardown) before any folder removal.
 * - Repo eligibility gate: skips repos with `post-checkout` hooks, active
 *   smudge/process filters, `submodule.recurse`, `core.sparseCheckout`, huge
 *   tracked file counts, or low disk space.
 *
 * @module StandbyWorktreePool
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import type { ProjectId, ThreadId } from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { worktreeCheckoutWorkerArgs, type WorktreeCheckoutHost } from "./GitVcsDriverCore.ts";
import { ServerConfig } from "../config.ts";
import { makeCheckoutProjectResolver } from "./resolveProjectForCheckout.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  StandbyWorktreeRepository,
  type StandbyWorktreeRecord,
} from "../persistence/Services/StandbyWorktrees.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { makeScratchIndexes } from "./scratchIndex.ts";
import { makeGitFastRefs } from "./gitFastRefs.ts";
import {
  GIT_ADDING_LOCK_REASON,
  GitVcsDriver,
  STANDBY_WORKTREE_LOCK_PREFIX,
} from "./GitVcsDriver.ts";
import { isSameFolderIdentity, writeWorktreeOriginMarker } from "./worktreeRoots.ts";
import { findNearestVcsMarkerSync, resolveJjWorkspaceLayoutSync } from "./jjLayout.ts";
import { readRepoRootConfiguredVcsKindSync } from "./VcsProjectConfig.ts";

export const DEFAULT_MAX_STANDBYS_PER_SERVER = 2;
export const DEFAULT_STANDBY_IDLE_MS = 15 * 60_000;
export const DEFAULT_MAX_TRACKED_FILES = 50_000;
export const DEFAULT_MIN_FREE_DISK_BYTES = 2 * 1024 * 1024 * 1024;

const WORKTREE_ADD_TIMEOUT_MS = 60_000;
const GIT_QUICK_TIMEOUT_MS = 10_000;

export interface StandbyWorktreeLease {
  readonly entryId: string;
  readonly path: string;
  readonly baseCommitSha: string;
}

export interface StandbyWorktreePoolOptions {
  readonly checkoutHost?: WorktreeCheckoutHost;
  readonly maxServerStandbys?: number;
  readonly idleMs?: number;
  readonly maxTrackedFiles?: number;
  readonly minFreeDiskBytes?: number;
  readonly ownerBootId?: string;
  readonly ownerPid?: number;
}

export interface StandbyWorktreePoolShape {
  /**
   * Starts startup recovery for leftover rows from dead prior boots, subscribes
   * to `project.deleted`, and keeps pool cleanup attached to the provided scope.
   */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;

  /**
   * Ensures a ready detached standby worktree exists for `(repoRoot, baseBranch)`
   * at `baseCommitSha`. Returns `null` when the repo is ineligible or creation
   * fails (callers fall back to normal `git worktree add` on Send).
   */
  readonly ensureStandby: (input: {
    readonly projectId?: ProjectId;
    readonly repoRoot: string;
    readonly baseBranch: string;
    readonly baseCommitSha: string;
  }) => Effect.Effect<StandbyWorktreeLease | null>;

  /**
   * Returns an already-ready standby worktree for `(repoRoot, baseBranch)`
   * without creating one (used on empty composer focus).
   */
  readonly peekReadyStandby: (input: {
    readonly repoRoot: string;
    readonly baseBranch: string;
  }) => Effect.Effect<StandbyWorktreeLease | null>;

  /**
   * Runs a background warm-up task bound to a standby entry's lifecycle. If the
   * entry is no longer `ready`, returns immediately without running `run`.
   */
  readonly runWarmUpForStandby: (input: {
    readonly entryId: string;
    readonly draftThreadId: ThreadId;
    readonly kind: "scratch-index" | "provider";
    readonly run: Effect.Effect<void>;
  }) => Effect.Effect<void>;

  /**
   * Atomically claims a ready (or matching in-flight creating) standby worktree
   * for `baseBranch`, unlocks it, switches to `newBranch` (`--no-track`) at
   * `expectedBaseCommitSha`, and returns the claimed path. Without `baseBranch`,
   * only a standby already at that commit matches. Returns `null` on a miss, a
   * failed ownership check, or an older standby that can't be moved safely, so
   * `ThreadBootstrap` falls back to `git worktree add`.
   */
  readonly claim: (input: {
    readonly repoRoot: string;
    readonly baseBranch?: string;
    readonly expectedBaseCommitSha: string;
    readonly newBranch: string;
    readonly claimantThreadId: ThreadId;
  }) => Effect.Effect<{ readonly path: string; readonly branch: string } | null>;

  /** Retires all live standby worktrees belonging to `repoRoot`. */
  readonly retireRepo: (repoRoot: string) => Effect.Effect<void>;

  /** Retires all live standby worktrees belonging to `projectId`. */
  readonly retireProject: (projectId: ProjectId) => Effect.Effect<void>;

  /** Canonical real paths currently held by this live server's standby pool. */
  readonly activeStandbyPaths: () => Effect.Effect<ReadonlySet<string>>;

  /** Runs startup recovery for rows left by prior boots (exposed for tests). */
  readonly recoverOrphans: () => Effect.Effect<void>;
}

export class StandbyWorktreePool extends Context.Service<
  StandbyWorktreePool,
  StandbyWorktreePoolShape
>()("threadlines/vcs/StandbyWorktreePool") {}

interface ParsedWorktreeRegistration {
  readonly path: string;
  readonly branch: string | null;
  readonly lockReason: string | null;
  readonly prunable: boolean;
}

function parseWorktreeRegistrations(stdout: string): ReadonlyArray<ParsedWorktreeRegistration> {
  const registrations: Array<ParsedWorktreeRegistration> = [];
  for (const block of stdout.replaceAll("\r\n", "\n").split("\n\n")) {
    const lines = block.split("\n");
    const header = lines.find((line) => line.startsWith("worktree "));
    if (header === undefined) continue;
    const branchLine = lines.find((line) => line.startsWith("branch refs/heads/"));
    const lockLine = lines.find((line) => line === "locked" || line.startsWith("locked "));
    registrations.push({
      path: NodePath.normalize(header.slice("worktree ".length)),
      branch: branchLine?.slice("branch refs/heads/".length) ?? null,
      lockReason: lockLine === undefined ? null : lockLine.slice("locked".length).trim(),
      prunable: lines.some((line) => line === "prunable" || line.startsWith("prunable ")),
    });
  }
  return registrations;
}

function isGitConfigTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "true" || normalized === "yes" || normalized === "on" || normalized === "1";
}

function parseGitConfigNull(stdout: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const entry of stdout.split("\0")) {
    if (entry.length === 0) continue;
    const newline = entry.indexOf("\n");
    if (newline === -1) {
      values.set(entry.toLowerCase(), "true");
    } else {
      values.set(entry.slice(0, newline).toLowerCase(), entry.slice(newline + 1));
    }
  }
  return values;
}

function collectActiveSmudgeOrProcessFilters(config: ReadonlyMap<string, string>): Set<string> {
  const active = new Set<string>();
  for (const [key, value] of config) {
    if (!key.startsWith("filter.")) continue;
    const suffix = key.endsWith(".smudge")
      ? ".smudge"
      : key.endsWith(".process")
        ? ".process"
        : null;
    if (suffix === null) continue;
    const name = key.slice("filter.".length, -suffix.length);
    if (name.length === 0) continue;
    if (value.trim().length > 0) {
      active.add(name);
    }
  }
  return active;
}

function attributesFileUsesActiveFilter(
  content: string,
  activeFilters: ReadonlySet<string>,
): boolean {
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const tokens = line.split(/\s+/u);
    // Skip pattern (index 0); inspect attribute tokens.
    for (let i = 1; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (!token.startsWith("filter=")) continue;
      const filterName = token.slice("filter=".length).toLowerCase();
      if (activeFilters.has(filterName)) {
        return true;
      }
    }
  }
  return false;
}

function expandTildePath(inputPath: string): string {
  if (inputPath === "~") return NodeOs.homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return NodePath.join(NodeOs.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

/**
 * The path with links resolved. For a path that isn't on disk (a thread's
 * subfolder that was deleted or not made yet), the nearest folder above it
 * that is gets resolved and the rest is applied one name at a time, so it
 * still compares equal to, or inside, a checkout reached through a link such
 * as macOS's /var -> /private/var.
 */
async function realPathOrResolve(targetPath: string): Promise<string> {
  const realOrNull = (candidate: string) => NodeFs.realpath(candidate).catch(() => null);
  const direct = await realOrNull(targetPath);
  if (direct !== null) return direct;
  // Keep an absolute path as written: `..` must apply after links are
  // followed, as the OS does, not to the spelling. A relative one (including
  // Windows' drive-relative `D:repo`) needs its base from resolve.
  const absolute = NodePath.isAbsolute(targetPath) ? targetPath : NodePath.resolve(targetPath);
  const missing: Array<string> = [];
  let current = absolute;
  let resolved: string | null = null;
  for (;;) {
    resolved = await realOrNull(current);
    if (resolved !== null) break;
    const parent = NodePath.dirname(current);
    if (parent === current) return NodePath.resolve(targetPath);
    missing.push(NodePath.basename(current));
    current = parent;
  }
  // Each name after the part on disk: `..` steps up from a folder whose
  // links are already resolved, and a name that exists after all (reached
  // through a `..`) is resolved in turn, in case it is a link.
  for (const name of missing.toReversed()) {
    if (name === "" || name === ".") continue;
    if (name === "..") {
      resolved = NodePath.dirname(resolved);
      continue;
    }
    const next = NodePath.join(resolved, name);
    resolved = (await realOrNull(next)) ?? next;
  }
  return resolved;
}

async function normalizePathKey(targetPath: string): Promise<string> {
  const resolved = await realPathOrResolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * The keys of many paths, in order. Starts every lookup at once: each waits for
 * turns of the event loop, so on a busy server 1,400 chats' folders one after
 * another took over a minute, and 32 at a time up to 18 seconds. A lookup holds
 * no file open.
 */
const normalizePathKeys = (paths: ReadonlyArray<string>) =>
  Effect.forEach(paths, (path) => Effect.promise(() => normalizePathKey(path)), {
    concurrency: "unbounded",
  });

async function readFolderIdentity(folderPath: string): Promise<string | null> {
  try {
    const stat = await NodeFs.lstat(folderPath);
    if (!stat.isDirectory()) return null;
    const birth = Number.isFinite(stat.birthtimeMs) ? String(Math.trunc(stat.birthtimeMs)) : "";
    return `${stat.dev}:${stat.ino}:${birth}`;
  } catch {
    return null;
  }
}

async function readIndexTrackedCount(indexPath: string): Promise<number | null> {
  let handle: NodeFs.FileHandle | undefined;
  try {
    handle = await NodeFs.open(indexPath, "r");
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, 12, 0);
    if (bytesRead < 12) return null;
    if (header.toString("ascii", 0, 4) !== "DIRC") return null;
    return header.readUInt32BE(8);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readFreeDiskBytes(targetDir: string): Promise<number | null> {
  let candidate = NodePath.resolve(targetDir);
  for (let depth = 0; depth < 16; depth += 1) {
    try {
      const stats = await NodeFs.statfs(candidate);
      const free = Number(stats.bavail) * Number(stats.bsize);
      return Number.isFinite(free) ? free : null;
    } catch {
      const parent = NodePath.dirname(candidate);
      if (parent === candidate) return null;
      candidate = parent;
    }
  }
  return null;
}

async function fileOrSymlinkExists(filePath: string): Promise<boolean> {
  try {
    await NodeFs.lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function hashFileSha256(filePath: string): Promise<string | null> {
  try {
    const data = await NodeFs.readFile(filePath);
    return NodeCrypto.createHash("sha256").update(data).digest("hex");
  } catch {
    return null;
  }
}

interface TrackedWarmUpFiber {
  readonly kind: "scratch-index" | "provider" | "index-refresh";
  readonly draftThreadId: ThreadId | null;
  readonly fiber: Fiber.Fiber<void, never>;
}

interface LiveStandbyEntry {
  readonly entryId: string;
  readonly repoKey: string;
  readonly slotKey: string;
  readonly realPath: string;
  readonly record: StandbyWorktreeRecord;
  state: "ready" | "claiming" | "retiring";
  lastUsedAtMs: number;
  /** Set once Git no longer has to re-read every file to compare the checkout. */
  indexRefreshed: boolean;
  idleFiber: Fiber.Fiber<void, never> | undefined;
  readonly warmUpFibers: Set<TrackedWarmUpFiber>;
}

interface InFlightCreation {
  readonly entryId: string;
  readonly repoKey: string;
  readonly projectId: ProjectId | null;
  readonly slotKey: string;
  readonly baseCommitSha: string;
  readonly worktreePath: string;
  readonly done: Deferred.Deferred<LiveStandbyEntry | null>;
  cancelled: boolean;
}

function parseOwnerPid(ownerBootId: string): number | null {
  const match = /^pid:(\d+):/u.exec(ownerBootId);
  if (match === null) return null;
  const pid = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

type OwnershipVerificationResult =
  | { readonly kind: "owned-clean"; readonly entryGitDir: string; readonly lockedWithOurs: boolean }
  | { readonly kind: "already-claimed" }
  | { readonly kind: "missing"; readonly hasExactOurLock: boolean }
  | { readonly kind: "disown"; readonly hasExactOurLock: boolean; readonly reason: string };

export const makeStandbyWorktreePool = (options?: StandbyWorktreePoolOptions) =>
  Effect.gen(function* () {
    const poolScope = yield* Effect.scope;
    const serverConfig = yield* ServerConfig;
    const serverSettingsOption = yield* Effect.serviceOption(ServerSettingsService);
    const projectResolver = yield* makeCheckoutProjectResolver();
    const git = yield* GitVcsDriver;
    const repository = yield* StandbyWorktreeRepository;
    const snapshots = yield* ProjectionSnapshotQuery;
    const providerServiceOption = yield* Effect.serviceOption(ProviderService);
    const orchestrationEngineOption = yield* Effect.serviceOption(OrchestrationEngineService);
    const fastRefs = yield* makeGitFastRefs;
    const scratchIndexes = yield* makeScratchIndexes;

    const maxServerStandbys = Math.max(
      1,
      options?.maxServerStandbys ?? DEFAULT_MAX_STANDBYS_PER_SERVER,
    );
    const idleMs = Math.max(100, options?.idleMs ?? DEFAULT_STANDBY_IDLE_MS);
    const maxTrackedFiles = options?.maxTrackedFiles ?? DEFAULT_MAX_TRACKED_FILES;
    const minFreeDiskBytes = options?.minFreeDiskBytes ?? DEFAULT_MIN_FREE_DISK_BYTES;
    const ownerBootId =
      options?.ownerBootId !== undefined && options.ownerPid === undefined
        ? options.ownerBootId
        : `pid:${options?.ownerPid ?? process.pid}:${options?.ownerBootId ?? NodeCrypto.randomUUID()}`;

    const stateDirCanonical = yield* Effect.promise(() => normalizePathKey(serverConfig.stateDir));
    const stateDirTag = NodeCrypto.createHash("sha256")
      .update(stateDirCanonical)
      .digest("hex")
      .slice(0, 12);
    const lockReasonForEntry = (entryId: string) =>
      `${STANDBY_WORKTREE_LOCK_PREFIX}${stateDirTag}:${entryId}`;

    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

    // Live entries keyed by `entryId` and by `slotKey` (`${repoKey}\0${baseBranch}`).
    const entriesById = new Map<string, LiveStandbyEntry>();
    const readyBySlot = new Map<string, LiveStandbyEntry>();
    const creatingBySlot = new Map<string, InFlightCreation>();
    const repoSemaphores = new Map<string, Semaphore.Semaphore>();
    let shuttingDown = false;

    const slotKeyFor = (repoKey: string, baseBranch: string) => `${repoKey}\u0000${baseBranch}`;

    const withRepoPermit = <A, E, R>(repoKey: string, effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        let sem = repoSemaphores.get(repoKey);
        if (sem === undefined) {
          sem = Semaphore.makeUnsafe(1);
          repoSemaphores.set(repoKey, sem);
        }
        return sem.withPermit(effect);
      });

    const isPathInUseByAnyThread = (worktreePath: string): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const real = yield* Effect.promise(() => realPathOrResolve(worktreePath));
        const targetKey = yield* Effect.promise(() => normalizePathKey(worktreePath));

        const directChecks = real === worktreePath ? [worktreePath] : [worktreePath, real];
        for (const candidate of directChecks) {
          const used = yield* snapshots.isThreadWorkspacePathInUse(candidate);
          if (used) return true;
        }
        if (snapshots.listActiveThreadWorkspacePaths !== undefined) {
          const targetPrefix = targetKey.endsWith(NodePath.sep)
            ? targetKey
            : `${targetKey}${NodePath.sep}`;
          const activeKeys = yield* normalizePathKeys(
            yield* snapshots.listActiveThreadWorkspacePaths(),
          );
          return activeKeys.some((key) => key === targetKey || key.startsWith(targetPrefix));
        }
        return false;
      }).pipe(
        // Fail closed: if thread usage cannot be verified, never touch the folder.
        Effect.catch(() => Effect.succeed(true)),
      );

    const resolveGitCommonDir = (cwd: string): Effect.Effect<string | null> =>
      git
        .execute({
          operation: "StandbyWorktreePool.commonDir",
          cwd,
          args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          allowNonZeroExit: true,
          timeoutMs: GIT_QUICK_TIMEOUT_MS,
        })
        .pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() || null : null)),
          Effect.catch(() => Effect.succeed(null)),
        );

    /**
     * Standby worktrees live in the default `worktreesDir` and skip submodule
     * initialization and `.worktreeinclude` copying, so fall back to normal
     * `gitWorkflow.createWorktree` whenever any of those options apply.
     */
    const hasCustomWorktreeSetup = (
      repoRoot: string,
      baseCommitSha: string,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (Option.isSome(serverSettingsOption)) {
          const settings = yield* serverSettingsOption.value.readStored.pipe(
            Effect.catch(() => Effect.succeed(null)),
          );
          if (settings !== null) {
            if (settings.worktreesDirectory.trim().length > 0) {
              return true;
            }
            const effectiveSubmodules = yield* projectResolver.resolveWorktreeSubmodulesForRepoRoot(
              {
                settings,
                repoRoot,
                resolveMainCheckoutPath: (candidateCwd) =>
                  git
                    .execute({
                      operation: "StandbyWorktreePool.eligibility.resolveMainCheckout",
                      cwd: candidateCwd,
                      args: ["rev-parse", "--git-common-dir"],
                      allowNonZeroExit: true,
                      timeoutMs: GIT_QUICK_TIMEOUT_MS,
                    })
                    .pipe(
                      Effect.map((result) => {
                        if (result.exitCode !== 0) {
                          return null;
                        }
                        const raw = result.stdout.trim();
                        if (raw.length === 0) {
                          return null;
                        }
                        const resolved = NodePath.isAbsolute(raw)
                          ? NodePath.normalize(raw)
                          : NodePath.normalize(NodePath.resolve(candidateCwd, raw));
                        return NodePath.basename(resolved) === ".git"
                          ? NodePath.dirname(resolved)
                          : null;
                      }),
                      Effect.catch(() => Effect.succeed(null)),
                    ),
              },
            );
            if (effectiveSubmodules !== "none") {
              return true;
            }
          }
        }
        // `repoRoot` is the project's folder, which can sit below the repository's
        // top. The file is read from the top, as `createWorktree` does.
        const [topLevel, includeInBase] = yield* Effect.all(
          [
            git
              .execute({
                operation: "StandbyWorktreePool.eligibility.topLevel",
                cwd: repoRoot,
                args: ["rev-parse", "--show-toplevel"],
                allowNonZeroExit: true,
                timeoutMs: GIT_QUICK_TIMEOUT_MS,
              })
              .pipe(
                Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : repoRoot)),
                Effect.catch(() => Effect.succeed(null)),
              ),
            git
              .execute({
                operation: "StandbyWorktreePool.eligibility.worktreeinclude",
                cwd: repoRoot,
                args: ["cat-file", "-e", `${baseCommitSha}:.worktreeinclude`],
                allowNonZeroExit: true,
                timeoutMs: GIT_QUICK_TIMEOUT_MS,
              })
              .pipe(Effect.catch(() => Effect.succeed(null))),
          ],
          { concurrency: "unbounded" },
        );
        if (topLevel === null || (includeInBase !== null && includeInBase.exitCode === 0)) {
          return true;
        }
        return yield* Effect.promise(() =>
          fileOrSymlinkExists(NodePath.join(topLevel, ".worktreeinclude")),
        );
      });

    const isJujutsuManagedRepo = (repoRoot: string): boolean => {
      const marker = findNearestVcsMarkerSync(repoRoot);
      const layout = resolveJjWorkspaceLayoutSync(repoRoot);
      const hasJj = marker?.hasJj === true || layout !== null;
      if (!hasJj) {
        return false;
      }
      const configRoot =
        marker?.hasJj === true ? marker.rootDir : (layout?.realWorkspaceRoot ?? repoRoot);
      return readRepoRootConfiguredVcsKindSync(configRoot) !== "git";
    };

    const checkRepoEligible = (
      repoRoot: string,
      baseCommitSha: string,
    ): Effect.Effect<false | { readonly checkoutWorkersConfigured: boolean }> =>
      Effect.gen(function* () {
        if (isJujutsuManagedRepo(repoRoot)) {
          return false;
        }
        if (yield* hasCustomWorktreeSetup(repoRoot, baseCommitSha)) {
          return false;
        }
        const freeBytes = yield* Effect.promise(() => readFreeDiskBytes(serverConfig.worktreesDir));
        if (freeBytes !== null && freeBytes < minFreeDiskBytes) {
          return false;
        }

        const dirsResult = yield* git
          .execute({
            operation: "StandbyWorktreePool.eligibility.dirs",
            cwd: repoRoot,
            args: ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
            allowNonZeroExit: true,
            timeoutMs: GIT_QUICK_TIMEOUT_MS,
          })
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (dirsResult === null || dirsResult.exitCode !== 0) {
          return false;
        }
        const dirLines = dirsResult.stdout.replaceAll("\r\n", "\n").trim().split("\n");
        const gitDir = dirLines[0]?.trim();
        const commonDir = dirLines[1]?.trim();
        if (!gitDir || !commonDir) {
          return false;
        }

        const trackedCount = yield* Effect.promise(() =>
          readIndexTrackedCount(NodePath.join(gitDir, "index")),
        );
        if (trackedCount !== null && trackedCount > maxTrackedFiles) {
          return false;
        }

        const configResult = yield* git
          .execute({
            operation: "StandbyWorktreePool.eligibility.config",
            cwd: repoRoot,
            args: ["config", "--list", "--null"],
            allowNonZeroExit: true,
            timeoutMs: GIT_QUICK_TIMEOUT_MS,
          })
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (configResult === null || configResult.exitCode !== 0) {
          return false;
        }
        const config = parseGitConfigNull(configResult.stdout);

        if (
          isGitConfigTruthy(config.get("submodule.recurse")) ||
          isGitConfigTruthy(config.get("core.sparsecheckout"))
        ) {
          return false;
        }

        const configuredHooksPath = config.get("core.hookspath")?.trim();
        const expandedHooksPath =
          configuredHooksPath && configuredHooksPath.length > 0
            ? expandTildePath(configuredHooksPath)
            : null;
        const hooksDir =
          expandedHooksPath !== null
            ? NodePath.resolve(repoRoot, expandedHooksPath)
            : NodePath.join(commonDir, "hooks");
        const hookCandidates =
          process.platform === "win32"
            ? [
                "post-checkout",
                "post-checkout.exe",
                "post-checkout.sh",
                "post-checkout.bat",
                "post-checkout.cmd",
              ]
            : ["post-checkout"];
        for (const candidate of hookCandidates) {
          if (
            yield* Effect.promise(() => fileOrSymlinkExists(NodePath.join(hooksDir, candidate)))
          ) {
            return false;
          }
        }
        // When `core.hooksPath` is relative, `git worktree add` resolves it
        // inside the new worktree at `baseCommitSha`, which may introduce a
        // `post-checkout` hook not present in the source checkout.
        if (expandedHooksPath !== null && !NodePath.isAbsolute(expandedHooksPath)) {
          const normalizedRel = NodePath.posix
            .normalize(expandedHooksPath.replaceAll("\\", "/"))
            .replace(/^\.\//u, "")
            .replace(/\/+$/u, "");
          if (normalizedRel === ".." || normalizedRel.startsWith("../")) {
            return false;
          }
          for (const candidate of hookCandidates) {
            const treePath =
              normalizedRel.length === 0 || normalizedRel === "."
                ? candidate
                : `${normalizedRel}/${candidate}`;
            const existsInTarget = yield* git
              .execute({
                operation: "StandbyWorktreePool.eligibility.targetHook",
                cwd: repoRoot,
                args: ["cat-file", "-e", `${baseCommitSha}:${treePath}`],
                allowNonZeroExit: true,
                timeoutMs: GIT_QUICK_TIMEOUT_MS,
              })
              .pipe(Effect.catch(() => Effect.succeed(null)));
            if (existsInTarget === null || existsInTarget.exitCode === 0) {
              return false;
            }
          }
        }

        const activeFilters = collectActiveSmudgeOrProcessFilters(config);
        if (activeFilters.size > 0) {
          const attrPaths: Array<string> = [NodePath.join(commonDir, "info", "attributes")];
          const configuredAttrFile = config.get("core.attributesfile")?.trim();
          if (configuredAttrFile && configuredAttrFile.length > 0) {
            attrPaths.push(NodePath.resolve(repoRoot, expandTildePath(configuredAttrFile)));
          } else {
            const xdgConfigHome = process.env.XDG_CONFIG_HOME?.trim();
            attrPaths.push(
              xdgConfigHome
                ? NodePath.join(xdgConfigHome, "git", "attributes")
                : NodePath.join(NodeOs.homedir(), ".config", "git", "attributes"),
            );
          }

          for (const attrPath of attrPaths) {
            const content = yield* Effect.promise(() =>
              NodeFs.readFile(attrPath, "utf8").then(
                (text): string | null | "missing" => text,
                (error: NodeJS.ErrnoException): string | null | "missing" =>
                  error.code === "ENOENT" || error.code === "ENOTDIR" ? "missing" : null,
              ),
            );
            if (content === "missing") continue;
            if (content === null || attributesFileUsesActiveFilter(content, activeFilters)) {
              return false;
            }
          }

          // Inspect `.gitattributes` blobs committed in `baseCommitSha` (the exact
          // tree `git worktree add --detach` will check out).
          const treeNamesRes = yield* git
            .execute({
              operation: "StandbyWorktreePool.eligibility.lsTree",
              cwd: repoRoot,
              args: ["ls-tree", "-r", "-z", "--name-only", baseCommitSha],
              allowNonZeroExit: true,
              timeoutMs: GIT_QUICK_TIMEOUT_MS,
              maxOutputBytes: 16_000_000,
            })
            .pipe(Effect.catch(() => Effect.succeed(null)));
          if (
            treeNamesRes === null ||
            treeNamesRes.exitCode !== 0 ||
            treeNamesRes.stdoutTruncated
          ) {
            return false;
          }
          const committedAttrPaths = treeNamesRes.stdout
            .split("\0")
            .filter((rel) => rel === ".gitattributes" || rel.endsWith("/.gitattributes"));
          for (const rel of committedAttrPaths) {
            const blob = yield* git
              .execute({
                operation: "StandbyWorktreePool.eligibility.readAttrBlob",
                cwd: repoRoot,
                args: ["cat-file", "blob", `${baseCommitSha}:${rel}`],
                allowNonZeroExit: true,
                timeoutMs: GIT_QUICK_TIMEOUT_MS,
              })
              .pipe(Effect.catch(() => Effect.succeed(null)));
            if (
              blob === null ||
              blob.exitCode !== 0 ||
              attributesFileUsesActiveFilter(blob.stdout, activeFilters)
            ) {
              return false;
            }
          }
        }

        return {
          checkoutWorkersConfigured: configResult.stdoutTruncated || config.has("checkout.workers"),
        };
      }).pipe(Effect.catch(() => Effect.succeed(false as const)));

    const verifyStandbyOwnershipAndClean = (
      record: StandbyWorktreeRecord,
      verifyOptions?: {
        readonly allowInitializingStartupRecovery?: boolean;
        readonly allowUnlockedClaimRecovery?: boolean;
      },
    ): Effect.Effect<OwnershipVerificationResult> =>
      Effect.gen(function* () {
        // 1. Thread usage check (including symlink aliases). Fail closed.
        if (yield* isPathInUseByAnyThread(record.worktreePath)) {
          return { kind: "disown", hasExactOurLock: false, reason: "in-use-by-thread" } as const;
        }

        const targetKey = yield* Effect.promise(() => normalizePathKey(record.worktreePath));

        // 2. Folder existence, directory identity, and `.git` file pointer.
        const folderStat = yield* Effect.promise(() =>
          NodeFs.lstat(record.worktreePath).then(
            (stat) => ({ ok: true as const, stat }),
            (error: NodeJS.ErrnoException) => ({ ok: false as const, code: error.code }),
          ),
        );
        if (!folderStat.ok) {
          if (folderStat.code === "ENOENT") {
            const missingListResult = yield* git
              .execute({
                operation: "StandbyWorktreePool.verify.listWorktrees",
                cwd: record.repoRoot,
                args: ["worktree", "list", "--porcelain"],
                allowNonZeroExit: true,
                timeoutMs: GIT_QUICK_TIMEOUT_MS,
              })
              .pipe(Effect.catch(() => Effect.succeed(null)));
            const missingRegs =
              missingListResult !== null && missingListResult.exitCode === 0
                ? parseWorktreeRegistrations(missingListResult.stdout)
                : [];
            const missingKeys = yield* normalizePathKeys(missingRegs.map((entry) => entry.path));
            const missingReg = missingRegs[missingKeys.indexOf(targetKey)];
            return {
              kind: "missing",
              hasExactOurLock: missingReg?.lockReason === record.lockReason,
            } as const;
          }
          return { kind: "disown", hasExactOurLock: false, reason: "stat-failed" } as const;
        }
        if (folderStat.stat.isSymbolicLink() || !folderStat.stat.isDirectory()) {
          return { kind: "disown", hasExactOurLock: false, reason: "not-a-directory" } as const;
        }

        if (record.dirIdentity !== null) {
          const currentIdentity = yield* Effect.promise(() =>
            readFolderIdentity(record.worktreePath),
          );
          if (!isSameFolderIdentity(record.dirIdentity, currentIdentity)) {
            return {
              kind: "disown",
              hasExactOurLock: false,
              reason: "dir-identity-mismatch",
            } as const;
          }
        }

        const dotGitText = yield* Effect.promise(() =>
          NodeFs.readFile(NodePath.join(record.worktreePath, ".git"), "utf8").catch(() => null),
        );
        const pointer =
          dotGitText === null ? undefined : /^gitdir: (.+?)\s*$/u.exec(dotGitText)?.[1];
        if (pointer === undefined) {
          return { kind: "disown", hasExactOurLock: false, reason: "invalid-dot-git" } as const;
        }
        const entryGitDir = NodePath.resolve(record.worktreePath, pointer);

        // Run all read-only Git ownership, HEAD, status, and index-flag checks concurrently.
        const [listResult, commonDir, symHead, revHead, statusRes, lsFilesRes] = yield* Effect.all(
          [
            git
              .execute({
                operation: "StandbyWorktreePool.verify.listWorktrees",
                cwd: record.repoRoot,
                args: ["worktree", "list", "--porcelain"],
                allowNonZeroExit: true,
                timeoutMs: GIT_QUICK_TIMEOUT_MS,
              })
              .pipe(Effect.catch(() => Effect.succeed(null))),
            resolveGitCommonDir(record.repoRoot),
            git
              .execute({
                operation: "StandbyWorktreePool.verify.symHead",
                cwd: record.worktreePath,
                args: ["symbolic-ref", "--quiet", "HEAD"],
                allowNonZeroExit: true,
                timeoutMs: GIT_QUICK_TIMEOUT_MS,
              })
              .pipe(Effect.catch(() => Effect.succeed(null))),
            git
              .execute({
                operation: "StandbyWorktreePool.verify.headSha",
                cwd: record.worktreePath,
                args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
                allowNonZeroExit: true,
                timeoutMs: GIT_QUICK_TIMEOUT_MS,
              })
              .pipe(Effect.catch(() => Effect.succeed(null))),
            git
              .execute({
                operation: "StandbyWorktreePool.verify.status",
                cwd: record.worktreePath,
                args: [
                  "--no-optional-locks",
                  "-c",
                  "diff.ignoreSubmodules=none",
                  "status",
                  "--porcelain=v1",
                  "-z",
                  "-uall",
                  "--ignored=matching",
                ],
                allowNonZeroExit: true,
                timeoutMs: GIT_QUICK_TIMEOUT_MS,
              })
              .pipe(Effect.catch(() => Effect.succeed(null))),
            git
              .execute({
                operation: "StandbyWorktreePool.verify.lsFiles",
                cwd: record.worktreePath,
                args: ["--no-optional-locks", "ls-files", "-v", "-z"],
                allowNonZeroExit: true,
                timeoutMs: GIT_QUICK_TIMEOUT_MS,
              })
              .pipe(Effect.catch(() => Effect.succeed(null))),
          ],
          { concurrency: "unbounded" },
        );

        if (listResult === null || listResult.exitCode !== 0) {
          return { kind: "disown", hasExactOurLock: false, reason: "list-failed" } as const;
        }
        const registrations = parseWorktreeRegistrations(listResult.stdout);
        const registrationKeys = yield* normalizePathKeys(registrations.map((entry) => entry.path));
        const registration = registrations[registrationKeys.indexOf(targetKey)];
        if (registration === undefined) {
          return { kind: "disown", hasExactOurLock: false, reason: "not-registered" } as const;
        }

        // 3. Verify `.git` file points into `<repoCommonDir>/worktrees/<expectedEntryName>`.
        if (commonDir === null) {
          return { kind: "disown", hasExactOurLock: false, reason: "common-dir-failed" } as const;
        }
        const expectedParentKey = yield* Effect.promise(() =>
          normalizePathKey(NodePath.join(commonDir, "worktrees")),
        );
        const actualParentKey = yield* Effect.promise(() =>
          normalizePathKey(NodePath.dirname(entryGitDir)),
        );
        if (
          actualParentKey !== expectedParentKey ||
          NodePath.basename(entryGitDir) !== record.expectedEntryName
        ) {
          return { kind: "disown", hasExactOurLock: false, reason: "gitdir-mismatch" } as const;
        }

        // 4. Exact lock reason verification (with crash-recovery handling for `creating` & `claiming`).
        const hasExactOurLock = registration.lockReason === record.lockReason;
        const isInitializingRecovery =
          verifyOptions?.allowInitializingStartupRecovery === true &&
          record.state === "creating" &&
          !record.folderExistedBeforeCreate &&
          registration.lockReason === GIT_ADDING_LOCK_REASON;
        if (!hasExactOurLock && !isInitializingRecovery) {
          if (
            verifyOptions?.allowUnlockedClaimRecovery === true &&
            record.state === "claiming" &&
            registration.lockReason === null
          ) {
            if (
              symHead !== null &&
              symHead.exitCode === 0 &&
              record.claimedByBranch !== null &&
              symHead.stdout.trim() === `refs/heads/${record.claimedByBranch}`
            ) {
              return { kind: "already-claimed" } as const;
            }
          } else {
            return {
              kind: "disown",
              hasExactOurLock: false,
              reason: "lock-reason-mismatch",
            } as const;
          }
        }

        // 5. HEAD must still be detached at the exact recorded baseCommitSha.
        if (
          symHead === null ||
          symHead.exitCode === 0 ||
          revHead === null ||
          revHead.exitCode !== 0 ||
          revHead.stdout.trim() !== record.baseCommitSha
        ) {
          return { kind: "disown", hasExactOurLock, reason: "head-changed" } as const;
        }

        // 6. Clean working tree (tracked, staged, untracked, ignored, submodules)
        //    AND clean index flags (no `--assume-unchanged` / `--skip-worktree`).
        if (statusRes === null || statusRes.exitCode !== 0 || statusRes.stdout.length > 0) {
          return { kind: "disown", hasExactOurLock, reason: "working-tree-not-clean" } as const;
        }
        if (lsFilesRes === null || lsFilesRes.exitCode !== 0) {
          return { kind: "disown", hasExactOurLock, reason: "ls-files-failed" } as const;
        }
        for (const item of lsFilesRes.stdout.split("\0")) {
          if (item.length === 0) continue;
          // Only plain tracked entries (`H `) are untouched. Lowercase `h` is
          // `--assume-unchanged` and `S`/`s` is `--skip-worktree`.
          if (!item.startsWith("H ")) {
            return { kind: "disown", hasExactOurLock, reason: "index-flags-modified" } as const;
          }
        }

        return {
          kind: "owned-clean",
          entryGitDir,
          lockedWithOurs: hasExactOurLock || isInitializingRecovery,
        } as const;
      }).pipe(
        Effect.catch(() =>
          Effect.succeed<OwnershipVerificationResult>({
            kind: "disown",
            hasExactOurLock: false,
            reason: "verify-error",
          }),
        ),
      );

    const unlockStandby = (repoRoot: string, worktreePath: string): Effect.Effect<boolean> =>
      git
        .execute({
          operation: "StandbyWorktreePool.unlock",
          cwd: repoRoot,
          args: ["worktree", "unlock", worktreePath],
          allowNonZeroExit: true,
          timeoutMs: GIT_QUICK_TIMEOUT_MS,
          env: { LC_ALL: "C" },
        })
        .pipe(
          Effect.map((result) => result.exitCode === 0),
          Effect.catch(() => Effect.succeed(false)),
        );

    const removeCleanWorktreeNoForce = (
      repoRoot: string,
      worktreePath: string,
    ): Effect.Effect<boolean> =>
      git
        .execute({
          operation: "StandbyWorktreePool.removeClean",
          cwd: repoRoot,
          args: ["-c", "core.longpaths=true", "worktree", "remove", worktreePath],
          allowNonZeroExit: true,
          timeoutMs: process.platform === "win32" ? 5 * 60_000 : WORKTREE_ADD_TIMEOUT_MS,
          env: { LC_ALL: "C" },
        })
        .pipe(
          Effect.map((result) => result.exitCode === 0),
          Effect.catch(() => Effect.succeed(false)),
        );

    const interruptAllWarmUps = (entry: LiveStandbyEntry) =>
      Effect.suspend(() => {
        const fibers = [...entry.warmUpFibers];
        entry.warmUpFibers.clear();
        return Effect.forEach(
          fibers,
          (tracked) => Fiber.interrupt(tracked.fiber).pipe(Effect.ignore),
          { concurrency: "unbounded", discard: true },
        );
      });

    const discardProviderStateForCwd = (
      cwd: string,
      discardOptions?: { readonly keepThreadId?: ThreadId },
    ): Effect.Effect<void> => {
      if (
        Option.isNone(providerServiceOption) ||
        providerServiceOption.value.discardStandbysForCwd === undefined
      ) {
        return Effect.void;
      }
      return providerServiceOption.value
        .discardStandbysForCwd(cwd, discardOptions)
        .pipe(Effect.ignore);
    };

    const retireLiveEntry = (
      entry: LiveStandbyEntry,
      retireOptions?: { readonly fromIdleTimer?: boolean },
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (entry.state === "retiring") {
          return;
        }
        entry.state = "retiring";
        if (readyBySlot.get(entry.slotKey) === entry) {
          readyBySlot.delete(entry.slotKey);
        }
        const idleFiber = entry.idleFiber;
        entry.idleFiber = undefined;
        if (idleFiber !== undefined && retireOptions?.fromIdleTimer !== true) {
          yield* Fiber.interrupt(idleFiber).pipe(Effect.ignore);
        }

        // Stop every warm-up fiber and release every provider handle/watcher
        // before touching the worktree on disk (critical on Windows).
        yield* interruptAllWarmUps(entry);
        yield* discardProviderStateForCwd(entry.record.worktreePath);

        yield* repository
          .markRetiring({ entryId: entry.entryId, updatedAt: yield* nowIso })
          .pipe(Effect.ignore);

        const verified = yield* verifyStandbyOwnershipAndClean(entry.record);
        switch (verified.kind) {
          case "owned-clean": {
            const unlocked = verified.lockedWithOurs
              ? yield* unlockStandby(entry.record.repoRoot, entry.record.worktreePath)
              : true;
            if (unlocked) {
              const removed = yield* removeCleanWorktreeNoForce(
                entry.record.repoRoot,
                entry.record.worktreePath,
              );
              if (!removed) {
                yield* Effect.logWarning(
                  "standby worktree removal refused without --force; leaving for Cleanup",
                  { entryId: entry.entryId, path: entry.record.worktreePath },
                );
              }
            }
            break;
          }
          case "missing": {
            if (verified.hasExactOurLock) {
              yield* unlockStandby(entry.record.repoRoot, entry.record.worktreePath);
            }
            break;
          }
          case "disown": {
            if (verified.hasExactOurLock) {
              yield* unlockStandby(entry.record.repoRoot, entry.record.worktreePath);
            }
            yield* Effect.logInfo("disowning modified standby worktree for Cleanup", {
              entryId: entry.entryId,
              path: entry.record.worktreePath,
              reason: verified.reason,
            });
            break;
          }
          case "already-claimed":
            break;
        }

        entriesById.delete(entry.entryId);
        yield* repository.deleteById(entry.entryId).pipe(Effect.ignore);
      }).pipe(Effect.ignoreCause({ log: false }));

    /**
     * Clears racy-git stat entries in the newly created standby index once the
     * wall-clock second advances past checkout creation, cutting subsequent
     * `git --no-optional-locks status` calls on large repos from ~600 ms to ~20 ms.
     * Interruptible while sleeping; uninterruptible once `git update-index` starts
     * so `.git/worktrees/<id>/index.lock` is never left behind.
     */
    const scheduleBackgroundIndexRefresh = (entry: LiveStandbyEntry): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (entry.state !== "ready" || shuttingDown) return;
        const nowMs = yield* Clock.currentTimeMillis;
        const waitMs = Math.max(50, 1_050 - (nowMs % 1_000));
        let tracked: TrackedWarmUpFiber | undefined;
        const fiber = yield* Effect.sleep(Duration.millis(waitMs)).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (entry.state !== "ready" || shuttingDown) {
                return Effect.void;
              }
              return Effect.uninterruptible(
                git
                  .execute({
                    operation: "StandbyWorktreePool.refreshIndex",
                    cwd: entry.record.worktreePath,
                    args: ["update-index", "-q", "--refresh"],
                    allowNonZeroExit: true,
                    timeoutMs: GIT_QUICK_TIMEOUT_MS,
                  })
                  .pipe(
                    Effect.flatMap((result) => {
                      if (result.exitCode !== 0) return Effect.void;
                      entry.indexRefreshed = true;
                      return scratchIndexes.standbyIndexRefreshed(entry.realPath);
                    }),
                    Effect.ignore,
                  ),
              );
            }),
          ),
          Effect.ignoreCause({ log: false }),
          Effect.ensuring(
            Effect.sync(() => {
              if (tracked !== undefined) {
                entry.warmUpFibers.delete(tracked);
              }
            }),
          ),
          Effect.forkIn(poolScope),
        );
        tracked = {
          kind: "index-refresh",
          draftThreadId: null,
          fiber,
        };
        if (entry.state !== "ready" || shuttingDown) {
          yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
          return;
        }
        entry.warmUpFibers.add(tracked);
      }).pipe(Effect.ignoreCause({ log: false }));

    const scheduleIdleTimer = (entry: LiveStandbyEntry): Effect.Effect<void> =>
      Effect.gen(function* () {
        const previous = entry.idleFiber;
        entry.idleFiber = undefined;
        if (previous !== undefined) {
          yield* Fiber.interrupt(previous).pipe(Effect.ignore);
        }
        if (entry.state !== "ready") {
          return;
        }
        const fiber = yield* Effect.sleep(Duration.millis(idleMs)).pipe(
          Effect.andThen(
            withRepoPermit(
              entry.repoKey,
              Effect.suspend(() => {
                if (entry.state !== "ready" || entriesById.get(entry.entryId) !== entry) {
                  return Effect.void;
                }
                if (entry.idleFiber === fiber) {
                  entry.idleFiber = undefined;
                }
                return retireLiveEntry(entry, { fromIdleTimer: true });
              }),
            ),
          ),
          Effect.ignore,
          Effect.forkIn(poolScope),
        );
        if (entry.state === "ready") {
          entry.idleFiber = fiber;
        } else {
          yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
        }
      });

    const evictOldestIfOverCap = (keepSlotKey: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        while (readyBySlot.size + creatingBySlot.size >= maxServerStandbys) {
          let oldest: LiveStandbyEntry | undefined;
          for (const candidate of readyBySlot.values()) {
            if (candidate.slotKey === keepSlotKey || candidate.state !== "ready") continue;
            if (oldest === undefined || candidate.lastUsedAtMs < oldest.lastUsedAtMs) {
              oldest = candidate;
            }
          }
          if (oldest === undefined) {
            return;
          }
          // Avoid deadlocking if oldest shares our repoKey; callers hold repo permit only for their own repo.
          if (oldest.repoKey === keepSlotKey.split("\u0000")[0]) {
            yield* retireLiveEntry(oldest);
          } else {
            yield* withRepoPermit(oldest.repoKey, retireLiveEntry(oldest));
          }
        }
      });

    const createDetachedLockedWorktree = (input: {
      readonly repoRoot: string;
      readonly worktreePath: string;
      readonly baseCommitSha: string;
      readonly lockReason: string;
      readonly checkoutWorkersConfigured: boolean;
    }): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const workerArgs = input.checkoutWorkersConfigured
          ? []
          : worktreeCheckoutWorkerArgs(options?.checkoutHost);
        const addWithReason = yield* git
          .execute({
            operation: "StandbyWorktreePool.create.addLocked",
            cwd: input.repoRoot,
            args: [
              "-c",
              "core.longpaths=true",
              ...workerArgs,
              "worktree",
              "add",
              "--detach",
              "--lock",
              "--reason",
              input.lockReason,
              input.worktreePath,
              input.baseCommitSha,
            ],
            allowNonZeroExit: true,
            timeoutMs: WORKTREE_ADD_TIMEOUT_MS,
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (addWithReason !== null && addWithReason.exitCode === 0) {
          return true;
        }
        // Fallback for Git < 2.33 that does not accept `--reason` on `worktree add`.
        const stderr = addWithReason?.stderr ?? "";
        if (!/unknown option.*reason|usage:\s*git worktree add/iu.test(stderr)) {
          return false;
        }
        const addPlain = yield* git
          .execute({
            operation: "StandbyWorktreePool.create.addDetached",
            cwd: input.repoRoot,
            args: [
              "-c",
              "core.longpaths=true",
              ...workerArgs,
              "worktree",
              "add",
              "--detach",
              input.worktreePath,
              input.baseCommitSha,
            ],
            allowNonZeroExit: true,
            timeoutMs: WORKTREE_ADD_TIMEOUT_MS,
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (addPlain === null || addPlain.exitCode !== 0) {
          return false;
        }
        const lockResult = yield* git
          .execute({
            operation: "StandbyWorktreePool.create.lock",
            cwd: input.repoRoot,
            args: ["worktree", "lock", "--reason", input.lockReason, input.worktreePath],
            allowNonZeroExit: true,
            timeoutMs: GIT_QUICK_TIMEOUT_MS,
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.catch(() => Effect.succeed(null)));
        return lockResult !== null && lockResult.exitCode === 0;
      });

    const pickFreshStandbyPath = (repoRoot: string, commonDir: string) =>
      Effect.gen(function* () {
        const repoName = NodePath.basename(repoRoot);
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const entryId = NodeCrypto.randomBytes(8).toString("hex");
          const worktreePath = NodePath.resolve(serverConfig.worktreesDir, repoName, entryId);
          const gitEntryPath = NodePath.join(commonDir, "worktrees", entryId);
          const [folderExists, gitEntryExists] = yield* Effect.all([
            Effect.promise(() => fileOrSymlinkExists(worktreePath)),
            Effect.promise(() => fileOrSymlinkExists(gitEntryPath)),
          ]);
          if (!folderExists && !gitEntryExists) {
            return { entryId, worktreePath } as const;
          }
        }
        return null;
      });

    const ensureStandby: StandbyWorktreePoolShape["ensureStandby"] = (input) =>
      Effect.gen(function* () {
        if (shuttingDown) return null;
        const repoKey = yield* Effect.promise(() => normalizePathKey(input.repoRoot));
        const slotKey = slotKeyFor(repoKey, input.baseBranch);

        // Fast path: join an existing creation for the exact same commit.
        const existingInFlight = creatingBySlot.get(slotKey);
        if (
          existingInFlight !== undefined &&
          existingInFlight.baseCommitSha === input.baseCommitSha
        ) {
          const created = yield* Deferred.await(existingInFlight.done);
          if (created !== null && created.state === "ready") {
            created.lastUsedAtMs = yield* Clock.currentTimeMillis;
            yield* scheduleIdleTimer(created);
            return {
              entryId: created.entryId,
              path: created.record.worktreePath,
              baseCommitSha: created.record.baseCommitSha,
            };
          }
          return null;
        }

        const preparation = yield* withRepoPermit(
          repoKey,
          Effect.gen(function* () {
            if (shuttingDown) return { kind: "none" as const };
            const currentReady = readyBySlot.get(slotKey);
            if (currentReady !== undefined && currentReady.state === "ready") {
              if (currentReady.record.baseCommitSha === input.baseCommitSha) {
                currentReady.lastUsedAtMs = yield* Clock.currentTimeMillis;
                yield* scheduleIdleTimer(currentReady);
                return { kind: "ready" as const, entry: currentReady };
              }
              // Base commit moved: never reset in place; retire old and create a fresh path.
              yield* retireLiveEntry(currentReady);
            }

            const stillCreating = creatingBySlot.get(slotKey);
            if (stillCreating !== undefined) {
              if (stillCreating.baseCommitSha === input.baseCommitSha) {
                return { kind: "join" as const, inFlight: stillCreating };
              }
              // Older creation in flight for a stale commit: mark cancelled so it retires once done.
              stillCreating.cancelled = true;
              return { kind: "none" as const };
            }

            const eligibility = yield* checkRepoEligible(input.repoRoot, input.baseCommitSha);
            if (!eligibility) {
              return { kind: "none" as const };
            }

            yield* evictOldestIfOverCap(slotKey);
            if (readyBySlot.size + creatingBySlot.size >= maxServerStandbys) {
              return { kind: "none" as const };
            }

            const commonDir = yield* resolveGitCommonDir(input.repoRoot);
            if (commonDir === null) {
              return { kind: "none" as const };
            }

            const picked = yield* pickFreshStandbyPath(input.repoRoot, commonDir);
            if (picked === null) {
              return { kind: "none" as const };
            }

            const { entryId, worktreePath } = picked;
            const lockReason = lockReasonForEntry(entryId);
            const createdAt = yield* nowIso;
            const record: StandbyWorktreeRecord = {
              entryId,
              repoRoot: input.repoRoot,
              projectId: input.projectId ?? null,
              worktreePath,
              expectedEntryName: entryId,
              baseBranch: input.baseBranch,
              baseCommitSha: input.baseCommitSha,
              lockReason,
              ownerBootId,
              dirIdentity: null,
              indexSha256: null,
              state: "creating",
              claimedByBranch: null,
              folderExistedBeforeCreate: false,
              createdAt,
              updatedAt: createdAt,
            };

            // Persist ownership row BEFORE creating the checkout on disk.
            const persisted = yield* repository.insert(record).pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            );
            if (!persisted) {
              return { kind: "none" as const };
            }

            const done = yield* Deferred.make<LiveStandbyEntry | null>();
            const inFlight: InFlightCreation = {
              entryId,
              repoKey,
              projectId: input.projectId ?? null,
              slotKey,
              baseCommitSha: input.baseCommitSha,
              worktreePath,
              done,
              cancelled: false,
            };
            creatingBySlot.set(slotKey, inFlight);
            return { kind: "create" as const, record, commonDir, inFlight, eligibility };
          }),
        );

        if (preparation.kind === "none") return null;
        if (preparation.kind === "ready") {
          return {
            entryId: preparation.entry.entryId,
            path: preparation.entry.record.worktreePath,
            baseCommitSha: preparation.entry.record.baseCommitSha,
          };
        }
        if (preparation.kind === "join") {
          const joined = yield* Deferred.await(preparation.inFlight.done);
          return joined !== null && joined.state === "ready"
            ? {
                entryId: joined.entryId,
                path: joined.record.worktreePath,
                baseCommitSha: joined.record.baseCommitSha,
              }
            : null;
        }

        // Run slow `git worktree add` outside the repo permit so claims on other
        // commits or reads do not stall behind it, while `creatingBySlot` lets
        // exact-SHA callers join cleanly.
        const { record, commonDir, inFlight } = preparation;
        let createdEntry: LiveStandbyEntry | null = null;
        return yield* Effect.gen(function* () {
          const created = yield* createDetachedLockedWorktree({
            checkoutWorkersConfigured: preparation.eligibility.checkoutWorkersConfigured,
            repoRoot: record.repoRoot,
            worktreePath: record.worktreePath,
            baseCommitSha: record.baseCommitSha,
            lockReason: record.lockReason,
          });
          if (!created) {
            yield* recoverPersistedRow(record);
            return null;
          }

          const [dirIdentity, realPath, headCheck, indexSha256] = yield* Effect.all(
            [
              Effect.promise(() => readFolderIdentity(record.worktreePath)),
              Effect.promise(() => realPathOrResolve(record.worktreePath)),
              git
                .execute({
                  operation: "StandbyWorktreePool.create.verifyHead",
                  cwd: record.worktreePath,
                  args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
                  allowNonZeroExit: true,
                  timeoutMs: GIT_QUICK_TIMEOUT_MS,
                })
                .pipe(Effect.catch(() => Effect.succeed(null))),
              Effect.promise(() =>
                hashFileSha256(
                  NodePath.join(commonDir, "worktrees", record.expectedEntryName, "index"),
                ),
              ),
              // Detached standbys bypass GitVcsDriver.createWorktree. Record the
              // fresh index before anyone can warm it or claim the checkout.
              scratchIndexes.recordCheckout(record.worktreePath, (args, env, options) =>
                git.execute({
                  operation: "StandbyWorktreePool.create.recordCheckout",
                  cwd: record.worktreePath,
                  args,
                  env,
                  ...options,
                  timeoutMs: 5_000,
                }),
              ),
            ],
            { concurrency: "unbounded" },
          );

          const updatedAt = yield* nowIso;
          const readyRecord: StandbyWorktreeRecord = {
            ...record,
            dirIdentity,
            indexSha256,
            state: "ready",
            updatedAt,
          };

          if (
            headCheck === null ||
            headCheck.exitCode !== 0 ||
            headCheck.stdout.trim() !== record.baseCommitSha
          ) {
            yield* recoverPersistedRow(readyRecord);
            return null;
          }

          yield* repository
            .markReady({
              entryId: record.entryId,
              dirIdentity,
              indexSha256,
              updatedAt,
            })
            .pipe(Effect.ignore);

          const liveEntry: LiveStandbyEntry = {
            entryId: record.entryId,
            repoKey,
            slotKey,
            realPath,
            record: readyRecord,
            state: "ready",
            lastUsedAtMs: yield* Clock.currentTimeMillis,
            indexRefreshed: false,
            idleFiber: undefined,
            warmUpFibers: new Set(),
          };

          if (shuttingDown || inFlight.cancelled) {
            yield* withRepoPermit(repoKey, retireLiveEntry(liveEntry));
            return null;
          }

          yield* withRepoPermit(
            repoKey,
            Effect.gen(function* () {
              if (shuttingDown || inFlight.cancelled) {
                yield* retireLiveEntry(liveEntry);
                return;
              }
              entriesById.set(liveEntry.entryId, liveEntry);
              readyBySlot.set(slotKey, liveEntry);
              yield* scheduleIdleTimer(liveEntry);
              yield* scheduleBackgroundIndexRefresh(liveEntry);
              createdEntry = liveEntry;
            }),
          );
          return createdEntry !== null
            ? {
                entryId: createdEntry.entryId,
                path: createdEntry.record.worktreePath,
                baseCommitSha: createdEntry.record.baseCommitSha,
              }
            : null;
        }).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              if (creatingBySlot.get(slotKey) === inFlight) {
                creatingBySlot.delete(slotKey);
              }
              return Deferred.succeed(inFlight.done, createdEntry).pipe(Effect.ignore);
            }),
          ),
        );
      }).pipe(Effect.catch(() => Effect.succeed(null)));

    const peekReadyStandby: StandbyWorktreePoolShape["peekReadyStandby"] = (input) =>
      Effect.gen(function* () {
        if (shuttingDown) return null;
        const repoKey = yield* Effect.promise(() => normalizePathKey(input.repoRoot));
        const entry = readyBySlot.get(slotKeyFor(repoKey, input.baseBranch));
        if (entry === undefined || entry.state !== "ready") {
          return null;
        }
        return {
          entryId: entry.entryId,
          path: entry.record.worktreePath,
          baseCommitSha: entry.record.baseCommitSha,
        };
      }).pipe(Effect.catch(() => Effect.succeed(null)));

    const runWarmUpForStandby: StandbyWorktreePoolShape["runWarmUpForStandby"] = (input) =>
      Effect.gen(function* () {
        const entry = entriesById.get(input.entryId);
        if (entry === undefined || entry.state !== "ready" || shuttingDown) {
          return;
        }
        let tracked: TrackedWarmUpFiber | undefined;
        const fiber = yield* input.run.pipe(
          Effect.ignoreCause({ log: false }),
          Effect.ensuring(
            Effect.sync(() => {
              if (tracked !== undefined) {
                entry.warmUpFibers.delete(tracked);
              }
            }),
          ),
          Effect.forkIn(poolScope),
        );
        tracked = {
          kind: input.kind,
          draftThreadId: input.draftThreadId,
          fiber,
        };
        if (entry.state !== "ready" || shuttingDown) {
          yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
          return;
        }
        entry.warmUpFibers.add(tracked);
      }).pipe(Effect.ignoreCause({ log: false }));

    /**
     * Whether any `.gitattributes` differs between two commits. Switching
     * rewrites only changed files, so the others would keep line endings from
     * the old rules. Reads as true when Git can't say.
     */
    const attributesChanged = (cwd: string, from: string, to: string): Effect.Effect<boolean> =>
      git
        .execute({
          operation: "StandbyWorktreePool.claim.attributes",
          cwd,
          args: [
            "diff",
            "--quiet",
            "--no-ext-diff",
            from,
            to,
            "--",
            ":(top,glob)**/.gitattributes",
          ],
          allowNonZeroExit: true,
          timeoutMs: GIT_QUICK_TIMEOUT_MS,
        })
        .pipe(
          Effect.map((result) => result.exitCode !== 0),
          Effect.catch(() => Effect.succeed(true)),
        );

    const claim: StandbyWorktreePoolShape["claim"] = (input) =>
      Effect.gen(function* () {
        if (shuttingDown || (readyBySlot.size === 0 && creatingBySlot.size === 0)) return null;
        const repoKey = yield* Effect.promise(() => normalizePathKey(input.repoRoot));
        if (
          !Array.from(readyBySlot.values()).some((entry) => entry.repoKey === repoKey) &&
          !Array.from(creatingBySlot.values()).some((entry) => entry.repoKey === repoKey)
        )
          return null;
        if (isJujutsuManagedRepo(input.repoRoot)) {
          return null;
        }
        if (yield* hasCustomWorktreeSetup(input.repoRoot, input.expectedBaseCommitSha)) {
          return null;
        }

        // Join an in-flight creation if it is already building the exact commit we need.
        const matchingInFlight = (() => {
          if (input.baseBranch !== undefined) {
            const candidate = creatingBySlot.get(slotKeyFor(repoKey, input.baseBranch));
            return candidate?.baseCommitSha === input.expectedBaseCommitSha ? candidate : undefined;
          }
          for (const candidate of creatingBySlot.values()) {
            if (
              candidate.repoKey === repoKey &&
              candidate.baseCommitSha === input.expectedBaseCommitSha
            ) {
              return candidate;
            }
          }
          return undefined;
        })();
        if (matchingInFlight !== undefined) {
          yield* Deferred.await(matchingInFlight.done).pipe(Effect.ignore);
        }

        const picked = yield* withRepoPermit(
          repoKey,
          Effect.gen(function* () {
            if (shuttingDown) return null;
            let matched: LiveStandbyEntry | undefined;

            if (input.baseBranch !== undefined) {
              const candidate = readyBySlot.get(slotKeyFor(repoKey, input.baseBranch));
              if (candidate !== undefined && candidate.state === "ready") {
                matched = candidate;
              }
            } else {
              for (const candidate of readyBySlot.values()) {
                if (
                  candidate.repoKey === repoKey &&
                  candidate.state === "ready" &&
                  candidate.record.baseCommitSha === input.expectedBaseCommitSha
                ) {
                  matched = candidate;
                  break;
                }
              }
            }

            if (matched === undefined) {
              return null;
            }

            // Reserve atomically so no new warm-up or concurrent claim can attach.
            matched.state = "claiming";
            readyBySlot.delete(matched.slotKey);
            const idleFiber = matched.idleFiber;
            matched.idleFiber = undefined;
            if (idleFiber !== undefined) {
              yield* Fiber.interrupt(idleFiber).pipe(Effect.ignore);
            }
            return matched;
          }),
        );

        if (picked === null) {
          return null;
        }

        // The base branch may have moved since this checkout was prepared.
        const outdated = picked.record.baseCommitSha !== input.expectedBaseCommitSha;
        let moveWorkerArgs: ReadonlyArray<string> = [];
        if (outdated) {
          const [eligibility, attributesDiffer] = picked.indexRefreshed
            ? yield* Effect.all(
                [
                  checkRepoEligible(input.repoRoot, input.expectedBaseCommitSha),
                  attributesChanged(
                    input.repoRoot,
                    picked.record.baseCommitSha,
                    input.expectedBaseCommitSha,
                  ),
                ],
                { concurrency: "unbounded" },
              )
            : ([false, true] as const);
          if (eligibility === false || attributesDiffer) {
            // Retire in the background so Send falls back to `worktree add` immediately.
            yield* withRepoPermit(picked.repoKey, retireLiveEntry(picked)).pipe(
              Effect.forkIn(poolScope),
            );
            return null;
          }
          if (!eligibility.checkoutWorkersConfigured) {
            moveWorkerArgs = worktreeCheckoutWorkerArgs(options?.checkoutHost);
          }
        }

        // Stop provider warm-ups belonging to other drafts, discard other drafts'
        // thread-scoped provider standbys, and await any in-flight scratch-index
        // build (avoids a Windows `.git/index` lock conflict during `git switch`).
        const otherProviderFibers: Array<TrackedWarmUpFiber> = [];
        const scratchIndexFibers: Array<TrackedWarmUpFiber> = [];
        for (const tracked of picked.warmUpFibers) {
          if (tracked.kind === "scratch-index") {
            scratchIndexFibers.push(tracked);
          } else if (
            tracked.kind === "index-refresh" ||
            outdated ||
            tracked.draftThreadId !== input.claimantThreadId
          ) {
            otherProviderFibers.push(tracked);
          }
        }
        yield* Effect.all(
          [
            Effect.forEach(
              otherProviderFibers,
              (tracked) => {
                picked.warmUpFibers.delete(tracked);
                return Fiber.interrupt(tracked.fiber).pipe(Effect.ignore);
              },
              { concurrency: "unbounded", discard: true },
            ),
            Effect.forEach(
              scratchIndexFibers,
              (tracked) => Fiber.await(tracked.fiber).pipe(Effect.ignore),
              { concurrency: "unbounded", discard: true },
            ),
          ],
          { concurrency: "unbounded" },
        );
        // An agent warmed in an outdated checkout may have read files that are
        // about to change, so not even the claimant keeps one.
        yield* discardProviderStateForCwd(
          picked.record.worktreePath,
          outdated ? undefined : { keepThreadId: input.claimantThreadId },
        );

        const abortClaim = (unlockIfOurs: boolean) =>
          Effect.gen(function* () {
            yield* interruptAllWarmUps(picked);
            yield* discardProviderStateForCwd(picked.record.worktreePath);
            if (unlockIfOurs) {
              yield* unlockStandby(picked.record.repoRoot, picked.record.worktreePath);
            }
            entriesById.delete(picked.entryId);
            yield* repository.deleteById(picked.entryId).pipe(Effect.ignore);
          });

        const verified = yield* verifyStandbyOwnershipAndClean(picked.record);
        if (verified.kind !== "owned-clean") {
          yield* abortClaim(
            verified.kind === "disown" || verified.kind === "missing"
              ? verified.hasExactOurLock
              : false,
          );
          return null;
        }

        // Persist `claiming` state + target branch before mutating git.
        const claimingPersisted = yield* repository
          .markClaiming({
            entryId: picked.entryId,
            claimedByBranch: input.newBranch,
            updatedAt: yield* nowIso,
          })
          .pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          );
        if (!claimingPersisted) {
          yield* abortClaim(verified.lockedWithOurs);
          return null;
        }

        const unlocked = verified.lockedWithOurs
          ? yield* unlockStandby(picked.record.repoRoot, picked.record.worktreePath)
          : true;
        if (!unlocked) {
          yield* abortClaim(false);
          return null;
        }

        const switched = yield* git
          .execute({
            operation: "StandbyWorktreePool.claim.switch",
            cwd: picked.record.worktreePath,
            args: outdated
              ? [
                  "-c",
                  "core.longpaths=true",
                  ...moveWorkerArgs,
                  "switch",
                  "--no-track",
                  // Git would silently replace an ignored file written since the check above.
                  "--no-overwrite-ignore",
                  "-c",
                  input.newBranch,
                  input.expectedBaseCommitSha,
                ]
              : ["switch", "--no-track", "-c", input.newBranch],
            allowNonZeroExit: true,
            timeoutMs: outdated ? WORKTREE_ADD_TIMEOUT_MS : GIT_QUICK_TIMEOUT_MS,
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.catch(() => Effect.succeed(null)));

        if (switched === null || switched.exitCode !== 0) {
          // Clean up only if still untouched at detached HEAD; otherwise leave for Cleanup.
          yield* interruptAllWarmUps(picked);
          yield* discardProviderStateForCwd(picked.record.worktreePath);
          const afterFail = yield* verifyStandbyOwnershipAndClean(
            { ...picked.record, state: "claiming", claimedByBranch: input.newBranch },
            { allowUnlockedClaimRecovery: true },
          );
          if (afterFail.kind === "owned-clean") {
            yield* removeCleanWorktreeNoForce(picked.record.repoRoot, picked.record.worktreePath);
          }
          entriesById.delete(picked.entryId);
          yield* repository.deleteById(picked.entryId).pipe(Effect.ignore);
          return null;
        }

        // Verify HEAD now points to `refs/heads/<newBranch>` at `expectedBaseCommitSha`.
        const fastVerified = yield* fastRefs.verifyWorktreeHeadBranchFast(
          picked.record.worktreePath,
          input.newBranch,
        );
        let branchVerified = fastVerified;
        if (!branchVerified) {
          const symRef = yield* git
            .execute({
              operation: "StandbyWorktreePool.claim.verifyBranch",
              cwd: picked.record.worktreePath,
              args: ["symbolic-ref", "--quiet", "HEAD"],
              allowNonZeroExit: true,
              timeoutMs: GIT_QUICK_TIMEOUT_MS,
            })
            .pipe(Effect.catch(() => Effect.succeed(null)));
          branchVerified =
            symRef !== null &&
            symRef.exitCode === 0 &&
            symRef.stdout.trim() === `refs/heads/${input.newBranch}`;
        }
        const headCommit = yield* git
          .execute({
            operation: "StandbyWorktreePool.claim.verifyCommit",
            cwd: picked.record.worktreePath,
            args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
            allowNonZeroExit: true,
            timeoutMs: GIT_QUICK_TIMEOUT_MS,
          })
          .pipe(Effect.catch(() => Effect.succeed(null)));

        if (
          !branchVerified ||
          headCommit === null ||
          headCommit.exitCode !== 0 ||
          headCommit.stdout.trim() !== input.expectedBaseCommitSha
        ) {
          yield* interruptAllWarmUps(picked);
          yield* discardProviderStateForCwd(picked.record.worktreePath);
          entriesById.delete(picked.entryId);
          yield* repository.deleteById(picked.entryId).pipe(Effect.ignore);
          return null;
        }

        if (git.invalidateListRefsCache !== undefined) {
          yield* git.invalidateListRefsCache(picked.record.repoRoot).pipe(Effect.ignore);
        }
        // Stamp a fresh Threadlines provenance marker so automatic cleanup and
        // manual cleanup know when this checkout was claimed for a thread.
        yield* writeWorktreeOriginMarker({
          worktreePath: picked.record.worktreePath,
          copyWorktreeInclude: false,
        }).pipe(Effect.ignore);
        entriesById.delete(picked.entryId);
        yield* repository.deleteById(picked.entryId).pipe(Effect.ignore);
        return { path: picked.record.worktreePath, branch: input.newBranch };
      }).pipe(Effect.catch(() => Effect.succeed(null)));

    const recoverPersistedRow = (record: StandbyWorktreeRecord): Effect.Effect<void> =>
      Effect.gen(function* () {
        const verified = yield* verifyStandbyOwnershipAndClean(record, {
          allowInitializingStartupRecovery: true,
          allowUnlockedClaimRecovery: true,
        });
        switch (verified.kind) {
          case "already-claimed":
            // Claim already switched git before crash; leave checkout to the thread.
            break;
          case "owned-clean": {
            const unlocked = verified.lockedWithOurs
              ? yield* unlockStandby(record.repoRoot, record.worktreePath)
              : true;
            if (unlocked) {
              yield* removeCleanWorktreeNoForce(record.repoRoot, record.worktreePath);
            }
            break;
          }
          case "missing": {
            if (verified.hasExactOurLock) {
              yield* unlockStandby(record.repoRoot, record.worktreePath);
            }
            break;
          }
          case "disown": {
            if (verified.hasExactOurLock) {
              yield* unlockStandby(record.repoRoot, record.worktreePath);
            }
            break;
          }
        }
        yield* repository.deleteById(record.entryId).pipe(Effect.ignore);
      }).pipe(Effect.ignoreCause({ log: false }));

    const recoverOrphans: StandbyWorktreePoolShape["recoverOrphans"] = () =>
      Effect.gen(function* () {
        const rows = yield* repository
          .listAll()
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StandbyWorktreeRecord>));
        const orphaned = rows.filter((row) => {
          if (row.ownerBootId === ownerBootId || entriesById.has(row.entryId)) {
            return false;
          }
          // If another live server process shares this ledger, never touch its active rows.
          const ownerPid = parseOwnerPid(row.ownerBootId);
          if (ownerPid !== null && isPidAlive(ownerPid)) {
            return false;
          }
          return true;
        });
        for (const row of orphaned) {
          const repoKey = yield* Effect.promise(() => normalizePathKey(row.repoRoot));
          yield* withRepoPermit(repoKey, recoverPersistedRow(row));
        }
      }).pipe(Effect.ignoreCause({ log: false }));

    const retireRepo: StandbyWorktreePoolShape["retireRepo"] = (repoRoot) =>
      Effect.gen(function* () {
        const repoKey = yield* Effect.promise(() => normalizePathKey(repoRoot));
        for (const inFlight of creatingBySlot.values()) {
          if (inFlight.repoKey === repoKey) {
            inFlight.cancelled = true;
          }
        }
        yield* withRepoPermit(
          repoKey,
          Effect.gen(function* () {
            const targets = [...entriesById.values()].filter(
              (entry) => entry.repoKey === repoKey && entry.state === "ready",
            );
            for (const target of targets) {
              yield* retireLiveEntry(target);
            }
          }),
        );
      }).pipe(Effect.ignoreCause({ log: false }));

    const retireProject: StandbyWorktreePoolShape["retireProject"] = (projectId) =>
      Effect.gen(function* () {
        for (const inFlight of creatingBySlot.values()) {
          if (inFlight.projectId === projectId) {
            inFlight.cancelled = true;
          }
        }
        const matchingRepoRoots = new Set<string>();
        for (const entry of entriesById.values()) {
          if (entry.record.projectId === projectId) {
            matchingRepoRoots.add(entry.record.repoRoot);
          }
        }
        for (const repoRoot of matchingRepoRoots) {
          yield* retireRepo(repoRoot);
        }
      }).pipe(Effect.ignoreCause({ log: false }));

    const activeStandbyPaths: StandbyWorktreePoolShape["activeStandbyPaths"] = () =>
      Effect.gen(function* () {
        const paths = new Set<string>();
        for (const entry of entriesById.values()) {
          if (entry.state === "ready" || entry.state === "claiming") {
            paths.add(entry.realPath);
          }
        }
        for (const inFlight of creatingBySlot.values()) {
          const resolved = yield* Effect.promise(() => realPathOrResolve(inFlight.worktreePath));
          paths.add(resolved);
        }
        return paths;
      });

    const shutdownAll = Effect.gen(function* () {
      shuttingDown = true;
      for (const inFlight of creatingBySlot.values()) {
        inFlight.cancelled = true;
      }
      // Wait for any in-flight creations to finish so they self-retire cleanly.
      yield* Effect.forEach(
        [...creatingBySlot.values()],
        (inFlight) => Deferred.await(inFlight.done).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true },
      );
      const remaining = [...entriesById.values()].filter((entry) => entry.state === "ready");
      yield* Effect.forEach(
        remaining,
        (entry) => withRepoPermit(entry.repoKey, retireLiveEntry(entry)),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.ignoreCause({ log: false }));

    yield* Scope.addFinalizer(poolScope, shutdownAll);

    const start: StandbyWorktreePoolShape["start"] = () =>
      Effect.gen(function* () {
        yield* Effect.forkScoped(recoverOrphans());
        if (Option.isSome(orchestrationEngineOption)) {
          const domainEvents = orchestrationEngineOption.value.streamDomainEvents;
          yield* Effect.forkScoped(
            Stream.runForEach(domainEvents, (event) => {
              if (event.type !== "project.deleted") {
                return Effect.void;
              }
              return retireProject(event.payload.projectId);
            }).pipe(
              Effect.tapCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : Effect.logWarning("standby worktree pool event listener failed", {
                      cause: Cause.pretty(cause),
                    }),
              ),
              Effect.ignore,
            ),
          );
        }
      });

    return {
      start,
      ensureStandby,
      peekReadyStandby,
      runWarmUpForStandby,
      claim,
      retireRepo,
      retireProject,
      activeStandbyPaths,
      recoverOrphans,
    } satisfies StandbyWorktreePoolShape;
  });

export const StandbyWorktreePoolLive = Layer.effect(StandbyWorktreePool, makeStandbyWorktreePool());
