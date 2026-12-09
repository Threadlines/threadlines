/**
 * Live diff estimates for a Claude file tool whose input JSON is still
 * streaming.
 *
 * While `input_json_delta` fragments accumulate, the concatenated buffer is
 * not valid JSON until the stream ends, so the adapter cannot parse it and
 * the UI knows nothing about the edit in progress. This module scans the
 * partial buffer directly: JSON string literals are tokenized with full
 * escape handling, a literal is a key when the next non-space character is
 * `:`, and the values of the file-tool fields (`file_path`, `old_string`,
 * `new_string`, `content`, …) fold into a per-file +/- line estimate.
 *
 * Each `old_string` pairs with its `new_string` by occurrence order
 * (MultiEdit repeats them per edit). A pair's common line prefix — and its
 * common suffix once both sides are complete — is trimmed so an appending
 * edit reads as `+N/-0` rather than `+(context+N)/-context`. Estimates only
 * drive the live badge; the exact stat from the PostToolUse structuredPatch
 * replaces them at completion.
 *
 * @module provider/Layers/claudePartialToolInput
 */
import type { FileChangeStat } from "@threadlines/shared/diffStats";

export interface PartialFileChangeEstimate {
  readonly stat: FileChangeStat;
  /** Minimal input preview (`{ file_path }` / `{ notebook_path }`) so
   *  consumers derive the changed-file subject the same way they would from
   *  a fully parsed input. */
  readonly input: Record<string, string>;
}

interface FileChangeToolInputKeys {
  readonly pathKey: string;
  readonly additionsKey: string;
  readonly deletionsKey?: string;
  readonly keys: ReadonlySet<string>;
}

const FILE_CHANGE_TOOL_INPUT_KEYS: Record<string, FileChangeToolInputKeys> = {
  Edit: {
    pathKey: "file_path",
    additionsKey: "new_string",
    deletionsKey: "old_string",
    keys: new Set(["file_path", "new_string", "old_string"]),
  },
  MultiEdit: {
    pathKey: "file_path",
    additionsKey: "new_string",
    deletionsKey: "old_string",
    keys: new Set(["file_path", "new_string", "old_string"]),
  },
  Write: {
    pathKey: "file_path",
    additionsKey: "content",
    keys: new Set(["file_path", "content"]),
  },
  NotebookEdit: {
    pathKey: "notebook_path",
    additionsKey: "new_source",
    keys: new Set(["notebook_path", "new_source"]),
  },
};

interface JsonStringSlice {
  readonly start: number;
  readonly end: number;
  readonly terminated: boolean;
  readonly hasEscape: boolean;
  readonly hasRawNewline: boolean;
  readonly escapedNewlines: number;
}

const JSON_ESCAPE_MAP: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

function getFileChangeToolInputKeys(toolName: string): FileChangeToolInputKeys | undefined {
  return Object.hasOwn(FILE_CHANGE_TOOL_INPUT_KEYS, toolName)
    ? FILE_CHANGE_TOOL_INPUT_KEYS[toolName]
    : undefined;
}

/** Whether `estimatePartialFileChangeStat` knows how to derive live stats for `toolName`. */
export function supportsPartialFileChangeStat(toolName: string): boolean {
  return getFileChangeToolInputKeys(toolName) !== undefined;
}

function hexDigitValue(code: number): number {
  if (code >= 48 && code <= 57) {
    return code - 48;
  }
  if (code >= 65 && code <= 70) {
    return code - 55;
  }
  if (code >= 97 && code <= 102) {
    return code - 87;
  }
  return -1;
}

function parseHex4(buffer: string, offset: number): number {
  if (offset + 4 > buffer.length) {
    return -1;
  }
  const d0 = hexDigitValue(buffer.charCodeAt(offset));
  const d1 = hexDigitValue(buffer.charCodeAt(offset + 1));
  const d2 = hexDigitValue(buffer.charCodeAt(offset + 2));
  const d3 = hexDigitValue(buffer.charCodeAt(offset + 3));
  if (d0 < 0 || d1 < 0 || d2 < 0 || d3 < 0) {
    return -1;
  }
  return (d0 << 12) | (d1 << 8) | (d2 << 4) | d3;
}

