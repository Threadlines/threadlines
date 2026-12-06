import { createHash } from "node:crypto";

import type { PullRequestDiffResult } from "@threadlines/contracts";

/** The patch cap the wire enforces; past it the tail is dropped. */
export const PULL_REQUEST_DIFF_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Internal diff payload returned by providers: extends the wire
 * {@link PullRequestDiffResult} with whether the final retained file was cut
 * mid-file (as opposed to a clean cut at a `diff --git` file boundary).
 */
export interface PullRequestProviderDiff extends PullRequestDiffResult {
  readonly partialLastFile?: boolean;
}

/**
 * Holds a patch to the wire cap, whichever host produced it. The viewer parses
 * whole files, so an over-cap or host-truncated patch is cut back to the last
 * complete `diff --git` block instead of ending mid-hunk. A single file bigger
 * than the cap has no such boundary, so it is cut at its last whole line.
 */
export function capPullRequestDiff(input: {
  readonly patch: string;
  readonly truncated: boolean;
  readonly maxBytes?: number;
}): PullRequestProviderDiff {
  const maxBytes = input.maxBytes ?? PULL_REQUEST_DIFF_MAX_BYTES;
  const buffer = Buffer.from(input.patch, "utf8");
  if (buffer.length <= maxBytes && !input.truncated) {
    return { patch: input.patch, truncated: false };
  }

  const limit = Math.min(buffer.length, maxBytes);
  const fileBoundary = buffer.lastIndexOf("\ndiff --git ", limit - 1, "utf8");
  if (fileBoundary >= 0) {
    return { patch: buffer.subarray(0, fileBoundary + 1).toString("utf8"), truncated: true };
  }

  if (buffer.length <= maxBytes) {
    return { patch: input.patch, truncated: true, partialLastFile: true };
  }

  const lineBoundary = buffer.lastIndexOf("\n", limit - 1, "utf8");
  const cut = lineBoundary >= 0 ? lineBoundary + 1 : limit;
  return {
    patch: buffer.subarray(0, cut).toString("utf8"),
    truncated: true,
    partialLastFile: true,
  };
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim().replace(/\t.*$/u, "");
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"') || trimmed.length < 2) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== "\\" || i + 1 >= inner.length) {
      bytes.push(...Buffer.from(ch ?? "", "utf8"));
      continue;
    }
    const next = inner[i + 1]!;
    if (next >= "0" && next <= "7") {
      const octal = inner.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(octal)) {
        bytes.push(Number.parseInt(octal, 8));
        i += 3;
        continue;
      }
    }
    i += 1;
    switch (next) {
      case "a":
        bytes.push(7);
        break;
      case "b":
        bytes.push(8);
        break;
      case "t":
        bytes.push(9);
        break;
      case "n":
        bytes.push(10);
        break;
      case "v":
        bytes.push(11);
        break;
      case "f":
        bytes.push(12);
        break;
      case "r":
        bytes.push(13);
        break;
      default:
        bytes.push(...Buffer.from(next, "utf8"));
        break;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripSingleDiffPrefix(path: string, prefix: "a/" | "b/"): string {
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function parseDiffGitHeaderPaths(headerLine: string): {
  readonly oldPath: string;
  readonly newPath: string;
} | null {
  const rest = headerLine.slice("diff --git ".length).trim();
  if (rest.length === 0) return null;

  if (rest.startsWith('"')) {
    let i = 1;
    while (i < rest.length) {
      if (rest[i] === "\\") {
        i += 2;
        continue;
      }
      if (rest[i] === '"') {
        i += 1;
        break;
      }
      i += 1;
    }
    const left = unquoteGitPath(rest.slice(0, i));
    const right = unquoteGitPath(rest.slice(i).trim());
    if (left.length === 0 || right.length === 0) return null;
    return {
      oldPath: stripSingleDiffPrefix(left, "a/"),
      newPath: stripSingleDiffPrefix(right, "b/"),
    };
  }

  const separator = rest.indexOf(" b/");
  if (separator > 0) {
    const left = unquoteGitPath(rest.slice(0, separator));
    const right = unquoteGitPath(rest.slice(separator + 1));
    if (left.length > 0 && right.length > 0) {
      return {
        oldPath: stripSingleDiffPrefix(left, "a/"),
        newPath: stripSingleDiffPrefix(right, "b/"),
      };
    }
  }

  const parts = rest.split(/\s+/u);
  if (parts.length < 2) return null;
  const left = unquoteGitPath(parts[0] ?? "");
  const right = unquoteGitPath(parts[1] ?? "");
  if (left.length === 0 || right.length === 0) return null;
  return {
    oldPath: stripSingleDiffPrefix(left, "a/"),
    newPath: stripSingleDiffPrefix(right, "b/"),
  };
}

function stripTrailingCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/**
 * Split a unified git patch into per-file canonical paths and content digests.
 *
 * Text diffs exclude the volatile `index <old>..<new>` line so clean rebases
 * without file changes preserve viewed state, while preserving raw `\r` bytes
 * on content lines so LF/CRLF changes trigger a stale transition. Binary diffs
 * include the `index` line so binary updates invalidate viewed state. A `null`
 * digest means freshness cannot be proved from the returned patch (for example,
 * a withheld header-only block on GitLab or a file truncated mid-patch).
 */
export function extractPullRequestDiffFileDigests(
  patch: string,
  options?: {
    readonly truncated?: boolean;
    /** Explicit indicator from {@link capPullRequestDiff} that the last retained file is partial. */
    readonly partialLastFile?: boolean;
  },
): ReadonlyMap<string, string | null> {
  const starts: number[] = [];
  if (patch.startsWith("diff --git ")) {
    starts.push(0);
  }
  let searchFrom = 0;
  while (searchFrom < patch.length) {
    const found = patch.indexOf("\ndiff --git ", searchFrom);
    if (found < 0) break;
    starts.push(found + 1);
    searchFrom = found + 1;
  }

  const lastFileTruncated =
    options?.partialLastFile ?? (options?.truncated === true && starts.length === 1);

  const digests = new Map<string, string | null>();
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index]!;
    const end = index + 1 < starts.length ? starts[index + 1]! : patch.length;
    const block = patch.slice(start, end);
    const lines = block.split("\n");
    const headerLine = stripTrailingCr(lines[0] ?? "");
    const headerPaths = parseDiffGitHeaderPaths(headerLine);

    let plusPath: string | null = null;
    let minusPath: string | null = null;
    let renameToPath: string | null = null;
    let hasHunk = false;
    let hasIndexLine = false;
    let hasFileHeaderMarkers = false;
    let isBinary = false;
    let isNewOrDeletedOrModeOrRename = false;

    for (let lineIndex = 1; lineIndex < lines.length; lineIndex += 1) {
      const line = stripTrailingCr(lines[lineIndex]!);
      if (line.startsWith("@@ ")) {
        hasHunk = true;
        break;
      }
      if (line.startsWith("index ")) {
        hasIndexLine = true;
      } else if (line.startsWith("+++ ")) {
        hasFileHeaderMarkers = true;
        const raw = unquoteGitPath(line.slice(4));
        if (raw !== "/dev/null") {
          plusPath = stripSingleDiffPrefix(raw, "b/");
        }
      } else if (line.startsWith("--- ")) {
        hasFileHeaderMarkers = true;
        const raw = unquoteGitPath(line.slice(4));
        if (raw !== "/dev/null") {
          minusPath = stripSingleDiffPrefix(raw, "a/");
        }
      } else if (line.startsWith("rename to ")) {
        renameToPath = unquoteGitPath(line.slice("rename to ".length));
        isNewOrDeletedOrModeOrRename = true;
      } else if (
        line.startsWith("rename from ") ||
        line.startsWith("new file mode ") ||
        line.startsWith("deleted file mode ") ||
        line.startsWith("old mode ") ||
        line.startsWith("new mode ") ||
        line.startsWith("copy to ")
      ) {
        isNewOrDeletedOrModeOrRename = true;
      } else if (
        (line.startsWith("Binary files ") && line.endsWith(" differ")) ||
        line === "GIT binary patch"
      ) {
        isBinary = true;
      }
    }

    const canonicalPath =
      plusPath ?? renameToPath ?? minusPath ?? headerPaths?.newPath ?? headerPaths?.oldPath ?? "";
    if (canonicalPath.length === 0) {
      continue;
    }

    const isLastBlock = index === starts.length - 1;
    // A header-only block with no hunks and either no binary/mode/rename status
    // or `---`/`+++` headers without a git `index` hash means the host withheld
    // the file's hunks (for example GitLab too_large/collapsed entries).
    const withheldHunks =
      !hasHunk &&
      !isBinary &&
      (!isNewOrDeletedOrModeOrRename || (hasFileHeaderMarkers && !hasIndexLine));
    if ((lastFileTruncated && isLastBlock) || withheldHunks) {
      digests.set(canonicalPath, null);
      continue;
    }

    const hashableLines = lines.filter((line) => {
      if (!isBinary && stripTrailingCr(line).startsWith("index ")) {
        return false;
      }
      return true;
    });
    const digest = createHash("sha256").update(hashableLines.join("\n")).digest("hex");
    digests.set(canonicalPath, digest);
  }

  return digests;
}
