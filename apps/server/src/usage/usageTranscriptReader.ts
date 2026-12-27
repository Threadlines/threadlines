// @effect-diagnostics nodeBuiltinImport:off
/**
 * Raw filesystem access for transcript scanning.
 *
 * Isolated here so the rest of the usage code stays on Effect's `FileSystem`.
 * The direct `node:fs` streaming is deliberate: a cold 90-day window is on the
 * order of a gigabyte across thousands of files. The byte scanner skips tool
 * output before decoding it into strings.
 * The equivalent Effect stream pipeline is idiomatic but not fast enough to sit
 * behind a page load.
 *
 * @module usageTranscriptReader
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { UsageProviderKind } from "@threadlines/contracts";
import * as Schema from "effect/Schema";

import { isUsageLedgerProvider, parseUsageLedgerLine } from "./usageLedger.ts";
import {
  CodexScanState,
  grokSessionFolder,
  initialCodexScanState,
  initialMuseScanState,
  parseClaudeLine,
  parseCodexLine,
  parseCursorSdkRunsDocument,
  parseGrokLine,
  parseMuseLine,
  parsePiLine,
  parseSessionFolder,
  piSessionIdFromFileName,
  usageMarkers,
  type UsageRecord,
} from "./usageTranscripts.ts";

export type UsageFileFormat = "transcript" | "ledger" | "cursorRuns";

export interface TranscriptFile {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ino?: number;
  readonly ctimeMs?: number;
  /** When the file was made. Not every disk keeps it. */
  readonly birthtimeMs?: number;
}

const STAT_CONCURRENCY = 16;

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const count = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (index < items.length) {
        const current = items[index++]!;
        await worker(current);
      }
    }),
  );
}

/**
 * Lists `.jsonl` transcripts under `root` last modified at or after `sinceMs`.
 *
 * Errors on individual entries are swallowed: session files rotate and get
 * removed while the walk is in flight, and a partial listing is far better than
 * failing the page. `onUnreadableFolder` hears of a folder that exists but
 * could not be listed, for callers that must know the listing is partial.
 */
export async function listTranscriptFiles(
  root: string,
  sinceMs: number,
  /** Only files with this name (Grok keeps usage in `updates.jsonl` beside other logs). */
  fileName?: string,
  onUnreadableFolder?: (dir: string) => void,
): Promise<readonly TranscriptFile[]> {
  const found: TranscriptFile[] = [];

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch (error) {
      // A folder removed mid-walk held nothing to miss.
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        onUnreadableFolder?.(dir);
      }
      return;
    }
    const subdirs: string[] = [];
    const candidateFiles: string[] = [];
    for (const entry of entries) {
      const child = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        subdirs.push(child);
        continue;
      }
      if (!entry.name.endsWith(".jsonl")) continue;
      if (fileName !== undefined && entry.name !== fileName) continue;
      candidateFiles.push(child);
    }
    await runWithConcurrency(candidateFiles, STAT_CONCURRENCY, async (child) => {
      try {
        const stats = await NodeFSP.stat(child);
        if (stats.mtimeMs >= sinceMs) {
          found.push({
            path: child,
            ctimeMs: stats.ctimeMs,
            size: stats.size,
            mtimeMs: stats.mtimeMs,
            ino: stats.ino,
            birthtimeMs: stats.birthtimeMs,
          });
        }
      } catch (error) {
        // A vanished file is harmless. Other failures leave a gap in coverage.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") onUnreadableFolder?.(dir);
      }
    });
    await runWithConcurrency(subdirs, STAT_CONCURRENCY, walk);
  };

  await walk(root);
  found.sort((left, right) => left.path.localeCompare(right.path));
  return found;
}

/**
 * Lists `@cursor/sdk` per-agent `runs.json` files under
 * `<stateDir>/provider-sessions/cursor/<instanceId>/<agentId>/runs.json` last
 * modified at or after `sinceMs`. Walks only those two fixed levels so
 * per-agent checkpoint `blobs/` directories are never traversed.
 */
