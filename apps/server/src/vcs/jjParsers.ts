import type { VcsCommitGraphCommit, VcsStatusResult } from "@threadlines/contracts";

export const JJ_FIELD_SEP = "\x1f";
export const JJ_RECORD_SEP = "\x1e";
export const JJ_LIST_SEP = "\x1d";
export const JJ_SUBLIST_SEP = "\x1c";

export const JJ_ROOT_COMMIT_ID = "0000000000000000000000000000000000000000";

export interface ParsedJjRemote {
  readonly name: string;
  readonly url: string;
}

export interface ParsedJjCommitSnapshot {
  readonly commitId: string;
  readonly changeId: string;
  readonly parents: ReadonlyArray<string>;
  readonly parentConflicts: ReadonlyArray<boolean>;
  readonly parentLocalBookmarks: ReadonlyArray<ReadonlyArray<string>>;
  readonly localBookmarks: ReadonlyArray<string>;
  readonly remoteBookmarks: ReadonlyArray<string>;
  readonly tags: ReadonlyArray<string>;
  readonly description: string;
  readonly authorName: string;
  readonly committedAt: string;
  readonly isEmpty: boolean;
  readonly hasConflict: boolean;
  readonly isImmutable: boolean;
  readonly isWorkingCopy: boolean;
}

export interface ParsedJjBookmarkEntry {
  readonly name: string;
  readonly remote: string | null;
  readonly present: boolean;
  readonly conflict: boolean;
  readonly tracked: boolean;
  readonly commitId: string | null;
  readonly isCurrentWorkingCopy: boolean;
}

export interface ParsedJjWorkspaceEntry {
  readonly name: string;
  readonly root: string | null;
  readonly isCurrent: boolean;
  readonly commitId: string | null;
  readonly localBookmarks: ReadonlyArray<string>;
  readonly parentLocalBookmarks: ReadonlyArray<string>;
}

/**
 * Escapes an arbitrary string for use inside a double-quoted Jujutsu revset
 * string literal (`exact:"..."` or `"..."`).
 */
export function escapeJjStringLiteral(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
}

/**
 * Wraps a bookmark name in a safe `bookmarks(exact:"...")` revset expression so
 * names containing `-`, `/`, `.`, `@`, or glob characters never misparse.
 */
export function jjLocalBookmarkRevset(bookmarkName: string): string {
  return `bookmarks(exact:"${escapeJjStringLiteral(bookmarkName)}")`;
}

/**
 * Wraps a remote bookmark in a safe `remote_bookmarks(exact:"...", exact:"...")`
 * revset expression.
 */
export function jjRemoteBookmarkRevset(bookmarkName: string, remoteName: string): string {
  return `remote_bookmarks(exact:"${escapeJjStringLiteral(bookmarkName)}", exact:"${escapeJjStringLiteral(remoteName)}")`;
}

/**
 * Wraps a repository-relative file path in a literal Jujutsu fileset expression
 * (`root-file:"..."`) so paths containing `~`, `:`, `(`, `)`, `|`, `&`,
 * whitespace, or glob characters are never parsed as fileset operators.
 */
export function jjLiteralFilePattern(repoRelativePath: string): string {
  const normalized = (
    process.platform === "win32" ? repoRelativePath.replaceAll("\\", "/") : repoRelativePath
  ).replace(/^\.\/+/u, "");
  return `root-file:"${escapeJjStringLiteral(normalized)}"`;
}

/**
 * Translates a UI/Git-style ref selector (such as `origin/feature/foo`,
 * `refs/remotes/origin/main`, `refs/heads/feature/foo`, `feature/foo`,
 * a 40-char commit SHA, or `@`) into a safe Jujutsu revset expression.
 */
