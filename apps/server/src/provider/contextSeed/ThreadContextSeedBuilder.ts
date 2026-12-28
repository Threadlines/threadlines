// @effect-diagnostics nodeBuiltinImport:off
/**
 * ThreadContextSeedBuilder - assembles a provider-agnostic `ThreadContextSeed`
 * from the orchestration transcript for a cross-driver handoff or moved thread.
 *
 * The seed is built deterministically from recent conversation messages,
 * deduplicated tool actions (with normalized paths, commands, and concise
 * outputs for failed or unfinished turns), any waiting proposed plan, and
 * available historical attachments verified on disk. Older history beyond the
 * recency/char budget is either compacted by an injected summarizer or replaced
 * with a deterministic truncation marker — so a handoff never hard-depends on
 * a model call.
 *
 * Read failures degrade to "no seed" (working-tree-only handoff) rather than
 * failing the turn, keeping the switch resilient.
 *
 * @module ThreadContextSeedBuilder
 */
import * as NodeFs from "node:fs/promises";

import {
  CHECKPOINT_FILES_ACTIVITY_ID_PREFIX,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ChatAttachment,
  type OrchestrationMessage,
  type OrchestrationProposedPlan,
  type OrchestrationThread,
  type ProviderDriverKind,
  type TextGenerationError,
  type ThreadContextSeed,
  type ThreadContextSeedEntry,
  type ThreadContextSeedMovedFrom,
  type ThreadId,
  type TurnId,
  type ThreadParticipantId,
} from "@threadlines/contracts";
import {
  DEFAULT_SEED_BUDGET,
  renderSeedEntries,
  type SeedBudget,
  splitSeedEntriesByBudget,
} from "@threadlines/shared/contextSeed";
import { isAttachmentOnlyBootstrapPrompt } from "@threadlines/shared/fileAttachments";
import { reachedAgent, transcriptAuthor } from "@threadlines/shared/messageAuthor";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { waitingPlanOf } from "../../orchestration/threadMoveCarry.ts";

export interface ThreadContextSeedBuildInput {
  readonly threadId: ThreadId;
  readonly fromProvider: ProviderDriverKind;
  readonly toProvider: ProviderDriverKind;
  readonly excludeMessageId?: string | undefined;
  /** Other messages the turn itself carries (a retry's `followUpMessageIds`). */
  readonly alsoExcludeMessageIds?: ReadonlyArray<string> | undefined;
  readonly cwd?: string | undefined;
  readonly budget?: SeedBudget;
  /**
   * Maximum historical attachments to include on the seed (defaults to
   * PROVIDER_SEND_TURN_MAX_ATTACHMENTS). Callers that already carry attachments
   * on the current turn pass the remaining slots so both counts agree.
   */
  readonly maxAttachments?: number | undefined;
  /**
   * In a room, the agent the seed is for (null: the thread's own agent): each
   * agent's replies are written under its name, and this one's as its own.
   */
  readonly forParticipantId?: ThreadParticipantId | null | undefined;
}

/**
 * Optional compaction hook. Returns a compact summary of older history. May
 * fail; the builder falls back to a deterministic truncation marker on failure
 * or empty output. Wired to the cheap text-generation model separately.
 */
export type ThreadHandoffSummarize = (input: {
  readonly text: string;
  readonly fromProvider: ProviderDriverKind;
}) => Effect.Effect<string, TextGenerationError>;

export interface ThreadContextSeedBuilderShape {
  /**
   * Build a seed for handing `threadId` from `fromProvider` to `toProvider`.
   * Returns `None` when the thread has no usable transcript (the new session
   * then starts on the shared working tree alone).
   */
  readonly build: (
    input: ThreadContextSeedBuildInput,
  ) => Effect.Effect<Option.Option<ThreadContextSeed>>;
}

export class ThreadContextSeedBuilder extends Context.Service<
  ThreadContextSeedBuilder,
  ThreadContextSeedBuilderShape
>()("threadlines/provider/contextSeed/ThreadContextSeedBuilder") {}

const MAX_COMMAND_CHARS = 220;
const MAX_DETAIL_CHARS = 220;
const MAX_TRAILING_COMMAND_OUTPUT_CHARS = 360;
const MAX_FAILED_COMMAND_OUTPUT_CHARS = 180;
const MAX_PLAN_EXCERPT_CHARS = 4_000;
const MAX_COMPLETED_TURN_TOOL_ENTRIES = 24;
const MAX_TRAILING_TURN_TOOL_ENTRIES = 60;
const TOOL_BUDGET_SHARE_WITH_MESSAGES = 0.45;
const TOOL_BUDGET_SHARE_UNFINISHED = 0.7;