function scanJsonStringEnd(
  buffer: string,
  start: number,
  initialNextSlash: number,
): {
  readonly end: number;
  readonly terminated: boolean;
  readonly hasEscape: boolean;
  readonly escapedNewlines: number;
  readonly nextIndex: number;
  readonly nextSlash: number;
} {
  let index = start;
  let hasEscape = false;
  let escapedNewlines = 0;
  let nextQuote = buffer.indexOf('"', index);
  let nextSlash = initialNextSlash;

  while (index < buffer.length) {
    if (nextQuote !== -1 && nextQuote < index) {
      nextQuote = buffer.indexOf('"', index);
    }
    if (nextSlash !== -1 && nextSlash < index) {
      nextSlash = buffer.indexOf("\\", index);
    }
    if (nextQuote === -1 && nextSlash === -1) {
      return {
        end: buffer.length,
        terminated: false,
        hasEscape,
        escapedNewlines,
        nextIndex: buffer.length,
        nextSlash,
      };
    }
    if (nextQuote !== -1 && (nextSlash === -1 || nextQuote < nextSlash)) {
      return {
        end: nextQuote,
        terminated: true,
        hasEscape,
        escapedNewlines,
        nextIndex: nextQuote + 1,
        nextSlash,
      };
    }
    const escapePos = nextSlash + 1;
    if (escapePos >= buffer.length) {
      // Dangling escape at the buffer end: the pair completes on the next delta.
      return {
        end: nextSlash,
        terminated: false,
        hasEscape,
        escapedNewlines,
        nextIndex: buffer.length,
        nextSlash,
      };
    }
    const escapeCode = buffer.charCodeAt(escapePos);
    if (escapeCode === 117) {
      const codeUnit = parseHex4(buffer, nextSlash + 2);
      if (codeUnit < 0) {
        return {
          end: nextSlash,
          terminated: false,
          hasEscape,
          escapedNewlines,
          nextIndex: buffer.length,
          nextSlash,
        };
      }
      if (codeUnit === 10) {
        escapedNewlines += 1;
      }
      hasEscape = true;
      index = nextSlash + 6;
      continue;
    }
    if (escapeCode === 110 || escapeCode === 10) {
      escapedNewlines += 1;
    }
    hasEscape = true;
    index = nextSlash + 2;
  }

  return {
    end: buffer.length,
    terminated: false,
    hasEscape,
    escapedNewlines,
    nextIndex: buffer.length,
    nextSlash,
  };
}

function decodeJsonStringSlice(
  buffer: string,
  start: number,
  end: number,
  hasEscape: boolean,
): string {
  if (start >= end) {
    return "";
  }
  if (!hasEscape) {
    return buffer.slice(start, end);
  }

  let text = "";
  let cursor = start;
  while (cursor < end) {
    const slash = buffer.indexOf("\\", cursor);
    if (slash === -1 || slash >= end) {
      text += buffer.slice(cursor, end);
      break;
    }
    if (slash > cursor) {
      text += buffer.slice(cursor, slash);
    }
    const escape = buffer[slash + 1];
    if (escape === undefined) {
      break;
    }
    if (escape === "u") {
      const codeUnit = parseHex4(buffer, slash + 2);
      if (codeUnit < 0) {
        break;
      }
      text += String.fromCharCode(codeUnit);
      cursor = slash + 6;
      continue;
    }
    text += JSON_ESCAPE_MAP[escape] ?? escape;
    cursor = slash + 2;
  }
  return text;
}

function countRawNewlinesInRange(buffer: string, start: number, end: number): number {
  let count = 0;
  let index = buffer.indexOf("\n", start);
  while (index !== -1 && index < end) {
    count += 1;
    index = buffer.indexOf("\n", index + 1);
  }
  return count;
}

/**
 * Counts decoded lines inside a JSON string slice without allocating the
 * decoded string or splitting it into an array of lines.
 */
function countJsonStringSliceLines(buffer: string, slice: JsonStringSlice | undefined): number {
  if (slice === undefined || slice.start >= slice.end) {
    return 0;
  }
  if (!slice.hasRawNewline) {
    return 1 + slice.escapedNewlines;
  }
  if (!slice.hasEscape) {
    return 1 + countRawNewlinesInRange(buffer, slice.start, slice.end);
  }
  return countTextLines(decodeJsonStringSlice(buffer, slice.start, slice.end, true));
}

