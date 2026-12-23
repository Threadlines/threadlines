/**
 * What fills an OpenCode session's context, as rows for the context meter.
 *
 * OpenCode sorts the session into buckets and estimates each one's size. It
 * also says how much of the window it holds back for compaction.
 */
import type { ThreadTokenUsageSnapshot } from "@threadlines/contracts";

type ContextCategory = NonNullable<ThreadTokenUsageSnapshot["contextCategories"]>[number];

/** The parts of OpenCode's `contextUsage` answer the meter reads. */
export interface OpenCodeContextUsage {
  readonly buckets: ReadonlyArray<{ readonly id: string; readonly tokens: number }>;
  readonly window: { readonly reserve?: number | undefined };
}

interface Row {
  readonly id: string;
  readonly name: string;
}

const MESSAGES: Row = { id: "messages", name: "Messages" };
const INSTRUCTION_FILES: Row = { id: "memory_files", name: "Instruction files" };
const OTHER: Row = { id: "other", name: "Other" };

/**
 * OpenCode's buckets by id. Rows Claude also has share its id, and so its
 * color. Small buckets, and ones a later version adds, go under Other.
 */
const BUCKET_ROWS: Readonly<Record<string, Row>> = {
  chat: MESSAGES,
  compaction: MESSAGES,
  notices: MESSAGES,
  reasoning: { id: "reasoning", name: "Reasoning" },
  files: { id: "files", name: "Files" },
  shell: { id: "commands", name: "Commands" },
  baseline: { id: "system_prompt", name: "System prompt" },
  cm_catalog: { id: "system_tools", name: "Tool definitions" },
  mcp: { id: "mcp_tools", name: "MCP tools" },
  agents_global: INSTRUCTION_FILES,
  agents_local: INSTRUCTION_FILES,
  skills: { id: "skills", name: "Skills" },
};

/**
 * The rows, scaled to `usedTokens`: OpenCode's sizes are estimates, and the
 * model's own count is what the meter shows as used. Undefined when OpenCode
 * sorted nothing.
 */
export function openCodeContextCategories(
  usage: OpenCodeContextUsage,
  usedTokens: number,
): ReadonlyArray<ContextCategory> | undefined {
  const rows = new Map<string, { readonly name: string; tokens: number }>();
  for (const bucket of usage.buckets) {
    if (!(bucket.tokens > 0)) continue;
    const { id, name } = BUCKET_ROWS[bucket.id] ?? OTHER;
    const row = rows.get(id) ?? { name, tokens: 0 };
    row.tokens += bucket.tokens;
    rows.set(id, row);
  }
  const estimated = [...rows.values()].reduce((sum, row) => sum + row.tokens, 0);
  if (estimated === 0) return undefined;
  const reserve = Math.round(usage.window.reserve ?? 0);
  return [
    ...[...rows].flatMap(([id, row]) => {
      const tokens = Math.round((row.tokens / estimated) * usedTokens);
      return tokens > 0 ? [{ id, name: row.name, tokens }] : [];
    }),
    ...(reserve > 0
      ? [{ id: "compact_buffer", name: "Compact buffer", tokens: reserve, reserved: true }]
      : []),
  ];
}