const EPHEMERAL_TOOL_KINDS = new Set(["tool.output.updated", "tool.progress"]);
const WORKTREE_PATH_PATTERN = /^(?:[a-z]:)?\/.*?\/\.threadlines\/worktrees\/[^/]+\/[^/]+\//i;
const EXTERNAL_THREADLINES_PATH_PATTERN = /\/\.threadlines\/(?:userdata|dev)\/providers\//i;

function truncationMarker(count: number): string {
  return `[${count} earlier message${count === 1 ? "" : "s"} omitted to fit the handoff budget.]`;
}

function workspacePointer(cwd: string | undefined): string | undefined {
  if (!cwd || cwd.trim().length === 0) {
    return undefined;
  }
  return (
    `The repository at ${cwd.trim()} reflects in-progress work from this thread; ` +
    "run `git diff` to see uncommitted changes."
  );
}

function compareIso(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function singleLineClip(text: string, limit: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= limit) return collapsed;
  return `${collapsed.slice(0, limit)}...`;
}

function normalizePathSlashes(raw: string): string {
  let normalized = raw.trim().replaceAll("\\", "/");
  if (/^\/[a-z]:\//i.test(normalized)) {
    normalized = normalized.slice(1);
  }
  return normalized;
}

interface RawToolActivity {
  readonly id?: string | undefined;
  readonly kind?: string | undefined;
  readonly tone: string;
  readonly summary: string;
  readonly payload?: unknown;
  readonly createdAt: string;
}

interface MergedToolActivity {
  readonly id?: string | undefined;
  readonly kind?: string | undefined;
  readonly summary: string;
  readonly payload: Record<string, unknown> | undefined;
  readonly itemType: string | undefined;
  readonly status: string | undefined;
  readonly detail: string | undefined;
  readonly command: string | undefined;
  readonly createdAt: string;
  readonly isCheckpointFiles: boolean;
  /** Turned down before it ran: the next agent must not take it as done. */
  readonly declined: boolean;
}

/**
 * The tool calls whose last approval was turned down or cancelled. Not every
 * agent says so on the step itself: Claude and most ACP agents report it as failed.
 */
function collectDeclinedCallIds(activities: ReadonlyArray<RawToolActivity>): ReadonlySet<string> {
  const callIdByRequest = new Map<string, string>();
  const declined = new Set<string>();
  for (const activity of activities) {
    if (activity.kind !== "approval.requested" && activity.kind !== "approval.resolved") continue;
    const payload = asRecord(activity.payload);
    const requestId = asNonEmptyString(payload?.requestId);
    if (requestId === undefined) continue;
    if (activity.kind === "approval.requested") {
      const callId = asNonEmptyString(payload?.toolCallId);
      if (callId !== undefined) callIdByRequest.set(requestId, callId);
      continue;
    }
    const callId = callIdByRequest.get(requestId);
    if (callId === undefined) continue;
    if (payload?.decision === "decline" || payload?.decision === "cancel") declined.add(callId);
    else declined.delete(callId);
  }
  return declined;
}

function toolLifecycleRank(kind: string | undefined): number {
  if (kind === "tool.completed") return 3;
  if (kind === "tool.updated") return 2;
  if (kind === "tool.started") return 1;
  return 0;
}

function extractCommandText(payload: Record<string, unknown> | undefined): string | undefined {
  if (payload === undefined) return undefined;
  const data = asRecord(payload.data);
  const rawInput = asRecord(data?.rawInput);
  const item = asRecord(data?.item);
  return (
    asNonEmptyString(data?.command) ??
    asNonEmptyString(item?.command) ??
    asNonEmptyString(rawInput?.CommandLine) ??
    asNonEmptyString(rawInput?.command) ??
    asNonEmptyString(payload.detail)
  );
}

function extractExitCode(payload: Record<string, unknown> | undefined): number | undefined {
  if (payload === undefined) return undefined;
  if (typeof payload.exitCode === "number") return payload.exitCode;
  const data = asRecord(payload.data);
  if (typeof data?.exitCode === "number") return data.exitCode;
  if (typeof data?.exit_code === "number") return data.exit_code;
  const item = asRecord(data?.item);
  if (typeof item?.exitCode === "number") return item.exitCode;
  if (typeof item?.exit_code === "number") return item.exit_code;
  const rawOutput = asRecord(data?.rawOutput);
  if (typeof rawOutput?.exit_code === "number") return rawOutput.exit_code;
  if (typeof rawOutput?.exitCode === "number") return rawOutput.exitCode;
  return undefined;
}

function stripCommandOutputBoilerplate(raw: string): string {
  const withoutHeader = raw
    .replace(/^Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?/i, "")
    .replace(/^Command exited with code \d+\.\s*/i, "")
    .replace(/^Command output:\s*/i, "")
    .trim();
  return withoutHeader;
}