function countTextLines(value: string | undefined): number {
  if (value === undefined || value.length === 0) {
    return 0;
  }
  return 1 + countRawNewlinesInRange(value, 0, value.length);
}

/**
 * Collects raw string-value slices for `keys` from a (possibly truncated) JSON
 * buffer, in occurrence order, without decoding values up front. The final
 * value may be unterminated — it is returned with `terminated: false` so
 * callers can treat it as still streaming. Values are attributed to the
 * closest preceding key, which is exact for the flat object shapes file-tool
 * inputs use.
 */
function collectJsonStringSlices(
  buffer: string,
  keys: ReadonlySet<string>,
): Map<string, JsonStringSlice[]> {
  const slicesByKey = new Map<string, JsonStringSlice[]>();
  let currentKey: string | undefined;
  let index = 0;
  // Track the next backslash and raw newline across the whole buffer so
  // escape-free strings and deletion/addition-only MultiEdit payloads never
  // rescan the remaining suffix per token.
  let nextSlash = buffer.indexOf("\\", 0);
  let nextRawNewline = buffer.indexOf("\n", 0);

  while (index < buffer.length) {
    const openQuote = buffer.indexOf('"', index);
    if (openQuote === -1) {
      break;
    }
    const start = openQuote + 1;
    const scanned = scanJsonStringEnd(buffer, start, nextSlash);
    index = scanned.nextIndex;
    nextSlash = scanned.nextSlash;

    let isKey = false;
    if (scanned.terminated) {
      let lookahead = index;
      while (lookahead < buffer.length) {
        const code = buffer.charCodeAt(lookahead);
        if (code !== 32 && code !== 9 && code !== 10 && code !== 13) {
          break;
        }
        lookahead += 1;
      }
      isKey = buffer.charCodeAt(lookahead) === 58;
    }

    if (isKey) {
      const key = decodeJsonStringSlice(buffer, start, scanned.end, scanned.hasEscape);
      currentKey = keys.has(key) ? key : undefined;
      continue;
    }
    if (currentKey !== undefined) {
      while (nextRawNewline !== -1 && nextRawNewline < start) {
        nextRawNewline = buffer.indexOf("\n", nextRawNewline + 1);
      }
      const hasRawNewline = nextRawNewline !== -1 && nextRawNewline < scanned.end;
      const slices = slicesByKey.get(currentKey) ?? [];
      slices.push({
        start,
        end: scanned.end,
        terminated: scanned.terminated,
        hasEscape: scanned.hasEscape,
        hasRawNewline,
        escapedNewlines: scanned.escapedNewlines,
      });
      slicesByKey.set(currentKey, slices);
    }
    // One string value per key in these inputs; forgetting the key keeps a
    // string array value from piling onto the last seen key.
    currentKey = undefined;
  }

  return slicesByKey;
}

/**
 * +/- line counts for one old/new text pair. The common line prefix is always
 * trimmed; the common suffix only once both sides are terminated, since a
 * still-streaming new value would transiently over-match its tail.
 */
function pairTextLineStats(
  oldText: string | undefined,
  oldTerminated: boolean,
  newText: string | undefined,
  newTerminated: boolean,
): { additions: number; deletions: number } {
  if (oldText === undefined || oldText.length === 0) {
    return { additions: countTextLines(newText), deletions: 0 };
  }
  if (newText === undefined || newText.length === 0) {
    return { additions: 0, deletions: countTextLines(oldText) };
  }

  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  if (oldTerminated && newTerminated) {
    while (
      suffix < oldLines.length - prefix &&
      suffix < newLines.length - prefix &&
      oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) {
      suffix += 1;
    }
  }

  return {
    additions: Math.max(0, newLines.length - prefix - suffix),
    deletions: Math.max(0, oldLines.length - prefix - suffix),
  };
}

function pairSliceLineStats(
  buffer: string,
  oldSlice: JsonStringSlice | undefined,
  newSlice: JsonStringSlice | undefined,
): { additions: number; deletions: number } {
  if (oldSlice === undefined || oldSlice.start >= oldSlice.end) {
    return { additions: countJsonStringSliceLines(buffer, newSlice), deletions: 0 };
  }
  if (newSlice === undefined || newSlice.start >= newSlice.end) {
    return { additions: 0, deletions: countJsonStringSliceLines(buffer, oldSlice) };
  }
  return pairTextLineStats(
    decodeJsonStringSlice(buffer, oldSlice.start, oldSlice.end, oldSlice.hasEscape),
    oldSlice.terminated,
    decodeJsonStringSlice(buffer, newSlice.start, newSlice.end, newSlice.hasEscape),
    newSlice.terminated,
  );
}

