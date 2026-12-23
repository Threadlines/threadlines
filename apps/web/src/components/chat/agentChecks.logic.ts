import type { ProjectCheckSuggestion } from "@threadlines/contracts";
import { createFenceTracker } from "@threadlines/shared/markdownBlocks";

import { extractInlineCodeSpans } from "~/lib/chatMarkdownDocument";
import { isCutCommand, type CheckVerdict } from "./checkVerdict";
import type { ReceiptWords } from "./receiptCard.logic";
import {
  analyzeShellCommand,
  checkWords,
  saysBackgrounded,
  UNKNOWN,
  withoutHereDocumentBodies,
  type CheckKind,
} from "./shellCommands";

/**
 * The checks an agent ran by itself during a turn. They go by the commands it
 * ran, never by what it says about them, and stay apart from the checks that
 * Threadlines runs.
 */
export interface AgentCheck {
  readonly id: string;
  readonly kinds: ReadonlyArray<CheckKind>;
  readonly command: string;
  /** Where the provider says it ran. */
  readonly cwd: string | undefined;
  /** The end of what it printed. */
  readonly output: string | undefined;
  readonly verdict: CheckVerdict;
  /** It gave no result: it still ran when the agent answered, or was stopped. */
  readonly unfinished: "running" | "stopped" | undefined;
}

export function agentChecksTitle(input: {
  readonly agentName: string | null;
  readonly count: number;
  /** Next to the checks Threadlines ran. */
  readonly besideReceipt: boolean;
}): string {
  const ran = input.besideReceipt ? "also ran" : "ran";
  const checks = input.count === 1 ? "1 check" : `${input.count} checks`;
  return `${input.agentName ?? "The agent"} ${ran} ${checks}`;
}

/** How they went in all, led by what needs a look. */
export function agentChecksResult(checks: ReadonlyArray<AgentCheck>): ReceiptWords {
  const failed = checks.filter((check) => check.verdict === "failed").length;
  const unconfirmed = checks.filter((check) => check.verdict === "unconfirmed").length;
  const only = checks.length === 1;
  if (failed > 0) return { text: only ? "Failed" : `${failed} failed`, tone: "error" };
  if (unconfirmed > 0) {
    return { text: only ? "Not confirmed" : `${unconfirmed} not confirmed`, tone: "muted" };
  }
  return { text: only ? "Passed" : "All passed", tone: "muted" };
}

export interface AgentCheckWords extends ReceiptWords {
  /** "Tests", "Typecheck and lint" */
  readonly name: string;
  /** What ran the check, without the folder it went to or the `tail` after it. */
  readonly command: string;
  /** Said under the output, or in its place. */
  readonly detail: string | null;
}

export function agentCheckWords(check: AgentCheck): AgentCheckWords {
  const kinds = checkWords(check.kinds);
  const statements = checkStatements(check.command);
  const unclear = statements === null || statements.some((text) => MISSING_WORDS.test(text));
  const words = {
    name: kinds.charAt(0).toUpperCase() + kinds.slice(1),
    command: unclear ? check.command : statements.join(" && "),
  };
  // Its output is only the notice that it went there.
  const detail = saysBackgrounded(check.output ?? "")
    ? "It went on in the background and finished there."
    : null;
  switch (check.verdict) {
    case "passed":
      return { ...words, text: "Passed", tone: "muted", detail };
    case "failed":
      return { ...words, text: "Failed", tone: "error", detail };
    case "unconfirmed":
      return {
        ...words,
        text: "Not confirmed",
        tone: "muted",
        detail:
          check.unfinished === "running"
            ? "The check hadn't finished when the agent answered."
            : check.unfinished === "stopped"
              ? "The check was stopped before it finished."
              : "The agent's command didn't show whether the check passed.",
      };
  }
}

/** The statements of a command that run its checks, or null when one of them
 *  gets its words from somewhere else, such as a loop. */
function checkStatements(command: string): string[] | null {
  const { checkRuns } = analyzeShellCommand(command);
  const statements = checkRuns.flatMap(({ statement }) => statement ?? []);
  return statements.length > 0 && statements.length === checkRuns.length
    ? [...new Set(statements)]
    : null;
}

