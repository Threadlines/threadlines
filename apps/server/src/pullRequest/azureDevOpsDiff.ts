import { parseDiffFromFile, type FileDiffMetadata } from "@pierre/diffs";
import yauzl from "yauzl";

import {
  capPullRequestDiff,
  PULL_REQUEST_DIFF_MAX_BYTES,
  type PullRequestProviderDiff,
} from "./pullRequestDiff.ts";

/** Maximum compressed ZIP size requested in a single blob batch. */
export const AZURE_DEVOPS_BLOB_ZIP_MAX_BYTES = 16 * 1024 * 1024;
/** Maximum uncompressed bytes for a single file blob before treating it as an oversized binary/large placeholder. */
export const AZURE_DEVOPS_BLOB_ENTRY_MAX_BYTES = 512 * 1024;
/** Maximum total uncompressed bytes across one ZIP batch before bisecting the batch. */
export const AZURE_DEVOPS_BLOB_ZIP_TOTAL_UNCOMPRESSED_MAX_BYTES = 24 * 1024 * 1024;
/** Number of blob SHA-1s requested per batch before any bisection. */
export const AZURE_DEVOPS_BLOB_BATCH_SIZE = 50;
/** Prefix byte window inspected for NUL bytes, matching Git's binary sniff heuristic. */
const BINARY_SNIFF_BYTES = 8 * 1024;
const ZERO_OBJECT_ID = "0000000";
const GIT_SHA1_PATTERN = /^[0-9a-f]{40}$/i;

export class AzureDevOpsZipSizeLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AzureDevOpsZipSizeLimitError";
  }
}

export interface ExtractedAzureDevOpsBlob {
  readonly bytes: Buffer;
  /** True when the blob exceeded the per-file text diff limit and should render as a placeholder. */
  readonly oversized: boolean;
}

export interface AzureDevOpsDiffChange {
  readonly kind: "add" | "delete" | "edit" | "rename";
  /** Repo-relative path without a leading slash. */
  readonly path: string;
  /** Previous repo-relative path for renames (without a leading slash). */
  readonly oldPath: string;
  readonly oldObjectId: string | null;
  readonly newObjectId: string | null;
}

export function isValidGitBlobSha(value: string | null | undefined): value is string {
  return typeof value === "string" && GIT_SHA1_PATTERN.test(value.trim());
}

/**
 * Extracts verified Git blob entries from an Azure DevOps `POST .../blobs`
 * ZIP archive. Entry names must match the requested 40-char hex SHA-1s; entries
 * larger than `maxEntryBytes` are flagged as `oversized` without loading them
 * into memory so a single huge asset never hides other files in the batch.
 */
export async function extractAzureDevOpsBlobsFromZip(
  zipBytes: Buffer,
  expectedObjectIds: ReadonlySet<string>,
  options?: {
    readonly maxEntryBytes?: number;
    readonly maxTotalUncompressedBytes?: number;
  },
): Promise<ReadonlyMap<string, ExtractedAzureDevOpsBlob>> {
  const maxEntryBytes = options?.maxEntryBytes ?? AZURE_DEVOPS_BLOB_ENTRY_MAX_BYTES;
  const maxTotalUncompressedBytes =
    options?.maxTotalUncompressedBytes ?? AZURE_DEVOPS_BLOB_ZIP_TOTAL_UNCOMPRESSED_MAX_BYTES;

  const expectedLower = new Set<string>();
  for (const id of expectedObjectIds) {
    if (isValidGitBlobSha(id)) {
      expectedLower.add(id.toLowerCase());
    }
  }

  const zip = await yauzl.fromBufferPromise(zipBytes, {
    lazyEntries: true,
    autoClose: false,
    decodeStrings: true,
    validateEntrySizes: true,
  });

  try {
    const maxAllowedEntries = Math.max(expectedLower.size * 2, 1_000);
    if (zip.entryCount > maxAllowedEntries) {
      throw new Error("Azure DevOps blob archive contains more entries than expected.");
    }

    const extracted = new Map<string, ExtractedAzureDevOpsBlob>();
    let totalUncompressed = 0;

    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      if (name.endsWith("/") || !GIT_SHA1_PATTERN.test(name)) {
        continue;
      }
      const key = name.toLowerCase();
      if (!expectedLower.has(key) || extracted.has(key)) {
        continue;
      }
      if (entry.uncompressedSize > maxEntryBytes) {
        extracted.set(key, { bytes: Buffer.alloc(0), oversized: true });
        continue;
      }

      const stream = await zip.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      let entrySize = 0;
      let oversized = false;

      for await (const rawChunk of stream as AsyncIterable<Buffer | Uint8Array>) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        entrySize += chunk.byteLength;
        if (entrySize > maxEntryBytes) {
          oversized = true;
          stream.destroy();
          break;
        }
        totalUncompressed += chunk.byteLength;
        if (totalUncompressed > maxTotalUncompressedBytes) {
          stream.destroy();
          throw new AzureDevOpsZipSizeLimitError(
            `Azure DevOps blob archive exceeded the ${maxTotalUncompressedBytes}-byte uncompressed limit.`,
          );
        }
        chunks.push(chunk);
      }

      extracted.set(
        key,
        oversized
          ? { bytes: Buffer.alloc(0), oversized: true }
          : { bytes: Buffer.concat(chunks), oversized: false },
      );
    }

    return extracted;
  } finally {
    zip.close();
  }
}

