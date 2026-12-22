/**
 * Which parts of what an agent is sent other agents wrote: a room agent's or
 * another thread's message, their lines in a catch-up note or in a
 * conversation handed over. A provider that can tell the two apart (Claude)
 * then never takes a line in there for the user's own request or approval.
 * See ProviderSendTurnInput.agentTexts.
 *
 * @module agentTexts
 */
import type { AgentText, AgentTextRange } from "@threadlines/contracts";

/**
 * Where the agents' parts among `agentTexts` stand in `text`, in order. All are
 * looked for from the end back, each one ahead of the one after it: an agent's
 * short message ("yes") is the last thing in the text, and the same word from
 * the user, further up or quoted in a part of theirs, stays theirs.
 */
export function findAgentTexts(
  text: string,
  agentTexts: ReadonlyArray<AgentText>,
): AgentTextRange[] {
  const ranges: AgentTextRange[] = [];
  let limit = text.length;
  for (const { from, text: written } of agentTexts.toReversed()) {
    const part = written.trim();
    const start = part.length === 0 ? -1 : lastWholeLines(text, part, limit);
    if (start === -1) continue;
    if (from !== undefined) ranges.push({ from, start, end: start + part.length });
    limit = start;
  }
  return ranges.reverse();
}

/** `text` in parts again: the agents' at `ranges` (see findAgentTexts), and what is not theirs. */
export function agentTextsAt(
  text: string,
  ranges: ReadonlyArray<AgentTextRange> = [],
): AgentText[] {
  const parts: AgentText[] = [];
  let end = 0;
  for (const range of ranges) {
    parts.push({ text: text.slice(end, range.start) });
    parts.push({ from: range.from, text: text.slice(range.start, range.end) });
    end = range.end;
  }
  return [...parts, { text: text.slice(end) }].filter((part) => part.text.trim().length > 0);
}

/** The last place before `limit` where `part` fills whole lines of `text`, or -1. */
function lastWholeLines(text: string, part: string, limit: number): number {
  for (let from = limit - part.length; from >= 0;) {
    const at = text.lastIndexOf(part, from);
    if (at === -1) return -1;
    const end = at + part.length;
    const lineStart = text.lastIndexOf("\n", at - 1) + 1;
    const lineEnd = text.indexOf("\n", end);
    const around =
      text.slice(lineStart, at) + text.slice(end, lineEnd === -1 ? undefined : lineEnd);
    if (around.trim() === "") return at;
    from = at - 1;
  }
  return -1;
}
