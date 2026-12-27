// @effect-diagnostics nodeBuiltinImport:off
import { randomUUID } from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import {
  type CheckpointRef,
  type VcsDriverCapabilities,
  type VcsError,
  VcsProcessExitError,
  VcsRepositoryDetectionError,
  VcsUnsupportedOperationError,
} from "@threadlines/contracts";
import { writeFileStringAtomically } from "../atomicWrite.ts";
import { withoutChangesOutside } from "./checkpointAsOf.ts";
import { mergeRegionEditsIntoCurrent, parseUnifiedDiffRegions } from "./LineRegionMerge.ts";
import {
  isPathStrictlyWithin,
  type JjWorkspaceLayout,
  resolveJjCheckpointCheckoutId,
  resolveJjWorkspaceLayout,
} from "./jjLayout.ts";
import {
  JJ_COMMIT_SNAPSHOT_TEMPLATE,
  JJ_ROOT_COMMIT_ID,
  JJ_WORKSPACE_LIST_TEMPLATE_UNIVERSAL,
  JJ_WORKSPACE_LIST_TEMPLATE_WITH_ROOT,
  jjLiteralFilePattern,
  parseJjCommitSnapshots,
  parseJjRemoteList,
  parseJjWorkspaceList,
  parseJjWorkspaceListPlain,
} from "./jjParsers.ts";
import {
  checkpointRenameArgs,
  lookAtWorktreePaths,
  parseCheckpointRenames,
  removeRevertedFile,
} from "./revertedFiles.ts";
import * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

const WORKSPACE_FILES_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const GIT_CHECK_IGNORE_MAX_STDIN_BYTES = 256 * 1024;
// Windows caps CreateProcessW command lines at 32,767 characters; stay well
// under that ceiling (accounting for `root-file:"..."` wrapper overhead).
const GIT_PATH_ARGS_MAX_BYTES = process.platform === "win32" ? 16 * 1024 : 256 * 1024;
const CHECKPOINT_DIFF_MAX_OUTPUT_BYTES = 10_000_000;
const CHECKPOINT_DIFF_PATHSPEC_MAX_BYTES = 16 * 1024;
const CHECKPOINT_ENTRIES_MAX_OUTPUT_BYTES = 16_000_000;

const JJ_GLOBAL_FLAGS = ["--color=never", "--no-pager"] as const;

const REF_LOCK_RETRY_DELAYS = [
  Duration.millis(100),
  Duration.millis(200),
  Duration.millis(400),
  Duration.millis(600),
  Duration.millis(800),
] as const;

const nowFreshness = Effect.fn("JjVcsDriver.nowFreshness")(function* () {
  const now = yield* DateTime.now;
  return {
    source: "live-local" as const,
    observedAt: now,
    expiresAt: Option.none<DateTime.Utc>(),
  };
});

function splitNullSeparatedPaths(stdout: string, truncated: boolean): ReadonlyArray<string> {
  if (stdout.length === 0) {
    return [];
  }
  const normalized = truncated ? stdout.slice(0, Math.max(0, stdout.lastIndexOf("\0"))) : stdout;
  if (normalized.length === 0) {
    return [];
  }
  // Never `.trim()` NUL-delimited paths: filenames may intentionally start or
  // end with spaces, and trimming could alias an extra file onto a real path.
  return normalized.split("\0").filter((entry) => entry.length > 0);
}

function isProtectedMetadataPath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/").replace(/^\/+/u, "");
  const segments = normalized.split("/");
  return segments.some((segment) => {
    const lower = segment.toLowerCase();
    return lower === ".jj" || lower === ".git";
  });
}

function literalPathspec(relativePath: string): string {
  return `:(literal)${relativePath}`;
}

function isInsideToplevel(toplevel: string, absolutePath: string): boolean {
  return isPathStrictlyWithin(toplevel, absolutePath);
}

function chunkPathsByByteBudget(
  paths: ReadonlyArray<string>,
  maxBytes: number,
): ReadonlyArray<ReadonlyArray<string>> {
  const chunks: Array<Array<string>> = [];
  let current: Array<string> = [];
  let currentBytes = 0;

  for (const item of paths) {
    const itemBytes = Buffer.byteLength(item, "utf8") + 12;
    if (current.length > 0 && currentBytes + itemBytes > maxBytes) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += itemBytes;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function parseDiffTreeEntries(stdout: string): ReadonlyArray<VcsDriver.VcsCheckpointEntry> {
  if (stdout.length === 0) {
    return [];
  }
  const tokens = stdout.split("\0");
  const entries: Array<VcsDriver.VcsCheckpointEntry> = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const header = tokens[i];
    const filePath = tokens[i + 1];
    if (!header || !filePath) continue;
    const trimmedHeader = header.startsWith(":") ? header.slice(1) : header;
    const parts = trimmedHeader.split(" ");
    if (parts.length < 5) continue;
    const fromMode = parts[0] ?? "000000";
    const toMode = parts[1] ?? "000000";
    const fromOidRaw = parts[2] ?? "";
    const toOidRaw = parts[3] ?? "";
    const isRegularOrMissing = (mode: string) =>
      mode === "000000" || mode === "100644" || mode === "100755";
    entries.push({
      path: filePath,
      fromOid: /^0+$/u.test(fromOidRaw) || fromOidRaw.length === 0 ? null : fromOidRaw,
      toOid: /^0+$/u.test(toOidRaw) || toOidRaw.length === 0 ? null : toOidRaw,
      hasUnsupportedMode: !isRegularOrMissing(fromMode) || !isRegularOrMissing(toMode),
      fromMode,
      toMode,
    });
  }
  return entries;
}

function parseNumstatEntries(stdout: string): ReadonlyArray<VcsDriver.VcsCheckpointFileStat> {
  if (stdout.length === 0) {
    return [];
  }
  const tokens = stdout.split("\0");
  const stats: Array<VcsDriver.VcsCheckpointFileStat> = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const firstTab = token.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = token.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;
    const addedRaw = token.slice(0, firstTab);
    const deletedRaw = token.slice(firstTab + 1, secondTab);
    const pathPart = token.slice(secondTab + 1);
    const additions = addedRaw === "-" ? 0 : Number.parseInt(addedRaw, 10) || 0;
    const deletions = deletedRaw === "-" ? 0 : Number.parseInt(deletedRaw, 10) || 0;

    if (pathPart.length === 0) {
      // Rename entry under `-z`: empty path followed by oldPath\0newPath\0.
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 2;
      if (newPath) {
        stats.push({
          path: newPath,
          ...(oldPath ? { previousPath: oldPath } : {}),
          additions,
          deletions,
        });
      }
      continue;
    }
    stats.push({ path: pathPart, additions, deletions });
  }
  return stats;
}

interface ParsedJjCheckpointMetadata {
  readonly head: string | null;
  readonly checkout: string | null;
  readonly jjConflict: boolean;
  readonly jjCommitId: string | null;
}

function formatJjCheckpointMessage(input: {
  readonly checkpointRef: CheckpointRef;
  readonly headCommit: string | null;
  readonly checkoutId: string;
  readonly jjConflict: boolean;
  readonly jjCommitId: string | null;
}): string {
  const lines = [`Threadlines checkpoint: ${input.checkpointRef}`];
  const trailers: string[] = [];
  if (input.headCommit !== null) {
    trailers.push(`threadlines-head: ${input.headCommit}`);
  }
  trailers.push(`threadlines-checkout: ${input.checkoutId}`);
  if (input.jjConflict) {
    trailers.push("threadlines-jj-conflict: true");
    if (input.jjCommitId !== null) {
      trailers.push(`threadlines-jj-commit: ${input.jjCommitId}`);
    }
  }
  if (trailers.length > 0) {
    lines.push("", ...trailers);
  }
  return lines.join("\n");
}