export function toJjRevset(refName: string, knownRemoteNames: ReadonlyArray<string> = []): string {
  const trimmed = refName.trim();
  if (trimmed === "@" || trimmed === "@-" || trimmed === "trunk()" || trimmed === "root()") {
    return trimmed;
  }
  if (/^[0-9a-fA-F]{7,64}$/u.test(trimmed)) {
    return trimmed;
  }
  const sortedRemotes = [...knownRemoteNames].toSorted((a, b) => b.length - a.length);
  if (trimmed.startsWith("refs/remotes/")) {
    const rest = trimmed.slice("refs/remotes/".length);
    for (const remote of sortedRemotes) {
      const prefix = `${remote}/`;
      if (rest.startsWith(prefix) && rest.length > prefix.length) {
        return jjRemoteBookmarkRevset(rest.slice(prefix.length), remote);
      }
    }
    const slash = rest.indexOf("/");
    if (slash > 0 && slash < rest.length - 1) {
      return jjRemoteBookmarkRevset(rest.slice(slash + 1), rest.slice(0, slash));
    }
  }
  if (trimmed.startsWith("refs/heads/")) {
    const localName = trimmed.slice("refs/heads/".length);
    if (localName.length > 0) {
      return jjLocalBookmarkRevset(localName);
    }
  }
  if (trimmed.startsWith("refs/tags/")) {
    const tagName = trimmed.slice("refs/tags/".length);
    if (tagName.length > 0) {
      return `tags(exact:"${escapeJjStringLiteral(tagName)}")`;
    }
  }
  // Explicit Jujutsu remote syntax `<bookmark>@<remote>` when suffix matches a known remote.
  const atIndex = trimmed.lastIndexOf("@");
  if (atIndex > 0 && atIndex < trimmed.length - 1) {
    const maybeBookmark = trimmed.slice(0, atIndex);
    const maybeRemote = trimmed.slice(atIndex + 1);
    if (knownRemoteNames.includes(maybeRemote)) {
      return jjRemoteBookmarkRevset(maybeBookmark, maybeRemote);
    }
  }
  // Git-style remote tracking ref `<remote>/<bookmark>`.
  for (const remote of sortedRemotes) {
    const prefix = `${remote}/`;
    if (trimmed.startsWith(prefix) && trimmed.length > prefix.length) {
      return jjRemoteBookmarkRevset(trimmed.slice(prefix.length), remote);
    }
  }
  return `"${escapeJjStringLiteral(trimmed)}"`;
}

/**
 * Translates a ref name for commands that take a single revision expression,
 * stripping leading `refs/heads/` or `refs/remotes/` prefixes if present.
 */
export function normalizeRefNameForJj(
  refName: string,
  knownRemoteNames: ReadonlyArray<string> = [],
):
  | { readonly kind: "remote"; readonly remote: string; readonly bookmark: string }
  | {
      readonly kind: "local";
      readonly name: string;
    } {
  const trimmed = refName.trim();
  const sortedRemotes = [...knownRemoteNames].toSorted((a, b) => b.length - a.length);
  if (trimmed.startsWith("refs/remotes/")) {
    const rest = trimmed.slice("refs/remotes/".length);
    for (const remote of sortedRemotes) {
      const prefix = `${remote}/`;
      if (rest.startsWith(prefix) && rest.length > prefix.length) {
        return { kind: "remote", remote, bookmark: rest.slice(prefix.length) };
      }
    }
    const slash = rest.indexOf("/");
    if (slash > 0 && slash < rest.length - 1) {
      return { kind: "remote", remote: rest.slice(0, slash), bookmark: rest.slice(slash + 1) };
    }
  }
  if (trimmed.startsWith("refs/heads/")) {
    return { kind: "local", name: trimmed.slice("refs/heads/".length) };
  }
  for (const remote of sortedRemotes) {
    const prefix = `${remote}/`;
    if (trimmed.startsWith(prefix) && trimmed.length > prefix.length) {
      return { kind: "remote", remote, bookmark: trimmed.slice(prefix.length) };
    }
  }
  return { kind: "local", name: trimmed };
}

/**
 * Parses `jj git remote list` output (`<name> <url>` per line).
 */
export function parseJjRemoteList(stdout: string): ReadonlyArray<ParsedJjRemote> {
  const remotes: ParsedJjRemote[] = [];
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const match = /^(\S+)\s+(.+)$/u.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const name = match[1].trim();
    const url = match[2].trim();
    if (name.length > 0 && url.length > 0) {
      remotes.push({ name, url });
    }
  }
  return remotes;
}