function isBinaryBuffer(bytes: Buffer): boolean {
  const sampleLength = Math.min(bytes.byteLength, BINARY_SNIFF_BYTES);
  for (let index = 0; index < sampleLength; index += 1) {
    if (bytes[index] === 0) {
      return true;
    }
  }
  return false;
}

function needsGitQuoting(value: string): boolean {
  if (value.includes(" ")) {
    return true;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code < 0x20 ||
      code === 0x7f ||
      code > 0x7e ||
      value[index] === '"' ||
      value[index] === "\\"
    ) {
      return true;
    }
  }
  return false;
}

/** Formats a path using standard Git C-style quoting when required. */
export function quoteGitPath(path: string): string {
  if (!needsGitQuoting(path)) {
    return path;
  }
  const bytes = Buffer.from(path, "utf8");
  let out = '"';
  for (const byte of bytes) {
    switch (byte) {
      case 0x07:
        out += "\\a";
        break;
      case 0x08:
        out += "\\b";
        break;
      case 0x09:
        out += "\\t";
        break;
      case 0x0a:
        out += "\\n";
        break;
      case 0x0b:
        out += "\\v";
        break;
      case 0x0c:
        out += "\\f";
        break;
      case 0x0d:
        out += "\\r";
        break;
      case 0x22:
        out += '\\"';
        break;
      case 0x5c:
        out += "\\\\";
        break;
      default:
        if (byte < 0x20 || byte >= 0x7f) {
          out += `\\${byte.toString(8).padStart(3, "0")}`;
        } else {
          out += String.fromCharCode(byte);
        }
        break;
    }
  }
  out += '"';
  return out;
}

function formatPrefixedGitPath(prefix: "a/" | "b/", path: string): string {
  return quoteGitPath(`${prefix}${path}`);
}

function shortObjectId(objectId: string | null): string {
  if (!objectId || !isValidGitBlobSha(objectId)) {
    return ZERO_OBJECT_ID;
  }
  return objectId.toLowerCase().slice(0, 12);
}

function stripTrailingLf(line: string): string {
  return line.endsWith("\n") ? line.slice(0, -1) : line;
}

