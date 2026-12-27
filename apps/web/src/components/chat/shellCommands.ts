/**
 * Reads a shell command the way a person would: split into statements, drop
 * the setup (cd, env, echo), and say what is left does to the machine. Checks
 * (tests, typecheck, lint) are recognized so their results can be reported.
 */
import { stripTerminalControlSequences } from "../../lib/terminalText";
import type { ActivityTallyMark } from "./activitySteps";
import {
  capitalize,
  countWord,
  joinWords,
  looksLikePath,
  lowerFirst,
  pathBasename,
  phrase,
  searchPhrase,
  truncate,
  urlLabel,
  type Phrase,
} from "./activityWording";

// ---------------------------------------------------------------------------
// Shell commands: split into statements, drop the setup (cd, env, echo), and
// classify what is left by what it does to the machine.
// ---------------------------------------------------------------------------

export type CheckKind = "test" | "typecheck" | "lint" | "format" | "build" | "check";

type ShellIntent =
  | {
      readonly kind: "read";
      readonly target: string | null;
      /** Set when it can read more than one file, none of them named. */
      readonly several?: boolean;
    }
  | { readonly kind: "search"; readonly query: string | null }
  | { readonly kind: "list"; readonly target: string | null }
  | { readonly kind: "git"; readonly phrase: Phrase }
  | { readonly kind: "github"; readonly phrase: Phrase }
  | { readonly kind: "env" }
  | { readonly kind: "fetch"; readonly host: string | null }
  | { readonly kind: "check"; readonly check: CheckKind; readonly writes: boolean }
  | {
      readonly kind: "change";
      readonly phrase: Phrase;
      readonly weight: number;
      /** Set when the phrase names what several rounds of a loop did. */
      readonly joined?: boolean;
    };

export interface ShellCommandAnalysis {
  /** True when every statement only looks at the machine. */
  readonly routine: boolean;
  readonly tallies: ReadonlyArray<ActivityTallyMark>;
  /** Verification the command ran, in order, when it ran any. */
  readonly checks: ReadonlyArray<CheckKind>;
  /** Whether a format check rewrote files rather than only checking them. */
  readonly formatWrites: boolean;
  /** Wording read off the command, for providers that do not label it. */
  readonly phrase: Phrase;
  /** The statements that ran its checks, for recognizing reruns. */
  readonly checkStatement: string | null;
  /** Each check with what ran it. Null when a loop or a pipe feeds it. */
  readonly checkRuns: ReadonlyArray<{
    readonly check: CheckKind;
    readonly statement: string | null;
    /** Nothing says how it ended, as in `npm test || true`. */
    readonly resultLost: boolean;
  }>;
  /** Where the command prints how a check ended. */
  readonly echoedExits: ReadonlyArray<EchoedExit>;
}

/** `echo "lint $?"` right after `npm run lint`: the text around the code. */
interface EchoedExit {
  readonly check: CheckKind;
  readonly before: string;
  readonly after: string;
}

/** Where the bracket that opens at `index` closes: null when none opens there,
 *  or when it never closes. */
function parenEndAt(text: string, index: number): number | null {
  if (text[index] !== "(") {
    return null;
  }
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let cursor = index; cursor < text.length; cursor += 1) {
    const char = text[cursor]!;
    if (char === "\\" && quote !== "'") {
      cursor += 1;
    } else if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
      if (depth === 0) return cursor;
    }
  }
  return null;
}

/** The same for a `$(...)`. */
function substitutionEndAt(text: string, index: number): number | null {
  return text[index] === "$" ? parenEndAt(text, index + 1) : null;
}

/** Whether `((` at `index` does arithmetic, unlike the groups in `((a) && (b))`. */
function isArithmeticAt(text: string, index: number): boolean {
  if (!text.startsWith("((", index)) return false;
  const end = parenEndAt(text, index);
  return end !== null && parenEndAt(text, index + 1) === end - 1;
}

