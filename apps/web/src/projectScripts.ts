import {
  DEFAULT_VERIFY_TIMEOUT_SECONDS,
  MAX_SCRIPT_ID_LENGTH,
  MAX_VERIFY_TIMEOUT_SECONDS,
  SCRIPT_RUN_COMMAND_PATTERN,
  type KeybindingCommand,
  type ProjectCheckSuggestion,
  type ProjectScript,
} from "@threadlines/contracts";
import { verifyMaxRetriesOf } from "@threadlines/shared/projectScripts";
import * as Schema from "effect/Schema";
const isScriptRunCommand = Schema.is(SCRIPT_RUN_COMMAND_PATTERN);

function normalizeScriptId(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (cleaned.length === 0) {
    return "script";
  }
  if (cleaned.length <= MAX_SCRIPT_ID_LENGTH) {
    return cleaned;
  }
  return cleaned.slice(0, MAX_SCRIPT_ID_LENGTH).replace(/-+$/g, "") || "script";
}

export const commandForProjectScript = (scriptId: string): KeybindingCommand =>
  SCRIPT_RUN_COMMAND_PATTERN.make(`script.${scriptId}.run`);

export function projectScriptIdFromCommand(command: string): string | null {
  const trimmed = command.trim();
  if (!isScriptRunCommand(trimmed)) {
    return null;
  }
  const [prefix, , suffix] = SCRIPT_RUN_COMMAND_PATTERN.parts;
  return trimmed.slice(prefix.literal.length, -suffix.literal.length);
}

export function nextProjectScriptId(name: string, existingIds: Iterable<string>): string {
  const taken = new Set(Array.from(existingIds));
  const baseId = normalizeScriptId(name);
  if (!taken.has(baseId)) return baseId;

  let suffix = 2;
  while (suffix < 10_000) {
    const candidate = `${baseId}-${suffix}`;
    const safeCandidate =
      candidate.length <= MAX_SCRIPT_ID_LENGTH
        ? candidate
        : `${baseId.slice(0, Math.max(1, MAX_SCRIPT_ID_LENGTH - String(suffix).length - 1))}-${suffix}`;
    if (!taken.has(safeCandidate)) {
      return safeCandidate;
    }
    suffix += 1;
  }

  // This last-resort fallback only triggers after exhausting thousands of suffixes.
  return `${baseId}-${Date.now()}`.slice(0, MAX_SCRIPT_ID_LENGTH);
}

/**
 * The action behind the one-click Run button: the one last run, or the first.
 * Never the cleanup script, which would stop what the worktree is using.
 */
export function primaryProjectScript(
  scripts: ReadonlyArray<ProjectScript>,
  preferredId: string | null = null,
): ProjectScript | null {
  const runnable = scripts.filter((script) => script.runOnWorktreeDelete !== true);
  return (
    runnable.find((script) => script.id === preferredId) ??
    runnable.find((script) => !script.runOnWorktreeCreate) ??
    runnable[0] ??
    null
  );
}

/** What Set up checks turns on. */
export interface ProjectChecksSetup {
  readonly checks: ReadonlyArray<
    ProjectCheckSuggestion & {
      /** How long the command took when it was tried. */
      readonly durationMs: number;
    }
  >;
  /** Also installs packages in each new worktree. */
  readonly installCommand: string | null;
}

/** Three times as long as it took: a busy computer runs the same command slower. */
function checkTimeoutSeconds(durationMs: number): number {
  return Math.min(
    MAX_VERIFY_TIMEOUT_SECONDS,
    Math.max(DEFAULT_VERIFY_TIMEOUT_SECONDS, Math.ceil((durationMs * 3) / 1_000)),
  );
}

/**
 * The project's actions with these checks on, as one new list: saving them and
 * the install step one after the other would lose all but the last. A command
 * that is already an action is switched on, not added twice.
 */
export function withProjectChecks(
  scripts: ReadonlyArray<ProjectScript>,
  setup: ProjectChecksSetup,
): ProjectScript[] {
  const next = [...scripts];
  const upsert = (
    base: Pick<ProjectScript, "name" | "command" | "icon">,
    flags: Partial<ProjectScript>,
  ) => {
    const index = next.findIndex((script) => script.command === base.command);
    if (index >= 0) {
      next[index] = { ...next[index]!, ...flags };
      return;
    }
    const id = nextProjectScriptId(
      base.name,
      next.map((script) => script.id),
    );
    next.push({ id, ...base, runOnWorktreeCreate: false, ...flags });
  };
  for (const { durationMs, ...check } of setup.checks) {
    upsert(check, {
      verifyOnTurnEnd: true,
      // Spelled out: restoreClearedChecks goes by these two.
      verifyMaxRetries: verifyMaxRetriesOf(
        scripts.find((script) => script.command === check.command) ?? {},
      ),
      verifyTimeoutSeconds: checkTimeoutSeconds(durationMs),
    });
  }
  if (setup.installCommand !== null) {
    upsert(
      { name: "Install packages", command: setup.installCommand, icon: "configure" },
      { runOnWorktreeCreate: true },
    );
  }
  return next;
}

/** Asks for a project's first tests. */
const WRITE_CHECKS_PROMPT = `Set up a few tests for this project, so I can turn on checks.

1. List the user flows that matter most, up to five. Wait for me to approve the list before writing anything.
2. Write one test for each flow I approve, with the test tools this project already uses. If it has none, suggest one first.
3. For each test, break the behavior on purpose, show me the test failing, then change it back.
4. Tell me how long they take together, and finish with a code block that has only the one command that runs them all.`;

/**
 * The draft "Ask an agent instead" opens. The user edits and sends it, or
 * doesn't. A project that has commands gets help picking from those, and one
 * without any gets its first tests. Both end on the commands in a code block:
 * the chat offers to turn those on (checksToTurnOn).
 */
export function buildChecksRequest(commands: {
  /** Commands of the project that could be checks. */
  readonly found: ReadonlyArray<string>;
  /** Commands that are checks already. */
  readonly on: ReadonlyArray<string>;
}): string {
  if (commands.found.length === 0) return WRITE_CHECKS_PROMPT;
  return [
    "Help me turn on checks for this project. They run after every turn where an agent edits files.",
    "",
    "Commands I could turn on:",
    ...commands.found.map((command) => `- \`${command}\``),
    ...(commands.on.length > 0
      ? ["", "Already on:", ...commands.on.map((command) => `- \`${command}\``)]
      : []),
    "",
    "1. Run each command I could turn on. Tell me if it passes, how long it takes and what it catches.",
    "2. Suggest which ones to turn on. All checks together should take about a minute or less. If one is too slow, look for a faster version of it.",
    "3. Don't write new tests yet. If an important user flow isn't tested, tell me which one and ask first.",
    "4. Finish with a code block that has only the commands I should turn on, one per line.",
  ].join("\n");
}

/** Whether a thread began with a draft from "Set up checks". */
export function asksForChecks(firstMessage: string): boolean {
  return /\bturn on (?:a )?checks?\b/u.test(firstMessage);
}
