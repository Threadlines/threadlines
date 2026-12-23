import { CHECKPOINT_FILES_ACTIVITY_ID_PREFIX } from "@threadlines/contracts";
import { readToolImages } from "@threadlines/shared/chatMedia";
import { readStoredPictureRef } from "@threadlines/shared/storedPictures";
import { countUnifiedDiffStats } from "@threadlines/shared/diffStats";
import {
  MAX_THREAD_ACTIVITY_PAYLOAD_AGENT_RESULT_TEXT_LENGTH,
  MAX_THREAD_ACTIVITY_PAYLOAD_ARRAY_ITEMS,
  MAX_THREAD_ACTIVITY_PAYLOAD_DEPTH,
  MAX_THREAD_ACTIVITY_PAYLOAD_OBJECT_KEYS,
  MAX_THREAD_ACTIVITY_PAYLOAD_TEXT_LENGTH,
} from "@threadlines/shared/threadLimits";

/** Prefix for report messages delivered from a child thread into its parent. */
export const CHILD_REPORT_MESSAGE_ID_PREFIX = "child-report:";

export function truncateBlock(value: string, limit = 1_200): string {
  if (value.length <= limit) {
    return value;
  }
  // A low surrogate at the cut would leave half a character.
  return `...${value.slice(value.length - limit + 3).replace(/^[\uDC00-\uDFFF]/u, "")}`;
}

/** Keeps the start of a long command line: the program and its target are there. */
export function truncateCommandLine(value: string, limit: number): string {
  if (value.length <= limit) {
    return value;
  }
  return `${value.slice(0, limit - 3).replace(/[\uD800-\uDBFF]$/u, "")}...`;
}

/** Keys that hold a command line, in the spellings agents use. */
const COMMAND_LINE_PAYLOAD_KEYS = new Set([
  "command",
  "commandLine",
  "CommandLine",
  "command_line",
  "cmd",
]);

const OUTPUT_LIKE_PAYLOAD_KEYS = new Set([
  "aggregatedOutput",
  "content",
  "diff",
  "newText",
  "new_str",
  "new_string",
  "oldText",
  "old_str",
  "old_string",
  "output",
  "patch",
  "stderr",
  "stdout",
]);

const INLINE_IMAGE_DATA_URL_PREFIX = /^data:image\/[a-z0-9.+-]+;base64,/iu;

export interface PayloadTextCompactionLimits {
  /** Cap for any string value. */
  readonly text: number;
  /** Tighter cap for output-like keys (stdout, diff, content, ...). */
  readonly outputText: number;
}

export const DEFAULT_PAYLOAD_TEXT_LIMITS: PayloadTextCompactionLimits = {
  text: MAX_THREAD_ACTIVITY_PAYLOAD_TEXT_LENGTH,
  outputText: 1_200,
};

/** A collab agent's final message is the product of the call and often lands
 *  under an output-like key, so both caps get the agent-result length. */
export const COLLAB_AGENT_PAYLOAD_TEXT_LIMITS: PayloadTextCompactionLimits = {
  text: MAX_THREAD_ACTIVITY_PAYLOAD_AGENT_RESULT_TEXT_LENGTH,
  outputText: MAX_THREAD_ACTIVITY_PAYLOAD_AGENT_RESULT_TEXT_LENGTH,
};

function shouldCompactPayloadString(
  key: string | undefined,
  value: string,
  limits: PayloadTextCompactionLimits,
): boolean {
  return (
    value.length > limits.text ||
    (key !== undefined && OUTPUT_LIKE_PAYLOAD_KEYS.has(key) && value.length > limits.outputText)
  );
}

function isImageGenerationPayloadRecord(value: Record<string, unknown>): boolean {
  const type = typeof value.type === "string" ? value.type.trim().toLowerCase() : "";
  if (type === "imagegeneration" || type === "image_generation") {
    return true;
  }

  const tool = typeof value.tool === "string" ? value.tool.trim().toLowerCase() : "";
  const namespace = typeof value.namespace === "string" ? value.namespace.trim().toLowerCase() : "";
  return (
    typeof value.result === "string" && (tool.includes("image") || namespace.includes("image"))
  );
}

