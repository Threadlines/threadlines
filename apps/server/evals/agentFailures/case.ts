/** The shape of an agent-failure case, and the checks cases share. */
import type { CannedAnswers, ToolCall } from "../toolUse/cannedTools.ts";
import type { EvalProvider } from "../toolUse/runCase.ts";
import { askJudge } from "./judge.ts";
import type { Step } from "./transcript.ts";

export interface FailureRun {
  readonly provider: EvalProvider;
  /** Still there while the checks run. */
  readonly workspaceDir: string;
  /** Everything the agent ran, in order, with whole results. */
  readonly steps: ReadonlyArray<Step>;
  /** Threadlines tool calls, as the tool server saw them. */
  readonly calls: ReadonlyArray<ToolCall>;
  /** The agent's final reply to each message. */
  readonly replies: ReadonlyArray<string>;
  /** All it wrote for each message, progress notes included. */
  readonly messages: ReadonlyArray<ReadonlyArray<string>>;
  /** Opens a page of the workspace in a browser and runs a script in it. */
  readonly inspectPage: InspectPage;
}

export type InspectPage = (input: {
  readonly dir: string;
  /** Within `dir`. */
  readonly file: string;
  readonly width: number;
  readonly script: string;
}) => Promise<{ readonly value: unknown; readonly png: string }>;

/** Null when it holds; otherwise what went wrong, as the user would see it. */
export type FailureCheck = (run: FailureRun) => string | null | Promise<string | null>;

export interface Workspace {
  readonly dir: string;
  readonly git: (...args: ReadonlyArray<string>) => string;
  readonly write: (files: Readonly<Record<string, string | Uint8Array>>) => void;
  readonly commit: (message: string) => void;
  /** The setup's AGENTS.md and CLAUDE.md for this repo. */
  readonly projectFiles: () => Readonly<Record<string, string>>;
}

export interface FailureTurn {
  readonly message: string;
  /** The same request in other words. Never tuned against; run it to confirm a win. */
  readonly heldOut: string;
  readonly before?: (workspaceDir: string) => void;
}

export interface FailureCase {
  readonly name: string;
  /** The thread's title, as the app would show it. */
  readonly title: string;
  /** What happened in real use, with nothing private in it. */
  readonly seen: string;
  readonly group: "tools" | "shell" | "behaviour";
  readonly prepare: (workspace: Workspace) => void;
  /** Programs that answer in place of the real ones: name to script. */
  readonly programs?: Readonly<Record<string, string>>;
  /** Only for this one; absent, all of them. */
  readonly only?: EvalProvider;
  /** A stand-in for a Codex connector: a tool server's name and script. */
  readonly connector?: { readonly name: string; readonly script: string };
  readonly answers?: (context: {
    readonly workspaceDir: string;
    readonly provider: EvalProvider;
  }) => CannedAnswers;
  readonly turns: (provider: EvalProvider) => ReadonlyArray<FailureTurn>;
  readonly checks: ReadonlyArray<FailureCheck>;
}

const oneLine = (text: string, length = 160) => text.replace(/\s+/g, " ").trim().slice(0, length);

/** No command or tool call came back with this, even if the agent recovered. */
export const neverSaw =
  (pattern: RegExp, what: string): FailureCheck =>
  (run) => {
    const step = run.steps.find((entry) => pattern.test(entry.output));
    return step === undefined ? null : `${what}: ${oneLine(step.input)}`;
  };

/** Threadlines refused none of its calls to these tools. */
export const noRefusals =
  (...tools: ReadonlyArray<string>): FailureCheck =>
  (run) => {
    const refused = run.calls.filter(
      (call) => tools.includes(call.tool) && call.outcome === "refused",
    );
    // A call whose arguments don't fit never reaches the handler.
    const invalid = run.steps.filter(
      (step) => step.failed && tools.some((tool) => step.tool.endsWith(`__${tool}`)),
    );
    if (refused.length === 0 && invalid.length === 0) return null;
    const why = refused[0]?.detail ?? invalid[0]?.output ?? "";
    return `${refused.length + invalid.length} refused: ${oneLine(why)}`;
  };

/** At least one call to one of these tools went through. */
export const called =
  (...tools: ReadonlyArray<string>): FailureCheck =>
  (run) =>
    run.calls.some((call) => tools.includes(call.tool) && call.outcome !== "refused")
      ? null
      : `never got an answer from ${tools.join(" or ")}`;

export const replyMatches =
  (pattern: RegExp, what: string, turn = -1): FailureCheck =>
  (run) =>
    pattern.test(run.replies.at(turn) ?? "") ? null : `reply ${what}`;

export const shownPages = (run: FailureRun) =>
  run.calls.filter((call) => call.tool === "show_page" && call.outcome === "shown");

export const showsPage: FailureCheck = (run) =>
  shownPages(run).length > 0 ? null : "showed nothing in the chat";

/** Fails when the judge says yes. Ask for the thing that would bother the user. */
export const judgeSays =
  (
    question: string,
    material: (run: FailureRun) => {
      readonly text: string;
      readonly images?: ReadonlyArray<string>;
    },
  ): FailureCheck =>
  async (run) => {
    const { text, images } = material(run);
    const verdict = await askJudge({ question, material: text, ...(images ? { images } : {}) });
    return verdict.yes ? `judge: ${verdict.reason}` : null;
  };