/**
 * Normalizes a raw Jujutsu timestamp string (for example
 * `2026-09-01 12:34:56.000 -05:00` or RFC3339) into an ISO-8601 string.
 */
export function normalizeJjTimestamp(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return new Date(0).toISOString();
  }
  // Jujutsu default timestamp format: "YYYY-MM-DD HH:MM:SS.fff ±HH:MM"
  const jjMatch =
    /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s*([+-]\d{2}:?\d{2}|Z)$/u.exec(trimmed);
  if (jjMatch) {
    const [, date, time, rawTz] = jjMatch;
    const tz =
      rawTz === "Z"
        ? "Z"
        : rawTz!.includes(":")
          ? rawTz!
          : `${rawTz!.slice(0, 3)}:${rawTz!.slice(3)}`;
    const isoCandidate = `${date}T${time}${tz}`;
    const parsed = Date.parse(isoCandidate);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  const direct = Date.parse(trimmed);
  if (!Number.isNaN(direct)) {
    return new Date(direct).toISOString();
  }
  return trimmed;
}

/**
 * Template for `jj log --no-graph -T <template>` compatible with jj v0.22–v0.39+.
 * Uses ASCII control-character delimiters rather than `.escape_json()` (added in v0.27).
 */
export const JJ_COMMIT_SNAPSHOT_TEMPLATE =
  [
    "commit_id",
    "change_id",
    'parents.map(|p| p.commit_id()).join(" ")',
    'parents.map(|p| if(p.conflict(), "1", "0")).join(" ")',
    `parents.map(|p| p.local_bookmarks().map(|b| b.name()).join("${JJ_LIST_SEP}")).join("${JJ_SUBLIST_SEP}")`,
    `local_bookmarks.map(|b| b.name()).join("${JJ_LIST_SEP}")`,
    `remote_bookmarks.map(|b| b.remote() ++ "/" ++ b.name()).join("${JJ_LIST_SEP}")`,
    `tags.map(|t| t.name()).join("${JJ_LIST_SEP}")`,
    "author.name()",
    "committer.timestamp()",
    'if(empty, "1", "0")',
    'if(conflict, "1", "0")',
    'if(immutable, "1", "0")',
    'if(current_working_copy, "1", "0")',
    "description",
  ].join(` ++ "${JJ_FIELD_SEP}" ++ `) + ` ++ "${JJ_RECORD_SEP}"`;

function splitNonEmpty(value: string, sep: string): ReadonlyArray<string> {
  if (value.length === 0) return [];
  return value.split(sep).filter((item) => item.length > 0);
}

/**
 * Filters out Jujutsu's internal synthetic `git/<name>` remote bookmarks
 * exposed in colocated repositories.
 */
function filterRealRemoteBookmarks(entries: ReadonlyArray<string>): ReadonlyArray<string> {
  return entries.filter((entry) => !entry.startsWith("git/"));
}

