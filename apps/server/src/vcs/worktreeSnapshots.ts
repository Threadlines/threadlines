import type { VcsWorktreeSnapshot } from "@threadlines/contracts";
import { sanitizeBranchFragment } from "@threadlines/shared/git";

/**
 * Disjoint Git ref namespace for Threadlines worktree recovery snapshots.
 * Deliberately separate from `refs/threadlines/recovery/<branch>/...` (used by
 * pull reconciliation) and `refs/threadlines/checkpoints/...` so a branch named
 * `worktree/...` can never collide with or be deleted by snapshot cleanup.
 */
export const WORKTREE_SNAPSHOT_REF_PREFIX = "refs/threadlines/worktree-snapshots/";

export const WORKTREE_SNAPSHOT_VERSION = 1;

const FULL_OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;

export interface ParsedWorktreeSnapshot extends VcsWorktreeSnapshot {
  readonly workingTreeSha: string | null;
  readonly indexTreeSha: string | null;
  readonly indexCommitSha: string | null;
  /** Git took it without attributes, and has to put its files back that way. */
  readonly exactBytes: boolean;
  /**
   * True only when this snapshot commit has matching local provenance in
   * `<gitCommonDir>/threadlines-snapshots-meta.json`. Unverified refs (such as
   * refs fetched from an untrusted remote) never have their path reused and
   * never receive `.worktreeinclude` copies.
   */
  readonly trustedLocalProvenance: boolean;
}

export interface WorktreeSnapshotCommitMetadata {
  readonly id: string;
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly workingTreeSha: string;
  readonly indexTreeSha: string | null;
  readonly indexCommitSha: string | null;
  readonly hasWorkingTreeChanges: boolean;
  readonly hasStagedChanges: boolean;
  readonly changedFileCount: number;
  readonly capturedAt: string;
  readonly copyWorktreeInclude: boolean;
  /** Only in a Jujutsu workspace. */
  readonly exactBytes?: boolean;
}

/**
 * Validate that a ref name sits strictly inside the dedicated worktree snapshot
 * namespace and contains no traversal or invalid Git ref characters.
 */
export function isWorktreeSnapshotRefName(refName: string): boolean {
  const trimmed = refName.trim();
  if (!trimmed.startsWith(WORKTREE_SNAPSHOT_REF_PREFIX)) {
    return false;
  }
  const suffix = trimmed.slice(WORKTREE_SNAPSHOT_REF_PREFIX.length);
  if (suffix.length === 0) {
    return false;
  }
  if (
    suffix.startsWith("/") ||
    suffix.endsWith("/") ||
    suffix.includes("//") ||
    suffix.includes("..") ||
    suffix.includes("@{") ||
    /[\0-\x20\x7f~^:?*[\\]/u.test(suffix)
  ) {
    return false;
  }
  const segments = suffix.split("/");
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      !segment.startsWith(".") &&
      !segment.endsWith(".") &&
      !segment.endsWith(".lock"),
  );
}

/** Build a deterministic, Git-safe recovery snapshot ref name. */
export function buildWorktreeSnapshotRefName(input: {
  readonly branch: string | null;
  readonly capturedAt: string;
  readonly id: string;
}): string {
  const branchSegment = input.branch ? sanitizeBranchFragment(input.branch) : "detached";
  const safeBranch = branchSegment.replaceAll("/", "-") || "detached";
  const compactTime = input.capturedAt.replace(/[^0-9]/gu, "").slice(0, 14) || "00000000000000";
  const shortId = input.id.replace(/[^a-z0-9]/giu, "").slice(0, 12) || "snapshot";
  return `${WORKTREE_SNAPSHOT_REF_PREFIX}${safeBranch}/${compactTime}-${shortId}`;
}

function encodeSingleLineTrailerValue(value: string): string {
  return value.replaceAll("\r", " ").replaceAll("\n", " ").trim();
}

export function buildWorktreeSnapshotCommitMessage(meta: WorktreeSnapshotCommitMetadata): string {
  const lines = [
    "Threadlines worktree recovery snapshot",
    "",
    `Threadlines-Snapshot-Version: ${WORKTREE_SNAPSHOT_VERSION}`,
    `Threadlines-Snapshot-Id: ${encodeSingleLineTrailerValue(meta.id)}`,
    `Threadlines-Worktree-Path: ${encodeSingleLineTrailerValue(meta.worktreePath)}`,
    `Threadlines-Branch: ${meta.branch ? encodeSingleLineTrailerValue(meta.branch) : ""}`,
    `Threadlines-Head-Sha: ${meta.headSha ?? ""}`,
    `Threadlines-Working-Tree: ${meta.workingTreeSha}`,
    `Threadlines-Index-Tree: ${meta.indexTreeSha ?? ""}`,
    `Threadlines-Index-Commit: ${meta.indexCommitSha ?? ""}`,
    `Threadlines-Has-Working-Tree-Changes: ${meta.hasWorkingTreeChanges ? "true" : "false"}`,
    `Threadlines-Has-Staged-Changes: ${meta.hasStagedChanges ? "true" : "false"}`,
    `Threadlines-Changed-Files: ${Math.max(0, Math.floor(meta.changedFileCount))}`,
    `Threadlines-Captured-At: ${encodeSingleLineTrailerValue(meta.capturedAt)}`,
    `Threadlines-Copy-Worktree-Include: ${meta.copyWorktreeInclude ? "true" : "false"}`,
    ...(meta.exactBytes === true ? ["Threadlines-Exact-Bytes: true"] : []),
  ];
  return `${lines.join("\n")}\n`;
}

