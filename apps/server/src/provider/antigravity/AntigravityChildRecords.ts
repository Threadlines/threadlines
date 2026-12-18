// @effect-diagnostics nodeBuiltinImport:off -- reads the agent's own subagent records with bounded fs reads.
/**
 * Reads what Antigravity's subagents did from the CLI's own records.
 * THIS READS A PRIVATE FORMAT: Google documents none of it, and a CLI update
 * can change it without notice. ACP tells a client only that the agent ran
 * an `invoke_subagent` tool call and that the call returned at once; which
 * child it started, whether that child has reported, and what it did are
 * only in these files.
 *
 * Layout as of `agy` 1.5.12 to 1.5.14, matching T3 Code's reader
 * (apps/server/src/provider/acp/AntigravityChildWork.ts, commits 066be30005
 * and 194726492b), all under `<profile>/antigravity-acp/brain/`:
 * - `<parent>/.system_generated/subagents/<child>.json`: one per child the
 *   session started, `{ conversationId, subagentDescriptor: { role }, state }`.
 *   `manage_subagents` kill only rewrites `state` to `SUBAGENT_STATE_KILLED`.
 * - `<child>/.system_generated/messages/*.json`: the child's inbox. Its launch
 *   is a message from the parent whose `sourceMetadata.tool.toolCall` is the
 *   parent's `invoke_subagent` call (the ACP tool call id) with its arguments.
 *   `read.json` there is read receipts, not a message.
 * - `<parent>/.system_generated/messages/*.json`: the parent's inbox. A
 *   message whose `sender` is a child is that child's report.
 * - `<child>/.system_generated/logs/transcript.jsonl`: the child's steps, one
 *   JSON line each (`step_index`, `type`, `content`, `tool_calls`).
 *
 * Every path is checked the way the session-log reader checks its own (no
 * links, the expected file or folder, inside the profile Threadlines made),
 * files are opened read-only without blocking or following a link
 * (`AntigravityFileReads`), and every read is bounded. A record this
 * cannot read proves nothing: callers fall back to what ACP said.
 *
 * @module provider/antigravity/AntigravityChildRecords
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { ProviderSubagentTranscriptEntry } from "@threadlines/contracts";
import * as Effect from "effect/Effect";

import { readOpenedRegularFile } from "./AntigravityFileReads.ts";
import { antigravityProfileEntry, openAntigravityProfileFile } from "./AntigravitySessionLog.ts";
import { boundAntigravityText, boundAntigravityTextHead } from "./AntigravityToolCalls.ts";

/** Ids as the CLI names conversations: nothing that walks a path. */
export const ANTIGRAVITY_NATIVE_ID = /^[A-Za-z0-9-]{1,64}$/u;
const NATIVE_ID = ANTIGRAVITY_NATIVE_ID;
/** Cap on how many workers a single `swarm add` call can request via `n`/`tasks`. */
const MAX_SWARM_BATCH = 64;
const MAX_CHILDREN = 1_024;
const MAX_INBOX_MESSAGES = 8_192;
const MAX_RECORD_BYTES = 1024 * 1024;
/** All child records one read of a session's children may take together. */
const MAX_READ_BYTES = 16 * 1024 * 1024;
/** Parent inbox bytes one uncached read may take, kept separate from child records. */
const MAX_PARENT_INBOX_READ_BYTES = 64 * 1024 * 1024;
/** Bounded LRU cache for immutable parsed inbox message summaries. */
const MAX_CACHED_MESSAGES = 16_384;
const MAX_CACHED_MESSAGE_BYTES = 16 * 1024 * 1024;
/**
 * Files modified within this window are re-read from disk to avoid stale
 * cache hits on filesystems with coarse (up to 1–2 s) timestamp granularity.
 */
const CACHE_RACY_WINDOW_MS = 2_000;
/** The end of a child's transcript that is read: its recent steps. */
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
/** The end of the swarm board that is read for worker `[done]` reports. */
const BOARD_TAIL_BYTES = 256 * 1024;
const STEP_TEXT_LIMIT = 4_000;
const TOOL_SUMMARY_LIMIT = 1_000;
const KILLED_STATE = "SUBAGENT_STATE_KILLED";
const LAUNCH_TOOLS = new Set(["invoke_subagent", "start_subagent", "swarm"]);
const SWARM_DONE_MARK = /\[done\]/iu;
const SWARM_MEMBER_SEP = "::swarm::";

/** A subagent's role and prompt, as its launch named them. */
export interface AntigravityChildLaunch {
  readonly role: string;
  readonly prompt: string;
  readonly model?: string;
  /** For native swarm worker launches: the worker's roster handle (without `@`). */
  readonly memberName?: string;
}

/** One child the session started, as its records describe it. */
export interface AntigravityChild {
  readonly conversationId: string;
  /**
   * The parent's launching tool call (the ACP tool call id) that started it,
   * when the records tie this child to that call.
   */
  readonly launchCallId: string | undefined;
  readonly launch: AntigravityChildLaunch;
  /** `reported`: sent a report to the parent's inbox or parked on the swarm board. */
  readonly state: "working" | "reported" | "killed";
  /** True when the child is a parked swarm worker that may wake again on a later post. */
  readonly parked?: boolean;
  /** True when the child belongs to a native swarm. */
  readonly isSwarm?: boolean;
  /** The swarm roster name (without `@`), when known. */
  readonly memberName?: string;
  /** The report it sent the parent or posted on the board, bounded. */
  readonly report: string | undefined;
}

/** Composite entry id for one worker inside a multi-worker swarm `add` call. */
export function antigravitySwarmEntryId(launchCallId: string, memberName: string): string {
  return `${launchCallId}${SWARM_MEMBER_SEP}${memberName}`;
}