const CASE_HEADER = /^\s*(?:(?:do|else|then|[{(])\s*)*case\s.+\sin$/su;

/** Splits a command line at `&&`, `||`, `;`, `&` and newlines outside quotes,
 *  `$(...)` and the brackets of a counting loop. */
export function splitShellStatements(command: string): string[] {
  const statements: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  // The `case`s the text is inside, and whether each one is at a pattern.
  const cases: { atPattern: boolean }[] = [];
  const push = () => {
    const trimmed = current.trim();
    if (trimmed.length > 0) {
      statements.push(trimmed);
    }
    if (/^esac\b/u.test(trimmed)) cases.pop();
    current = "";
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote) {
      current += char;
      if (char === "\\" && quote === '"') {
        current += command[index + 1] ?? "";
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "\\") {
      const lineEnd = /^\r?\n/u.exec(command.slice(index + 1, index + 3));
      // A line that ends in ` \` goes on in the next one, unlike `cd C:\`.
      if (lineEnd && /(?:^|\s)$/u.test(current)) {
        index += lineEnd[0].length;
        continue;
      }
      current += char;
      if (!lineEnd) {
        current += command[index + 1] ?? "";
        index += 1;
      }
      continue;
    }
    let close = substitutionEndAt(command, index);
    if (char === "(") {
      // `for ((i = 0; i < 3; i++))` and `((n < 3 && m))` hold no commands.
      const before = current.slice(-8);
      if (
        /(?:^|\s)for\s*$/u.test(before) ||
        (/(?:^|\s)$/u.test(before) && isArithmeticAt(command, index))
      ) {
        close = parenEndAt(command, index);
      }
    }
    if (close !== null) {
      current += command.slice(index, close + 1);
      index = close;
      continue;
    }
    if (/\s/u.test(char) && /\sin$/u.test(current.slice(-3)) && CASE_HEADER.test(current)) {
      push();
      cases.push({ atPattern: true });
      continue;
    }
    const inCase = cases.at(-1);
    if (char === ")" && inCase?.atPattern) {
      // `a | b)` says when the commands after it run.
      current = "";
      inCase.atPattern = false;
      continue;
    }
    if (char === ";" || char === "\n") {
      push();
      if (inCase && char === ";" && /[;&]/u.test(command[index + 1] ?? "")) {
        inCase.atPattern = true;
        index += 1;
      }
      continue;
    }
    // `sleep 5 & npm test`, but not PowerShell's `$run = & npm test`, `2>&1`,
    // `a=1&b=2`, or an escaped `^&`.
    if (
      char === "&" &&
      (/^(?:\s|$)/u.test(command.slice(index + 1, index + 2)) ||
        (/\s$/u.test(current.slice(-1)) && !/[&>]/u.test(command[index + 1]!))) &&
      /[^\s=|&({<>^]\s*$/u.test(current.slice(-8))
    ) {
      push();
      continue;
    }
    if ((char === "&" || char === "|") && command[index + 1] === char) {
      push();
      index += 1;
      continue;
    }
    current += char;
  }
  push();
  return statements;
}

/** Drops the unmatched `)` and `}` that close a group opened earlier. */
function withoutGroupEnds(statement: string): string {
  let kept = "";
  let quote: '"' | "'" | null = null;
  const open: string[] = [];
  for (let index = 0; index < statement.length; index += 1) {
    const char = statement[index]!;
    if (char === "\\" && quote !== "'") {
      kept += char + (statement[index + 1] ?? "");
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "(" || char === "{") {
      open.push(char);
    } else if (char === ")" || char === "}") {
      if (open.at(-1) === (char === ")" ? "(" : "{")) {
        open.pop();
      } else if (char === ")" || /(?:^|\s)$/u.test(kept)) {
        kept += " ";
        continue;
      }
    }
    kept += char;
  }
  return kept.trim();
}

/** The command a bracketed condition runs: `if (npm test)`, not `if ($x -eq 1)`. */
function commandsInCondition(condition: string): string[] {
  const each = /^\s*\$(\w+)\s+in\s+(.*)$/su.exec(condition);
  if (each) {
    // PowerShell's `$f in 'a', 'b'` is bash's `for f in 'a' 'b'`.
    const list = each[2]!.trim().replace(/^@\((.*)\)$/su, "$1");
    const words = /^(?:(?:"[^",]*"|'[^',]*'|\d+)(?:\s*,\s*|$))+$/u.test(list);
    return words
      ? [`for ${each[1]} in ${list.replaceAll(",", " ")}`]
      : [`for ${each[1]}`, ...commandsInCondition(list)];
  }
  let rest = condition.trim();
  for (let inner = ""; inner !== rest;) {
    inner = rest;
    rest = rest.replace(/^(?:!|\(|-not\b)\s*/iu, "");
  }
  const comparesText = /^(?:"[^"]*"|'[^']*')\s+-\w+\s/u.test(rest);
  return /^[A-Za-z"'&./~\\]/u.test(rest) && !comparesText ? commandsIn(rest) : [];
}

/** `for f in a.ts b.ts`, with the variable and its values. */
const LOOP_HEADER = /^(?:for|select)\s+(\w+)(?:\s+in(?:\s+(.*))?)?$/su;

/** How many brackets and control words can wrap one command. */
const MAX_CONTROL_DEPTH = 24;

/**
 * The commands in a statement, without the loop, condition, function or group
 * around them: `do npm test` is `do`, then `npm test`. Only what `readStatements`
 * needs of the loop itself stays: its `for f in *.ts`, `do` and `done`.
 * A closing word keeps its redirect: `done > log.txt` is `: > log.txt`.
 */
function commandsIn(statement: string): string[] {
  const conditions: string[] = [];
  let rest = statement.trim();
  for (let depth = 0; depth < MAX_CONTROL_DEPTH; depth += 1) {
    const closed = /^(?:done|esac|fi|[)}])(?=$|[\s<>|&)}])\s*/u.exec(rest);
    if (closed) {
      rest = rest.slice(closed[0].length);
      if (closed[0].startsWith("done")) conditions.push("done");
      if (rest === "" || /^(?:\d?[<>]|[|&])/u.test(rest)) {
        return [...conditions, `: ${rest}`.trim()];
      }
      continue;
    }
    // `if (...) {` and `foreach (...) {` in PowerShell, `if (...)` in bash, and
    // `for f (...)` in zsh.
    const bracket =
      /^(?:(?:catch|elseif|for|foreach|if|switch|until|while)\s*|for\s+\w+\s*)(?=\()/iu.exec(rest);
    const bracketEnd = bracket ? parenEndAt(rest, bracket[0].length) : null;
    if (bracket && bracketEnd !== null) {
      const condition = rest.slice(bracket[0].length + 1, bracketEnd);
      const body = rest.slice(bracketEnd + 1).trim();
      const counts = /^for\b/iu.test(bracket[0]);
      if (counts || body === "" || body.startsWith("{")) {
        const looped = /^for\s+(\w+)/iu.exec(bracket[0])?.[1];
        if (looped) {
          conditions.push(`for ${looped} in ${condition}`);
        } else if (counts) {
          conditions.push(`((${condition}))`);
        } else if (!isArithmeticAt(rest, bracket[0].length)) {
          conditions.push(...commandsInCondition(condition));
        }
        rest = body;
        continue;
      }
    }
    if (LOOP_HEADER.test(rest)) return [...conditions, rest];
    if (/^case\s/u.test(rest)) return conditions;
    const opened =
      // `do`, `if !`, and `try {`
      /^(?:(?:do|elif|else|if|then|until|while|!)(?=$|[\s{])|(?:catch|finally|try)(?=\s*\{))\s*/iu.exec(
        rest,
      ) ??
      // `name() {`
      /^(?:function\s+[\w-]+(?:\s*\(\s*\))?|[\w-]+\s*\(\s*\))\s*(?=[{(]|$)/u.exec(rest) ??
      // `{ cmd` and `(cmd`, but not `((n + 1))` or PowerShell's `($a).Count`
      (isArithmeticAt(rest, 0) ? null : /^(?:\{(?=\s|$)|\((?!\$))\s*/u.exec(rest));
    if (!opened) break;
    if (opened[0] === "(" && /^[.[]/u.test(rest.slice((parenEndAt(rest, 0) ?? rest.length) + 1))) {
      return [...conditions, rest];
    }
    if (/^do\b/u.test(opened[0])) conditions.push("do");
    rest = rest.slice(opened[0].length);
  }
  return [...conditions, withoutGroupEnds(rest)];
}

/** `n="`, just before a `$(...)`, also in `local n="` and `a=1 n="`. */
const CAPTURE = /(?:^|\s)[A-Za-z_]\w*\+?="$/u;

/**
 * A statement and the ones it runs inside `$(...)`, which come first:
 * `n=$(wc -l < notes.txt)` is `wc -l < notes.txt`, then `n=…`.
 */
function withSubstitutedStatements(statement: string): string[] {
  const inner: string[] = [];
  let outer = "";
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < statement.length; index += 1) {
    const char = statement[index]!;
    // `n="$(...)"` captures what runs inside, quoted or not.
    if (
      statement.startsWith("$(", index) &&
      (quote === null || (quote === '"' && CAPTURE.test(outer.slice(-64))))
    ) {
      // A shortened command may never close it.
      const end = substitutionEndAt(statement, index) ?? statement.length;
      if (statement[index + 2] !== "(") {
        const body = statement.slice(index + 2, end);
        inner.push(...splitShellStatements(body).flatMap(withSubstitutedStatements));
      }
      const wholeWord = /(?:^|\s)$/u.test(outer) && /^(?:\s|$)/u.test(statement.slice(end + 1));
      outer += wholeWord ? '""' : "…";
      index = end;
      continue;
    }
    outer += char;
    if (quote) {
      if (char === "\\" && quote === '"') {
        outer += statement[index + 1] ?? "";
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    }
  }
  return [...inner, ...commandsIn(outer)];
}

// ---------------------------------------------------------------------------
// Variables: a label names the file, never `$f`
// ---------------------------------------------------------------------------

/** Stands for a value the command's text does not say, such as `$1`. */
export const UNKNOWN = "\uE000";

/** `text`, or null when it holds a value nobody can read off the command. */
function known(text: string | null | undefined): string | null {
  return text && !text.includes(UNKNOWN) ? text : null;
}

/** The names a search is for, without the ones that cannot be read. */
function knownQuery(query: string | undefined): string | null {
  return known(query) ?? known(query?.split("|").filter(known).join("|"));
}

const VARIABLE =
  /\$(?:\{([A-Za-z_]\w*)\}|\{[^}]*\}|(?:env|global|local|private|script):\w+|([A-Za-z_]\w*)|[\d@*#$?!])/iuy;

/** How much text variables can add to a statement, so that ones made of each
 *  other do not grow without end. */
const MAX_ADDED_LENGTH = 10_000;

/** What a variable holds, or undefined when the command does not say. */
type ValueOf = (name: string) => string | undefined;

/**
 * Puts values in place of the variables a shell would replace, and `UNKNOWN`
 * where `valueOf` has none. Text in single quotes stays: `'_chat.$id.tsx'` is
 * a file name.
 */
function withVariables(text: string, valueOf: ValueOf, powershell = false): string {
  if (!text.includes("$")) return text;
  let result = "";
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    // PowerShell's backslash only parts folders: `"C:\logs\$f"`.
    if (char === "\\" && quote !== "'" && !powershell) {
      result += char + (text[index + 1] ?? "");
      index += 1;
      continue;
    }
    if (quote ? char === quote : char === '"' || char === "'") {
      quote = quote ? null : (char as '"' | "'");
    } else if (char === "$" && quote !== "'") {
      // `$'a b'` is `'a b'`.
      if (quote === null && /^["']/u.test(text[index + 1] ?? "")) continue;
      if (text[index + 1] === "(") {
        const end = substitutionEndAt(text, index);
        result += UNKNOWN;
        if (end === null) break;
        index = end;
        continue;
      }
      VARIABLE.lastIndex = index;
      const variable = VARIABLE.exec(text);
      const name = variable?.[1] ?? variable?.[2];
      const value = name && valueOf(name);
      // `2>$null` and `$true` are PowerShell's own, and `echo $? > status` is
      // told apart by what it prints.
      const keeps =
        !value &&
        (/^(?:null|true|false)$/iu.test(name ?? "") ||
          /^echo\s.*\$[?!]$/su.test(text.slice(0, index + 2)));
      if (variable && !keeps) {
        // Outside quotes, these would read as a pipe or a redirect.
        const fits =
          value &&
          (quote !== null || !/[|<>]/u.test(value)) &&
          result.length + value.length < text.length + MAX_ADDED_LENGTH;
        result += fits ? value : UNKNOWN;
        index += variable[0].length - 1;
        continue;
      }
    }
    result += char;
  }
  return result;
}

/** A word's value without its quotes. One that is empty, that a command fills
 *  in, or that could not go back into a command as plain text is unknown. */
function plainValue(word: string, valueOf: ValueOf): string {
  const value = withVariables(word, valueOf)
    .replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/gsu, "$1$2")
    .replaceAll("…", UNKNOWN);
  return value === "" || /["'`\r\n]|\\$/u.test(value) ? UNKNOWN : value;
}

const ASSIGNED_WORD = /([A-Za-z_]\w*)(\+?=)((?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'])*)(?:\s+|$)/uy;

/** The `NAME=value` words at `start`, and where they end. */
export function assignedWords(statement: string, start = 0) {
  const words: { readonly name: string; readonly value: string; readonly adds: boolean }[] = [];
  let end = start;
  while (end < statement.length) {
    ASSIGNED_WORD.lastIndex = end;
    const word = ASSIGNED_WORD.exec(statement);
    if (!word) break;
    words.push({ name: word[1]!, value: word[3]!, adds: word[2] === "+=" });
    end += word[0].length;
  }
  return { words, end };
}

/** A PowerShell statement: `$run = ...`, or a cmdlet such as `Remove-Item`. */
const POWERSHELL = /^(?:\$[\w:.]+\s*[-+]?=|[A-Z][a-z]+-[A-Z][A-Za-z]+(?:\s|$))/u;

/**
 * What each variable holds after `T=/tmp/run`, or PowerShell's `$t = 'run'`,
 * and which ones each statement sets. One that changes on the way is unknown
 * all along, since a branch or a loop can decide which value it has.
 */
function readVariables(statements: ReadonlyArray<string>): {
  readonly values: ReadonlyMap<string, string>;
  readonly setBy: ReadonlyArray<ReadonlyArray<string>>;
} {
  const values = new Map<string, string>();
  const valueOf: ValueOf = (name) => values.get(name);
  const set = (name: string, value: string) => {
    values.set(name, (values.get(name) ?? value) === value ? value : UNKNOWN);
    return name;
  };
  const setBy = statements.map((statement) => {
    const powershell = /^\$(\w+)\s*=\s*(.+)$/su.exec(statement);
    if (powershell) {
      const value = powershell[2]!.trim();
      const isText = /^(?:"[^"]*"|'[^']*')$/u.test(value);
      return [set(powershell[1]!, isText ? plainValue(value, valueOf) : UNKNOWN)];
    }
    // `((i++))`, `$i += 1`, `read -r f`, and `printf -v f b.log`
    const changed = /^(?:\(\(|let\s|\$)/u.test(statement)
      ? /([A-Za-z_]\w*)\s*(?:\+\+|--|[-+*/%]?=(?!=))/gu
      : /^(?:getopts|mapfile|read|readarray|unset)\s|^printf\s+-v\s/u.test(statement)
        ? /\b([A-Za-z_]\w*)/gu
        : null;
    if (changed) return [...statement.matchAll(changed)].map((match) => set(match[1]!, UNKNOWN));
    const declares = /^(?:declare|export|local|readonly|typeset)\s+(?:-\S+\s+)*/u.exec(statement);
    const { words, end } = assignedWords(statement, declares?.[0].length);
    // `CI=1 npm test` sets it for that command only.
    if (end < statement.length) return [];
    return words.map(({ name, value, adds }) =>
      set(name, adds ? UNKNOWN : plainValue(value, valueOf)),
    );
  });
  return { values, setBy };
}

/** How many values a loop can go through and still be read one by one. */
const MAX_READINGS = 60;

function loopValues(list: string, valueOf: ValueOf): string[] {
  const words = withVariables(list, valueOf).match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/gu) ?? [];
  const values = words.map((word) => plainValue(word, () => undefined));
  const readable = values.every((value) => known(pathBasename(value)) && !/[{}]/u.test(value));
  return values.length > 0 && values.length <= MAX_READINGS && readable ? values : [UNKNOWN];
}

/** A statement with its variables filled in, once for each value a loop gives. */
interface ReadStatement {
  readonly statement: string;
  readonly readings: ReadonlyArray<string>;
  /** Whether a loop's names hold spaces, so words do not part them. */
  readonly spaced: boolean;
}

function readStatements(statements: ReadonlyArray<string>): ReadStatement[] {
  const { values, setBy } = readVariables(statements);
  const powershell = statements.some((statement) => POWERSHELL.test(statement));
  const held = new Set<string>();
  const loops = new Map<string, string[]>();
  const valueOf: ValueOf = (name) => (held.has(name) ? values.get(name) : undefined);
  // The loops the text is inside, by their variable.
  const open: (string | null)[] = [];
  let next: string | null = null;

  return statements.flatMap((statement, index) => {
    const header = LOOP_HEADER.exec(statement);
    if (header) {
      next = header[1]!;
      loops.set(next, values.has(next) ? [UNKNOWN] : loopValues(header[2] ?? "", valueOf));
      return [];
    }
    if (statement === "do") {
      open.push(next);
      next = null;
      return [];
    }
    if (statement === "done") {
      // A `break` can leave any of the values behind.
      const ended = open.pop();
      if (ended) loops.set(ended, [UNKNOWN]);
      return [];
    }
    for (const name of setBy[index]!) held.add(name);

    // `$run = gh run view $id` runs a command, and `$copy = $name` does not.
    const assigned = /^\$[\w:.]+\s*=\s*/u.exec(statement)?.[0] ?? "";
    if (assigned && !/^[A-Za-z]/u.test(statement.slice(assigned.length))) return [];
    // PowerShell prints a `$name` that comes first, where bash runs it.
    const printed = powershell && !assigned ? (/^\$\w+/u.exec(statement)?.[0] ?? "") : "";
    const body = statement.slice(assigned.length + printed.length);
    const looped = new Set<string>();
    withVariables(
      body,
      (name) => {
        if (loops.has(name)) looped.add(name);
        return undefined;
      },
      powershell,
    );
    let choices: ReadonlyMap<string, string>[] = [new Map()];
    for (const name of looped) {
      const each = loops.get(name)!;
      choices =
        choices.length * each.length > MAX_READINGS
          ? choices.map((choice) => new Map([...choice, [name, UNKNOWN]]))
          : choices.flatMap((choice) => each.map((value) => new Map([...choice, [name, value]])));
    }
    const start = assigned + (printed && UNKNOWN);
    return [
      {
        statement,
        readings: choices.map(
          (choice) =>
            start + withVariables(body, (name) => choice.get(name) ?? valueOf(name), powershell),
        ),
        spaced: choices.some((choice) => [...choice.values()].some((value) => value.includes(" "))),
      },
    ];
  });
}

/** The commands a statement pipes into each other. */
function pipelineStages(statement: string): string[] {
  const stages: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < statement.length; index += 1) {
    const char = statement[index]!;
    if (quote) {
      if (char === "\\" && quote === '"') index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    // `echo a \| b` prints the bar.
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === "|") {
      stages.push(statement.slice(start, index).trim());
      start = index + (statement[index + 1] === "&" ? 2 : 1);
    }
  }
  return [...stages, statement.slice(start).trim()];
}

export function tokenizeShell(stage: string): string[] {
  const words = stage.match(/(?:"(?:[^"\\]|\\.)*"|'[^']*'|\\\S|[^\s"'])+|["']\S*/gu) ?? [];
  return words.map((word) => word.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/gsu, "$1$2"));
}

/** The text with everything in quotes blanked out, at the same length. */
function maskQuoted(text: string): string {
  return text.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/gu, (quoted) => "_".repeat(quoted.length));
}

/** The file `> file` or `>> file` writes, but not the harmless `2>&1`,
 *  `2>/dev/null`, `>$null`. */
function redirectTarget(stage: string): string | null {
  const masked = maskQuoted(stage);
  for (const match of masked.matchAll(/(\d?)>{1,2}\s*([^\s&|;]+)/gu)) {
    const end = match.index + match[0].length;
    const target = stage.slice(end - match[2]!.length, end).replace(/["']/gu, "");
    if (/^(?:&\d|\/dev\/null|\$null|nul)$/iu.test(target)) {
      continue;
    }
    return target;
  }
  return null;
}

export function commandName(token: string): string {
  return pathBasename(token.replace(/^&\s*/u, ""))
    .replace(/\.(?:exe|cmd|bat|ps1)$/iu, "")
    .toLowerCase();
}

const NEUTRAL_COMMANDS: ReadonlySet<string> = new Set([
  ":",
  "basename",
  "break",
  "cd",
  "chcp",
  "clear",
  "cls",
  "continue",
  "declare",
  "dirname",
  "echo",
  "exit",
  "export",
  "false",
  "local",
  "pop-location",
  "popd",
  "printf",
  "push-location",
  "pushd",
  "read",
  "readonly",
  "return",
  "seq",
  "set",
  "set-location",
  "setlocal",
  "setopt",
  "shift",
  "shopt",
  "sl",
  "sleep",
  "source",
  "start-sleep",
  "test",
  "true",
  "typeset",
  "umask",
  "unset",
  "wait",
  "write-host",
  "write-output",
]);

/** `uv run pytest` is `pytest`, with the project's own packages. */
export const PYTHON_RUNNERS: ReadonlySet<string> = new Set(["poetry", "uv"]);

export const WRAPPER_COMMANDS: ReadonlySet<string> = new Set([
  "command",
  "env",
  "exec",
  "nice",
  "nohup",
  "sudo",
  "time",
]);

const READ_COMMANDS: ReadonlySet<string> = new Set([
  "awk",
  "bat",
  "cat",
  "gc",
  "get-content",
  "head",
  "jq",
  "less",
  "more",
  "nl",
  "sed",
  "tail",
  "type",
  "wc",
]);

const SEARCH_COMMANDS: ReadonlySet<string> = new Set([
  "ack",
  "ag",
  "egrep",
  "fgrep",
  "findstr",
  "grep",
  "rg",
  "select-string",
  "sls",
]);

const LIST_COMMANDS: ReadonlySet<string> = new Set([
  "dir",
  "fd",
  "find",
  "gci",
  "get-childitem",
  "ls",
  "tree",
]);

/** These only say something about the files they are given. */
const DETAIL_COMMANDS: ReadonlySet<string> = new Set([
  "cksum",
  "file",
  "md5",
  "md5sum",
  "sha1sum",
  "sha256sum",
  "shasum",
  "stat",
]);

const ENV_COMMANDS: ReadonlySet<string> = new Set([
  "date",
  "df",
  "du",
  "get-ciminstance",
  "get-command",
  "get-counter",
  "get-wmiobject",
  "get-date",
  "get-item",
  "get-itemproperty",
  "get-location",
  "get-netconnectionprofile",
  "get-nettcpconnection",
  "get-process",
  "get-service",
  "hostname",
  "lsof",
  "netstat",
  "nvidia-smi",
  "ps",
  "printenv",
  "pwd",
  "resolve-path",
  "systeminfo",
  "tasklist",
  "test-netconnection",
  "test-path",
  "uname",
  "whereis",
  "where",
  "which",
  "whoami",
]);

export const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(["npm", "pnpm", "yarn", "bun"]);

const SCRIPT_RUNNERS: Readonly<Record<string, string>> = {
  bash: "a shell script",
  bun: "a script",
  deno: "a script",
  node: "a Node script",
  perl: "a Perl script",
  php: "a PHP script",
  powershell: "a PowerShell script",
  pwsh: "a PowerShell script",
  py: "a Python script",
  python: "a Python script",
  python3: "a Python script",
  ruby: "a Ruby script",
  sh: "a shell script",
  "ts-node": "a script",
  tsx: "a script",
  zsh: "a shell script",
};

const SCRIPT_FILE_PATTERN = /\.(?:[cm]?js|[cm]?ts|tsx|py|rb|pl|php|ps1|sh|bash)$/iu;

/** Flags whose value is the next token, per tool, so it is not read as a
 *  subcommand, script name, or search pattern. */
export const FLAGS_WITH_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
  pnpm: new Set(["--filter", "-F", "-C", "--dir", "--workspace", "--reporter"]),
  npm: new Set(["-w", "--workspace", "--prefix", "-C"]),
  yarn: new Set(["--cwd"]),
  bun: new Set(["--cwd", "--filter"]),
  vp: new Set(["--filter", "-F", "-C", "--dir"]),
  uv: new Set([
    "--directory",
    "--env-file",
    "--extra",
    "--group",
    "--package",
    "--project",
    "-p",
    "--python",
    "--with",
  ]),
  rg: new Set([
    "-g",
    "--glob",
    "-t",
    "--type",
    "-T",
    "--type-not",
    "-m",
    "--max-count",
    "-A",
    "-B",
    "-C",
    "--context",
    "-M",
    "--max-columns",
    "-j",
    "--threads",
    "--sort",
    "--sortr",
    "--iglob",
    "-E",
    "--encoding",
  ]),
  grep: new Set(["-m", "--max-count", "-A", "-B", "-C", "--include", "--exclude"]),
  git: new Set(["-C", "-c", "--git-dir", "--work-tree"]),
  gh: new Set(["-R", "--repo", "--json", "-q", "--jq", "-t", "--template", "-L", "--limit"]),
  env: new Set(["-u", "--unset", "-C", "--chdir"]),
  exec: new Set(["-a"]),
  nice: new Set(["-n", "--adjustment"]),
  sudo: new Set(["-u", "--user", "-g", "--group", "-D", "--chdir", "-p", "--prompt"]),
  timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
  xargs: new Set([
    "-a",
    "--arg-file",
    "-d",
    "--delimiter",
    "-E",
    "-I",
    "-J",
    "-L",
    "-n",
    "--max-args",
    "-P",
    "--max-procs",
    "-R",
    "-S",
    "-s",
    "--max-chars",
  ]),
};

function positionalArgs(tool: string, args: ReadonlyArray<string>): string[] {
  const withValues = FLAGS_WITH_VALUES[tool];
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("-") && arg.length > 1) {
      if (withValues?.has(arg)) {
        index += 1;
      }
      continue;
    }
    positional.push(arg);
  }
  return positional;
}

/** What a wrapper runs, after its own flags and `NAME=value` words:
 *  `npm test` in `env -u HOME CI=1 npm test`. */
export function wrappedCommand(
  wrapper: string,
  args: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const withValues = FLAGS_WITH_VALUES[wrapper];
  // The next word is the value in `-n 1` and `-0n 1`, but not in `-n1`.
  const takesNext = (flag: string) => {
    if (withValues?.has(flag)) return true;
    const letters = /^-(\w+)$/u.exec(flag)?.[1] ?? "";
    const valued = [...letters].findIndex((letter) => withValues?.has(`-${letter}`));
    return valued > 0 && valued === letters.length - 1;
  };
  let start = 0;
  while (start < args.length && /^(?:-|[A-Za-z_]\w*=)/u.test(args[start]!)) {
    start += takesNext(args[start]!) ? 2 : 1;
  }
  return args.slice(start);
}

/** The words of a command, without `< list.txt` and `2>/dev/null`. */
function withoutRedirects(args: ReadonlyArray<string>): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    // Quotes are gone by now, so `<Button` can be what a search is for.
    const redirect = /^(?:\d?|&)(?:>{1,2}|<)(&\d|[\w.~/-]*[./][\w.~/-]*)?$/u.exec(args[index]!);
    if (!redirect) {
      kept.push(args[index]!);
    } else if (!redirect[1]) {
      index += 1;
      // `< <(find src -name a.ts)` goes on for several words.
      if (/^[<>]\(/u.test(args[index] ?? "")) break;
    }
  }
  return kept;
}

/** What `xargs` runs, with `UNKNOWN` for the words it reads from its input. */
function xargsCommand(words: ReadonlyArray<string>): ReadonlyArray<string> {
  const args = withoutRedirects(words);
  const command = wrappedCommand("xargs", args);
  if (command.length === 0) return [];
  // `-I{}`, `-I %` and `-i` say which words to replace. Without one, they go last.
  let slot: string | undefined;
  const flags = args.slice(0, args.length - command.length);
  for (const [index, flag] of flags.entries()) {
    const replaces = /^(?:-\w*?([IJi])|--replace=?)(.*)$/su.exec(flag);
    if (replaces) slot = replaces[2] || (/[IJ]/u.test(replaces[1] ?? "") ? flags[index + 1] : "{}");
  }
  return slot ? command.map((arg) => arg.replaceAll(slot, UNKNOWN)) : [...command, UNKNOWN];
}

function flagValue(args: ReadonlyArray<string>, ...names: string[]): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    for (const name of names) {
      if (arg.toLowerCase() === name.toLowerCase()) {
        return args[index + 1] ?? null;
      }
      if (arg.toLowerCase().startsWith(`${name.toLowerCase()}=`)) {
        return arg.slice(name.length + 1);
      }
    }
  }
  return null;
}

function hasFlag(args: ReadonlyArray<string>, ...names: string[]): boolean {
  return args.some((arg) => names.some((name) => arg.toLowerCase() === name.toLowerCase()));
}

function firstPathArg(args: ReadonlyArray<string>): string | null {
  const explicit = flagValue(args, "-Path", "-LiteralPath", "-FilePath");
  if (explicit) {
    return explicit;
  }
  for (const arg of args) {
    if (!arg.startsWith("-") && looksLikePath(arg)) {
      return arg;
    }
  }
  return null;
}

/** The file a read or list names: a path-looking argument, else the last
 *  plain one (`head -n 50 README`). */
function namedTarget(args: ReadonlyArray<string>): string | null {
  const plain = args.filter((arg) => !arg.startsWith("-") && !/^\d+$/u.test(arg));
  const target = firstPathArg(args) ?? plain.at(-1) ?? null;
  return target && known(pathBasename(target)) ? target : null;
}

function targetName(args: ReadonlyArray<string>, fallback: string): string {
  const first = args.find((arg) => !arg.startsWith("-"));
  // `cp $from notes.md` copies the first one, whatever it is called.
  const path = first?.includes(UNKNOWN) ? first : (firstPathArg(args) ?? first);
  return truncate(known(path && pathBasename(path)) ?? fallback, 48);
}

const CHECK_WORDS: Readonly<Record<CheckKind, string>> = {
  test: "tests",
  typecheck: "typecheck",
  lint: "lint",
  format: "format",
  build: "build",
  check: "checks",
};

function checkForScript(script: string): CheckKind | null {
  const name = script.toLowerCase();
  const base = name.includes("#") ? name.slice(name.lastIndexOf("#") + 1) : name;
  const head = base.split(":")[0] ?? base;
  if (["test", "tests", "unit", "vitest", "jest"].includes(head)) return "test";
  if (["typecheck", "type-check", "check-types", "tsc", "types"].includes(head)) {
    return "typecheck";
  }
  if (["lint", "lint-check", "eslint", "oxlint"].includes(head)) return "lint";
  if (head === "fmt" || head === "format" || head === "prettier") return "format";
  if (head === "build") return "build";
  if (["check", "ci", "validate", "verify"].includes(head)) return "check";
  return null;
}

function checkForTool(name: string, args: ReadonlyArray<string>): CheckKind | null {
  const sub = args.find((arg) => !arg.startsWith("-"))?.toLowerCase() ?? "";
  switch (name) {
    case "vitest":
    case "jest":
    case "mocha":
    case "ava":
    case "pytest":
      return "test";
    case "playwright":
      return sub === "test" ? "test" : null;
    case "tsc":
      return hasFlag(args, "-b", "--build") ? "build" : "typecheck";
    case "vue-tsc":
    case "svelte-check":
    case "mypy":
    case "pyright":
      return "typecheck";
    case "eslint":
    case "oxlint":
    case "stylelint":
    case "golangci-lint":
    case "rubocop":
    case "ruff":
      return name === "ruff" && sub === "format" ? "format" : "lint";
    case "prettier":
    case "oxfmt":
    case "black":
    case "gofmt":
    case "rustfmt":
      return "format";
    case "biome":
      return sub === "format" ? "format" : sub === "lint" || sub === "check" ? "lint" : null;
    case "cargo":
      return sub === "test"
        ? "test"
        : sub === "check"
          ? "typecheck"
          : sub === "clippy"
            ? "lint"
            : sub === "build"
              ? "build"
              : sub === "fmt"
                ? "format"
                : null;
    case "go":
      return sub === "test" ? "test" : sub === "build" ? "build" : sub === "vet" ? "lint" : null;
    case "dotnet":
      return sub === "test"
        ? "test"
        : sub === "build"
          ? "build"
          : sub === "format"
            ? "format"
            : null;
    case "make":
    case "just":
    case "turbo":
    case "nx":
      return checkForScript(positionalArgs(name, args).find((arg) => arg !== "run") ?? "");
    default:
      return null;
  }
}

/** Package-manager and task-runner invocations, down to the script or tool
 *  they actually run. */
function unwrapRunner(
  name: string,
  args: ReadonlyArray<string>,
): { readonly name: string; readonly args: ReadonlyArray<string> } | { readonly script: string } {
  if (name === "npx" || name === "bunx") {
    const [tool, ...rest] = args.filter((arg, index) => index > 0 || !arg.startsWith("-"));
    return tool ? { name: commandName(tool), args: rest } : { script: "" };
  }
  const positional = positionalArgs(name, args);
  const [first, second] = positional;
  if (!first) {
    return { script: "" };
  }
  if (first === "exec" || first === "dlx" || (name === "vp" && first === "exec")) {
    const index = args.indexOf(first);
    const rest = args
      .slice(index + 1)
      .filter((arg, position) => position > 0 || !arg.startsWith("-"));
    const [tool, ...toolArgs] = rest;
    return tool ? { name: commandName(tool), args: toolArgs } : { script: "" };
  }
  if (first === "run" || first === "run-script") {
    return { script: second ?? "" };
  }
  return { script: first };
}

/** Whether a script rewrites files: `fmt` does, `fmt:check` does not. */
function formatsFiles(check: CheckKind, script: string, args: ReadonlyArray<string>): boolean {
  return check === "format" && !/check/iu.test(script) && !hasFlag(args, "--check");
}

function packageManagerIntent(name: string, args: ReadonlyArray<string>): ShellIntent | null {
  const unwrapped = unwrapRunner(name, args);
  if ("name" in unwrapped) {
    return classifyTokens(unwrapped.name, unwrapped.args);
  }
  const script = unwrapped.script;
  const lower = script.toLowerCase();
  // `npm ci` installs, while `npm run ci` is the project's own check.
  const installs = name !== "yarn" && name !== "vp" && !args.includes("run") && lower === "ci";
  const check = installs ? null : checkForScript(lower);
  if (check) {
    return { kind: "check", check, writes: formatsFiles(check, lower, args) };
  }
  if (["install", "i", "ci", ""].includes(lower)) {
    return {
      kind: "change",
      phrase: phrase("Installed dependencies", "Installing dependencies"),
      weight: 2,
    };
  }
  const packages = positionalArgs(name, args).slice(1).filter(known);
  const named = packages.length > 0 ? joinWords(packages.slice(0, 2)) : "packages";
  if (["add", "install"].includes(lower)) {
    return { kind: "change", phrase: phrase(`Added ${named}`, `Adding ${named}`), weight: 2 };
  }
  if (["remove", "rm", "uninstall", "un"].includes(lower)) {
    return { kind: "change", phrase: phrase(`Removed ${named}`, `Removing ${named}`), weight: 2 };
  }
  if (["update", "up", "upgrade"].includes(lower)) {
    return {
      kind: "change",
      phrase: phrase("Updated dependencies", "Updating dependencies"),
      weight: 2,
    };
  }
  if (["dev", "start", "serve", "preview"].includes(lower)) {
    return {
      kind: "change",
      phrase: phrase("Started the dev server", "Starting the dev server"),
      weight: 2,
    };
  }
  if (["-v", "--version", "why", "list", "ls", "outdated", "view", "info"].includes(lower)) {
    return { kind: "env" };
  }
  const shown = truncate(known(script) ?? "a script", 40);
  return { kind: "change", phrase: phrase(`Ran ${shown}`, `Running ${shown}`), weight: 1 };
}

function vpIntent(args: ReadonlyArray<string>): ShellIntent | null {
  const positional = positionalArgs("vp", args);
  const [first, second] = positional;
  if (first === "exec") {
    return packageManagerIntent("pnpm", args);
  }
  const script = first === "run" ? (second ?? "") : (first ?? "");
  const check = checkForScript(script);
  if (check) {
    return { kind: "check", check, writes: formatsFiles(check, script, args) };
  }
  const shown = truncate(known(script) ?? "vp", 40);
  return { kind: "change", phrase: phrase(`Ran ${shown}`, `Running ${shown}`), weight: 1 };
}

function commitMessage(args: ReadonlyArray<string>): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-m" || arg === "--message" || /^-[a-z]*m$/u.test(arg)) {
      const message = args[index + 1];
      const subject = known(message?.split(/\r?\n/u)[0]);
      return subject && truncate(subject, 60);
    }
    if (arg.startsWith("--message=")) {
      const subject = known(arg.slice("--message=".length));
      return subject && truncate(subject, 60);
    }
  }
  return null;
}

function gitIntent(args: ReadonlyArray<string>): ShellIntent {
  const positional = positionalArgs("git", args);
  const sub = positional[0]?.toLowerCase() ?? "";
  const rest = positional.slice(1);
  const subArgs = args.slice(args.indexOf(positional[0] ?? "") + 1);
  const target = known(rest[0]) && truncate(rest[0]!, 40);
  // A path can end in a known name under a folder nobody can read.
  const file = known(rest[0] && pathBasename(rest[0]));
  const look = (past: string, live: string): ShellIntent => ({
    kind: "git",
    phrase: phrase(past, live),
  });
  const change = (past: string, live: string, weight: number): ShellIntent => ({
    kind: "change",
    phrase: phrase(past, live),
    weight,
  });
  switch (sub) {
    case "status":
      return look("Checked git status", "Checking git status");
    case "log":
    case "shortlog":
    case "reflog":
    case "rev-list":
    case "whatchanged":
      return look("Checked git history", "Checking git history");
    case "diff":
      return look("Checked the diff", "Checking the diff");
    case "show":
      return look("Looked at a commit", "Looking at a commit");
    case "blame":
      return look(
        `Checked who changed ${file ?? "a file"}`,
        `Checking who changed ${file ?? "a file"}`,
      );
    case "grep":
      return { kind: "search", query: knownQuery(rest[0]) };
    case "rev-parse":
    case "ls-files":
    case "ls-tree":
    case "describe":
    case "merge-base":
    case "cat-file":
    case "name-rev":
    case "for-each-ref":
    case "check-ignore":
    case "count-objects":
    case "--version":
      return look("Checked git", "Checking git");
    case "branch":
      if (hasFlag(subArgs, "-d", "-D", "--delete")) {
        return change(
          `Deleted ${target ? `branch ${target}` : "a branch"}`,
          "Deleting a branch",
          3,
        );
      }
      if (hasFlag(subArgs, "-m", "-M", "--move")) {
        return change("Renamed a branch", "Renaming a branch", 2);
      }
      return rest.length > 0 && !hasFlag(subArgs, "--list", "-l", "--contains", "--merged")
        ? change(
            `Created ${target ? `branch ${target}` : "a branch"}`,
            `Creating ${target ? `branch ${target}` : "a branch"}`,
            2,
          )
        : look("Checked branches", "Checking branches");
    case "remote":
      return rest.length === 0 || rest[0] === "get-url" || rest[0] === "show"
        ? look("Checked git remotes", "Checking git remotes")
        : change("Changed git remotes", "Changing git remotes", 2);
    case "stash": {
      const action = rest[0]?.toLowerCase() ?? "push";
      if (action === "list" || action === "show") {
        return look("Checked stashed changes", "Checking stashed changes");
      }
      if (action === "pop" || action === "apply") {
        return change("Restored stashed changes", "Restoring stashed changes", 2);
      }
      if (action === "drop" || action === "clear") {
        return change("Dropped stashed changes", "Dropping stashed changes", 2);
      }
      return change("Stashed changes", "Stashing changes", 2);
    }
    case "tag":
      return rest.length === 0 || hasFlag(subArgs, "-l", "--list")
        ? look("Checked tags", "Checking tags")
        : change(`Tagged ${target ?? "a commit"}`, `Tagging ${target ?? "a commit"}`, 2);
    case "worktree":
      return rest[0] === "list"
        ? look("Checked worktrees", "Checking worktrees")
        : rest[0] === "add"
          ? change("Created a worktree", "Creating a worktree", 2)
          : rest[0] === "remove"
            ? change("Removed a worktree", "Removing a worktree", 2)
            : change("Changed worktrees", "Changing worktrees", 2);
    case "config":
      return hasFlag(subArgs, "--get", "--list", "-l", "--get-all") || rest.length <= 1
        ? look("Checked git settings", "Checking git settings")
        : change("Changed git settings", "Changing git settings", 1);
    case "add":
      return change("Staged changes", "Staging changes", 1);
    case "commit": {
      const message = commitMessage(subArgs);
      return message
        ? change(`Committed "${message}"`, "Committing", 3)
        : change("Committed changes", "Committing", 3);
    }
    case "push": {
      const branch = rest[1] === "HEAD" ? null : known(rest[1]) && truncate(rest[1]!, 40);
      return change(branch ? `Pushed ${branch}` : "Pushed changes", "Pushing", 4);
    }
    case "pull":
      return change("Pulled changes", "Pulling changes", 2);
    case "fetch":
      // Only remote-tracking refs move; nothing the reader works with changes.
      return look("Fetched from the remote", "Fetching from the remote");
    case "checkout":
    case "switch": {
      const created = flagValue(subArgs, "-b", "-B", "-c", "-C");
      if (created) {
        const branch = known(created) ? `branch ${truncate(created, 40)}` : "a branch";
        return change(`Created ${branch}`, "Creating a branch", 2);
      }
      if (subArgs.includes("--") || (file && /\.[A-Za-z0-9]{1,8}$/u.test(file))) {
        const path = subArgs.includes("--") ? subArgs[subArgs.indexOf("--") + 1] : rest[0];
        const restored = known(path && pathBasename(path)) ?? "files";
        return change(`Restored ${restored}`, `Restoring ${restored}`, 2);
      }
      return change(`Switched to ${target ?? "a branch"}`, "Switching branches", 2);
    }
    case "restore":
      return change(`Restored ${file ?? "files"}`, `Restoring ${file ?? "files"}`, 2);
    case "merge":
      return hasFlag(subArgs, "--abort")
        ? change("Stopped the merge", "Stopping the merge", 2)
        : change(`Merged ${target ?? "a branch"}`, "Merging", 3);
    case "rebase":
      return hasFlag(subArgs, "--abort")
        ? change("Stopped the rebase", "Stopping the rebase", 2)
        : hasFlag(subArgs, "--continue")
          ? change("Continued the rebase", "Continuing the rebase", 2)
          : change(`Rebased onto ${target ?? "a branch"}`, "Rebasing", 3);
    case "reset":
      return hasFlag(subArgs, "--hard")
        ? change(`Reset to ${target ?? (rest[0] ? "a commit" : "HEAD")}`, "Resetting", 4)
        : change("Unstaged changes", "Unstaging changes", 1);
    case "cherry-pick":
      return change(`Cherry-picked ${target ?? "a commit"}`, "Cherry-picking", 3);
    case "revert":
      return change(`Reverted ${target ?? "a commit"}`, "Reverting", 3);
    case "rm":
      return change(`Removed ${file ?? "files"} from git`, "Removing files from git", 2);
    case "mv":
      return change("Moved files in git", "Moving files in git", 2);
    case "clean":
      return change("Removed untracked files", "Removing untracked files", 3);
    case "clone":
      return change(`Cloned ${file?.replace(/\.git$/u, "") ?? "a repo"}`, "Cloning", 2);
    case "init":
      return change("Created a git repo", "Creating a git repo", 2);
    case "apply":
    case "am":
      return change("Applied a patch", "Applying a patch", 2);
    default: {
      const shown = truncate(known(sub) ?? "command", 24);
      return change(`Ran git ${shown}`, `Running git ${shown}`, 1);
    }
  }
}

function githubIntent(args: ReadonlyArray<string>): ShellIntent {
  const positional = positionalArgs("gh", args);
  const group = positional[0]?.toLowerCase() ?? "";
  const action = positional[1]?.toLowerCase() ?? "";
  const number = positional
    .slice(2)
    .find((arg) => /^#?\d+$/u.test(arg))
    ?.replace(/^#/u, "");
  const pr = number ? `PR #${number}` : "a pull request";
  const issue = number ? `issue #${number}` : "an issue";
  const look = (past: string, live: string): ShellIntent => ({
    kind: "github",
    phrase: phrase(past, live),
  });
  const change = (past: string, live: string, weight: number): ShellIntent => ({
    kind: "change",
    phrase: phrase(past, live),
    weight,
  });
  if (group === "pr") {
    switch (action) {
      case "view":
        return look(`Looked up ${pr}`, `Looking up ${pr}`);
      case "list":
        return look("Listed pull requests", "Listing pull requests");
      case "status":
        return look("Checked pull request status", "Checking pull request status");
      case "checks":
        return look(`Checked CI for ${pr}`, `Checking CI for ${pr}`);
      case "diff":
        return look(`Read the diff of ${pr}`, `Reading the diff of ${pr}`);
      case "create":
        return change("Opened a pull request", "Opening a pull request", 5);
      case "merge":
        return change(`Merged ${pr}`, `Merging ${pr}`, 5);
      case "close":
        return change(`Closed ${pr}`, `Closing ${pr}`, 4);
      case "reopen":
        return change(`Reopened ${pr}`, `Reopening ${pr}`, 4);
      case "comment":
        return change(`Commented on ${pr}`, `Commenting on ${pr}`, 3);
      case "review":
        return change(`Reviewed ${pr}`, `Reviewing ${pr}`, 3);
      case "edit":
        return change(`Edited ${pr}`, `Editing ${pr}`, 3);
      case "ready":
        return change(`Marked ${pr} ready for review`, `Marking ${pr} ready`, 3);
      case "checkout":
        return change(`Checked out ${pr}`, `Checking out ${pr}`, 2);
    }
  }
  if (group === "issue") {
    switch (action) {
      case "view":
        return look(`Looked up ${issue}`, `Looking up ${issue}`);
      case "list":
        return look("Listed issues", "Listing issues");
      case "create":
        return change("Opened an issue", "Opening an issue", 4);
      case "comment":
        return change(`Commented on ${issue}`, `Commenting on ${issue}`, 3);
      case "close":
        return change(`Closed ${issue}`, `Closing ${issue}`, 3);
      case "edit":
        return change(`Edited ${issue}`, `Editing ${issue}`, 3);
    }
  }
  if (group === "run") {
    const run = known(positional[2]) ? `CI run ${truncate(positional[2]!, 16)}` : "a CI run";
    switch (action) {
      case "view":
        return look(`Checked ${run}`, `Checking ${run}`);
      case "list":
        return look("Listed CI runs", "Listing CI runs");
      case "watch":
        return look(`Watched ${run}`, `Watching ${run}`);
      case "rerun":
        return change(`Reran ${run}`, `Rerunning ${run}`, 3);
      case "cancel":
        return change(`Cancelled ${run}`, `Cancelling ${run}`, 3);
    }
  }
  if (group === "api") {
    if (action === "graphql") {
      // GraphQL sends reads as fields too, so only the query says which it is.
      const start = args.findIndex((arg) => arg.startsWith("query="));
      const query =
        start < 0
          ? ""
          : args
              .slice(start)
              .join(" ")
              .replace(/^query=["']*/u, "");
      if (/\bmutation\b/u.test(query)) {
        return change("Changed something through the GitHub API", "Calling the GitHub API", 3);
      }
      return /^\s*(?:\{|(?:query|fragment)\b)/u.test(query)
        ? look("Called the GitHub API", "Calling the GitHub API")
        : change("Called the GitHub API", "Calling the GitHub API", 3);
    }
    const method = flagValue(args, "-X", "--method")?.toUpperCase() ?? "GET";
    const sendsFields = hasFlag(args, "-f", "-F", "--field", "--raw-field", "--input");
    return method === "GET" && !sendsFields
      ? look("Called the GitHub API", "Calling the GitHub API")
      : change("Changed something through the GitHub API", "Calling the GitHub API", 3);
  }
  if (group === "search") {
    return look("Searched GitHub", "Searching GitHub");
  }
  if (group === "auth" && action === "status") {
    return look("Checked GitHub sign-in", "Checking GitHub sign-in");
  }
  if (["view", "list", "status"].includes(action)) {
    return look("Checked GitHub", "Checking GitHub");
  }
  if (group === "workflow" && action === "run") {
    return change("Started a workflow", "Starting a workflow", 3);
  }
  if (group === "release" && action === "create") {
    return change("Published a release", "Publishing a release", 4);
  }
  const shown = truncate([group, action].filter(known).join(" ") || "command", 30);
  return change(`Ran gh ${shown}`, `Running gh ${shown}`, 2);
}

function requestIntent(name: string, args: ReadonlyArray<string>): ShellIntent {
  const url = args.find((arg) => /^https?:\/\//iu.test(arg)) ?? flagValue(args, "-Uri");
  const host = url ? urlLabel(url.split(UNKNOWN)[0]!) : null;
  const method =
    flagValue(args, "-X", "--request", "-Method")?.toUpperCase() ??
    (hasFlag(args, "-d", "--data", "--data-raw", "--data-binary", "-F", "--form", "-T", "-Body")
      ? "POST"
      : "GET");
  if (method === "GET" || method === "HEAD") {
    return { kind: "fetch", host };
  }
  const where = host ?? "a server";
  return {
    kind: "change",
    phrase: phrase(`Sent a request to ${where}`, `Sending a request to ${where}`),
    weight: 2,
  };
}

function scriptIntent(name: string, args: ReadonlyArray<string>): ShellIntent | null {
  const lowerArgs = new Set(args.map((arg) => arg.toLowerCase()));
  if (lowerArgs.has("-v") || lowerArgs.has("--version") || lowerArgs.has("-version")) {
    return { kind: "env" };
  }
  if (name.startsWith("python") || name === "py") {
    const module = flagValue(args, "-m");
    if (module) {
      const check = checkForTool(module.toLowerCase(), args.slice(args.indexOf(module) + 1));
      if (check) {
        return { kind: "check", check, writes: false };
      }
      const shown = truncate(known(module) ?? "a Python module", 30);
      return { kind: "change", phrase: phrase(`Ran ${shown}`, `Running ${shown}`), weight: 1 };
    }
  }
  if (
    ["node", "bun", "deno", "tsx", "ts-node"].includes(name) &&
    (lowerArgs.has("--test") || args.some((arg) => /\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(arg)))
  ) {
    return { kind: "check", check: "test", writes: false };
  }
  if (name === "bun" && args[0] === "test") {
    return { kind: "check", check: "test", writes: false };
  }
  if (name === "bun" && args[0] !== undefined && !SCRIPT_FILE_PATTERN.test(args[0])) {
    return packageManagerIntent("bun", args);
  }
  const script = args.find((arg) => !arg.startsWith("-") && SCRIPT_FILE_PATTERN.test(arg));
  const scriptName = known(script && pathBasename(script));
  if (scriptName) {
    const file = truncate(scriptName, 40);
    return { kind: "change", phrase: phrase(`Ran ${file}`, `Running ${file}`), weight: 1 };
  }
  const inline = SCRIPT_RUNNERS[name] ?? "a script";
  return { kind: "change", phrase: phrase(`Ran ${inline}`, `Running ${inline}`), weight: 1 };
}

function fileOpIntent(name: string, args: ReadonlyArray<string>): ShellIntent | null {
  const target = targetName(args, "files");
  const oneTarget = targetName(args, "a file");
  const appName = targetName(args, "an app");
  const change = (past: string, live: string, weight = 2): ShellIntent => ({
    kind: "change",
    phrase: phrase(past, live),
    weight,
  });
  const createdFolder = () => {
    const folder = targetName(args, "");
    const shown = folder ? `folder ${folder}` : "a folder";
    return change(`Created ${shown}`, `Creating ${shown}`, 1);
  };
  switch (name) {
    case "rm":
    case "del":
    case "erase":
    case "remove-item":
    case "ri":
    case "rmdir":
    case "rd":
      return change(`Deleted ${target}`, `Deleting ${target}`);
    case "mkdir":
    case "md":
      return createdFolder();
    case "new-item":
    case "ni":
      return /^directory$/iu.test(flagValue(args, "-ItemType", "-Type") ?? "")
        ? createdFolder()
        : change(`Created ${oneTarget}`, `Creating ${oneTarget}`);
    case "touch":
      return change(`Created ${oneTarget}`, `Creating ${oneTarget}`);
    case "cp":
    case "copy":
    case "copy-item":
    case "cpi":
    case "robocopy":
    case "xcopy":
      return change(`Copied ${target}`, `Copying ${target}`);
    case "mv":
    case "move":
    case "move-item":
    case "mi":
    case "ren":
    case "rename":
    case "rename-item":
      return change(`Moved ${target}`, `Moving ${target}`);
    case "set-content":
    case "sc":
    case "out-file":
    case "add-content":
    case "ac":
    case "tee":
      return change(`Wrote ${oneTarget}`, `Writing ${oneTarget}`);
    case "chmod":
    case "chown":
    case "icacls":
      return change("Changed file permissions", "Changing file permissions", 1);
    case "unzip":
    case "expand-archive":
      return change("Unpacked an archive", "Unpacking an archive", 1);
    case "zip":
    case "compress-archive":
      return change("Packed an archive", "Packing an archive", 1);
    case "kill":
      // `kill -0` only asks whether a process is still there.
      if (args[0] === "-0") return { kind: "env" };
      return change("Stopped a process", "Stopping a process");
    case "stop-process":
    case "taskkill":
    case "pkill":
    case "killall":
      return change("Stopped a process", "Stopping a process");
    case "start-process":
    case "start":
      return change(`Started ${appName}`, `Starting ${appName}`);
    default:
      return null;
  }
}

function classifyTokens(name: string, args: ReadonlyArray<string>): ShellIntent | null {
  if (NEUTRAL_COMMANDS.has(name)) {
    return null;
  }
  if (WRAPPER_COMMANDS.has(name)) {
    // `command -v node` only asks whether there is one.
    if (name === "command" && /^-[vV]$/u.test(args[0] ?? "")) return { kind: "env" };
    const [inner, ...rest] = wrappedCommand(name, args);
    if (!inner) return null;
    // `exec > run.log 2>&1` only says where later output goes, and `env > .env`
    // prints what is set.
    if (/^(?:\{\w+\}|\d+|&)?[<>]/u.test(inner)) return name === "exec" ? null : { kind: "env" };
    return classifyTokens(commandName(inner), rest);
  }
  if (name === "xargs") {
    const [inner, ...rest] = xargsCommand(args);
    if (!inner) return null;
    if (DETAIL_COMMANDS.has(commandName(inner))) return { kind: "env" };
    const intent = classifyTokens(commandName(inner), rest);
    if (intent?.kind === "read") return { ...intent, several: true };
    if (intent?.kind !== "change") return intent;
    const { past, live } = intent.phrase;
    const several = (text: string) => text.replace(/ a file$/u, " files");
    return { ...intent, phrase: phrase(several(past), several(live)) };
  }
  if (name === "trap") {
    // What it runs when the script ends is a step, but never the main one.
    const later = args[0]?.startsWith("-")
      ? null
      : summarizeStatements(splitShellStatements(args[0] ?? ""));
    return later?.kind === "change" ? { ...later, weight: 0 } : null;
  }
  if (name === "timeout" || name === "gtimeout") {
    const [, inner, ...rest] = wrappedCommand("timeout", args);
    return inner ? classifyTokens(commandName(inner), rest) : null;
  }
  if (PYTHON_RUNNERS.has(name) && args[0] === "run") {
    const [inner, ...rest] = wrappedCommand(name, args.slice(1));
    return inner ? classifyTokens(commandName(inner), rest) : null;
  }
  if (name === "git") {
    return gitIntent(args);
  }
  if (name === "gh") {
    return githubIntent(args);
  }
  if (name === "vp") {
    return vpIntent(args);
  }
  if (PACKAGE_MANAGERS.has(name) || name === "npx" || name === "bunx") {
    if (name === "bun" && (args[0] === "test" || SCRIPT_FILE_PATTERN.test(args[0] ?? ""))) {
      return scriptIntent(name, args);
    }
    return packageManagerIntent(name, args);
  }
  const check = checkForTool(name, args);
  if (check) {
    return {
      kind: "check",
      check,
      writes: check === "format" && !hasFlag(args, "--check", "-l", "--list-different"),
    };
  }
  if (
    name === "sed" &&
    args.some((arg) => /^-[a-z]*i/u.test(arg) || arg.startsWith("--in-place"))
  ) {
    // The script comes first and the file last: `sed -i 's/a/b/' src/app.ts`.
    const last = args.findLast((arg) => !arg.startsWith("-"));
    const file = truncate(known(last && pathBasename(last)) ?? "a file", 48);
    return { kind: "change", phrase: phrase(`Edited ${file}`, `Editing ${file}`), weight: 2 };
  }
  if (READ_COMMANDS.has(name)) {
    // The first word of these says what to print: `sed -n '/^a/,$p' notes.md`.
    const script = ["awk", "jq", "sed"].includes(name)
      ? args.findIndex((arg) => !arg.startsWith("-"))
      : -1;
    return { kind: "read", target: namedTarget(args.filter((_, index) => index !== script)) };
  }
  if (name === "rg" && hasFlag(args, "--files")) {
    const folder = firstPathArg(args);
    return { kind: "list", target: folder && known(pathBasename(folder)) ? folder : null };
  }
  if (SEARCH_COMMANDS.has(name)) {
    const explicit = flagValue(args, "-e", "--regexp", "-Pattern");
    const positional =
      name === "findstr"
        ? args.filter((arg) => !arg.startsWith("/") && !arg.startsWith("-"))
        : positionalArgs(name === "grep" ? "grep" : "rg", args);
    return { kind: "search", query: knownQuery(explicit ?? positional[0]) };
  }
  if (LIST_COMMANDS.has(name)) {
    if (name === "find" && hasFlag(args, "-delete", "-exec", "-execdir")) {
      return {
        kind: "change",
        phrase: phrase("Changed files with find", "Changing files with find"),
        weight: 2,
      };
    }
    if ((name === "gci" || name === "get-childitem") && /^env:/iu.test(args[0] ?? "")) {
      return { kind: "env" };
    }
    // `find` takes its folders first, then what to look for, like `-path '*/dist/*'`.
    const test =
      name === "find" ? args.findIndex((arg) => /^(?:-(?![HLP]+$)|[(!])/u.test(arg)) : -1;
    return { kind: "list", target: namedTarget(test === -1 ? args : args.slice(0, test)) };
  }
  if (ENV_COMMANDS.has(name)) {
    return { kind: "env" };
  }
  if (["curl", "wget", "invoke-webrequest", "iwr", "invoke-restmethod", "irm"].includes(name)) {
    return requestIntent(name, args);
  }
  if (name in SCRIPT_RUNNERS) {
    if ((name === "pwsh" || name === "powershell") && hasFlag(args, "-command", "-c")) {
      const inner = flagValue(args, "-Command", "-c");
      return inner ? summarizeStatements(splitShellStatements(inner)) : null;
    }
    if ((name === "bash" || name === "sh" || name === "zsh") && hasFlag(args, "-c", "-lc")) {
      const inner = flagValue(args, "-c", "-lc");
      return inner ? summarizeStatements(splitShellStatements(inner)) : null;
    }
    return scriptIntent(name, args);
  }
  const fileOp = fileOpIntent(name, args);
  if (fileOp) {
    return fileOp;
  }
  if (name === "docker" || name === "kubectl") {
    const sub = args.find((arg) => !arg.startsWith("-")) ?? "";
    if (["ps", "images", "logs", "inspect", "get", "describe", "version"].includes(sub)) {
      return { kind: "env" };
    }
  }
  const first = args.find((arg) => !arg.startsWith("-"));
  const firstName = known(first && looksLikePath(first) ? pathBasename(first) : first);
  const shown = known(name)
    ? `${truncate(name, 32)}${firstName ? ` ${truncate(firstName, 32)}` : ""}`
    : "a command";
  return { kind: "change", phrase: phrase(`Ran ${shown}`, `Running ${shown}`), weight: 1 };
}

const LATER_WRITE =
  /\|\s*(?:tee|tee-object|out-file|set-content|add-content)\s+(?:-\S+\s+)*(?!\/dev\/)([^\s|&;>-][^\s|&;>]*)/iu;

/** What a pipe is for, given what it starts with and what an `xargs` in it
 *  runs: `lsof -ti :3000 | xargs kill` stops a process. */
function pipelineIntent(first: ShellIntent | null, piped: ShellIntent | null): ShellIntent | null {
  if (!first || !piped) return first ?? piped;
  if (first.kind === "check") return first;
  if (piped.kind === "check") return piped;
  if (piped.kind === "change") {
    return first.kind === "change" && first.weight > piped.weight ? first : piped;
  }
  if (first.kind === "change") return first;
  // `find src | xargs grep useState` searches, and `find src | xargs cat` reads.
  const says =
    piped.kind === "search"
      ? piped.query !== null
      : piped.kind === "read"
        ? first.kind === "list"
        : piped.kind !== "env" && piped.kind !== "list" && piped.kind !== first.kind;
  return says ? piped : first;
}

function xargsIntent(stage: string): ShellIntent | null {
  if (!/\bxargs\b/u.test(stage)) return null;
  const [head, ...args] = tokenizeShell(stage.slice(assignedWords(stage).end));
  const name = commandName(head ?? "");
  // Also `sudo xargs rm` and `timeout 60 xargs npm test`.
  const runs = name === "xargs" || WRAPPER_COMMANDS.has(name) || name === "timeout";
  return runs ? classifyTokens(name, args) : null;
}

function classifyStatement(statement: string): ShellIntent | null {
  const [stage = "", ...laterStages] = pipelineStages(statement);
  // PowerShell assigns command output to variables (`$r = gh run view ...`);
  // what runs is the right-hand side. Assigning a literal is setup.
  const assignment = /^\$[\w:.]+\s*=\s*(.*)$/su.exec(stage);
  if (assignment) {
    const value = (assignment[1] ?? "").trim();
    return /^[A-Za-z]/u.test(value) && !/^\$?(?:true|false|null)$/iu.test(value)
      ? classifyStatement(value)
      : null;
  }
  const tokens = tokenizeShell(stage.slice(assignedWords(stage).end));
  if (tokens[0] === "&" || tokens[0] === ".") {
    tokens.shift();
  }
  const [head, ...args] = tokens;
  if (!head || head.startsWith("[") || head.startsWith("#") || head.startsWith("(")) {
    return null;
  }
  const name = commandName(head);
  const piped = laterStages.map(xargsIntent).reduce(pipelineIntent, null);
  const intent = pipelineIntent(classifyTokens(name, args), piped);
  // The rest of the pipeline can write too: `cat a | sort > b`, `cat a | tee b`.
  const later = statement.slice(statement.indexOf(stage) + stage.length);
  const written =
    redirectTarget(stage) ?? redirectTarget(later) ?? LATER_WRITE.exec(later)?.[1] ?? null;
  if (NEUTRAL_COMMANDS.has(name) && !piped) {
    // `echo $? > status` and `echo $! > pid` only keep track of another command.
    if (written === null || /^echo\s+"?\$[?!]"?\s*>/u.test(stage)) {
      return null;
    }
    const name = pathBasename(written);
    const file = /^[\w.~-]+$/u.test(name) ? truncate(name, 48) : "a file";
    return { kind: "change", phrase: phrase(`Wrote ${file}`, `Writing ${file}`), weight: 0 };
  }
  if (intent && written !== null && intent.kind !== "change" && intent.kind !== "check") {
    return {
      kind: "change",
      phrase: phrase("Wrote output to a file", "Writing output to a file"),
      weight: 1,
    };
  }
  return intent;
}

function intentPhrase(intent: ShellIntent): Phrase {
  switch (intent.kind) {
    case "read": {
      const file = intent.target ? truncate(pathBasename(intent.target), 48) : null;
      return file
        ? phrase(`Read ${file}`, `Reading ${file}`)
        : intent.several
          ? phrase("Read files", "Reading files")
          : phrase("Read a file", "Reading a file");
    }
    case "search":
      return searchPhrase(intent.query);
    case "list": {
      const name = intent.target ? pathBasename(intent.target) : "";
      // `.` and `..` are no name to show.
      const folder = /^\.{0,2}$/u.test(name) ? null : truncate(name, 48);
      return folder
        ? phrase(`Listed ${folder}`, `Listing ${folder}`)
        : phrase("Listed files", "Listing files");
    }
    case "git":
    case "github":
    case "change":
      return intent.phrase;
    case "env":
      return phrase("Checked the environment", "Checking the environment");
    case "fetch":
      return intent.host
        ? phrase(`Fetched ${intent.host}`, `Fetching ${intent.host}`)
        : phrase("Fetched a page", "Fetching a page");
    case "check":
      return phrase(`Ran ${CHECK_WORDS[intent.check]}`, `Running ${CHECK_WORDS[intent.check]}`);
  }
}

/** "Deleted a.log and b.log", then "Deleted a.log and 2 more". */
function joinTexts(texts: ReadonlyArray<string>, spaced: boolean): string {
  const [first, second, ...others] = [...new Set(texts)] as [string, ...string[]];
  if (second === undefined) return first;
  const counted = / and (\d+) more$/u;
  if (!spaced && others.length === 0 && !counted.test(first) && !counted.test(second)) {
    const words = first.split(" ");
    const rest = second.split(" ");
    const apart = rest.findIndex((word, index) => word !== words[index]);
    if (apart > 0) return `${first} and ${rest.slice(apart).join(" ")}`;
  }
  const more = others.length + 1 + Number(counted.exec(first)?.[1] ?? 0);
  return `${first.replace(counted, "")} and ${more} more`;
}

/** What a loop did with each of its values. Different actions stay apart. */
function joinPhrases(phrases: ReadonlyArray<Phrase>, spaced: boolean): Phrase[] {
  const byVerb = new Map<string, Phrase[]>();
  for (const item of phrases) {
    const verb = item.past.split(" ")[0]!;
    byVerb.set(verb, [...(byVerb.get(verb) ?? []), item]);
  }
  return [...byVerb.values()].map((same) =>
    phrase(
      joinTexts(
        same.map((item) => item.past),
        spaced,
      ),
      joinTexts(
        same.map((item) => item.live),
        spaced,
      ),
    ),
  );
}

type CheckIntent = Extract<ShellIntent, { kind: "check" }>;
type ChangeIntent = Extract<ShellIntent, { kind: "change" }>;

/** What one statement does, over every value its loop gives it. */
interface ClassifiedStatement {
  /** Names a check, for recognizing reruns: filled in where that is possible. */
  readonly statement: string;
  readonly checks: ReadonlyArray<CheckIntent>;
  readonly changes: ReadonlyArray<ChangeIntent>;
  readonly looks: ReadonlyArray<ShellIntent>;
  readonly lookPhrases: ReadonlyArray<Phrase>;
}

function classifyStatements(statements: ReadonlyArray<string>): ClassifiedStatement[] {
  return readStatements(statements.flatMap(withSubstitutedStatements)).flatMap(
    ({ statement, readings, spaced }) => {
      const byPhrase = new Map<string, ShellIntent>();
      for (const reading of readings) {
        const intent = classifyStatement(reading);
        if (intent) byPhrase.set(intentPhrase(intent).past, intent);
      }
      if (byPhrase.size === 0) return [];
      let intents = [...byPhrase.values()];
      // `for s in test lint; do npm run $s; done` ends with the last one's exit
      // code, so it cannot say that they all passed.
      if (intents.filter((intent) => intent.kind === "check").length > 1) {
        intents = intents.map((intent) =>
          intent.kind === "check"
            ? { kind: "change", phrase: intentPhrase(intent), weight: 1 }
            : intent,
        );
      }
      const changes = intents.filter((intent) => intent.kind === "change");
      const looks = intents.filter((intent) => intent.kind !== "check" && intent.kind !== "change");
      const phrases = joinPhrases(
        changes.map((change) => change.phrase),
        spaced,
      );
      const weight = Math.max(...changes.map((change) => change.weight));
      return [
        {
          statement: known(readings.join("; ")) ?? statement,
          checks: intents.filter((intent) => intent.kind === "check"),
          changes: phrases.map((joined) => ({
            kind: "change" as const,
            phrase: joined,
            weight,
            joined: phrases.length < changes.length,
          })),
          looks,
          lookPhrases: joinPhrases(looks.map(intentPhrase), spaced),
        },
      ];
    },
  );
}

/** One intent standing for several statements (a nested `-Command` body). */
function summarizeStatements(statements: ReadonlyArray<string>): ShellIntent | null {
  const classified = classifyStatements(statements);
  const check = classified.find((item) => item.checks.length > 0)?.checks[0];
  if (check) return check;
  const changes = classified.flatMap((item) => item.changes);
  if (changes.length > 0) {
    return changes.reduce((best, next) => (next.weight >= best.weight ? next : best));
  }
  return classified[0]?.looks[0] ?? null;
}

function tallyForIntent(intent: ShellIntent): ActivityTallyMark | null {
  switch (intent.kind) {
    case "read":
      return {
        tally: "read",
        subject: intent.target ? pathBasename(intent.target) : undefined,
      };
    case "search":
      return { tally: "search" };
    case "list":
      return { tally: "list" };
    case "git":
      return { tally: "git" };
    case "github":
      return { tally: "github" };
    case "fetch":
      return { tally: "fetch" };
    default:
      return null;
  }
}

// The payload can contain shell-looking source code. Keep the commands
// before and after it, including a check that follows the closing marker.
export function withoutHereDocumentBodies(command: string): string {
  if (!command.includes("<<") || !command.includes("\n")) return command;
  const kept: string[] = [];
  let marker: string | undefined;
  for (const line of command.split(/\r?\n/u)) {
    if (marker) {
      if (line.trimStart() === marker) marker = undefined;
      continue;
    }
    kept.push(line);
    marker = /(?<!<)<<-?\s*['"]?([A-Za-z_]\w*)['"]?\s*$/u.exec(line)?.[1];
  }
  return kept.join("\n");
}

/** A check without where its output goes, so that a rerun through another
 *  `tail` or into another log is the same check. */
function withoutOutputHandling(statement: string): string {
  const stages = pipelineStages(statement);
  const last = Math.max(
    0,
    stages.findLastIndex((stage) => /\bxargs\b/u.test(stage)),
  );
  const kept = stages.slice(0, last + 1).join(" | ");
  const masked = maskQuoted(kept);
  let result = "";
  let start = 0;
  for (const match of masked.matchAll(/\s*(?:\d|&)?>{1,2}\s*(?:&\d|[^\s&|;]+)/gu)) {
    result += kept.slice(start, match.index);
    start = match.index + match[0].length;
  }
  return result + kept.slice(start);
}

/** `$?`, PowerShell's `$LASTEXITCODE`, and how the first command of a pipe ended
 *  in bash and in zsh. */
const ECHOED_EXIT =
  /^(?:echo|[Ww]rite-(?:[Hh]ost|[Oo]utput))\s+([^$]*)\$(\?|LASTEXITCODE\b|\{?PIPESTATUS\[0\]\}?|\{?pipestatus\[1\]\}?)([^$>|]*?)[\s)]*$/u;

function readEchoedExits(statements: ReadonlyArray<string>): EchoedExit[] {
  return statements.flatMap((statement, index) => {
    // In single quotes it would print `$?` itself.
    const echo = statement.includes("'") ? null : ECHOED_EXIT.exec(statement.replaceAll('"', ""));
    const ran = statements[index - 1];
    // A bare `echo $?` prints a number that nothing tells from another.
    if (!echo || !ran || !/\p{L}/u.test(echo[1]! + echo[3]!)) return [];
    // After `npm test | grep FAIL`, `$?` is how `grep` ended.
    if (pipelineStages(ran).length > 1 && !/^\{?pipestatus/iu.test(echo[2]!)) return [];
    const [first] = classifyStatements([ran]).flatMap((item) => item.checks);
    return first ? [{ check: first.check, before: echo[1]!, after: echo[3]! }] : [];
  });
}

/** With one of these, a check can fail or not run at all in a command that ends
 *  well: `npm test || true`, `if npm test; then ...`. */
const BRANCHES = /\|\||(?:^|[\s;&|(])(?:if|until|while|!)\s/u;
/** `> test.log`, but not `2>&1` or `2>/dev/null`. */
const WRITES_OUTPUT = /(?:^|[^\d&])[1&]?>{1,2}\s*(?!&)\S/u;

/** Whether the command ends the way `statement` does: as its last one, or with
 *  `npm test > test.log; code=$?; tail test.log; exit $code`. */
function carriesExit(statements: ReadonlyArray<string>, statement: string): boolean {
  if (pipelineStages(statement).length > 1) return false;
  const index = statements.indexOf(statement);
  if (index === statements.length - 1) return true;
  const kept = /^(\w+)=\$\?$/u.exec(statements[index + 1] ?? "")?.[1];
  const ended = /^exit\s+"?\$\{?(\w+)\}?"?$/u.exec(statements.at(-1)!)?.[1];
  return index >= 0 && kept !== undefined && kept === ended;
}

/** What a shell command does, statement by statement. */
export function analyzeShellCommand(command: string): ShellCommandAnalysis {
  const statements = splitShellStatements(withoutHereDocumentBodies(command));
  const classified = classifyStatements(statements);
  const checks: CheckKind[] = [];
  let formatWrites = false;
  const checkStatements = new Set<string>();
  const checkRuns: { check: CheckKind; statement: string | null; resultLost: boolean }[] = [];
  const hasChecks = classified.some((item) => item.checks.length > 0);
  const branches = hasChecks && BRANCHES.test(maskQuoted(command));
  const echoedExits = hasChecks ? readEchoedExits(statements) : [];
  for (const item of classified) {
    for (const intent of item.checks) {
      if (!checks.includes(intent.check)) checks.push(intent.check);
      formatWrites ||= intent.writes;
      const statement = withoutOutputHandling(item.statement);
      const fed = item.statement.startsWith(":") || /\bxargs\b/u.test(statement);
      const resultLost =
        branches ||
        (WRITES_OUTPUT.test(maskQuoted(item.statement)) &&
          echoedExits.length === 0 &&
          !carriesExit(statements, item.statement));
      // `done | xargs npm test` needs its loop to be told from another one.
      checkStatements.add(item.statement.startsWith(":") ? command : statement);
      checkRuns.push({ check: intent.check, statement: fed ? null : statement, resultLost });
    }
  }
  const changes = classified.flatMap((item) => item.changes);
  const routine = checks.length === 0 && changes.length === 0;
  const tallies = routine
    ? classified
        .flatMap((item) => item.looks)
        .map(tallyForIntent)
        .filter((mark): mark is ActivityTallyMark => mark !== null)
    : [];

  let commandPhrase: Phrase;
  if (checks.length > 0) {
    const words = checks.map((check) => CHECK_WORDS[check]);
    commandPhrase = phrase(`Ran ${joinWords(words)}`, checkLiveLabel(checks));
  } else if (changes.length > 0) {
    const main = changes.reduce((best, next) => (next.weight >= best.weight ? next : best));
    const others = changes.length - 1;
    // "Deleted a.log and b.log, and 1 more step"
    const and = main.joined ? ", and" : " and";
    commandPhrase =
      others > 0
        ? phrase(`${main.phrase.past}${and} ${countWord(others, "more step")}`, main.phrase.live)
        : main.phrase;
  } else if (classified.length === 0) {
    commandPhrase = phrase("Checked the environment", "Checking the environment");
  } else {
    const phrases = classified.flatMap((item) => item.lookPhrases);
    const shown = phrases.slice(0, 2);
    const hidden = phrases.length - shown.length;
    const past = joinWords([
      ...shown.map((item, index) => (index === 0 ? item.past : lowerFirst(item.past))),
      ...(hidden > 0 ? [countWord(hidden, "more step")] : []),
    ]);
    commandPhrase = phrase(past, shown[0]!.live);
  }

  return {
    routine,
    tallies,
    checks,
    formatWrites,
    phrase: commandPhrase,
    checkStatement: checkStatements.size > 0 ? [...checkStatements].join("; ") : null,
    checkRuns,
    echoedExits,
  };
}

function checkLiveLabel(checks: ReadonlyArray<CheckKind>): string {
  if (checks.length === 1) {
    switch (checks[0]) {
      case "test":
        return "Running tests";
      case "typecheck":
        return "Typechecking";
      case "lint":
        return "Linting";
      case "format":
        return "Formatting code";
      case "build":
        return "Building";
      default:
        return "Running checks";
    }
  }
  return `Running ${joinWords(checks.map((check) => CHECK_WORDS[check]))}`;
}

// ---------------------------------------------------------------------------
// Check results
// ---------------------------------------------------------------------------

/** Claude's and OpenCode's reply for a shell command they sent to the
 *  background: from the start, by hand, or after its timeout ran out. */
const BACKGROUNDED_REPLY =
  /^[ \t]*Command\b.{0,200}?(?:\b(?:running in background|backgrounded by user) with ID: \S|\bmoved to the background \((?:shell )?ID: \S)/imu;

/** Whether a command's output says that it went on in the background, so that
 *  nobody knows yet how it ends. */
export function saysBackgrounded(output: string): boolean {
  return output.includes("background") && BACKGROUNDED_REPLY.test(output);
}

function outputLines(output: string | undefined): string[] {
  if (!output) return [];
  return (
    stripTerminalControlSequences(output)
      .split(/\r?\n/u)
      .map((line) => line.trim())
      // A backgrounded command's own output is only the notice that it went to
      // the background; its real output never reaches the tool result.
      .filter((line) => line.length > 0 && line !== "..." && !BACKGROUNDED_REPLY.test(line))
  );
}

interface TestCounts {
  readonly failed: number | null;
  readonly passed: number | null;
  readonly total: number | null;
}

/** How much of a line can say how a check ended. Output can hold a whole file
 *  in one line. */
const MAX_RESULT_LINE = 400;

/** The counts of every test run in the output, in order. */
function testSummaries(lines: ReadonlyArray<string>): TestCounts[] {
  return lines.flatMap((fullLine) => {
    const line = fullLine.slice(0, MAX_RESULT_LINE);
    const vitest = /^Tests\s+(.*?)\s*\((\d+)\)$/u.exec(line);
    const jest = /^Tests:\s+(.*?)(\d+) total/u.exec(line);
    const body = vitest?.[1] ?? jest?.[1];
    if (body !== undefined) {
      return {
        failed: Number(/(\d+) failed/u.exec(body)?.[1] ?? 0),
        passed: Number(/(\d+) passed/u.exec(body)?.[1] ?? 0),
        total: Number(vitest?.[2] ?? jest?.[2]),
      };
    }
    // `pytest -q` leaves out the `====`.
    const pytest =
      /^(?:=+\s+(.*?\b(?:passed|failed)\b.*?)|(\d+ (?:failed|passed)\b.*?))\s+in\s+[\d.]+s/u.exec(
        line,
      );
    if (pytest) {
      const counts = pytest[1] ?? pytest[2] ?? "";
      const failed = Number(/(\d+) failed/u.exec(counts)?.[1] ?? 0);
      const passed = Number(/(\d+) passed/u.exec(counts)?.[1] ?? 0);
      return { failed, passed, total: failed + passed };
    }
    const cargo = /^test result: \w+\. (\d+) passed; (\d+) failed/u.exec(line);
    if (cargo) {
      const passed = Number(cargo[1]);
      const failed = Number(cargo[2]);
      return { failed, passed, total: passed + failed };
    }
    return [];
  });
}

/** One run's counts: a failed one's when there is any, else the last. */
function parseTestCounts(lines: ReadonlyArray<string>): TestCounts | null {
  const summaries = testSummaries(lines);
  return summaries.findLast((counts) => counts.failed) ?? summaries.at(-1) ?? null;
}

/** Test files that broke before their tests ran, and errors outside a test. */
const FAILED_SUITES =
  /^(?:(?:Test Files|Test Suites:)\s+[1-9]\d* failed|Errors\s+[1-9]\d* errors?$|(?:=+\s+)?(?:\d+ \w+, )*[1-9]\d* errors? in [\d.]+s)/u;

/** What Node, Bun, Playwright, Go and Cargo print when a test failed. */
const FAILED_TEST =
  /^(?:--- FAIL: |[#ℹ] fail [1-9]|[1-9]\d* fail(?:ed)?$|error: (?:test|\d+ targets?) failed)/u;

/** Every test passed, but too little of the code ran. */
const MISSED_COVERAGE = /\bcoverage\b.*\b(?:not (?:reached|met)|does not meet)\b/iu;

const CARGO_ERROR = /^error(?:\[E\d+\]|: could not compile)/u;

/** What the tools of each check print when they find something wrong. */
const FAILED_CHECK: Readonly<Partial<Record<CheckKind, ReadonlyArray<RegExp>>>> = {
  typecheck: [
    /(?:^|\(\d+,\d+\): |:\d+:\d+ - )error TS\d+:/u,
    /^(?:Found|svelte-check found) [1-9]\d* errors? (?:and \d+ warnings? )?in\b/u,
    /^[1-9]\d* errors?, \d+ warnings?/u,
    CARGO_ERROR,
  ],
  lint: [
    /\([1-9]\d* errors?, \d+ warnings?\)/u,
    /^Found (?:\d+ warnings? and )?[1-9]\d* errors?\b(?! in\b)/u,
    CARGO_ERROR,
  ],
  format: [/(?:Code style|Format) issues found/u, /^\d+ files? would be reformatted/u],
  build: [
    /^(?:error during build:|failed to compile\b|(?:✗ )?build failed\b)/iu,
    /(?:^|\(\d+,\d+\): |:\d+:\d+ - )error TS\d+:/u,
    /\bcompiled with [1-9]\d* errors?\b/u,
    CARGO_ERROR,
  ],
};

/** A word that every line above holds, to skip the output that has none. */
const MENTIONS_FAILURE =
  /fail|error|issues found|would be reformatted|ELIFECYCLE|not (?:reached|met)|not meet/iu;

/** What pnpm, npm, Yarn and Bun print when the script they ran failed. */
const FAILED_SCRIPT =
  /^(?:ELIFECYCLE\s|npm (?:error|ERR!) code ELIFECYCLE|error Command failed with exit code [1-9]|error: script "[^"]+" exited with code [1-9])/u;

function saysTestsFailed(lines: ReadonlyArray<string>): boolean {
  if (
    lines.some(
      (line) => FAILED_SUITES.test(line) || FAILED_TEST.test(line) || MISSED_COVERAGE.test(line),
    )
  ) {
    return true;
  }
  const summaries = testSummaries(lines);
  // Vitest prints `FAIL` for a test that passes on a retry too.
  return summaries.length > 0
    ? summaries.some((counts) => counts.failed)
    : lines.some((line) => /^FAIL(?:\s|$)/u.test(line));
}

/**
 * The checks whose own output says that they failed. A command can end well
 * all the same: `npm test | tail -5` ends as `tail` does, and
 * `npm test; git status` as `git` does.
 */
export function failedChecksInOutput(
  analysis: Pick<ShellCommandAnalysis, "checks" | "formatWrites" | "echoedExits">,
  output: string | undefined,
): CheckKind[] {
  if (analysis.checks.length === 0 || !output) return [];
  if (analysis.echoedExits.length === 0 && !MENTIONS_FAILURE.test(output)) return [];
  const lines = outputLines(output).map((line) => line.slice(0, MAX_RESULT_LINE));
  const echoed = new Set<CheckKind>();
  const seen = new Map<string, number>();
  for (const { check, before, after } of analysis.echoedExits) {
    // The same text can follow several checks. They print in order.
    const text = `${before}$?${after}`;
    const position = seen.get(text) ?? 0;
    seen.set(text, position + 1);
    const codes = lines.flatMap((line) => {
      const code =
        line.startsWith(before.trim()) && line.endsWith(after.trim())
          ? line.slice(before.trim().length, line.length - after.trim().length).trim()
          : "";
      return /^\d+$/u.test(code) ? [Number(code)] : [];
    });
    if (codes[position]) echoed.add(check);
  }
  return analysis.checks.filter((check) => {
    if (echoed.has(check)) return true;
    if (analysis.checks.length === 1 && lines.some((line) => FAILED_SCRIPT.test(line))) return true;
    if (check === "test") return saysTestsFailed(lines);
    // `prettier --check . ; prettier --write .` puts right what it finds.
    if (check === "format" && analysis.formatWrites) return false;
    return (
      FAILED_CHECK[check]?.some((pattern) => lines.some((line) => pattern.test(line))) ?? false
    );
  });
}

function countMatch(lines: ReadonlyArray<string>, pattern: RegExp): number | null {
  for (const line of [...lines].toReversed()) {
    const match = pattern.exec(line);
    if (match?.[1]) {
      return Number(match[1]);
    }
  }
  return null;
}

/** "refreshes status after a merge: expected 'open' to be 'merged'" — the
 *  failing test and why, else the first line that reads like an error. */
export function firstFailureLine(output: string | undefined): string | null {
  const lines = outputLines(output);
  if (lines.length === 0) {
    return null;
  }
  const isSummary = (line: string) =>
    /^(?:Test Files|Tests|Tests:|Test Suites:|Snapshots:|Time:|Duration|Start at)\b/u.test(line) ||
    /^=+.*\bin\s+[\d.]+s\s*=*$/u.test(line);
  const failLine = lines.find((line) => /^(?:FAIL|×|✗|✕)\s/u.test(line));
  const testName = failLine?.includes(" > ") ? failLine.split(" > ").at(-1)?.trim() : null;
  const candidates = lines.filter(
    (line) => !/^(?:Progress:|Packages:|[+.~^|\s-]+$|[{[]|[}\]]|"\w+"\s*:|>\s)/u.test(line),
  );
  const errorLine = candidates.find(
    (line) =>
      /\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|Error):\s/u.test(line) ||
      /\berror TS\d+:/u.test(line) ||
      /^(?:fatal|error)(?:\[[^\]]+\])?:\s/iu.test(line) ||
      /\b(?:command not found|not found in workspace|no such file or directory|permission denied|unbound variable|not recognized as (?:an?|the)|cannot find module)\b/iu.test(
        line,
      ) ||
      /\b(?:HTTP(?:\/[\d.]+)?|API error|status code)[: ]+[45]\d\d\b/iu.test(line) ||
      /^(?:ERR_PNPM_|npm (?:ERR!|error)\b|.+: (?:exec: )?\S+: not found$)/iu.test(line),
  );
  const message = errorLine?.replace(/^.*?\b(?:AssertionError|Error):\s*/u, "").trim() ?? null;
  const combined = testName && message ? `${testName}: ${message}` : (message ?? testName ?? null);
  const fallback = candidates.find((line) => !isSummary(line)) ?? null;
  const chosen = combined ?? fallback;
  return chosen ? truncate(chosen, 160) : null;
}

export function checkResultLabel(
  checks: ReadonlyArray<CheckKind>,
  failed: boolean,
  output: string | undefined,
  formatWrites: boolean,
): string {
  const lines = outputLines(output);
  if (checks.length === 1) {
    const [check] = checks;
    if (check === "test") {
      const counts = parseTestCounts(lines);
      if (failed) {
        if (counts?.failed && counts.total) {
          return `${counts.failed.toLocaleString()} of ${countWord(counts.total, "test")} failed`;
        }
        return counts?.failed ? `${countWord(counts.failed, "test")} failed` : "Tests failed";
      }
      return counts?.passed ? `${countWord(counts.passed, "test")} passed` : "Tests passed";
    }
    if (check === "typecheck") {
      if (!failed) return "Typecheck passed";
      const errors =
        countMatch(lines, /Found (\d+) errors?/u) ??
        (lines.filter((line) => /\berror TS\d+:/u.test(line)).length || null);
      return errors ? `Typecheck found ${countWord(errors, "error")}` : "Typecheck failed";
    }
    if (check === "lint") {
      if (!failed) return "Lint passed";
      const problems =
        countMatch(lines, /(\d+) problems?/u) ??
        countMatch(lines, /Found \d+ warnings? and (\d+) errors?/u);
      return problems ? `Lint found ${countWord(problems, "problem")}` : "Lint failed";
    }
    if (check === "format") {
      if (failed) return formatWrites ? "Formatting failed" : "Formatting check failed";
      return formatWrites ? "Formatted code" : "Formatting check passed";
    }
    if (check === "build") {
      return failed ? "Build failed" : "Build passed";
    }
    return failed ? "Checks failed" : "Checks passed";
  }
  return failed
    ? `${capitalize(checkWords(checks, "or"))} failed`
    : `${capitalize(checkWords(checks))} passed`;
}

/** Checks as a reader names them: "tests and typecheck". */
export function checkWords(
  checks: ReadonlyArray<CheckKind>,
  conjunction: "and" | "or" = "and",
): string {
  return joinWords(
    checks.map((check) => CHECK_WORDS[check]),
    conjunction,
  );
}

/** Checks as something that was run: "tests and the build". */
export function checksAsRun(checks: ReadonlyArray<CheckKind>): string {
  return joinWords(
    checks.map((check) =>
      check === "build" ? "the build" : check === "format" ? "formatting" : CHECK_WORDS[check],
    ),
  );
}

/** The label of checks without a result: "Started tests and the build". */
export function unfinishedCheckLabel(checks: ReadonlyArray<CheckKind>, stopped: boolean): string {
  return `${stopped ? "Stopped" : "Started"} ${checksAsRun(checks)}`;
}

/** The checks a check key names (the key leads with them: "test+lint:…"). */
export function checkKindsOfKey(checkKey: string): CheckKind[] {
  const end = checkKey.indexOf(":");
  const kinds = (end === -1 ? checkKey : checkKey.slice(0, end)).split("+");
  return kinds.filter((kind): kind is CheckKind => Object.hasOwn(CHECK_WORDS, kind));
}