export function parseJjCommitSnapshots(stdout: string): ReadonlyArray<ParsedJjCommitSnapshot> {
  const records = stdout.split(JJ_RECORD_SEP);
  const snapshots: ParsedJjCommitSnapshot[] = [];
  for (const record of records) {
    if (record.length === 0) continue;
    const fields = record.split(JJ_FIELD_SEP);
    if (fields.length < 15) continue;
    const commitId = fields[0]?.trim() ?? "";
    const changeId = fields[1]?.trim() ?? "";
    if (commitId.length === 0 || changeId.length === 0) continue;
    const parents = splitNonEmpty(fields[2]?.trim() ?? "", " ").filter(
      (id) => id !== JJ_ROOT_COMMIT_ID,
    );
    const parentConflicts = splitNonEmpty(fields[3]?.trim() ?? "", " ").map((flag) => flag === "1");
    const rawParentBookmarks = fields[4] ?? "";
    const parentLocalBookmarks =
      rawParentBookmarks.length === 0
        ? []
        : rawParentBookmarks
            .split(JJ_SUBLIST_SEP)
            .map((entry) => splitNonEmpty(entry, JJ_LIST_SEP));
    const localBookmarks = splitNonEmpty(fields[5] ?? "", JJ_LIST_SEP);
    const remoteBookmarks = filterRealRemoteBookmarks(splitNonEmpty(fields[6] ?? "", JJ_LIST_SEP));
    const tags = splitNonEmpty(fields[7] ?? "", JJ_LIST_SEP);
    const authorName = fields[8] ?? "";
    const committedAt = normalizeJjTimestamp(fields[9] ?? "");
    const isEmpty = fields[10] === "1";
    const hasConflict = fields[11] === "1";
    const isImmutable = fields[12] === "1";
    const isWorkingCopy = fields[13] === "1";
    // Rejoin in case description itself contained `\x1f`.
    const description = fields.slice(14).join(JJ_FIELD_SEP);

    snapshots.push({
      commitId,
      changeId,
      parents,
      parentConflicts,
      parentLocalBookmarks,
      localBookmarks,
      remoteBookmarks,
      tags,
      description,
      authorName,
      committedAt,
      isEmpty,
      hasConflict,
      isImmutable,
      isWorkingCopy,
    });
  }
  return snapshots;
}

export function splitDescriptionSubjectAndBody(description: string): {
  readonly subject: string;
  readonly body: string;
  readonly message: string;
} {
  const normalized = description.replace(/\r\n/gu, "\n").trimEnd();
  if (normalized.length === 0) {
    return { subject: "", body: "", message: "" };
  }
  const newlineIndex = normalized.indexOf("\n");
  if (newlineIndex === -1) {
    return { subject: normalized, body: "", message: normalized };
  }
  const subject = normalized.slice(0, newlineIndex).trimEnd();
  const body = normalized.slice(newlineIndex + 1).replace(/^\n+/u, "");
  return { subject, body, message: normalized };
}

export function toVcsCommitGraphCommit(snapshot: ParsedJjCommitSnapshot): VcsCommitGraphCommit {
  const { subject } = splitDescriptionSubjectAndBody(snapshot.description);
  const refs: string[] = [
    ...snapshot.localBookmarks,
    ...snapshot.remoteBookmarks.map((remoteRef) => `refs/remotes/${remoteRef}`),
    ...snapshot.tags.map((tag) => `refs/tags/${tag}`),
  ];
  return {
    sha: snapshot.commitId,
    shortSha: snapshot.commitId.slice(0, 8),
    parents: [...snapshot.parents],
    refs,
    subject,
    authorName: snapshot.authorName,
    committedAt: snapshot.committedAt,
    changeId: snapshot.changeId,
    shortChangeId: snapshot.changeId.slice(0, 8),
    isWorkingCopy: snapshot.isWorkingCopy,
    isImmutable: snapshot.isImmutable,
    isEmpty: snapshot.isEmpty,
    hasConflict: snapshot.hasConflict,
  };
}

/**
 * Template for `jj bookmark list --all-remotes -T <template>` (CommitRef).
 * Works across jj v0.22–v0.39+.
 */
export const JJ_BOOKMARK_LIST_TEMPLATE =
  [
    "name",
    "remote",
    'if(present, "1", "0")',
    'if(conflict, "1", "0")',
    'if(tracked, "1", "0")',
    'if(normal_target, normal_target.commit_id(), "")',
    'if(normal_target, if(normal_target.current_working_copy(), "1", "0"), "0")',
  ].join(` ++ "${JJ_FIELD_SEP}" ++ `) + ` ++ "${JJ_RECORD_SEP}"`;