function extractToolOutputText(payload: Record<string, unknown> | undefined): string | undefined {
  if (payload === undefined) return undefined;
  const data = asRecord(payload.data);
  if (data === undefined) return undefined;
  const direct =
    asNonEmptyString(data.outputExcerpt) ??
    asNonEmptyString(data.output) ??
    asNonEmptyString(data.rawOutput);
  if (direct !== undefined) {
    return stripCommandOutputBoilerplate(direct);
  }
  const item = asRecord(data.item);
  const itemDirect =
    asNonEmptyString(item?.aggregatedOutput) ??
    asNonEmptyString(item?.output) ??
    asNonEmptyString(item?.stdout) ??
    asNonEmptyString(item?.stderr);
  if (itemDirect !== undefined) {
    return stripCommandOutputBoilerplate(itemDirect);
  }
  const rawOutput = asRecord(data.rawOutput);
  const nestedDirect =
    asNonEmptyString(rawOutput?.output) ??
    asNonEmptyString(rawOutput?.stdout) ??
    asNonEmptyString(rawOutput?.stderr);
  if (nestedDirect !== undefined) {
    return stripCommandOutputBoilerplate(nestedDirect);
  }
  if (Array.isArray(data.content)) {
    const parts: string[] = [];
    for (const item of data.content) {
      const entry = asRecord(item);
      if (entry === undefined) continue;
      const content = asRecord(entry.content) ?? entry;
      const text = asNonEmptyString(content.text);
      if (text !== undefined) parts.push(stripCommandOutputBoilerplate(text));
    }
    const joined = parts.filter((part) => part.length > 0).join("\n");
    if (joined.length > 0) return joined;
  }
  return undefined;
}

function extractCheckpointFilePaths(
  payload: Record<string, unknown> | undefined,
): ReadonlyArray<string> {
  const data = asRecord(payload?.data);
  if (!Array.isArray(data?.files)) return [];
  const paths: string[] = [];
  for (const file of data.files) {
    if (typeof file === "string") {
      if (file.trim().length > 0) paths.push(file.trim());
      continue;
    }
    const record = asRecord(file);
    const path = asNonEmptyString(record?.path);
    if (path !== undefined) paths.push(path);
  }
  return paths;
}

function extractFileLocation(payload: Record<string, unknown> | undefined): string | undefined {
  if (payload === undefined) return undefined;
  const detail = asNonEmptyString(payload.detail);
  if (detail !== undefined) return detail;
  const data = asRecord(payload.data);
  if (Array.isArray(data?.locations)) {
    for (const loc of data.locations) {
      const path = asNonEmptyString(asRecord(loc)?.path);
      if (path !== undefined) return path;
    }
  }
  if (Array.isArray(data?.content)) {
    for (const item of data.content) {
      const path = asNonEmptyString(asRecord(item)?.path);
      if (path !== undefined) return path;
    }
  }
  return undefined;
}

/**
 * Deduplicates tool lifecycle activities (`tool.started`, `tool.updated`,
 * `tool.completed`) by `payload.toolCallId`, keeping chronological order by
 * earliest timestamp while retaining the final status/output and any command
 * or detail from earlier updates.
 */