function appendSerializedHunks(target: string[], fileDiff: FileDiffMetadata): void {
  for (const hunk of fileDiff.hunks) {
    const header = hunk.hunkSpecs
      ? hunk.hunkSpecs.replace(/\r?\n$/u, "")
      : `@@ -${hunk.deletionStart},${hunk.deletionCount} +${hunk.additionStart},${hunk.additionCount} @@`;
    target.push(header);

    for (let segmentIndex = 0; segmentIndex < hunk.hunkContent.length; segmentIndex += 1) {
      const segment = hunk.hunkContent[segmentIndex]!;
      const isLastSegment = segmentIndex === hunk.hunkContent.length - 1;

      if (segment.type === "context") {
        for (let offset = 0; offset < segment.lines; offset += 1) {
          const line =
            fileDiff.additionLines[segment.additionLineIndex + offset] ??
            fileDiff.deletionLines[segment.deletionLineIndex + offset] ??
            "";
          target.push(` ${stripTrailingLf(line)}`);
        }
        if (isLastSegment && (hunk.noEOFCRDeletions || hunk.noEOFCRAdditions)) {
          target.push("\\ No newline at end of file");
        }
        continue;
      }

      for (let offset = 0; offset < segment.deletions; offset += 1) {
        const line = fileDiff.deletionLines[segment.deletionLineIndex + offset] ?? "";
        target.push(`-${stripTrailingLf(line)}`);
      }
      if (isLastSegment && segment.deletions > 0 && hunk.noEOFCRDeletions) {
        target.push("\\ No newline at end of file");
      }

      for (let offset = 0; offset < segment.additions; offset += 1) {
        const line = fileDiff.additionLines[segment.additionLineIndex + offset] ?? "";
        target.push(`+${stripTrailingLf(line)}`);
      }
      if (isLastSegment && segment.additions > 0 && hunk.noEOFCRAdditions) {
        target.push("\\ No newline at end of file");
      }
    }
  }
}

function buildFileDiffBlock(
  change: AzureDevOpsDiffChange,
  blobs: ReadonlyMap<string, ExtractedAzureDevOpsBlob>,
): string {
  const oldPath = change.oldPath;
  const newPath = change.path;
  const oldPrefixed = formatPrefixedGitPath("a/", oldPath);
  const newPrefixed = formatPrefixedGitPath("b/", newPath);
  const oldShort = shortObjectId(change.oldObjectId);
  const newShort = shortObjectId(change.newObjectId);

  const oldBlob = change.oldObjectId ? (blobs.get(change.oldObjectId.toLowerCase()) ?? null) : null;
  const newBlob = change.newObjectId ? (blobs.get(change.newObjectId.toLowerCase()) ?? null) : null;

  const header: string[] = [`diff --git ${oldPrefixed} ${newPrefixed}`];

  const isRename = change.kind === "rename" && oldPath !== newPath;
  const oldMissing = change.kind !== "add" && oldBlob === null;
  const newMissing = change.kind !== "delete" && newBlob === null;

  // When a required blob could not be fetched at all, omit the `index` hash
  // alongside `---`/`+++` so viewed-file freshness marks the file unknown
  // (`null` digest) rather than hashing an empty placeholder as unchanged.
  if (oldMissing || newMissing) {
    if (change.kind === "add") {
      header.push("new file mode 100644");
    } else if (change.kind === "delete") {
      header.push("deleted file mode 100644");
    } else if (isRename) {
      header.push(`rename from ${quoteGitPath(oldPath)}`);
      header.push(`rename to ${quoteGitPath(newPath)}`);
    }
    header.push(`--- ${change.kind === "add" ? "/dev/null" : oldPrefixed}`);
    header.push(`+++ ${change.kind === "delete" ? "/dev/null" : newPrefixed}`);
    return `${header.join("\n")}\n`;
  }

  const isBinaryOrOversized =
    oldBlob?.oversized === true ||
    newBlob?.oversized === true ||
    (oldBlob !== null && isBinaryBuffer(oldBlob.bytes)) ||
    (newBlob !== null && isBinaryBuffer(newBlob.bytes));

  if (isBinaryOrOversized) {
    if (change.kind === "add") {
      header.push("new file mode 100644");
      header.push(`index ${ZERO_OBJECT_ID}..${newShort}`);
    } else if (change.kind === "delete") {
      header.push("deleted file mode 100644");
      header.push(`index ${oldShort}..${ZERO_OBJECT_ID}`);
    } else {
      if (isRename) {
        const identical =
          change.oldObjectId !== null &&
          change.newObjectId !== null &&
          change.oldObjectId.toLowerCase() === change.newObjectId.toLowerCase();
        header.push(`similarity index ${identical ? "100" : "50"}%`);
        header.push(`rename from ${quoteGitPath(oldPath)}`);
        header.push(`rename to ${quoteGitPath(newPath)}`);
        if (identical) {
          header.push(`index ${oldShort}..${newShort} 100644`);
          return `${header.join("\n")}\n`;
        }
      }
      header.push(`index ${oldShort}..${newShort} 100644`);
    }
    const leftLabel = change.kind === "add" ? "/dev/null" : oldPrefixed;
    const rightLabel = change.kind === "delete" ? "/dev/null" : newPrefixed;
    header.push(`Binary files ${leftLabel} and ${rightLabel} differ`);
    return `${header.join("\n")}\n`;
  }

  const oldText = oldBlob === null ? null : oldBlob.bytes.toString("utf8");
  const newText = newBlob === null ? null : newBlob.bytes.toString("utf8");

  if (change.kind === "add") {
    header.push("new file mode 100644");
    header.push(`index ${ZERO_OBJECT_ID}..${newShort}`);
    if (newText === null || newText.length === 0) {
      return `${header.join("\n")}\n`;
    }
    const parsed = parseDiffFromFile(null, { name: newPath, contents: newText }, { context: 3 });
    header.push("--- /dev/null");
    header.push(`+++ ${newPrefixed}`);
    appendSerializedHunks(header, parsed);
    return `${header.join("\n")}\n`;
  }

  if (change.kind === "delete") {
    header.push("deleted file mode 100644");
    header.push(`index ${oldShort}..${ZERO_OBJECT_ID}`);
    if (oldText === null || oldText.length === 0) {
      return `${header.join("\n")}\n`;
    }
    const parsed = parseDiffFromFile({ name: oldPath, contents: oldText }, null, { context: 3 });
    header.push(`--- ${oldPrefixed}`);
    header.push("+++ /dev/null");
    appendSerializedHunks(header, parsed);
    return `${header.join("\n")}\n`;
  }

  if (oldText === newText) {
    if (isRename) {
      header.push("similarity index 100%");
      header.push(`rename from ${quoteGitPath(oldPath)}`);
      header.push(`rename to ${quoteGitPath(newPath)}`);
    }
    header.push(`index ${oldShort}..${newShort} 100644`);
    return `${header.join("\n")}\n`;
  }

  if (isRename) {
    header.push("similarity index 50%");
    header.push(`rename from ${quoteGitPath(oldPath)}`);
    header.push(`rename to ${quoteGitPath(newPath)}`);
  }
  header.push(`index ${oldShort}..${newShort} 100644`);
  const parsed = parseDiffFromFile(
    { name: oldPath, contents: oldText ?? "" },
    { name: newPath, contents: newText ?? "" },
    { context: 3 },
  );
  header.push(`--- ${oldPrefixed}`);
  header.push(`+++ ${newPrefixed}`);
  appendSerializedHunks(header, parsed);
  return `${header.join("\n")}\n`;
}

