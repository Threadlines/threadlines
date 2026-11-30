// @effect-diagnostics nodeBuiltinImport:off -- reads Antigravity's on-disk swarm records with bounded fs reads.
/**
 * Reads Antigravity's native `/swarm` board, roster, optional narrator
 * overview (`view.json`), and per-member transcripts from disk.
 *
 * THIS READS A PRIVATE FORMAT (`agy` 1.5.14+): all files live under
 * `<profile>/antigravity-acp/brain/<sessionId>/.system_generated/swarm/`:
 * - `members.json`: swarm title and member roster
 * - `board.jsonl`: append-only shared message board
 * - `view.json` (or `<narratorConv>/swarm_view/view.json`): narrator Overview JSON
 *
 * Security invariants:
 * - Every conversation ID (root session, roster member, narrator) is validated
 *   against `ANTIGRAVITY_NATIVE_ID` before constructing any path.
 * - Every file is opened through `openAntigravityProfileFile` (no symlinks,
 *   regular files inside the instance's profile, handle re-verified).
 * - Child-side launch ownership is verified via BFS rooted at `parentId`
 *   before reading ANY child transcript preview, error, narrator `view.json`,
 *   or full member transcript.
 * - One shared byte budget and member cap bound the entire poll.
 * - `view.html` is never read or served; `view.json` is strictly sanitized.
 *
 * @module provider/antigravity/AntigravitySwarmBoard
 */
import { createHash } from "node:crypto";