/** What a saved check would be called, in the words "Set up checks" uses. */
const SAVED_AS: Readonly<Record<CheckKind, Pick<ProjectCheckSuggestion, "name" | "icon">>> = {
  test: { name: "Test", icon: "test" },
  typecheck: { name: "Typecheck", icon: "build" },
  lint: { name: "Lint", icon: "lint" },
  format: { name: "Format", icon: "lint" },
  build: { name: "Build", icon: "build" },
  check: { name: "Check", icon: "test" },
};

/** A shell that was set up first. The saved check would start without that. */
const SHELL_SETUP =
  /(?:^|[\s;&|(])(?:export\s+(?!PATH=)|(?:unset|source|nvm|fnm|conda|pyenv|direnv)\s|\$env:(?!PATH\b))|(?:^|[\n;&|(])\s*\.\s/iu;
const CHANGES_FOLDER =
  /(?:^|[\s;&|(])(?:cd|pushd|Set-Location|Push-Location)\s+("[^"]*"|'[^']*'|[^\s;&|)]+)/gu;
/** Only says how long the check took. */
const TIMED = /^(?:\/usr\/bin\/)?time\s+(?:-\w+\s+)*/u;
/** The reading of a command puts these in for words it cannot know. */
const MISSING_WORDS = new RegExp(`${UNKNOWN}|…|""|''`, "u");
/** Joins names inside quotes, as in `-t "adds one|removes one"`. It is no pipe. */
const QUOTED = /"(?:[^"\\]|\\.)*"|'[^']*'/gu;
const JOINING_BAR = /(?<=[^\s|])\|(?=[^\s|])/gu;
/** Variables, other commands (also in "bash -c"), input from elsewhere, and
 *  paths only this computer has. */
const ONLY_HERE =
  /[$`\n;<&|]|\bcd\s|(?:^|[\s='":])(?:~|\/(?:Users|home|root|tmp|private|var)\/|[A-Za-z]:[\\/])/u;

/**
 * The project check that an agent's command could become, or null when it only
 * makes sense where it ran. Checks run in the thread's checkout, `root`.
 */
export function checkToSave(
  check: AgentCheck,
  root: string | undefined,
): ProjectCheckSuggestion | null {
  if (root === undefined || isCutCommand(check.command)) return null;
  const script = withoutHereDocumentBodies(check.command);
  const statements = checkStatements(check.command)?.map((text) => text.replace(TIMED, "")) ?? null;
  if (
    statements === null ||
    SHELL_SETUP.test(script) ||
    statements.some(
      (text) =>
        MISSING_WORDS.test(text) ||
        ONLY_HERE.test(text.replace(QUOTED, (quoted) => quoted.replace(JOINING_BAR, "_"))),
    )
  ) {
    return null;
  }
  const [moved, ...others] = [...script.matchAll(CHANGES_FOLDER)];
  if (others.length > 0) return null;
  if (moved && moved.index > script.indexOf(statements[0]!.split(/\s/u)[0]!)) return null;
  const folder = folderInside(root, check.cwd ?? root, moved?.[1]?.replace(/^["']|["']$/gu, ""));
  if (folder === null) return null;
  const enter = folder === "" ? [] : [`cd ${/\s/u.test(folder) ? `"${folder}"` : folder}`];
  return {
    ...(check.kinds.length === 1 ? SAVED_AS[check.kinds[0]!] : SAVED_AS.check),
    command: [...enter, ...statements].join(" && "),
  };
}

/** Answers are read while the chat draws, and nested substitutions are slow to
 *  read. Neither those nor anything longer than this could be a check. */
const NAMED_COMMAND_MAX_LENGTH = 400;
/** Rewrites files or never ends, as setup's own list leaves out (projectChecks.ts). */
const UNFIT_CHECK = /(?:--|:)(?:fix|write|watch(?:All)?(?!=false))\b/u;

/**
 * The checks an answer says to turn on, for a thread that was asked for some.
 * The drafts ask for them in a code block at the end. An answer without one
 * counts for the commands it names that the agent ran in the same turn.
 */
export function checksToTurnOn({
  answer,
  ran,
  root,
  saved,
}: {
  readonly answer: string;
  readonly ran: ReadonlyArray<AgentCheck>;
  readonly root: string | undefined;
  /** The commands that are checks already. */
  readonly saved: ReadonlyArray<string>;
}): ReadonlyArray<ProjectCheckSuggestion> {
  const read = (command: string) =>
    command.length > NAMED_COMMAND_MAX_LENGTH || command.includes("$(")
      ? null
      : checkToSave(
          {
            id: "",
            kinds: analyzeShellCommand(command).checks,
            command,
            cwd: undefined,
            output: undefined,
            verdict: "unconfirmed",
            unfinished: undefined,
          },
          root,
        );
  // How each one last went in this turn.
  const failedByCommand = new Map<string, boolean>();
  for (const check of ran) {
    const command = checkToSave(check, root)?.command;
    if (command === undefined) continue;
    // A run that never finished doesn't make up for one that failed.
    if (check.unfinished !== undefined && failedByCommand.has(command)) continue;
    failedByCommand.set(command, check.verdict === "failed");
  }
  const { blocks, lastBlock } = codeBlocks(answer);
  const listed = lastBlock.map(read);
  const whole = lastBlock.length === 0 ? null : read(lastBlock.join("\n"));
  const named = listed.every((check) => check !== null)
    ? listed
    : whole !== null
      ? // One command over several lines, such as a `cd` first.
        [whole]
      : [];
  const found =
    named.length > 0 || failedByCommand.size === 0
      ? named
      : [...extractInlineCodeSpans(answer), ...blocks]
          .map(read)
          .filter((check) => check !== null && failedByCommand.has(check.command));
  const offered = new Map<string, ProjectCheckSuggestion>();
  for (const check of found) {
    if (check === null || saved.includes(check.command)) continue;
    if (UNFIT_CHECK.test(check.command) || analyzeShellCommand(check.command).formatWrites)
      continue;
    if (failedByCommand.get(check.command) !== true) offered.set(check.command, check);
  }
  return [...offered.values()];
}

/** The lines of an answer's code blocks, and those of the last one, without
 *  prompts and comments. */
function codeBlocks(answer: string): { readonly blocks: string[]; readonly lastBlock: string[] } {
  const fence = createFenceTracker();
  const blocks: string[] = [];
  let lastBlock: string[] = [];
  for (const line of answer.split("\n")) {
    const kind = fence.feed(line);
    if (kind === "open") lastBlock = [];
    if (kind !== "inside") continue;
    const text = line.trim().replace(/^\$\s+/u, "");
    if (text === "" || text.startsWith("#")) continue;
    blocks.push(text);
    lastBlock.push(text);
  }
  return { blocks, lastBlock };
}

/** Where a command ran, from `root`: "" for `root` itself, and null when that
 *  is outside it or unclear. */
function folderInside(root: string, cwd: string, moved: string | undefined): string | null {
  const onWindows = /^[A-Za-z]:/u.test(root);
  // Anything else can mean something to a shell, as "my\\ app" does.
  const plain = onWindows
    ? /^(?!-)[\p{L}\p{N} ._/\\:@+-]*(?<!\\)$/u
    : /^(?!-)[\p{L}\p{N} ._/@+-]*$/u;
  if (moved !== undefined && !plain.test(moved)) return null;
  const isAbsolute = (path: string) => /^(?:[A-Za-z]:)?[\\/]/u.test(path);
  const parts = (path: string) => {
    const kept: string[] = [];
    for (const part of path.split(/[\\/]/u)) {
      if (part === "..") kept.pop();
      else if (part !== "" && part !== ".") kept.push(part);
    }
    return kept;
  };
  const top = parts(root);
  const place = parts(moved === undefined ? cwd : isAbsolute(moved) ? moved : `${cwd}/${moved}`);
  // Windows does not tell "C:\\Repo" from "c:\\repo".
  const same = (a: string, b: string | undefined) =>
    onWindows ? a.toLowerCase() === b?.toLowerCase() : a === b;
  if (!top.every((part, index) => same(part, place[index]))) return null;
  const folder = place.slice(top.length).join("/");
  return plain.test(folder) ? folder : null;
}