function deduplicateToolActivities(
  activities: ReadonlyArray<RawToolActivity>,
): ReadonlyArray<MergedToolActivity> {
  const ordered: Array<MergedToolActivity> = [];
  const byCallId = new Map<string, { index: number; rank: number; entry: MergedToolActivity }>();
  const declinedCallIds = collectDeclinedCallIds(activities);

  for (const activity of activities) {
    if (activity.tone !== "tool") continue;
    if (activity.kind !== undefined && EPHEMERAL_TOOL_KINDS.has(activity.kind)) continue;
    const summary = activity.summary.trim();
    if (summary.length === 0) continue;

    const payload = asRecord(activity.payload);
    const callId = asNonEmptyString(payload?.toolCallId);
    const itemType = asNonEmptyString(payload?.itemType);
    const status = asNonEmptyString(payload?.status);
    const detail = asNonEmptyString(payload?.detail);
    const command = itemType === "command_execution" ? extractCommandText(payload) : undefined;
    const isCheckpointFiles =
      activity.id !== undefined && activity.id.startsWith(CHECKPOINT_FILES_ACTIVITY_ID_PREFIX);

    const nextEntry: MergedToolActivity = {
      ...(activity.id !== undefined ? { id: activity.id } : {}),
      ...(activity.kind !== undefined ? { kind: activity.kind } : {}),
      summary,
      payload,
      itemType,
      status,
      detail,
      command,
      createdAt: activity.createdAt,
      isCheckpointFiles,
      declined:
        status === "declined" ||
        asRecord(asRecord(payload?.data)?.item)?.status === "declined" ||
        // Turned down once, it can still have run in the end.
        (callId !== undefined && declinedCallIds.has(callId) && extractExitCode(payload) !== 0),
    };

    if (callId === undefined) {
      ordered.push(nextEntry);
      continue;
    }

    const rank = toolLifecycleRank(activity.kind);
    const existing = byCallId.get(callId);
    if (existing === undefined) {
      const index = ordered.length;
      ordered.push(nextEntry);
      byCallId.set(callId, { index, rank, entry: nextEntry });
      continue;
    }

    // Prefer the higher lifecycle stage (completed > updated > started), or the
    // later event on ties, while preserving earliest timestamp and any command/detail
    // that the completion event omitted.
    const preferNext = rank >= existing.rank;
    const primary = preferNext ? nextEntry : existing.entry;
    const fallback = preferNext ? existing.entry : nextEntry;
    const merged: MergedToolActivity = {
      ...primary,
      createdAt:
        compareIso(existing.entry.createdAt, nextEntry.createdAt) <= 0
          ? existing.entry.createdAt
          : nextEntry.createdAt,
      itemType: primary.itemType ?? fallback.itemType,
      detail: primary.detail ?? fallback.detail,
      command: primary.command ?? fallback.command,
      payload: primary.payload ?? fallback.payload,
    };
    ordered[existing.index] = merged;
    byCallId.set(callId, {
      index: existing.index,
      rank: Math.max(existing.rank, rank),
      entry: merged,
    });
  }

  return ordered;
}

/**
 * Normalizes a filesystem path from a tool activity into either a repo-relative
 * path or a short external label when it lives outside the repository checkout
 * (such as an agent scratch file on the previous computer).
 */
function formatToolPath(
  rawPath: string,
  knownRoots: ReadonlyArray<string>,
): { readonly display: string; readonly outsideRepo: boolean } {
  const normalized = normalizePathSlashes(rawPath);
  if (EXTERNAL_THREADLINES_PATH_PATTERN.test(normalized)) {
    const brainMatch = /\/brain\/[^/]+\/(.+)$/i.exec(normalized);
    return {
      display: brainMatch?.[1] ?? normalized.split("/").slice(-2).join("/"),
      outsideRepo: true,
    };
  }
  const worktreeMatch = WORKTREE_PATH_PATTERN.exec(normalized);
  if (worktreeMatch !== null) {
    return {
      display: normalized.slice(worktreeMatch[0].length),
      outsideRepo: false,
    };
  }
  for (const root of knownRoots) {
    const prefix = root.endsWith("/") ? root : `${root}/`;
    if (normalized.toLowerCase().startsWith(prefix.toLowerCase())) {
      return {
        display: normalized.slice(prefix.length),
        outsideRepo: false,
      };
    }
  }
  return { display: normalized, outsideRepo: false };
}

function formatToolEntryText(
  activity: MergedToolActivity,
  options: {
    readonly knownRoots: ReadonlyArray<string>;
    readonly includeCommandOutput: boolean;
  },
): string | undefined {
  const text = describeToolEntry(activity, options);
  return text !== undefined && activity.declined ? `${text} (declined)` : text;
}

function describeToolEntry(
  activity: MergedToolActivity,
  options: {
    readonly knownRoots: ReadonlyArray<string>;
    readonly includeCommandOutput: boolean;
  },
): string | undefined {
  if (activity.itemType === "command_execution") {
    const cmd = activity.command ?? activity.detail;
    if (cmd === undefined) {
      return activity.summary;
    }
    if (activity.declined) {
      return `Was not allowed to run \`${singleLineClip(cmd, MAX_COMMAND_CHARS)}\``;
    }
    const exitCode = extractExitCode(activity.payload);
    const failed = activity.status === "failed" || (exitCode !== undefined && exitCode !== 0);
    const exitSuffix = exitCode !== undefined && exitCode !== 0 ? ` (exit ${exitCode})` : "";
    let line = `Ran \`${singleLineClip(cmd, MAX_COMMAND_CHARS)}\`${exitSuffix}`;
    if (options.includeCommandOutput || failed) {
      const output = extractToolOutputText(activity.payload);
      if (output !== undefined && output.length > 0) {
        const limit = options.includeCommandOutput
          ? MAX_TRAILING_COMMAND_OUTPUT_CHARS
          : MAX_FAILED_COMMAND_OUTPUT_CHARS;
        const snippet =
          output.length <= limit ? output : `...${output.slice(output.length - limit)}`;
        line += ` -> ${singleLineClip(snippet, limit + 16)}`;
      }
    }
    return line;
  }

  if (activity.itemType === "file_change") {
    const checkpointPaths = extractCheckpointFilePaths(activity.payload);
    if (checkpointPaths.length > 0) {
      const formatted = checkpointPaths
        .slice(0, 8)
        .map((path) => formatToolPath(path, options.knownRoots).display);
      const more = checkpointPaths.length > 8 ? ` (+${checkpointPaths.length - 8} more)` : "";
      return `Edited ${formatted.join(", ")}${more}`;
    }
    const location = extractFileLocation(activity.payload);
    if (location !== undefined) {
      const formatted = formatToolPath(location, options.knownRoots);
      if (activity.declined) {
        return `Was not allowed to edit ${formatted.display}`;
      }
      return formatted.outsideRepo
        ? `Edited ${formatted.display} (outside repo; not in moved checkout)`
        : `Edited ${formatted.display}`;
    }
    return activity.summary;
  }

  // Skip detail-less internal task management bookkeeping (e.g. Run manage_task).
  if (activity.summary === "Run manage_task" && activity.detail === undefined) {
    return undefined;
  }

  if (activity.detail !== undefined) {
    const detailText = /^[a-z]:[/\\]|^\//i.test(activity.detail)
      ? formatToolPath(activity.detail, options.knownRoots).display
      : activity.detail;
    const clipped = singleLineClip(detailText, MAX_DETAIL_CHARS);
    if (clipped.length > 0 && clipped.toLowerCase() !== activity.summary.toLowerCase()) {
      return `${activity.summary}: ${clipped}`;
    }
  }

  return activity.summary;
}