/** Splits an entry id into its launch call id and optional swarm member name. */
export function parseAntigravityEntryId(entryId: string): {
  readonly launchCallId: string;
  readonly memberName?: string;
} {
  const index = entryId.indexOf(SWARM_MEMBER_SEP);
  if (index === -1) return { launchCallId: entryId };
  const launchCallId = entryId.slice(0, index);
  const memberName = entryId.slice(index + SWARM_MEMBER_SEP.length);
  return launchCallId && memberName ? { launchCallId, memberName } : { launchCallId: entryId };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const stringField = (value: unknown, key: string): string | undefined =>
  isRecord(value) && typeof value[key] === "string" ? value[key] : undefined;

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

function swarmAddModel(input: Record<string, unknown>, rawOutput?: unknown): string | undefined {
  if (isRecord(rawOutput) && typeof rawOutput.model === "string" && rawOutput.model.trim()) {
    return rawOutput.model.trim();
  }
  if (typeof input.model === "string" && input.model.trim()) {
    return input.model.trim();
  }
  return undefined;
}

/** Native `swarm` (`action: "add"`) worker launches: single, `n` copies, or `tasks` shards. */
export function antigravitySwarmAddLaunches(
  input: unknown,
  rawOutput?: unknown,
): ReadonlyArray<AntigravityChildLaunch> | undefined {
  if (!isRecord(input) || typeof input.action !== "string") return undefined;
  if (input.action.trim().toLowerCase() !== "add") return undefined;
  const rawName = typeof input.name === "string" ? input.name.trim().replace(/^@+/u, "") : "";
  const outputName =
    isRecord(rawOutput) && typeof rawOutput.name === "string"
      ? rawOutput.name.trim().replace(/^@+/u, "")
      : "";
  const baseName = rawName || outputName;
  const brief = typeof input.brief === "string" ? input.brief.trim() : "";
  const tasks =
    Array.isArray(input.tasks) && input.tasks.every((entry) => typeof entry === "string")
      ? input.tasks
      : [];
  const requestedCount =
    typeof input.n === "number" && Number.isFinite(input.n) ? Math.trunc(input.n) : 0;
  // Cap against untrusted huge `n` values.
  const count = Math.min(Math.max(tasks.length, requestedCount, 1), MAX_SWARM_BATCH);
  const rawRole = typeof input.role === "string" ? input.role.trim() : "";
  const roleSuffix = rawRole.length > 0 && rawRole !== "worker" ? ` (${rawRole})` : "";
  const model = swarmAddModel(input, rawOutput);

  if (count === 1) {
    const task = tasks[0]?.trim() ?? "";
    const prompt = brief && task ? `${brief}\n\n${task}` : brief || task;
    return [
      {
        role: baseName ? `@${baseName}${roleSuffix}` : `Swarm worker${roleSuffix}`,
        prompt,
        ...(model ? { model } : {}),
        ...(baseName ? { memberName: baseName } : {}),
      },
    ];
  }

  return Array.from({ length: count }, (_, index) => {
    const task = tasks[index]?.trim() ?? "";
    const prompt = brief && task ? `${brief}\n\n${task}` : task || brief;
    const memberName = baseName ? `${baseName}-${index + 1}` : undefined;
    const role = memberName
      ? `@${memberName}${roleSuffix}`
      : `Swarm worker ${index + 1}${roleSuffix}`;
    return {
      role,
      prompt,
      ...(model ? { model } : {}),
      ...(memberName ? { memberName } : {}),
    };
  });
}

/** A launch's input: `invoke_subagent` (`Role`, `Prompt`, or pre-1.5 `Subagents`) or `swarm` `add`. */
export function antigravityChildLaunches(
  input: unknown,
  rawOutput?: unknown,
): ReadonlyArray<AntigravityChildLaunch> | undefined {
  if (!isRecord(input)) return undefined;
  const one = (entry: unknown): AntigravityChildLaunch | undefined => {
    const role = stringField(entry, "Role");
    const prompt = stringField(entry, "Prompt");
    return role !== undefined && prompt !== undefined ? { role, prompt } : undefined;
  };
  const single = one(input);
  if (single !== undefined) return [single];
  if (Array.isArray(input.Subagents) && input.Subagents.length > 0) {
    const batch = input.Subagents.map(one);
    return batch.every((entry) => entry !== undefined) ? batch : undefined;
  }
  return antigravitySwarmAddLaunches(input, rawOutput);
}

/** What one read of the records may still take, in bytes. */
export interface AntigravityReadBudget {
  bytes: number;
}
type ReadBudget = AntigravityReadBudget;

interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

interface RawLaunchCall {
  readonly fromSession: string | undefined;
  readonly id: string;
  readonly name: string;
  readonly args: unknown;
  readonly argsBytes: number;
}

interface InboxMessageSummary {
  /** Sender conversation id when it matches `NATIVE_ID`; task senders (`.../task-*`) store `undefined`. */
  readonly sender: string | undefined;
  /** Kept only when `sender` matches `NATIVE_ID`. */
  readonly content: string | undefined;
  /** Launch tool call metadata, kept only when `sender` matches `NATIVE_ID`. */
  readonly launch: RawLaunchCall | undefined;
  readonly retainedBytes: number;
}

interface CachedInboxMessage extends InboxMessageSummary, FileIdentity {}

const inboxMessageCache = new Map<string, CachedInboxMessage>();
let inboxMessageCacheBytes = 0;

function isPastRacyWindow(
  stat: { readonly mtimeNs: bigint; readonly ctimeNs: bigint },
  nowNs: bigint,
  racyWindowNs: bigint,
): boolean {
  return nowNs - stat.mtimeNs > racyWindowNs && nowNs - stat.ctimeNs > racyWindowNs;
}

function getCachedInboxMessage(
  filePath: string,
  stat: FileIdentity,
  nowNs: bigint,
  racyWindowNs: bigint,
): InboxMessageSummary | undefined {
  const cached = inboxMessageCache.get(filePath);
  if (cached === undefined) return undefined;
  if (
    cached.dev !== stat.dev ||
    cached.ino !== stat.ino ||
    cached.size !== stat.size ||
    cached.mtimeNs !== stat.mtimeNs ||
    cached.ctimeNs !== stat.ctimeNs ||
    !isPastRacyWindow(stat, nowNs, racyWindowNs)
  ) {
    inboxMessageCacheBytes -= cached.retainedBytes;
    inboxMessageCache.delete(filePath);
    return undefined;
  }
  inboxMessageCache.delete(filePath);
  inboxMessageCache.set(filePath, cached);
  return cached;
}

function setCachedInboxMessage(filePath: string, entry: CachedInboxMessage): void {
  if (entry.retainedBytes > MAX_CACHED_MESSAGE_BYTES) return;
  const existing = inboxMessageCache.get(filePath);
  if (existing !== undefined) {
    inboxMessageCacheBytes -= existing.retainedBytes;
    inboxMessageCache.delete(filePath);
  }
  inboxMessageCache.set(filePath, entry);
  inboxMessageCacheBytes += entry.retainedBytes;
  while (
    inboxMessageCache.size > MAX_CACHED_MESSAGES ||
    inboxMessageCacheBytes > MAX_CACHED_MESSAGE_BYTES
  ) {
    const oldest = inboxMessageCache.entries().next().value;
    if (oldest === undefined) break;
    const [oldestKey, oldestEntry] = oldest;
    inboxMessageCache.delete(oldestKey);
    inboxMessageCacheBytes -= oldestEntry.retainedBytes;
  }
}

function extractRawLaunchCall(message: unknown): RawLaunchCall | undefined {
  const tool = isRecord(message) ? message.sourceMetadata : undefined;
  const source = isRecord(tool) ? tool.tool : undefined;
  if (!isRecord(source)) return undefined;
  const fromSession = stringField(source, "conversationId");
  const call = source.toolCall;
  const id = stringField(call, "id");
  const name = stringField(call, "name");
  if (id === undefined || name === undefined || !LAUNCH_TOOLS.has(name)) return undefined;
  const rawArgs = stringField(call, "argumentsJson");
  const args = rawArgs === undefined ? undefined : parseJson(rawArgs);
  if (name === "swarm" && isRecord(args)) {
    const action = stringField(args, "action")?.trim().toLowerCase();
    if (action !== undefined && action !== "add") return undefined;
  }
  return { fromSession, id, name, args, argsBytes: rawArgs?.length ?? 0 };
}

function summarizeInboxMessage(message: Record<string, unknown>): InboxMessageSummary {
  const rawSender = stringField(message, "sender");
  if (rawSender === undefined || !NATIVE_ID.test(rawSender)) {
    return { sender: undefined, content: undefined, launch: undefined, retainedBytes: 0 };
  }
  const content = stringField(message, "content");
  const launch = extractRawLaunchCall(message);
  const retainedBytes =
    (rawSender.length +
      (content?.length ?? 0) +
      (launch?.id.length ?? 0) +
      (launch?.name.length ?? 0) +
      (launch?.fromSession?.length ?? 0) +
      (launch?.argsBytes ?? 0)) *
      2 +
    128;
  return { sender: rawSender, content, launch, retainedBytes };
}

type RecordReadOutcome =
  | { readonly status: "ok"; readonly parsed: unknown; readonly stat: FileIdentity | undefined }
  | { readonly status: "budget-exhausted" }
  | { readonly status: "unreadable" };

async function readRecordWithStat(
  profileDir: string,
  segments: ReadonlyArray<string>,
  budget: ReadBudget,
): Promise<RecordReadOutcome> {
  const file = await openAntigravityProfileFile(profileDir, segments);
  if (typeof file === "string") return { status: "unreadable" };
  try {
    if (file.size > MAX_RECORD_BYTES) return { status: "unreadable" };
    if (file.size > budget.bytes) return { status: "budget-exhausted" };
    const maxBytes = Math.min(MAX_RECORD_BYTES, budget.bytes);
    const bytes = await readOpenedRegularFile(file.handle, {
      maxBytes,
      expectedSize: file.size,
    });
    if (bytes === undefined) {
      return budget.bytes < MAX_RECORD_BYTES
        ? { status: "budget-exhausted" }
        : { status: "unreadable" };
    }
    budget.bytes -= bytes.length;
    const parsed = parseJson(bytes.toString("utf8"));
    const rawStat = isRecord(parsed)
      ? await file.handle.stat({ bigint: true }).catch(() => undefined)
      : undefined;
    const stat =
      rawStat !== undefined && rawStat.size === BigInt(bytes.length)
        ? {
            dev: rawStat.dev,
            ino: rawStat.ino,
            size: rawStat.size,
            mtimeNs: rawStat.mtimeNs,
            ctimeNs: rawStat.ctimeNs,
          }
        : undefined;
    return { status: "ok", parsed, stat };
  } finally {
    await file.handle.close();
  }
}

/**
 * A small JSON record of the CLI's, or `undefined` when it is missing, not
 * the file at its place in the profile, too big, past the read's budget, or
 * not JSON. Every byte read is charged to the budget.
 */
async function readRecord(profileDir: string, segments: ReadonlyArray<string>, budget: ReadBudget) {
  const result = await readRecordWithStat(profileDir, segments, budget);
  return result.status === "ok" ? result.parsed : undefined;
}

/**
 * A folder's file names, read one entry at a time: `undefined` past `limit`
 * entries (of any kind), so a huge folder costs no more than the limit.
 */
async function listNames(path: string, limit: number): Promise<Array<string> | undefined> {
  const dir = await NodeFSP.opendir(path, { bufferSize: 32 }).catch(() => undefined);
  if (dir === undefined) return undefined;
  const names: Array<string> = [];
  try {
    for await (const entry of dir) {
      if (names.length >= limit) return undefined;
      names.push(entry.name);
    }
  } catch {
    return undefined;
  }
  names.sort();
  return names;
}

const generated = (conversationId: string, ...rest: ReadonlyArray<string>) => [
  "brain",
  conversationId,
  ".system_generated",
  ...rest,
];

/**
 * A conversation's inbox: the messages that read, and how many didn't (one
 * the CLI is still writing reads as broken JSON). `undefined` when the inbox
 * itself can't be listed, is a link or not a folder, or holds more than the
 * limit. No inbox at all is an empty one.
 */
export async function readAntigravityInbox(
  profileDir: string,
  conversationId: string,
  budget: ReadBudget,
  maxEntries = MAX_INBOX_MESSAGES,
): Promise<{ readonly messages: ReadonlyArray<unknown>; readonly unreadable: number } | undefined> {
  if (!NATIVE_ID.test(conversationId)) return undefined;
  const segments = generated(conversationId, "messages");
  const inbox = await antigravityProfileEntry(profileDir, segments, "directory");
  // No inbox is an empty one; one that isn't what it should be is unread.
  if (inbox === "missing") return { messages: [], unreadable: 0 };
  if (inbox === "refused") return undefined;
  // `read.json` (read receipts) and the odd stray file count toward the limit too.
  const names = await listNames(inbox.path, maxEntries + 1);
  if (names === undefined) return undefined;
  const messages: Array<unknown> = [];
  let unreadable = 0;
  for (const name of names) {
    if (!name.endsWith(".json") || name === "read.json") continue;
    const message = await readRecord(profileDir, [...segments, name], budget);
    if (isRecord(message)) messages.push(message);
    else unreadable += 1;
  }
  return { messages, unreadable };
}

/**
 * Reads an inbox into compact message summaries, reusing cached entries for
 * unchanged regular files past the racy mtime window so repeated polls on
 * long sessions don't re-parse thousands of background-task notifications.
 */
async function readInboxSummary(
  profileDir: string,
  conversationId: string,
  budget: ReadBudget,
  maxEntries: number,
  racyWindowNs: bigint,
  beforeCacheLookup?: () => Promise<void>,
): Promise<
  | {
      readonly messages: ReadonlyArray<InboxMessageSummary>;
      readonly unreadable: number;
      readonly budgetExhausted: boolean;
    }
  | undefined
> {
  if (!NATIVE_ID.test(conversationId)) return undefined;
  const segments = generated(conversationId, "messages");
  const inbox = await antigravityProfileEntry(profileDir, segments, "directory");
  if (inbox === "missing") return { messages: [], unreadable: 0, budgetExhausted: false };
  if (inbox === "refused") return undefined;
  const names = await listNames(inbox.path, maxEntries + 1);
  if (names === undefined) return undefined;
  const messages: Array<InboxMessageSummary> = [];
  let unreadable = 0;
  let budgetExhausted = false;
  for (const name of names) {
    if (!name.endsWith(".json") || name === "read.json") continue;
    const filePath = NodePath.join(inbox.path, name);
    const readStartedNs = BigInt(Date.now()) * 1_000_000n;
    if (inboxMessageCache.has(filePath)) {
      await beforeCacheLookup?.();
      const [real, stat] = await Promise.all([
        NodeFSP.realpath(filePath).catch(() => undefined),
        NodeFSP.lstat(filePath, { bigint: true }).catch(() => undefined),
      ]);
      if (real === filePath && stat !== undefined && !stat.isSymbolicLink() && stat.isFile()) {
        const cached = getCachedInboxMessage(filePath, stat, readStartedNs, racyWindowNs);
        if (cached !== undefined) {
          messages.push(cached);
          continue;
        }
      }
    }
    const result = await readRecordWithStat(profileDir, [...segments, name], budget);
    if (result.status === "ok" && isRecord(result.parsed)) {
      const summary = summarizeInboxMessage(result.parsed);
      messages.push(summary);
      if (result.stat !== undefined && isPastRacyWindow(result.stat, readStartedNs, racyWindowNs)) {
        setCachedInboxMessage(filePath, { ...result.stat, ...summary });
      }
    } else {
      if (result.status === "budget-exhausted") budgetExhausted = true;
      unreadable += 1;
    }
  }
  return { messages, unreadable, budgetExhausted };
}

/** The parent's launching call in a child's inbox message, when it is one. */
export function antigravityLaunchCall(message: unknown, parentId: string) {
  if (stringField(message, "sender") !== parentId) return undefined;
  const raw = extractRawLaunchCall(message);
  if (raw === undefined) return undefined;
  if (raw.fromSession !== undefined && raw.fromSession !== parentId) return undefined;
  return { id: raw.id, name: raw.name, args: raw.args };
}

interface DiskSwarmMember {
  readonly name: string;
  readonly role: string;
  readonly killed: boolean;
  readonly parked: boolean;
  readonly model?: string;
}

function parseSwarmDescriptorMemberName(descriptorRole: string | undefined): string | undefined {
  const trimmed = descriptorRole?.trim() ?? "";
  const match = /^Swarm Worker \((.+)\)$/u.exec(trimmed);
  const name = match?.[1]?.trim().replace(/^@+/u, "");
  return name && name.length > 0 ? name : undefined;
}

/**
 * Reads `brain/<parentId>/.system_generated/swarm/members.json` when present.
 * Missing means a non-swarm session (0 unreadable); refused or malformed
 * increments `unreadable` so active swarm workers are never guessed done.
 */
async function readSwarmMembers(
  profileDir: string,
  parentId: string,
  budget: ReadBudget,
): Promise<{
  readonly status: "present" | "missing" | "unreadable";
  readonly members: ReadonlyMap<string, DiskSwarmMember>;
  readonly coordinatorName: string | undefined;
  readonly unreadable: number;
}> {
  const segments = generated(parentId, "swarm", "members.json");
  const file = await openAntigravityProfileFile(profileDir, segments);
  if (file === "missing") {
    return { status: "missing", members: new Map(), coordinatorName: undefined, unreadable: 0 };
  }
  if (file === "refused") {
    return { status: "unreadable", members: new Map(), coordinatorName: undefined, unreadable: 1 };
  }
  let parsed: unknown;
  try {
    const maxBytes = Math.min(MAX_RECORD_BYTES, budget.bytes);
    if (file.size > maxBytes) {
      return {
        status: "unreadable",
        members: new Map(),
        coordinatorName: undefined,
        unreadable: 1,
      };
    }
    const bytes = await readOpenedRegularFile(file.handle, {
      maxBytes,
      expectedSize: file.size,
    });
    if (bytes === undefined) {
      return {
        status: "unreadable",
        members: new Map(),
        coordinatorName: undefined,
        unreadable: 1,
      };
    }
    budget.bytes -= bytes.length;
    parsed = parseJson(bytes.toString("utf8"));
  } finally {
    await file.handle.close();
  }
  if (!isRecord(parsed) || !isRecord(parsed.members)) {
    return { status: "unreadable", members: new Map(), coordinatorName: undefined, unreadable: 1 };
  }
  const byConversation = new Map<string, DiskSwarmMember>();
  let coordinatorName: string | undefined;
  for (const [name, entry] of Object.entries(parsed.members)) {
    if (!isRecord(entry)) continue;
    const convId = stringField(entry, "conversation_id");
    const role = stringField(entry, "role") ?? "worker";
    if (role === "coordinator" || convId === parentId) {
      coordinatorName ??= name;
      continue;
    }
    if (convId === undefined || !NATIVE_ID.test(convId)) continue;
    const desiredState = stringField(entry, "desired_state")?.trim().toUpperCase();
    const phase = stringField(entry, "phase")?.trim().toUpperCase();
    const wakeMode = stringField(entry, "wake_mode")?.trim().toLowerCase();
    const model = stringField(entry, "model")?.trim() || undefined;
    byConversation.set(convId, {
      name,
      role,
      killed: entry.killed === true || desiredState === "KILLED" || phase === "KILLED",
      parked: wakeMode === "mentions" || wakeMode === "anything",
      ...(model !== undefined ? { model } : {}),
    });
  }
  return { status: "present", members: byConversation, coordinatorName, unreadable: 0 };
}

/**
 * Reads the tail of `brain/<parentId>/.system_generated/swarm/board.jsonl`
 * and extracts each worker's latest `[done]` post (or latest post fallback).
 */
async function readSwarmBoardReports(
  profileDir: string,
  parentId: string,
  coordinatorName: string | undefined,
): Promise<ReadonlyMap<string, string>> {
  const file = await openAntigravityProfileFile(
    profileDir,
    generated(parentId, "swarm", "board.jsonl"),
  );
  if (typeof file === "string") return new Map();
  const { handle, size } = file;
  try {
    const start = Math.max(0, size - BOARD_TAIL_BYTES);
    const readFrom = Math.max(0, start - 1);
    const buffer = Buffer.alloc(size - readFrom);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readFrom);
    const bytes = buffer.subarray(0, bytesRead);
    const firstLine = start > 0 ? bytes.indexOf(0x0a) + 1 : 0;
    if (start > 0 && firstLine === 0) return new Map();
    const doneByAgent = new Map<string, string>();
    const latestByAgent = new Map<string, string>();
    for (const rawLine of bytes.toString("utf8", firstLine).split("\n")) {
      const parsed = parseJson(rawLine);
      if (!isRecord(parsed)) continue;
      const agent = stringField(parsed, "agent")?.trim();
      const text = stringField(parsed, "text")?.trim();
      if (!agent || !text || agent === coordinatorName || agent === "coordinator") continue;
      const bounded = boundAntigravityTextHead(text);
      latestByAgent.set(agent, bounded);
      if (SWARM_DONE_MARK.test(text)) doneByAgent.set(agent, bounded);
    }
    const reports = new Map<string, string>();
    for (const [agent, text] of latestByAgent) {
      reports.set(agent, doneByAgent.get(agent) ?? text);
    }
    return reports;
  } catch {
    return new Map();
  } finally {
    await handle.close();
  }
}