function parseJjCheckpointMetadata(body: string): ParsedJjCheckpointMetadata {
  let head: string | null = null;
  let checkout: string | null = null;
  let jjConflict = false;
  let jjCommitId: string | null = null;
  for (const rawLine of body.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.startsWith("threadlines-head:")) {
      const value = line.slice("threadlines-head:".length).trim();
      if (value.length > 0) head = value;
    } else if (line.startsWith("threadlines-checkout:")) {
      const value = line.slice("threadlines-checkout:".length).trim();
      if (value.length > 0) checkout = value;
    } else if (line.startsWith("threadlines-jj-conflict:")) {
      jjConflict = line.slice("threadlines-jj-conflict:".length).trim() === "true";
    } else if (line.startsWith("threadlines-jj-commit:")) {
      const value = line.slice("threadlines-jj-commit:".length).trim();
      if (value.length > 0) jjCommitId = value;
    }
  }
  return { head, checkout, jjConflict, jjCommitId };
}

function isTransientRefLockError(error: VcsError): boolean {
  if (error._tag !== "VcsProcessExitError") {
    return false;
  }
  const detail = error.detail.toLowerCase();
  const mentionsLock =
    detail.includes("cannot lock ref") ||
    detail.includes("packed-refs.lock") ||
    detail.includes(".lock");
  const isContention =
    detail.includes("file exists") ||
    detail.includes("permission denied") ||
    detail.includes("resource temporarily unavailable");
  return mentionsLock && isContention;
}

function isRefAlreadyExistsError(error: VcsError): boolean {
  return (
    error._tag === "VcsProcessExitError" &&
    error.detail.toLowerCase().includes("reference already exists")
  );
}

export const jjCommand = (
  vcsProcess: VcsProcess.VcsProcessShape,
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
    readonly stdoutEncoding?: "utf8" | "base64";
    readonly command?: string;
  },
) =>
  vcsProcess.run({
    operation,
    command: options?.command ?? "jj",
    args: [...JJ_GLOBAL_FLAGS, ...args],
    cwd,
    ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
    ...(options?.env !== undefined ? { env: options.env } : {}),
    ...(options?.allowNonZeroExit !== undefined
      ? { allowNonZeroExit: options.allowNonZeroExit }
      : {}),
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options?.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
    ...(options?.appendTruncationMarker !== undefined
      ? { appendTruncationMarker: options.appendTruncationMarker }
      : {}),
    ...(options?.stdoutEncoding !== undefined ? { stdoutEncoding: options.stdoutEncoding } : {}),
  });