/**
 * Builds a standard Git unified patch string from Azure DevOps iteration
 * changes and fetched blobs, then applies the shared wire size cap.
 */
export function buildAzureDevOpsUnifiedDiff(input: {
  readonly changes: ReadonlyArray<AzureDevOpsDiffChange>;
  readonly blobs: ReadonlyMap<string, ExtractedAzureDevOpsBlob>;
  readonly truncated: boolean;
  readonly headSha?: string;
  readonly maxBytes?: number;
}): PullRequestProviderDiff {
  const maxBytes = input.maxBytes ?? PULL_REQUEST_DIFF_MAX_BYTES;
  const blocks: string[] = [];
  let accumulatedBytes = 0;
  let truncated = input.truncated;

  for (const change of input.changes) {
    const block = buildFileDiffBlock(change, input.blobs);
    const blockBytes = Buffer.byteLength(block, "utf8");
    // Stop building additional file blocks once we clearly exceed the wire cap
    // (still include the first file so `capPullRequestDiff` can handle a single
    // large file cleanly with `partialLastFile: true`).
    if (blocks.length > 0 && accumulatedBytes + blockBytes > maxBytes) {
      truncated = true;
      break;
    }
    blocks.push(block);
    accumulatedBytes += blockBytes;
  }

  const capped = capPullRequestDiff({
    patch: blocks.join(""),
    truncated,
    maxBytes,
  });
  return input.headSha === undefined ? capped : { ...capped, headSha: input.headSha };
}