import type {
  ProviderSubagentTranscriptEntry,
  SwarmBoardPost,
  SwarmChannel,
  SwarmMember,
  SwarmMemberState,
  SwarmMention,
  SwarmOverview,
  SwarmOverviewAttention,
  SwarmOverviewAttentionKind,
  SwarmOverviewAttentionSeverity,
  SwarmOverviewNote,
  SwarmOverviewRef,
  SwarmOverviewWorkstream,
  SwarmOverviewWorkstreamState,
  SwarmSnapshot,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";

import {
  ANTIGRAVITY_NATIVE_ID,
  antigravityLaunchCall,
  antigravityTranscriptEntries,
  readAntigravityInbox,
  readAntigravityTranscriptTail,
  type AntigravityReadBudget,
  type AntigravityTranscriptLine,
} from "./AntigravityChildRecords.ts";
import { readOpenedRegularFile } from "./AntigravityFileReads.ts";
import { openAntigravityProfileFile } from "./AntigravitySessionLog.ts";
import { boundAntigravityText } from "./AntigravityToolCalls.ts";

const MAX_SWARM_MEMBERS = 64;
const MAX_SWARM_READ_BYTES = 8 * 1024 * 1024;
const MAX_MEMBERS_FILE_BYTES = 1024 * 1024;
const MAX_VIEW_FILE_BYTES = 64 * 1024;
const BOARD_TAIL_BYTES = 512 * 1024;
const MAX_AROUND_SEQ_SCAN_BYTES = 2 * 1024 * 1024;
const MEMBER_PREVIEW_TAIL_BYTES = 64 * 1024;
const MEMBER_TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const DEFAULT_POST_LIMIT = 200;
const MAX_POST_LIMIT = 500;
const POST_TEXT_LIMIT = 8_000;
/** Previews stay generous here so secret scrubbing runs before final display clipping. */
const RAW_PREVIEW_LIMIT = 512;
const MAX_OVERVIEW_ITEMS = 24;
const MAX_OVERVIEW_REFS = 16;
const MAX_OVERVIEW_TEXT = 1_000;
const MAX_LABEL_LEN = 200;
const MAIN_CHANNEL = "main";
const ROLE_WORKER_RE = /^(?:narrator|monitor)(?:-\d+)?$/u;
const NAME_RUNE = /[\p{L}\p{Nd}_-]/u;

/**
 * Deterministic opaque lookup ids so raw member handles and channel names
 * never have to travel unredacted as filter or RPC keys.
 */
export function swarmMemberOpaqueId(rawName: string): string {
  const digest = createHash("sha256").update(`member:${rawName}`).digest("hex").slice(0, 16);
  return `m_${digest}`;
}

export function swarmChannelOpaqueId(rawChannel: string): string {
  if (rawChannel === MAIN_CHANNEL) return MAIN_CHANNEL;
  const digest = createHash("sha256").update(`channel:${rawChannel}`).digest("hex").slice(0, 16);
  return `c_${digest}`;
}

const ATTENTION_KINDS = new Set<SwarmOverviewAttentionKind>([
  "decision",
  "failure",
  "review",
  "stuck",
  "quota",
  "error",
  "fyi",
]);
const ATTENTION_SEVERITIES = new Set<SwarmOverviewAttentionSeverity>(["high", "med", "low"]);
const ATTENTION_PRIORITY: Readonly<Record<SwarmOverviewAttentionKind, number>> = {
  decision: 0,
  failure: 1,
  review: 2,
  stuck: 3,
  quota: 4,
  error: 5,
  fyi: 6,
};
const WORKSTREAM_STATES = new Set<SwarmOverviewWorkstreamState>([
  "queued",
  "active",
  "blocked",
  "review",
  "done",
  "failed",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringField = (value: unknown, key: string): string | undefined =>
  isRecord(value) && typeof value[key] === "string" ? value[key] : undefined;

const numberField = (value: unknown, key: string): number | undefined =>
  isRecord(value) && typeof value[key] === "number" && Number.isFinite(value[key])
    ? value[key]
    : undefined;

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const generated = (conversationId: string, ...rest: ReadonlyArray<string>) => [
  "brain",
  conversationId,
  ".system_generated",
  ...rest,
];

function isRoleWorker(role: string, memberName: string): boolean {
  const normalized = role.trim().toLowerCase();
  if (normalized && normalized !== "worker" && normalized !== "coordinator") {
    return true;
  }
  return ROLE_WORKER_RE.test(memberName.trim().toLowerCase());
}

function isNarratorMember(role: string, memberName: string): boolean {
  const normalizedRole = role.trim().toLowerCase();
  if (normalizedRole === "narrator") return true;
  if ((!normalizedRole || normalizedRole === "worker") && /^narrator(?:-\d+)?$/u.test(memberName)) {
    return true;
  }
  return false;
}

function suffixRank(name: string): number {
  const match = /-(\d+)$/u.exec(name);
  return match ? Number(match[1]) : 0;
}

interface RawRosterEntry {
  readonly id: string;
  readonly conversationId: string;
  readonly role: string;
  readonly isCoordinator: boolean;
  readonly isRoleWorker: boolean;
  readonly killed: boolean;
  readonly desiredState: string | undefined;
  readonly phase: string | undefined;
  readonly wakeMode: string | undefined;
  readonly waitSince: string | undefined;
  readonly lastReadSeq: number;
  readonly lastNudgedSeq: number;
  readonly model: string | undefined;
  readonly workspace: string | undefined;
}

interface ParsedRoster {
  readonly title: string | undefined;
  readonly coordinatorId: string | undefined;
  readonly entries: ReadonlyArray<RawRosterEntry>;
  readonly membersTruncated: boolean;
  readonly totalRosterEntries: number;
}

async function readBoundedJsonFile(
  profileDir: string,
  segments: ReadonlyArray<string>,
  maxFileBytes: number,
  budget: AntigravityReadBudget,
): Promise<{ readonly status: "ok"; readonly value: unknown } | "missing" | "unreadable"> {
  const file = await openAntigravityProfileFile(profileDir, segments);
  if (file === "missing") return "missing";
  if (file === "refused") return "unreadable";
  try {
    const allowed = Math.min(maxFileBytes, budget.bytes);
    if (allowed <= 0 || file.size > allowed) return "unreadable";
    const bytes = await readOpenedRegularFile(file.handle, {
      maxBytes: allowed,
      expectedSize: file.size,
    });
    if (bytes === undefined) return "unreadable";
    budget.bytes = Math.max(0, budget.bytes - bytes.length);
    const parsed = parseJson(bytes.toString("utf8"));
    return parsed === undefined ? "unreadable" : { status: "ok", value: parsed };
  } finally {
    await file.handle.close();
  }
}

function boundScrubbed(value: string, limit: number, scrubText?: (text: string) => string): string {
  const cleaned = scrubText ? scrubText(value) : value;
  return boundAntigravityText(cleaned, limit);
}

async function readSwarmRoster(
  profileDir: string,
  parentId: string,
  budget: AntigravityReadBudget,
  scrubText?: (text: string) => string,
): Promise<ParsedRoster | undefined> {
  if (!ANTIGRAVITY_NATIVE_ID.test(parentId)) return undefined;
  const result = await readBoundedJsonFile(
    profileDir,
    generated(parentId, "swarm", "members.json"),
    MAX_MEMBERS_FILE_BYTES,
    budget,
  );
  if (typeof result === "string") return undefined;
  if (!isRecord(result.value) || !isRecord(result.value.members)) return undefined;
  const rawTitle = stringField(result.value, "title")?.trim();
  const title = rawTitle ? boundScrubbed(rawTitle, MAX_LABEL_LEN, scrubText) : undefined;
  const rawEntries = Object.entries(result.value.members);
  const totalRosterEntries = rawEntries.length;
  const entries: Array<RawRosterEntry> = [];
  let coordinatorId: string | undefined;
  let membersTruncated = false;

  for (const [rawName, value] of rawEntries) {
    const id = rawName.trim();
    if (!id || !isRecord(value)) continue;
    const convId = stringField(value, "conversation_id")?.trim();
    if (!convId || !ANTIGRAVITY_NATIVE_ID.test(convId)) continue;
    const rawRole = stringField(value, "role")?.trim() || "worker";
    const isCoordinator = convId === parentId;
    if (isCoordinator) {
      coordinatorId ??= id;
    }
    if (entries.length >= MAX_SWARM_MEMBERS) {
      membersTruncated = true;
      if (!isCoordinator) continue;
    }
    const desiredState = stringField(value, "desired_state")?.trim().toUpperCase() || undefined;
    const phase = stringField(value, "phase")?.trim().toUpperCase() || undefined;
    const rawWakeMode = stringField(value, "wake_mode")?.trim().toLowerCase() || undefined;
    const wakeMode = rawWakeMode ? boundScrubbed(rawWakeMode, MAX_LABEL_LEN, scrubText) : undefined;
    const waitSince = stringField(value, "wait_since")?.trim() || undefined;
    const lastReadSeq = Math.max(0, Math.trunc(numberField(value, "last_read_seq") ?? 0));
    const lastNudgedSeq = Math.max(0, Math.trunc(numberField(value, "last_nudged_seq") ?? 0));
    const model = stringField(value, "model")?.trim() || undefined;
    const workspace =
      stringField(value, "workspace")?.trim() ||
      stringField(value, "workspace_mode")?.trim() ||
      undefined;
    const killed = value.killed === true || desiredState === "KILLED" || phase === "KILLED";
    const role = isCoordinator ? "coordinator" : boundScrubbed(rawRole, MAX_LABEL_LEN, scrubText);
    const entry: RawRosterEntry = {
      id,
      conversationId: convId,
      role,
      isCoordinator,
      isRoleWorker: !isCoordinator && isRoleWorker(rawRole, id),
      killed,
      desiredState,
      phase,
      wakeMode,
      waitSince,
      lastReadSeq,
      lastNudgedSeq,
      model: model ? boundScrubbed(model, MAX_LABEL_LEN, scrubText) : undefined,
      workspace: workspace ? boundScrubbed(workspace, MAX_LABEL_LEN, scrubText) : undefined,
    };
    if (entries.length < MAX_SWARM_MEMBERS) {
      entries.push(entry);
    } else if (isCoordinator) {
      entries[entries.length - 1] = entry;
    }
  }

  return {
    title,
    coordinatorId,
    entries,
    membersTruncated,
    totalRosterEntries,
  };
}

interface VerifiedMemberInfo {
  readonly conversationId: string;
  readonly launchPrompt: string;
}

/**
 * Verifies roster member ownership starting strictly from `parentId`.
 * A member is verified only if its conversation is `parentId` (coordinator)
 * or its own inbox contains a valid launch call (`swarm` add / `invoke_subagent`)
 * from an already-verified roster conversation. Every candidate inbox is read
 * at most once and charged to the shared byte budget.
 */
async function verifyRosterOwnership(
  profileDir: string,
  parentId: string,
  entries: ReadonlyArray<RawRosterEntry>,
  budget: AntigravityReadBudget,
): Promise<{
  readonly verified: ReadonlyMap<string, VerifiedMemberInfo>;
  readonly budgetExhausted: boolean;
}> {
  const verified = new Map<string, VerifiedMemberInfo>([
    [parentId, { conversationId: parentId, launchPrompt: "" }],
  ]);
  const inboxes = new Map<string, ReadonlyArray<unknown>>();
  let budgetExhausted = false;

  const candidates: Array<RawRosterEntry> = [];
  const seenConvIds = new Set<string>([parentId]);
  for (const entry of entries) {
    if (seenConvIds.has(entry.conversationId)) continue;
    seenConvIds.add(entry.conversationId);
    candidates.push(entry);
  }

  for (const candidate of candidates) {
    if (budget.bytes <= 0) {
      budgetExhausted = true;
      break;
    }
    const inbox = await readAntigravityInbox(profileDir, candidate.conversationId, budget);
    if (inbox !== undefined) {
      inboxes.set(candidate.conversationId, inbox.messages);
    }
  }

  // Fixed-point BFS so workers spawned by verified workers also verify cleanly
  // while unrelated conversations without a launch chain from `parentId` fail.
  let progress = true;
  while (progress) {
    progress = false;
    for (const candidate of candidates) {
      if (verified.has(candidate.conversationId)) continue;
      const messages = inboxes.get(candidate.conversationId);
      if (messages === undefined) continue;
      for (const message of messages) {
        const sender = stringField(message, "sender");
        if (!sender || !verified.has(sender)) continue;
        const call = antigravityLaunchCall(message, sender);
        if (call === undefined) continue;
        // Require affirmative `action: "add"` evidence for `swarm` tool calls so
        // missing or malformed arguments cannot authorize reading private transcripts.
        if (
          call.name === "swarm" &&
          (!isRecord(call.args) || stringField(call.args, "action")?.trim().toLowerCase() !== "add")
        ) {
          continue;
        }
        const launchPrompt = stringField(message, "content")?.trim() ?? "";
        verified.set(candidate.conversationId, {
          conversationId: candidate.conversationId,
          launchPrompt,
        });
        progress = true;
        break;
      }
    }
  }

  return { verified, budgetExhausted };
}

// ── Mentions & board parsing ──────────────────────────────────────────

function namedToken(lowerText: string, lowerName: string): boolean {
  if (!lowerName) return false;
  for (let i = lowerText.indexOf("@"); i >= 0; i = lowerText.indexOf("@", i + 1)) {
    if (i > 0) {
      const before = [...lowerText.slice(Math.max(0, i - 2), i)].pop();
      if (before !== undefined && NAME_RUNE.test(before)) continue;
    }
    if (!lowerText.startsWith(lowerName, i + 1)) continue;
    const j = i + 1 + lowerName.length;
    if (j >= lowerText.length) return true;
    const after = lowerText.codePointAt(j);
    if (after === undefined || !NAME_RUNE.test(String.fromCodePoint(after))) return true;
  }
  return false;
}

function mentionsMember(lowerText: string, lowerName: string): boolean {
  if (namedToken(lowerText, lowerName)) return true;
  const copyPrefix = /^(.+)-\d+$/u.exec(lowerName);
  return copyPrefix?.[1] ? namedToken(lowerText, copyPrefix[1]) : false;
}

function extractMentions(
  text: string,
  memberNames: ReadonlyArray<string>,
  scrubText?: (text: string) => string,
): { readonly mentions: ReadonlyArray<SwarmMention>; readonly mentionsAll: boolean } {
  const lower = text.toLowerCase();
  const mentions: Array<SwarmMention> = [];
  for (const name of memberNames) {
    if (mentionsMember(lower, name.toLowerCase())) {
      mentions.push({
        id: swarmMemberOpaqueId(name),
        label: boundScrubbed(name, MAX_LABEL_LEN, scrubText),
      });
    }
  }
  return { mentions, mentionsAll: namedToken(lower, "all") };
}

function parseBoardPostLine(
  rawLine: string,
  memberNames: ReadonlyArray<string>,
  scrubText?: (text: string) => string,
): SwarmBoardPost | undefined {
  const parsed = parseJson(rawLine);
  if (!isRecord(parsed)) return undefined;
  const seq = numberField(parsed, "seq");
  if (seq === undefined || !Number.isInteger(seq) || seq < 0) return undefined;
  const rawAgent = stringField(parsed, "agent")?.trim();
  if (!rawAgent) return undefined;
  const rawChannel = stringField(parsed, "channel")?.trim();
  const channelName = rawChannel && rawChannel.length > 0 ? rawChannel : MAIN_CHANNEL;
  const control = isRecord(parsed.control) ? parsed.control : undefined;
  const rawText = stringField(parsed, "text") ?? "";
  let text = rawText;
  let kind = stringField(parsed, "kind")?.trim() || undefined;
  if (!text.trim() && control !== undefined) {
    const op = stringField(control, "op") ?? "update";
    const ctrlChannel = stringField(control, "channel") ?? channelName;
    text = `Channel ${op}: #${ctrlChannel}`;
    kind ??= "control";
  }
  const rawTime = stringField(parsed, "time")?.trim() || undefined;
  const time = rawTime ? boundScrubbed(rawTime, MAX_LABEL_LEN, scrubText) : undefined;
  const safeKind = kind ? boundScrubbed(kind, MAX_LABEL_LEN, scrubText) : undefined;
  const { mentions, mentionsAll } = extractMentions(text, memberNames, scrubText);
  return {
    seq,
    agentId: swarmMemberOpaqueId(rawAgent),
    agent: boundScrubbed(rawAgent, MAX_LABEL_LEN, scrubText),
    channelId: swarmChannelOpaqueId(channelName),
    channel: boundScrubbed(channelName, MAX_LABEL_LEN, scrubText),
    text: boundScrubbed(text, POST_TEXT_LIMIT, scrubText),
    ...(time !== undefined ? { time } : {}),
    ...(safeKind !== undefined ? { kind: safeKind } : {}),
    mentions,
    mentionsAll,
  };
}

async function scanBoardForSeq(
  handle: Awaited<ReturnType<typeof openAntigravityProfileFile>> extends infer T
    ? T extends { readonly handle: infer H }
      ? H
      : never
    : never,
  fileSize: number,
  targetSeq: number,
  memberIds: ReadonlyArray<string>,
  budget: AntigravityReadBudget,
  scrubText?: (text: string) => string,
): Promise<SwarmBoardPost | undefined> {
  const maxScan = Math.min(fileSize, MAX_AROUND_SEQ_SCAN_BYTES, budget.bytes);
  if (maxScan <= 0) return undefined;
  const chunkSize = 64 * 1024;
  let offset = 0;
  let carry = "";
  while (offset < maxScan) {
    const toRead = Math.min(chunkSize, maxScan - offset);
    const buffer = Buffer.alloc(toRead);
    const { bytesRead } = await handle.read(buffer, 0, toRead, offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
    budget.bytes = Math.max(0, budget.bytes - bytesRead);
    const chunk = carry + buffer.toString("utf8", 0, bytesRead);
    const lines = chunk.split("\n");
    carry = offset < maxScan ? (lines.pop() ?? "") : "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const post = parseBoardPostLine(line, memberIds, scrubText);
      if (post?.seq === targetSeq) return post;
      if (post && post.seq > targetSeq) return undefined;
    }
  }
  if (carry.trim()) {
    const post = parseBoardPostLine(carry, memberIds, scrubText);
    if (post?.seq === targetSeq) return post;
  }
  return undefined;
}

async function readSwarmBoard(
  profileDir: string,
  parentId: string,
  memberIds: ReadonlyArray<string>,
  postLimit: number,
  aroundSeq: number | undefined,
  budget: AntigravityReadBudget,
  scrubText?: (text: string) => string,
): Promise<{
  readonly posts: ReadonlyArray<SwarmBoardPost>;
  readonly postsTruncated: boolean;
  readonly headSeq: number;
  readonly channels: ReadonlyArray<SwarmChannel>;
  readonly postCountByAgent: ReadonlyMap<string, number>;
  readonly latestPostByAgent: ReadonlyMap<string, SwarmBoardPost>;
  readonly latestTime: string | undefined;
  readonly targetPost: SwarmBoardPost | undefined;
  readonly targetSeqMissing: boolean;
}> {
  const empty = {
    posts: [],
    postsTruncated: false,
    headSeq: 0,
    channels: [],
    postCountByAgent: new Map<string, number>(),
    latestPostByAgent: new Map<string, SwarmBoardPost>(),
    latestTime: undefined,
    targetPost: undefined,
    targetSeqMissing: aroundSeq !== undefined,
  };
  if (!ANTIGRAVITY_NATIVE_ID.test(parentId)) return empty;
  const file = await openAntigravityProfileFile(
    profileDir,
    generated(parentId, "swarm", "board.jsonl"),
  );
  if (typeof file === "string") return empty;
  const { handle, size } = file;
  try {
    const allowedBytes = Math.min(BOARD_TAIL_BYTES, budget.bytes);
    if (allowedBytes <= 0 || size === 0) return empty;
    const start = Math.max(0, size - allowedBytes);
    const readFrom = Math.max(0, start - 1);
    const toRead = Math.min(size - readFrom, allowedBytes + (start > 0 ? 1 : 0));
    const buffer = Buffer.alloc(toRead);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readFrom);
    budget.bytes = Math.max(0, budget.bytes - bytesRead);
    const bytes = buffer.subarray(0, bytesRead);
    const firstLine = start > 0 ? bytes.indexOf(0x0a) + 1 : 0;
    if (start > 0 && firstLine === 0) {
      return { ...empty, postsTruncated: true };
    }
    const allParsed: Array<SwarmBoardPost> = [];
    for (const rawLine of bytes.toString("utf8", firstLine).split("\n")) {
      if (!rawLine.trim()) continue;
      const post = parseBoardPostLine(rawLine, memberIds, scrubText);
      if (post !== undefined) allParsed.push(post);
    }
    const postCountByAgent = new Map<string, number>();
    const latestPostByAgent = new Map<string, SwarmBoardPost>();
    const channelMap = new Map<string, SwarmChannel>();
    let headSeq = 0;
    let latestTime: string | undefined;
    for (const post of allParsed) {
      if (post.seq > headSeq) headSeq = post.seq;
      postCountByAgent.set(post.agentId, (postCountByAgent.get(post.agentId) ?? 0) + 1);
      latestPostByAgent.set(post.agentId, post);
      if (!channelMap.has(post.channelId)) {
        channelMap.set(post.channelId, { id: post.channelId, label: post.channel });
      }
      if (post.time !== undefined) latestTime = post.time;
    }
    const boundedLimit = Math.min(Math.max(postLimit, 1), MAX_POST_LIMIT);
    const trimmedByCount = allParsed.length > boundedLimit;
    const posts = trimmedByCount ? allParsed.slice(allParsed.length - boundedLimit) : allParsed;
    const postsTruncated = start > 0 || trimmedByCount;

    let targetPost: SwarmBoardPost | undefined;
    let targetSeqMissing = false;
    if (aroundSeq !== undefined) {
      const inWindow = posts.find((post) => post.seq === aroundSeq);
      if (inWindow === undefined) {
        const inParsedTail = allParsed.find((post) => post.seq === aroundSeq);
        if (inParsedTail !== undefined) {
          targetPost = inParsedTail;
        } else if (start > 0) {
          targetPost = await scanBoardForSeq(handle, size, aroundSeq, memberIds, budget, scrubText);
          targetSeqMissing = targetPost === undefined;
        } else {
          targetSeqMissing = true;
        }
      }
    }

    // Keep `main` first when present.
    const channels = [...channelMap.values()].toSorted((left, right) => {
      if (left.id === MAIN_CHANNEL && right.id !== MAIN_CHANNEL) return -1;
      if (right.id === MAIN_CHANNEL && left.id !== MAIN_CHANNEL) return 1;
      return left.id.localeCompare(right.id);
    });

    return {
      posts,
      postsTruncated,
      headSeq,
      channels,
      postCountByAgent,
      latestPostByAgent,
      latestTime,
      targetPost,
      targetSeqMissing,
    };
  } finally {
    await handle.close();
  }
}

// ── Member state & preview from verified transcript tail ──────────────

function summarizeTranscriptTail(
  lines: ReadonlyArray<AntigravityTranscriptLine>,
  scrubText?: (text: string) => string,
): {
  readonly transcriptState: "working" | "waiting" | undefined;
  readonly latestActivity: string | undefined;
  readonly lastError: string | undefined;
} {
  if (lines.length === 0) {
    return { transcriptState: undefined, latestActivity: undefined, lastError: undefined };
  }
  const last = lines[lines.length - 1]!;
  let transcriptState: "working" | "waiting" = "working";
  if (last.type === "PLANNER_RESPONSE" && last.toolCalls.length === 0) {
    transcriptState = "waiting";
  } else {
    // Check if the most recent planner batch invoked `swarm_wait` and it completed.
    let lastPlannerIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i]!.type === "PLANNER_RESPONSE") {
        lastPlannerIdx = i;
        break;
      }
    }
    if (lastPlannerIdx >= 0 && lastPlannerIdx < lines.length - 1) {
      const planner = lines[lastPlannerIdx]!;
      const hasSwarmWait = planner.toolCalls.some((call) => call.name === "swarm_wait");
      if (hasSwarmWait) {
        const tailSteps = lines.slice(lastPlannerIdx + 1);
        const waitDone = tailSteps.some(
          (step) =>
            step.status?.toUpperCase() === "DONE" ||
            step.type.toUpperCase().includes("SWARM_WAIT") ||
            (step.content?.toLowerCase().includes("parked") ?? false),
        );
        if (waitDone) {
          transcriptState = "waiting";
        }
      }
    }
  }

  let lastError: string | undefined;
  if (last.type === "ERROR_MESSAGE" || last.status?.toUpperCase() === "ERROR" || last.error) {
    const rawErr = (last.error ?? last.content ?? "").trim();
    if (rawErr) lastError = boundScrubbed(rawErr, RAW_PREVIEW_LIMIT, scrubText);
  }

  let latestActivity: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const step = lines[i]!;
    if (step.type === "PLANNER_RESPONSE") {
      if (step.toolCalls.length > 0) {
        const lastCall = step.toolCalls[step.toolCalls.length - 1]!;
        latestActivity = boundScrubbed(lastCall.name, RAW_PREVIEW_LIMIT, scrubText);
        break;
      }
      const prose = step.content?.trim();
      if (prose) {
        const firstLine = prose.split("\n").find((line) => line.trim().length > 0) ?? prose;
        latestActivity = boundScrubbed(firstLine.trim(), RAW_PREVIEW_LIMIT, scrubText);
        break;
      }
    }
  }

  return { transcriptState, latestActivity, lastError };
}