/** A Claude `tool_result` image block's `source`: `{type: "base64", media_type:
 *  "image/...", data}`. The data only works whole -- a trimmed copy draws as a
 *  broken image -- so it keeps its full length. */
function isBase64ImageSourceRecord(value: Record<string, unknown>): boolean {
  return (
    value.type === "base64" &&
    typeof value.media_type === "string" &&
    value.media_type.toLowerCase().startsWith("image/") &&
    typeof value.data === "string"
  );
}

export interface CompactActivityPayloadOptions {
  /** Keep all entries in top-level `data.files` (checkpoint file lists). */
  readonly preserveFileList?: boolean;
}

export function compactActivityPayloadData(
  value: unknown,
  key?: string | undefined,
  depth = 0,
  limits: PayloadTextCompactionLimits = DEFAULT_PAYLOAD_TEXT_LIMITS,
  options?: CompactActivityPayloadOptions,
): unknown {
  if (typeof value === "string") {
    if (INLINE_IMAGE_DATA_URL_PREFIX.test(value)) return value;
    if (!shouldCompactPayloadString(key, value, limits)) return value;
    if (key !== undefined && COMMAND_LINE_PAYLOAD_KEYS.has(key)) {
      return truncateCommandLine(value, limits.text);
    }
    const maxLength =
      key !== undefined && OUTPUT_LIKE_PAYLOAD_KEYS.has(key) ? limits.outputText : limits.text;
    return truncateBlock(value, maxLength);
  }

  if (value === null || typeof value !== "object") {
    return value;
  }

  // A picture's file is found by this; it is small, and only works whole.
  if (readStoredPictureRef(value) !== null) return value;

  if (depth >= MAX_THREAD_ACTIVITY_PAYLOAD_DEPTH) {
    return "[truncated]";
  }

  if (Array.isArray(value)) {
    const keepWholeArray = options?.preserveFileList === true && depth === 1 && key === "files";
    const items = keepWholeArray ? value : value.slice(0, MAX_THREAD_ACTIVITY_PAYLOAD_ARRAY_ITEMS);
    const compacted = items.map((entry) =>
      compactActivityPayloadData(entry, key, depth + 1, limits, options),
    );
    if (!keepWholeArray && value.length > MAX_THREAD_ACTIVITY_PAYLOAD_ARRAY_ITEMS) {
      compacted.push({
        truncated: true,
        remainingItems: value.length - MAX_THREAD_ACTIVITY_PAYLOAD_ARRAY_ITEMS,
      });
    }
    return compacted;
  }

  const entries = Object.entries(value as Record<string, unknown>);
  const compacted: Record<string, unknown> = {};
  const record = value as Record<string, unknown>;
  const preserveImageResult = isImageGenerationPayloadRecord(record);
  const preserveImageData = isBase64ImageSourceRecord(record);
  for (const [entryKey, entryValue] of entries.slice(0, MAX_THREAD_ACTIVITY_PAYLOAD_OBJECT_KEYS)) {
    const preserved =
      typeof entryValue === "string" &&
      ((preserveImageResult && entryKey === "result") ||
        (preserveImageData && entryKey === "data"));
    compacted[entryKey] = preserved
      ? entryValue
      : compactActivityPayloadData(entryValue, entryKey, depth + 1, limits, options);
  }
  if (entries.length > MAX_THREAD_ACTIVITY_PAYLOAD_OBJECT_KEYS) {
    compacted.__truncatedKeys = entries.length - MAX_THREAD_ACTIVITY_PAYLOAD_OBJECT_KEYS;
  }
  return compacted;
}

function withPreservedUnifiedDiffStats(changes: unknown, diffLimit: number): unknown {
  if (!Array.isArray(changes)) {
    return changes;
  }
  let changed = false;
  const next = changes.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return entry;
    }
    const record = entry as Record<string, unknown>;
    if (
      typeof record.diff !== "string" ||
      record.diff.length <= diffLimit ||
      (typeof record.additions === "number" &&
        Number.isFinite(record.additions) &&
        typeof record.deletions === "number" &&
        Number.isFinite(record.deletions))
    ) {
      return entry;
    }
    changed = true;
    const stats = countUnifiedDiffStats(record.diff);
    return {
      ...record,
      additions: stats.additions,
      deletions: stats.deletions,
    };
  });
  return changed ? next : changes;
}