interface TimelineItem {
  readonly kind: "message" | "tool";
  readonly createdAt: string;
  readonly messageId?: string | undefined;
  readonly turnId?: TurnId | undefined;
  readonly role?: "user" | "assistant" | "system" | undefined;
  readonly author?: string | undefined;
  readonly baseText: string;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  readonly trailingTurnTool?: boolean | undefined;
}

function formatMessageTextWithAttachments(
  baseText: string,
  attachments: ReadonlyArray<ChatAttachment> | undefined,
  statusById?: ReadonlyMap<string, "attached" | "unavailable" | "omitted">,
): string {
  const labels = (attachments ?? []).map((attachment) => {
    const status = statusById?.get(attachment.id);
    if (status === "unavailable") return `${attachment.name} (unavailable)`;
    if (status === "omitted") return `${attachment.name} (not re-attached)`;
    return attachment.name;
  });
  return [baseText, labels.length > 0 ? `[Attached: ${labels.join(", ")}]` : ""]
    .filter((part) => part.length > 0)
    .join("\n");
}

function collapseConsecutiveTools(items: ReadonlyArray<TimelineItem>): Array<TimelineItem> {
  const collapsed: Array<TimelineItem> = [];
  let runCount = 0;
  for (const item of items) {
    const prev = collapsed.at(-1);
    if (
      item.kind === "tool" &&
      prev !== undefined &&
      prev.kind === "tool" &&
      prev.baseText === item.baseText &&
      prev.trailingTurnTool === item.trailingTurnTool
    ) {
      runCount += 1;
      continue;
    }
    if (runCount > 0 && prev !== undefined) {
      collapsed[collapsed.length - 1] = {
        ...prev,
        baseText: `${prev.baseText} (x${runCount + 1})`,
      };
      runCount = 0;
    }
    collapsed.push(item);
  }
  const last = collapsed.at(-1);
  if (runCount > 0 && last !== undefined) {
    collapsed[collapsed.length - 1] = {
      ...last,
      baseText: `${last.baseText} (x${runCount + 1})`,
    };
  }
  return collapsed;
}

/**
 * Trims tool entries so a large burst of tool calls cannot crowd conversation
 * messages out of the handoff budget. Trailing unfinished-turn tool calls get
 * priority over older completed-turn tool calls.
 */
