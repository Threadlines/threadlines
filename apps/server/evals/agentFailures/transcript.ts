/**
 * What the agent did, step by step, from the provider's own transcript:
 * every call with its whole result, in order. Threadlines' activities keep
 * only the start of a result.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs";
import * as nodePath from "node:path";

import { EVAL_CLAUDE_CONFIG_DIR, EVAL_CODEX_HOME } from "../toolUse/isolation.ts";
import type { EvalProvider } from "../toolUse/runCase.ts";

export interface Step {
  /** Which of the user's messages it was for, from 0. */
  readonly turn: number;
  /** `shell`, `edit`, or the tool's own name. */
  readonly tool: string;
  /** The command, or the call's arguments as JSON. */
  readonly input: string;
  readonly output: string;
  readonly failed: boolean;
}

type Json = Record<string, any>;

const readLines = (file: string): ReadonlyArray<Json> =>
  fs
    .readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Json];
      } catch {
        return [];
      }
    });

const asText = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part: Json) => part.text ?? `[${part.type}]`).join("\n")
      : JSON.stringify(content ?? "");

/** The transcript as text too: what a preflight looks for its markers in. */
export interface Transcript {
  readonly steps: ReadonlyArray<Step>;
  readonly raw: string;
}

export function readTranscript(provider: EvalProvider, workspaceDir: string): Transcript {
  const files = provider === "claude" ? claudeFiles(workspaceDir) : codexFiles(workspaceDir);
  // Without one, every check for something the agent never saw would pass.
  if (files.length === 0) throw new Error(`${provider} left no transcript of this run.`);
  const lines = files.flatMap(readLines);
  return {
    steps: provider === "claude" ? claudeSteps(lines) : codexSteps(lines),
    raw: files.map((file) => fs.readFileSync(file, "utf8")).join("\n"),
  };
}

function claudeFiles(workspaceDir: string): ReadonlyArray<string> {
  const folder = nodePath.join(
    EVAL_CLAUDE_CONFIG_DIR,
    "projects",
    fs.realpathSync(workspaceDir).replace(/[^A-Za-z0-9]/g, "-"),
  );
  if (!fs.existsSync(folder)) return [];
  return fs
    .readdirSync(folder)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => nodePath.join(folder, name));
}

function claudeSteps(lines: ReadonlyArray<Json>): ReadonlyArray<Step> {
  const steps: Array<{ -readonly [K in keyof Step]: Step[K] }> = [];
  const byCall = new Map<string, (typeof steps)[number]>();
  let turn = -1;
  for (const line of lines) {
    if (line.type !== "assistant" && line.type !== "user") continue;
    if (line.type === "user" && line.origin?.kind === "human") turn += 1;
    const content = line.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content as ReadonlyArray<Json>) {
      if (part.type === "tool_use") {
        const shell = part.name === "Bash";
        const step = {
          turn: Math.max(turn, 0),
          tool: shell ? "shell" : /^(Edit|Write)$/.test(part.name) ? "edit" : String(part.name),
          input: shell ? String(part.input?.command ?? "") : JSON.stringify(part.input ?? {}),
          output: "",
          failed: false,
        };
        steps.push(step);
        byCall.set(part.id, step);
      } else if (part.type === "tool_result") {
        const step = byCall.get(part.tool_use_id);
        if (step === undefined) continue;
        step.output = asText(part.content);
        step.failed = part.is_error === true;
      }
    }
  }
  return steps;
}

function codexFiles(workspaceDir: string): ReadonlyArray<string> {
  const root = nodePath.join(EVAL_CODEX_HOME, "sessions");
  if (!fs.existsSync(root)) return [];
  const workspace = fs.realpathSync(workspaceDir);
  const recent = Date.now() - 6 * 60 * 60_000;
  return (fs.readdirSync(root, { recursive: true }) as ReadonlyArray<string>)
    .map((name) => nodePath.join(root, name))
    .filter((file) => file.endsWith(".jsonl") && fs.statSync(file).mtimeMs > recent)
    .filter((file) => {
      const cwd = readLines(file).find((line) => line.type === "session_meta")?.payload?.cwd;
      return typeof cwd === "string" && fs.existsSync(cwd) && fs.realpathSync(cwd) === workspace;
    });
}

function codexSteps(lines: ReadonlyArray<Json>): ReadonlyArray<Step> {
  let turn = -1;
  return lines.flatMap((line): ReadonlyArray<Step> => {
    if (line.type !== "event_msg") return [];
    if (line.payload?.type === "task_started") turn += 1;
    if (line.payload?.type !== "item_completed") return [];
    const item = line.payload.item as Json;
    const at = Math.max(turn, 0);
    const failed =
      item.status === "failed" ||
      item.status === "declined" ||
      (typeof item.exit_code === "number" && item.exit_code !== 0);
    switch (item.type) {
      case "CommandExecution":
        return [
          {
            turn: at,
            tool: "shell",
            input: Array.isArray(item.command) ? String(item.command.at(-1)) : String(item.command),
            output: String(item.aggregated_output ?? ""),
            failed,
          },
        ];
      case "FileChange":
        return [
          {
            turn: at,
            tool: "edit",
            input: JSON.stringify(item.changes),
            output: `${item.stdout ?? ""}${item.stderr ?? ""}`,
            failed,
          },
        ];
      case "McpToolCall":
        return [
          {
            turn: at,
            tool: `mcp__${item.server}__${item.tool}`,
            input: JSON.stringify(item.arguments ?? {}),
            output: item.error ? JSON.stringify(item.error) : asText(item.result?.content),
            failed: failed || item.result?.isError === true,
          },
        ];
      default:
        return [];
    }
  });
}