export function parseJjBookmarkList(stdout: string): ReadonlyArray<ParsedJjBookmarkEntry> {
  const entries: ParsedJjBookmarkEntry[] = [];
  for (const record of stdout.split(JJ_RECORD_SEP)) {
    if (record.length === 0) continue;
    const fields = record.split(JJ_FIELD_SEP);
    if (fields.length < 7) continue;
    const name = fields[0]?.trim() ?? "";
    if (name.length === 0) continue;
    const rawRemote = fields[1]?.trim() ?? "";
    const remote = rawRemote.length > 0 ? rawRemote : null;
    // Skip Jujutsu's internal colocated `@git` pseudo-remote.
    if (remote === "git") continue;
    const present = fields[2] === "1";
    const conflict = fields[3] === "1";
    const tracked = fields[4] === "1";
    const rawCommitId = fields[5]?.trim() ?? "";
    const commitId =
      rawCommitId.length > 0 && rawCommitId !== JJ_ROOT_COMMIT_ID ? rawCommitId : null;
    const isCurrentWorkingCopy = fields[6] === "1";
    entries.push({
      name,
      remote,
      present,
      conflict,
      tracked,
      commitId,
      isCurrentWorkingCopy,
    });
  }
  return entries;
}

/** Template for `jj workspace list -T <template>` on jj v0.38+ (with `.root()`). */
export const JJ_WORKSPACE_LIST_TEMPLATE_WITH_ROOT =
  [
    "name",
    'if(root(), root(), "")',
    'if(current_workspace, "1", "0")',
    "target.commit_id()",
    `target.local_bookmarks().map(|b| b.name()).join("${JJ_LIST_SEP}")`,
    `target.parents().map(|p| p.local_bookmarks().map(|b| b.name()).join("${JJ_LIST_SEP}")).join("${JJ_SUBLIST_SEP}")`,
  ].join(` ++ "${JJ_FIELD_SEP}" ++ `) + ` ++ "${JJ_RECORD_SEP}"`;

/** Universal template for `jj workspace list -T <template>` on jj v0.32–v0.37. */
export const JJ_WORKSPACE_LIST_TEMPLATE_UNIVERSAL =
  [
    "name",
    '""',
    'if(target.current_working_copy(), "1", "0")',
    "target.commit_id()",
    `target.local_bookmarks().map(|b| b.name()).join("${JJ_LIST_SEP}")`,
    `target.parents().map(|p| p.local_bookmarks().map(|b| b.name()).join("${JJ_LIST_SEP}")).join("${JJ_SUBLIST_SEP}")`,
  ].join(` ++ "${JJ_FIELD_SEP}" ++ `) + ` ++ "${JJ_RECORD_SEP}"`;

export function parseJjWorkspaceList(stdout: string): ReadonlyArray<ParsedJjWorkspaceEntry> {
  const entries: ParsedJjWorkspaceEntry[] = [];
  for (const record of stdout.split(JJ_RECORD_SEP)) {
    if (record.length === 0) continue;
    const fields = record.split(JJ_FIELD_SEP);
    if (fields.length < 5) continue;
    const name = fields[0]?.trim() ?? "";
    if (name.length === 0) continue;
    const rawRoot = fields[1]?.trim() ?? "";
    const root = rawRoot.length > 0 ? rawRoot : null;
    const isCurrent = fields[2] === "1";
    const rawCommitId = fields[3]?.trim() ?? "";
    const commitId =
      rawCommitId.length > 0 && rawCommitId !== JJ_ROOT_COMMIT_ID ? rawCommitId : null;
    const localBookmarks = splitNonEmpty(fields[4] ?? "", JJ_LIST_SEP);
    const rawParentGroups = fields[5] ?? "";
    const parentGroups =
      rawParentGroups.length === 0
        ? []
        : rawParentGroups.split(JJ_SUBLIST_SEP).map((g) => splitNonEmpty(g, JJ_LIST_SEP));
    const parentLocalBookmarks = parentGroups.length === 1 ? (parentGroups[0] ?? []) : [];
    entries.push({
      name,
      root,
      isCurrent,
      commitId,
      localBookmarks,
      parentLocalBookmarks,
    });
  }
  return entries;
}

/**
 * Parses default plain-text `jj workspace list` output for `jj` v0.22–v0.31
 * (which predates `-T` / `--template` on `workspace list`).
 */