function capToolItemsForBudget(
  items: ReadonlyArray<TimelineItem>,
  budget: SeedBudget,
  hasTrailingUnfinishedTurn: boolean,
): Array<TimelineItem> {
  // Reserve room for recent conversation messages first so a burst of tool
  // steps never crowds the user's request out of `splitSeedEntriesByBudget`.
  const messages = items.filter((item) => item.kind === "message");
  let reservedMessageChars = 0;
  let reservedMessages = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const cost = messages[index]!.baseText.length + 32;
    if (reservedMessages > 0 && reservedMessageChars + cost > budget.maxChars) {
      break;
    }
    reservedMessageChars += cost;
    reservedMessages += 1;
  }
  const share = hasTrailingUnfinishedTurn
    ? TOOL_BUDGET_SHARE_UNFINISHED
    : TOOL_BUDGET_SHARE_WITH_MESSAGES;
  const remainingAfterMessages = Math.max(0, budget.maxChars - reservedMessageChars);
  const maxToolChars =
    messages.length === 0
      ? Math.floor(budget.maxChars * share)
      : Math.min(
          Math.max(Math.floor(budget.maxChars * share), remainingAfterMessages),
          remainingAfterMessages,
        );

  // Keep newest tool items within count and char caps, preserving original indices.
  const keptToolIndices = new Set<number>();
  let usedChars = 0;
  let trailingKept = 0;
  let completedKept = 0;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind !== "tool") continue;
    const isTrailing = item.trailingTurnTool === true;
    if (isTrailing && trailingKept >= MAX_TRAILING_TURN_TOOL_ENTRIES) continue;
    if (!isTrailing && completedKept >= MAX_COMPLETED_TURN_TOOL_ENTRIES) continue;
    const cost = item.baseText.length + 16;
    if (usedChars + cost > maxToolChars) {
      if (maxToolChars === 0) break;
      if (!isTrailing) continue;
      break;
    }
    keptToolIndices.add(index);
    usedChars += cost;
    if (isTrailing) trailingKept += 1;
    else completedKept += 1;
  }

  return items.filter((item, index) => item.kind === "message" || keptToolIndices.has(index));
}

function detectSourceOs(thread: OrchestrationThread): string | undefined {
  for (let index = thread.messages.length - 1; index >= 0; index -= 1) {
    const message = thread.messages[index]!;
    if (message.imported === true && message.sentFrom?.os !== undefined) {
      return message.sentFrom.os;
    }
  }
  return undefined;
}

function movedFromSummaryOf(thread: OrchestrationThread): ThreadContextSeedMovedFrom | undefined {
  const from = thread.movedFrom;
  if (from === undefined || from === null) return undefined;
  const label = from.label.trim();
  if (label.length === 0) return undefined;
  const sourceOs = detectSourceOs(thread);
  return {
    label,
    ...(sourceOs !== undefined ? { sourceOs } : {}),
  };
}

function formatWaitingPlanEntry(
  plan: OrchestrationProposedPlan,
): { readonly createdAt: string; readonly text: string } | undefined {
  const body = plan.planMarkdown.trim();
  if (body.length === 0) return undefined;
  const excerpt =
    body.length <= MAX_PLAN_EXCERPT_CHARS
      ? body
      : `${body.slice(0, MAX_PLAN_EXCERPT_CHARS)}\n[Plan truncated to fit handoff budget.]`;
  return {
    createdAt: plan.updatedAt || plan.createdAt,
    text: `Proposed plan (awaiting decision):\n${excerpt}`,
  };
}

/** The plan a recap ends on, while it still waits for the user's decision. */
function waitingPlanEntry(thread: OrchestrationThread) {
  const plan =
    Array.isArray(thread.proposedPlans) && thread.proposedPlans.length > 0
      ? waitingPlanOf(thread)
      : null;
  return plan !== null ? formatWaitingPlanEntry(plan) : undefined;
}

/** Whether a recap tells this message: an agent was given it, and it still says something. */
function isRecapped(
  message: OrchestrationMessage,
  thread: OrchestrationThread,
  excludeMessageId: string | undefined,
): boolean {
  if (
    message.id !== undefined &&
    (message.id === excludeMessageId || !reachedAgent(message, thread))
  ) {
    return false;
  }
  return message.text.trim().length > 0 || (message.attachments ?? []).length > 0;
}

/** Whether a recap of the chat before `excludeMessageId` would have anything to tell. */
export function hasRecap(thread: OrchestrationThread, excludeMessageId?: string): boolean {
  return (
    thread.messages.some((message) => isRecapped(message, thread, excludeMessageId)) ||
    waitingPlanEntry(thread) !== undefined ||
    deduplicateToolActivities(thread.activities).some((tool) =>
      formatToolEntryText(tool, { knownRoots: [], includeCommandOutput: false }),
    )
  );
}

const isRegularAttachmentFile = (attachmentsDir: string, attachment: ChatAttachment) =>
  Effect.promise(async () => {
    const resolved = resolveAttachmentPath({ attachmentsDir, attachment });
    if (resolved === null) return false;
    try {
      const stat = await NodeFs.lstat(resolved);
      return stat.isFile();
    } catch {
      return false;
    }
  });