/**
 * What a session's records say about its children.
 * - `available: false, reason: "no-records"`: the session has no subagent
 *   records at all, so they can't tell "none started" from "not written".
 * - `available: false, reason: "unreadable"`: some record is missing, a
 *   link, too big, not what the layout says, or the session id is not one
 *   the CLI would write. Nothing is proven then.
 * - `available: true`: every child the session started, sorted by state.
 *   A child reported once its report is in the parent's inbox or (for a
 *   swarm worker) it parked on the board, and was killed when its entry or
 *   swarm roster says so. A child whose entry doesn't read is `running`,
 *   with nothing else known.
 */
export type AntigravityChildrenReading =
  | { readonly available: false; readonly reason: "no-records" | "unreadable" }
  | {
      readonly available: true;
      readonly running: ReadonlyArray<AntigravityChild>;
      readonly reported: ReadonlyArray<AntigravityChild>;
      readonly killed: ReadonlyArray<AntigravityChild>;
      /**
       * Messages and entries that didn't read (one the CLI is still writing,
       * say). A report among them leaves its child `running` until a later
       * reading sees it; nothing is ever marked done for want of a record.
       */
      readonly unreadable: number;
    };

const UNREADABLE = { available: false, reason: "unreadable" } as const;

export interface ReadAntigravityChildrenOptions {
  readonly maxChildren?: number;
  readonly maxInboxMessages?: number;
  readonly maxParentInboxReadBytes?: number;
  readonly cacheRacyWindowMs?: number;
  /** Test hook that runs between directory validation and a cached file lookup. */
  readonly beforeCacheLookup?: () => Promise<void>;
}