export async function listCursorSdkRunFiles(
  root: string,
  sinceMs: number,
): Promise<readonly TranscriptFile[]> {
  let instanceDirs;
  try {
    instanceDirs = await NodeFSP.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidateFiles: string[] = [];
  await runWithConcurrency(
    instanceDirs.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")),
    STAT_CONCURRENCY,
    async (instanceEntry) => {
      const instanceDir = NodePath.join(root, instanceEntry.name);
      let agentDirs;
      try {
        agentDirs = await NodeFSP.readdir(instanceDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const agentEntry of agentDirs) {
        if (!agentEntry.isDirectory() || agentEntry.name.startsWith(".")) continue;
        candidateFiles.push(NodePath.join(instanceDir, agentEntry.name, "runs.json"));
      }
    },
  );

  const found: TranscriptFile[] = [];
  await runWithConcurrency(candidateFiles, STAT_CONCURRENCY, async (runsFile) => {
    try {
      const stats = await NodeFSP.stat(runsFile);
      if (stats.isFile() && stats.mtimeMs >= sinceMs) {
        found.push({ path: runsFile, size: stats.size, mtimeMs: stats.mtimeMs, ino: stats.ino });
      }
    } catch {
      // Missing runs.json (unused agent) or removed mid-walk.
    }
  });

  found.sort((left, right) => left.path.localeCompare(right.path));
  return found;
}

/**
 * Filesystem identity of a directory, as `device:inode`.
 *
 * Used to tell "two servers reading the same transcript directory" apart from
 * "two machines whose hostname and home path happen to match". Returns an empty
 * string when the directory cannot be stat'd.
 */
export async function readDirectoryVolumeId(path: string): Promise<string> {
  try {
    const stats = await NodeFSP.stat(path);
    return `${stats.dev}:${stats.ino}`;
  } catch {
    return "";
  }
}

/** Where the last read of a transcript that is only ever added to ended. */
export const TranscriptResume = Schema.Struct({
  nextOffset: Schema.Number,
  tailSignature: Schema.String,
  folder: Schema.NullOr(Schema.String),
  /** What the lines so far mean for the ones to come. Null for Claude, whose lines stand alone. */
  codex: Schema.NullOr(CodexScanState),
});
export type TranscriptResume = typeof TranscriptResume.Type;

export interface TranscriptRead {
  readonly records: readonly UsageRecord[];
  /** Null for the agents whose files are always read whole. */
  readonly resume: TranscriptResume | null;
}

/**
 * Streams one transcript and returns the usage records it contains, or `null`
 * when the file could not be read.
 *
 * The distinction matters to the caller's cache: a genuinely empty transcript
 * is a stable fact worth memoising, while a transient read failure memoised
 * under the same `(size, mtime)` key would silently drop that file's usage
 * until the file next changes.
 *
 * Codex carries the active model on `turn_context` lines and its fork marker on
 * `session_meta`, neither of which holds usage of its own, so those still have
 * to pass through the reducer to keep attribution and fork suppression correct.
 *
 * `mtimeMs` dates the Muse records that carry no real time of their own.
 *
 * Every record carries the folder its conversation started in, where the agent
 * keeps one. Ledger lines each name their own, since one file holds many
 * conversations.
 *
 * With `previous`, a file that was only added to since is read from where that
 * read ended. A transcript in use can hold a gigabyte, so reading it whole for
 * every new line is most of what a refresh costs. One that was rewritten is
 * read whole.
 */
export async function readTranscript(
  filePath: string,
  provider: UsageProviderKind,
  mtimeMs: number,
  format?: UsageFileFormat,
  previous?: TranscriptRead,
): Promise<TranscriptRead | null> {
  if (format === "cursorRuns") {
    try {
      const raw = await NodeFSP.readFile(filePath, "utf8");
      return {
        records: withFolder(parseCursorSdkRunsDocument(raw), await readCursorAgentFolder(filePath)),
        resume: null,
      };
    } catch {
      return null;
    }
  }

  const readAsLedger = format === "ledger";
  const canResume = !readAsLedger && (provider === "claude" || provider === "codex");
  const start =
    canResume && previous?.resume && isUsable(previous.resume, provider) ? previous.resume : null;
  const records: UsageRecord[] = [];
  const codexState = start?.codex ? { ...start.codex } : initialCodexScanState();
  const museState = initialMuseScanState();
  const piSessionId = provider === "pi" ? piSessionIdFromFileName(NodePath.basename(filePath)) : "";
  let folder = start?.folder ?? undefined;

  const markers = readAsLedger
    ? [""]
    : provider === "codex"
      ? [...usageMarkers(provider), '"turn_context"', '"session_meta"']
      : usageMarkers(provider);
  const result = await scanLines(
    filePath,
    markers,
    (line) => {
      if (readAsLedger) {
        if (isUsageLedgerProvider(provider)) {
          const record = parseUsageLedgerLine(line, provider);
          if (record !== null) records.push(record);
        }
        return;
      }
      folder ??= parseSessionFolder(line, provider);
      if (provider === "grok") {
        records.push(...parseGrokLine(line));
        return;
      }
      let record: UsageRecord | null;
      if (provider === "codex") record = parseCodexLine(line, codexState);
      else if (provider === "pi") record = parsePiLine(line, piSessionId);
      else if (provider === "muse") record = parseMuseLine(line, museState, mtimeMs);
      else if (isUsageLedgerProvider(provider)) record = parseUsageLedgerLine(line, provider);
      else record = parseClaudeLine(line);
      if (record !== null) records.push(record);
    },
    canResume
      ? {
          startOffset: start?.nextOffset ?? 0,
          expectedTail: start?.tailSignature,
          metrics: undefined,
          splitsAtCr: true,
        }
      : undefined,
  );
  if (result === null) {
    return start === null ? null : readTranscript(filePath, provider, mtimeMs, format);
  }
  if (canResume) {
    const before = start === null ? [] : previous!.records;
    return {
      // Records from before the folder was known get it now.
      records: [
        ...(start?.folder === null ? withFolder(before, folder) : before),
        ...withFolder(records, folder),
      ],
      resume: {
        ...result,
        folder: folder ?? null,
        codex: provider === "codex" ? codexState : null,
      },
    };
  }
  if (records.length === 0 || readAsLedger) return { records, resume: null };
  if (provider === "grok") {
    folder = grokSessionFolder(NodePath.basename(NodePath.dirname(NodePath.dirname(filePath))));
  } else if (provider === "muse") {
    folder ??= await readMuseParentFolder(filePath);
  }
  return { records: withFolder(records, folder), resume: null };
}

/** One that was damaged in the cache would count lines twice, or Codex's without their model. */
const isUsable = ({ nextOffset, codex }: TranscriptResume, provider: UsageProviderKind) =>
  nextOffset > 0 && (provider !== "codex" || codex !== null);

function withFolder(
  records: readonly UsageRecord[],
  folder: string | undefined,
): readonly UsageRecord[] {
  return folder === undefined ? records : records.map((record) => ({ ...record, folder }));
}

/** `@cursor/sdk` keeps an agent's folder in the `agent.json` beside its runs. */
async function readCursorAgentFolder(runsFile: string): Promise<string | undefined> {
  try {
    const agent: unknown = JSON.parse(
      await NodeFSP.readFile(NodePath.join(NodePath.dirname(runsFile), "agent.json"), "utf8"),
    );
    const cwd = (agent as { readonly cwd?: unknown } | null)?.cwd;
    return typeof cwd === "string" && cwd.trim().length > 0 ? cwd : undefined;
  } catch {
    return undefined;
  }
}

/** Where Muse keeps the logs a session's own log is the parent of. */
const MUSE_NESTED_LOG_FOLDERS = new Set(["subagent", "approval-review"]);

/**
 * The folder of the session a Muse subagent or approval check ran for. Their
 * own logs name none; the `session.jsonl` above them does.
 */
async function readMuseParentFolder(filePath: string): Promise<string | undefined> {
  let current = NodePath.dirname(filePath);
  while (NodePath.dirname(current) !== current) {
    const parent = NodePath.dirname(current);
    if (MUSE_NESTED_LOG_FOLDERS.has(NodePath.basename(current))) {
      let folder: string | undefined;
      await scanLines(NodePath.join(parent, "session.jsonl"), ['"workspace_root"'], (line) => {
        folder = parseSessionFolder(line, "muse");
        return folder === undefined ? undefined : "stop";
      });
      if (folder !== undefined) return folder;
    }
    current = parent;
  }
  return undefined;
}

const STREAM_CHUNK_BYTES = 64 * 1024;
const TAIL_ANCHOR_BYTES = 64;

export interface IncrementalClaudeTranscriptResult {
  readonly records: readonly UsageRecord[];
  readonly nextOffset: number;
  /** Last up to 64 bytes immediately preceding `nextOffset`, to detect rewrites/rotations. */
  readonly tailSignature: string;
}

/**
 * Streams Claude transcript lines starting at `startOffset` in fixed 64 KiB
 * chunks so cold scans never allocate full-file buffers.
 *
 * When `expectedTail` is provided (for `startOffset > 0`), verifies the bytes
 * immediately preceding `startOffset` match before trusting the incremental
 * read; a mismatch returns `null` so the caller falls back to a full read from
 * offset 0. Handles valid EOF records without a trailing `\n` while leaving a
 * half-written JSON line unread until the writer completes it.
 */
export async function readClaudeTranscriptRecordsFromOffset(
  filePath: string,
  startOffset: number,
  expectedTail?: string,
  metrics?: TranscriptReadMetrics,
): Promise<IncrementalClaudeTranscriptResult | null> {
  const records: UsageRecord[] = [];
  const result = await scanLines(
    filePath,
    usageMarkers("claude"),
    (line) => {
      const record = parseClaudeLine(line);
      if (record !== null) records.push(record);
    },
    { startOffset, expectedTail, metrics },
  );
  return result === null ? null : { records, ...result };
}

export interface TranscriptReadMetrics {
  bytesRead: number;
  maxLineBytes: number;
}

/**
 * Keep the preceding 64 bytes in front of each read. They cover both the
 * checkpoint anchor and markers split across reads, including short reads.
 * Only unfinished lines need owned copies. Join once, after the byte gate.
 */
async function scanLines(
  filePath: string,
  markers: readonly string[],
  consume: (line: string) => void | "stop",
  incremental?: {
    startOffset: number;
    expectedTail: string | undefined;
    metrics: TranscriptReadMetrics | undefined;
    /** Takes a lone CR as the end of a line too, as a full read does. */
    splitsAtCr?: boolean;
  },
): Promise<{ nextOffset: number; tailSignature: string } | null> {
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(filePath, "r");
    const { size } = await handle.stat();
    const metrics = incremental?.metrics;
    const start = incremental?.startOffset ?? 0;
    if (!Number.isSafeInteger(start) || start < 0 || size < start) return null;
    const needles = markers.map((marker) => Buffer.from(marker));
    const prefix = Math.max(TAIL_ANCHOR_BYTES, ...needles.map((needle) => needle.length));
    const buffer = Buffer.allocUnsafe(prefix + STREAM_CHUNK_BYTES);
    const anchor = (end: number, offset: number) =>
      buffer.toString("hex", end - Math.min(offset, TAIL_ANCHOR_BYTES), end);

    let position = Math.max(0, start - TAIL_ANCHOR_BYTES);
    while (position < start) {
      const remaining = start - position;
      const { bytesRead } = await handle.read(buffer, prefix - remaining, remaining, position);
      if (metrics) metrics.bytesRead += bytesRead;
      if (bytesRead === 0) return null;
      position += bytesRead;
    }
    let nextOffset = start;
    let tailSignature = anchor(prefix, start);
    if (
      start > 0 &&
      incremental?.expectedTail !== undefined &&
      tailSignature !== incremental.expectedTail
    ) {
      return null;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let matched = false;
    let stopped = false;
    const finish = (last: Buffer, eof: boolean) => {
      const length = totalBytes + last.length;
      if (metrics) metrics.maxLineBytes = Math.max(metrics.maxLineBytes, length);
      if (!matched && !(eof && incremental)) return false;
      if (chunks.length > 0 && last.length > 0) chunks.push(last);
      const bytes =
        chunks.length === 0
          ? last
          : chunks.length === 1
            ? chunks[0]!
            : Buffer.concat(chunks, length);
      const line = bytes.toString("utf8", 0, bytes.at(-1) === 0x0d ? length - 1 : length);
      if (eof && incremental) {
        // Even a non-usage line must be complete before we advance past it.
        try {
          JSON.parse(line);
        } catch {
          return false;
        }
      }
      if (matched && line.length > 0) stopped = consume(line) === "stop";
      return true;
    };

    while (position < size) {
      const { bytesRead } = await handle.read(
        buffer,
        prefix,
        Math.min(STREAM_CHUNK_BYTES, size - position),
        position,
      );
      if (metrics) metrics.bytesRead += bytesRead;
      if (bytesRead === 0) return null;
      const chunk = buffer.subarray(0, prefix + bytesRead);
      let from = prefix;
      // Full reads also accept lone CR like readline. Offset reads use LF only, unless told to.
      let cr = incremental && incremental.splitsAtCr !== true ? -1 : chunk.indexOf(0x0d, from);
      let lf = chunk.indexOf(0x0a, from);
      while (from < chunk.length) {
        const end = Math.min(cr < 0 ? chunk.length : cr, lf < 0 ? chunk.length : lf);
        if (!matched) {
          const search = chunk.subarray(from - Math.min(totalBytes, prefix), end);
          matched = needles.some((needle) => search.includes(needle));
        }
        const part = chunk.subarray(from, end);
        if (end === chunk.length) {
          chunks.push(Buffer.from(part));
          totalBytes += part.length;
          break;
        }
        finish(part, false);
        if (stopped) return { nextOffset, tailSignature };
        chunks.length = 0;
        totalBytes = 0;
        matched = false;
        from = end + 1;
        if (end === cr) cr = chunk.indexOf(0x0d, from);
        if (end === lf) lf = chunk.indexOf(0x0a, from);
      }
      if (incremental && from > prefix) {
        nextOffset = position + from - prefix;
        tailSignature = anchor(from, nextOffset);
      }
      position += bytesRead;
      buffer.copyWithin(0, bytesRead, bytesRead + prefix);
    }
    if (totalBytes > 0 && finish(Buffer.alloc(0), true)) {
      nextOffset = position;
      tailSignature = anchor(prefix, position);
    }
    return { nextOffset, tailSignature };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