function resolveMemberState(
  entry: RawRosterEntry,
  transcriptState: "working" | "waiting" | undefined,
): SwarmMemberState {
  if (entry.killed) return "killed";
  if (entry.desiredState === "STOPPED" || entry.phase === "STOPPED") return "stopped";
  // Explicit working/running roster state wins over an older transcript turn
  // (e.g. Round 2 right after waking a parked worker, before its first new step).
  if (
    entry.desiredState === "WORKING" ||
    entry.desiredState === "RUNNING" ||
    entry.phase === "WORKING" ||
    entry.phase === "RUNNING" ||
    entry.wakeMode === "working"
  ) {
    return "working";
  }
  if (
    entry.desiredState === "WAITING" ||
    entry.desiredState === "PARKED" ||
    entry.desiredState === "IDLE" ||
    entry.phase === "WAITING" ||
    entry.phase === "PARKED" ||
    entry.phase === "IDLE"
  ) {
    return "waiting";
  }
  if (entry.lastNudgedSeq > entry.lastReadSeq) {
    return "working";
  }
  if (transcriptState !== undefined) {
    return transcriptState;
  }
  if (entry.waitSince || entry.wakeMode === "mentions" || entry.wakeMode === "anything") {
    return "waiting";
  }
  return "working";
}

// ── Sanitized narrator Overview (`view.json`) ─────────────────────────

