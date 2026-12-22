/**
 * Which parts of a message its sender brought in rather than wrote: terminal
 * output, a file selection, a review comment somebody else left. A provider
 * that can tell the two apart (Claude) then never takes a line in there for
 * the user's own request or approval. See MessagePastedRanges.
 *
 * @module pastedText
 */
import { MESSAGE_PASTED_RANGES_MAX, type MessageTextRange } from "@threadlines/contracts";

/**
 * Text this short ("yes", a closing brace) is left alone: the same characters
 * can stand in the user's own words. Claude Code passes over it as well.
 */
const SHORTEST_PASTE = 20;

/**
 * Where `pastes` still stand in `text`, in order, one range for pastes with
 * only blank space between them. A paste the user edited is found by the lines
 * they left alone, whatever they added around those; the lines they changed
 * are their own.
 */
export function findPastedRanges(text: string, pastes: Iterable<string>): MessageTextRange[] {
  return joinRanges(
    text,
    [...pastes].flatMap((paste) => rangesOf(text, paste)),
  );
}

/** Those of `pastes` that `text` still holds something of, however short. */
export function pastesStillIn(text: string, pastes: ReadonlyArray<string>): string[] {
  return pastes.filter((paste) => rangesOf(text, paste).length > 0);
}

function rangesOf(text: string, paste: string): MessageTextRange[] {
  const whole = paste.trim();
  if (whole.length === 0) return [];
  // A text box turns every line end into "\n" once the user edits around it.
  for (const written of new Set([whole, whole.replace(/\r\n?/gu, "\n")])) {
    const unedited = occurrences(text, written);
    if (unedited.length > 0) return unedited;
  }
  return untouchedLines(text, whole);
}

function untouchedLines(text: string, paste: string): MessageTextRange[] {
  const lines = new Set(paste.split("\n").map((line) => line.trim()));
  lines.delete("");
  const [first = ""] = lines;
  const ranges: MessageTextRange[] = [];
  for (const line of lines) {
    if (line.length >= SHORTEST_PASTE) ranges.push(...occurrences(text, line));
  }
  // A shorter line has to be a whole line of the text. Only the first one may
  // follow other words: a paste can start in the middle of a line.
  let offset = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    const short = lines.has(trimmed) ? trimmed : trimmed.endsWith(first) ? first : "";
    if (short.length > 0) {
      const end = offset + line.trimEnd().length;
      ranges.push({ start: end - short.length, end });
    }
    offset += line.length + 1;
  }
  return ranges;
}

function occurrences(text: string, part: string): MessageTextRange[] {
  const ranges: MessageTextRange[] = [];
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + part.length)) {
    ranges.push({ start: at, end: at + part.length });
  }
  return ranges;
}

function joinRanges(text: string, ranges: ReadonlyArray<MessageTextRange>): MessageTextRange[] {
  const runs: Array<{ start: number; end: number }> = [];
  for (const range of ranges.toSorted((a, b) => a.start - b.start)) {
    const last = runs.at(-1);
    if (last !== undefined && text.slice(last.end, range.start).trim().length === 0) {
      last.end = Math.max(last.end, range.end);
    } else {
      runs.push({ ...range });
    }
  }
  const joined = runs.filter((range) => range.end - range.start >= SHORTEST_PASTE);
  // Past the limit, what lies between the last ones counts as brought in too:
  // that costs some of the user's words their weight, never the reverse.
  const last = joined.at(-1);
  if (joined.length > MESSAGE_PASTED_RANGES_MAX && last !== undefined) {
    joined.length = MESSAGE_PASTED_RANGES_MAX;
    joined.at(-1)!.end = last.end;
  }
  return joined;
}

/** The pasted parts of `text` themselves, blank space around them left out. */
export function pastedTextsIn(
  text: string,
  ranges: ReadonlyArray<MessageTextRange> | undefined,
): string[] {
  return (ranges ?? [])
    .map((range) => text.slice(range.start, range.end).trim())
    .filter((paste) => paste.length > 0);
}

/** The pasted parts of `message` that still stand in `text`, which was taken from it. */
export function pastesCarriedInto(
  text: string,
  message: {
    readonly text: string;
    readonly pastedRanges?: ReadonlyArray<MessageTextRange> | undefined;
  },
): string[] {
  return pastedTextsIn(
    text,
    findPastedRanges(text, pastedTextsIn(message.text, message.pastedRanges)),
  );
}

/**
 * Whether `text` opens with a slash command its sender brought in, which must
 * not run as theirs, however short it is. One a paste opens with counts with
 * words added behind it; one from further down only as the line it was.
 */
export function opensWithPastedCommand(text: string, pastes: Iterable<string>): boolean {
  const opening = text.trimStart();
  if (!opening.startsWith("/")) return false;
  const [openingLine = ""] = opening.split("\n");
  for (const paste of pastes) {
    const [first = "", ...others] = paste.trim().split("\n");
    if (first.startsWith("/") && opening.startsWith(first.trimEnd())) return true;
    if (others.some((line) => line.trim() === openingLine.trimEnd())) return true;
  }
  return false;
}

/** `text` without its pasted parts: what is left is the sender's own. */
export function withoutPastedRanges(text: string, ranges: ReadonlyArray<MessageTextRange>): string {
  let own = "";
  let from = 0;
  for (const range of ranges) {
    own += text.slice(from, range.start);
    from = Math.max(from, range.end);
  }
  return own + text.slice(from);
}