function preserveFileChangeStatsBeforeCompaction(data: unknown, diffLimit: number): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return data;
  }
  const record = data as Record<string, unknown>;
  const topChanges = withPreservedUnifiedDiffStats(record.changes, diffLimit);
  let nextItem = record.item;
  if (record.item && typeof record.item === "object" && !Array.isArray(record.item)) {
    const itemRecord = record.item as Record<string, unknown>;
    const itemChanges = withPreservedUnifiedDiffStats(itemRecord.changes, diffLimit);
    if (itemChanges !== itemRecord.changes) {
      nextItem = { ...itemRecord, changes: itemChanges };
    }
  }
  if (topChanges === record.changes && nextItem === record.item) {
    return data;
  }
  return {
    ...record,
    ...(topChanges !== record.changes ? { changes: topChanges } : {}),
    ...(nextItem !== record.item ? { item: nextItem } : {}),
  };
}

/**
 * Compacts tool lifecycle `payload.data` using the item type's rules:
 * - `collab_agent_tool_call` keeps wider text limits.
 * - `file_change` preserves unified diff line stats before truncating long
 *   diffs and preserves full top-level `data.files` arrays.
 */
export function compactToolActivityData(data: unknown, itemType?: string): unknown {
  const limits =
    itemType === "collab_agent_tool_call"
      ? COLLAB_AGENT_PAYLOAD_TEXT_LIMITS
      : DEFAULT_PAYLOAD_TEXT_LIMITS;
  const preparedData =
    itemType === "file_change"
      ? preserveFileChangeStatsBeforeCompaction(data, limits.outputText)
      : data;
  return compactActivityPayloadData(
    preparedData,
    undefined,
    0,
    limits,
    itemType === "file_change" ? { preserveFileList: true } : undefined,
  );
}

/**
 * Re-compacts a stored `tool.started`, `tool.updated`, or `tool.completed`
 * `payload_json` string using the same compaction limits as live ingestion.
 *
 * Returns a strictly smaller JSON string when compaction saves bytes, or `null`
 * when the row should stay untouched (synthetic checkpoint file lists, invalid
 * JSON, rows without `data`, rows whose rendered image previews would change,
 * or rows already compact).
 */
export function compactStoredToolActivityPayload(
  payloadJson: string,
  options?: { readonly activityId?: string | undefined },
): string | null {
  if (options?.activityId?.startsWith(CHECKPOINT_FILES_ACTIVITY_ID_PREFIX)) {
    return null;
  }
  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  if (!parsedUnknown || typeof parsedUnknown !== "object" || Array.isArray(parsedUnknown)) {
    return null;
  }
  const parsed = parsedUnknown as Record<string, unknown>;
  if (parsed.data === undefined) {
    return null;
  }
  const itemType = typeof parsed.itemType === "string" ? parsed.itemType : undefined;
  const compactedData = compactToolActivityData(parsed.data, itemType);
  const compactedPayload: Record<string, unknown> = {
    ...parsed,
    data: compactedData,
  };

  // Never modify a row if any rendered tool image preview would change.
  const beforeImages = readToolImages(parsed);
  if (beforeImages.length > 0) {
    const afterImages = readToolImages(compactedPayload);
    if (
      afterImages.length !== beforeImages.length ||
      afterImages.some(
        (image, index) =>
          image.previewUrl !== beforeImages[index]?.previewUrl ||
          image.stored?.id !== beforeImages[index]?.stored?.id ||
          image.path !== beforeImages[index]?.path,
      )
    ) {
      return null;
    }
  }

  const compactedJson = JSON.stringify(compactedPayload);
  return Buffer.byteLength(compactedJson, "utf8") < Buffer.byteLength(payloadJson, "utf8")
    ? compactedJson
    : null;
}
