// @effect-diagnostics nodeBuiltinImport:off
import { constants as NodeFsConstants } from "node:fs";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { receivedPathRefusal, writeReceivedFile } from "../fs/receivedFiles.ts";

/** File name at the source checkout root listing gitignored files to copy into new worktrees. */
export const WORKTREE_INCLUDE_FILENAME = ".worktreeinclude";

const MAX_INCLUDE_FILE_BYTES = 256 * 1024;
const MAX_SCANNED_ENTRIES = 5_000;
const MAX_WALK_DEPTH = 8;
const MAX_COPY_FILES = 500;
const MAX_SINGLE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_COPY_BYTES = 50 * 1024 * 1024;

/**
 * Git control files must never be copied via `.worktreeinclude`: writing a
 * `.gitignore` (e.g. containing `!.env`), `.gitattributes`, or `.gitmodules`
 * into the new worktree can retroactively un-ignore copied secrets or alter
 * Git filters/submodules.
 */
const FORBIDDEN_WORKTREE_INCLUDE_BASENAMES: ReadonlySet<string> = new Set([
  ".gitignore",
  ".gitattributes",
  ".gitmodules",
]);

function isForbiddenWorktreeIncludeFile(relativePath: string): boolean {
  const segments = relativePath.replaceAll("\\", "/").split("/");
  if (
    segments.some((segment) => segment.toLowerCase() === ".git" || segment.toLowerCase() === ".jj")
  ) {
    return true;
  }
  const basename = segments.at(-1)?.toLowerCase() ?? "";
  return FORBIDDEN_WORKTREE_INCLUDE_BASENAMES.has(basename);
}

export interface WorktreeIncludeRule {
  readonly negated: boolean;
  readonly directoryOnly: boolean;
  readonly anchored: boolean;
  readonly rawPattern: string;
  readonly regex: RegExp;
  /**
   * Concrete leading directory segments (before the first wildcard) for
   * anchored rules, used to skip walking wholly-gitignored trees like
   * `node_modules/` unless a positive rule targets them.
   */
  readonly leadingLiteralSegments: ReadonlyArray<string>;
  readonly segmentCount: number;
  readonly hasGlobstarAfterLiteral: boolean;
  /** True when the rule starts with `**` or is unanchored without a leading literal directory. */
  readonly hasLeadingWildcard: boolean;
}

export interface CopyWorktreeIncludeResult {
  readonly copied: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

/** Remove unescaped trailing spaces as `.gitignore` specifies. */
function trimUnescapedTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === " ") {
    let slashCount = 0;
    let index = end - 2;
    while (index >= 0 && line[index] === "\\") {
      slashCount += 1;
      index -= 1;
    }
    if (slashCount % 2 === 1) {
      break;
    }
    end -= 1;
  }
  return line.slice(0, end);
}

function escapeRegExpChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/u.test(ch) ? `\\${ch}` : ch;
}

/**
 * Compile one `.gitignore`-syntax pattern (without leading `!` or trailing `/`)
 * into a RegExp matching a POSIX relative path (or basename when unanchored).
 */
function compileGitignorePattern(pattern: string, anchored: boolean): RegExp {
  let source = anchored ? "^" : "(?:^|/)";
  let index = 0;
  while (index < pattern.length) {
    const ch = pattern[index]!;
    if (ch === "\\" && index + 1 < pattern.length) {
      source += escapeRegExpChar(pattern[index + 1]!);
      index += 2;
      continue;
    }
    if (ch === "*") {
      if (pattern[index + 1] === "*") {
        const beforeIsBoundary = index === 0 || pattern[index - 1] === "/";
        const afterIndex = index + 2;
        const afterIsSlash = pattern[afterIndex] === "/";
        const afterIsEnd = afterIndex === pattern.length;
        if (beforeIsBoundary && afterIsSlash) {
          source += "(?:.*/)?";
          index = afterIndex + 1;
          continue;
        }
        if (beforeIsBoundary && afterIsEnd) {
          source += ".*";
          index = afterIndex;
          continue;
        }
        // Per gitignore(5), non-boundary consecutive asterisks act like normal
        // single-segment wildcards and do not match across `/`.
        source += "[^/]*";
        index += 2;
        continue;
      }
      source += "[^/]*";
      index += 1;
      continue;
    }
    if (ch === "?") {
      source += "[^/]";
      index += 1;
      continue;
    }
    if (ch === "[") {
      let close = index + 1;
      if (close < pattern.length && (pattern[close] === "!" || pattern[close] === "^")) {
        close += 1;
      }
      if (close < pattern.length && pattern[close] === "]") {
        close += 1;
      }
      while (close < pattern.length && pattern[close] !== "]") {
        if (pattern[close] === "\\" && close + 1 < pattern.length) {
          close += 2;
        } else {
          close += 1;
        }
      }
      if (close < pattern.length && pattern[close] === "]") {
        let content = pattern.slice(index + 1, close);
        if (content.startsWith("!")) {
          content = `^${content.slice(1)}`;
        }
        source += `[${content}]`;
        index = close + 1;
        continue;
      }
      source += "\\[";
      index += 1;
      continue;
    }
    source += escapeRegExpChar(ch);
    index += 1;
  }
  source += "$";
  return new RegExp(source, "u");
}