/** Every child the session started, or why the records can't say. */
async function readChildren(
  profileDir: string,
  parentId: string,
  options?: ReadAntigravityChildrenOptions,
): Promise<
  | { readonly children: ReadonlyArray<AntigravityChild>; readonly unreadable: number }
  | { readonly reason: "no-records" | "unreadable" }
> {
  if (!NATIVE_ID.test(parentId)) return { reason: "unreadable" };
  const maxChildren = options?.maxChildren ?? MAX_CHILDREN;
  const maxInboxMessages = options?.maxInboxMessages ?? MAX_INBOX_MESSAGES;
  const maxParentInboxReadBytes = options?.maxParentInboxReadBytes ?? MAX_PARENT_INBOX_READ_BYTES;
  const racyWindowNs = BigInt(options?.cacheRacyWindowMs ?? CACHE_RACY_WINDOW_MS) * 1_000_000n;
  const folder = await antigravityProfileEntry(
    profileDir,
    generated(parentId, "subagents"),
    "directory",
  );
  if (folder === "refused") return { reason: "unreadable" };
  const budget: ReadBudget = { bytes: MAX_READ_BYTES };
  const swarmRoster = await readSwarmMembers(profileDir, parentId, budget);
  if (folder === "missing" && swarmRoster.status === "missing") return { reason: "no-records" };
  if (folder === "missing" && swarmRoster.status === "unreadable") return { reason: "unreadable" };
  let subagentChildIds: Array<string> = [];
  if (folder !== "missing") {
    const names = await listNames(folder.path, maxChildren);
    if (names === undefined) return { reason: "unreadable" };
    subagentChildIds = names.flatMap((name) =>
      name.endsWith(".json") && NATIVE_ID.test(name.slice(0, -5)) ? [name.slice(0, -5)] : [],
    );
  }
  const subagentIdSet = new Set(subagentChildIds);
  const childIds = [...subagentChildIds];
  for (const convId of swarmRoster.members.keys()) {
    if (!subagentIdSet.has(convId) && childIds.length < maxChildren) {
      childIds.push(convId);
    }
  }
  const parentInboxBudget: ReadBudget = { bytes: maxParentInboxReadBytes };
  const parentInbox = await readInboxSummary(
    profileDir,
    parentId,
    parentInboxBudget,
    maxInboxMessages,
    racyWindowNs,
    options?.beforeCacheLookup,
  );
  if (parentInbox === undefined) return { reason: "unreadable" };
  const reportsBySender = new Map<string, Array<string>>();
  for (const message of parentInbox.messages) {
    if (message.sender === undefined) continue;
    const list = reportsBySender.get(message.sender);
    const content = message.content ?? "";
    if (list !== undefined) list.push(content);
    else reportsBySender.set(message.sender, [content]);
  }
  const swarmReports =
    swarmRoster.members.size > 0
      ? await readSwarmBoardReports(profileDir, parentId, swarmRoster.coordinatorName)
      : new Map<string, string>();
  let unreadable = parentInbox.unreadable + swarmRoster.unreadable;
  const children: Array<AntigravityChild> = [];
  for (const childId of childIds) {
    const swarmMember = swarmRoster.members.get(childId);
    const hasSubagentEntry = subagentIdSet.has(childId);
    const record = hasSubagentEntry
      ? await readRecord(profileDir, generated(parentId, "subagents", `${childId}.json`), budget)
      : undefined;
    const recordedId = stringField(record, "conversationId");
    const inbox = await readInboxSummary(
      profileDir,
      childId,
      budget,
      maxInboxMessages,
      racyWindowNs,
    );
    const recordInvalid =
      hasSubagentEntry &&
      (!isRecord(record) || (recordedId !== undefined && recordedId !== childId));
    // An entry that doesn't read (or names another child) proves nothing:
    // the child counts as running, tied to no launch.
    if (recordInvalid || !inbox) {
      unreadable += 1;
      children.push({
        conversationId: childId,
        launchCallId: undefined,
        launch: { role: "", prompt: "" },
        state: "working",
        report: undefined,
      });
      continue;
    }
    unreadable += inbox.unreadable;
    const launches = inbox.messages.flatMap((message) => {
      if (message.sender !== parentId || message.launch === undefined) return [];
      if (message.launch.fromSession !== undefined && message.launch.fromSession !== parentId) {
        return [];
      }
      return [{ call: message.launch, content: message.content }];
    });
    // Two launches in one inbox can't both be this child's.
    const launch = launches.length === 1 ? launches[0] : undefined;
    const descriptor = isRecord(record) ? record.subagentDescriptor : undefined;
    const descriptorRole = stringField(descriptor, "role");
    const isSwarm = swarmMember !== undefined || launch?.call.name === "swarm";
    const memberName = swarmMember?.name ?? parseSwarmDescriptorMemberName(descriptorRole);
    const argLaunches = antigravityChildLaunches(launch?.call.args);
    const matchedLaunch =
      isSwarm && memberName !== undefined
        ? (argLaunches?.find((entry) => entry.memberName === memberName) ?? {
            role: `@${memberName}`,
            prompt: launch?.content ?? argLaunches?.[0]?.prompt ?? "",
            ...(argLaunches?.[0]?.model !== undefined ? { model: argLaunches[0].model } : {}),
            memberName,
          })
        : argLaunches?.[0];
    const resolvedModel = swarmMember?.model ?? matchedLaunch?.model;
    const childLaunch: AntigravityChildLaunch = matchedLaunch
      ? {
          ...matchedLaunch,
          ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
          ...(memberName !== undefined ? { memberName } : {}),
        }
      : {
          role: memberName ? `@${memberName}` : (descriptorRole ?? ""),
          prompt: launch?.content ?? "",
          ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
          ...(memberName !== undefined ? { memberName } : {}),
        };
    const reports = reportsBySender.get(childId) ?? [];
    const inboxReport =
      reports.length > 0 ? boundAntigravityTextHead(reports.join("\n\n").trim()) : undefined;
    const boardReport = memberName !== undefined ? swarmReports.get(memberName) : undefined;
    const recordKilled = stringField(record, "state") === KILLED_STATE;
    // Defer settling `SUBAGENT_STATE_KILLED` as `killed` while a cold parent
    // inbox read was cut short by its byte budget, so a successful child's
    // report in the unread remainder isn't permanently marked interrupted.
    const canSettleKilled = !parentInbox.budgetExhausted;
    // When `swarm/members.json` lists this worker, its live roster state
    // (`killed` / `parked` / working) is authoritative so a retained inbox
    // message from an earlier round cannot mask a reopened worker.
    const state: AntigravityChild["state"] =
      swarmMember !== undefined
        ? swarmMember.killed || recordKilled
          ? "killed"
          : swarmMember.parked
            ? "reported"
            : "working"
        : isSwarm
          ? recordKilled && canSettleKilled
            ? "killed"
            : reports.length > 0
              ? "reported"
              : "working"
          : reports.length > 0
            ? "reported"
            : recordKilled && canSettleKilled
              ? "killed"
              : "working";
    const parked = swarmMember !== undefined && state === "reported" && swarmMember.parked;
    const report =
      state === "reported"
        ? swarmMember !== undefined
          ? (boardReport ?? inboxReport)
          : (inboxReport ?? (isSwarm ? boardReport : undefined))
        : undefined;
    children.push({
      conversationId: childId,
      launchCallId: launch?.call.id,
      launch: childLaunch,
      state,
      ...(parked ? { parked: true } : {}),
      ...(isSwarm ? { isSwarm: true } : {}),
      ...(memberName !== undefined ? { memberName } : {}),
      report,
    });
  }
  // Two non-swarm children claiming one call (or two swarm children claiming
  // the same call and member name): neither is proven to be its child.
  const claimKey = (child: AntigravityChild): string | undefined => {
    if (child.launchCallId === undefined) return undefined;
    return child.isSwarm && child.memberName !== undefined
      ? antigravitySwarmEntryId(child.launchCallId, child.memberName)
      : child.launchCallId;
  };
  const claims = new Map<string, number>();
  for (const child of children) {
    const key = claimKey(child);
    if (key !== undefined) {
      claims.set(key, (claims.get(key) ?? 0) + 1);
    }
  }
  return {
    unreadable,
    children: children.map((child) => {
      const key = claimKey(child);
      return key !== undefined && claims.get(key) !== 1
        ? { ...child, launchCallId: undefined }
        : child;
    }),
  };
}