export function parseJjWorkspaceListPlain(
  stdout: string,
  currentCommitId: string | null = null,
): ReadonlyArray<ParsedJjWorkspaceEntry> {
  const entries: ParsedJjWorkspaceEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const colonIndex = line.indexOf(":");
    if (colonIndex <= 0) continue;
    const name = line.slice(0, colonIndex).trim();
    if (name.length === 0) continue;
    const rest = line.slice(colonIndex + 1).trim();
    const tokens = rest.split(/\s+/u).filter((t) => t.length > 0);
    const maybeCommitPrefix =
      tokens[1] && /^[0-9a-fA-F]{7,64}$/u.test(tokens[1]) ? tokens[1] : null;
    const isCurrent =
      currentCommitId !== null &&
      maybeCommitPrefix !== null &&
      currentCommitId.toLowerCase().startsWith(maybeCommitPrefix.toLowerCase());
    entries.push({
      name,
      root: null,
      isCurrent,
      commitId: maybeCommitPrefix,
      localBookmarks: [],
      parentLocalBookmarks: [],
    });
  }
  return entries;
}

function unquoteGitDiffPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (next >= "0" && next <= "7") {
        const octal = inner.slice(i + 1, i + 4);
        if (/^[0-7]{3}$/u.test(octal)) {
          bytes.push(Number.parseInt(octal, 8));
          i += 3;
          continue;
        }
      }
      i += 1;
      switch (next) {
        case "n":
          bytes.push(0x0a);
          break;
        case "r":
          bytes.push(0x0d);
          break;
        case "t":
          bytes.push(0x09);
          break;
        case "\\":
          bytes.push(0x5c);
          break;
        case '"':
          bytes.push(0x22);
          break;
        default:
          bytes.push(...Buffer.from(next, "utf8"));
      }
    } else {
      bytes.push(...Buffer.from(ch, "utf8"));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripDiffPrefix(raw: string, prefix: "a/" | "b/"): string {
  const unquoted = unquoteGitDiffPath(raw);
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

function parseDiffGitHeaderPaths(headerLine: string): {
  readonly oldPath: string;
  readonly newPath: string;
} | null {
  const rest = headerLine.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    // Quoted left path: find closing unescaped quote.
    let endLeft = 1;
    while (endLeft < rest.length) {
      if (rest[endLeft] === "\\" && endLeft + 1 < rest.length) {
        endLeft += 2;
        continue;
      }
      if (rest[endLeft] === '"') {
        break;
      }
      endLeft += 1;
    }
    const left = rest.slice(0, endLeft + 1);
    const right = rest.slice(endLeft + 1).trim();
    if (right.length === 0) return null;
    return {
      oldPath: stripDiffPrefix(left, "a/"),
      newPath: stripDiffPrefix(right, "b/"),
    };
  }
  // Exact equal-path midpoint match handles paths containing ` b/` without ambiguity.
  if (rest.startsWith("a/") && rest.length >= 5 && (rest.length - 5) % 2 === 0) {
    const pathLen = (rest.length - 5) / 2;
    const leftCandidate = rest.slice(2, 2 + pathLen);
    if (
      pathLen > 0 &&
      rest.slice(2 + pathLen, 5 + pathLen) === " b/" &&
      rest.slice(5 + pathLen) === leftCandidate
    ) {
      return { oldPath: leftCandidate, newPath: leftCandidate };
    }
  }
  // Fallback when right side is quoted (`a/foo "b/bar"`).
  const quotedRightIdx = rest.indexOf(' "b/');
  if (quotedRightIdx !== -1) {
    return {
      oldPath: stripDiffPrefix(rest.slice(0, quotedRightIdx), "a/"),
      newPath: stripDiffPrefix(rest.slice(quotedRightIdx + 1), "b/"),
    };
  }
  const splitMatch = /^a\/(.+?)\s+b\/(.+)$/u.exec(rest);
  if (splitMatch?.[1] && splitMatch[2]) {
    return { oldPath: splitMatch[1], newPath: splitMatch[2] };
  }
  return null;
}

export type JjWorkingTreeStatus = VcsStatusResult["workingTree"];
export type JjWorkingTreeFile = JjWorkingTreeStatus["files"][number];

/**
 * Parses `jj diff --git` output into `VcsStatusResult["workingTree"]` with
 * exact per-file status, rename origin, and line counts (`indexStatus: null`,
 * `staged*: 0`, `unstaged*: count`).
 */
export function parseJjGitDiffToWorkingTree(diffText: string): JjWorkingTreeStatus {
  const files: JjWorkingTreeFile[] = [];
  let totalInsertions = 0;
  let totalDeletions = 0;

  let current: {
    oldPath: string;
    newPath: string;
    kind: "added" | "modified" | "deleted" | "renamed";
    renameFrom: string | null;
    renameTo: string | null;
    insertions: number;
    deletions: number;
    inHunk: boolean;
  } | null = null;

  const flush = () => {
    if (!current) return;
    const path =
      current.renameTo ?? (current.kind === "deleted" ? current.oldPath : current.newPath);
    const originalPath =
      current.kind === "renamed" ? (current.renameFrom ?? current.oldPath) : null;
    if (path.length > 0) {
      files.push({
        path,
        ...(originalPath !== null ? { originalPath } : {}),
        indexStatus: null,
        worktreeStatus: current.kind,
        insertions: current.insertions,
        deletions: current.deletions,
        stagedInsertions: 0,
        stagedDeletions: 0,
        unstagedInsertions: current.insertions,
        unstagedDeletions: current.deletions,
      });
      totalInsertions += current.insertions;
      totalDeletions += current.deletions;
    }
    current = null;
  };

  for (const line of diffText.split(/\r?\n/u)) {
    if (line.startsWith("diff --git ")) {
      flush();
      const parsed = parseDiffGitHeaderPaths(line);
      if (parsed) {
        current = {
          oldPath: parsed.oldPath,
          newPath: parsed.newPath,
          kind: "modified",
          renameFrom: null,
          renameTo: null,
          insertions: 0,
          deletions: 0,
          inHunk: false,
        };
      }
      continue;
    }
    if (!current) continue;
    if (!current.inHunk) {
      if (line.startsWith("new file mode ")) {
        current.kind = "added";
        continue;
      }
      if (line.startsWith("deleted file mode ")) {
        current.kind = "deleted";
        continue;
      }
      if (line.startsWith("rename from ")) {
        current.kind = "renamed";
        current.renameFrom = unquoteGitDiffPath(line.slice("rename from ".length));
        continue;
      }
      if (line.startsWith("rename to ")) {
        current.kind = "renamed";
        current.renameTo = unquoteGitDiffPath(line.slice("rename to ".length));
        continue;
      }
      if (line.startsWith("@@ ")) {
        current.inHunk = true;
        continue;
      }
      continue;
    }
    if (line.startsWith("@@ ")) {
      continue;
    }
    if (line.startsWith("+")) {
      current.insertions += 1;
    } else if (line.startsWith("-")) {
      current.deletions += 1;
    }
  }
  flush();

  return {
    files,
    insertions: totalInsertions,
    deletions: totalDeletions,
  };
}

/**
 * Fallback parser for `jj diff --summary` when `--git` output exceeds the
 * byte limit (`M path`, `A path`, `D path`, `R {old => new}`).
 */
export function parseJjDiffSummaryToWorkingTree(summaryText: string): JjWorkingTreeStatus {
  const files: JjWorkingTreeFile[] = [];
  for (const rawLine of summaryText.split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    if (line.length < 3) continue;
    const code = line[0];
    const rest = line.slice(2).trim();
    if (rest.length === 0) continue;
    if (code === "A") {
      files.push({
        path: rest,
        indexStatus: null,
        worktreeStatus: "added",
        insertions: 0,
        deletions: 0,
        stagedInsertions: 0,
        stagedDeletions: 0,
        unstagedInsertions: 0,
        unstagedDeletions: 0,
      });
    } else if (code === "D") {
      files.push({
        path: rest,
        indexStatus: null,
        worktreeStatus: "deleted",
        insertions: 0,
        deletions: 0,
        stagedInsertions: 0,
        stagedDeletions: 0,
        unstagedInsertions: 0,
        unstagedDeletions: 0,
      });
    } else if (code === "R" || code === "C") {
      const braceMatch = /^(.*)\{(.+?) => (.+?)\}(.*)$/u.exec(rest);
      const originalPath = braceMatch
        ? `${braceMatch[1]}${braceMatch[2]}${braceMatch[4]}`.replaceAll("//", "/")
        : null;
      const newPath = braceMatch
        ? `${braceMatch[1]}${braceMatch[3]}${braceMatch[4]}`.replaceAll("//", "/")
        : rest;
      files.push({
        path: newPath,
        ...(originalPath !== null ? { originalPath } : {}),
        indexStatus: null,
        worktreeStatus: code === "R" ? "renamed" : "added",
        insertions: 0,
        deletions: 0,
        stagedInsertions: 0,
        stagedDeletions: 0,
        unstagedInsertions: 0,
        unstagedDeletions: 0,
      });
    } else if (code === "M") {
      files.push({
        path: rest,
        indexStatus: null,
        worktreeStatus: "modified",
        insertions: 0,
        deletions: 0,
        stagedInsertions: 0,
        stagedDeletions: 0,
        unstagedInsertions: 0,
        unstagedDeletions: 0,
      });
    }
  }
  return { files, insertions: 0, deletions: 0 };
}

/**
 * Parses `jj resolve --list` output (`<path>    <N>-sided conflict...`) into
 * normalized repository-relative conflicted file paths.
 */
export function parseJjResolveList(stdout: string): ReadonlyArray<string> {
  const paths: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const trimmed = rawLine.trimEnd();
    if (trimmed.length === 0) continue;
    const match = /^(.*?)\s+\d+-sided\s+conflict\b/u.exec(trimmed);
    const rawPath = match?.[1]?.trim() ?? trimmed.split(/\s{2,}/u)[0]?.trim() ?? "";
    if (rawPath.length > 0) {
      paths.push(unquoteGitDiffPath(rawPath).replaceAll("\\", "/"));
    }
  }
  return paths;
}