/**
 * Estimated per-file +/- stat for a file-change tool call whose input JSON
 * is still streaming. Returns `null` for non-file tools and until the path
 * value has fully arrived; counts of zero are legitimate (path known, body
 * not yet streamed).
 */
export function estimatePartialFileChangeStat(
  toolName: string,
  partialInputJson: string,
): PartialFileChangeEstimate | null {
  const inputKeys = getFileChangeToolInputKeys(toolName);
  if (!inputKeys) {
    return null;
  }

  const slicesByKey = collectJsonStringSlices(partialInputJson, inputKeys.keys);

  const pathSlice = slicesByKey.get(inputKeys.pathKey)?.find((slice) => slice.terminated);
  const path = pathSlice
    ? decodeJsonStringSlice(
        partialInputJson,
        pathSlice.start,
        pathSlice.end,
        pathSlice.hasEscape,
      ).trim()
    : "";
  if (!path) {
    return null;
  }

  const newSlices = slicesByKey.get(inputKeys.additionsKey) ?? [];
  const oldSlices = inputKeys.deletionsKey ? (slicesByKey.get(inputKeys.deletionsKey) ?? []) : [];

  let additions = 0;
  let deletions = 0;
  if (!inputKeys.deletionsKey) {
    for (const newSlice of newSlices) {
      additions += countJsonStringSliceLines(partialInputJson, newSlice);
    }
  } else {
    for (let index = 0; index < Math.max(newSlices.length, oldSlices.length); index += 1) {
      const pairStats = pairSliceLineStats(partialInputJson, oldSlices[index], newSlices[index]);
      additions += pairStats.additions;
      deletions += pairStats.deletions;
    }
  }

  return {
    stat: { path, kind: "update", additions, deletions },
    input: { [inputKeys.pathKey]: path },
  };
}

/**
 * Estimated per-file +/- stat directly from an already-parsed tool input
 * object (such as a complete `tool_use` block from a subagent message), without
 * serializing and re-tokenizing JSON.
 */
export function estimateFileChangeStatFromInput(
  toolName: string,
  input: unknown,
): PartialFileChangeEstimate | null {
  const inputKeys = getFileChangeToolInputKeys(toolName);
  if (!inputKeys || typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }

  const record = input as Record<string, unknown>;
  const rawPath = record[inputKeys.pathKey];
  const path = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!path) {
    return null;
  }

  if (!inputKeys.deletionsKey) {
    const rawNew = record[inputKeys.additionsKey];
    const additions = typeof rawNew === "string" ? countTextLines(rawNew) : 0;
    return {
      stat: { path, kind: "update", additions, deletions: 0 },
      input: { [inputKeys.pathKey]: path },
    };
  }

  let additions = 0;
  let deletions = 0;
  if (Array.isArray(record.edits)) {
    for (const edit of record.edits) {
      if (typeof edit !== "object" || edit === null || Array.isArray(edit)) {
        continue;
      }
      const editRecord = edit as Record<string, unknown>;
      const oldText =
        typeof editRecord[inputKeys.deletionsKey] === "string"
          ? (editRecord[inputKeys.deletionsKey] as string)
          : undefined;
      const newText =
        typeof editRecord[inputKeys.additionsKey] === "string"
          ? (editRecord[inputKeys.additionsKey] as string)
          : undefined;
      const pairStats = pairTextLineStats(oldText, true, newText, true);
      additions += pairStats.additions;
      deletions += pairStats.deletions;
    }
  } else {
    const oldText =
      typeof record[inputKeys.deletionsKey] === "string"
        ? (record[inputKeys.deletionsKey] as string)
        : undefined;
    const newText =
      typeof record[inputKeys.additionsKey] === "string"
        ? (record[inputKeys.additionsKey] as string)
        : undefined;
    const pairStats = pairTextLineStats(oldText, true, newText, true);
    additions += pairStats.additions;
    deletions += pairStats.deletions;
  }

  return {
    stat: { path, kind: "update", additions, deletions },
    input: { [inputKeys.pathKey]: path },
  };
}
