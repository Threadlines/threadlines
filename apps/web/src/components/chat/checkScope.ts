/**
 * What a check covers, to tell when a later run settles an earlier failure:
 * `npm test` passing settles `npx vitest run a.test.ts`, but not the other way
 * round. Anything unclear counts as not settled, so a failure is never hidden.
 */
import type { CheckVerdict } from "./checkVerdict";
import {
  assignedWords,
  commandName,
  FLAGS_WITH_VALUES,
  PACKAGE_MANAGERS,
  PYTHON_RUNNERS,
  splitShellStatements,
  tokenizeShell,
  UNKNOWN,
  WRAPPER_COMMANDS,
  wrappedCommand,
  type CheckKind,
} from "./shellCommands";

export interface CheckScope {
  readonly check: CheckKind;
  /** `vitest`, `cargo test`, or a script such as `@app/web#test`. */
  readonly tool: string;
  /** Flags that can change what runs, such as `-p tsconfig.node.json`. */
  readonly options: string;
  /** The files, folders or names it was limited to. None means everything. */
  readonly files: ReadonlyArray<string>;
  /** The test names it was limited to: `-t "adds a user"`. */
  readonly filter: string;
  /** Neither the exit code nor the output can say that it failed, as in
   *  `npm test || true`, so it settles nothing. */
  readonly resultLost: boolean;
}

/** One finished command that ran checks, and how they ended. */
export interface CheckResult {
  /** Equal across reruns of the same checks. */
  readonly key: string;
  /** A check that cannot be read has no scope. */
  readonly scopes: ReadonlyArray<CheckScope | null>;
  /** Where the provider says it ran, or an empty text. */
  readonly cwd: string;
  /** What the command set up first: its folders and exported variables. */
  readonly setup: string;
  /** The ones that failed, or all of them when nothing says which. */
  readonly failed: ReadonlyArray<CheckKind>;
  /** Whether the output names the ones that failed. */
  readonly saysWhich: boolean;
  /** It rewrites files, as `prettier --write` does, and checks nothing. */
  readonly onlyRewrites: boolean;
  /** "Failed" when any of its checks is known to have failed. */
  readonly verdict: CheckVerdict;
  /** The command failed, but not because a check is known to have. */
  readonly failedElsewhere: boolean;
  /** False while it runs, when nobody saw it end, and when it was stopped. */
  readonly ended: boolean;
}

const NAME_FILTERS: ReadonlySet<string> = new Set([
  "-t",
  "--testNamePattern",
  "-g",
  "--grep",
  "-k",
  "-m",
  "-run",
]);

/** Flags that change how a run looks, how fast it is or whether it fixes what
 *  it finds, but not what it checks. */
const DISPLAY_FLAG =
  /^(?:--(?:bail|cache|check|colors?|fix|incremental|list-different|log-level|maxWorkers|noEmit|output-logs|outputFile|pretty|quiet|reporter|retry|run|silent|verbose|write|no-(?:bail|cache|colors?|install|progress))(?:=.*)?|-[qsvx]+)$/u;

/** They print something and check nothing. */
const INFO_FLAG = /^(?:--(?:help|version)|-[hV])$/u;
/** Elsewhere, `-v` prints the version. */
const VERBOSE_TOOL = /^(?:cargo|go|py\.?test)\b/u;

/** Variables that change nothing about what is checked. */
const DISPLAY_VARIABLE = /^(?:CI|FORCE_COLOR|NO_COLOR)=/u;

const DISPLAY_FLAGS_WITH_VALUES: ReadonlySet<string> = new Set([
  "--bail",
  "--log-level",
  "--maxWorkers",
  "--output-logs",
  "--outputFile",
  "--reporter",
  "--retry",
]);

/** Tools whose first word is a command of theirs. */
const TOOLS_WITH_COMMANDS: ReadonlySet<string> = new Set([
  "biome",
  "cargo",
  "dotnet",
  "go",
  "playwright",
  "ruff",
]);

/** What a project's plain `test`, `lint` and other scripts run. */
const SCRIPT_TOOLS: ReadonlySet<string> = new Set([
  "ava",
  "eslint",
  "jest",
  "mocha",
  "oxfmt",
  "oxlint",
  "prettier",
  "tsc",
  "vitest",
  "vue-tsc",
]);

/** Tools that also take a part of a path or name: `ChatView` runs
 *  `src/ChatView.test.ts`. Others, such as pytest, take the path itself. */