export const makeThreadContextSeedBuilder = (deps: {
  readonly snapshotQuery: ProjectionSnapshotQueryShape;
  readonly summarize?: ThreadHandoffSummarize;
  /** When set, historical attachments are included only if their file exists on disk. */
  readonly attachmentsDir?: string | undefined;
}): ThreadContextSeedBuilderShape => ({
  build: (input) =>
    Effect.gen(function* () {
      const pointer = workspacePointer(input.cwd);
      const threadOption = yield* deps.snapshotQuery.getThreadDetailById(input.threadId).pipe(
        Effect.catch((error) =>
          Effect.logWarning("thread context seed builder failed to read thread", {
            threadId: input.threadId,
            detail: error.message,
          }).pipe(Effect.as(Option.none())),
        ),
      );

      if (Option.isNone(threadOption)) {
        if (pointer === undefined) {
          return Option.none();
        }
        return Option.some({
          version: 1,
          fromProvider: input.fromProvider,
          entries: [],
          workspacePointer: pointer,
        });
      }
      const thread = threadOption.value;

      // A room's replies are each one agent's: named, so no agent takes
      // another's words for its own.
      const forAgent = input.forParticipantId ?? null;
      const participants = thread.participants ?? [];
      const replyAuthor =
        participants.length === 0
          ? undefined
          : (participantId: ThreadParticipantId | null) => {
              if (participantId === forAgent) return "You";
              if (participantId === null) return "The thread's own agent";
              const participant = participants.find((entry) => entry.id === participantId);
              return participant === undefined ? "An agent that left" : participant.handle;
            };

      const messageItems: Array<TimelineItem> = [];
      let lastUserCreatedAt: string | undefined;
      let lastAssistantCreatedAt: string | undefined;

      for (const message of thread.messages) {
        if (
          !isRecapped(message, thread, input.excludeMessageId) ||
          input.alsoExcludeMessageIds?.includes(message.id)
        ) {
          continue;
        }
        const trimmed = message.text.trim();
        const attachments = message.attachments ?? [];
        const baseText =
          attachments.length > 0 && isAttachmentOnlyBootstrapPrompt(trimmed) ? "" : trimmed;
        if (message.role === "user") {
          if (
            lastUserCreatedAt === undefined ||
            compareIso(message.createdAt, lastUserCreatedAt) > 0
          ) {
            lastUserCreatedAt = message.createdAt;
          }
        } else if (message.role === "assistant") {
          if (
            lastAssistantCreatedAt === undefined ||
            compareIso(message.createdAt, lastAssistantCreatedAt) > 0
          ) {
            lastAssistantCreatedAt = message.createdAt;
          }
        }
        const author =
          message.role === "assistant" && replyAuthor !== undefined
            ? replyAuthor(message.participantId ?? null)
            : transcriptAuthor(message);
        messageItems.push({
          kind: "message",
          createdAt: message.createdAt,
          messageId: message.id,
          turnId:
            message.role === "assistant" && (message.participantId ?? null) === forAgent
              ? (message.turnId ?? undefined)
              : undefined,
          role: message.role,
          ...(author !== undefined ? { author } : {}),
          baseText,
          ...(attachments.length > 0 ? { attachments } : {}),
        });
      }

      const planEntry = waitingPlanEntry(thread);
      if (planEntry !== undefined) {
        messageItems.push({
          kind: "message",
          createdAt: planEntry.createdAt,
          role: "assistant",
          baseText: planEntry.text,
        });
      }

      const hasUnansweredUserTurn =
        lastUserCreatedAt !== undefined &&
        (lastAssistantCreatedAt === undefined ||
          compareIso(lastUserCreatedAt, lastAssistantCreatedAt) > 0);

      const knownRoots = [input.cwd, thread.worktreePath]
        .filter((root): root is string => typeof root === "string" && root.trim().length > 0)
        .map(normalizePathSlashes);

      const mergedTools = deduplicateToolActivities(thread.activities ?? []);
      const toolItems: Array<TimelineItem> = [];
      let interruptedTurn = false;

      for (const tool of mergedTools) {
        const isTrailingTurnTool =
          hasUnansweredUserTurn &&
          lastUserCreatedAt !== undefined &&
          !tool.isCheckpointFiles &&
          compareIso(tool.createdAt, lastUserCreatedAt) >= 0;
        if (isTrailingTurnTool) {
          interruptedTurn = true;
        }
        const text = formatToolEntryText(tool, {
          knownRoots,
          includeCommandOutput: isTrailingTurnTool,
        });
        if (text === undefined || text.length === 0) continue;
        toolItems.push({
          kind: "tool",
          createdAt: tool.createdAt,
          baseText: text,
          trailingTurnTool: isTrailingTurnTool,
        });
      }

      const budget = input.budget ?? DEFAULT_SEED_BUDGET;
      const combined = [...messageItems, ...toolItems].toSorted((a, b) =>
        compareIso(a.createdAt, b.createdAt),
      );
      const collapsed = collapseConsecutiveTools(combined);
      const bounded = capToolItemsForBudget(collapsed, budget, interruptedTurn);

      const prelimEntries: Array<ThreadContextSeedEntry> = bounded.map((item) =>
        item.kind === "message"
          ? {
              kind: "message",
              ...(item.turnId !== undefined ? { turnId: item.turnId } : {}),
              ...(item.role !== undefined ? { role: item.role } : {}),
              ...(item.author !== undefined ? { author: item.author } : {}),
              text: formatMessageTextWithAttachments(item.baseText, item.attachments),
            }
          : { kind: "tool", text: item.baseText },
      );

      if (prelimEntries.length === 0 && pointer === undefined) {
        return Option.none();
      }

      const { older, recent: prelimRecent } = splitSeedEntriesByBudget(prelimEntries, budget);
      const recentItems = bounded.slice(older.length);

      // Resolve attachments across the conversation's messages (so a turn-1
      // screenshot still carries even if later turns pushed its message into
      // `older`, while newest attachments win if over `maxAttachments`).
      const maxAttachments = Math.max(
        0,
        Math.min(
          PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
          input.maxAttachments ?? PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
        ),
      );
      const uniqueAttachments: Array<ChatAttachment> = [];
      const seenAttachmentIds = new Set<string>();
      for (const item of bounded) {
        if (item.kind !== "message" || item.attachments === undefined) continue;
        for (const attachment of item.attachments) {
          if (seenAttachmentIds.has(attachment.id)) continue;
          seenAttachmentIds.add(attachment.id);
          uniqueAttachments.push(attachment);
        }
      }

      const statusById = new Map<string, "attached" | "unavailable" | "omitted">();
      const availableAttachments: Array<ChatAttachment> = [];
      let omittedAttachmentCount = 0;
      for (const attachment of uniqueAttachments) {
        const available =
          deps.attachmentsDir === undefined
            ? true
            : yield* isRegularAttachmentFile(deps.attachmentsDir, attachment);
        if (!available) {
          statusById.set(attachment.id, "unavailable");
          omittedAttachmentCount += 1;
          continue;
        }
        availableAttachments.push(attachment);
      }

      const carriedAttachments =
        maxAttachments === 0 ? [] : availableAttachments.slice(-maxAttachments);
      const carriedIds = new Set(carriedAttachments.map((attachment) => attachment.id));
      for (const attachment of availableAttachments) {
        if (carriedIds.has(attachment.id)) {
          statusById.set(attachment.id, "attached");
        } else {
          statusById.set(attachment.id, "omitted");
          omittedAttachmentCount += 1;
        }
      }

      const recent: Array<ThreadContextSeedEntry> = recentItems.map((item, index) => {
        if (item.kind !== "message" || item.attachments === undefined) {
          return prelimRecent[index]!;
        }
        return {
          ...prelimRecent[index]!,
          text: formatMessageTextWithAttachments(item.baseText, item.attachments, statusById),
        };
      });

      let olderSummary: string | undefined;
      if (older.length > 0) {
        const olderText = renderSeedEntries(older);
        if (olderText.length > 0) {
          olderSummary = deps.summarize
            ? yield* deps.summarize({ text: olderText, fromProvider: input.fromProvider }).pipe(
                Effect.map((summary) => summary.trim()),
                Effect.flatMap((summary) =>
                  summary.length > 0
                    ? Effect.succeed(summary)
                    : Effect.succeed(truncationMarker(older.length)),
                ),
                Effect.catch((cause) =>
                  Effect.logWarning("thread context seed builder summarization failed", {
                    threadId: input.threadId,
                    cause,
                  }).pipe(Effect.as(truncationMarker(older.length))),
                ),
              )
            : truncationMarker(older.length);
        }
      }

      const movedFrom = movedFromSummaryOf(thread);
      const seed: ThreadContextSeed = {
        version: 1,
        fromProvider: input.fromProvider,
        ...(olderSummary !== undefined ? { olderSummary } : {}),
        entries: recent,
        ...(carriedAttachments.length > 0 ? { attachments: carriedAttachments } : {}),
        ...(omittedAttachmentCount > 0 ? { omittedAttachmentCount } : {}),
        ...(movedFrom !== undefined ? { movedFrom } : {}),
        ...(interruptedTurn ? { interruptedTurn: true } : {}),
        ...(pointer !== undefined ? { workspacePointer: pointer } : {}),
      };
      return Option.some(seed);
    }),
});

export const ThreadContextSeedBuilderLive = Layer.effect(
  ThreadContextSeedBuilder,
  Effect.gen(function* () {
    const snapshotQuery = yield* ProjectionSnapshotQuery;
    const config = yield* Effect.serviceOption(ServerConfig);
    return makeThreadContextSeedBuilder({
      snapshotQuery,
      ...(Option.isSome(config) ? { attachmentsDir: config.value.attachmentsDir } : {}),
    });
  }),
);