function parseTrailers(contents: string): Map<string, string> {
  const trailers = new Map<string, string>();
  const normalized = contents.replaceAll("\r\n", "\n");
  for (const line of normalized.split("\n")) {
    const colonIndex = line.indexOf(":");
    if (colonIndex <= 0) {
      continue;
    }
    const key = line.slice(0, colonIndex).trim();
    if (!key.startsWith("Threadlines-")) {
      continue;
    }
    trailers.set(key, line.slice(colonIndex + 1).trim());
  }
  return trailers;
}

function parseOptionalOid(raw: string | undefined): string | null {
  if (!raw || raw.length === 0) {
    return null;
  }
  return FULL_OID_PATTERN.test(raw) ? raw.toLowerCase() : null;
}

/**
 * Parse and validate a recovery snapshot commit read from Git. Returns `null`
 * if the ref or commit does not carry a valid Threadlines snapshot header and
 * version, preventing non-snapshot commits from ever being restored or deleted.
 */
export function parseWorktreeSnapshotCommit(input: {
  readonly refName: string;
  readonly commitSha: string;
  readonly treeSha?: string | null;
  readonly contents: string;
  readonly committerIsoDate?: string | null;
}): ParsedWorktreeSnapshot | null {
  if (!isWorktreeSnapshotRefName(input.refName)) {
    return null;
  }
  const commitSha = parseOptionalOid(input.commitSha);
  if (commitSha === null) {
    return null;
  }
  const trailers = parseTrailers(input.contents);
  const version = Number.parseInt(trailers.get("Threadlines-Snapshot-Version") ?? "", 10);
  if (version !== WORKTREE_SNAPSHOT_VERSION) {
    return null;
  }
  const id = trailers.get("Threadlines-Snapshot-Id")?.trim() ?? "";
  const worktreePath = trailers.get("Threadlines-Worktree-Path")?.trim() ?? "";
  if (id.length === 0 || worktreePath.length === 0) {
    return null;
  }
  const rawBranch = trailers.get("Threadlines-Branch")?.trim() ?? "";
  const branch = rawBranch.length > 0 ? rawBranch : null;
  const headSha = parseOptionalOid(trailers.get("Threadlines-Head-Sha"));
  const workingTreeSha =
    parseOptionalOid(trailers.get("Threadlines-Working-Tree")) ??
    parseOptionalOid(input.treeSha ?? undefined);
  const indexTreeSha = parseOptionalOid(trailers.get("Threadlines-Index-Tree"));
  const indexCommitSha = parseOptionalOid(trailers.get("Threadlines-Index-Commit"));
  const hasWorkingTreeChanges = trailers.get("Threadlines-Has-Working-Tree-Changes") === "true";
  const hasStagedChanges = trailers.get("Threadlines-Has-Staged-Changes") === "true";
  const parsedCount = Number.parseInt(trailers.get("Threadlines-Changed-Files") ?? "0", 10);
  const changedFileCount = Number.isFinite(parsedCount) && parsedCount >= 0 ? parsedCount : 0;
  const capturedAt =
    trailers.get("Threadlines-Captured-At")?.trim() ||
    input.committerIsoDate?.trim() ||
    new Date(0).toISOString();
  // Fail closed when unknown: never copy `.worktreeinclude` secrets unless the
  // original worktree explicitly recorded that it allowed them.
  const copyWorktreeInclude = trailers.get("Threadlines-Copy-Worktree-Include") === "true";

  return {
    id,
    refName: input.refName,
    commitSha,
    worktreePath,
    branch,
    headSha,
    workingTreeSha,
    indexTreeSha,
    indexCommitSha,
    hasWorkingTreeChanges,
    hasStagedChanges,
    changedFileCount,
    capturedAt,
    copyWorktreeInclude,
    exactBytes: trailers.get("Threadlines-Exact-Bytes") === "true",
    trustedLocalProvenance: false,
  };
}

export function toPublicWorktreeSnapshot(snapshot: ParsedWorktreeSnapshot): VcsWorktreeSnapshot {
  return {
    id: snapshot.id,
    refName: snapshot.refName,
    commitSha: snapshot.commitSha,
    worktreePath: snapshot.worktreePath,
    branch: snapshot.branch,
    headSha: snapshot.headSha,
    hasWorkingTreeChanges: snapshot.hasWorkingTreeChanges,
    hasStagedChanges: snapshot.hasStagedChanges,
    changedFileCount: snapshot.changedFileCount,
    capturedAt: snapshot.capturedAt,
    copyWorktreeInclude: snapshot.copyWorktreeInclude,
  };
}
