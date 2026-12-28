// @effect-diagnostics nodeBuiltinImport:off
import { createHash, randomUUID } from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  GitCommandError,
  type GitInspectForcePushResult,
  type VcsCommitDetailsResult,
  type VcsCommitGraphResult,
  type VcsCreateRefResult,
  type VcsCreateWorktreeResult,
  type VcsDeleteBranchResult,
  type VcsDiscardChangesResult,
  type VcsJujutsuStatusSummary,
  type VcsListRefsResult,
  type VcsListWorktreesResult,
  type VcsListWorktreeSnapshotsResult,
  type VcsMergeRefResult,
  VcsProcessExitError,
  type VcsPullResult,
  type VcsRef,
  type VcsRestoreWorktreeSnapshotResult,
  type VcsStatusResult,
  type VcsSwitchRefResult,
  type VcsWorktreeStatus,
} from "@threadlines/contracts";
import {
  mergeGitStatusParts,
  parseRepositoryWebUrlFromRemoteUrl,
  resolveAutoFeatureBranchName,
  sanitizeBranchFragment,
} from "@threadlines/shared/git";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import { resolveEffectiveSourceControlSettings } from "@threadlines/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";
import { PlainFs } from "./plainFs.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { parseGitConfigList, type GitConfigSnapshot } from "./gitConfigSnapshot.ts";
import type {
  ExecuteGitResult,
  GitLocalStatusDetails,
  GitPreparedCommitContext,
  GitPushResult,
  GitRangeContext,
  GitRemoteStatusDetails,
  GitStatusDetails,
  GitVcsDriverShape,
  GitWorktreeBaseCommitRef,
  GitWorktreeBaseRef,
  GitWorktreeEntry,
} from "./GitVcsDriver.ts";
import { PUSH_TIMEOUT_MS } from "./GitVcsDriver.ts";
import { type ExactBytes, makeExactBytes } from "./exactBytes.ts";
import { jjCommand } from "./JjVcsDriver.ts";
import {
  forgetRecordedJjWorkspaceSync,
  isPathStrictlyWithin,
  type JjWorkspaceLayout,
  readJjActiveBookmarksSync,
  readJjFolderIdentitySync,
  readJjWorkspaceActiveBookmarkSync,
  readRecordedJjWorkspacesSync,
  recordJjWorkspacePathSync,
  refusalReasonForRemovingJjWorkspaceSync,
  resolveJjWorkspaceLayout,
  updateJjWorkspaceActiveBookmarkHintsSync,
  writeJjWorkspaceActiveBookmarkSync,
} from "./jjLayout.ts";
import {
  JJ_BOOKMARK_LIST_TEMPLATE,
  JJ_COMMIT_SNAPSHOT_TEMPLATE,
  JJ_ROOT_COMMIT_ID,
  JJ_WORKSPACE_LIST_TEMPLATE_UNIVERSAL,
  JJ_WORKSPACE_LIST_TEMPLATE_WITH_ROOT,
  jjLiteralFilePattern,
  normalizeRefNameForJj,
  parseJjBookmarkList,
  parseJjCommitSnapshots,
  parseJjDiffSummaryToWorkingTree,
  parseJjGitDiffToWorkingTree,
  parseJjRemoteList,
  parseJjResolveList,
  parseJjWorkspaceList,
  parseJjWorkspaceListPlain,
  selectActiveJjBookmark,
  splitDescriptionSubjectAndBody,
  toJjRevset,
  toVcsCommitGraphCommit,
  jjLocalBookmarkRevset,
  jjRemoteBookmarkRevset,
  type ParsedJjBookmarkEntry,
  type ParsedJjCommitSnapshot,
  type ParsedJjRemote,
} from "./jjParsers.ts";
import * as VcsProcess from "./VcsProcess.ts";
import { canRebuildIgnoredPaths } from "./rebuildableIgnoredPaths.ts";
import { holdsMount } from "./removeFolderTree.ts";
import { copyWorktreeIncludeFiles } from "./worktreeInclude.ts";
import { isSameFolderIdentity, resolveActiveWorktreesDir } from "./worktreeRoots.ts";
import {
  buildWorktreeSnapshotCommitMessage,
  buildWorktreeSnapshotRefName,
  isWorktreeSnapshotRefName,
  type ParsedWorktreeSnapshot,
  parseWorktreeSnapshotCommit,
  toPublicWorktreeSnapshot,
  WORKTREE_SNAPSHOT_REF_PREFIX,
} from "./worktreeSnapshots.ts";

const WORKING_TREE_DIFF_MAX_BYTES = 10 * 1024 * 1024;
const COMMIT_GRAPH_DEFAULT_LIMIT = 80;
const COMMIT_GRAPH_MAX_LIMIT = 500;
const REFS_DEFAULT_LIMIT = 200;

export interface JjVcsWorkflowShape extends GitVcsDriverShape {
  /** Create a local bookmark on a specific revision (never implicitly targeting dirty `@`). */
  readonly createBookmarkAtRevision: (input: {
    readonly cwd: string;
    readonly refName: string;
    readonly revision: string;
    readonly setActive?: boolean;
  }) => Effect.Effect<VcsCreateRefResult, GitCommandError>;
  /** Push a specific named bookmark after verifying its commit SHA matches `expectedCommitSha`. */
  readonly pushBookmark: (input: {
    readonly cwd: string;
    readonly bookmark: string;
    readonly remoteName: string;
    readonly expectedCommitSha: string;
  }) => Effect.Effect<GitPushResult, GitCommandError>;
}

export class JjVcsWorkflow extends Context.Service<JjVcsWorkflow, JjVcsWorkflowShape>()(
  "threadlines/vcs/JjVcsWorkflow",
) {}

const isGitCommandError = Schema.is(GitCommandError);
const isVcsProcessExitError = Schema.is(VcsProcessExitError);

function mapVcsErrorToGitCommandError(
  operation: string,
  command: string,
  cwd: string,
  error: unknown,
): GitCommandError {
  if (isGitCommandError(error)) {
    return error;
  }
  // An exit error's message leads with the step's internal name; its detail is
  // what jj said.
  const said = isVcsProcessExitError(error) ? error.detail.trim() : "";
  const detail = said || (error instanceof Error ? error.message : String(error));
  return new GitCommandError({
    operation,
    command,
    cwd,
    detail,
  });
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isProtectedMetadataPath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/").replace(/^\/+/u, "");
  return normalized.split("/").some((segment) => {
    const lower = segment.toLowerCase();
    return lower === ".jj" || lower === ".git";
  });
}

function isValidCommitSha(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[0-9a-fA-F]{40,64}$/u.test(value);
}

function formatCommitMessage(subject: string, body: string): string {
  const trimmedSubject = subject.trim();
  const trimmedBody = body.trim();
  if (trimmedBody.length === 0) {
    return trimmedSubject;
  }
  return `${trimmedSubject}\n\n${trimmedBody}`;
}