/**
 * Selects the active local bookmark for a Jujutsu workspace given the bookmarks
 * on `@`, the bookmarks on `@-` (when `@` has a single parent), the default
 * bookmark name, and any explicitly recorded active bookmark hint.
 */
export function selectActiveJjBookmark(input: {
  readonly bookmarksOnWorkingCopy: ReadonlyArray<string>;
  readonly bookmarksOnParent: ReadonlyArray<string>;
  readonly recordedActiveBookmark: string | null;
  readonly defaultBookmarkName: string | null;
}): { readonly bookmark: string | null; readonly position: "working-copy" | "parent" | null } {
  const pickFrom = (candidates: ReadonlyArray<string>): string | null => {
    if (candidates.length === 0) return null;
    if (
      input.recordedActiveBookmark !== null &&
      candidates.includes(input.recordedActiveBookmark)
    ) {
      return input.recordedActiveBookmark;
    }
    if (candidates.length === 1) {
      return candidates[0] ?? null;
    }
    // Prefer a non-default bookmark when both `main` and a feature bookmark share the same tip.
    const nonDefault = candidates.filter((name) => name !== input.defaultBookmarkName);
    const pool = nonDefault.length > 0 ? nonDefault : candidates;
    return [...pool].toSorted((a, b) => a.localeCompare(b))[0] ?? null;
  };

  // Explicit hint wins across `@` and `@-` so selecting `feature` on `@-` is preserved.
  if (input.recordedActiveBookmark !== null) {
    if (input.bookmarksOnWorkingCopy.includes(input.recordedActiveBookmark)) {
      return { bookmark: input.recordedActiveBookmark, position: "working-copy" };
    }
    if (input.bookmarksOnParent.includes(input.recordedActiveBookmark)) {
      return { bookmark: input.recordedActiveBookmark, position: "parent" };
    }
  }

  const onWc = pickFrom(input.bookmarksOnWorkingCopy);
  if (onWc !== null) {
    return { bookmark: onWc, position: "working-copy" };
  }
  const onParent = pickFrom(input.bookmarksOnParent);
  if (onParent !== null) {
    return { bookmark: onParent, position: "parent" };
  }
  return { bookmark: null, position: null };
}