function extractLeadingLiteralSegments(pattern: string): {
  readonly segments: ReadonlyArray<string>;
  readonly segmentCount: number;
  readonly hasLeadingWildcard: boolean;
  readonly hasGlobstarAfterLiteral: boolean;
} {
  const parts = pattern.split("/").filter((part) => part.length > 0);
  const literal: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (/[*?[\]]/u.test(part)) {
      const hasGlobstarAfterLiteral = parts.slice(index).some((segment) => segment === "**");
      return {
        segments: literal,
        segmentCount: parts.length,
        hasLeadingWildcard: literal.length === 0,
        hasGlobstarAfterLiteral,
      };
    }
    literal.push(part.replace(/\\(.)/gu, "$1"));
  }
  return {
    segments: literal,
    segmentCount: parts.length,
    hasLeadingWildcard: false,
    hasGlobstarAfterLiteral: false,
  };
}

/** Parse `.worktreeinclude` text using `.gitignore` rule syntax. */
export function parseWorktreeInclude(content: string): ReadonlyArray<WorktreeIncludeRule> {
  const rules: WorktreeIncludeRule[] = [];
  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = trimUnescapedTrailingSpaces(rawLine);
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith("#")) continue;

    let negated = false;
    let body = trimmed;
    if (body.startsWith("!")) {
      negated = true;
      body = body.slice(1);
    } else if (body.startsWith("\\#") || body.startsWith("\\!")) {
      body = body.slice(1);
    }
    if (body.length === 0) continue;

    let directoryOnly = false;
    if (body.endsWith("/") && !body.endsWith("\\/")) {
      directoryOnly = true;
      body = body.slice(0, -1);
    }
    if (body.length === 0) continue;

    const leadingSlash = body.startsWith("/");
    if (leadingSlash) {
      body = body.slice(1);
    }
    if (body.length === 0) continue;

    // In `.gitignore`, a slash anywhere before the trailing slash anchors the pattern to root.
    const anchored = leadingSlash || body.includes("/");
    const regex = compileGitignorePattern(body, anchored);
    const { segments, segmentCount, hasLeadingWildcard, hasGlobstarAfterLiteral } =
      extractLeadingLiteralSegments(body);

    rules.push({
      negated,
      directoryOnly,
      anchored,
      rawPattern: trimmed,
      regex,
      leadingLiteralSegments: anchored ? segments : [],
      segmentCount: anchored ? segmentCount : 0,
      hasGlobstarAfterLiteral: anchored && hasGlobstarAfterLiteral,
      hasLeadingWildcard: !anchored || hasLeadingWildcard,
    });
  }
  return rules;
}

/**
 * Evaluate whether a POSIX relative file path (e.g. `apps/web/.env.local`)
 * matches the parsed `.worktreeinclude` rules. Directory rules match every file
 * beneath the matched directory unless negated by a later rule.
 */
export function matchWorktreeIncludePath(
  relativePath: string,
  rules: ReadonlyArray<WorktreeIncludeRule>,
  isDirectory = false,
): boolean {
  const normalized = relativePath.replace(/^\/+|\/+$/gu, "");
  if (normalized.length === 0) return false;

  const segments = normalized.split("/");
  const ancestorDirs: string[] = [];
  for (let i = 1; i < segments.length; i += 1) {
    ancestorDirs.push(segments.slice(0, i).join("/"));
  }

  let matched = false;
  for (const rule of rules) {
    if (rule.directoryOnly) {
      const targetMatches =
        (isDirectory && rule.regex.test(normalized)) ||
        ancestorDirs.some((dir) => rule.regex.test(dir));
      if (targetMatches) {
        matched = !rule.negated;
      }
      continue;
    }

    if (rule.regex.test(normalized)) {
      matched = !rule.negated;
      continue;
    }

    // A non-directory-only rule matching an ancestor directory (e.g. `secrets`)
    // also includes/excludes descendants inside that directory, matching gitignore.
    if (ancestorDirs.some((dir) => rule.regex.test(dir))) {
      matched = !rule.negated;
    }
  }
  return matched;
}