const MATCHES_PARTS = /^(?:(?:.*#)?test|jest|vitest|cargo test|playwright test)$/u;

const PLAIN_SCRIPT = /^(?:build|check-types|fmt|format|lint|tests?|type-?check)$/u;

export function checkScope(
  check: CheckKind,
  statement: string,
  resultLost: boolean,
): CheckScope | null {
  // A variable or a nested command, which can be down to `""` by now, or the
  // rounds of a loop: nobody can say what passed.
  if (
    statement.includes(UNKNOWN) ||
    /[$`…]|""|''/u.test(statement) ||
    splitShellStatements(statement).length > 1
  ) {
    return null;
  }
  const start = assignedWords(statement).end;
  const variables = tokenizeShell(statement.slice(0, start));
  let words: ReadonlyArray<string> = tokenizeShell(statement.slice(start));
  let name = commandName(words[0] ?? "");
  while (WRAPPER_COMMANDS.has(name) || name === "timeout" || name === "gtimeout") {
    const wrapped = wrappedCommand(name === "gtimeout" ? "timeout" : name, words.slice(1));
    // `env -C apps/web` and `env -u HOME` change what runs, `nice -n 5` does not.
    const own = words.slice(1, words.length - wrapped.length);
    variables.push(...own.filter((word) => name === "env" || /^[A-Za-z_]\w*=/u.test(word)));
    words = WRAPPER_COMMANDS.has(name) ? wrapped : wrapped.slice(1);
    name = commandName(words[0] ?? "");
  }
  const options = variables.filter((word) => !DISPLAY_VARIABLE.test(word));
  words = words.slice(1);
  if (
    PACKAGE_MANAGERS.has(name) ||
    PYTHON_RUNNERS.has(name) ||
    ["npx", "bunx", "vp"].includes(name)
  ) {
    // `pnpm --filter web run test` is `test`, limited to `web`.
    const withValues = FLAGS_WITH_VALUES[name];
    let index = 0;
    for (; index < words.length; index += 1) {
      const word = words[index]!;
      if (withValues?.has(word)) {
        index += 1;
        options.push(`${word}=${words[index] ?? ""}`);
      } else if (word.startsWith("-")) {
        if (!DISPLAY_FLAG.test(word)) options.push(word);
      } else if (!["dlx", "exec", "run", "run-script"].includes(word)) {
        break;
      }
    }
    // A script can hold a slash, as `@app/web#test` does.
    name = words[index]?.includes("#") ? words[index]! : commandName(words[index] ?? "");
    words = words.slice(index + 1);
  } else if (/^py(?:thon3?)?$/u.test(name) && words[0] === "-m") {
    name = words[1] ?? "";
    words = words.slice(2);
  }
  if (
    name === "" ||
    words.includes("|") ||
    ["bash", "cmd", "powershell", "pwsh", "sh", "zsh"].includes(name)
  )
    return null;
  if (TOOLS_WITH_COMMANDS.has(name)) {
    const index = words.findIndex((word) => !word.startsWith("-"));
    name = `${name} ${words[index] ?? ""}`.trim();
    words = words.filter((_, position) => position !== index);
  } else if (check === "test" && /^(?:run|watch)$/u.test(words[0] ?? "")) {
    words = words.slice(1);
  }
  if (check === "format" || check === "lint") name = name.replace(/:(?:check|fix|write)$/u, "");

  const files: string[] = [];
  const filters: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const flag = word.split("=")[0]!;
    if (check === "test" && NAME_FILTERS.has(flag)) {
      if (flag === word) index += 1;
      filters.push(`${flag} ${flag === word ? (words[index] ?? "") : word.slice(flag.length + 1)}`);
    } else if (DISPLAY_FLAGS_WITH_VALUES.has(word)) {
      // `--bail` takes a number, or nothing.
      if (word !== "--bail" || /^\d+$/u.test(words[index + 1] ?? "")) index += 1;
    } else if (word.startsWith("-")) {
      if (INFO_FLAG.test(word) || (/^-[qsx]*v/u.test(word) && !VERBOSE_TOOL.test(name))) {
        return null;
      }
      if (word === "--" || (DISPLAY_FLAG.test(word) && !(check === "lint" && flag === "--quiet"))) {
        continue;
      }
      // The next word can be its value, as in `-p api`.
      const next = words[index + 1];
      if (word.includes("=") || next === undefined || next.startsWith("-")) {
        options.push(word);
      } else {
        index += 1;
        options.push(`${word} ${next}`);
      }
    } else if (!/^(?:true|false)$/u.test(word)) {
      // Not the value in `--pretty false`.
      files.push(word.replace(/^\.\/(?=.)/u, "").replace(/(?<=.)\/$/u, ""));
    }
  }
  // Without a package, Go checks the current folder only.
  if (name.startsWith("go ") && files.length === 0) files.push(".");
  return {
    check,
    tool: name,
    options: options.toSorted().join(" "),
    files,
    filter: filters.join(" "),
    resultLost,
  };
}

function coversFile(wide: string, file: string, tool: string): boolean {
  if (wide === file) return true;
  // `./pkg/...` is every package below `pkg`, and `./pkg` only that one.
  if (tool.startsWith("go ")) {
    return wide.endsWith("...") && `${file}/`.startsWith(wide.slice(0, -"...".length));
  }
  return (
    wide === "." ||
    file.startsWith(`${wide}/`) ||
    file.startsWith(`${wide}::`) ||
    (MATCHES_PARTS.test(tool) && file.includes(wide))
  );
}

/** Whether everything `narrow` ran is part of what `wide` ran. */
function covers(wide: CheckScope, narrow: CheckScope): boolean {
  const sameTool =
    wide.tool === narrow.tool || (PLAIN_SCRIPT.test(wide.tool) && SCRIPT_TOOLS.has(narrow.tool));
  return (
    !wide.resultLost &&
    wide.check === narrow.check &&
    sameTool &&
    wide.options === narrow.options &&
    (wide.filter === "" || wide.filter === narrow.filter) &&
    (wide.files.length === 0 ||
      (narrow.files.length > 0 &&
        narrow.files.every((file) =>
          wide.files.some((other) => coversFile(other, file, wide.tool)),
        )))
  );
}

/** Whether later runs passed everything that failed in `run`. */
function isSettled(run: CheckResult, later: ReadonlyArray<CheckResult>): boolean {
  return run.failed.every((kind) => {
    const passed = later.filter(
      (other) => other.cwd === run.cwd && other.setup === run.setup && !other.failed.includes(kind),
    );
    // Any of the command's checks of this kind can be the one that failed.
    const suspects = run.scopes.filter((scope) => scope === null || scope.check === kind);
    return (
      suspects.length > 0 &&
      suspects.every(
        (narrow) =>
          narrow !== null &&
          passed.some(({ scopes }) => scopes.some((wide) => wide !== null && covers(wide, narrow))),
      )
    );
  });
}

/** Whether two runs of the same check are reruns: not when they say that they
 *  ran in different places. A shell can stay in the folder of an earlier `cd`,
 *  so one that says nothing can be a rerun of either. */
function isRerun(before: CheckResult, after: CheckResult): boolean {
  const agree = (a: string, b: string) => a === b || a === "" || b === "";
  return agree(before.cwd, after.cwd) && agree(before.setup, after.setup);
}

/** Whether anybody can say how the checks went. One that did not end can still
 *  have printed a failure. */
function hasResult({ ended, failed }: CheckResult): boolean {
  return ended || failed.length > 0;
}

/** The runs without a result, unless a later rerun has one. */
export function unfinishedCheckRuns<T extends { readonly result: CheckResult }>(
  runs: ReadonlyArray<T>,
): T[] {
  const withResult = new Map<string, number[]>();
  runs.forEach(({ result }, index) => {
    if (hasResult(result)) {
      withResult.set(result.key, [...(withResult.get(result.key) ?? []), index]);
    }
  });
  return runs.filter(
    ({ result }, index) =>
      !hasResult(result) &&
      !withResult
        .get(result.key)
        ?.some((other) => other > index && isRerun(result, runs[other]!.result)),
  );
}

/**
 * The results that still stand: the last one of each check, without the
 * failures that later runs settled. In the order the checks first ran. A run
 * without a result is no reason to drop an earlier one.
 */
export function standingCheckResults<T extends { readonly result: CheckResult }>(
  runs: ReadonlyArray<T>,
): T[] {
  const latest: { readonly run: T; readonly index: number; readonly result: CheckResult }[] = [];
  const slotsByKey = new Map<string, number[]>();
  runs.forEach((run, index) => {
    const { result } = run;
    if (!hasResult(result)) return;
    const slots = slotsByKey.get(result.key) ?? [];
    const slot = slots.find((candidate) => isRerun(latest[candidate]!.result, result));
    if (slot === undefined) {
      slotsByKey.set(result.key, [...slots, latest.length]);
      latest.push({ run, index, result });
      return;
    }
    // One that did not end may not have come to what failed before.
    const failed = result.ended
      ? result.failed
      : [...new Set([...latest[slot]!.result.failed, ...result.failed])];
    latest[slot] = { run, index, result: { ...result, failed } };
  });
  const passing = latest.filter(
    ({ result: { ended, failed, failedElsewhere, scopes, verdict } }) =>
      ended &&
      // It may have failed before it came to its checks.
      !(failedElsewhere && verdict === "unconfirmed") &&
      scopes.some((scope) => scope !== null && !failed.includes(scope.check)),
  );
  return latest
    .filter(({ index, result }) => {
      const later = passing.filter((other) => other.index > index).map((other) => other.result);
      return result.failed.length === 0 || !isSettled(result, later);
    })
    .map(({ run }) => run);
}

/** The folders a command goes to and the variables it exports, in order. */
export function setupOf(command: string): string {
  return [
    ...command.matchAll(
      /(?:^|[\s;&|(])(?:(?:cd|pushd|Set-Location|Push-Location)\s+("[^"]*"|'[^']*'|[^\s;&|)]+)|(?:export\s+|\$env:)(?!PATH\b)([A-Za-z_]\w*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;&|)]*)))/gu,
    ),
  ]
    .map((match) => match[1]?.replace(/^["']|["']$/gu, "") ?? match[2]!)
    .filter((word) => !DISPLAY_VARIABLE.test(word))
    .join(" ");
}