function sanitizeRefs(
  raw: unknown,
  headSeq: number,
  rosterIds: ReadonlySet<string>,
  scrubText?: (text: string) => string,
): ReadonlyArray<SwarmOverviewRef> {
  if (!Array.isArray(raw)) return [];
  const refs: Array<SwarmOverviewRef> = [];
  for (const item of raw) {
    if (refs.length >= MAX_OVERVIEW_REFS) break;
    if (!isRecord(item)) continue;
    const seq = numberField(item, "seq");
    if (seq !== undefined && Number.isInteger(seq) && seq >= 0 && seq <= headSeq) {
      refs.push({ kind: "seq", seq });
      continue;
    }
    const member = stringField(item, "member")?.trim().replace(/^@+/u, "");
    if (member && rosterIds.has(member)) {
      refs.push({
        kind: "member",
        memberId: swarmMemberOpaqueId(member),
        memberLabel: boundScrubbed(member, MAX_LABEL_LEN, scrubText),
      });
    }
  }
  return refs;
}

function sanitizeOverview(
  raw: unknown,
  headSeq: number,
  rosterIds: ReadonlySet<string>,
  narrator: { readonly state: SwarmMemberState; readonly lastReadSeq: number } | undefined,
  scrubText?: (text: string) => string,
): SwarmOverview | undefined {
  if (!isRecord(raw)) return undefined;
  const asOfSeqRaw = numberField(raw, "as_of_seq");
  const asOfSeq =
    asOfSeqRaw !== undefined && Number.isInteger(asOfSeqRaw) && asOfSeqRaw >= 0
      ? asOfSeqRaw
      : undefined;
  const rawUpdatedAt = stringField(raw, "updated_at")?.trim();
  const updatedAt = rawUpdatedAt
    ? boundScrubbed(rawUpdatedAt, MAX_LABEL_LEN, scrubText)
    : undefined;
  const rawHeadline = stringField(raw, "headline")?.trim();
  const headline = rawHeadline
    ? boundScrubbed(rawHeadline, MAX_OVERVIEW_TEXT, scrubText)
    : undefined;

  let phase: SwarmOverview["phase"];
  if (isRecord(raw.phase)) {
    const label = stringField(raw.phase, "label")?.trim();
    const index = numberField(raw.phase, "index");
    const total = numberField(raw.phase, "total");
    if (
      label &&
      index !== undefined &&
      total !== undefined &&
      Number.isInteger(index) &&
      Number.isInteger(total) &&
      index >= 0 &&
      total >= 0
    ) {
      phase = {
        label: boundScrubbed(label, MAX_LABEL_LEN, scrubText),
        index,
        total,
      };
    }
  }

  const attention: Array<SwarmOverviewAttention> = [];
  if (Array.isArray(raw.attention)) {
    for (const [idx, item] of raw.attention.entries()) {
      if (attention.length >= MAX_OVERVIEW_ITEMS) break;
      if (!isRecord(item)) continue;
      const title = stringField(item, "title")?.trim();
      if (!title) continue;
      const rawKind = stringField(item, "kind")?.trim().toLowerCase() as
        | SwarmOverviewAttentionKind
        | undefined;
      const kind: SwarmOverviewAttentionKind =
        rawKind && ATTENTION_KINDS.has(rawKind) ? rawKind : "fyi";
      const rawSeverity = stringField(item, "severity")?.trim().toLowerCase() as
        | SwarmOverviewAttentionSeverity
        | undefined;
      const severity: SwarmOverviewAttentionSeverity =
        rawSeverity && ATTENTION_SEVERITIES.has(rawSeverity) ? rawSeverity : "med";
      const id = stringField(item, "id")?.trim() || `attention-${idx}`;
      const why = stringField(item, "why")?.trim();
      attention.push({
        id: boundScrubbed(id, MAX_LABEL_LEN, scrubText),
        kind,
        severity,
        title: boundScrubbed(title, MAX_OVERVIEW_TEXT, scrubText),
        ...(why ? { why: boundScrubbed(why, MAX_OVERVIEW_TEXT, scrubText) } : {}),
        refs: sanitizeRefs(item.refs, headSeq, rosterIds, scrubText),
      });
    }
  }
  attention.sort((a, b) => ATTENTION_PRIORITY[a.kind] - ATTENTION_PRIORITY[b.kind]);

  const workstreams: Array<SwarmOverviewWorkstream> = [];
  if (Array.isArray(raw.workstreams)) {
    for (const [idx, item] of raw.workstreams.entries()) {
      if (workstreams.length >= MAX_OVERVIEW_ITEMS) break;
      if (!isRecord(item)) continue;
      const title = stringField(item, "title")?.trim();
      if (!title) continue;
      const rawState = stringField(item, "state")?.trim().toLowerCase() as
        | SwarmOverviewWorkstreamState
        | undefined;
      const state: SwarmOverviewWorkstreamState =
        rawState && WORKSTREAM_STATES.has(rawState) ? rawState : "queued";
      const id = stringField(item, "id")?.trim() || `workstream-${idx}`;
      const note = stringField(item, "note")?.trim();
      const owners: Array<SwarmMention> = [];
      if (Array.isArray(item.owners)) {
        for (const owner of item.owners) {
          if (owners.length >= 8) break;
          if (typeof owner !== "string") continue;
          const clean = owner.trim().replace(/^@+/u, "");
          if (clean && rosterIds.has(clean)) {
            owners.push({
              id: swarmMemberOpaqueId(clean),
              label: boundScrubbed(clean, MAX_LABEL_LEN, scrubText),
            });
          }
        }
      }
      workstreams.push({
        id: boundScrubbed(id, MAX_LABEL_LEN, scrubText),
        title: boundScrubbed(title, MAX_OVERVIEW_TEXT, scrubText),
        owners,
        state,
        ...(note ? { note: boundScrubbed(note, MAX_OVERVIEW_TEXT, scrubText) } : {}),
        refs: sanitizeRefs(item.refs, headSeq, rosterIds, scrubText),
      });
    }
  }

  const parseNotes = (source: unknown, prefix: string): Array<SwarmOverviewNote> => {
    if (!Array.isArray(source)) return [];
    const notes: Array<SwarmOverviewNote> = [];
    for (const [idx, item] of source.entries()) {
      if (notes.length >= MAX_OVERVIEW_ITEMS) break;
      if (!isRecord(item)) continue;
      const text = stringField(item, "text")?.trim();
      if (!text) continue;
      const id = stringField(item, "id")?.trim() || `${prefix}-${idx}`;
      notes.push({
        id: boundScrubbed(id, MAX_LABEL_LEN, scrubText),
        text: boundScrubbed(text, MAX_OVERVIEW_TEXT, scrubText),
        refs: sanitizeRefs(item.refs, headSeq, rosterIds, scrubText),
      });
    }
    return notes;
  };

  const milestones = parseNotes(raw.milestones, "milestone");
  const risks = parseNotes(raw.risks, "risk");

  if (
    !headline &&
    !phase &&
    attention.length === 0 &&
    workstreams.length === 0 &&
    milestones.length === 0 &&
    risks.length === 0
  ) {
    return undefined;
  }

  const newestCovered = Math.max(asOfSeq ?? 0, narrator?.lastReadSeq ?? 0);
  const stale =
    headSeq - newestCovered >= 10 && (narrator === undefined || narrator.state !== "working");

  return {
    ...(asOfSeq !== undefined ? { asOfSeq } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(headline !== undefined ? { headline } : {}),
    ...(phase !== undefined ? { phase } : {}),
    attention,
    workstreams,
    milestones,
    risks,
    stale,
  };
}

async function readSwarmOverview(
  profileDir: string,
  parentId: string,
  verifiedNarratorConvId: string | undefined,
  headSeq: number,
  rosterIds: ReadonlySet<string>,
  narrator: { readonly state: SwarmMemberState; readonly lastReadSeq: number } | undefined,
  budget: AntigravityReadBudget,
  scrubText?: (text: string) => string,
): Promise<SwarmOverview | undefined> {
  if (!ANTIGRAVITY_NATIVE_ID.test(parentId)) return undefined;
  const primary = await readBoundedJsonFile(
    profileDir,
    generated(parentId, "swarm", "view.json"),
    MAX_VIEW_FILE_BYTES,
    budget,
  );
  if (typeof primary === "object" && primary.status === "ok") {
    return sanitizeOverview(primary.value, headSeq, rosterIds, narrator, scrubText);
  }
  if (verifiedNarratorConvId !== undefined && ANTIGRAVITY_NATIVE_ID.test(verifiedNarratorConvId)) {
    const fallback = await readBoundedJsonFile(
      profileDir,
      ["brain", verifiedNarratorConvId, "swarm_view", "view.json"],
      MAX_VIEW_FILE_BYTES,
      budget,
    );
    if (typeof fallback === "object" && fallback.status === "ok") {
      return sanitizeOverview(fallback.value, headSeq, rosterIds, narrator, scrubText);
    }
  }
  return undefined;
}

// ── Public readers ────────────────────────────────────────────────────

export const readAntigravitySwarmState = (
  profileDir: string,
  input: {
    readonly sessionId: string;
    readonly swarmId: string;
    readonly sessionLive: boolean;
    readonly postLimit?: number;
    readonly aroundSeq?: number;
    readonly scrubText?: (text: string) => string;
  },
): Effect.Effect<SwarmSnapshot | undefined> =>
  Effect.tryPromise(async () => {
    const parentId = input.sessionId.trim();
    if (!ANTIGRAVITY_NATIVE_ID.test(parentId)) return undefined;
    const scrubText = input.scrubText;

    const budget: AntigravityReadBudget = { bytes: MAX_SWARM_READ_BYTES };
    const roster = await readSwarmRoster(profileDir, parentId, budget, scrubText);
    if (roster === undefined || roster.entries.length === 0) return undefined;

    const { verified, budgetExhausted } = await verifyRosterOwnership(
      profileDir,
      parentId,
      roster.entries,
      budget,
    );

    const memberIds = roster.entries.map((entry) => entry.id);
    const rosterIdSet = new Set(memberIds);
    const board = await readSwarmBoard(
      profileDir,
      parentId,
      memberIds,
      input.postLimit ?? DEFAULT_POST_LIMIT,
      input.aroundSeq,
      budget,
      scrubText,
    );

    const members: Array<SwarmMember> = [];
    let narratorForOverview:
      | {
          readonly entry: RawRosterEntry;
          readonly state: SwarmMemberState;
          readonly verified: boolean;
        }
      | undefined;

    for (const entry of roster.entries) {
      const isVerified = verified.has(entry.conversationId);
      let transcriptSummary:
        | {
            readonly transcriptState: "working" | "waiting" | undefined;
            readonly latestActivity: string | undefined;
            readonly lastError: string | undefined;
          }
        | undefined;
      // Never read a transcript unless child ownership is verified (or it is the coordinator itself).
      if (isVerified && !entry.isCoordinator && !entry.killed && budget.bytes > 0) {
        const tail = await readAntigravityTranscriptTail(profileDir, entry.conversationId, {
          tailBytes: MEMBER_PREVIEW_TAIL_BYTES,
          budget,
        });
        if (tail !== undefined) {
          transcriptSummary = summarizeTranscriptTail(tail.lines, scrubText);
        }
      }
      const opaqueId = swarmMemberOpaqueId(entry.id);
      const state = resolveMemberState(entry, transcriptSummary?.transcriptState);
      const latestPost = board.latestPostByAgent.get(opaqueId);
      const postFallback = latestPost?.text
        ? boundScrubbed(
            latestPost.text.split("\n").find((line) => line.trim().length > 0) ?? latestPost.text,
            RAW_PREVIEW_LIMIT,
            scrubText,
          )
        : undefined;
      const latestActivity = transcriptSummary?.latestActivity ?? postFallback;
      const lastError = transcriptSummary?.lastError;
      const unreadCount = Math.max(0, board.headSeq - entry.lastReadSeq);
      const postCount = board.postCountByAgent.get(opaqueId) ?? 0;
      const member: SwarmMember = {
        id: opaqueId,
        name: boundScrubbed(entry.id, MAX_LABEL_LEN, scrubText),
        conversationId: entry.conversationId,
        role: entry.role,
        isCoordinator: entry.isCoordinator,
        isRoleWorker: entry.isRoleWorker,
        state,
        ...(entry.model !== undefined ? { model: entry.model } : {}),
        ...(entry.wakeMode !== undefined ? { wakeMode: entry.wakeMode } : {}),
        ...(entry.workspace !== undefined ? { workspace: entry.workspace } : {}),
        unreadCount,
        postCount,
        ...(latestActivity !== undefined ? { latestActivity } : {}),
        ...(lastError !== undefined ? { lastError } : {}),
        canOpenTranscript: !entry.isCoordinator && isVerified,
      };
      members.push(member);

      if (isNarratorMember(entry.role, entry.id)) {
        const shouldReplace =
          narratorForOverview === undefined ||
          (narratorForOverview.entry.killed && !entry.killed) ||
          (narratorForOverview.entry.killed === entry.killed &&
            suffixRank(entry.id) >= suffixRank(narratorForOverview.entry.id));
        if (shouldReplace) {
          narratorForOverview = { entry, state, verified: isVerified };
        }
      }
    }

    const overview = await readSwarmOverview(
      profileDir,
      parentId,
      narratorForOverview?.verified ? narratorForOverview.entry.conversationId : undefined,
      board.headSeq,
      rosterIdSet,
      narratorForOverview
        ? {
            state: narratorForOverview.state,
            lastReadSeq: narratorForOverview.entry.lastReadSeq,
          }
        : undefined,
      budget,
      scrubText,
    );

    const taskWorkers = members.filter((member) => !member.isCoordinator && !member.isRoleWorker);
    const activeWorkerCount = taskWorkers.filter((member) => member.state === "working").length;

    return {
      swarmId: input.swarmId,
      sessionLive: input.sessionLive,
      ...(roster.title !== undefined ? { title: roster.title } : {}),
      ...(roster.coordinatorId !== undefined
        ? {
            coordinatorId: swarmMemberOpaqueId(roster.coordinatorId),
            coordinatorName: boundScrubbed(roster.coordinatorId, MAX_LABEL_LEN, scrubText),
          }
        : {}),
      headSeq: board.headSeq,
      members,
      membersTruncated: roster.membersTruncated || budgetExhausted,
      totalRosterEntries: roster.totalRosterEntries,
      channels: board.channels,
      posts: board.posts,
      postsTruncated: board.postsTruncated,
      ...(board.targetPost !== undefined ? { targetPost: board.targetPost } : {}),
      ...(board.targetSeqMissing ? { targetSeqMissing: true } : {}),
      ...(overview !== undefined ? { overview } : {}),
      activeWorkerCount,
      totalWorkerCount: taskWorkers.length,
      ...(board.latestTime !== undefined ? { updatedAt: board.latestTime } : {}),
    } satisfies SwarmSnapshot;
  }).pipe(Effect.orElseSucceed(() => undefined));

export const readAntigravitySwarmMemberTranscript = (
  profileDir: string,
  input: {
    readonly sessionId: string;
    readonly memberId: string;
  },
): Effect.Effect<
  | {
      readonly childId: string;
      readonly launch: { readonly role: string; readonly prompt: string; readonly model?: string };
      readonly entries: ReadonlyArray<ProviderSubagentTranscriptEntry>;
      readonly truncated: boolean;
    }
  | undefined
> =>
  Effect.tryPromise(async () => {
    const parentId = input.sessionId.trim();
    const memberId = input.memberId.trim();
    if (!ANTIGRAVITY_NATIVE_ID.test(parentId) || !memberId) return undefined;

    const budget: AntigravityReadBudget = { bytes: MAX_SWARM_READ_BYTES };
    const roster = await readSwarmRoster(profileDir, parentId, budget);
    if (roster === undefined) return undefined;
    // Match opaque member ids exclusively so a raw handle cannot shadow another member's opaque id.
    const entry = roster.entries.find(
      (candidate) => swarmMemberOpaqueId(candidate.id) === memberId,
    );
    if (entry === undefined || entry.isCoordinator) return undefined;

    const { verified } = await verifyRosterOwnership(profileDir, parentId, roster.entries, budget);
    const verifiedInfo = verified.get(entry.conversationId);
    if (verifiedInfo === undefined) return undefined;

    const tail = await readAntigravityTranscriptTail(profileDir, entry.conversationId, {
      tailBytes: MEMBER_TRANSCRIPT_TAIL_BYTES,
      budget,
    });
    return {
      childId: entry.conversationId,
      launch: {
        role: `@${entry.id}`,
        prompt: verifiedInfo.launchPrompt,
        ...(entry.model !== undefined ? { model: entry.model } : {}),
      },
      entries: antigravityTranscriptEntries(tail?.lines ?? [], verifiedInfo.launchPrompt),
      truncated: tail?.truncated ?? false,
    };
  }).pipe(Effect.orElseSucceed(() => undefined));