/**
 * Whether we should descend into a wholly-gitignored directory (such as
 * `node_modules/` or `secrets/`). We only descend if a positive rule matches
 * the directory itself, or an anchored positive rule explicitly targets a path
 * inside it — keeping `node_modules/` O(1) when `.worktreeinclude` only lists
 * unanchored patterns like `.env*`.
 */
export function shouldDescendIgnoredDirectory(
  directoryPath: string,
  rules: ReadonlyArray<WorktreeIncludeRule>,
): boolean {
  const normalized = directoryPath.replace(/^\/+|\/+$/gu, "");
  if (normalized.length === 0) return false;
  const dirSegments = normalized.split("/");

  if (matchWorktreeIncludePath(normalized, rules, true)) {
    return true;
  }

  for (const rule of rules) {
    if (rule.negated) continue;
    if (!rule.anchored || rule.leadingLiteralSegments.length === 0) continue;
    const prefixLen = Math.min(dirSegments.length, rule.leadingLiteralSegments.length);
    let prefixMatches = true;
    for (let i = 0; i < prefixLen; i += 1) {
      if (dirSegments[i] !== rule.leadingLiteralSegments[i]) {
        prefixMatches = false;
        break;
      }
    }
    if (prefixMatches && rule.leadingLiteralSegments.length >= dirSegments.length) {
      return true;
    }
    if (
      prefixMatches &&
      rule.leadingLiteralSegments.length < dirSegments.length &&
      (rule.hasGlobstarAfterLiteral ||
        dirSegments.length < rule.segmentCount ||
        rule.regex.test(normalized))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Verify every ancestor directory component under `root` is a real directory
 * (no symlinks), then open the leaf with `O_NOFOLLOW` and read directly from
 * the open file descriptor so the leaf cannot be swapped for a symlink between
 * check and read.
 */
async function readRegularFileWithoutSymlinks(
  root: string,
  relativePath: string,
  maxBytes: number,
): Promise<
  | { readonly ok: true; readonly bytes: Buffer; readonly mode: number }
  | { readonly ok: false; readonly reason: "skip" | "too_large" | "read_error" }
> {
  const rootStat = await NodeFs.lstat(root).catch(() => null);
  if (rootStat === null || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return { ok: false, reason: "skip" };
  }
  const segments = relativePath.split("/");
  let current = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = NodePath.join(current, segments[i]!);
    const stat = await NodeFs.lstat(current).catch(() => null);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) {
      return { ok: false, reason: "skip" };
    }
  }
  const fullPath = NodePath.join(current, segments.at(-1)!);
  const leafLstat = await NodeFs.lstat(fullPath).catch(() => null);
  if (leafLstat === null || leafLstat.isSymbolicLink() || !leafLstat.isFile()) {
    return { ok: false, reason: "skip" };
  }
  if (leafLstat.size > maxBytes) {
    return { ok: false, reason: "too_large" };
  }

  const openFlags = NodeFsConstants.O_RDONLY | (NodeFsConstants.O_NOFOLLOW ?? 0);
  let handle: NodeFs.FileHandle | null = null;
  try {
    handle = await NodeFs.open(fullPath, openFlags);
    const handleStat = await handle.stat();
    if (!handleStat.isFile()) {
      return { ok: false, reason: "skip" };
    }
    if (handleStat.size > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
    const bytes = await handle.readFile();
    if (bytes.byteLength > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
    return { ok: true, bytes, mode: handleStat.mode & 0o777 };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP" || code === "ENOENT" || code === "EISDIR") {
      return { ok: false, reason: "skip" };
    }
    return { ok: false, reason: "read_error" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface RunGitForWorktreeInclude {
  (
    operation: string,
    cwd: string,
    args: readonly string[],
    options?: { readonly stdin?: string; readonly allowNonZeroExit?: boolean },
  ): Effect.Effect<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
}

/**
 * Copy gitignored regular files listed in `<sourceRoot>/.worktreeinclude` into
 * a newly created worktree. Only files confirmed ignored in BOTH `sourceRoot`
 * and `worktreePath` are copied, preventing secret files from becoming
 * commit-eligible untracked files on a different branch.
 */
export const copyWorktreeIncludeFiles = Effect.fn("copyWorktreeIncludeFiles")(function* (input: {
  readonly sourceRoot: string;
  readonly worktreePath: string;
  readonly runGit: RunGitForWorktreeInclude;
}): Effect.fn.Return<CopyWorktreeIncludeResult> {
  const includeRead = yield* Effect.promise(() =>
    readRegularFileWithoutSymlinks(
      input.sourceRoot,
      WORKTREE_INCLUDE_FILENAME,
      MAX_INCLUDE_FILE_BYTES,
    ),
  );
  if (!includeRead.ok) {
    if (includeRead.reason === "too_large") {
      return {
        copied: [],
        warnings: [
          `Skipped ${WORKTREE_INCLUDE_FILENAME}: file exceeds ${MAX_INCLUDE_FILE_BYTES} bytes.`,
        ],
      };
    }
    if (includeRead.reason === "read_error") {
      return {
        copied: [],
        warnings: [`Could not read ${WORKTREE_INCLUDE_FILENAME} in ${input.sourceRoot}.`],
      };
    }
    return { copied: [], warnings: [] };
  }

  const rawContent = includeRead.bytes.toString("utf8");

  const rules = parseWorktreeInclude(rawContent);
  if (!rules.some((rule) => !rule.negated)) {
    return { copied: [], warnings: [] };
  }

  const checkIgnored = (
    cwd: string,
    paths: ReadonlyArray<string>,
  ): Effect.Effect<ReadonlySet<string> | null> => {
    if (paths.length === 0) return Effect.succeed(new Set<string>());
    return input
      .runGit("GitVcsDriver.worktreeInclude.checkIgnore", cwd, ["check-ignore", "--stdin", "-z"], {
        stdin: paths.map((entry) => `${entry}\0`).join(""),
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.map((result) => {
          // `git check-ignore` exits 0 when at least one path is ignored, 1 when none are.
          // Any other exit code (e.g. 128) is a real error and must fail closed.
          if (result.exitCode !== 0 && result.exitCode !== 1) {
            return null;
          }
          return new Set(result.stdout.split("\0").filter((entry) => entry.length > 0));
        }),
        Effect.catch(() => Effect.succeed(null)),
      );
  };

  const listing = yield* input
    .runGit(
      "GitVcsDriver.worktreeInclude.lsFiles",
      input.sourceRoot,
      [
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "--no-empty-directory",
        "-z",
      ],
      { allowNonZeroExit: true },
    )
    .pipe(Effect.catch(() => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" })));
  if (listing.exitCode !== 0) {
    return { copied: [], warnings: [] };
  }

  const entries = listing.stdout.split("\0").filter((entry) => entry.length > 0);
  const directFiles = entries.filter((entry) => !entry.endsWith("/"));
  const foldedFolders = entries.filter((entry) => entry.endsWith("/"));

  const warnings: string[] = [];
  const candidateFiles = new Set<string>();
  for (const file of directFiles) {
    if (matchWorktreeIncludePath(file, rules, false)) {
      candidateFiles.add(file);
    }
  }

  let visited = 0;
  let scanTruncated = false;

  const walkDirectory = async (
    dirRel: string,
    parentAlreadyIgnored: boolean,
    depth: number,
  ): Promise<ReadonlyArray<{ readonly path: string; readonly needsIgnoreCheck: boolean }>> => {
    if (depth >= MAX_WALK_DEPTH || visited >= MAX_SCANNED_ENTRIES) {
      scanTruncated = true;
      return [];
    }
    const dirSegments = dirRel.replace(/\/+$/u, "").split("/");
    const dirAbs = NodePath.join(input.sourceRoot, ...dirSegments);
    const dirStat = await NodeFs.lstat(dirAbs).catch(() => null);
    if (dirStat === null || !dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      return [];
    }
    const dirents = await NodeFs.readdir(dirAbs, { withFileTypes: true }).catch(() => []);
    const collected: Array<{ readonly path: string; readonly needsIgnoreCheck: boolean }> = [];
    for (const dirent of dirents) {
      if (visited >= MAX_SCANNED_ENTRIES) {
        scanTruncated = true;
        break;
      }
      visited += 1;
      if (
        dirent.isSymbolicLink() ||
        dirent.name.toLowerCase() === ".git" ||
        dirent.name.toLowerCase() === ".jj"
      ) {
        continue;
      }
      const childRel = `${dirRel.replace(/\/+$/u, "")}/${dirent.name}`;
      if (dirent.isDirectory()) {
        if (parentAlreadyIgnored && !shouldDescendIgnoredDirectory(childRel, rules)) {
          continue;
        }
        const nested = await walkDirectory(childRel, parentAlreadyIgnored, depth + 1);
        collected.push(...nested);
      } else if (dirent.isFile()) {
        if (matchWorktreeIncludePath(childRel, rules, false)) {
          collected.push({ path: childRel, needsIgnoreCheck: !parentAlreadyIgnored });
        }
      }
    }
    return collected;
  };

  if (foldedFolders.length > 0) {
    const ignoredFolders = yield* checkIgnored(input.sourceRoot, foldedFolders);
    if (ignoredFolders === null) {
      warnings.push(
        `Skipped scanning ignored directories for ${WORKTREE_INCLUDE_FILENAME}: git check-ignore failed.`,
      );
    } else {
      const filesNeedingSourceIgnoreCheck: string[] = [];
      for (const folder of foldedFolders) {
        const folderWithoutSlash = folder.replace(/\/+$/u, "");
        if (receivedPathRefusal(folderWithoutSlash) !== null) continue;
        const folderIsIgnored = ignoredFolders.has(folder);
        if (folderIsIgnored && !shouldDescendIgnoredDirectory(folderWithoutSlash, rules)) {
          continue;
        }
        const walked = yield* Effect.promise(() =>
          walkDirectory(folderWithoutSlash, folderIsIgnored, 0),
        );
        for (const item of walked) {
          if (item.needsIgnoreCheck) {
            filesNeedingSourceIgnoreCheck.push(item.path);
          } else {
            candidateFiles.add(item.path);
          }
        }
      }
      if (filesNeedingSourceIgnoreCheck.length > 0) {
        const verifiedIgnored = yield* checkIgnored(
          input.sourceRoot,
          filesNeedingSourceIgnoreCheck,
        );
        if (verifiedIgnored !== null) {
          for (const path of filesNeedingSourceIgnoreCheck) {
            if (verifiedIgnored.has(path)) {
              candidateFiles.add(path);
            }
          }
        }
      }
    }
  }

  const safeCandidates = [...candidateFiles]
    .filter(
      (relPath) =>
        receivedPathRefusal(relPath) === null && !isForbiddenWorktreeIncludeFile(relPath),
    )
    .toSorted();

  if (safeCandidates.length === 0) {
    return { copied: [], warnings };
  }

  // Verify every candidate is ALSO ignored in the destination worktree so a
  // file ignored on the source branch can never land as a commit-eligible
  // untracked file on a different destination branch.
  const destinationIgnored = yield* checkIgnored(input.worktreePath, safeCandidates);
  if (destinationIgnored === null) {
    warnings.push(
      `Skipped copying ${WORKTREE_INCLUDE_FILENAME} files: could not verify ignore rules in the new worktree.`,
    );
    return { copied: [], warnings };
  }

  const copied: string[] = [];
  let totalBytes = 0;

  for (const relPath of safeCandidates) {
    if (!destinationIgnored.has(relPath)) {
      continue;
    }
    if (copied.length >= MAX_COPY_FILES) {
      warnings.push(
        `Stopped copying ${WORKTREE_INCLUDE_FILENAME} files after reaching the ${MAX_COPY_FILES}-file safety limit.`,
      );
      break;
    }

    const sourceRead = yield* Effect.promise(() =>
      readRegularFileWithoutSymlinks(input.sourceRoot, relPath, MAX_SINGLE_FILE_BYTES),
    );
    if (!sourceRead.ok) {
      if (sourceRead.reason === "too_large") {
        warnings.push(`Skipped ${relPath} from ${WORKTREE_INCLUDE_FILENAME}: file exceeds 10 MiB.`);
      } else if (sourceRead.reason === "read_error") {
        warnings.push(`Skipped ${relPath} from ${WORKTREE_INCLUDE_FILENAME}: could not read file.`);
      }
      continue;
    }
    const { bytes, mode } = sourceRead;
    if (totalBytes + bytes.byteLength > MAX_TOTAL_COPY_BYTES) {
      warnings.push(
        `Stopped copying ${WORKTREE_INCLUDE_FILENAME} files after reaching the 50 MiB safety limit.`,
      );
      break;
    }

    const writeOutcome = yield* Effect.promise(async () => {
      try {
        await writeReceivedFile(input.worktreePath, relPath, {
          bytes,
          mode: mode || 0o644,
        });
        return "copied" as const;
      } catch (error) {
        if (error instanceof Error && error.message === "exists") {
          return "exists" as const;
        }
        return "failed" as const;
      }
    });

    if (writeOutcome === "copied") {
      copied.push(relPath);
      totalBytes += bytes.byteLength;
    } else if (writeOutcome === "failed") {
      warnings.push(
        `Skipped ${relPath} from ${WORKTREE_INCLUDE_FILENAME}: could not write into worktree.`,
      );
    }
  }

  if (scanTruncated) {
    warnings.push(
      `Some directories matched by ${WORKTREE_INCLUDE_FILENAME} exceeded the scan limit and were skipped.`,
    );
  }

  return { copied, warnings };
});