/**
 * Which of a session's children are still running, which have reported and
 * which were killed, each with the launching call that started it where the
 * records tie it to one, or why the records can't say. Never fails.
 */
export const readAntigravityChildren = (
  profileDir: string,
  sessionId: string,
  options?: ReadAntigravityChildrenOptions,
) =>
  Effect.tryPromise(async (): Promise<AntigravityChildrenReading> => {
    const read = await readChildren(profileDir, sessionId, options);
    if ("reason" in read) return { available: false, reason: read.reason };
    const inState = (state: AntigravityChild["state"]) =>
      read.children.filter((child) => child.state === state);
    return {
      available: true,
      running: inState("working"),
      reported: inState("reported"),
      killed: inState("killed"),
      unreadable: read.unreadable,
    };
  }).pipe(Effect.orElseSucceed((): AntigravityChildrenReading => UNREADABLE));

function findChildByEntryId(
  children: ReadonlyArray<AntigravityChild>,
  entryId: string,
): AntigravityChild | undefined {
  const { launchCallId, memberName } = parseAntigravityEntryId(entryId);
  const matches = children.filter(
    (child) =>
      child.launchCallId === launchCallId &&
      (memberName === undefined || child.memberName === memberName),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/** The child an entry id (launch call id, or `<callId>::swarm::<member>`) started. */
export function antigravityChildOf(
  reading: AntigravityChildrenReading,
  entryId: string,
): AntigravityChild | undefined {
  if (!reading.available) return undefined;
  return findChildByEntryId([...reading.running, ...reading.reported, ...reading.killed], entryId);
}

/** All children a launching call started (single or multi-worker swarm batch). */
export function antigravityChildrenOf(
  reading: AntigravityChildrenReading,
  launchCallId: string,
): ReadonlyArray<AntigravityChild> {
  if (!reading.available) return [];
  return [...reading.running, ...reading.reported, ...reading.killed].filter(
    (child) => child.launchCallId === launchCallId,
  );
}

// ── A child's steps ──────────────────────────────────────────────────

export interface AntigravityTranscriptLine {
  readonly index: number;
  readonly type: string;
  readonly status: string | undefined;
  readonly content: string | undefined;
  readonly error: string | undefined;
  readonly toolCalls: ReadonlyArray<{ readonly name: string; readonly args: unknown }>;
}
type TranscriptLine = AntigravityTranscriptLine;

function parseTranscriptLine(line: string): TranscriptLine | undefined {
  const value = parseJson(line);
  if (!isRecord(value)) return undefined;
  const index = value.step_index;
  const type = stringField(value, "type");
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || type === undefined)
    return undefined;
  const calls = Array.isArray(value.tool_calls) ? value.tool_calls : [];
  return {
    index,
    type,
    status: stringField(value, "status"),
    content: stringField(value, "content"),
    error: stringField(value, "error"),
    toolCalls: calls.flatMap((call) => {
      const name = stringField(call, "name");
      return name === undefined ? [] : [{ name, args: isRecord(call) ? call.args : undefined }];
    }),
  };
}

/** Fields that say what a call works on, in the order worth showing. */
const SUMMARY_FIELDS = [
  "CommandLine",
  "AbsolutePath",
  "TargetFile",
  "Path",
  "SearchPath",
  "Query",
  "Url",
];

/** A tool call's one-line summary. The CLI records each argument value as JSON text. */
function toolSummary(args: unknown): string {
  if (!isRecord(args)) return "";
  const values = Object.fromEntries(
    Object.entries(args).map(([key, value]) => [
      key,
      typeof value === "string" ? (parseJson(value) ?? value) : value,
    ]),
  );
  for (const field of SUMMARY_FIELDS) {
    const value = values[field];
    if (typeof value === "string" && value.trim()) {
      return boundAntigravityText(value.trim(), TOOL_SUMMARY_LIMIT);
    }
  }
  return boundAntigravityText(JSON.stringify(values), TOOL_SUMMARY_LIMIT);
}

/** A child's steps as transcript entries, its launch prompt first as its instruction. */
export function antigravityTranscriptEntries(
  lines: ReadonlyArray<TranscriptLine>,
  prompt: string,
): ReadonlyArray<ProviderSubagentTranscriptEntry> {
  const launchPrompt = prompt.trim();
  const entries: Array<ProviderSubagentTranscriptEntry> = launchPrompt
    ? [{ id: "launch", role: "user", text: launchPrompt, toolUses: [] }]
    : [];
  for (const line of lines) {
    const id = `step-${line.index}`;
    const text = boundAntigravityText((line.content ?? line.error ?? "").trim(), STEP_TEXT_LIMIT);
    if (line.type === "PLANNER_RESPONSE") {
      entries.push({
        id,
        role: "assistant",
        text: line.content ? text : "",
        toolUses: line.toolCalls.map((call) => ({
          name: call.name,
          summary: toolSummary(call.args),
        })),
      });
      continue;
    }
    if (line.type === "SYSTEM_MESSAGE" || line.type === "USER_INPUT") {
      // The opening envelope around the launch prompt already shown above.
      if (line.index === 0 && launchPrompt && line.content?.includes(launchPrompt)) continue;
      if (text) entries.push({ id, role: "user", text, toolUses: [] });
      continue;
    }
    // A tool's result (`VIEW_FILE`, `RUN_COMMAND`, `GENERIC`, ...).
    if (!text) continue;
    entries.push({
      id,
      role: "system",
      text: "",
      toolUses: [],
      outputPreview: text,
      ...(line.error !== undefined || line.status === "ERROR" ? { outputIsError: true } : {}),
    });
  }
  return entries;
}

/** The end of a child's transcript, parsed; `undefined` when it has none. */
export async function readAntigravityTranscriptTail(
  profileDir: string,
  childId: string,
  options?: { readonly tailBytes?: number; readonly budget?: ReadBudget },
) {
  if (!NATIVE_ID.test(childId)) return undefined;
  const file = await openAntigravityProfileFile(
    profileDir,
    generated(childId, "logs", "transcript.jsonl"),
  );
  if (typeof file === "string") return undefined;
  const { handle, size } = file;
  try {
    const requestedTail = options?.tailBytes ?? TRANSCRIPT_TAIL_BYTES;
    const allowedBytes =
      options?.budget !== undefined ? Math.min(requestedTail, options.budget.bytes) : requestedTail;
    if (allowedBytes <= 0) return undefined;
    const start = Math.max(0, size - allowedBytes);
    // One byte more says whether the window starts on a line boundary.
    const readFrom = Math.max(0, start - 1);
    const toRead = Math.min(size - readFrom, allowedBytes + (start > 0 ? 1 : 0));
    if (toRead <= 0) return { lines: [], truncated: start > 0 };
    // A bounded window; a file still growing is read as far as it was checked.
    const buffer = Buffer.alloc(toRead);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readFrom);
    if (options?.budget !== undefined) {
      options.budget.bytes = Math.max(0, options.budget.bytes - bytesRead);
    }
    const bytes = buffer.subarray(0, bytesRead);
    const firstLine = start > 0 ? bytes.indexOf(0x0a) + 1 : 0;
    if (start > 0 && firstLine === 0) return { lines: [], truncated: true };
    const lines = bytes
      .toString("utf8", firstLine)
      .split("\n")
      .flatMap((line) => {
        const parsed = parseTranscriptLine(line);
        return parsed === undefined ? [] : [parsed];
      });
    return { lines, truncated: start > 0 };
  } finally {
    await handle.close();
  }
}
const readTranscriptTail = readAntigravityTranscriptTail;

/**
 * The child a launching call started and its recent steps, or `undefined`
 * when the records don't name exactly one child for it.
 */
export const antigravityChildTranscript = (
  profileDir: string,
  parentId: string,
  launchCallId: string,
) =>
  Effect.tryPromise(async () => {
    const read = await readChildren(profileDir, parentId);
    const child = "reason" in read ? undefined : findChildByEntryId(read.children, launchCallId);
    if (child === undefined) return undefined;
    const transcript = await readTranscriptTail(profileDir, child.conversationId).catch(
      () => undefined,
    );
    return {
      child,
      entries: antigravityTranscriptEntries(transcript?.lines ?? [], child.launch.prompt),
      truncated: transcript?.truncated ?? false,
    };
  }).pipe(Effect.orElseSucceed(() => undefined));