export const makeVcsDriverShape = Effect.fn("makeJjVcsDriverShape")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsProcess = yield* VcsProcess.VcsProcess;

  const capabilities: VcsDriverCapabilities = {
    kind: "jj",
    supportsWorktrees: true,
    supportsBookmarks: true,
    supportsAtomicSnapshot: true,
    supportsPushDefaultRemote: true,
    ignoreClassifier: "git-compatible-fallback",
  };

  const execute: VcsDriver.VcsDriverShape["execute"] = (input) =>
    jjCommand(vcsProcess, input.operation, input.cwd, input.args, {
      ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.allowNonZeroExit !== undefined ? { allowNonZeroExit: input.allowNonZeroExit } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
      ...(input.appendTruncationMarker !== undefined
        ? { appendTruncationMarker: input.appendTruncationMarker }
        : {}),
      ...(input.stdoutEncoding !== undefined ? { stdoutEncoding: input.stdoutEncoding } : {}),
    });

  const backingGitCommand = (
    operation: string,
    layout: JjWorkspaceLayout,
    args: ReadonlyArray<string>,
    options?: {
      readonly stdin?: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly allowNonZeroExit?: boolean;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
      readonly appendTruncationMarker?: boolean;
      readonly stdoutEncoding?: "utf8" | "base64";
      readonly includeWorkTree?: boolean;
    },
  ): Effect.Effect<VcsProcess.VcsProcessOutput, VcsError> => {
    if (layout.realBackingGitDir === null) {
      return Effect.fail(
        new VcsUnsupportedOperationError({
          operation,
          kind: "jj",
          detail: "This Jujutsu repository does not have a Git backing store.",
        }),
      );
    }
    const gitEnv: NodeJS.ProcessEnv = {
      LC_ALL: "C",
      LANGUAGE: "C",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      ...options?.env,
      GIT_DIR: layout.realBackingGitDir,
      ...(options?.includeWorkTree === true ? { GIT_WORK_TREE: layout.realWorkspaceRoot } : {}),
    };
    return vcsProcess.run({
      operation,
      command: "git",
      args: ["-c", "core.fsmonitor=false", "-c", "core.autocrlf=false", ...args],
      cwd: layout.realWorkspaceRoot,
      env: gitEnv,
      ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options?.allowNonZeroExit !== undefined
        ? { allowNonZeroExit: options.allowNonZeroExit }
        : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
      ...(options?.appendTruncationMarker !== undefined
        ? { appendTruncationMarker: options.appendTruncationMarker }
        : {}),
      ...(options?.stdoutEncoding !== undefined ? { stdoutEncoding: options.stdoutEncoding } : {}),
    });
  };

  const requireLayoutWithBackingGit = (
    operation: string,
    cwd: string,
  ): Effect.Effect<JjWorkspaceLayout & { readonly realBackingGitDir: string }, VcsError> =>
    Effect.gen(function* () {
      const layout = yield* resolveJjWorkspaceLayout(cwd);
      if (layout === null) {
        return yield* new VcsRepositoryDetectionError({
          operation,
          cwd,
          detail: `No Jujutsu workspace was detected at ${cwd}.`,
        });
      }
      if (layout.realBackingGitDir === null) {
        return yield* new VcsUnsupportedOperationError({
          operation,
          kind: "jj",
          detail: "Checkpoints require a Jujutsu repository with a Git backing store.",
        });
      }
      return layout as JjWorkspaceLayout & { readonly realBackingGitDir: string };
    });

  const detectRepository: VcsDriver.VcsDriverShape["detectRepository"] = Effect.fn(
    "JjVcsDriver.detectRepository",
  )(function* (cwd) {
    const result = yield* jjCommand(
      vcsProcess,
      "JjVcsDriver.detectRepository",
      cwd,
      ["workspace", "root", "--ignore-working-copy"],
      {
        allowNonZeroExit: true,
        timeoutMs: 5_000,
        maxOutputBytes: 16_384,
      },
    );
    const rootPath = result.stdout.trim();
    if (result.exitCode !== 0 || rootPath.length === 0) {
      return null;
    }
    const layout = yield* resolveJjWorkspaceLayout(rootPath);
    return {
      kind: "jj" as const,
      rootPath,
      metadataPath: layout?.realJjRepoDir ?? null,
      freshness: yield* nowFreshness(),
    };
  });

  const isInsideWorkTree: VcsDriver.VcsDriverShape["isInsideWorkTree"] = (cwd) =>
    detectRepository(cwd).pipe(Effect.map((identity) => identity !== null));

  const listWorkspaceFiles: VcsDriver.VcsDriverShape["listWorkspaceFiles"] = Effect.fn(
    "JjVcsDriver.listWorkspaceFiles",
  )(function* (cwd) {
    const layout = yield* resolveJjWorkspaceLayout(cwd);
    const rootCwd = layout?.workspaceRoot ?? cwd;
    const result = yield* jjCommand(
      vcsProcess,
      "JjVcsDriver.listWorkspaceFiles",
      rootCwd,
      ["file", "list"],
      {
        allowNonZeroExit: true,
        timeoutMs: 20_000,
        maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      },
    );
    if (result.exitCode !== 0) {
      return yield* new VcsProcessExitError({
        operation: "JjVcsDriver.listWorkspaceFiles",
        command: "jj file list",
        cwd,
        exitCode: result.exitCode,
        detail: result.stderr.trim() || "jj file list failed",
      });
    }
    const raw = result.stdoutTruncated
      ? result.stdout.slice(0, Math.max(0, result.stdout.lastIndexOf("\n")))
      : result.stdout;
    const paths = raw
      .split(/\r?\n/u)
      .map((line) => line.replaceAll("\\", "/"))
      .filter((line) => line.length > 0 && !isProtectedMetadataPath(line));
    return {
      paths,
      truncated: result.stdoutTruncated,
      freshness: yield* nowFreshness(),
    };
  });

  const listRemotes: VcsDriver.VcsDriverShape["listRemotes"] = Effect.fn("JjVcsDriver.listRemotes")(
    function* (cwd) {
      const result = yield* jjCommand(
        vcsProcess,
        "JjVcsDriver.listRemotes",
        cwd,
        ["git", "remote", "list", "--ignore-working-copy"],
        {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
          maxOutputBytes: 64 * 1024,
        },
      );
      if (result.exitCode !== 0) {
        return yield* new VcsProcessExitError({
          operation: "JjVcsDriver.listRemotes",
          command: "jj git remote list",
          cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "jj git remote list failed",
        });
      }
      const parsed = parseJjRemoteList(result.stdout);
      const remotes = parsed.map((remote) => ({
        name: remote.name,
        url: remote.url,
        pushUrl: Option.none<string>(),
        isPrimary: remote.name === "origin",
      }));
      return {
        remotes,
        freshness: yield* nowFreshness(),
      };
    },
  );

  const filterIgnoredPaths: VcsDriver.VcsDriverShape["filterIgnoredPaths"] = Effect.fn(
    "JjVcsDriver.filterIgnoredPaths",
  )(function* (cwd, relativePaths) {
    if (relativePaths.length === 0) {
      return relativePaths;
    }
    const nonMetadataPaths = relativePaths.filter((p) => !isProtectedMetadataPath(p));
    if (nonMetadataPaths.length === 0) {
      return [];
    }
    const layout = yield* resolveJjWorkspaceLayout(cwd);
    if (layout === null || layout.realBackingGitDir === null) {
      return nonMetadataPaths;
    }

    const ignoredPaths = new Set<string>();
    const chunks = chunkPathsByByteBudget(nonMetadataPaths, GIT_CHECK_IGNORE_MAX_STDIN_BYTES);
    for (const chunk of chunks) {
      const result = yield* backingGitCommand(
        "JjVcsDriver.filterIgnoredPaths",
        layout,
        ["check-ignore", "--no-index", "-z", "--stdin"],
        {
          stdin: `${chunk.join("\0")}\0`,
          allowNonZeroExit: true,
          timeoutMs: 20_000,
          maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
          appendTruncationMarker: true,
          includeWorkTree: true,
        },
      ).pipe(
        Effect.catchTag("VcsProcessSpawnError", () =>
          // If git is unavailable on the host, gracefully keep non-metadata paths.
          Effect.succeed({
            exitCode: 1 as never,
            stdout: "",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          }),
        ),
      );

      if (result.exitCode !== 0 && result.exitCode !== 1) {
        return yield* new VcsProcessExitError({
          operation: "JjVcsDriver.filterIgnoredPaths",
          command: "git check-ignore",
          cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "git check-ignore failed",
        });
      }
      for (const ignored of splitNullSeparatedPaths(result.stdout, result.stdoutTruncated)) {
        ignoredPaths.add(ignored);
      }
    }

    if (ignoredPaths.size === 0) {
      return nonMetadataPaths;
    }
    return nonMetadataPaths.filter((relativePath) => !ignoredPaths.has(relativePath));
  });

  const initRepository: VcsDriver.VcsDriverShape["initRepository"] = (input) =>
    jjCommand(vcsProcess, "JjVcsDriver.initRepository", input.cwd, ["git", "init", "--colocate"], {
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    }).pipe(Effect.asVoid);

  // ---- Checkpoint helpers ----

  const resolveCurrentWorkspaceName = Effect.fn("JjVcsDriver.resolveCurrentWorkspaceName")(
    function* (cwd: string, layout: JjWorkspaceLayout) {
      const tryList = (template: string) =>
        jjCommand(
          vcsProcess,
          "JjVcsDriver.resolveCurrentWorkspaceName",
          cwd,
          ["workspace", "list", "--ignore-working-copy", "-T", template],
          { allowNonZeroExit: true, timeoutMs: 5_000, maxOutputBytes: 64 * 1024 },
        );

      let result = yield* tryList(JJ_WORKSPACE_LIST_TEMPLATE_WITH_ROOT);
      if (result.exitCode !== 0) {
        result = yield* tryList(JJ_WORKSPACE_LIST_TEMPLATE_UNIVERSAL);
      }
      if (result.exitCode === 0) {
        const entries = parseJjWorkspaceList(result.stdout);
        const current = entries.find((entry) => entry.isCurrent);
        if (current) {
          return current.name;
        }
      } else {
        // Pre-v0.32 jj does not support `-T` on `workspace list`: fall back to
        // plain output matched against `@`'s commit ID.
        const plain = yield* jjCommand(
          vcsProcess,
          "JjVcsDriver.resolveCurrentWorkspaceName.plain",
          cwd,
          ["workspace", "list", "--ignore-working-copy"],
          { allowNonZeroExit: true, timeoutMs: 5_000, maxOutputBytes: 64 * 1024 },
        );
        if (plain.exitCode === 0) {
          const wc = yield* inspectWorkingCopyForCheckpoint(cwd, true);
          const entries = parseJjWorkspaceListPlain(plain.stdout, wc.workingCopyCommitId);
          const current = entries.find((entry) => entry.isCurrent);
          if (current) {
            return current.name;
          }
        }
      }
      return layout.isSecondaryWorkspace ? NodePath.basename(layout.realWorkspaceRoot) : "default";
    },
  );

  /**
   * Reads `@`'s current commit ID, conflict flag, and single-parent baseline
   * commit ID. Returning `null` for `headCommit` when `@` has 0 parents (root),
   * >1 parents (merge working copy), or a conflicted parent prevents phantom
   * `.jjconflict-*` diffs and misattributed merge-parent changes.
   */
  const inspectWorkingCopyForCheckpoint = Effect.fn("JjVcsDriver.checkpoints.inspectWorkingCopy")(
    function* (cwd: string, ignoreWorkingCopy: boolean) {
      const args = [
        "log",
        "--no-graph",
        ...(ignoreWorkingCopy ? ["--ignore-working-copy"] : []),
        "-r",
        "@",
        "-T",
        JJ_COMMIT_SNAPSHOT_TEMPLATE,
      ];
      const result = yield* jjCommand(
        vcsProcess,
        "JjVcsDriver.checkpoints.inspectWorkingCopy",
        cwd,
        args,
        { allowNonZeroExit: true, timeoutMs: 10_000, maxOutputBytes: 256 * 1024 },
      );
      if (result.exitCode !== 0) {
        return {
          workingCopyCommitId: null,
          jjConflict: false,
          headCommit: null,
        };
      }
      const snapshot = parseJjCommitSnapshots(result.stdout)[0];
      if (!snapshot) {
        return {
          workingCopyCommitId: null,
          jjConflict: false,
          headCommit: null,
        };
      }
      const singleParent = snapshot.parents.length === 1 ? (snapshot.parents[0] ?? null) : null;
      const singleParentConflicted = snapshot.parentConflicts[0] === true;
      const headCommit =
        singleParent !== null && singleParent !== JJ_ROOT_COMMIT_ID && !singleParentConflicted
          ? singleParent
          : null;
      return {
        workingCopyCommitId: snapshot.commitId !== JJ_ROOT_COMMIT_ID ? snapshot.commitId : null,
        jjConflict: snapshot.hasConflict,
        headCommit,
      };
    },
  );

  const resolveHeadCommit = (cwd: string): Effect.Effect<string | null, VcsError> =>
    inspectWorkingCopyForCheckpoint(cwd, true).pipe(Effect.map((info) => info.headCommit));

  const resolveCheckpointCommitInternal = (
    layout: JjWorkspaceLayout,
    checkpointRef: string,
  ): Effect.Effect<string | null, VcsError> =>
    backingGitCommand(
      "JjVcsDriver.checkpoints.resolveCheckpointCommit",
      layout,
      ["rev-parse", "--verify", "--quiet", `${checkpointRef}^{commit}`],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) return null;
        const oid = result.stdout.trim();
        return oid.length > 0 ? oid : null;
      }),
    );

  const readCheckpointMetadata = (
    layout: JjWorkspaceLayout,
    checkpointRef: string,
  ): Effect.Effect<ParsedJjCheckpointMetadata | null, VcsError> =>
    backingGitCommand(
      "JjVcsDriver.checkpoints.readCheckpointMetadata",
      layout,
      ["show", "--no-patch", "--format=%B", `${checkpointRef}^{commit}`],
      { allowNonZeroExit: true, maxOutputBytes: 16_384 },
    ).pipe(
      Effect.map((result) =>
        result.exitCode === 0 ? parseJjCheckpointMetadata(result.stdout) : null,
      ),
    );

  const withTempIndexFile = <A, E>(
    use: (indexFilePath: string) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E> => {
    const tempIndex = NodePath.join(
      NodeOS.tmpdir(),
      `threadlines-jj-index-${process.pid}-${randomUUID()}`,
    );
    return use(tempIndex).pipe(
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
  };

  const triggerJjWorkingCopySnapshot = (cwd: string): Effect.Effect<void, never> =>
    jjCommand(vcsProcess, "JjVcsDriver.checkpoints.snapshot", cwd, ["status"], {
      allowNonZeroExit: true,
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    }).pipe(Effect.asVoid, Effect.ignore);

  const commitEnv: NodeJS.ProcessEnv = {
    GIT_AUTHOR_NAME: "Threadlines",
    GIT_AUTHOR_EMAIL: "threadlines@users.noreply.github.com",
    GIT_COMMITTER_NAME: "Threadlines",
    GIT_COMMITTER_EMAIL: "threadlines@users.noreply.github.com",
  };
  const stageCheckpointCommit = Effect.fn("JjVcsDriver.checkpoints.stageCheckpoint")(
    function* (input: { readonly cwd: string; readonly checkpointRef: CheckpointRef }) {
      const operation = "JjVcsDriver.checkpoints.stageCheckpoint";
      const layout = yield* requireLayoutWithBackingGit(operation, input.cwd);
      const workspaceName = yield* resolveCurrentWorkspaceName(input.cwd, layout);
      const checkoutId = resolveJjCheckpointCheckoutId(layout, workspaceName);
      // Snapshot `@` and inspect parent + conflict state in one jj call.
      const wc = yield* inspectWorkingCopyForCheckpoint(layout.realWorkspaceRoot, false);

      const treeOid = yield* withTempIndexFile((tempIndex) =>
        Effect.gen(function* () {
          // Stage all non-ignored workspace files into an isolated temporary
          // index, explicitly excluding `.jj` and `.git`.
          yield* backingGitCommand(
            operation,
            layout,
            ["add", "--all", "--", ".", ":!.jj", ":!.git"],
            {
              env: { ...commitEnv, GIT_INDEX_FILE: tempIndex },
              includeWorkTree: true,
              timeoutMs: 30_000,
            },
          );
          // Also force-stage any jj-tracked files that match `.gitignore`
          // (previously tracked files ignored later) so checkpoints never drop
          // them or their edits.
          const jjTracked = yield* jjCommand(
            vcsProcess,
            `${operation}.listTracked`,
            layout.realWorkspaceRoot,
            ["file", "list", "--ignore-working-copy"],
            {
              allowNonZeroExit: true,
              timeoutMs: 15_000,
              maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
            },
          );
          if (jjTracked.exitCode === 0 && !jjTracked.stdoutTruncated) {
            const candidateTracked = jjTracked.stdout
              .split(/\r?\n/u)
              .map((line) => line.replaceAll("\\", "/"))
              .filter((line) => line.length > 0 && !isProtectedMetadataPath(line));
            const existingFlags = yield* Effect.forEach(
              candidateTracked,
              (line) =>
                fileSystem
                  .exists(NodePath.join(layout.realWorkspaceRoot, line))
                  .pipe(Effect.orElseSucceed(() => false)),
              { concurrency: 32 },
            );
            const existingTracked = candidateTracked.filter((_, index) => existingFlags[index]);
            for (const chunk of chunkPathsByByteBudget(existingTracked, GIT_PATH_ARGS_MAX_BYTES)) {
              yield* backingGitCommand(
                operation,
                layout,
                ["add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"],
                {
                  stdin: `${chunk.join("\0")}\0`,
                  env: { ...commitEnv, GIT_INDEX_FILE: tempIndex },
                  includeWorkTree: true,
                  timeoutMs: 30_000,
                },
              );
            }
          }
          const writeTreeResult = yield* backingGitCommand(operation, layout, ["write-tree"], {
            env: { ...commitEnv, GIT_INDEX_FILE: tempIndex },
            includeWorkTree: true,
          });
          const oid = writeTreeResult.stdout.trim();
          if (oid.length === 0) {
            return yield* new VcsProcessExitError({
              operation,
              command: "git write-tree",
              cwd: input.cwd,
              exitCode: 0,
              detail: "git write-tree returned an empty tree oid.",
            });
          }
          return oid;
        }),
      );

      const message = formatJjCheckpointMessage({
        checkpointRef: input.checkpointRef,
        headCommit: wc.headCommit,
        checkoutId,
        jjConflict: wc.jjConflict,
        jjCommitId: wc.workingCopyCommitId,
      });

      const commitTreeResult = yield* backingGitCommand(
        operation,
        layout,
        ["commit-tree", treeOid, "-m", message],
        { env: commitEnv },
      );
      const commitOid = commitTreeResult.stdout.trim();
      if (commitOid.length === 0) {
        return yield* new VcsProcessExitError({
          operation,
          command: "git commit-tree",
          cwd: input.cwd,
          exitCode: 0,
          detail: "git commit-tree returned an empty commit oid.",
        });
      }

      return { commitOid, headCommit: wc.headCommit, conflicted: wc.jjConflict };
    },
  );

  const publishCheckpointCommitRefs = Effect.fn("JjVcsDriver.checkpoints.publishCheckpointRefs")(
    function* (input: {
      readonly cwd: string;
      readonly commitOid: string;
      readonly checkpointRef: CheckpointRef;
      readonly alsoCheckpointRefs?: ReadonlyArray<CheckpointRef>;
      readonly createOnlyRefs?: ReadonlyArray<CheckpointRef>;
    }) {
      const operation = "JjVcsDriver.checkpoints.publishCheckpointRefs";
      const layout = yield* requireLayoutWithBackingGit(operation, input.cwd);
      const createOnly = new Set<string>(input.createOnlyRefs ?? []);
      const allRefs = Array.from(
        new Set<CheckpointRef>([input.checkpointRef, ...(input.alsoCheckpointRefs ?? [])]),
      );

      const runUpdateRef = (
        refs: ReadonlyArray<CheckpointRef>,
        useCreateOnly: boolean,
      ): Effect.Effect<void, VcsError> =>
        Effect.gen(function* () {
          if (refs.length === 0) return;
          const stdin = `${refs
            .map(
              (ref) =>
                `${useCreateOnly && createOnly.has(ref) ? "create" : "update"} ${ref} ${input.commitOid}`,
            )
            .join("\n")}\n`;
          const runOnce = backingGitCommand(operation, layout, ["update-ref", "--stdin"], {
            stdin,
          });
          let attempt = yield* Effect.result(runOnce);
          for (const delay of REF_LOCK_RETRY_DELAYS) {
            if (Result.isSuccess(attempt) || !isTransientRefLockError(attempt.failure)) {
              break;
            }
            yield* Effect.sleep(delay);
            attempt = yield* Effect.result(runOnce);
          }
          if (Result.isFailure(attempt)) {
            return yield* Effect.fail(attempt.failure);
          }
        });

      const createOnlyList = allRefs.filter((ref) => createOnly.has(ref));
      const updateRefs = allRefs.filter((ref) => !createOnly.has(ref));
      if (createOnlyList.length === 0) {
        yield* runUpdateRef(allRefs, false);
        return;
      }
      yield* runUpdateRef(allRefs, true).pipe(
        Effect.catch((error) => {
          if (!isRefAlreadyExistsError(error)) {
            return Effect.fail(error);
          }
          return Effect.gen(function* () {
            if (createOnlyList.length > 1) {
              for (const ref of createOnlyList) {
                yield* runUpdateRef([ref], true).pipe(
                  Effect.catch((singleError) =>
                    isRefAlreadyExistsError(singleError) ? Effect.void : Effect.fail(singleError),
                  ),
                );
              }
            }
            yield* runUpdateRef(updateRefs, false);
          });
        }),
      );
    },
  );

  const checkpoints: VcsDriver.VcsCheckpointOps = {
    captureCheckpoint: Effect.fn("JjVcsDriver.checkpoints.captureCheckpoint")(function* (input) {
      const { commitOid } = yield* stageCheckpointCommit({
        cwd: input.cwd,
        checkpointRef: input.checkpointRef,
      });
      yield* publishCheckpointCommitRefs({
        cwd: input.cwd,
        commitOid,
        checkpointRef: input.checkpointRef,
        ...(input.alsoCheckpointRefs !== undefined
          ? { alsoCheckpointRefs: input.alsoCheckpointRefs }
          : {}),
        ...(input.createOnlyRefs !== undefined ? { createOnlyRefs: input.createOnlyRefs } : {}),
      });
    }),

    stageCheckpoint: ({ asOf, ...input }) =>
      asOf === undefined
        ? stageCheckpointCommit(input)
        : Effect.gen(function* () {
            const operation = "JjVcsDriver.checkpoints.stageCheckpointAsOf";
            const staged = yield* stageCheckpointCommit(input);
            const layout = yield* requireLayoutWithBackingGit(operation, input.cwd);
            const asItWas = yield* withoutChangesOutside({
              cwd: input.cwd,
              toplevel: layout.realWorkspaceRoot,
              staged,
              asOf,
              git: (args, options) =>
                backingGitCommand(operation, layout, args, {
                  ...options,
                  env: { ...commitEnv, ...options?.env },
                }),
            });
            // Undo restores a conflicted one from jj's own commit, which has it all.
            if (staged.conflicted && asItWas.commitOid !== staged.commitOid) {
              return yield* new VcsProcessExitError({
                operation,
                command: "jj status",
                cwd: input.cwd,
                exitCode: 0,
                detail:
                  "Files changed after the turn, and a conflicted Jujutsu working copy cannot be saved without those changes.",
              });
            }
            return asItWas;
          }),

    resolveHeadCommit,

    publishCheckpointRefs: publishCheckpointCommitRefs,

    warmScratchIndex: () => Effect.void,

    hasCheckpointRef: Effect.fn("JjVcsDriver.checkpoints.hasCheckpointRef")(function* (input) {
      const layout = yield* requireLayoutWithBackingGit(
        "JjVcsDriver.checkpoints.hasCheckpointRef",
        input.cwd,
      );
      const oid = yield* resolveCheckpointCommitInternal(layout, input.checkpointRef);
      return oid !== null;
    }),

    hasCheckpointRefs: Effect.fn("JjVcsDriver.checkpoints.hasCheckpointRefs")(function* (input) {
      const uniqueRefs = Array.from(new Set(input.checkpointRefs));
      const result = new Map<CheckpointRef, boolean>();
      for (const ref of uniqueRefs) {
        result.set(ref, false);
      }
      if (uniqueRefs.length === 0) {
        return result;
      }
      const layout = yield* requireLayoutWithBackingGit(
        "JjVcsDriver.checkpoints.hasCheckpointRefs",
        input.cwd,
      );
      const listed = yield* backingGitCommand("JjVcsDriver.checkpoints.hasCheckpointRefs", layout, [
        "for-each-ref",
        "--format=%(refname) %(objecttype) %(*objecttype)",
        ...uniqueRefs,
      ]);
      const wanted = new Set<string>(uniqueRefs);
      for (const line of listed.stdout.split(/\r?\n/u)) {
        if (!line) continue;
        const [refName, objectType, peeledType] = line.split(" ");
        if (
          refName &&
          wanted.has(refName) &&
          (objectType === "commit" || peeledType === "commit")
        ) {
          result.set(refName as CheckpointRef, true);
        }
      }
      return result;
    }),

    restoreCheckpoint: Effect.fn("JjVcsDriver.checkpoints.restoreCheckpoint")(function* (input) {
      const operation = "JjVcsDriver.checkpoints.restoreCheckpoint";
      const layout = yield* requireLayoutWithBackingGit(operation, input.cwd);

      const metadata = yield* readCheckpointMetadata(layout, input.checkpointRef);
      if (metadata?.jjConflict === true) {
        if (!metadata.jjCommitId) {
          return yield* new VcsProcessExitError({
            operation,
            command: "jj restore",
            cwd: input.cwd,
            exitCode: 1,
            detail:
              "Cannot restore a conflicted Jujutsu checkpoint without its recorded Jujutsu commit ID; restoring raw bytes would flatten conflict markers into ordinary text.",
          });
        }
        yield* jjCommand(
          vcsProcess,
          operation,
          layout.realWorkspaceRoot,
          ["restore", "--from", metadata.jjCommitId, "--to", "@"],
          { timeoutMs: 30_000 },
        );
        return true;
      }

      let commitOid = yield* resolveCheckpointCommitInternal(layout, input.checkpointRef);
      if (!commitOid && input.fallbackToHead === true) {
        commitOid = yield* resolveHeadCommit(input.cwd);
      }
      if (!commitOid) {
        return false;
      }

      // Restore the checkpoint tree into `workspaceRoot` using a temporary
      // index so real `.git/index` and `.git/HEAD` are never touched.
      yield* withTempIndexFile((tempIndex) =>
        Effect.gen(function* () {
          const indexEnv = { GIT_INDEX_FILE: tempIndex };
          yield* backingGitCommand(operation, layout, ["read-tree", commitOid], {
            env: indexEnv,
            includeWorkTree: true,
          });
          yield* backingGitCommand(operation, layout, ["checkout-index", "-a", "-f"], {
            env: indexEnv,
            includeWorkTree: true,
            timeoutMs: 30_000,
          });
          // Remove any non-ignored working-tree files absent from the restored
          // checkpoint tree, without ever touching `.jj` or `.git`.
          const extraFiles = yield* backingGitCommand(
            operation,
            layout,
            ["ls-files", "--others", "--exclude-standard", "-z"],
            {
              env: indexEnv,
              includeWorkTree: true,
              maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
            },
          );
          for (const extraRel of splitNullSeparatedPaths(
            extraFiles.stdout,
            extraFiles.stdoutTruncated,
          )) {
            if (isProtectedMetadataPath(extraRel)) continue;
            const absolutePath = NodePath.resolve(layout.realWorkspaceRoot, extraRel);
            if (!isInsideToplevel(layout.realWorkspaceRoot, absolutePath)) continue;
            yield* fileSystem.remove(absolutePath, { force: true }).pipe(Effect.ignore);
          }
        }),
      );

      yield* triggerJjWorkingCopySnapshot(layout.realWorkspaceRoot);
      return true;
    }),

    checkpointCheckouts: Effect.fn("JjVcsDriver.checkpoints.checkpointCheckouts")(
      function* (input) {
        const layout = yield* requireLayoutWithBackingGit(
          "JjVcsDriver.checkpoints.checkpointCheckouts",
          input.cwd,
        );
        const workspaceName = yield* resolveCurrentWorkspaceName(input.cwd, layout);
        const here = resolveJjCheckpointCheckoutId(layout, workspaceName);
        return yield* Effect.forEach(
          input.checkpointRefs,
          (checkpointRef) =>
            readCheckpointMetadata(layout, checkpointRef).pipe(
              Effect.map((metadata) =>
                metadata === null || metadata.checkout === null
                  ? ("unknown" as const)
                  : metadata.checkout === here
                    ? ("here" as const)
                    : ("elsewhere" as const),
              ),
            ),
          { concurrency: 4 },
        );
      },
    ),

    resolveCheckpointCommit: Effect.fn("JjVcsDriver.checkpoints.resolveCheckpointCommit")(
      function* (input) {
        const layout = yield* requireLayoutWithBackingGit(
          "JjVcsDriver.checkpoints.resolveCheckpointCommit",
          input.cwd,
        );
        const oid = yield* resolveCheckpointCommitInternal(layout, input.checkpointRef);
        if (oid) {
          return oid;
        }
        if (input.fallbackToHead === true) {
          return yield* resolveHeadCommit(input.cwd);
        }
        return null;
      },
    ),

    diffCheckpointEntries: Effect.fn("JjVcsDriver.checkpoints.diffCheckpointEntries")(
      function* (input) {
        const operation = "JjVcsDriver.checkpoints.diffCheckpointEntries";
        const layout = yield* requireLayoutWithBackingGit(operation, input.cwd);
        const result = yield* backingGitCommand(
          operation,
          layout,
          ["diff-tree", "-r", "-z", "--no-renames", input.fromCommit, input.toCommit],
          { maxOutputBytes: CHECKPOINT_ENTRIES_MAX_OUTPUT_BYTES },
        );
        if (result.stdoutTruncated) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git diff-tree",
            cwd: input.cwd,
            exitCode: 0,
            detail: "Checkpoint entry listing exceeded the output limit.",
          });
        }
        return parseDiffTreeEntries(result.stdout);
      },
    ),

    listCheckpointRenames: Effect.fn("JjVcsDriver.checkpoints.listCheckpointRenames")(
      function* (input) {
        const operation = "JjVcsDriver.checkpoints.listCheckpointRenames";
        const layout = yield* requireLayoutWithBackingGit(operation, input.cwd);
        const result = yield* backingGitCommand(
          operation,
          layout,
          checkpointRenameArgs(input.fromCommit, input.toCommit),
          { maxOutputBytes: CHECKPOINT_ENTRIES_MAX_OUTPUT_BYTES },
        );
        if (result.stdoutTruncated) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git diff-tree",
            cwd: input.cwd,
            exitCode: 0,
            detail: "Checkpoint rename listing exceeded the output limit.",
          });
        }
        return parseCheckpointRenames(result.stdout);
      },
    ),

    hashWorktreePaths: Effect.fn("JjVcsDriver.checkpoints.hashWorktreePaths")(function* (input) {
      const operation = "JjVcsDriver.checkpoints.hashWorktreePaths";
      if (input.paths.length === 0) {
        return [];
      }
      const layout = yield* requireLayoutWithBackingGit(operation, input.cwd);
      const toplevel = layout.realWorkspaceRoot;

      const found = yield* lookAtWorktreePaths(toplevel, input.paths);
      const hashablePaths = input.paths.filter((_, index) => found[index]?.kind === "file");

      const oids = new Map<string, string>();
      for (const chunk of chunkPathsByByteBudget(hashablePaths, GIT_PATH_ARGS_MAX_BYTES)) {
        const result = yield* backingGitCommand(
          operation,
          layout,
          ["hash-object", "--no-filters", "--stdin-paths"],
          {
            stdin: `${chunk.join("\n")}\n`,
            maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
            includeWorkTree: true,
          },
        );
        const lines = result.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        if (lines.length !== chunk.length) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git hash-object",
            cwd: input.cwd,
            exitCode: 0,
            detail: `Expected ${chunk.length} hashes but received ${lines.length}.`,
          });
        }
        chunk.forEach((relativePath, index) => {
          oids.set(relativePath, lines[index] ?? "");
        });
      }

      return input.paths.map((relativePath, index) => ({
        path: relativePath,
        oid: oids.get(relativePath) ?? null,
        ...(found[index] ?? { kind: "missing" as const }),
      }));
    }),

    restoreCheckpointPaths: Effect.fn("JjVcsDriver.checkpoints.restoreCheckpointPaths")(
      function* (input) {
        const operation = "JjVcsDriver.checkpoints.restoreCheckpointPaths";
        if (input.restorePaths.length === 0 && input.deletePaths.length === 0) {
          return;
        }
        const layout = yield* requireLayoutWithBackingGit(operation, input.cwd);
        const toplevel = layout.realWorkspaceRoot;

        const safeRestorePaths = input.restorePaths.filter((p) => !isProtectedMetadataPath(p));
        if (safeRestorePaths.length > 0) {
          const metadata = yield* readCheckpointMetadata(layout, input.checkpointCommit);
          if (metadata?.jjConflict === true) {
            // Preserve Jujutsu's structured conflict sides on selective restore
            // instead of writing materialized conflict markers as plain text.
            if (!metadata.jjCommitId) {
              return yield* new VcsProcessExitError({
                operation,
                command: "jj restore",
                cwd: input.cwd,
                exitCode: 1,
                detail:
                  "Cannot selectively restore paths from a conflicted Jujutsu checkpoint without its recorded Jujutsu commit ID.",
              });
            }
            for (const chunk of chunkPathsByByteBudget(safeRestorePaths, GIT_PATH_ARGS_MAX_BYTES)) {
              yield* jjCommand(
                vcsProcess,
                operation,
                toplevel,
                [
                  "restore",
                  "--from",
                  metadata.jjCommitId,
                  "--to",
                  "@",
                  "--",
                  ...chunk.map(jjLiteralFilePattern),
                ],
                { timeoutMs: 30_000 },
              );
            }
          } else {
            yield* withTempIndexFile((tempIndex) =>
              Effect.gen(function* () {
                const indexEnv = { GIT_INDEX_FILE: tempIndex };
                yield* backingGitCommand(operation, layout, ["read-tree", input.checkpointCommit], {
                  env: indexEnv,
                  includeWorkTree: true,
                });
                for (const chunk of chunkPathsByByteBudget(
                  safeRestorePaths,
                  GIT_PATH_ARGS_MAX_BYTES,
                )) {
                  yield* backingGitCommand(
                    operation,
                    layout,
                    ["checkout-index", "-f", "-z", "--stdin"],
                    {
                      stdin: `${chunk.join("\0")}\0`,
                      env: indexEnv,
                      includeWorkTree: true,
                    },
                  );
                }
              }),
            );
          }
        }

        const restoredPaths = new Map(
          input.restorePaths.map((restored) => {
            const restoredPath = NodePath.resolve(toplevel, restored);
            return [restoredPath.toLowerCase(), restoredPath];
          }),
        );
        for (const relativePath of input.deletePaths) {
          if (isProtectedMetadataPath(relativePath)) {
            continue;
          }
          const absolutePath = NodePath.resolve(toplevel, relativePath);
          if (!isInsideToplevel(toplevel, absolutePath)) {
            return yield* new VcsProcessExitError({
              operation,
              command: "rm",
              cwd: input.cwd,
              exitCode: 1,
              detail: `Refusing to delete a path outside the workspace: ${relativePath}`,
            });
          }
          yield* removeRevertedFile(fileSystem, absolutePath, restoredPaths).pipe(
            Effect.mapError(
              (error) =>
                new VcsProcessExitError({
                  operation,
                  command: "rm",
                  cwd: input.cwd,
                  exitCode: 1,
                  detail: `Failed to delete '${relativePath}': ${error.message}`,
                }),
            ),
          );
        }

        yield* triggerJjWorkingCopySnapshot(toplevel);
      },
    ),

    restoreCheckpointFileEdits: Effect.fn("JjVcsDriver.checkpoints.restoreCheckpointFileEdits")(
      function* (input) {
        const operation = "JjVcsDriver.checkpoints.restoreCheckpointFileEdits";
        if (input.steps.length === 0 || isProtectedMetadataPath(input.path)) {
          return false;
        }
        const layout = yield* requireLayoutWithBackingGit(operation, input.cwd);
        const toplevel = layout.realWorkspaceRoot;

        const diffArgs = (fromRevision: string, toRevision: string, pathspecs: string[]) => [
          "diff",
          "-U0",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          fromRevision,
          toRevision,
          ...pathspecs,
        ];

        const absolutePath = NodePath.resolve(toplevel, input.path);
        if (!isInsideToplevel(toplevel, absolutePath)) {
          return false;
        }
        let contentBytes: Uint8Array | null;
        if (input.startFrom === undefined) {
          contentBytes = yield* fileSystem
            .readFile(absolutePath)
            .pipe(Effect.catch(() => Effect.succeed(null)));
        } else {
          const blob = yield* backingGitCommand(
            operation,
            layout,
            ["cat-file", "blob", `${input.startFrom}:${input.path}`],
            {
              allowNonZeroExit: true,
              maxOutputBytes: CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
              stdoutEncoding: "base64",
            },
          );
          contentBytes =
            blob.exitCode === 0 && !blob.stdoutTruncated
              ? Buffer.from(blob.stdout, "base64")
              : null;
        }
        if (contentBytes === null) {
          return false;
        }
        let content: string;
        try {
          content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(contentBytes);
        } catch {
          return false;
        }
        const useCrlf = content.includes("\r\n");
        const normalizedContent = useCrlf ? content.replaceAll("\r\n", "\n") : content;
        const endsWithNewline = normalizedContent.endsWith("\n");
        let currentLines = normalizedContent.split("\n");
        if (endsWithNewline) {
          currentLines.pop();
        }
        let appliedStepCount = 0;

        for (const step of input.steps) {
          const inversePatch = yield* backingGitCommand(
            operation,
            layout,
            diffArgs(step.fromCommit, step.toCommit, ["--", literalPathspec(input.path)]),
            { maxOutputBytes: CHECKPOINT_DIFF_MAX_OUTPUT_BYTES },
          );
          if (inversePatch.stdoutTruncated) {
            return false;
          }
          const editRegions = parseUnifiedDiffRegions(inversePatch.stdout);
          if (editRegions === null) {
            return false;
          }
          if (editRegions.length === 0) {
            continue;
          }

          const baseBlobResult = yield* backingGitCommand(
            operation,
            layout,
            ["rev-parse", "--verify", "--quiet", `${step.fromCommit}:${input.path}`],
            { allowNonZeroExit: true },
          );
          const baseBlobOid = baseBlobResult.exitCode === 0 ? baseBlobResult.stdout.trim() : "";
          if (baseBlobOid.length === 0) {
            return false;
          }
          const evolvingContent =
            currentLines.length === 0
              ? ""
              : currentLines.join("\n") + (endsWithNewline ? "\n" : "");
          const currentBlobResult = yield* backingGitCommand(
            operation,
            layout,
            ["hash-object", "-w", "--stdin"],
            { stdin: evolvingContent },
          );
          const currentBlobOid = currentBlobResult.stdout.trim();
          if (currentBlobOid.length === 0) {
            return false;
          }

          let driftRegions: ReturnType<typeof parseUnifiedDiffRegions> = [];
          if (currentBlobOid !== baseBlobOid) {
            const driftPatch = yield* backingGitCommand(
              operation,
              layout,
              diffArgs(baseBlobOid, currentBlobOid, []),
              { maxOutputBytes: CHECKPOINT_DIFF_MAX_OUTPUT_BYTES },
            );
            if (driftPatch.stdoutTruncated) {
              return false;
            }
            driftRegions = parseUnifiedDiffRegions(driftPatch.stdout);
          }
          if (driftRegions === null) {
            return false;
          }

          const mergedLines = mergeRegionEditsIntoCurrent({
            editRegions,
            driftRegions,
            currentLines,
          });
          if (mergedLines === null) {
            return false;
          }
          currentLines = mergedLines;
          appliedStepCount += 1;
        }

        if (appliedStepCount === 0) {
          return false;
        }
        if (input.dryRun === true) {
          return true;
        }

        const eol = useCrlf ? "\r\n" : "\n";
        const nextContent =
          currentLines.length === 0 ? "" : currentLines.join(eol) + (endsWithNewline ? eol : "");
        const mode = yield* fileSystem.stat(absolutePath).pipe(
          Effect.map((info) => info.mode & 0o777),
          Effect.orElseSucceed(() => undefined),
        );
        yield* writeFileStringAtomically({
          filePath: absolutePath,
          contents: nextContent,
          ...(mode !== undefined ? { mode } : {}),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.mapError(
            (error) =>
              new VcsProcessExitError({
                operation,
                command: "write",
                cwd: input.cwd,
                exitCode: 1,
                detail: `Failed to write merged content for '${input.path}': ${error.message}`,
              }),
          ),
        );
        yield* triggerJjWorkingCopySnapshot(toplevel);
        return true;
      },
    ),

    diffCheckpoints: Effect.fn("JjVcsDriver.checkpoints.diffCheckpoints")(function* (input) {
      const operation = "JjVcsDriver.checkpoints.diffCheckpoints";
      const layout = yield* requireLayoutWithBackingGit(operation, input.cwd);

      let fromRevision: string = input.fromCheckpointRef;
      if (input.fallbackFromToHead === true) {
        const resolvedFromCommit = yield* resolveCheckpointCommitInternal(
          layout,
          input.fromCheckpointRef,
        );
        if (resolvedFromCommit) {
          fromRevision = resolvedFromCommit;
        } else {
          const headCommit = yield* resolveHeadCommit(input.cwd);
          if (!headCommit) {
            return yield* new VcsProcessExitError({
              operation,
              command: "git diff",
              cwd: input.cwd,
              exitCode: 1,
              detail: "Checkpoint ref is unavailable for diff operation.",
            });
          }
          fromRevision = headCommit;
        }
      }

      const pathspecChunks =
        input.filePaths === undefined
          ? [undefined]
          : chunkPathsByByteBudget(input.filePaths, CHECKPOINT_DIFF_PATHSPEC_MAX_BYTES).map(
              (chunk) => chunk.map(literalPathspec),
            );
      const patches: string[] = [];
      for (const pathspecs of pathspecChunks) {
        const result = yield* backingGitCommand(
          operation,
          layout,
          [
            "diff",
            "--patch",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
            `${fromRevision}^{commit}`,
            `${input.toCheckpointRef}^{commit}`,
            ...(pathspecs === undefined ? [] : ["--", ...pathspecs]),
          ],
          {
            allowNonZeroExit: true,
            maxOutputBytes: CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
          },
        );
        if (result.exitCode !== 0) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git diff",
            cwd: input.cwd,
            exitCode: result.exitCode,
            detail: result.stderr.trim() || "Checkpoint ref is unavailable for diff operation.",
          });
        }
        patches.push(result.stdout);
      }
      return patches.join("");
    }),

    // The shared backing Git store has no per-workspace HEAD reflog, so head
    // movement filtering is omitted to avoid hiding work committed in a jj turn.
    listHeadMovementPaths: () => Effect.succeed([]),

    diffCheckpointAgainstHead: Effect.fn("JjVcsDriver.checkpoints.diffCheckpointAgainstHead")(
      function* (input) {
        const operation = "JjVcsDriver.checkpoints.diffCheckpointAgainstHead";
        const layout = yield* requireLayoutWithBackingGit(operation, input.cwd);
        const metadata = yield* readCheckpointMetadata(layout, input.checkpointRef);
        // Null when baseline was multi-parent, root, or conflicted.
        if (!metadata?.head) {
          return null;
        }
        const result = yield* backingGitCommand(
          operation,
          layout,
          [
            "diff",
            "--numstat",
            "-z",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            metadata.head,
            `${input.checkpointRef}^{commit}`,
          ],
          { maxOutputBytes: CHECKPOINT_ENTRIES_MAX_OUTPUT_BYTES },
        );
        return result.stdoutTruncated ? null : parseNumstatEntries(result.stdout);
      },
    ),

    deleteCheckpointRefs: Effect.fn("JjVcsDriver.checkpoints.deleteCheckpointRefs")(
      function* (input) {
        if (input.checkpointRefs.length === 0) {
          return;
        }
        const operation = "JjVcsDriver.checkpoints.deleteCheckpointRefs";
        const layout = yield* requireLayoutWithBackingGit(operation, input.cwd);
        const stdin = `${input.checkpointRefs.map((ref) => `delete ${ref}`).join("\n")}\n`;
        const batched = yield* backingGitCommand(operation, layout, ["update-ref", "--stdin"], {
          stdin,
          allowNonZeroExit: true,
        });
        if (batched.exitCode === 0) {
          return;
        }
        yield* Effect.forEach(
          input.checkpointRefs,
          (checkpointRef) =>
            backingGitCommand(operation, layout, ["update-ref", "-d", checkpointRef], {
              allowNonZeroExit: true,
            }),
          { discard: true },
        );
      },
    ),

    readRevisionFile: Effect.fn("JjVcsDriver.checkpoints.readRevisionFile")(function* (input) {
      const operation = "JjVcsDriver.checkpoints.readRevisionFile";
      const filePath = input.path.replaceAll("\\", "/").replace(/^\/+/u, "");
      if (filePath.length === 0 || /[\r\n]/u.test(filePath)) {
        return { kind: "missing" as const };
      }
      const layout = yield* requireLayoutWithBackingGit(operation, input.cwd);
      const revision =
        input.revision === "HEAD" ? yield* resolveHeadCommit(input.cwd) : input.revision;
      if (!revision) {
        return { kind: "missing" as const };
      }
      const check = yield* backingGitCommand(
        operation,
        layout,
        ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
        {
          stdin: `${revision}:${filePath}\n`,
          allowNonZeroExit: true,
          maxOutputBytes: 4_096,
        },
      );
      const [oid, type, sizeText] = check.stdout.trim().split(" ");
      const size = Number(sizeText);
      if (check.exitCode !== 0 || type !== "blob" || !oid || !Number.isSafeInteger(size)) {
        return { kind: "missing" as const };
      }
      if (size > input.maxBytes) {
        return { kind: "too-large" as const, size };
      }
      const blob = yield* backingGitCommand(operation, layout, ["cat-file", "blob", oid], {
        maxOutputBytes: input.maxBytes,
        stdoutEncoding: "base64",
      });
      return { kind: "file" as const, base64: blob.stdout, size };
    }),
  };

  return VcsDriver.VcsDriver.of({
    capabilities,
    execute,
    checkpoints,
    detectRepository,
    isInsideWorkTree,
    listWorkspaceFiles,
    listRemotes,
    filterIgnoredPaths,
    initRepository,
  });
});

export const makeVcsDriver = Effect.fn("makeJjVcsDriver")(function* () {
  return yield* makeVcsDriverShape();
});

export const vcsDriverLayer = Layer.effect(VcsDriver.VcsDriver, makeVcsDriver());