export const make = Effect.fn("makeJjVcsWorkflow")(function* () {
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const fileSystem = yield* FileSystem.FileSystem;
  const serverConfig = yield* Effect.serviceOption(ServerConfig);
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const lastRemoteFetchMsByRepo = new Map<string, number>();

  const runJj = (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    options?: {
      readonly stdin?: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly allowNonZeroExit?: boolean;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
      readonly appendTruncationMarker?: boolean;
    },
  ): Effect.Effect<ExecuteGitResult, GitCommandError> =>
    jjCommand(vcsProcess, operation, cwd, args, options).pipe(
      Effect.mapError((error) =>
        mapVcsErrorToGitCommandError(operation, `jj ${args.join(" ")}`, cwd, error),
      ),
    );

  const runBackingGit = (
    operation: string,
    layout: JjWorkspaceLayout,
    args: ReadonlyArray<string>,
    options?: {
      readonly stdin?: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly allowNonZeroExit?: boolean;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
      readonly includeWorkTree?: boolean;
      readonly exactBytes?: ExactBytes | undefined;
    },
  ): Effect.Effect<ExecuteGitResult, GitCommandError> => {
    if (layout.realBackingGitDir === null) {
      return Effect.fail(
        new GitCommandError({
          operation,
          command: `git ${args.join(" ")}`,
          cwd: layout.realWorkspaceRoot,
          detail: "This Jujutsu repository has no backing Git store.",
        }),
      );
    }
    return vcsProcess
      .run({
        operation,
        command: "git",
        args: ["-c", "core.fsmonitor=false", ...(options?.exactBytes?.args ?? []), ...args],
        cwd: layout.realWorkspaceRoot,
        env: {
          LC_ALL: "C",
          LANGUAGE: "C",
          ...options?.env,
          ...options?.exactBytes?.env,
          GIT_DIR: layout.realBackingGitDir,
          ...(options?.includeWorkTree === true ? { GIT_WORK_TREE: layout.realWorkspaceRoot } : {}),
        },
        ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
        ...(options?.allowNonZeroExit !== undefined
          ? { allowNonZeroExit: options.allowNonZeroExit }
          : {}),
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options?.maxOutputBytes !== undefined
          ? { maxOutputBytes: options.maxOutputBytes }
          : {}),
      })
      .pipe(
        Effect.mapError((error) =>
          mapVcsErrorToGitCommandError(
            operation,
            `git ${args.join(" ")}`,
            layout.realWorkspaceRoot,
            error,
          ),
        ),
      );
  };

  const requireLayout = (
    operation: string,
    cwd: string,
  ): Effect.Effect<JjWorkspaceLayout, GitCommandError> =>
    resolveJjWorkspaceLayout(cwd).pipe(
      Effect.flatMap((layout) =>
        layout !== null
          ? Effect.succeed(layout)
          : Effect.fail(
              new GitCommandError({
                operation,
                command: "jj workspace root",
                cwd,
                detail: `Not a Jujutsu repository: ${cwd}`,
              }),
            ),
      ),
    );

  const listRemotesInternal = Effect.fn("JjVcsWorkflow.listRemotesInternal")(function* (
    cwd: string,
  ): Effect.fn.Return<ReadonlyArray<ParsedJjRemote>, GitCommandError> {
    const result = yield* runJj(
      "JjVcsWorkflow.listRemotes",
      cwd,
      ["git", "remote", "list", "--ignore-working-copy"],
      { allowNonZeroExit: true, timeoutMs: 5_000, maxOutputBytes: 64 * 1024 },
    );
    if (result.exitCode !== 0) {
      return [];
    }
    return parseJjRemoteList(result.stdout);
  });

  const listBookmarksInternal = Effect.fn("JjVcsWorkflow.listBookmarksInternal")(function* (
    cwd: string,
    ignoreWorkingCopy = true,
  ): Effect.fn.Return<ReadonlyArray<ParsedJjBookmarkEntry>, GitCommandError> {
    const args = [
      "bookmark",
      "list",
      "--all-remotes",
      ...(ignoreWorkingCopy ? ["--ignore-working-copy"] : []),
      "-T",
      JJ_BOOKMARK_LIST_TEMPLATE,
    ];
    const result = yield* runJj("JjVcsWorkflow.listBookmarks", cwd, args, {
      allowNonZeroExit: true,
      timeoutMs: 10_000,
      maxOutputBytes: 2 * 1024 * 1024,
    });
    if (result.exitCode !== 0) {
      return [];
    }
    return parseJjBookmarkList(result.stdout);
  });

  const readCommitSnapshot = Effect.fn("JjVcsWorkflow.readCommitSnapshot")(function* (
    cwd: string,
    revset: string,
    ignoreWorkingCopy: boolean,
  ): Effect.fn.Return<ParsedJjCommitSnapshot | null, GitCommandError> {
    const args = [
      "log",
      "--no-graph",
      ...(ignoreWorkingCopy ? ["--ignore-working-copy"] : []),
      "-r",
      revset,
      "-n",
      "1",
      "-T",
      JJ_COMMIT_SNAPSHOT_TEMPLATE,
    ];
    const result = yield* runJj("JjVcsWorkflow.readCommitSnapshot", cwd, args, {
      allowNonZeroExit: true,
      timeoutMs: 10_000,
      maxOutputBytes: 512 * 1024,
    });
    if (result.exitCode !== 0) {
      return null;
    }
    return parseJjCommitSnapshots(result.stdout)[0] ?? null;
  });

  const countRevsetStrict = Effect.fn("JjVcsWorkflow.countRevsetStrict")(function* (
    operation: string,
    cwd: string,
    revset: string,
  ): Effect.fn.Return<number, GitCommandError> {
    const result = yield* runJj(
      operation,
      cwd,
      ["log", "--no-graph", "--ignore-working-copy", "-r", revset, "-T", '"1\\n"'],
      { allowNonZeroExit: true, timeoutMs: 10_000, maxOutputBytes: 256 * 1024 },
    );
    if (result.exitCode !== 0 || result.stdoutTruncated) {
      return yield* new GitCommandError({
        operation,
        command: `jj log -r ${revset}`,
        cwd,
        detail:
          result.stderr.trim() ||
          (result.stdoutTruncated
            ? "Revset count output exceeded buffer limit."
            : "Failed to evaluate Jujutsu revset ancestry."),
      });
    }
    let count = 0;
    for (const line of result.stdout.split(/\r?\n/u)) {
      if (line === "1") count += 1;
    }
    return count;
  });

  const resolveLocalBookmarkRev = (
    bookmarkName: string,
    localEntry: ParsedJjBookmarkEntry | null,
    localSha: string | null,
  ): string =>
    localEntry?.conflict === true && isValidCommitSha(localSha)
      ? localSha
      : jjLocalBookmarkRevset(bookmarkName);

  const resolveUniqueConflictedLocalSide = Effect.fn(
    "JjVcsWorkflow.resolveUniqueConflictedLocalSide",
  )(function* (
    cwd: string,
    bookmarkName: string,
    bookmarks: ReadonlyArray<ParsedJjBookmarkEntry>,
  ): Effect.fn.Return<string | null, GitCommandError> {
    const targetsRes = yield* runJj(
      "JjVcsWorkflow.resolveConflictedBookmark",
      cwd,
      [
        "log",
        "--no-graph",
        "--ignore-working-copy",
        "-r",
        jjLocalBookmarkRevset(bookmarkName),
        "-T",
        'commit_id ++ "\\n"',
      ],
      { allowNonZeroExit: true, timeoutMs: 10_000, maxOutputBytes: 64 * 1024 },
    ).pipe(Effect.catch(() => Effect.succeed(null)));
    if (targetsRes === null || targetsRes.exitCode !== 0) {
      return null;
    }
    const remoteCommitIds = new Set(
      bookmarks
        .filter((b) => b.remote !== null && b.present && b.name === bookmarkName && b.commitId)
        .map((b) => b.commitId!),
    );
    const localOnlySides = [
      ...new Set(
        targetsRes.stdout
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter((sha) => isValidCommitSha(sha) && !remoteCommitIds.has(sha)),
      ),
    ];
    return localOnlySides.length === 1 ? (localOnlySides[0] ?? null) : null;
  });

  const countRevset = Effect.fn("JjVcsWorkflow.countRevset")(function* (
    cwd: string,
    revset: string,
  ): Effect.fn.Return<number, GitCommandError> {
    return yield* countRevsetStrict("JjVcsWorkflow.countRevset", cwd, revset).pipe(
      Effect.catch(() => Effect.succeed(0)),
    );
  });

  const resolveDefaultBookmarkName = Effect.fn("JjVcsWorkflow.resolveDefaultBookmarkName")(
    function* (
      cwd: string,
      bookmarks: ReadonlyArray<ParsedJjBookmarkEntry>,
      primaryRemote: string | null,
    ): Effect.fn.Return<string | null, GitCommandError> {
      const trunkSnapshot = yield* readCommitSnapshot(cwd, "trunk()", true);
      if (trunkSnapshot) {
        if (trunkSnapshot.localBookmarks.includes("main")) return "main";
        if (trunkSnapshot.localBookmarks.includes("master")) return "master";
        if (trunkSnapshot.localBookmarks[0]) return trunkSnapshot.localBookmarks[0];
        for (const remoteRef of trunkSnapshot.remoteBookmarks) {
          const slash = remoteRef.indexOf("/");
          if (slash > 0) {
            const remote = remoteRef.slice(0, slash);
            const name = remoteRef.slice(slash + 1);
            if (primaryRemote === null || remote === primaryRemote) {
              return name;
            }
          }
        }
      }
      const localNames = new Set(
        bookmarks.filter((b) => b.remote === null && b.present).map((b) => b.name),
      );
      if (localNames.has("main")) return "main";
      if (localNames.has("master")) return "master";
      if (primaryRemote !== null) {
        const remoteNames = new Set(
          bookmarks.filter((b) => b.remote === primaryRemote && b.present).map((b) => b.name),
        );
        if (remoteNames.has("main")) return "main";
        if (remoteNames.has("master")) return "master";
      }
      return null;
    },
  );

  /**
   * Resolves the base revset used to measure ahead-of-default / unmerged work.
   * Uses `trunk()` when it points at a real commit; falls back to the local
   * default bookmark in local-only repositories without a remote where `trunk()`
   * resolves to `root()`.
   */
  const resolveDefaultBaseRevset = Effect.fn("JjVcsWorkflow.resolveDefaultBaseRevset")(function* (
    cwd: string,
    defaultBookmarkName: string | null,
  ): Effect.fn.Return<string, GitCommandError> {
    const trunkSnapshot = yield* readCommitSnapshot(cwd, "trunk()", true);
    if (trunkSnapshot && trunkSnapshot.commitId !== JJ_ROOT_COMMIT_ID) {
      return "trunk()";
    }
    if (defaultBookmarkName !== null) {
      return jjLocalBookmarkRevset(defaultBookmarkName);
    }
    return "trunk()";
  });

  const listWorkspacesInternal = Effect.fn("JjVcsWorkflow.listWorkspacesInternal")(function* (
    cwd: string,
    layout: JjWorkspaceLayout,
  ) {
    const runList = (template: string) =>
      runJj(
        "JjVcsWorkflow.listWorkspaces",
        cwd,
        ["workspace", "list", "--ignore-working-copy", "-T", template],
        { allowNonZeroExit: true, timeoutMs: 10_000, maxOutputBytes: 256 * 1024 },
      );

    let result = yield* runList(JJ_WORKSPACE_LIST_TEMPLATE_WITH_ROOT);
    if (result.exitCode !== 0) {
      result = yield* runList(JJ_WORKSPACE_LIST_TEMPLATE_UNIVERSAL);
    }
    let entries = result.exitCode === 0 ? parseJjWorkspaceList(result.stdout) : [];
    if (result.exitCode !== 0) {
      // Pre-v0.32 jj does not support `-T` on `workspace list`: fall back to
      // default plain-text output and match `@`'s commit ID for `isCurrent`.
      const plain = yield* runJj(
        "JjVcsWorkflow.listWorkspaces.plain",
        cwd,
        ["workspace", "list", "--ignore-working-copy"],
        { allowNonZeroExit: true, timeoutMs: 10_000, maxOutputBytes: 256 * 1024 },
      );
      if (plain.exitCode === 0) {
        const wc = yield* readCommitSnapshot(cwd, "@", true);
        entries = parseJjWorkspaceListPlain(plain.stdout, wc?.commitId ?? null);
      }
    }
    const recorded = readRecordedJjWorkspacesSync(layout.realJjRepoDir);

    const validateCandidatePath = (
      candidatePath: string | null | undefined,
      expectSecondary: boolean,
    ): Effect.Effect<string | null> =>
      Effect.gen(function* () {
        if (!candidatePath || candidatePath.trim().length === 0) {
          return null;
        }
        const candidateLayout = yield* resolveJjWorkspaceLayout(candidatePath);
        if (candidateLayout === null) {
          return null;
        }
        if (!areFilesystemPathsEqual(candidateLayout.realJjRepoDir, layout.realJjRepoDir)) {
          return null;
        }
        if (expectSecondary && !candidateLayout.isSecondaryWorkspace) {
          return null;
        }
        return candidateLayout.realWorkspaceRoot;
      });

    const resolved: Array<{
      readonly name: string;
      readonly path: string | null;
      readonly missing: boolean;
      readonly isMain: boolean;
      readonly isCurrent: boolean;
      readonly commitId: string | null;
      readonly localBookmarks: ReadonlyArray<string>;
      readonly parentLocalBookmarks: ReadonlyArray<string>;
    }> = [];

    for (const entry of entries) {
      const isMain = entry.name === "default";
      // Per-entry root resolution & live identity validation (even when
      // `jj workspace list` returned a root on jj 0.38+, older workspaces can
      // omit it or have moved on disk).
      let validatedPath: string | null = null;
      if (entry.isCurrent) {
        validatedPath = layout.realWorkspaceRoot;
      }
      if (validatedPath === null && entry.root !== null) {
        validatedPath = yield* validateCandidatePath(entry.root, !isMain);
      }
      if (validatedPath === null && isMain && layout.mainWorkspaceRoot !== null) {
        validatedPath = yield* validateCandidatePath(layout.mainWorkspaceRoot, false);
      }
      if (validatedPath === null) {
        const recordedPath = recorded.workspaces[entry.name]?.path;
        if (recordedPath) {
          validatedPath = yield* validateCandidatePath(recordedPath, !isMain);
        }
      }
      const fallbackPath =
        validatedPath ??
        entry.root ??
        (isMain ? layout.mainWorkspaceRoot : (recorded.workspaces[entry.name]?.path ?? null));
      resolved.push({
        name: entry.name,
        path: fallbackPath,
        missing: validatedPath === null,
        isMain,
        isCurrent: entry.isCurrent,
        commitId: entry.commitId,
        localBookmarks: entry.localBookmarks,
        parentLocalBookmarks: entry.parentLocalBookmarks,
      });
    }

    return resolved;
  });

  const resolveCurrentWorkspaceName = Effect.fn("JjVcsWorkflow.resolveCurrentWorkspaceName")(
    function* (cwd: string, layout: JjWorkspaceLayout) {
      const workspaces = yield* listWorkspacesInternal(cwd, layout);
      const current = workspaces.find((ws) => ws.isCurrent);
      if (current) {
        return current.name;
      }
      return layout.isSecondaryWorkspace ? NodePath.basename(layout.realWorkspaceRoot) : "default";
    },
  );

  const readWorkingTreeStatusStrict = Effect.fn("JjVcsWorkflow.readWorkingTreeStatusStrict")(
    function* (
      workspaceRoot: string,
    ): Effect.fn.Return<VcsStatusResult["workingTree"], GitCommandError> {
      const diffResult = yield* runJj(
        "JjVcsWorkflow.readWorkingTreeStatusStrict",
        workspaceRoot,
        ["diff", "--git"],
        {
          allowNonZeroExit: true,
          timeoutMs: 15_000,
          maxOutputBytes: 4 * 1024 * 1024,
        },
      );
      if (diffResult.exitCode === 0 && !diffResult.stdoutTruncated) {
        return parseJjGitDiffToWorkingTree(diffResult.stdout);
      }
      const summaryResult = yield* runJj(
        "JjVcsWorkflow.readWorkingTreeStatusStrictSummary",
        workspaceRoot,
        ["diff", "--summary"],
        {
          allowNonZeroExit: true,
          timeoutMs: 15_000,
          maxOutputBytes: 2 * 1024 * 1024,
        },
      );
      if (summaryResult.exitCode === 0 && !summaryResult.stdoutTruncated) {
        return parseJjDiffSummaryToWorkingTree(summaryResult.stdout);
      }
      return yield* new GitCommandError({
        operation: "JjVcsWorkflow.readWorkingTreeStatusStrict",
        command: "jj diff --summary",
        cwd: workspaceRoot,
        detail:
          summaryResult.stderr.trim() ||
          (summaryResult.stdoutTruncated
            ? "Jujutsu diff summary output exceeded buffer limit."
            : "Failed to inspect Jujutsu working copy changes."),
      });
    },
  );

  const readWorkingTreeStatus = Effect.fn("JjVcsWorkflow.readWorkingTreeStatus")(function* (
    workspaceRoot: string,
  ): Effect.fn.Return<VcsStatusResult["workingTree"], GitCommandError> {
    return yield* readWorkingTreeStatusStrict(workspaceRoot).pipe(
      Effect.catch(() => Effect.succeed({ files: [], insertions: 0, deletions: 0 })),
    );
  });

  /**
   * Strict cleanliness check proving zero Jujutsu working-copy diffs, zero
   * conflicts, zero untracked files, and zero gitignored files on disk
   * (excluding `.jj` and `.git`). Fails closed (`false`) on any error.
   * `allowRebuildable` accepts ignored packages, build output and tool caches.
   */
  const checkWorktreeCleanIncludingIgnored = Effect.fn(
    "JjVcsWorkflow.checkWorktreeCleanIncludingIgnored",
  )(function* (worktreePath: string, allowRebuildable: boolean): Effect.fn.Return<boolean> {
    const targetLayout = yield* resolveJjWorkspaceLayout(worktreePath);
    if (targetLayout === null || targetLayout.realBackingGitDir === null) {
      return false;
    }
    const [strictTree, wcSnapshot] = yield* Effect.all([
      readWorkingTreeStatusStrict(targetLayout.realWorkspaceRoot).pipe(
        Effect.catch(() => Effect.succeed(null)),
      ),
      readCommitSnapshot(targetLayout.realWorkspaceRoot, "@", true).pipe(
        Effect.catch(() => Effect.succeed(null)),
      ),
    ]);
    if (
      strictTree === null ||
      strictTree.files.length > 0 ||
      wcSnapshot === null ||
      wcSnapshot.hasConflict ||
      !isValidCommitSha(wcSnapshot.commitId)
    ) {
      return false;
    }
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "threadlines-jj-clean-"));
    const tempIndexPath = NodePath.join(tempDir, "index");
    return yield* Effect.gen(function* () {
      const readTree = yield* runBackingGit(
        "JjVcsWorkflow.checkWorktreeCleanIncludingIgnored.readTree",
        targetLayout,
        ["read-tree", wcSnapshot.commitId],
        {
          allowNonZeroExit: true,
          timeoutMs: 10_000,
          env: { GIT_INDEX_FILE: tempIndexPath },
        },
      ).pipe(Effect.catch(() => Effect.succeed(null)));
      if (readTree === null || readTree.exitCode !== 0) {
        return false;
      }
      const [ignored, untracked] = yield* Effect.all(
        [
          runBackingGit(
            "JjVcsWorkflow.checkWorktreeCleanIncludingIgnored.ignored",
            targetLayout,
            ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
            {
              allowNonZeroExit: true,
              timeoutMs: 10_000,
              includeWorkTree: true,
              env: { GIT_INDEX_FILE: tempIndexPath },
            },
          ).pipe(Effect.catch(() => Effect.succeed(null))),
          runBackingGit(
            "JjVcsWorkflow.checkWorktreeCleanIncludingIgnored.untracked",
            targetLayout,
            ["ls-files", "--others", "--exclude-standard", "--directory", "-z"],
            {
              allowNonZeroExit: true,
              timeoutMs: 10_000,
              includeWorkTree: true,
              env: { GIT_INDEX_FILE: tempIndexPath },
            },
          ).pipe(Effect.catch(() => Effect.succeed(null))),
        ],
        { concurrency: "unbounded" },
      );
      if (
        ignored === null ||
        ignored.exitCode !== 0 ||
        ignored.stdoutTruncated ||
        untracked === null ||
        untracked.exitCode !== 0 ||
        untracked.stdoutTruncated
      ) {
        return false;
      }
      const leftovers = (stdout: string) =>
        stdout.split("\0").filter((entry) => entry.length > 0 && !isProtectedMetadataPath(entry));
      if (leftovers(untracked.stdout).length > 0) return false;
      const ignoredPaths = leftovers(ignored.stdout);
      if (ignoredPaths.length === 0 || !allowRebuildable) return ignoredPaths.length === 0;
      return yield* Effect.promise(() =>
        canRebuildIgnoredPaths(targetLayout.realWorkspaceRoot, ignoredPaths),
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          try {
            NodeFS.rmSync(tempDir, { recursive: true, force: true });
          } catch {
            // ignore temp cleanup failure
          }
        }),
      ),
    );
  });

  const isWorktreeCleanIncludingIgnored: NonNullable<
    GitVcsDriverShape["isWorktreeCleanIncludingIgnored"]
  > = (input) => checkWorktreeCleanIncludingIgnored(input.path, input.allowRebuildable === true);

  const readConfigSnapshotInternal = Effect.fn("JjVcsWorkflow.readConfigSnapshot")(function* (
    cwd: string,
  ): Effect.fn.Return<GitConfigSnapshot, GitCommandError> {
    const layout = yield* resolveJjWorkspaceLayout(cwd);
    if (layout?.realBackingGitDir) {
      const gitConfig = yield* runBackingGit(
        "JjVcsWorkflow.readConfigSnapshot",
        layout,
        ["config", "--list", "-z"],
        { allowNonZeroExit: true, timeoutMs: 5_000, maxOutputBytes: 256 * 1024 },
      ).pipe(Effect.catch(() => Effect.succeed(null)));
      if (gitConfig && gitConfig.exitCode === 0) {
        return parseGitConfigList(gitConfig.stdout);
      }
    }
    // Synthesize remote.<name>.url entries from `jj git remote list` when no backing git config exists.
    const remotes = yield* listRemotesInternal(cwd).pipe(Effect.orElseSucceed(() => []));
    const serialized = remotes.map((r) => `remote.${r.name}.url\n${r.url}\0`).join("");
    return parseGitConfigList(serialized);
  });

  const resolvePrimaryRemoteNameInternal = Effect.fn("JjVcsWorkflow.resolvePrimaryRemoteName")(
    function* (cwd: string): Effect.fn.Return<string, GitCommandError> {
      const remotes = yield* listRemotesInternal(cwd);
      const origin = remotes.find((r) => r.name === "origin");
      if (origin) return origin.name;
      if (remotes[0]) return remotes[0].name;
      return yield* new GitCommandError({
        operation: "JjVcsWorkflow.resolvePrimaryRemoteName",
        command: "jj git remote list",
        cwd,
        detail: "No Git remote is configured for this Jujutsu repository.",
      });
    },
  );

  const inspectActiveState = Effect.fn("JjVcsWorkflow.inspectActiveState")(function* (
    cwd: string,
    layout: JjWorkspaceLayout,
    ignoreWorkingCopy: boolean,
  ) {
    const [wcSnapshot, remotes, bookmarks, workspaceName] = yield* Effect.all([
      readCommitSnapshot(layout.realWorkspaceRoot, "@", ignoreWorkingCopy),
      listRemotesInternal(layout.realWorkspaceRoot),
      listBookmarksInternal(layout.realWorkspaceRoot, true),
      resolveCurrentWorkspaceName(layout.realWorkspaceRoot, layout),
    ]);
    const primaryRemote =
      remotes.find((r) => r.name === "origin")?.name ?? remotes[0]?.name ?? null;
    const defaultBookmarkName = yield* resolveDefaultBookmarkName(
      layout.realWorkspaceRoot,
      bookmarks,
      primaryRemote,
    );
    const defaultBaseRev = yield* resolveDefaultBaseRevset(
      layout.realWorkspaceRoot,
      defaultBookmarkName,
    );
    const bookmarksOnWorkingCopy = wcSnapshot?.localBookmarks ?? [];
    // Only inspect parent bookmarks when `@` has a single non-root parent.
    const bookmarksOnParent =
      wcSnapshot && wcSnapshot.parents.length === 1
        ? (wcSnapshot.parentLocalBookmarks[0] ?? [])
        : [];
    const recordedActiveBookmark = readJjWorkspaceActiveBookmarkSync(
      layout.realJjRepoDir,
      workspaceName,
    );
    const selected = selectActiveJjBookmark({
      bookmarksOnWorkingCopy,
      bookmarksOnParent,
      recordedActiveBookmark,
      defaultBookmarkName,
    });

    const wcParentSha =
      wcSnapshot !== null &&
      wcSnapshot.parents.length === 1 &&
      wcSnapshot.parents[0] !== undefined &&
      wcSnapshot.parents[0] !== JJ_ROOT_COMMIT_ID
        ? wcSnapshot.parents[0]
        : null;

    let activeBookmark: string | null = selected.bookmark;
    let activeBookmarkPosition: "working-copy" | "parent" | "behind-bookmark" | null =
      selected.position;

    // `jj git fetch` automatically fast-forwards tracked local bookmarks off
    // `@-` while leaving `@` on the older parent commit. Check the workspace's
    // recorded bookmark even when another bookmark (e.g. `main`) still sits on
    // `@-`, so fetch advancing `feature` off a shared parent does not silently
    // switch the workspace to `main`.
    const recordedMatchesCurrentOrParent =
      recordedActiveBookmark !== null &&
      (bookmarksOnWorkingCopy.includes(recordedActiveBookmark) ||
        bookmarksOnParent.includes(recordedActiveBookmark));
    if (
      recordedActiveBookmark !== null &&
      !recordedMatchesCurrentOrParent &&
      wcParentSha !== null
    ) {
      const recordedEntry =
        bookmarks.find(
          (b) => b.remote === null && b.present && b.name === recordedActiveBookmark,
        ) ?? null;
      if (
        recordedEntry !== null &&
        !recordedEntry.conflict &&
        recordedEntry.commitId !== null &&
        recordedEntry.commitId !== wcParentSha
      ) {
        const isAncestor =
          (yield* countRevset(
            layout.realWorkspaceRoot,
            `(${wcParentSha}) & ::(${recordedEntry.commitId})`,
          )) > 0;
        if (isAncestor) {
          activeBookmark = recordedActiveBookmark;
          activeBookmarkPosition = "behind-bookmark";
        }
      }
    }

    const activeLocalEntry =
      activeBookmark !== null
        ? (bookmarks.find((b) => b.remote === null && b.present && b.name === activeBookmark) ??
          null)
        : null;
    const wcCommitSha =
      wcSnapshot && wcSnapshot.commitId !== JJ_ROOT_COMMIT_ID ? wcSnapshot.commitId : null;
    // When a tracked bookmark diverges on `jj git fetch`, Jujutsu marks the local
    // bookmark conflicted (`normal_target` is empty). Recover the local side's
    // commit SHA, taking care not to mistake a checked-out remote side (e.g.
    // after `switchRef("origin/topic")`) for the local side.
    let conflictedLocalSha: string | null = null;
    if (activeLocalEntry?.conflict === true && activeBookmark !== null) {
      const remoteCommitIds = new Set(
        bookmarks
          .filter((b) => b.remote !== null && b.present && b.name === activeBookmark && b.commitId)
          .map((b) => b.commitId!),
      );
      const positionSha =
        activeBookmarkPosition === "parent"
          ? wcParentSha
          : activeBookmarkPosition === "working-copy"
            ? wcCommitSha
            : null;
      if (positionSha !== null && !remoteCommitIds.has(positionSha)) {
        conflictedLocalSha = positionSha;
      } else {
        conflictedLocalSha = yield* resolveUniqueConflictedLocalSide(
          layout.realWorkspaceRoot,
          activeBookmark,
          bookmarks,
        );
      }
    }
    const activeBookmarkSha = activeLocalEntry?.commitId ?? conflictedLocalSha;
    // A brand-new empty jj repo with no commits yet has no committed HEAD SHA.
    const isFreshEmptyRoot =
      wcSnapshot !== null && wcSnapshot.isEmpty && wcSnapshot.parents.length === 0;
    // When no bookmark is active and `@` is an empty anonymous child of a single
    // real parent, report `@-`'s SHA so `createRef` placing the first bookmark
    // on `@-` preserves `headSha`.
    const emptySingleParentSha =
      wcSnapshot !== null && wcSnapshot.isEmpty && wcParentSha !== null ? wcParentSha : null;
    // PR status and upstream comparison must track the pushable bookmark tip,
    // not `@`, so uncommitted edits in `@` don't falsely move `headSha`. When
    // `@-` is behind a fast-forwarded bookmark, keep `headSha` on `@-` until pulled.
    const headSha =
      activeBookmarkPosition === "behind-bookmark" && wcParentSha !== null
        ? wcParentSha
        : (activeBookmarkSha ?? (isFreshEmptyRoot ? null : (emptySingleParentSha ?? wcCommitSha)));
    const parentHasConflict =
      wcSnapshot !== null &&
      wcSnapshot.parents.length === 1 &&
      activeBookmarkPosition === "parent" &&
      wcSnapshot.parentConflicts[0] === true;

    const trackedRemoteEntry =
      activeBookmark !== null
        ? (bookmarks.find(
            (b) =>
              b.name === activeBookmark &&
              b.remote !== null &&
              b.present &&
              b.tracked &&
              (primaryRemote === null || b.remote === primaryRemote),
          ) ??
          bookmarks.find(
            (b) => b.name === activeBookmark && b.remote !== null && b.present && b.tracked,
          ) ??
          (primaryRemote !== null
            ? bookmarks.find(
                (b) => b.name === activeBookmark && b.remote === primaryRemote && b.present,
              )
            : undefined) ??
          null)
        : null;

    const jjSummary: VcsJujutsuStatusSummary | undefined = wcSnapshot
      ? {
          changeId: wcSnapshot.changeId,
          shortChangeId: wcSnapshot.changeId.slice(0, 8),
          description: wcSnapshot.description,
          isEmpty: wcSnapshot.isEmpty,
          hasConflicts: wcSnapshot.hasConflict || parentHasConflict,
          workspaceName,
          colocated: layout.colocated,
          bookmarksOnWorkingCopy: [...bookmarksOnWorkingCopy],
          bookmarksOnParent: [...bookmarksOnParent],
        }
      : undefined;

    return {
      wcSnapshot,
      wcParentSha,
      remotes,
      bookmarks,
      workspaceName,
      primaryRemote,
      defaultBookmarkName,
      activeBookmark,
      activeBookmarkPosition,
      activeLocalEntry,
      activeBookmarkSha,
      headSha,
      trackedRemoteEntry,
      jjSummary,
    };
  });

  const statusDetailsLocal: GitVcsDriverShape["statusDetailsLocal"] = Effect.fn(
    "JjVcsWorkflow.statusDetailsLocal",
  )(function* (cwd) {
    const layout = yield* resolveJjWorkspaceLayout(cwd);
    if (layout === null) {
      return {
        isRepo: false,
        hasOriginRemote: false,
        isDefaultBranch: false,
        branch: null,
        headSha: null,
        upstreamRef: null,
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
      } satisfies GitLocalStatusDetails;
    }

    const [active, baseWorkingTree, configSnapshot] = yield* Effect.all([
      inspectActiveState(cwd, layout, false),
      readWorkingTreeStatus(layout.realWorkspaceRoot),
      readConfigSnapshotInternal(layout.realWorkspaceRoot),
    ]);

    let workingTree = baseWorkingTree;
    if (active.wcSnapshot?.hasConflict === true) {
      const resolveList = yield* runJj(
        "JjVcsWorkflow.statusDetailsLocal.resolveList",
        layout.realWorkspaceRoot,
        ["resolve", "--list"],
        { allowNonZeroExit: true, timeoutMs: 10_000, maxOutputBytes: 256 * 1024 },
      );
      if (resolveList.exitCode === 0) {
        const conflictedPaths = parseJjResolveList(resolveList.stdout);
        if (conflictedPaths.length > 0) {
          const conflictedSet = new Set(conflictedPaths);
          const seen = new Set<string>();
          const mergedFiles = baseWorkingTree.files.map((file) => {
            if (conflictedSet.has(file.path)) {
              seen.add(file.path);
              return { ...file, worktreeStatus: "unmerged" as const };
            }
            return file;
          });
          for (const conflictedPath of conflictedPaths) {
            if (seen.has(conflictedPath)) continue;
            seen.add(conflictedPath);
            mergedFiles.push({
              path: conflictedPath,
              indexStatus: null,
              worktreeStatus: "unmerged",
              insertions: 0,
              deletions: 0,
              stagedInsertions: 0,
              stagedDeletions: 0,
              unstagedInsertions: 0,
              unstagedDeletions: 0,
            });
          }
          workingTree = {
            ...baseWorkingTree,
            files: mergedFiles,
          };
        }
      }
    }

    const upstreamRef =
      active.trackedRemoteEntry?.remote && active.activeBookmark
        ? `${active.trackedRemoteEntry.remote}/${active.activeBookmark}`
        : null;

    return {
      isRepo: true,
      vcsKind: "jj",
      ...(active.jjSummary !== undefined ? { jj: active.jjSummary } : {}),
      hasOriginRemote: active.primaryRemote !== null,
      isDefaultBranch:
        active.activeBookmark !== null &&
        active.defaultBookmarkName !== null &&
        active.activeBookmark === active.defaultBookmarkName,
      branch: active.activeBookmark,
      headSha: active.headSha,
      upstreamRef,
      hasWorkingTreeChanges: workingTree.files.length > 0,
      workingTree,
      configSnapshot,
    } satisfies GitLocalStatusDetails;
  });

  const statusDetailsRemote: GitVcsDriverShape["statusDetailsRemote"] = Effect.fn(
    "JjVcsWorkflow.statusDetailsRemote",
  )(function* (cwd, options) {
    const layout = yield* resolveJjWorkspaceLayout(cwd);
    if (layout === null) {
      return {
        isRepo: false,
        isDefaultBranch: false,
        branch: null,
        upstreamRef: null,
        hasUpstream: false,
        upstreamHeadSha: null,
        aheadCount: 0,
        behindCount: 0,
        aheadOfDefaultCount: 0,
      } satisfies GitRemoteStatusDetails;
    }

    const nowMs = Date.now();
    const lastFetchMs = lastRemoteFetchMsByRepo.get(layout.realJjRepoDir);
    const shouldFetch =
      options?.forceRefresh === true ||
      (options?.skipUpstreamFetch !== true &&
        options?.upstreamMaxAgeMs !== undefined &&
        (lastFetchMs === undefined || nowMs - lastFetchMs >= options.upstreamMaxAgeMs));
    if (shouldFetch) {
      const remotes = yield* listRemotesInternal(layout.realWorkspaceRoot);
      const primary = remotes.find((r) => r.name === "origin")?.name ?? remotes[0]?.name ?? null;
      if (primary !== null) {
        // Persist the active bookmark before fetching so if `jj git fetch`
        // automatically fast-forwards a tracked bookmark off `@-`, status and
        // pull still recognize which bookmark this workspace belongs to.
        const preFetch = yield* inspectActiveState(cwd, layout, true).pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        if (
          preFetch !== null &&
          preFetch.activeBookmark !== null &&
          (preFetch.activeBookmarkPosition === "parent" ||
            preFetch.activeBookmarkPosition === "working-copy")
        ) {
          writeJjWorkspaceActiveBookmarkSync(
            layout.realJjRepoDir,
            preFetch.workspaceName,
            preFetch.activeBookmark,
          );
        }
        const fetched = yield* runJj(
          "JjVcsWorkflow.statusDetailsRemote.fetch",
          layout.realWorkspaceRoot,
          ["git", "fetch", "--remote", primary],
          { allowNonZeroExit: true, timeoutMs: 20_000, maxOutputBytes: 256 * 1024 },
        ).pipe(Effect.catch(() => Effect.succeed(null)));
        if (fetched !== null && fetched.exitCode === 0) {
          lastRemoteFetchMsByRepo.set(layout.realJjRepoDir, Date.now());
        }
      }
    }

    const [active, configSnapshot] = yield* Effect.all([
      inspectActiveState(cwd, layout, true),
      readConfigSnapshotInternal(layout.realWorkspaceRoot),
    ]);

    const branch = active.activeBookmark;
    const isDefaultBranch =
      branch !== null &&
      active.defaultBookmarkName !== null &&
      branch === active.defaultBookmarkName;
    const trackedRemote = active.trackedRemoteEntry;
    const upstreamRef =
      trackedRemote?.remote && branch ? `${trackedRemote.remote}/${branch}` : null;
    const hasUpstream = trackedRemote !== null && upstreamRef !== null;
    const upstreamHeadSha = trackedRemote?.commitId ?? null;

    let aheadCount = 0;
    let behindCount = 0;
    let aheadOfDefaultCount = 0;

    if (branch !== null) {
      const localRev = resolveLocalBookmarkRev(
        branch,
        active.activeLocalEntry,
        active.activeBookmarkSha,
      );
      if (trackedRemote?.remote) {
        const remoteRev = jjRemoteBookmarkRevset(branch, trackedRemote.remote);
        [aheadCount, behindCount] = yield* Effect.all([
          countRevset(layout.realWorkspaceRoot, `(${remoteRev})..(${localRev})`),
          countRevset(layout.realWorkspaceRoot, `(${localRev})..(${remoteRev})`),
        ]);
        if (active.activeBookmarkPosition === "behind-bookmark" && active.wcParentSha !== null) {
          const wcBehind = yield* countRevset(
            layout.realWorkspaceRoot,
            `(${active.wcParentSha})..(${remoteRev})`,
          );
          behindCount = Math.max(behindCount, wcBehind);
        }
      } else if (
        active.activeBookmarkPosition === "behind-bookmark" &&
        active.wcParentSha !== null
      ) {
        behindCount = yield* countRevset(
          layout.realWorkspaceRoot,
          `(${active.wcParentSha})..(${localRev})`,
        );
      }
      if (!isDefaultBranch) {
        const defaultBaseRev = yield* resolveDefaultBaseRevset(
          layout.realWorkspaceRoot,
          active.defaultBookmarkName,
        );
        aheadOfDefaultCount = yield* countRevset(
          layout.realWorkspaceRoot,
          `${defaultBaseRev}..(${localRev})`,
        );
      }
    }

    return {
      isRepo: true,
      isDefaultBranch,
      branch,
      upstreamRef,
      hasUpstream,
      upstreamHeadSha,
      pushRef: upstreamRef,
      pushRemoteName: trackedRemote?.remote ?? active.primaryRemote,
      pushHeadSha: upstreamHeadSha,
      aheadCount,
      behindCount,
      aheadOfDefaultCount,
      configSnapshot,
    } satisfies GitRemoteStatusDetails;
  });

  const statusDetails: GitVcsDriverShape["statusDetails"] = Effect.fn(
    "JjVcsWorkflow.statusDetails",
  )(function* (cwd) {
    const [local, remote] = yield* Effect.all([statusDetailsLocal(cwd), statusDetailsRemote(cwd)]);
    return {
      ...local,
      hasUpstream: remote.hasUpstream,
      ...(remote.pushRef !== undefined ? { pushRef: remote.pushRef } : {}),
      ...(remote.pushRemoteName !== undefined ? { pushRemoteName: remote.pushRemoteName } : {}),
      ...(remote.pushHeadSha !== undefined ? { pushHeadSha: remote.pushHeadSha } : {}),
      aheadCount: remote.aheadCount,
      behindCount: remote.behindCount,
      aheadOfDefaultCount: remote.aheadOfDefaultCount,
    } satisfies GitStatusDetails;
  });

  const status: GitVcsDriverShape["status"] = Effect.fn("JjVcsWorkflow.status")(function* (input) {
    const [local, remote] = yield* Effect.all([
      statusDetailsLocal(input.cwd),
      statusDetailsRemote(input.cwd),
    ]);
    return mergeGitStatusParts(
      {
        isRepo: local.isRepo,
        ...(local.vcsKind !== undefined ? { vcsKind: local.vcsKind } : {}),
        ...(local.jj !== undefined ? { jj: local.jj } : {}),
        hasPrimaryRemote: local.hasOriginRemote,
        isDefaultRef: local.isDefaultBranch,
        refName: local.branch,
        headSha: local.headSha,
        hasWorkingTreeChanges: local.hasWorkingTreeChanges,
        workingTree: local.workingTree,
      },
      {
        hasUpstream: remote.hasUpstream,
        aheadCount: remote.aheadCount,
        behindCount: remote.behindCount,
        aheadOfDefaultCount: remote.aheadOfDefaultCount,
        upstreamHeadSha: remote.upstreamHeadSha,
        ...(remote.pushRef !== undefined ? { pushRef: remote.pushRef } : {}),
        pr: null,
      },
    );
  });

  const resolveBaseBranchName: GitVcsDriverShape["resolveBaseBranchName"] = Effect.fn(
    "JjVcsWorkflow.resolveBaseBranchName",
  )(function* (cwd, _branch) {
    const layout = yield* resolveJjWorkspaceLayout(cwd);
    if (!layout) return null;
    const [remotes, bookmarks] = yield* Effect.all([
      listRemotesInternal(layout.realWorkspaceRoot),
      listBookmarksInternal(layout.realWorkspaceRoot, true),
    ]);
    const primary = remotes.find((r) => r.name === "origin")?.name ?? remotes[0]?.name ?? null;
    return yield* resolveDefaultBookmarkName(layout.realWorkspaceRoot, bookmarks, primary);
  });

  const readCommitContext = Effect.fn("JjVcsWorkflow.readCommitContext")(function* (
    cwd: string,
    filePaths?: readonly string[],
  ): Effect.fn.Return<GitPreparedCommitContext | null, GitCommandError> {
    const layout = yield* requireLayout("JjVcsWorkflow.prepareCommitContext", cwd);
    const pathArgs =
      filePaths && filePaths.length > 0 ? ["--", ...filePaths.map(jjLiteralFilePattern)] : [];
    const [summaryResult, patchResult] = yield* Effect.all([
      runJj(
        "JjVcsWorkflow.prepareCommitContext.summary",
        layout.realWorkspaceRoot,
        ["diff", "--summary", ...pathArgs],
        { allowNonZeroExit: true, timeoutMs: 15_000, maxOutputBytes: 256 * 1024 },
      ),
      runJj(
        "JjVcsWorkflow.prepareCommitContext.patch",
        layout.realWorkspaceRoot,
        ["diff", "--git", ...pathArgs],
        { allowNonZeroExit: true, timeoutMs: 15_000, maxOutputBytes: 512 * 1024 },
      ),
    ]);
    const summary = summaryResult.stdout.trim();
    const patch = patchResult.stdout.trim();
    if (summary.length === 0 && patch.length === 0) {
      return null;
    }
    return {
      stagedSummary: summary,
      stagedPatch: patch,
    };
  });

  const commit: GitVcsDriverShape["commit"] = Effect.fn("JjVcsWorkflow.commit")(
    function* (cwd, subject, body, options) {
      const operation = "JjVcsWorkflow.commit";
      const layout = yield* requireLayout(operation, cwd);
      const before = yield* inspectActiveState(cwd, layout, false);

      if (before.activeBookmark !== null && before.activeBookmarkPosition === "behind-bookmark") {
        return yield* new GitCommandError({
          operation,
          command: "jj commit",
          cwd,
          detail: `Working copy is behind bookmark '${before.activeBookmark}'. Pull first before committing.`,
        });
      }

      if (options?.expectedCheckout) {
        if (
          options.expectedCheckout.branch !== undefined &&
          options.expectedCheckout.branch !== before.activeBookmark
        ) {
          return yield* new GitCommandError({
            operation,
            command: "jj commit",
            cwd,
            detail: `Active bookmark changed before commit (expected ${options.expectedCheckout.branch ?? "none"}, found ${before.activeBookmark ?? "none"}).`,
          });
        }
        if (
          options.expectedCheckout.headSha !== undefined &&
          options.expectedCheckout.headSha !== before.headSha
        ) {
          return yield* new GitCommandError({
            operation,
            command: "jj commit",
            cwd,
            detail: "Repository HEAD changed before commit.",
          });
        }
      }

      const message = formatCommitMessage(subject, body);
      const scopedPaths =
        options?.filePaths && options.filePaths.length > 0
          ? ["--", ...options.filePaths.map(jjLiteralFilePattern)]
          : [];
      const commitResult = yield* runJj(
        operation,
        layout.realWorkspaceRoot,
        ["commit", "-m", message, ...scopedPaths],
        {
          allowNonZeroExit: true,
          timeoutMs: options?.timeoutMs ?? 60_000,
          maxOutputBytes: 256 * 1024,
        },
      );
      if (commitResult.exitCode !== 0) {
        return yield* new GitCommandError({
          operation,
          command: "jj commit",
          cwd,
          detail: commitResult.stderr.trim() || commitResult.stdout.trim() || "jj commit failed.",
        });
      }

      // Read the newly committed revision (`@-`).
      const committedSnapshot = yield* readCommitSnapshot(layout.realWorkspaceRoot, "@-", true);
      const commitSha = committedSnapshot?.commitId ?? "";
      if (commitSha.length === 0) {
        return yield* new GitCommandError({
          operation,
          command: "jj log -r @-",
          cwd,
          detail: "Could not resolve commit SHA after jj commit.",
        });
      }

      // Advance the explicitly active bookmark (whether feature or default) so
      // the bookmark stays at the newly committed tip. `-B` is required for
      // partial commits when the bookmark was on `@` and must move back to `@-`.
      if (before.activeBookmark !== null) {
        yield* runJj(
          `${operation}.advanceBookmark`,
          layout.realWorkspaceRoot,
          ["bookmark", "set", "-B", before.activeBookmark, "-r", "@-"],
          { allowNonZeroExit: false, timeoutMs: 10_000 },
        );
        writeJjWorkspaceActiveBookmarkSync(
          layout.realJjRepoDir,
          before.workspaceName,
          before.activeBookmark,
        );
      }

      return { commitSha };
    },
  );

  const isPushTargetingDefaultBranch: GitVcsDriverShape["isPushTargetingDefaultBranch"] = Effect.fn(
    "JjVcsWorkflow.isPushTargetingDefaultBranch",
  )(function* (cwd, _options) {
    const layout = yield* resolveJjWorkspaceLayout(cwd);
    if (!layout) return false;
    const active = yield* inspectActiveState(cwd, layout, true);
    return (
      active.activeBookmark !== null &&
      active.defaultBookmarkName !== null &&
      active.activeBookmark === active.defaultBookmarkName
    );
  });

  const inspectForcePush: GitVcsDriverShape["inspectForcePush"] = Effect.fn(
    "JjVcsWorkflow.inspectForcePush",
  )(function* (cwd): Effect.fn.Return<GitInspectForcePushResult, GitCommandError> {
    const layout = yield* requireLayout("JjVcsWorkflow.inspectForcePush", cwd);
    const active = yield* inspectActiveState(cwd, layout, true);
    const branch = active.activeBookmark;
    if (!branch) {
      return {
        status: "ineligible",
        reason: "No active Jujutsu bookmark is selected to push.",
      };
    }
    if (active.activeBookmarkPosition === "behind-bookmark") {
      return {
        status: "ineligible",
        reason: `Working copy is behind bookmark '${branch}'. Pull first.`,
      };
    }
    if (active.defaultBookmarkName !== null && branch === active.defaultBookmarkName) {
      return {
        status: "ineligible",
        reason: `Force-pushing the default bookmark (${branch}) is disabled.`,
      };
    }
    const remoteName = active.trackedRemoteEntry?.remote ?? active.primaryRemote;
    if (!remoteName) {
      return {
        status: "ineligible",
        reason: "No remote is configured for this repository.",
      };
    }
    const remoteUrl = active.remotes.find((r) => r.name === remoteName)?.url ?? remoteName;
    // Fetch live remote tip before inspecting force-push eligibility.
    yield* runJj(
      "JjVcsWorkflow.inspectForcePush.fetch",
      layout.realWorkspaceRoot,
      ["git", "fetch", "--remote", remoteName, "--branch", branch],
      { allowNonZeroExit: true, timeoutMs: 20_000 },
    );
    const refreshedBookmarks = yield* listBookmarksInternal(layout.realWorkspaceRoot, true);
    const localEntry = refreshedBookmarks.find(
      (b) => b.remote === null && b.present && b.name === branch,
    );
    if (localEntry?.conflict === true) {
      return {
        status: "ineligible",
        reason: `Bookmark '${branch}' is conflicted after fetch. Pull or resolve the bookmark before force-pushing.`,
      };
    }
    const remoteEntry = refreshedBookmarks.find(
      (b) => b.remote === remoteName && b.present && b.name === branch,
    );
    const localHeadSha = localEntry?.commitId;
    const remoteHeadSha = remoteEntry?.commitId;
    if (!isValidCommitSha(localHeadSha) || !isValidCommitSha(remoteHeadSha)) {
      return {
        status: "ineligible",
        reason: "Bookmark has not been pushed to the remote yet.",
      };
    }
    if (localHeadSha === remoteHeadSha) {
      return {
        status: "ineligible",
        reason: "Bookmark is already up to date with the remote.",
      };
    }
    const localRev = jjLocalBookmarkRevset(branch);
    const remoteRev = jjRemoteBookmarkRevset(branch, remoteName);
    const behindCount = yield* countRevsetStrict(
      "JjVcsWorkflow.inspectForcePush.behindCount",
      layout.realWorkspaceRoot,
      `(${localRev})..(${remoteRev})`,
    );
    if (behindCount === 0) {
      return {
        status: "ineligible",
        reason: "Push is already a fast-forward; force push is not needed.",
      };
    }
    return {
      status: "eligible",
      target: {
        branch,
        remoteName,
        remoteBranch: branch,
        remoteRef: `refs/heads/${branch}`,
        remoteDisplayRef: `${remoteName}/${branch}`,
        pushEndpointHash: sha256Hex(remoteUrl),
        remoteHeadSha,
        localHeadSha,
      },
    };
  });

  const pushCurrentBranch: GitVcsDriverShape["pushCurrentBranch"] = Effect.fn(
    "JjVcsWorkflow.pushCurrentBranch",
  )(function* (cwd, fallbackBranch, options): Effect.fn.Return<GitPushResult, GitCommandError> {
    const operation = "JjVcsWorkflow.pushCurrentBranch";
    const layout = yield* requireLayout(operation, cwd);
    const active = yield* inspectActiveState(cwd, layout, true);
    const branch = active.activeBookmark ?? fallbackBranch;
    if (!branch) {
      return yield* new GitCommandError({
        operation,
        command: "jj git push",
        cwd,
        detail: "No active bookmark to push. Create or select a bookmark first.",
      });
    }
    if (
      options?.disallowDefaultBranchPush === true &&
      active.defaultBookmarkName !== null &&
      branch === active.defaultBookmarkName
    ) {
      return yield* new GitCommandError({
        operation,
        command: "jj git push",
        cwd,
        detail: `Refusing to push directly to the default bookmark (${branch}).`,
      });
    }

    const remoteName =
      options?.remoteName?.trim() ||
      active.trackedRemoteEntry?.remote ||
      (yield* resolvePrimaryRemoteNameInternal(layout.realWorkspaceRoot));
    const remoteUrl = active.remotes.find((r) => r.name === remoteName)?.url ?? remoteName;
    const remoteEntry =
      active.bookmarks.find((b) => b.remote === remoteName && b.present && b.name === branch) ??
      null;
    const localEntry =
      active.bookmarks.find((b) => b.remote === null && b.present && b.name === branch) ?? null;

    if (active.activeBookmark === branch && active.activeBookmarkPosition === "behind-bookmark") {
      return yield* new GitCommandError({
        operation,
        command: "jj git push",
        cwd,
        detail: `Working copy is behind bookmark '${branch}'. Pull first before pushing.`,
      });
    }
    if (localEntry?.conflict === true) {
      return yield* new GitCommandError({
        operation,
        command: "jj git push",
        cwd,
        detail: `Bookmark '${branch}' is conflicted with '${remoteName}/${branch}'. Pull or resolve the bookmark before pushing.`,
      });
    }
    if (!localEntry?.commitId) {
      return yield* new GitCommandError({
        operation,
        command: "jj git push",
        cwd,
        detail: `Bookmark "${branch}" does not point to a valid commit.`,
      });
    }

    if (options?.forceWithLease) {
      const lease = options.forceWithLease;
      if (
        lease.remoteName !== remoteName ||
        lease.remoteRef !== `refs/heads/${branch}` ||
        lease.expectedPushEndpointHash.toLowerCase() !== sha256Hex(remoteUrl).toLowerCase() ||
        lease.expectedLocalSha.toLowerCase() !== localEntry.commitId.toLowerCase()
      ) {
        return yield* new GitCommandError({
          operation,
          command: "jj git push",
          cwd,
          detail:
            "Force-push confirmation no longer matches the current bookmark or remote target.",
        });
      }
      // Refresh live remote bookmark before pushing and verify the confirmed remote SHA.
      const verifyFetch = yield* runJj(
        `${operation}.verifyLeaseFetch`,
        layout.realWorkspaceRoot,
        ["git", "fetch", "--remote", remoteName, "--branch", branch],
        { allowNonZeroExit: true, timeoutMs: 20_000 },
      );
      if (verifyFetch.exitCode !== 0) {
        return yield* new GitCommandError({
          operation,
          command: `jj git fetch --remote ${remoteName} --branch ${branch}`,
          cwd,
          detail:
            verifyFetch.stderr.trim() ||
            `Could not verify remote bookmark ${remoteName}/${branch} before force-pushing.`,
        });
      }
      const liveBookmarks = yield* listBookmarksInternal(layout.realWorkspaceRoot, true);
      const liveRemote = liveBookmarks.find(
        (b) => b.remote === remoteName && b.present && b.name === branch,
      );
      if (
        !liveRemote?.commitId ||
        liveRemote.commitId.toLowerCase() !== lease.expectedRemoteSha.toLowerCase()
      ) {
        return yield* new GitCommandError({
          operation,
          command: "jj git push",
          cwd,
          detail: `Remote bookmark ${remoteName}/${branch} changed since force-push inspection (stale lease).`,
        });
      }
    } else if (remoteEntry?.commitId) {
      if (remoteEntry.commitId === localEntry.commitId) {
        return {
          status: "skipped_up_to_date",
          branch,
          upstreamBranch: `${remoteName}/${branch}`,
          setUpstream: false,
        };
      }
      // Ordinary push MUST NOT rewrite published history. Enforce fast-forward
      // ancestry strictly (failing closed on revset error) before invoking
      // `jj git push` (which otherwise allows force-update).
      const localRev = jjLocalBookmarkRevset(branch);
      const remoteRev = jjRemoteBookmarkRevset(branch, remoteName);
      const behindCount = yield* countRevsetStrict(
        `${operation}.verifyFastForward`,
        layout.realWorkspaceRoot,
        `(${localRev})..(${remoteRev})`,
      );
      if (behindCount > 0) {
        return yield* new GitCommandError({
          operation,
          command: `jj git push --remote ${remoteName} --bookmark ${branch}`,
          cwd,
          detail: `Push rejected: ${remoteName}/${branch} is not an ancestor of local bookmark ${branch} (non-fast-forward).`,
          ...(isValidCommitSha(remoteEntry.commitId) && isValidCommitSha(localEntry.commitId)
            ? {
                pushRejected: {
                  branch,
                  remoteName,
                  remoteBranch: branch,
                  remoteRef: `refs/heads/${branch}`,
                  remoteDisplayRef: `${remoteName}/${branch}`,
                  pushEndpointHash: sha256Hex(remoteUrl),
                  remoteHeadSha: remoteEntry.commitId,
                  localHeadSha: localEntry.commitId,
                },
              }
            : {}),
        });
      }
    }

    const pushArgs = ["git", "push", "--remote", remoteName, "--bookmark", branch];
    let pushResult = yield* runJj(operation, layout.realWorkspaceRoot, pushArgs, {
      allowNonZeroExit: true,
      timeoutMs: PUSH_TIMEOUT_MS,
    });
    let setUpstream = remoteEntry === null;

    // Handle jj's new-bookmark protection ("Refusing to create new remote bookmark").
    if (pushResult.exitCode !== 0) {
      const combined = `${pushResult.stderr}\n${pushResult.stdout}`.toLowerCase();
      if (
        combined.includes("refusing to create new remote bookmark") ||
        combined.includes("bookmark track") ||
        combined.includes("--allow-new")
      ) {
        // Modern jj (v0.37+): `jj bookmark track <name> --remote=<remote>`, then push.
        const trackModern = yield* runJj(
          `${operation}.trackBookmark`,
          layout.realWorkspaceRoot,
          ["bookmark", "track", branch, `--remote=${remoteName}`],
          { allowNonZeroExit: true, timeoutMs: 15_000 },
        );
        if (trackModern.exitCode === 0) {
          pushResult = yield* runJj(operation, layout.realWorkspaceRoot, pushArgs, {
            allowNonZeroExit: true,
            timeoutMs: PUSH_TIMEOUT_MS,
          });
          setUpstream = true;
        } else {
          // Older jj (<0.37): retry with `--allow-new`.
          pushResult = yield* runJj(
            operation,
            layout.realWorkspaceRoot,
            [...pushArgs, "--allow-new"],
            { allowNonZeroExit: true, timeoutMs: PUSH_TIMEOUT_MS },
          );
          setUpstream = true;
        }
      }
    }

    if (pushResult.exitCode !== 0) {
      return yield* new GitCommandError({
        operation,
        command: `jj ${pushArgs.join(" ")}`,
        cwd,
        detail: pushResult.stderr.trim() || pushResult.stdout.trim() || "jj git push failed.",
      });
    }

    const outputText = `${pushResult.stdout}\n${pushResult.stderr}`.toLowerCase();
    const skipped = outputText.includes("nothing changed");
    return {
      status: skipped ? "skipped_up_to_date" : "pushed",
      branch,
      upstreamBranch: `${remoteName}/${branch}`,
      setUpstream,
    };
  });

  const readRangeContext: GitVcsDriverShape["readRangeContext"] = Effect.fn(
    "JjVcsWorkflow.readRangeContext",
  )(function* (cwd, baseRef): Effect.fn.Return<GitRangeContext, GitCommandError> {
    const layout = yield* requireLayout("JjVcsWorkflow.readRangeContext", cwd);
    const [remotes, active] = yield* Effect.all([
      listRemotesInternal(layout.realWorkspaceRoot),
      inspectActiveState(cwd, layout, true),
    ]);
    const remoteNames = remotes.map((r) => r.name);
    const normalizedBase = normalizeRefNameForJj(baseRef, remoteNames);
    let baseRev = toJjRevset(baseRef, remoteNames);
    if (normalizedBase.kind === "local") {
      const baseLocalEntry =
        active.bookmarks.find(
          (b) => b.remote === null && b.present && b.name === normalizedBase.name,
        ) ?? null;
      if (baseLocalEntry?.conflict === true) {
        const resolvedBase = yield* resolveUniqueConflictedLocalSide(
          layout.realWorkspaceRoot,
          normalizedBase.name,
          active.bookmarks,
        );
        if (!resolvedBase) {
          return yield* new GitCommandError({
            operation: "JjVcsWorkflow.readRangeContext",
            command: `jj diff --from ${baseRef}`,
            cwd,
            detail: `Base bookmark '${normalizedBase.name}' is conflicted across multiple commits. Resolve it before generating a range diff.`,
          });
        }
        baseRev = resolvedBase;
      }
    }
    if (
      active.activeBookmark !== null &&
      active.activeLocalEntry?.conflict === true &&
      !isValidCommitSha(active.activeBookmarkSha)
    ) {
      return yield* new GitCommandError({
        operation: "JjVcsWorkflow.readRangeContext",
        command: `jj diff --to ${active.activeBookmark}`,
        cwd,
        detail: `Bookmark '${active.activeBookmark}' is conflicted across multiple commits. Resolve it before generating a range diff.`,
      });
    }
    const headRev = active.activeBookmark
      ? resolveLocalBookmarkRev(
          active.activeBookmark,
          active.activeLocalEntry,
          active.activeBookmarkSha,
        )
      : "@";

    const [logResult, summaryResult, diffResult] = yield* Effect.all([
      runJj(
        "JjVcsWorkflow.readRangeContext.log",
        layout.realWorkspaceRoot,
        [
          "log",
          "--no-graph",
          "--ignore-working-copy",
          "-r",
          `(${baseRev})..(${headRev})`,
          "-T",
          'commit_id.short(8) ++ " " ++ description.first_line() ++ "\\n"',
        ],
        { allowNonZeroExit: true, timeoutMs: 15_000, maxOutputBytes: 256 * 1024 },
      ),
      runJj(
        "JjVcsWorkflow.readRangeContext.summary",
        layout.realWorkspaceRoot,
        ["diff", "--ignore-working-copy", "--from", baseRev, "--to", headRev, "--summary"],
        { allowNonZeroExit: true, timeoutMs: 15_000, maxOutputBytes: 256 * 1024 },
      ),
      runJj(
        "JjVcsWorkflow.readRangeContext.patch",
        layout.realWorkspaceRoot,
        ["diff", "--ignore-working-copy", "--from", baseRev, "--to", headRev, "--git"],
        { allowNonZeroExit: true, timeoutMs: 15_000, maxOutputBytes: 512 * 1024 },
      ),
    ]);

    return {
      commitSummary: logResult.stdout.trim(),
      diffSummary: summaryResult.stdout.trim(),
      diffPatch: diffResult.stdout.trim(),
    };
  });

  const listRefs: GitVcsDriverShape["listRefs"] = Effect.fn("JjVcsWorkflow.listRefs")(
    function* (input): Effect.fn.Return<VcsListRefsResult, GitCommandError> {
      const layout = yield* resolveJjWorkspaceLayout(input.cwd);
      if (!layout) {
        return {
          refs: [],
          isRepo: false,
          hasPrimaryRemote: false,
          nextCursor: null,
          totalCount: 0,
        };
      }

      const [active, workspaces] = yield* Effect.all([
        inspectActiveState(input.cwd, layout, true),
        listWorkspacesInternal(layout.realWorkspaceRoot, layout),
      ]);

      const worktreePathByBookmark = new Map<string, string>();
      for (const ws of workspaces) {
        if (!ws.path || ws.missing) continue;
        const activeHint = readJjWorkspaceActiveBookmarkSync(layout.realJjRepoDir, ws.name);
        const selected = selectActiveJjBookmark({
          bookmarksOnWorkingCopy: ws.localBookmarks,
          bookmarksOnParent: ws.parentLocalBookmarks,
          recordedActiveBookmark: activeHint,
          defaultBookmarkName: active.defaultBookmarkName,
        });
        if (selected.bookmark !== null && !worktreePathByBookmark.has(selected.bookmark)) {
          worktreePathByBookmark.set(selected.bookmark, ws.path);
        }
        for (const bm of ws.localBookmarks) {
          if (!worktreePathByBookmark.has(bm)) {
            worktreePathByBookmark.set(bm, ws.path);
          }
        }
      }

      const allRefs: VcsRef[] = [];
      for (const entry of active.bookmarks) {
        if (!entry.present) continue;
        if (entry.remote === null) {
          allRefs.push({
            name: entry.name,
            isRemote: false,
            current: active.activeBookmark === entry.name,
            isDefault: active.defaultBookmarkName === entry.name,
            worktreePath: worktreePathByBookmark.get(entry.name) ?? null,
          });
        } else {
          allRefs.push({
            name: `${entry.remote}/${entry.name}`,
            isRemote: true,
            remoteName: entry.remote,
            current: false,
            isDefault: false,
            worktreePath: null,
          });
        }
      }

      allRefs.sort((left, right) => {
        if (left.current !== right.current) return left.current ? -1 : 1;
        if (left.isDefault !== right.isDefault) return left.isDefault ? -1 : 1;
        if (left.isRemote !== right.isRemote) return left.isRemote ? 1 : -1;
        return left.name.localeCompare(right.name);
      });

      const query = input.query?.trim().toLowerCase() ?? "";
      const filtered =
        query.length > 0
          ? allRefs.filter((ref) => ref.name.toLowerCase().includes(query))
          : allRefs;
      const cursor = input.cursor ?? 0;
      const limit = input.limit ?? REFS_DEFAULT_LIMIT;
      const page = filtered.slice(cursor, cursor + limit);
      const nextCursor = cursor + page.length < filtered.length ? cursor + page.length : null;

      return {
        refs: page,
        isRepo: true,
        hasPrimaryRemote: active.primaryRemote !== null,
        nextCursor,
        totalCount: filtered.length,
      };
    },
  );

  const branchExists: GitVcsDriverShape["branchExists"] = Effect.fn("JjVcsWorkflow.branchExists")(
    function* (input) {
      const layout = yield* resolveJjWorkspaceLayout(input.cwd);
      if (!layout) return false;
      const bookmarks = yield* listBookmarksInternal(layout.realWorkspaceRoot, true);
      return bookmarks.some((b) => b.remote === null && b.present && b.name === input.branchName);
    },
  );

  const listLocalBranchNames: GitVcsDriverShape["listLocalBranchNames"] = Effect.fn(
    "JjVcsWorkflow.listLocalBranchNames",
  )(function* (cwd) {
    const layout = yield* resolveJjWorkspaceLayout(cwd);
    if (!layout) return [];
    const bookmarks = yield* listBookmarksInternal(layout.realWorkspaceRoot, true);
    return bookmarks.filter((b) => b.remote === null && b.present).map((b) => b.name);
  });

  const commitGraph: GitVcsDriverShape["commitGraph"] = Effect.fn("JjVcsWorkflow.commitGraph")(
    function* (input): Effect.fn.Return<VcsCommitGraphResult, GitCommandError> {
      const layout = yield* resolveJjWorkspaceLayout(input.cwd);
      if (!layout) {
        return { commits: [], truncated: false };
      }
      const requestedLimit = Math.max(
        1,
        Math.min(input.limit ?? COMMIT_GRAPH_DEFAULT_LIMIT, COMMIT_GRAPH_MAX_LIMIT),
      );
      const ancestorDepth = Math.max(40, requestedLimit * 2);
      const revset = `(@ | ancestors(@, ${ancestorDepth}) | trunk() | bookmarks() | remote_bookmarks()) ~ root()`;

      const result = yield* runJj(
        "JjVcsWorkflow.commitGraph",
        layout.realWorkspaceRoot,
        [
          "log",
          "--no-graph",
          "--ignore-working-copy",
          "-r",
          revset,
          "-n",
          String(requestedLimit + 1),
          "-T",
          JJ_COMMIT_SNAPSHOT_TEMPLATE,
        ],
        { allowNonZeroExit: true, timeoutMs: 15_000, maxOutputBytes: 4 * 1024 * 1024 },
      );
      if (result.exitCode !== 0) {
        return yield* new GitCommandError({
          operation: "JjVcsWorkflow.commitGraph",
          command: `jj log --no-graph -r ${revset}`,
          cwd: input.cwd,
          detail: result.stderr.trim() || "jj log failed while reading commit graph.",
        });
      }
      const snapshots = parseJjCommitSnapshots(result.stdout);
      const truncated = snapshots.length > requestedLimit || result.stdoutTruncated;
      const commits = snapshots.slice(0, requestedLimit).map(toVcsCommitGraphCommit);
      return { commits, truncated };
    },
  );

  const commitDetails: GitVcsDriverShape["commitDetails"] = Effect.fn(
    "JjVcsWorkflow.commitDetails",
  )(function* (input): Effect.fn.Return<VcsCommitDetailsResult, GitCommandError> {
    const operation = "JjVcsWorkflow.commitDetails";
    const layout = yield* requireLayout(operation, input.cwd);
    const snapshot = yield* readCommitSnapshot(layout.realWorkspaceRoot, input.sha, true);
    if (!snapshot) {
      return yield* new GitCommandError({
        operation,
        command: `jj log -r ${input.sha}`,
        cwd: input.cwd,
        detail: `Commit ${input.sha} was not found.`,
      });
    }
    const { subject, body, message } = splitDescriptionSubjectAndBody(snapshot.description);
    const remotes = yield* listRemotesInternal(layout.realWorkspaceRoot);
    const primaryUrl = remotes.find((r) => r.name === "origin")?.url ?? remotes[0]?.url ?? null;
    const webUrl = primaryUrl ? parseRepositoryWebUrlFromRemoteUrl(primaryUrl) : null;
    const commitUrl = webUrl ? `${webUrl.replace(/\/+$/u, "")}/commit/${snapshot.commitId}` : null;

    return {
      sha: snapshot.commitId,
      shortSha: snapshot.commitId.slice(0, 8),
      subject,
      body,
      message: message.length > 0 ? message : "(no description)",
      commitUrl,
    };
  });

  const workingTreeDiff: GitVcsDriverShape["workingTreeDiff"] = Effect.fn(
    "JjVcsWorkflow.workingTreeDiff",
  )(function* (input) {
    const layout = yield* requireLayout("JjVcsWorkflow.workingTreeDiff", input.cwd);
    const args = [
      "diff",
      "--git",
      ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
      ...(input.filePaths && input.filePaths.length > 0
        ? ["--", ...input.filePaths.map(jjLiteralFilePattern)]
        : []),
    ];
    const result = yield* runJj("JjVcsWorkflow.workingTreeDiff", layout.realWorkspaceRoot, args, {
      allowNonZeroExit: true,
      timeoutMs: 20_000,
      maxOutputBytes: WORKING_TREE_DIFF_MAX_BYTES,
    });
    if (result.exitCode !== 0) {
      return yield* new GitCommandError({
        operation: "JjVcsWorkflow.workingTreeDiff",
        command: `jj ${args.join(" ")}`,
        cwd: input.cwd,
        detail: result.stderr.trim() || "jj diff failed.",
      });
    }
    return { diff: result.stdout };
  });

  const discardChanges: GitVcsDriverShape["discardChanges"] = Effect.fn(
    "JjVcsWorkflow.discardChanges",
  )(function* (input): Effect.fn.Return<VcsDiscardChangesResult, GitCommandError> {
    const operation = "JjVcsWorkflow.discardChanges";
    const layout = yield* requireLayout(operation, input.cwd);
    const safePaths = input.filePaths.filter((p) => !isProtectedMetadataPath(p));
    if (safePaths.length === 0) {
      return { discardedPaths: [] };
    }
    const workingTree = yield* readWorkingTreeStatus(layout.realWorkspaceRoot);
    const originalPathByNewPath = new Map<string, string>();
    for (const file of workingTree.files) {
      if (
        file.worktreeStatus === "renamed" &&
        file.originalPath &&
        !isProtectedMetadataPath(file.originalPath)
      ) {
        originalPathByNewPath.set(file.path, file.originalPath);
      }
    }
    const restorePaths = new Set<string>();
    for (const filePath of safePaths) {
      restorePaths.add(filePath);
      const originalPath = originalPathByNewPath.get(filePath);
      if (originalPath) {
        restorePaths.add(originalPath);
      }
    }
    const result = yield* runJj(
      operation,
      layout.realWorkspaceRoot,
      ["restore", "--", ...[...restorePaths].map(jjLiteralFilePattern)],
      { allowNonZeroExit: true, timeoutMs: 20_000 },
    );
    if (result.exitCode !== 0) {
      return yield* new GitCommandError({
        operation,
        command: "jj restore",
        cwd: input.cwd,
        detail: result.stderr.trim() || "jj restore failed.",
      });
    }
    return { discardedPaths: [...safePaths] };
  });

  const pullCurrentBranch: GitVcsDriverShape["pullCurrentBranch"] = Effect.fn(
    "JjVcsWorkflow.pullCurrentBranch",
  )(function* (input): Effect.fn.Return<VcsPullResult, GitCommandError> {
    const operation = "JjVcsWorkflow.pullCurrentBranch";
    const layout = yield* requireLayout(operation, input.cwd);
    const activeBefore = yield* inspectActiveState(input.cwd, layout, false);
    if (
      activeBefore.activeBookmark !== null &&
      (activeBefore.activeBookmarkPosition === "parent" ||
        activeBefore.activeBookmarkPosition === "working-copy")
    ) {
      writeJjWorkspaceActiveBookmarkSync(
        layout.realJjRepoDir,
        activeBefore.workspaceName,
        activeBefore.activeBookmark,
      );
    }
    const primaryRemote =
      activeBefore.trackedRemoteEntry?.remote ??
      activeBefore.primaryRemote ??
      (yield* resolvePrimaryRemoteNameInternal(layout.realWorkspaceRoot));

    const fetchResult = yield* runJj(
      `${operation}.fetch`,
      layout.realWorkspaceRoot,
      ["git", "fetch", "--remote", primaryRemote],
      { allowNonZeroExit: true, timeoutMs: 60_000 },
    );
    if (fetchResult.exitCode !== 0) {
      return yield* new GitCommandError({
        operation,
        command: `jj git fetch --remote ${primaryRemote}`,
        cwd: input.cwd,
        detail: fetchResult.stderr.trim() || "jj git fetch failed.",
      });
    }

    const activeAfter = yield* inspectActiveState(input.cwd, layout, true);
    // Track the bookmark active BEFORE fetch: if `jj git fetch` automatically
    // fast-forwarded a tracked bookmark off `@-`, `activeAfter.activeBookmark`
    // would drop it and strand `@` on the old parent commit.
    const targetBookmark = activeBefore.activeBookmark ?? activeAfter.activeBookmark;
    const targetRemote =
      activeBefore.trackedRemoteEntry?.remote ?? activeAfter.trackedRemoteEntry?.remote ?? null;
    const refName = targetBookmark ?? activeAfter.defaultBookmarkName ?? activeAfter.workspaceName;
    const upstreamRef = targetBookmark && targetRemote ? `${targetRemote}/${targetBookmark}` : null;

    if (input.historyReconciliation !== undefined) {
      const reconciliation = input.historyReconciliation;
      const refreshedLocalEntry =
        targetBookmark !== null
          ? (activeAfter.bookmarks.find(
              (b) => b.remote === null && b.present && b.name === targetBookmark,
            ) ?? null)
          : null;
      const refreshedRemoteEntry =
        targetBookmark !== null && targetRemote !== null
          ? (activeAfter.bookmarks.find(
              (b) => b.remote === targetRemote && b.present && b.name === targetBookmark,
            ) ?? null)
          : null;
      const localSha = refreshedLocalEntry?.commitId ?? activeAfter.activeBookmarkSha;
      const upstreamSha =
        refreshedRemoteEntry?.commitId ?? activeAfter.trackedRemoteEntry?.commitId ?? null;
      const strictWorkingTree = yield* readWorkingTreeStatusStrict(layout.realWorkspaceRoot);
      const preResetMismatch =
        targetBookmark !== reconciliation.refName
          ? `Current bookmark changed from '${reconciliation.refName}' to '${targetBookmark ?? "none"}'.`
          : upstreamRef !== reconciliation.upstreamRef
            ? `Upstream changed from '${reconciliation.upstreamRef}' to '${upstreamRef ?? "none"}'.`
            : localSha !== reconciliation.expectedLocalSha
              ? `Local bookmark commit changed from '${reconciliation.expectedLocalSha}' to '${localSha ?? "none"}'.`
              : upstreamSha !== reconciliation.expectedUpstreamSha
                ? `Upstream bookmark commit changed from '${reconciliation.expectedUpstreamSha}' to '${upstreamSha ?? "none"}'.`
                : strictWorkingTree.files.length > 0 || activeAfter.wcSnapshot?.hasConflict === true
                  ? "The working copy has uncommitted changes or unresolved conflicts. Commit, resolve, or discard them before reconciling rewritten history."
                  : null;
      if (
        preResetMismatch ||
        !targetBookmark ||
        !targetRemote ||
        !upstreamRef ||
        !isValidCommitSha(localSha) ||
        !isValidCommitSha(upstreamSha)
      ) {
        return yield* new GitCommandError({
          operation: `${operation}.revalidateBeforeReset`,
          command: `jj git fetch --remote ${primaryRemote}`,
          cwd: input.cwd,
          detail: `${preResetMismatch ?? "Repository bookmark state changed before reconciliation."} Review the updated repository state and confirm again.`,
        });
      }

      const localRev = resolveLocalBookmarkRev(targetBookmark, refreshedLocalEntry, localSha);
      const remoteRev = jjRemoteBookmarkRevset(targetBookmark, targetRemote);
      const [ahead, behind, commonAncestors] = yield* Effect.all([
        countRevsetStrict(
          `${operation}.ahead`,
          layout.realWorkspaceRoot,
          `(${remoteRev})..(${localRev})`,
        ),
        countRevsetStrict(
          `${operation}.behind`,
          layout.realWorkspaceRoot,
          `(${localRev})..(${remoteRev})`,
        ),
        countRevsetStrict(
          `${operation}.commonAncestors`,
          layout.realWorkspaceRoot,
          `(::(${localRev}) & ::(${remoteRev})) ~ root()`,
        ),
      ]);
      if (ahead === 0 || behind === 0 || commonAncestors > 0) {
        return yield* new GitCommandError({
          operation: `${operation}.revalidateBeforeReset`,
          command: `jj git fetch --remote ${primaryRemote}`,
          cwd: input.cwd,
          detail:
            "The local and upstream bookmarks no longer have unrelated histories. Review the updated repository state and pull again.",
        });
      }

      const existingLocalNames = new Set(
        activeAfter.bookmarks.filter((b) => b.remote === null && b.present).map((b) => b.name),
      );
      const baseBackupName = `backup/${targetBookmark}-${localSha.slice(0, 8)}`;
      const recoveryBookmark = existingLocalNames.has(baseBackupName)
        ? `${baseBackupName}-${randomUUID().slice(0, 6)}`
        : baseBackupName;
      const backupResult = yield* runJj(
        `${operation}.createRecoveryBookmark`,
        layout.realWorkspaceRoot,
        ["bookmark", "create", recoveryBookmark, "-r", localSha],
        { allowNonZeroExit: true, timeoutMs: 15_000 },
      );
      if (backupResult.exitCode !== 0) {
        return yield* new GitCommandError({
          operation: `${operation}.createRecoveryBookmark`,
          command: `jj bookmark create ${recoveryBookmark} -r ${localSha}`,
          cwd: input.cwd,
          detail:
            backupResult.stderr.trim() ||
            `Failed to create backup bookmark '${recoveryBookmark}' before updating '${targetBookmark}'.`,
        });
      }

      const resetResult = yield* runJj(
        `${operation}.reconcileBookmark`,
        layout.realWorkspaceRoot,
        ["bookmark", "set", "-B", targetBookmark, "-r", remoteRev],
        { allowNonZeroExit: true, timeoutMs: 15_000 },
      );
      if (resetResult.exitCode !== 0) {
        return yield* new GitCommandError({
          operation: `${operation}.reconcileBookmark`,
          command: `jj bookmark set -B ${targetBookmark} -r ${remoteRev}`,
          cwd: input.cwd,
          detail:
            resetResult.stderr.trim() ||
            `Backed up local commits to '${recoveryBookmark}', but failed to point '${targetBookmark}' at '${upstreamRef}'.`,
        });
      }

      const moveWcResult = yield* runJj(
        `${operation}.reconcileWorkingCopy`,
        layout.realWorkspaceRoot,
        ["new", remoteRev],
        { allowNonZeroExit: true, timeoutMs: 15_000 },
      );
      if (moveWcResult.exitCode !== 0) {
        return yield* new GitCommandError({
          operation: `${operation}.reconcileWorkingCopy`,
          command: `jj new ${remoteRev}`,
          cwd: input.cwd,
          detail:
            moveWcResult.stderr.trim() ||
            `Pointed '${targetBookmark}' at '${upstreamRef}', but failed to move the working copy.`,
        });
      }

      writeJjWorkspaceActiveBookmarkSync(
        layout.realJjRepoDir,
        activeBefore.workspaceName,
        targetBookmark,
      );
      return {
        status: "reconciled",
        refName,
        upstreamRef,
        recoveryRef: recoveryBookmark,
      };
    }

    if (targetBookmark && targetRemote) {
      const remoteRev = jjRemoteBookmarkRevset(targetBookmark, targetRemote);
      const refreshedLocalEntry =
        activeAfter.bookmarks.find(
          (b) => b.remote === null && b.present && b.name === targetBookmark,
        ) ?? null;
      const refreshedRemoteEntry =
        activeAfter.bookmarks.find(
          (b) => b.remote === targetRemote && b.present && b.name === targetBookmark,
        ) ?? null;
      const localSha = refreshedLocalEntry?.commitId ?? activeAfter.activeBookmarkSha;
      const localRev = resolveLocalBookmarkRev(targetBookmark, refreshedLocalEntry, localSha);

      const movedDuringThisPull =
        activeBefore.activeBookmark === targetBookmark &&
        activeBefore.activeBookmarkPosition === "parent" &&
        activeBefore.activeBookmarkSha !== null &&
        refreshedLocalEntry !== null &&
        !refreshedLocalEntry.conflict &&
        refreshedLocalEntry.commitId !== null &&
        refreshedLocalEntry.commitId !== activeBefore.activeBookmarkSha;
      const behindUnconflictedLocal =
        activeAfter.activeBookmark === targetBookmark &&
        activeAfter.activeBookmarkPosition === "behind-bookmark" &&
        refreshedLocalEntry !== null &&
        !refreshedLocalEntry.conflict &&
        refreshedLocalEntry.commitId !== null;

      const [ahead, behind] = yield* Effect.all([
        countRevsetStrict(
          `${operation}.ahead`,
          layout.realWorkspaceRoot,
          `(${remoteRev})..(${localRev})`,
        ),
        countRevsetStrict(
          `${operation}.behind`,
          layout.realWorkspaceRoot,
          `(${localRev})..(${remoteRev})`,
        ),
      ]);

      // Case 1: The local bookmark is already at or ahead of remote (either
      // fast-forwarded by `jj git fetch` during this pull or an earlier status
      // fetch, or advanced by another workspace) while `@` is still on an older
      // parent commit. Rebase `@` onto the local bookmark.
      if (behind === 0 && (movedDuringThisPull || behindUnconflictedLocal)) {
        const rebaseResult = yield* runJj(
          `${operation}.rebaseAfterFetchFastForward`,
          layout.realWorkspaceRoot,
          ["rebase", "-s", "@", "-d", localRev],
          { allowNonZeroExit: true, timeoutMs: 20_000 },
        );
        if (rebaseResult.exitCode !== 0) {
          return yield* new GitCommandError({
            operation,
            command: `jj rebase -s @ -d ${localRev}`,
            cwd: input.cwd,
            detail:
              rebaseResult.stderr.trim() ||
              `Fetched ${upstreamRef}, but failed to rebase working copy onto ${targetBookmark}.`,
          });
        }
        writeJjWorkspaceActiveBookmarkSync(
          layout.realJjRepoDir,
          activeBefore.workspaceName,
          targetBookmark,
        );
        return { status: "pulled", refName, upstreamRef };
      }

      if (behind > 0 && ahead === 0) {
        // Pure fast-forward: advance local bookmark and rebase `@` onto it.
        const setResult = yield* runJj(
          `${operation}.fastForwardBookmark`,
          layout.realWorkspaceRoot,
          ["bookmark", "set", targetBookmark, "-r", remoteRev],
          { allowNonZeroExit: true, timeoutMs: 15_000 },
        );
        if (setResult.exitCode !== 0) {
          return yield* new GitCommandError({
            operation,
            command: `jj bookmark set ${targetBookmark} -r ${remoteRev}`,
            cwd: input.cwd,
            detail: setResult.stderr.trim() || "Failed to fast-forward local bookmark.",
          });
        }
        if (
          activeBefore.activeBookmarkPosition === "parent" ||
          activeAfter.activeBookmarkPosition === "parent" ||
          activeAfter.activeBookmarkPosition === "behind-bookmark"
        ) {
          const rebaseResult = yield* runJj(
            `${operation}.rebaseWorkingCopy`,
            layout.realWorkspaceRoot,
            ["rebase", "-s", "@", "-d", remoteRev],
            { allowNonZeroExit: true, timeoutMs: 20_000 },
          );
          if (rebaseResult.exitCode !== 0) {
            return yield* new GitCommandError({
              operation,
              command: `jj rebase -s @ -d ${remoteRev}`,
              cwd: input.cwd,
              detail: rebaseResult.stderr.trim() || "Failed to rebase working copy after pull.",
            });
          }
        }
        writeJjWorkspaceActiveBookmarkSync(
          layout.realJjRepoDir,
          activeBefore.workspaceName,
          targetBookmark,
        );
        return { status: "pulled", refName, upstreamRef };
      }

      if (behind > 0 && ahead > 0) {
        const localSha = refreshedLocalEntry?.commitId ?? activeAfter.activeBookmarkSha;
        const upstreamSha =
          refreshedRemoteEntry?.commitId ?? activeAfter.trackedRemoteEntry?.commitId;
        const commonAncestors = yield* countRevsetStrict(
          `${operation}.commonAncestors`,
          layout.realWorkspaceRoot,
          `(::(${localRev}) & ::(${remoteRev})) ~ root()`,
        );
        if (commonAncestors > 0) {
          return yield* new GitCommandError({
            operation,
            command: `jj git fetch --remote ${primaryRemote}`,
            cwd: input.cwd,
            detail: `Cannot fast-forward bookmark '${targetBookmark}' because local and '${upstreamRef}' have diverged (${ahead} ahead, ${behind} behind). Rebase or merge '${upstreamRef}' first.`,
          });
        }
        if (isValidCommitSha(localSha) && isValidCommitSha(upstreamSha) && upstreamRef) {
          return {
            status: "requires_history_reconciliation",
            refName,
            upstreamRef,
            localSha,
            upstreamSha,
            equivalentUpstreamCommitSha: null,
          };
        }
      }
    }

    const fetchOutput = `${fetchResult.stdout}\n${fetchResult.stderr}`.toLowerCase();
    return {
      status: fetchOutput.includes("nothing changed") ? "skipped_up_to_date" : "pulled",
      refName,
      upstreamRef,
    };
  });

  const createRef: GitVcsDriverShape["createRef"] = Effect.fn("JjVcsWorkflow.createRef")(
    function* (input): Effect.fn.Return<VcsCreateRefResult, GitCommandError> {
      const operation = "JjVcsWorkflow.createRef";
      const layout = yield* requireLayout(operation, input.cwd);
      const active = yield* inspectActiveState(input.cwd, layout, false);
      const wc = active.wcSnapshot;
      // Match the pre-action head identity so switching to the new bookmark
      // never unexpectedly shifts `headSha` mid-stacked-action (e.g. `featureBranch`).
      const targetRev =
        active.activeBookmarkPosition === "working-copy"
          ? "@"
          : active.activeBookmarkPosition === "parent" ||
              active.activeBookmarkPosition === "behind-bookmark"
            ? "@-"
            : wc && wc.isEmpty && wc.parents.length === 1 && wc.parents[0] !== JJ_ROOT_COMMIT_ID
              ? "@-"
              : "@";
      const result = yield* runJj(
        operation,
        layout.realWorkspaceRoot,
        ["bookmark", "create", input.refName, "-r", targetRev],
        { allowNonZeroExit: true, timeoutMs: 15_000 },
      );
      if (result.exitCode !== 0) {
        return yield* new GitCommandError({
          operation,
          command: `jj bookmark create ${input.refName} -r ${targetRev}`,
          cwd: input.cwd,
          detail: result.stderr.trim() || "jj bookmark create failed.",
        });
      }
      if (input.switchRef === true) {
        writeJjWorkspaceActiveBookmarkSync(
          layout.realJjRepoDir,
          active.workspaceName,
          input.refName,
        );
      }
      return { refName: input.refName };
    },
  );

  const createBookmarkAtRevision: JjVcsWorkflowShape["createBookmarkAtRevision"] = Effect.fn(
    "JjVcsWorkflow.createBookmarkAtRevision",
  )(function* (input): Effect.fn.Return<VcsCreateRefResult, GitCommandError> {
    const operation = "JjVcsWorkflow.createBookmarkAtRevision";
    const layout = yield* requireLayout(operation, input.cwd);
    const workspaceName = yield* resolveCurrentWorkspaceName(layout.realWorkspaceRoot, layout);
    const result = yield* runJj(
      operation,
      layout.realWorkspaceRoot,
      ["bookmark", "create", input.refName, "-r", input.revision],
      { allowNonZeroExit: true, timeoutMs: 15_000 },
    );
    if (result.exitCode !== 0) {
      return yield* new GitCommandError({
        operation,
        command: `jj bookmark create ${input.refName} -r ${input.revision}`,
        cwd: input.cwd,
        detail: result.stderr.trim() || "jj bookmark create failed.",
      });
    }
    if (input.setActive === true) {
      writeJjWorkspaceActiveBookmarkSync(layout.realJjRepoDir, workspaceName, input.refName);
    }
    return { refName: input.refName };
  });

  const pushBookmark: JjVcsWorkflowShape["pushBookmark"] = Effect.fn("JjVcsWorkflow.pushBookmark")(
    function* (input): Effect.fn.Return<GitPushResult, GitCommandError> {
      const operation = "JjVcsWorkflow.pushBookmark";
      const layout = yield* requireLayout(operation, input.cwd);
      const bookmarks = yield* listBookmarksInternal(layout.realWorkspaceRoot, true);
      const localEntry =
        bookmarks.find((b) => b.remote === null && b.present && b.name === input.bookmark) ?? null;
      if (localEntry?.conflict === true) {
        return yield* new GitCommandError({
          operation,
          command: `jj git push --remote ${input.remoteName} --bookmark ${input.bookmark}`,
          cwd: input.cwd,
          detail: `Bookmark "${input.bookmark}" is conflicted with upstream. Pull or resolve the bookmark before pushing.`,
        });
      }
      if (!localEntry?.commitId) {
        return yield* new GitCommandError({
          operation,
          command: `jj git push --remote ${input.remoteName} --bookmark ${input.bookmark}`,
          cwd: input.cwd,
          detail: `Bookmark "${input.bookmark}" does not point to a valid commit.`,
        });
      }
      if (localEntry.commitId.toLowerCase() !== input.expectedCommitSha.toLowerCase()) {
        return yield* new GitCommandError({
          operation,
          command: `jj git push --remote ${input.remoteName} --bookmark ${input.bookmark}`,
          cwd: input.cwd,
          detail: `Bookmark "${input.bookmark}" moved while publishing; refusing to push an unexpected revision.`,
        });
      }
      const remoteEntry =
        bookmarks.find(
          (b) => b.remote === input.remoteName && b.present && b.name === input.bookmark,
        ) ?? null;
      if (remoteEntry?.commitId) {
        if (remoteEntry.commitId.toLowerCase() === localEntry.commitId.toLowerCase()) {
          return {
            status: "skipped_up_to_date",
            branch: input.bookmark,
            upstreamBranch: `${input.remoteName}/${input.bookmark}`,
            setUpstream: false,
          };
        }
        const localRev = jjLocalBookmarkRevset(input.bookmark);
        const remoteRev = jjRemoteBookmarkRevset(input.bookmark, input.remoteName);
        const behindCount = yield* countRevsetStrict(
          `${operation}.verifyFastForward`,
          layout.realWorkspaceRoot,
          `(${localRev})..(${remoteRev})`,
        );
        if (behindCount > 0) {
          return yield* new GitCommandError({
            operation,
            command: `jj git push --remote ${input.remoteName} --bookmark ${input.bookmark}`,
            cwd: input.cwd,
            detail: `Push rejected: ${input.remoteName}/${input.bookmark} is not an ancestor of local bookmark ${input.bookmark} (non-fast-forward).`,
          });
        }
      }
      const pushArgs = ["git", "push", "--remote", input.remoteName, "--bookmark", input.bookmark];
      let pushRes = yield* runJj(operation, layout.realWorkspaceRoot, pushArgs, {
        allowNonZeroExit: true,
        timeoutMs: PUSH_TIMEOUT_MS,
      });
      if (
        pushRes.exitCode !== 0 &&
        /Refusing to create new remote bookmark/iu.test(pushRes.stderr)
      ) {
        const trackModern = yield* runJj(
          `${operation}.trackBookmark`,
          layout.realWorkspaceRoot,
          ["bookmark", "track", input.bookmark, `--remote=${input.remoteName}`],
          { allowNonZeroExit: true, timeoutMs: 15_000 },
        );
        if (trackModern.exitCode === 0) {
          pushRes = yield* runJj(`${operation}.retryPush`, layout.realWorkspaceRoot, pushArgs, {
            allowNonZeroExit: true,
            timeoutMs: PUSH_TIMEOUT_MS,
          });
        } else {
          pushRes = yield* runJj(
            `${operation}.legacyAllowNew`,
            layout.realWorkspaceRoot,
            [...pushArgs, "--allow-new"],
            { allowNonZeroExit: true, timeoutMs: PUSH_TIMEOUT_MS },
          );
        }
      }
      if (pushRes.exitCode !== 0) {
        return yield* new GitCommandError({
          operation,
          command: `jj ${pushArgs.join(" ")}`,
          cwd: input.cwd,
          detail: pushRes.stderr.trim() || pushRes.stdout.trim() || "jj git push failed.",
        });
      }
      const combined = `${pushRes.stdout}\n${pushRes.stderr}`;
      const nothingChanged = /Nothing changed/iu.test(combined);
      return {
        status: nothingChanged ? "skipped_up_to_date" : "pushed",
        branch: input.bookmark,
        upstreamBranch: `${input.remoteName}/${input.bookmark}`,
        setUpstream: !remoteEntry,
      };
    },
  );

  const createTag: GitVcsDriverShape["createTag"] = (input) =>
    Effect.fail(
      new GitCommandError({
        operation: "JjVcsWorkflow.createTag",
        command: "jj tag",
        cwd: input.cwd,
        detail: "Creating Git tags is not yet supported directly via the Jujutsu driver.",
      }),
    );

  const safeDeleteLocalBookmark = Effect.fn("JjVcsWorkflow.safeDeleteLocalBookmark")(function* (
    operation: string,
    cwd: string,
    layout: JjWorkspaceLayout,
    branchName: string,
    options?: { readonly skipMergeCheck?: boolean },
  ) {
    const bookmarks = yield* listBookmarksInternal(layout.realWorkspaceRoot, true);
    const localExists = bookmarks.some(
      (b) => b.remote === null && b.present && b.name === branchName,
    );
    if (!localExists) {
      return yield* new GitCommandError({
        operation,
        command: `jj bookmark delete ${branchName}`,
        cwd,
        detail: `Bookmark "${branchName}" does not exist.`,
      });
    }

    if (options?.skipMergeCheck !== true) {
      const remotes = yield* listRemotesInternal(layout.realWorkspaceRoot);
      const primaryRemote =
        remotes.find((r) => r.name === "origin")?.name ?? remotes[0]?.name ?? null;
      const defaultBookmarkName = yield* resolveDefaultBookmarkName(
        layout.realWorkspaceRoot,
        bookmarks,
        primaryRemote,
      );
      const defaultBaseRev = yield* resolveDefaultBaseRevset(
        layout.realWorkspaceRoot,
        defaultBookmarkName,
      );
      const localRev = jjLocalBookmarkRevset(branchName);
      const unmerged = yield* countRevsetStrict(
        `${operation}.verifyMerged`,
        layout.realWorkspaceRoot,
        `(${localRev}) ~ ::(${defaultBaseRev} | remote_bookmarks())`,
      );
      if (unmerged > 0) {
        return yield* new GitCommandError({
          operation,
          command: `jj bookmark delete ${branchName}`,
          cwd,
          detail: `Bookmark '${branchName}' is not fully merged into trunk or a remote bookmark.`,
        });
      }
    }

    // Untrack all tracked remote bookmarks first so `jj bookmark delete` ONLY
    // deletes the local bookmark and NEVER schedules remote bookmark deletion
    // on the next `jj git push`.
    const trackedRemotes = bookmarks
      .filter((b) => b.name === branchName && b.remote !== null && b.tracked)
      .map((b) => b.remote!);
    for (const remote of trackedRemotes) {
      const untrackModern = yield* runJj(
        `${operation}.untrack`,
        layout.realWorkspaceRoot,
        ["bookmark", "untrack", branchName, `--remote=${remote}`],
        { allowNonZeroExit: true, timeoutMs: 15_000 },
      );
      if (untrackModern.exitCode !== 0) {
        const untrackLegacy = yield* runJj(
          `${operation}.untrackLegacy`,
          layout.realWorkspaceRoot,
          ["bookmark", "untrack", `${branchName}@${remote}`],
          { allowNonZeroExit: true, timeoutMs: 15_000 },
        );
        if (untrackLegacy.exitCode !== 0) {
          return yield* new GitCommandError({
            operation,
            command: `jj bookmark untrack ${branchName}@${remote}`,
            cwd,
            detail:
              untrackLegacy.stderr.trim() ||
              untrackModern.stderr.trim() ||
              `Failed to untrack ${branchName}@${remote} before local deletion.`,
          });
        }
      }
    }

    const delResult = yield* runJj(
      operation,
      layout.realWorkspaceRoot,
      ["bookmark", "delete", branchName],
      { allowNonZeroExit: true, timeoutMs: 15_000 },
    );
    if (delResult.exitCode !== 0) {
      return yield* new GitCommandError({
        operation,
        command: `jj bookmark delete ${branchName}`,
        cwd,
        detail: delResult.stderr.trim() || "jj bookmark delete failed.",
      });
    }
  });

  const deleteBranch: GitVcsDriverShape["deleteBranch"] = Effect.fn("JjVcsWorkflow.deleteBranch")(
    function* (input): Effect.fn.Return<VcsDeleteBranchResult, GitCommandError> {
      const operation = "JjVcsWorkflow.deleteBranch";
      const layout = yield* requireLayout(operation, input.cwd);
      yield* safeDeleteLocalBookmark(operation, input.cwd, layout, input.branchName);
      updateJjWorkspaceActiveBookmarkHintsSync(layout.realJjRepoDir, input.branchName, null);
      return { branchName: input.branchName };
    },
  );

  const switchRef: GitVcsDriverShape["switchRef"] = Effect.fn("JjVcsWorkflow.switchRef")(
    function* (input): Effect.fn.Return<VcsSwitchRefResult, GitCommandError> {
      const operation = "JjVcsWorkflow.switchRef";
      const layout = yield* requireLayout(operation, input.cwd);
      const [remotes, workspaceName, bookmarks] = yield* Effect.all([
        listRemotesInternal(layout.realWorkspaceRoot),
        resolveCurrentWorkspaceName(layout.realWorkspaceRoot, layout),
        listBookmarksInternal(layout.realWorkspaceRoot, true),
      ]);
      const remoteNames = remotes.map((r) => r.name);
      const normalized = normalizeRefNameForJj(input.refName, remoteNames);
      let targetRev = toJjRevset(input.refName, remoteNames);

      if (normalized.kind === "local") {
        const localEntry =
          bookmarks.find((b) => b.remote === null && b.present && b.name === normalized.name) ??
          null;
        if (localEntry?.conflict === true) {
          const localSideSha = yield* resolveUniqueConflictedLocalSide(
            layout.realWorkspaceRoot,
            normalized.name,
            bookmarks,
          );
          if (localSideSha) {
            targetRev = localSideSha;
          } else {
            return yield* new GitCommandError({
              operation,
              command: `jj new ${targetRev}`,
              cwd: input.cwd,
              detail: `Bookmark '${normalized.name}' is conflicted across multiple commits. Resolve it with 'jj bookmark set ${normalized.name} -r <revision>' before switching.`,
            });
          }
        }
      }

      const newResult = yield* runJj(operation, layout.realWorkspaceRoot, ["new", targetRev], {
        allowNonZeroExit: true,
        timeoutMs: 15_000,
      });
      if (newResult.exitCode !== 0) {
        return yield* new GitCommandError({
          operation,
          command: `jj new ${targetRev}`,
          cwd: input.cwd,
          detail: newResult.stderr.trim() || `jj new ${targetRev} failed.`,
        });
      }

      const activeBookmark = normalized.kind === "local" ? normalized.name : null;
      writeJjWorkspaceActiveBookmarkSync(layout.realJjRepoDir, workspaceName, activeBookmark);
      return { refName: activeBookmark };
    },
  );

  const mergeRef: GitVcsDriverShape["mergeRef"] = Effect.fn("JjVcsWorkflow.mergeRef")(
    function* (input): Effect.fn.Return<VcsMergeRefResult, GitCommandError> {
      const operation = "JjVcsWorkflow.mergeRef";
      const layout = yield* requireLayout(operation, input.cwd);
      const [active, workingTree] = yield* Effect.all([
        inspectActiveState(input.cwd, layout, false),
        readWorkingTreeStatusStrict(layout.realWorkspaceRoot),
      ]);
      if (active.wcSnapshot?.hasConflict === true) {
        return yield* new GitCommandError({
          operation,
          command: `jj new @ ${input.refName}`,
          cwd: input.cwd,
          detail: "Resolve conflicts in the working copy before merging another bookmark.",
        });
      }
      if (active.activeBookmark !== null && active.activeBookmarkPosition === "behind-bookmark") {
        return yield* new GitCommandError({
          operation,
          command: `jj new @ ${input.refName}`,
          cwd: input.cwd,
          detail: `Working copy is behind bookmark '${active.activeBookmark}'. Pull first before merging.`,
        });
      }
      if (active.activeBookmark !== null && active.activeLocalEntry?.conflict === true) {
        return yield* new GitCommandError({
          operation,
          command: `jj new @ ${input.refName}`,
          cwd: input.cwd,
          detail: `Bookmark '${active.activeBookmark}' is conflicted with upstream. Pull or resolve the bookmark before merging.`,
        });
      }
      if (workingTree.files.length > 0) {
        return yield* new GitCommandError({
          operation,
          command: `jj new @ ${input.refName}`,
          cwd: input.cwd,
          detail:
            "Commit or discard uncommitted working-copy changes before merging into this workspace.",
        });
      }
      const remoteNames = active.remotes.map((r) => r.name);
      const sourceRev = toJjRevset(input.refName, remoteNames);

      // If `@` is empty and sits atop a single parent (the destination bookmark),
      // merge that parent rather than creating a merge with an empty anonymous `@`.
      const baseRev =
        active.wcSnapshot && active.wcSnapshot.isEmpty && active.wcSnapshot.parents.length === 1
          ? "@-"
          : "@";
      const mergeResult = yield* runJj(
        operation,
        layout.realWorkspaceRoot,
        ["new", baseRev, sourceRev, "-m", `Merge ${input.refName}`],
        { allowNonZeroExit: true, timeoutMs: 30_000 },
      );
      if (mergeResult.exitCode !== 0) {
        return yield* new GitCommandError({
          operation,
          command: `jj new ${baseRev} ${sourceRev}`,
          cwd: input.cwd,
          detail: mergeResult.stderr.trim() || "jj merge failed.",
        });
      }

      const mergedSnapshot = yield* readCommitSnapshot(layout.realWorkspaceRoot, "@", true);
      if (mergedSnapshot === null) {
        return yield* new GitCommandError({
          operation: `${operation}.verifyMerged`,
          command: "jj log -r @",
          cwd: input.cwd,
          detail: `Merged ${input.refName}, but could not verify whether the merge commit has conflicts before updating ${active.activeBookmark ?? "the bookmark"}.`,
        });
      }
      if (mergedSnapshot.hasConflict === true) {
        return yield* new GitCommandError({
          operation: `${operation}.conflict`,
          command: `jj new ${baseRev} ${sourceRev}`,
          cwd: input.cwd,
          detail: `Merged ${input.refName} with conflicts in the working copy. Resolve the conflicts before updating ${active.activeBookmark ?? "the bookmark"}.`,
        });
      }

      // Advance the active destination bookmark to the clean merge commit and
      // open a fresh empty working copy on top of it so subsequent edits do not
      // mutate the merge commit.
      if (active.activeBookmark !== null) {
        const advanceResult = yield* runJj(
          `${operation}.advanceDestinationBookmark`,
          layout.realWorkspaceRoot,
          ["bookmark", "set", active.activeBookmark, "-r", "@"],
          { allowNonZeroExit: true, timeoutMs: 15_000 },
        );
        if (advanceResult.exitCode !== 0) {
          return yield* new GitCommandError({
            operation,
            command: `jj bookmark set ${active.activeBookmark} -r @`,
            cwd: input.cwd,
            detail:
              advanceResult.stderr.trim() ||
              `Merged ${input.refName}, but failed to advance bookmark ${active.activeBookmark}.`,
          });
        }
        const newWcResult = yield* runJj(
          `${operation}.newWorkingCopy`,
          layout.realWorkspaceRoot,
          ["new"],
          { allowNonZeroExit: true, timeoutMs: 15_000 },
        );
        if (newWcResult.exitCode !== 0) {
          return yield* new GitCommandError({
            operation: `${operation}.newWorkingCopy`,
            command: "jj new",
            cwd: input.cwd,
            detail:
              newWcResult.stderr.trim() ||
              `Merged ${input.refName} and advanced ${active.activeBookmark}, but failed to open a new working copy.`,
          });
        }
        writeJjWorkspaceActiveBookmarkSync(
          layout.realJjRepoDir,
          active.workspaceName,
          active.activeBookmark,
        );
      }

      return { refName: active.activeBookmark ?? input.refName };
    },
  );

  const renameBranch: GitVcsDriverShape["renameBranch"] = Effect.fn("JjVcsWorkflow.renameBranch")(
    function* (input) {
      const operation = "JjVcsWorkflow.renameBranch";
      const layout = yield* requireLayout(operation, input.cwd);
      const result = yield* runJj(
        operation,
        layout.realWorkspaceRoot,
        ["bookmark", "rename", input.oldBranch, input.newBranch],
        { allowNonZeroExit: true, timeoutMs: 15_000 },
      );
      if (result.exitCode !== 0) {
        return yield* new GitCommandError({
          operation,
          command: `jj bookmark rename ${input.oldBranch} ${input.newBranch}`,
          cwd: input.cwd,
          detail: result.stderr.trim() || "jj bookmark rename failed.",
        });
      }
      updateJjWorkspaceActiveBookmarkHintsSync(
        layout.realJjRepoDir,
        input.oldBranch,
        input.newBranch,
      );
      return { branch: input.newBranch };
    },
  );

  const listWorktrees: GitVcsDriverShape["listWorktrees"] = Effect.fn(
    "JjVcsWorkflow.listWorktrees",
  )(function* (input): Effect.fn.Return<ReadonlyArray<GitWorktreeEntry>, GitCommandError> {
    const layout = yield* resolveJjWorkspaceLayout(input.cwd);
    if (!layout) return [];
    const [workspaces, remotes, bookmarks] = yield* Effect.all([
      listWorkspacesInternal(layout.realWorkspaceRoot, layout),
      listRemotesInternal(layout.realWorkspaceRoot),
      listBookmarksInternal(layout.realWorkspaceRoot, true),
    ]);
    const primaryRemote =
      remotes.find((r) => r.name === "origin")?.name ?? remotes[0]?.name ?? null;
    const defaultBookmarkName = yield* resolveDefaultBookmarkName(
      layout.realWorkspaceRoot,
      bookmarks,
      primaryRemote,
    );
    const defaultBaseRev = yield* resolveDefaultBaseRevset(
      layout.realWorkspaceRoot,
      defaultBookmarkName,
    );
    return workspaces.flatMap((ws) => {
      if (!ws.path || ws.missing) return [];
      const activeHint = readJjWorkspaceActiveBookmarkSync(layout.realJjRepoDir, ws.name);
      const selected = selectActiveJjBookmark({
        bookmarksOnWorkingCopy: ws.localBookmarks,
        bookmarksOnParent: ws.parentLocalBookmarks,
        recordedActiveBookmark: activeHint,
        defaultBookmarkName,
      });
      return [
        {
          path: ws.path,
          branch: selected.bookmark,
          isMain: ws.isMain,
          prunable: false,
        } satisfies GitWorktreeEntry,
      ];
    });
  });

  const findWorktreeByBranch: GitVcsDriverShape["findWorktreeByBranch"] = Effect.fn(
    "JjVcsWorkflow.findWorktreeByBranch",
  )(function* (input) {
    const entries = yield* listWorktrees({ cwd: input.cwd });
    return entries.find((entry) => entry.branch === input.branchName) ?? null;
  });

  const resolveManagedWorktreesBaseDir = Effect.fn("JjVcsWorkflow.resolveManagedWorktreesBaseDir")(
    function* (layout: JjWorkspaceLayout) {
      const defaultDir = Option.match(serverConfig, {
        onNone: () => NodePath.join(NodeOS.homedir(), ".threadlines", "worktrees"),
        onSome: (cfg) => cfg.worktreesDir,
      });
      const configured = yield* Option.match(serverSettings, {
        onNone: () => Effect.succeed<string | null>(null),
        onSome: (service) =>
          service.getSettings.pipe(
            Effect.map((s) => s.worktreesDirectory ?? null),
            Effect.catch(() => Effect.succeed<string | null>(null)),
          ),
      });
      const repoName = NodePath.basename(layout.mainWorkspaceRoot ?? layout.realWorkspaceRoot);
      return NodePath.join(resolveActiveWorktreesDir(defaultDir, configured), repoName);
    },
  );

  const listWorktreeStatuses: GitVcsDriverShape["listWorktreeStatuses"] = Effect.fn(
    "JjVcsWorkflow.listWorktreeStatuses",
  )(function* (input): Effect.fn.Return<VcsListWorktreesResult, GitCommandError> {
    const layout = yield* resolveJjWorkspaceLayout(input.cwd);
    if (!layout) return { worktrees: [] };
    const [workspaces, remotes, bookmarks] = yield* Effect.all([
      listWorkspacesInternal(layout.realWorkspaceRoot, layout),
      listRemotesInternal(layout.realWorkspaceRoot),
      listBookmarksInternal(layout.realWorkspaceRoot, true),
    ]);
    const legacyDefaultWorktreesDir = Option.match(serverConfig, {
      onNone: () => NodePath.join(NodeOS.homedir(), ".threadlines", "worktrees"),
      onSome: (cfg) => cfg.worktreesDir,
    });
    const recorded = readRecordedJjWorkspacesSync(layout.realJjRepoDir);
    const primaryRemote =
      remotes.find((r) => r.name === "origin")?.name ?? remotes[0]?.name ?? null;
    const defaultBookmarkName = yield* resolveDefaultBookmarkName(
      layout.realWorkspaceRoot,
      bookmarks,
      primaryRemote,
    );
    const defaultBaseRev = yield* resolveDefaultBaseRevset(
      layout.realWorkspaceRoot,
      defaultBookmarkName,
    );

    const results: VcsWorktreeStatus[] = [];
    for (const ws of workspaces) {
      if (!ws.path) continue;
      if (input.includePaths && !input.includePaths.has(ws.path)) continue;
      if (input.excludeRealPaths?.has(ws.path)) continue;
      // Match Git semantics: custom directories rely on explicit Threadlines
      // provenance records (`threadlines-workspaces.json`) matched by exact
      // workspace name, canonical path, and live folder identity (when saved)
      // so a forgotten workspace recreated externally at the same name or path
      // can never inherit stale Threadlines provenance.
      const candidateRecorded = recorded.workspaces[ws.name];
      const liveFolderIdentity = ws.missing ? null : readJjFolderIdentitySync(ws.path);
      const recordedEntry =
        candidateRecorded !== undefined &&
        areFilesystemPathsEqual(candidateRecorded.path, ws.path) &&
        (candidateRecorded.folderIdentity === undefined ||
          isSameFolderIdentity(candidateRecorded.folderIdentity, liveFolderIdentity))
          ? candidateRecorded
          : undefined;
      const managed =
        !ws.isMain &&
        (recordedEntry !== undefined || isPathStrictlyWithin(legacyDefaultWorktreesDir, ws.path));
      const createdAt =
        recordedEntry?.createdAt && recordedEntry.createdAt.length > 0
          ? recordedEntry.createdAt
          : null;
      if (input.scope === "elsewhere" && (ws.isMain || managed)) {
        continue;
      }

      if (input.statuses === false || ws.missing) {
        const activeHint = readJjWorkspaceActiveBookmarkSync(layout.realJjRepoDir, ws.name);
        const selected = selectActiveJjBookmark({
          bookmarksOnWorkingCopy: ws.localBookmarks,
          bookmarksOnParent: ws.parentLocalBookmarks,
          recordedActiveBookmark: activeHint,
          defaultBookmarkName,
        });
        const refName = selected.bookmark;
        results.push({
          path: ws.path,
          refName,
          isRoot: ws.isMain,
          dirty: false,
          dirtyUnknown: !ws.missing && input.statuses === false,
          unmergedCommitCount: null,
          unrelatedHistory: false,
          mergedByContent: false,
          missing: ws.missing,
          lockReason: null,
          managed,
          changedFileCount: null,
          lastCommitAt: null,
          baseBranchName: defaultBookmarkName,
          prunable: ws.missing,
          createdAt,
        });
        continue;
      }

      const [wsLocal, strictTree, wsWc] = yield* Effect.all([
        statusDetailsLocal(ws.path).pipe(Effect.catch(() => Effect.succeed(null))),
        readWorkingTreeStatusStrict(ws.path).pipe(Effect.catch(() => Effect.succeed(null))),
        readCommitSnapshot(ws.path, "@", true).pipe(Effect.catch(() => Effect.succeed(null))),
      ]);
      const refName = wsLocal?.branch ?? ws.localBookmarks[0] ?? null;
      const unmergedCommitCount =
        refName !== null && defaultBookmarkName !== null
          ? yield* countRevsetStrict(
              "JjVcsWorkflow.listWorktreeStatuses.unmerged",
              ws.path,
              `${defaultBaseRev}..(${jjLocalBookmarkRevset(refName)})`,
            ).pipe(Effect.catch(() => Effect.succeed(null)))
          : null;
      const dirtyUnknown = wsLocal === null || strictTree === null || wsWc === null;
      const dirty =
        dirtyUnknown ||
        wsLocal.hasWorkingTreeChanges ||
        strictTree.files.length > 0 ||
        wsWc.hasConflict;
      results.push({
        path: ws.path,
        refName,
        isRoot: ws.isMain,
        dirty,
        dirtyUnknown,
        unmergedCommitCount,
        unrelatedHistory: false,
        mergedByContent: false,
        missing: false,
        lockReason: null,
        managed,
        changedFileCount: strictTree !== null ? strictTree.files.length : null,
        lastCommitAt: wsWc?.committedAt ?? null,
        baseBranchName: defaultBookmarkName,
        prunable: false,
        createdAt,
      });
    }

    return { worktrees: results };
  });

  const createWorktree: GitVcsDriverShape["createWorktree"] = Effect.fn(
    "JjVcsWorkflow.createWorktree",
  )(function* (input): Effect.fn.Return<VcsCreateWorktreeResult, GitCommandError> {
    const operation = "JjVcsWorkflow.createWorktree";
    const layout = yield* requireLayout(operation, input.cwd);
    const remotes = yield* listRemotesInternal(layout.realWorkspaceRoot);
    const remoteNames = remotes.map((r) => r.name);
    const baseRev = toJjRevset(input.refName, remoteNames);

    let targetPath: string;
    if (input.path !== null && input.path.trim().length > 0) {
      targetPath = NodePath.resolve(input.path.trim());
    } else {
      const managedBase = yield* resolveManagedWorktreesBaseDir(layout);
      const slug = sanitizeBranchFragment(input.newRefName ?? input.refName) || "workspace";
      targetPath = NodePath.join(managedBase, `${slug}-${randomUUID().slice(0, 8)}`);
    }
    // Unlike `git worktree add`, Jujutsu needs the folder around it to be there.
    // A branch such as `threadlines/1a2b` puts one more between it and the base.
    const parentPath = NodePath.dirname(targetPath);
    yield* fileSystem
      .makeDirectory(parentPath, { recursive: true })
      .pipe(
        Effect.mapError((error) =>
          mapVcsErrorToGitCommandError(operation, "mkdir", parentPath, error),
        ),
      );

    const wsName = `${sanitizeBranchFragment(NodePath.basename(targetPath)) || "ws"}-${randomUUID().slice(0, 6)}`;
    const addResult = yield* runJj(
      operation,
      layout.realWorkspaceRoot,
      ["workspace", "add", targetPath, "--name", wsName, "-r", baseRev],
      { allowNonZeroExit: true, timeoutMs: 60_000 },
    );
    if (addResult.exitCode !== 0) {
      return yield* new GitCommandError({
        operation,
        command: `jj workspace add ${targetPath} --name ${wsName} -r ${baseRev}`,
        cwd: input.cwd,
        detail: addResult.stderr.trim() || "jj workspace add failed.",
      });
    }

    recordJjWorkspacePathSync(layout.realJjRepoDir, wsName, targetPath);

    const refName = input.newRefName?.trim() || input.refName;
    if (input.newRefName?.trim()) {
      const requestedNewBookmark = input.newRefName.trim();
      // Place the new bookmark on `@-` (the exact base revision) rather than
      // the empty working-copy commit `@`, so `trunk()..bookmark` starts at 0.
      // Never fall back to `bookmark set` on failure: colliding with an existing
      // bookmark must fail and roll back this workspace instead of moving it.
      const bmResult = yield* runJj(
        `${operation}.createBookmark`,
        targetPath,
        ["bookmark", "create", requestedNewBookmark, "-r", "@-"],
        { allowNonZeroExit: true, timeoutMs: 15_000 },
      );
      if (bmResult.exitCode !== 0) {
        yield* runJj(
          `${operation}.rollbackWorkspace`,
          layout.realWorkspaceRoot,
          ["workspace", "forget", wsName],
          { allowNonZeroExit: true, timeoutMs: 15_000 },
        ).pipe(Effect.ignore);
        forgetRecordedJjWorkspaceSync(layout.realJjRepoDir, wsName);
        yield* fileSystem.remove(targetPath, { recursive: true, force: true }).pipe(Effect.ignore);
        return yield* new GitCommandError({
          operation: `${operation}.createBookmark`,
          command: `jj bookmark create ${requestedNewBookmark} -r @-`,
          cwd: input.cwd,
          detail:
            bmResult.stderr.trim() ||
            `Could not create bookmark '${requestedNewBookmark}' for the new workspace.`,
        });
      }
      writeJjWorkspaceActiveBookmarkSync(layout.realJjRepoDir, wsName, requestedNewBookmark);
    } else {
      const normalized = normalizeRefNameForJj(input.refName, remoteNames);
      writeJjWorkspaceActiveBookmarkSync(
        layout.realJjRepoDir,
        wsName,
        normalized.kind === "local" ? normalized.name : null,
      );
    }

    if (input.copyWorktreeInclude !== false && layout.realBackingGitDir !== null) {
      const backingGitDir = layout.realBackingGitDir;
      yield* copyWorktreeIncludeFiles({
        sourceRoot: layout.realWorkspaceRoot,
        worktreePath: targetPath,
        runGit: (copyOp, copyCwd, gitArgs, copyOptions) =>
          vcsProcess
            .run({
              operation: copyOp,
              command: "git",
              args: ["-c", "core.bare=false", "-c", "core.fsmonitor=false", ...gitArgs],
              cwd: copyCwd,
              env: {
                LC_ALL: "C",
                LANGUAGE: "C",
                GIT_DIR: backingGitDir,
                GIT_WORK_TREE: copyCwd,
              },
              allowNonZeroExit: copyOptions?.allowNonZeroExit ?? true,
              ...(copyOptions?.stdin !== undefined ? { stdin: copyOptions.stdin } : {}),
              timeoutMs: 15_000,
            })
            .pipe(
              Effect.map((result) => ({
                exitCode: Number(result.exitCode),
                stdout: result.stdout,
                stderr: result.stderr,
              })),
              Effect.catch(() => Effect.succeed({ exitCode: 128, stdout: "", stderr: "" })),
            ),
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("jj.worktree.include.copy-failed", {
            sourceRoot: layout.realWorkspaceRoot,
            worktreePath: targetPath,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    }

    return {
      worktree: {
        path: targetPath,
        refName,
      },
    };
  });

  const captureWorktreeRecoverySnapshot = Effect.fn(
    "JjVcsWorkflow.captureWorktreeRecoverySnapshot",
  )(function* (
    layout: JjWorkspaceLayout,
    targetLayout: JjWorkspaceLayout,
    branch: string | null,
    headSha: string | null,
    changedFileCount: number,
  ) {
    if (layout.realBackingGitDir === null) {
      return null;
    }
    const operation = "JjVcsWorkflow.captureWorktreeRecoverySnapshot";
    const tempIndex = NodePath.join(
      NodeOS.tmpdir(),
      `threadlines-jj-ws-snap-${process.pid}-${randomUUID()}`,
    );
    return yield* Effect.gen(function* () {
      const commitEnv: NodeJS.ProcessEnv = {
        GIT_AUTHOR_NAME: "Threadlines",
        GIT_AUTHOR_EMAIL: "threadlines@users.noreply.github.com",
        GIT_COMMITTER_NAME: "Threadlines",
        GIT_COMMITTER_EMAIL: "threadlines@users.noreply.github.com",
        GIT_INDEX_FILE: tempIndex,
      };
      const exactBytes = yield* makeExactBytes((args, options) =>
        runBackingGit(operation, targetLayout, args, options),
      );
      yield* runBackingGit(
        operation,
        targetLayout,
        ["add", "--all", "--", ".", ":!.jj", ":!.git"],
        { env: commitEnv, includeWorkTree: true, exactBytes, timeoutMs: 30_000 },
      );
      // Force-stage any jj-tracked files that match `.gitignore` so recovery
      // snapshots never lose edits to previously-tracked ignored files.
      const jjTracked = yield* runJj(
        `${operation}.listTracked`,
        targetLayout.realWorkspaceRoot,
        ["file", "list", "--ignore-working-copy"],
        { allowNonZeroExit: true, timeoutMs: 15_000, maxOutputBytes: 4 * 1024 * 1024 },
      );
      if (jjTracked.exitCode === 0 && !jjTracked.stdoutTruncated) {
        const existingTracked = jjTracked.stdout
          .split(/\r?\n/u)
          .map((line) => line.replaceAll("\\", "/"))
          .filter(
            (line) =>
              line.length > 0 &&
              !isProtectedMetadataPath(line) &&
              NodeFS.existsSync(NodePath.join(targetLayout.realWorkspaceRoot, line)),
          );
        if (existingTracked.length > 0) {
          yield* runBackingGit(
            operation,
            targetLayout,
            ["add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"],
            {
              stdin: `${existingTracked.join("\0")}\0`,
              env: commitEnv,
              includeWorkTree: true,
              exactBytes,
              timeoutMs: 30_000,
            },
          );
        }
      }
      const treeRes = yield* runBackingGit(operation, targetLayout, ["write-tree"], {
        env: commitEnv,
        includeWorkTree: true,
      });
      const workingTreeSha = treeRes.stdout.trim();
      if (!isValidCommitSha(workingTreeSha)) {
        return null;
      }
      const id = randomUUID().slice(0, 12);
      const capturedAt = new Date().toISOString();
      const refName = buildWorktreeSnapshotRefName({ branch, capturedAt, id });
      const message = buildWorktreeSnapshotCommitMessage({
        id,
        worktreePath: targetLayout.realWorkspaceRoot,
        branch,
        headSha: isValidCommitSha(headSha) ? headSha : null,
        workingTreeSha,
        indexTreeSha: null,
        indexCommitSha: null,
        hasWorkingTreeChanges: changedFileCount > 0,
        hasStagedChanges: false,
        changedFileCount,
        capturedAt,
        copyWorktreeInclude: false,
        exactBytes: true,
      });
      const commitRes = yield* runBackingGit(
        operation,
        targetLayout,
        ["commit-tree", workingTreeSha, "-m", message],
        { env: commitEnv },
      );
      const commitSha = commitRes.stdout.trim();
      if (!isValidCommitSha(commitSha)) {
        return null;
      }
      yield* runBackingGit(operation, targetLayout, ["update-ref", refName, commitSha]);
      return refName;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          try {
            NodeFS.rmSync(tempIndex, { force: true });
          } catch {
            // ignore cleanup failure
          }
        }),
      ),
    );
  });

  const removeWorktree: GitVcsDriverShape["removeWorktree"] = Effect.fn(
    "JjVcsWorkflow.removeWorktree",
  )(function* (input) {
    const operation = "JjVcsWorkflow.removeWorktree";
    const layout = yield* requireLayout(operation, input.cwd);

    // Strictly absent recorded secondary workspace: allow metadata-only forget
    // (never touching the filesystem) when lstat confirms ENOENT, the recorded
    // entry uniquely identifies a repository-owned non-main workspace, and it is
    // not the current workspace or any ancestor of the shared repo/git store.
    const resolvedTargetPath = NodePath.resolve(input.path);
    const targetLstatErrorCode = yield* Effect.sync(() => {
      try {
        NodeFS.lstatSync(resolvedTargetPath);
        return null;
      } catch (error) {
        return (error as NodeJS.ErrnoException | undefined)?.code ?? "UNKNOWN";
      }
    });
    if (targetLstatErrorCode === "ENOENT" && input.requireCleanIncludingIgnored !== true) {
      let canonicalMissingPath = resolvedTargetPath;
      try {
        canonicalMissingPath = NodePath.join(
          NodeFS.realpathSync.native(NodePath.dirname(resolvedTargetPath)),
          NodePath.basename(resolvedTargetPath),
        );
      } catch {
        // Parent may also be absent; keep resolvedTargetPath.
      }
      const recorded = readRecordedJjWorkspacesSync(layout.realJjRepoDir);
      const recordedMatches = Object.entries(recorded.workspaces).filter(([, entry]) => {
        const entryResolved = NodePath.resolve(entry.path);
        return (
          areFilesystemPathsEqual(entryResolved, resolvedTargetPath) ||
          areFilesystemPathsEqual(entryResolved, canonicalMissingPath)
        );
      });
      if (recordedMatches.length === 1) {
        const [matchedName, matchedEntry] = recordedMatches[0]!;
        const matchedPath = NodePath.resolve(matchedEntry.path);
        const protectsSharedStore =
          matchedName === "default" ||
          (layout.mainWorkspaceRoot !== null &&
            (areFilesystemPathsEqual(matchedPath, layout.mainWorkspaceRoot) ||
              isPathStrictlyWithin(matchedPath, layout.mainWorkspaceRoot))) ||
          areFilesystemPathsEqual(matchedPath, layout.realJjRepoDir) ||
          isPathStrictlyWithin(matchedPath, layout.realJjRepoDir) ||
          (layout.realBackingGitDir !== null &&
            (areFilesystemPathsEqual(matchedPath, layout.realBackingGitDir) ||
              isPathStrictlyWithin(matchedPath, layout.realBackingGitDir)));
        if (!protectsSharedStore) {
          const workspaces = yield* listWorkspacesInternal(layout.realWorkspaceRoot, layout);
          const listedEntry = workspaces.find((ws) => ws.name === matchedName) ?? null;
          const listedPathMatches =
            listedEntry?.path !== null &&
            listedEntry?.path !== undefined &&
            (areFilesystemPathsEqual(NodePath.resolve(listedEntry.path), resolvedTargetPath) ||
              areFilesystemPathsEqual(NodePath.resolve(listedEntry.path), canonicalMissingPath));
          if (
            listedEntry !== null &&
            listedEntry.missing &&
            listedPathMatches &&
            !listedEntry.isMain &&
            !listedEntry.isCurrent
          ) {
            if (input.beforeRemove !== undefined) {
              yield* input.beforeRemove();
            }
            const hostCwd = layout.mainWorkspaceRoot ?? layout.realWorkspaceRoot;
            const forgetMissing = yield* runJj(
              `${operation}.forgetMissing`,
              hostCwd,
              ["workspace", "forget", matchedName],
              { allowNonZeroExit: true, timeoutMs: 15_000 },
            );
            if (forgetMissing.exitCode !== 0) {
              return yield* new GitCommandError({
                operation,
                command: `jj workspace forget ${matchedName}`,
                cwd: input.cwd,
                detail: forgetMissing.stderr.trim() || "jj workspace forget failed.",
              });
            }
            forgetRecordedJjWorkspaceSync(layout.realJjRepoDir, matchedName);
            writeJjWorkspaceActiveBookmarkSync(layout.realJjRepoDir, matchedName, null);
            return;
          }
        }
      }
    }

    // Unconditionally block deleting the main workspace or any directory
    // containing `.jj/repo` or the shared backing Git store, even with `force`.
    const refusal = refusalReasonForRemovingJjWorkspaceSync(layout, input.path);
    if (refusal !== null) {
      return yield* new GitCommandError({
        operation,
        command: "jj workspace forget",
        cwd: input.cwd,
        detail: refusal,
      });
    }

    const targetLayout = yield* requireLayout(operation, input.path);
    const targetWorkspaceName = yield* resolveCurrentWorkspaceName(
      targetLayout.realWorkspaceRoot,
      targetLayout,
    );

    // Run ownership re-check BEFORE the final cleanliness & ancestry checks so
    // any file edit made while verifying threads/terminals is caught right
    // before `jj workspace forget` and recursive directory removal.
    if (input.beforeRemove !== undefined) {
      yield* input.beforeRemove();
    }

    // Inspect target workspace live from `targetLayout.realWorkspaceRoot` BEFORE forgetting.
    // Use strict diff & commit inspection so diff failures or conflicts never
    // appear clean before recursive deletion.
    const [targetLocal, strictTree, wcSnapshot] = yield* Effect.all([
      statusDetailsLocal(targetLayout.realWorkspaceRoot),
      readWorkingTreeStatusStrict(targetLayout.realWorkspaceRoot),
      readCommitSnapshot(targetLayout.realWorkspaceRoot, "@", true),
    ]);
    const hasWorkingTreeChanges =
      targetLocal.hasWorkingTreeChanges ||
      strictTree.files.length > 0 ||
      wcSnapshot === null ||
      wcSnapshot.hasConflict;
    if (hasWorkingTreeChanges && input.force !== true) {
      return yield* new GitCommandError({
        operation,
        command: `jj workspace forget ${targetWorkspaceName}`,
        cwd: input.cwd,
        detail: `Workspace "${targetLayout.realWorkspaceRoot}" has uncommitted changes. Pass force to remove it.`,
      });
    }

    if (input.requireCleanIncludingIgnored === true) {
      if (targetLocal.branch === null || hasWorkingTreeChanges) {
        return yield* new GitCommandError({
          operation,
          command: `jj workspace forget ${targetWorkspaceName}`,
          cwd: input.cwd,
          detail: "Workspace is dirty or has no active bookmark.",
        });
      }
      const cleanAll = yield* checkWorktreeCleanIncludingIgnored(
        targetLayout.realWorkspaceRoot,
        input.allowRebuildable === true,
      );
      if (!cleanAll) {
        return yield* new GitCommandError({
          operation,
          command: `jj workspace forget ${targetWorkspaceName}`,
          cwd: input.cwd,
          detail: "Workspace has uncommitted, untracked, or ignored files.",
        });
      }
      if (yield* Effect.promise(() => holdsMount(targetLayout.realWorkspaceRoot))) {
        return yield* new GitCommandError({
          operation,
          command: `jj workspace forget ${targetWorkspaceName}`,
          cwd: input.cwd,
          detail: "Another drive is mounted in the workspace.",
        });
      }
      // Verify ancestry against `trunk()` when available, or the local default
      // bookmark in local-only repositories where `trunk()` resolves to `root()`.
      const [remotes, bookmarks] = yield* Effect.all([
        listRemotesInternal(targetLayout.realWorkspaceRoot),
        listBookmarksInternal(targetLayout.realWorkspaceRoot, true),
      ]);
      const primaryRemote =
        remotes.find((r) => r.name === "origin")?.name ?? remotes[0]?.name ?? null;
      const defaultBookmarkName = yield* resolveDefaultBookmarkName(
        targetLayout.realWorkspaceRoot,
        bookmarks,
        primaryRemote,
      );
      const defaultBaseRev = yield* resolveDefaultBaseRevset(
        targetLayout.realWorkspaceRoot,
        defaultBookmarkName,
      );
      const unmerged = yield* countRevsetStrict(
        `${operation}.verifyShipped`,
        targetLayout.realWorkspaceRoot,
        `${defaultBaseRev}..(${jjLocalBookmarkRevset(targetLocal.branch)})`,
      );
      if (unmerged !== 0) {
        return yield* new GitCommandError({
          operation,
          command: `jj workspace forget ${targetWorkspaceName}`,
          cwd: input.cwd,
          detail: "Workspace bookmark has commits that are not on trunk.",
        });
      }
    }

    const needsSnapshot =
      input.saveSnapshot !== false && (hasWorkingTreeChanges || targetLocal.branch === null);
    // Without Git storage there is nowhere to save a snapshot, so the removal fails below.
    const canSave = !needsSnapshot || layout.realBackingGitDir !== null;
    if (input.beforeDelete !== undefined && canSave) {
      yield* input.beforeDelete();
    }

    if (needsSnapshot) {
      // Fail closed if recovery snapshot capture fails: never forget and delete
      // a dirty workspace when the caller asked to save a recovery snapshot.
      const snapshotRef = yield* captureWorktreeRecoverySnapshot(
        layout,
        targetLayout,
        targetLocal.branch,
        targetLocal.headSha,
        strictTree.files.length,
      );
      if (snapshotRef === null) {
        return yield* new GitCommandError({
          operation,
          command: "git update-ref",
          cwd: input.cwd,
          detail: "Could not save a recovery snapshot before removing the dirty Jujutsu workspace.",
        });
      }
    }

    // Run `jj workspace forget` from main (or current non-target) workspace.
    const hostCwd =
      layout.mainWorkspaceRoot ??
      (areFilesystemPathsEqual(layout.realWorkspaceRoot, targetLayout.realWorkspaceRoot)
        ? NodePath.dirname(layout.realWorkspaceRoot)
        : layout.realWorkspaceRoot);
    const forgetResult = yield* runJj(
      operation,
      hostCwd,
      ["workspace", "forget", targetWorkspaceName],
      { allowNonZeroExit: true, timeoutMs: 15_000 },
    );
    if (forgetResult.exitCode !== 0) {
      return yield* new GitCommandError({
        operation,
        command: `jj workspace forget ${targetWorkspaceName}`,
        cwd: input.cwd,
        detail: forgetResult.stderr.trim() || "jj workspace forget failed.",
      });
    }

    forgetRecordedJjWorkspaceSync(layout.realJjRepoDir, targetWorkspaceName);
    writeJjWorkspaceActiveBookmarkSync(layout.realJjRepoDir, targetWorkspaceName, null);

    yield* Effect.tryPromise({
      try: () => PlainFs.rm(targetLayout.realWorkspaceRoot, { recursive: true, force: true }),
      catch: (error) =>
        mapVcsErrorToGitCommandError(operation, "rm", targetLayout.realWorkspaceRoot, error),
    });

    // Honor `deleteBranchName` only when target was on that exact non-default
    // bookmark, no other workspace holds it, and it has no unmerged work.
    const deleteBranchName = input.deleteBranchName?.trim();
    if (
      deleteBranchName &&
      targetLocal.branch === deleteBranchName &&
      !targetLocal.isDefaultBranch
    ) {
      const remainingWorktrees = yield* listWorktrees({ cwd: hostCwd }).pipe(
        Effect.orElseSucceed(() => []),
      );
      const checkedOutElsewhere = remainingWorktrees.some((wt) => wt.branch === deleteBranchName);
      if (!checkedOutElsewhere) {
        yield* safeDeleteLocalBookmark(
          `${operation}.deleteBranch`,
          hostCwd,
          layout,
          deleteBranchName,
        ).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              updateJjWorkspaceActiveBookmarkHintsSync(
                layout.realJjRepoDir,
                deleteBranchName,
                null,
              );
            }),
          ),
          Effect.ignore,
        );
      }
    }
  });

  const readWorktreeSnapshots = Effect.fn("JjVcsWorkflow.readWorktreeSnapshots")(function* (
    cwd: string,
  ): Effect.fn.Return<ReadonlyArray<ParsedWorktreeSnapshot>, GitCommandError> {
    const layout = yield* resolveJjWorkspaceLayout(cwd);
    if (!layout?.realBackingGitDir) {
      return [];
    }
    const format =
      "%(refname)%00%(objectname)%00%(tree)%00%(committerdate:iso-strict)%00%(contents)%1e";
    const listed = yield* runBackingGit(
      "JjVcsWorkflow.listWorktreeSnapshots",
      layout,
      ["for-each-ref", `--format=${format}`, WORKTREE_SNAPSHOT_REF_PREFIX],
      { allowNonZeroExit: true, maxOutputBytes: 2 * 1024 * 1024 },
    );
    if (listed.exitCode !== 0) {
      return [];
    }
    const snapshots: ParsedWorktreeSnapshot[] = [];
    // What follows the last separator is one that the output limit cut off, if any.
    for (const record of listed.stdout.split("\x1e").slice(0, -1)) {
      const trimmed = record.replace(/^\r?\n+/u, "");
      if (trimmed.length === 0) continue;
      const parts = trimmed.split("\0");
      const [refName, commitSha, treeSha, committerIsoDate, contents] = parts;
      if (!refName || !commitSha || contents === undefined) continue;
      const parsed = parseWorktreeSnapshotCommit({
        refName,
        commitSha,
        treeSha: treeSha ?? null,
        committerIsoDate: committerIsoDate ?? null,
        contents,
      });
      if (parsed) {
        snapshots.push(parsed);
      }
    }
    return snapshots;
  });

  const listWorktreeSnapshots: GitVcsDriverShape["listWorktreeSnapshots"] = Effect.fn(
    "JjVcsWorkflow.listWorktreeSnapshots",
  )(function* (input): Effect.fn.Return<VcsListWorktreeSnapshotsResult, GitCommandError> {
    const snapshots = yield* readWorktreeSnapshots(input.cwd);
    return { snapshots: snapshots.map(toPublicWorktreeSnapshot) };
  });

  const deleteWorktreeSnapshot: GitVcsDriverShape["deleteWorktreeSnapshot"] = Effect.fn(
    "JjVcsWorkflow.deleteWorktreeSnapshot",
  )(function* (input) {
    const operation = "JjVcsWorkflow.deleteWorktreeSnapshot";
    if (!isWorktreeSnapshotRefName(input.refName)) {
      return yield* new GitCommandError({
        operation,
        command: "git update-ref -d",
        cwd: input.cwd,
        detail: `Invalid worktree snapshot ref: ${input.refName}`,
      });
    }
    const layout = yield* requireLayout(operation, input.cwd);
    yield* runBackingGit(operation, layout, ["update-ref", "-d", input.refName]);
  });

  /**
   * The bookmark a restored workspace works on, as in a Git checkout: its own if
   * that is still where the workspace left it and no other workspace is on it.
   * Otherwise a new one, so the restored work never lands on top of newer commits.
   * Null when the workspace had none.
   */
  const resolveRestoreBookmark = Effect.fn("JjVcsWorkflow.resolveRestoreBookmark")(function* (
    layout: JjWorkspaceLayout,
    snapshot: ParsedWorktreeSnapshot,
    input: Parameters<GitVcsDriverShape["restoreWorktreeSnapshot"]>[0],
  ): Effect.fn.Return<{ readonly name: string; readonly exists: boolean } | null, GitCommandError> {
    const requested = input.branch?.trim() || null;
    const name = requested ?? snapshot.branch;
    if (name === null) {
      return null;
    }
    const bookmarks = yield* listBookmarksInternal(layout.realWorkspaceRoot, true);
    const local = bookmarks.filter((entry) => entry.remote === null && entry.present);
    const existing = local.find((entry) => entry.name === name);
    if (existing === undefined) {
      return { name, exists: false };
    }
    // Only what a workspace recorded counts. One without a record shows any bookmark
    // on its commit, and the main one often shares that with a new thread.
    const isInUse = [...readJjActiveBookmarksSync(layout.realJjRepoDir).values()].includes(name);
    if (!existing.conflict && existing.commitId === snapshot.headSha && !isInUse) {
      return { name, exists: true };
    }
    if (requested !== null) {
      return yield* new GitCommandError({
        operation: "JjVcsWorkflow.restoreWorktreeSnapshot",
        command: "jj workspace add",
        cwd: input.cwd,
        detail: `Bookmark '${name}' already exists on another commit or workspace.`,
      });
    }
    const branchPrefix = yield* Option.match(serverSettings, {
      onNone: () => Effect.succeed(undefined),
      onSome: (service) =>
        service.getSettings.pipe(
          Effect.map(
            (settings) =>
              resolveEffectiveSourceControlSettings(settings, input.projectId).branchPrefix,
          ),
          Effect.catch(() => Effect.succeed(undefined)),
        ),
    });
    return {
      name: resolveAutoFeatureBranchName(
        local.map((entry) => entry.name),
        `${name}-restored`,
        branchPrefix,
      ),
      exists: false,
    };
  });

  const restoreWorktreeSnapshot: GitVcsDriverShape["restoreWorktreeSnapshot"] = Effect.fn(
    "JjVcsWorkflow.restoreWorktreeSnapshot",
  )(function* (input): Effect.fn.Return<VcsRestoreWorktreeSnapshotResult, GitCommandError> {
    const operation = "JjVcsWorkflow.restoreWorktreeSnapshot";
    if (!isWorktreeSnapshotRefName(input.refName)) {
      return yield* new GitCommandError({
        operation,
        command: "jj workspace add",
        cwd: input.cwd,
        detail: `Invalid worktree snapshot ref: ${input.refName}`,
      });
    }
    const layout = yield* requireLayout(operation, input.cwd);
    const snapshots = yield* readWorktreeSnapshots(input.cwd);
    const snapshot = snapshots.find((s) => s.refName === input.refName);
    if (!snapshot) {
      return yield* new GitCommandError({
        operation,
        command: "git for-each-ref",
        cwd: input.cwd,
        detail: `Recovery snapshot "${input.refName}" was not found.`,
      });
    }
    const bookmark = yield* resolveRestoreBookmark(layout, snapshot, input);
    const created = yield* createWorktree({
      cwd: input.cwd,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      // The bookmark can move meanwhile, and the files belong on this commit.
      refName: snapshot.headSha ?? "root()",
      ...(bookmark && !bookmark.exists ? { newRefName: bookmark.name } : {}),
      path: input.path ?? null,
    });

    const targetLayout = yield* requireLayout(operation, created.worktree.path);
    if (bookmark?.exists) {
      writeJjWorkspaceActiveBookmarkSync(
        layout.realJjRepoDir,
        yield* resolveCurrentWorkspaceName(targetLayout.realWorkspaceRoot, targetLayout),
        bookmark.name,
      );
    }
    const tempIndex = NodePath.join(
      NodeOS.tmpdir(),
      `threadlines-jj-ws-restore-${process.pid}-${randomUUID()}`,
    );
    yield* Effect.gen(function* () {
      const env = { GIT_INDEX_FILE: tempIndex };
      // Only Git's own conversions put the files of an older snapshot back.
      const exactBytes = snapshot.exactBytes
        ? yield* makeExactBytes((args, options) =>
            runBackingGit(operation, targetLayout, args, options),
          )
        : undefined;
      yield* runBackingGit(operation, targetLayout, ["read-tree", snapshot.commitSha], {
        env,
        includeWorkTree: true,
      });
      yield* runBackingGit(operation, targetLayout, ["checkout-index", "-a", "-f"], {
        env,
        includeWorkTree: true,
        exactBytes,
        timeoutMs: 30_000,
      });
      // Remove any files from the base workspace that had been deleted before
      // snapshot capture so restoring does not resurrect deleted files.
      const snapshotFilesRes = yield* runBackingGit(operation, targetLayout, ["ls-files", "-z"], {
        env,
        includeWorkTree: true,
        maxOutputBytes: 4 * 1024 * 1024,
      });
      const snapshotPaths = new Set(
        snapshotFilesRes.stdout.split("\0").filter((entry) => entry.length > 0),
      );
      const workspaceFilesRes = yield* runJj(
        `${operation}.listWorkspaceFiles`,
        targetLayout.realWorkspaceRoot,
        ["file", "list", "--ignore-working-copy"],
        { allowNonZeroExit: true, timeoutMs: 15_000, maxOutputBytes: 4 * 1024 * 1024 },
      );
      if (workspaceFilesRes.exitCode === 0 && !workspaceFilesRes.stdoutTruncated) {
        for (const rawRel of workspaceFilesRes.stdout.split(/\r?\n/u)) {
          const rel = rawRel.replaceAll("\\", "/");
          if (rel.length === 0 || isProtectedMetadataPath(rel) || snapshotPaths.has(rel)) {
            continue;
          }
          const absolutePath = NodePath.resolve(targetLayout.realWorkspaceRoot, rel);
          if (!isPathStrictlyWithin(targetLayout.realWorkspaceRoot, absolutePath)) {
            continue;
          }
          yield* fileSystem.remove(absolutePath, { force: true }).pipe(Effect.ignore);
        }
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          try {
            NodeFS.rmSync(tempIndex, { force: true });
          } catch {
            // ignore cleanup
          }
        }),
      ),
    );
    yield* runJj(`${operation}.snapshot`, targetLayout.realWorkspaceRoot, ["status"], {
      allowNonZeroExit: true,
      timeoutMs: 10_000,
    }).pipe(Effect.ignore);

    let snapshotDeleted = false;
    if (input.deleteSnapshot !== false) {
      yield* deleteWorktreeSnapshot({ cwd: input.cwd, refName: input.refName }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            snapshotDeleted = true;
          }),
        ),
        Effect.ignore,
      );
    }

    return {
      worktree: {
        path: created.worktree.path,
        refName: bookmark?.name ?? created.worktree.refName,
      },
      restoredChanges: snapshot.hasWorkingTreeChanges,
      snapshotDeleted,
    };
  });

  const resolveFreshWorktreeBase: GitVcsDriverShape["resolveFreshWorktreeBase"] = Effect.fn(
    "JjVcsWorkflow.resolveFreshWorktreeBase",
  )(function* (input): Effect.fn.Return<GitWorktreeBaseRef, GitCommandError> {
    const layout = yield* requireLayout("JjVcsWorkflow.resolveFreshWorktreeBase", input.cwd);
    const remotes = yield* listRemotesInternal(layout.realWorkspaceRoot);
    const primaryRemote =
      remotes.find((r) => r.name === "origin")?.name ?? remotes[0]?.name ?? null;
    if (primaryRemote) {
      yield* runJj(
        "JjVcsWorkflow.resolveFreshWorktreeBase.fetch",
        layout.realWorkspaceRoot,
        ["git", "fetch", "--remote", primaryRemote, "--branch", input.branch],
        { allowNonZeroExit: true, timeoutMs: 15_000 },
      ).pipe(Effect.ignore);
      const bookmarks = yield* listBookmarksInternal(layout.realWorkspaceRoot, true);
      const hasLocal = bookmarks.some(
        (b) => b.remote === null && b.present && b.name === input.branch,
      );
      const hasRemote = bookmarks.some(
        (b) => b.remote === primaryRemote && b.present && b.name === input.branch,
      );
      if (hasRemote && hasLocal) {
        const localRev = jjLocalBookmarkRevset(input.branch);
        const remoteRev = jjRemoteBookmarkRevset(input.branch, primaryRemote);
        const [ahead, behind] = yield* Effect.all([
          countRevset(layout.realWorkspaceRoot, `(${remoteRev})..(${localRev})`),
          countRevset(layout.realWorkspaceRoot, `(${localRev})..(${remoteRev})`),
        ]);
        if (behind > 0 && ahead === 0) {
          return { refName: `${primaryRemote}/${input.branch}`, isRemote: true };
        }
      } else if (hasRemote && !hasLocal) {
        return { refName: `${primaryRemote}/${input.branch}`, isRemote: true };
      }
    }
    return { refName: input.branch, isRemote: false };
  });

  const resolveCommitSha: NonNullable<GitVcsDriverShape["resolveCommitSha"]> = Effect.fn(
    "JjVcsWorkflow.resolveCommitSha",
  )(function* (input) {
    const layout = yield* resolveJjWorkspaceLayout(input.cwd);
    if (!layout) return null;
    const remotes = yield* listRemotesInternal(layout.realWorkspaceRoot);
    const rev = toJjRevset(
      input.ref,
      remotes.map((r) => r.name),
    );
    const snapshot = yield* readCommitSnapshot(layout.realWorkspaceRoot, rev, true);
    if (!snapshot || snapshot.commitId === JJ_ROOT_COMMIT_ID) return null;
    return snapshot.commitId;
  });

  const resolveFreshWorktreeBaseCommit: NonNullable<
    GitVcsDriverShape["resolveFreshWorktreeBaseCommit"]
  > = Effect.fn("JjVcsWorkflow.resolveFreshWorktreeBaseCommit")(function* (input): Effect.fn.Return<
    GitWorktreeBaseCommitRef,
    GitCommandError
  > {
    const base = yield* resolveFreshWorktreeBase(input);
    const commitSha = yield* resolveCommitSha({ cwd: input.cwd, ref: base.refName });
    return { ...base, commitSha };
  });

  const unsupportedGitOnly = (operation: string, cwd: string, detail: string) =>
    Effect.fail(
      new GitCommandError({
        operation,
        command: "jj",
        cwd,
        detail,
      }),
    );

  return JjVcsWorkflow.of({
    execute: (input) =>
      runJj(input.operation, input.cwd, input.args, {
        ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
        ...(input.env !== undefined ? { env: input.env } : {}),
        ...(input.allowNonZeroExit !== undefined
          ? { allowNonZeroExit: input.allowNonZeroExit }
          : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
        ...(input.appendTruncationMarker !== undefined
          ? { appendTruncationMarker: input.appendTruncationMarker }
          : {}),
      }),
    status,
    statusDetails,
    statusDetailsLocal,
    statusDetailsRemote,
    resolveBaseBranchName,
    prepareCommitContext: readCommitContext,
    previewCommitContext: readCommitContext,
    commit,
    pushCurrentBranch,
    isPushTargetingDefaultBranch,
    inspectForcePush,
    readRangeContext,
    readConfigValue: (cwd, key) =>
      readConfigSnapshotInternal(cwd).pipe(Effect.map((snapshot) => snapshot.get(key))),
    readConfigSnapshot: readConfigSnapshotInternal,
    listRefs,
    branchExists,
    listWorktrees,
    findWorktreeByBranch,
    listWorktreeStatuses,
    commitGraph,
    commitDetails,
    workingTreeDiff,
    discardChanges,
    stageChanges: (input) =>
      unsupportedGitOnly(
        "JjVcsWorkflow.stageChanges",
        input.cwd,
        "Jujutsu automatically tracks working-copy edits and has no staging area.",
      ),
    unstageChanges: (input) =>
      unsupportedGitOnly(
        "JjVcsWorkflow.unstageChanges",
        input.cwd,
        "Jujutsu automatically tracks working-copy edits and has no staging area.",
      ),
    pullCurrentBranch,
    listStashes: () => Effect.succeed({ stashes: [] }),
    createStash: (input) =>
      unsupportedGitOnly(
        "JjVcsWorkflow.createStash",
        input.cwd,
        "Jujutsu has no stash; use `jj new` to start a clean change while keeping your current commit.",
      ),
    applyStash: (input) =>
      unsupportedGitOnly(
        "JjVcsWorkflow.applyStash",
        input.cwd,
        "Jujutsu does not use Git stashes.",
      ),
    dropStash: (input) =>
      unsupportedGitOnly("JjVcsWorkflow.dropStash", input.cwd, "Jujutsu does not use Git stashes."),
    createWorktree,
    resolveFreshWorktreeBase,
    resolveFreshWorktreeBaseCommit,
    resolveCommitSha,
    prefetchWorktreeBase: (input) =>
      resolveJjWorkspaceLayout(input.cwd).pipe(
        Effect.flatMap((layout) =>
          layout
            ? runJj(
                "JjVcsWorkflow.prefetchWorktreeBase",
                layout.realWorkspaceRoot,
                ["git", "fetch", "--branch", input.branch],
                { allowNonZeroExit: true, timeoutMs: 15_000 },
              ).pipe(Effect.asVoid)
            : Effect.void,
        ),
        Effect.ignore,
      ),
    fetchPullRequestBranch: Effect.fn("JjVcsWorkflow.fetchPullRequestBranch")(function* (input) {
      const layout = yield* requireLayout("JjVcsWorkflow.fetchPullRequestBranch", input.cwd);
      const remoteName =
        input.remoteName ?? (yield* resolvePrimaryRemoteNameInternal(layout.realWorkspaceRoot));
      // Fetch `refs/pull/<n>/head` via backing git store then import into jj.
      yield* runBackingGit(
        "JjVcsWorkflow.fetchPullRequestBranch",
        layout,
        ["fetch", remoteName, `refs/pull/${input.prNumber}/head:refs/heads/${input.branch}`],
        { timeoutMs: 60_000 },
      );
      yield* runJj(
        "JjVcsWorkflow.fetchPullRequestBranch.import",
        layout.realWorkspaceRoot,
        ["git", "import"],
        { allowNonZeroExit: true, timeoutMs: 15_000 },
      );
    }),
    ensureRemote: Effect.fn("JjVcsWorkflow.ensureRemote")(function* (input) {
      const layout = yield* requireLayout("JjVcsWorkflow.ensureRemote", input.cwd);
      const remotes = yield* listRemotesInternal(layout.realWorkspaceRoot);
      const existingByUrl = remotes.find((r) => r.url === input.url);
      if (existingByUrl) return existingByUrl.name;
      const existingByName = remotes.find((r) => r.name === input.preferredName);
      const remoteName = existingByName
        ? `${input.preferredName}-${randomUUID().slice(0, 6)}`
        : input.preferredName;
      yield* runJj(
        "JjVcsWorkflow.ensureRemote",
        layout.realWorkspaceRoot,
        ["git", "remote", "add", remoteName, input.url],
        { timeoutMs: 15_000 },
      );
      return remoteName;
    }),
    resolvePrimaryRemoteName: resolvePrimaryRemoteNameInternal,
    fetchRemoteBranch: Effect.fn("JjVcsWorkflow.fetchRemoteBranch")(function* (input) {
      const layout = yield* requireLayout("JjVcsWorkflow.fetchRemoteBranch", input.cwd);
      yield* runJj(
        "JjVcsWorkflow.fetchRemoteBranch",
        layout.realWorkspaceRoot,
        ["git", "fetch", "--remote", input.remoteName, "--branch", input.remoteBranch],
        { timeoutMs: 60_000 },
      );
      const remoteRev = jjRemoteBookmarkRevset(input.remoteBranch, input.remoteName);
      yield* runJj(
        "JjVcsWorkflow.fetchRemoteBranch.setLocal",
        layout.realWorkspaceRoot,
        ["bookmark", "set", input.localBranch, "-r", remoteRev],
        { allowNonZeroExit: true, timeoutMs: 15_000 },
      );
    }),
    fetchRemoteTrackingBranch: Effect.fn("JjVcsWorkflow.fetchRemoteTrackingBranch")(
      function* (input) {
        const layout = yield* requireLayout("JjVcsWorkflow.fetchRemoteTrackingBranch", input.cwd);
        yield* runJj(
          "JjVcsWorkflow.fetchRemoteTrackingBranch",
          layout.realWorkspaceRoot,
          ["git", "fetch", "--remote", input.remoteName, "--branch", input.remoteBranch],
          { timeoutMs: 60_000 },
        );
      },
    ),
    setBranchUpstream: Effect.fn("JjVcsWorkflow.setBranchUpstream")(function* (input) {
      const layout = yield* requireLayout("JjVcsWorkflow.setBranchUpstream", input.cwd);
      const modern = yield* runJj(
        "JjVcsWorkflow.setBranchUpstream",
        layout.realWorkspaceRoot,
        ["bookmark", "track", input.branch, `--remote=${input.remoteName}`],
        { allowNonZeroExit: true, timeoutMs: 15_000 },
      );
      if (modern.exitCode !== 0) {
        yield* runJj(
          "JjVcsWorkflow.setBranchUpstream.legacy",
          layout.realWorkspaceRoot,
          ["bookmark", "track", `${input.branch}@${input.remoteName}`],
          { allowNonZeroExit: true, timeoutMs: 15_000 },
        );
      }
    }),
    removeWorktree,
    isWorktreeCleanIncludingIgnored,
    listWorktreeSnapshots,
    restoreWorktreeSnapshot,
    deleteWorktreeSnapshot,
    handoffCheckout: (input) =>
      unsupportedGitOnly(
        "JjVcsWorkflow.handoffCheckout",
        input.cwd,
        "Workspace handoff is not yet supported for Jujutsu workspaces.",
      ),
    renameBranch,
    createRef,
    createBookmarkAtRevision,
    pushBookmark,
    createTag,
    deleteBranch,
    switchRef,
    mergeRef,
    initRepo: (input) =>
      runJj("JjVcsWorkflow.initRepo", input.cwd, ["git", "init", "--colocate"], {
        timeoutMs: 15_000,
      }).pipe(Effect.asVoid),
    listLocalBranchNames,
  });
});

export const layer = Layer.effect(JjVcsWorkflow, make());
