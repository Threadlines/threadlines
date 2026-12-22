import { MAX_THREAD_ACTIVITY_PAYLOAD_TEXT_LENGTH } from "@threadlines/shared/threadLimits";

import { stripTerminalControlSequences } from "../../lib/terminalText";
import { analyzeShellCommand, withoutHereDocumentBodies } from "./shellCommands";

// ---------------------------------------------------------------------------
// Whether a check an agent ran passed. A command's exit code is often not the
// check's own: "npm test | tail" ends with tail's, "npm test; ls" with ls's.
// ---------------------------------------------------------------------------

export type CheckVerdict = "passed" | "failed" | "unconfirmed";

/** Where a check's own exit code can be read. */
type Proof =
  | { readonly from: "exit" }
  /** The command printed it: the nth line that reads like this. */
  | { readonly from: "output"; readonly pattern: string; readonly nth: number }
  | { readonly from: "nowhere" };

interface CheckProofs {
  readonly checks: ReadonlyArray<Proof>;
  /** How many times each printed line should appear. */
  readonly printed: ReadonlyMap<string, number>;
  /** The only check is one test run and nothing filters what it prints, so a
   *  test summary in the output is its own. */
  readonly oneTestRun: boolean;
  /** Codes that something besides the check can set ("npm test && git push"). */
  readonly shared: ReadonlySet<Proof>;
  /** The command it ends in, when that is not a check. */
  readonly ending: string;
}

const NOWHERE: Proof = { from: "nowhere" };

const UNREAD: CheckProofs = {
  checks: [NOWHERE],
  printed: new Map(),
  oneTestRun: false,
  shared: new Set(),
  ending: "",
};

type Operator = "&&" | "||" | ";" | "&";

interface Piece {
  readonly stages: ReadonlyArray<string>;
  /** What follows it. */
  readonly operator: Operator;
  /** A loop, an "if" or a "case": what runs inside may be skipped or repeated. */
  readonly compound: boolean;
}

/** Where the bracket at "index" closes, or -1. */
function closingParen(text: string, index: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let cursor = index; cursor < text.length; cursor += 1) {
    const char = text[cursor]!;
    if (char === "\\" && quote !== "'") cursor += 1;
    else if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "(") depth += 1;
    else if (char === ")" && --depth === 0) return cursor;
  }
  return -1;
}

/** Splits a script into pipelines and what joins them. Groups stay whole. */
function parsePieces(script: string): Piece[] {
  const pieces: Piece[] = [];
  let stages: string[] = [];
  let current = "";
  let quote: string | null = null;
  let braces = 0;
  let unclosed = false;
  let commandStart = true;
  const endStage = () => {
    stages.push(current.trim());
    current = "";
    commandStart = true;
  };
  const endPiece = (operator: Operator) => {
    endStage();
    if (stages.some((stage) => stage.length > 0)) {
      pieces.push({ stages, operator, compound: false });
    }
    stages = [];
  };
  for (let index = 0; index < script.length; index += 1) {
    const char = script[index]!;
    const next = script[index + 1] ?? "";
    if (char === "\\" && quote !== "'") {
      current += next === "\n" ? " " : char + next;
      index += 1;
      continue;
    }
    if (char === "(" && (quote === null || (quote === '"' && script[index - 1] === "$"))) {
      const end = unclosed ? -1 : closingParen(script, index);
      if (end !== -1) {
        current += script.slice(index, end + 1);
        index = end;
        commandStart = false;
        continue;
      }
      unclosed = true;
    }
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      current += char;
      commandStart = false;
      continue;
    }
    if (char === "#" && /(?:^|\s)$/u.test(current.slice(-1))) {
      while (index + 1 < script.length && script[index + 1] !== "\n") index += 1;
      continue;
    }
    if (char === "{" && /\s/u.test(next) && (commandStart || /\)\s*$/u.test(current))) {
      braces += 1;
      current += char;
      commandStart = true;
      continue;
    }
    if (char === "}" && commandStart && braces > 0) {
      braces -= 1;
      current += char;
      commandStart = false;
      continue;
    }
    const redirects = char === "&" && (next === ">" || /[<>]$/u.test(current));
    if (/[;\n&|]/u.test(char) && !redirects) {
      const doubled = next === char && char !== "\n";
      if (braces > 0) {
        current += doubled ? char + next : char;
        commandStart = true;
      } else if (char === "|" && !doubled) {
        endStage();
      } else if (char === "\n" && stages.length > 0 && current.trim() === "") {
        // A line that ends in "|" goes on in the next one.
      } else {
        endPiece(char === "|" ? "||" : char === "&" ? (doubled ? "&&" : "&") : ";");
      }
      if (doubled || (char === "|" && next === "&")) index += 1;
      continue;
    }
    current += char;
    if (!/\s/u.test(char)) commandStart = false;
  }
  endPiece(";");
  return joinCompounds(pieces);
}

/** Makes one piece of each loop, "if" and "case". */
function joinCompounds(pieces: ReadonlyArray<Piece>): Piece[] {
  const joined: Piece[] = [];
  let open: string[] = [];
  let depth = 0;
  for (const piece of pieces) {
    const wasOpen = depth > 0;
    for (const stage of piece.stages) {
      const word = /^(?:(?:do|then|else|!|\{)\s+)*(\w+)\b/u.exec(stage)?.[1] ?? "";
      if (/^(?:for|while|until|select|if|case)$/u.test(word)) depth += 1;
      else if (/^(?:done|fi|esac)$/u.test(word) && depth > 0) depth -= 1;
    }
    if (!wasOpen && depth === 0) {
      joined.push(piece);
      continue;
    }
    open.push(...piece.stages);
    if (depth === 0) {
      joined.push({ stages: open, operator: piece.operator, compound: true });
      open = [];
    }
  }
  if (open.length > 0) joined.push({ stages: open, operator: ";", compound: true });
  return joined;
}

interface ShellOptions {
  readonly errexit: boolean;
  readonly pipefail: boolean;
}

/** Reads "set -euo pipefail" and the flags in "bash -e -c". */
function withFlags(options: ShellOptions, flags: string): ShellOptions {
  let { errexit, pipefail } = options;
  for (const match of flags.matchAll(/([-+])(\w*)/gu)) {
    const on = match[1] === "-";
    if (/^[a-z]*e[a-z]*$/u.test(match[2]!)) errexit = on;
    const name = /^\s+(\w+)/u.exec(flags.slice(match.index + match[0].length))?.[1];
    if (match[2]!.endsWith("o") && name === "pipefail") pipefail = on;
    if (match[2]!.endsWith("o") && name === "errexit") errexit = on;
  }
  return { errexit, pipefail };
}

/** What may follow "||" to keep a failure: "exit" alone passes on the code. */
const KEEPS_FAILURE =
  /^(?:(?:exit|return)(?:\s+(?:[1-9]\d*|"?\$\?"?))?|false|\{\s[\s\S]*(?:exit|return)\s+[1-9]\d*\s*(?:;\s*)?\})$/u;
const STATUS = String.raw`\$\?|\$\{\?\}`;
const FIRST_STATUS = String.raw`\$\{PIPESTATUS\[0\]\}|\$\{?pipestatus\[1\]\}?`;
const ANY_STATUS = new RegExp(`${STATUS}|${FIRST_STATUS}`, "u");

function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
}

/** The line "echo "exit: $?"" prints, with the code captured. Null when it
 *  prints no code, or prints it somewhere else. */
function printedLine(stage: string, code: RegExp): string | null {
  const words = /^(?:echo|printf)\s+(?:-\w+\s+)?([\s\S]*)$/u.exec(stage)?.[1];
  if (!words || !code.test(words) || /(?:^|[^\\])>/u.test(words)) return null;
  const text = words.replace(/\\n|["']/gu, "").trim();
  const at = code.exec(text)!;
  // Other variables can hold anything. Only the text at both ends of each side
  // counts, since a pattern with many gaps can take minutes on a long line.
  const parts = (side: string) =>
    side.split(/\$\{[^}]*\}|\$\([^)]*\)|\$\w+(?:\[\d+\])?|\$\?|%\w/u).map(escapeRegExp);
  const before = parts(text.slice(0, at.index));
  const after = parts(text.slice(at.index + at[0].length));
  // The code runs into text nobody can tell apart from it.
  if ((before.length > 1 && !before.at(-1)) || (after.length > 1 && !after[0])) return null;
  const ends = (side: string[]) => (side.length > 1 ? `${side[0]}.*${side.at(-1)}` : side[0]);
  return `^${ends(before)}(\\d{1,3})${ends(after)}$`;
}

/** What a plain "echo $?" prints. */
const BARE_CODE = "^(\\d{1,3})$";

/** Commands that do not fail, by where they stand to the check. */
const SAFE_BEFORE =
  /^(?:cd|pushd|popd|export|set|setopt|echo|printf|mkdir|true|:|sleep|unset|ulimit|trap|date|pwd|[A-Za-z_]\w*=\S*$)(?:\s|$)/u;
const SAFE_AFTER = /^(?:echo|printf|true|:|(?:exit|return)(?!\s+[1-9])|[A-Za-z_]\w*=\S*$)(?:\s|$)/u;
const SAFE_IN_PIPE = /^(?:tail|head|tee|cat|sed|awk|sort|cut)(?:\s|$)/u;

/** One of those commands did fail, and says so: "tee: a/b.log: No such file". */
const SAFE_ONE_FAILED =
  /(?:^|[\s:])(?:cd|pushd|mkdir|tail|head|tee|cat|sed|awk|sort|cut):(?:\d+:)?\s/mu;

const PRINTS_FILE =
  /^(?:\S*\/)?(?:cat|bat|tail|head|less|more|sed|awk|[ef]?grep|rg|type|get-content)\s/iu;
/** A file that can hold what another run printed. */
const LOG_FILE = /\.(?:log|txt|out)\b|\/tmp\/|\$/u;

/** Any number of "> out.log 2>&1". Each part can match in one way only, since
 *  this runs on every command while the chat is drawn. */
const REDIRECTS = String.raw`(?:\s*(?:&>{1,2}|>{1,2}|(?<=[\s)}'"])\d>{1,2})\s*&?[^\s<>&]+)*\s*`;
const GROUP = new RegExp(
  String.raw`^(?:time\s+(?:-p\s+)?)?(?:\(([\s\S]*)\)|\{\s([\s\S]*)\})${REDIRECTS}$`,
  "u",
);
const NESTED_SHELL = new RegExp(
  String.raw`^(?:[\w./=-]+\s+)*?(?:\S*\/)?(?:ba|z|da)?sh((?:\s+(?:-\w+|pipefail|errexit))*?)\s+-(\w*)c\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")${REDIRECTS}$`,
  "u",
);

/** Where a command's output goes instead of being printed. */
function outputFile(stage: string): string | null {
  const target = /(?:^|[^\d&>])(?:&|1)?>{1,2}\s*(?!&)("[^"]+"|'[^']+'|[^\s&|;)]+)/u.exec(
    stage,
  )?.[1];
  return target?.replace(/^["']|["']$/gu, "") ?? null;
}

/** Pipes that can drop the line that says a test failed. */
const DROPS_LINES =
  /^(?:\S*\/)?(?:[ef]?grep|rg|sed|awk|gawk|perl|python3?|node|jq|cut|sort|uniq|head|wc|findstr|select-string|select-object\s.*-first)(?:\s|$)/iu;
const RUNS_REPEATEDLY = /^(?:function\s|[\w-]+\s*\(\))|\b(?:xargs|parallel|watch)\s|\s-exec\s/u;

/** Whether a command is so long that it was stored without its end. */
export function isCutCommand(command: string): boolean {
  return command.length > MAX_THREAD_ACTIVITY_PAYLOAD_TEXT_LENGTH - 100;
}

function readProofs(command: string): CheckProofs {
  // The missing end may hide the exit code.
  if (isCutCommand(command)) return UNREAD;
  const checks: Proof[] = [];
  const kinds = new Set<string>();
  const printed = new Map<string, number>();
  let assignments = "";
  const shared = new Set<Proof>();
  let summaryIsWhole = true;
  // Files that took in what a check printed, until the command prints them.
  const unread = new Set<string>();
  const printedFiles = new Set<string>();
  let ending = "";

  const goesTo = (path: string | null) => {
    if (path !== null) unread.add(path);
  };

  const readStage = (
    stage: string,
    proof: Proof,
    options: ShellOptions,
    last: boolean,
    piped: boolean,
  ): void => {
    if (RUNS_REPEATEDLY.test(stage) || (piped && DROPS_LINES.test(stage))) summaryIsWhole = false;
    if (!piped && PRINTS_FILE.test(stage)) {
      const own = [...unread, ...printedFiles].filter((path) => stage.includes(path));
      own.forEach((path) => {
        unread.delete(path);
        printedFiles.add(path);
      });
      if (own.length > 0 ? DROPS_LINES.test(stage) : LOG_FILE.test(stage)) summaryIsWhole = false;
    }
    const group = GROUP.exec(stage);
    if (group) {
      const inside = group[1] ?? group[2] ?? "";
      const before = checks.length;
      readList(inside, proof, options, last);
      if (checks.length > before) goesTo(outputFile(stage.replace(inside, "")));
      return;
    }
    const nested = NESTED_SHELL.exec(stage);
    if (nested) {
      const flags = withFlags({ errexit: false, pipefail: false }, `${nested[1]} -${nested[2]}`);
      const inside = nested[3] ?? nested[4]!;
      const before = checks.length;
      readList(inside.replace(/\\(["\\$])/gu, "$1"), proof, flags, last);
      if (checks.length > before) goesTo(outputFile(stage.replace(inside, "")));
      return;
    }
    if (/^[A-Za-z_]\w*=\S*$/u.test(stage)) assignments += `${stage}; `;
    const found = analyzeShellCommand(stage.includes("$") ? assignments + stage : stage).checks;
    if (found.length > 0) {
      const at = stage.indexOf("$(");
      const end = at === -1 ? -1 : closingParen(stage, at + 1);
      if (end !== -1) {
        const outside = stage.slice(0, at) + "x" + stage.slice(end + 1);
        // "out=$(npm test)" ends with the test's code, "echo $(npm test)" does not.
        if (/^\w+="?x"?$/u.test(outside)) {
          readList(stage.slice(at + 2, end), proof, options, false);
          return;
        }
        if (analyzeShellCommand(outside).checks.length === 0) proof = NOWHERE;
      }
      checks.push(/\s-c\s+["']/u.test(stage) ? NOWHERE : proof);
      goesTo(outputFile(stage));
      found.forEach((kind) => kinds.add(kind));
      return;
    }
    const safe = piped ? SAFE_IN_PIPE : checks.includes(proof) ? SAFE_AFTER : SAFE_BEFORE;
    if (!safe.test(stage)) shared.add(proof);
    if (last) ending = stage;
  };

  const readPiece = (
    piece: Piece,
    proof: Proof,
    options: ShellOptions,
    firstStage: boolean,
    last: boolean,
  ): void => {
    const trusted = !piece.compound && piece.operator !== "&" && !/^!\s/u.test(piece.stages[0]!);
    if (piece.compound && /^(?:for|while|until|select)\b/u.test(piece.stages[0]!)) {
      summaryIsWhole = false;
    }
    piece.stages.forEach((stage, index) => {
      const isLast = index === piece.stages.length - 1;
      const own = firstStage ? index === 0 : isLast || options.pipefail;
      readStage(
        stage,
        trusted && own ? proof : NOWHERE,
        options,
        last && isLast,
        !piece.compound && index > 0,
      );
    });
  };

  function readList(script: string, result: Proof, inherited: ShellOptions, last: boolean): void {
    let options = inherited;
    const lists: Piece[][] = [];
    let list: Piece[] = [];
    for (const piece of parsePieces(script)) {
      list.push(piece);
      if (piece.operator === ";" || piece.operator === "&") {
        lists.push(list);
        list = [];
      }
    }
    if (list.length > 0) lists.push(list);
    // "[ -d app ] || exit 0" can end the command before its check runs.
    const endsEarly = lists.some(
      (pieces, index) =>
        !(index === lists.length - 1 && pieces.length === 1) &&
        pieces.some((piece, position) =>
          piece.stages.some(
            (stage) =>
              /\b(?:exit|return)\s+0\b/u.test(stage) ||
              (/(?:^|\s)(?:exit|return)$/u.test(stage) &&
                (piece.compound || pieces[position - 1]?.operator !== "||")),
          ),
        ),
    );
    const status = endsEarly ? NOWHERE : result;
    const only = (index: number) =>
      lists[index]?.length === 1 && lists[index]![0]!.stages.length === 1
        ? lists[index]![0]!.stages[0]!
        : null;

    lists.forEach((pieces, index) => {
      const flags = /^set\s+([-+][\s\S]*)$/u.exec(pieces[0]!.stages[0]!)?.[1];
      if (flags) options = withFlags(options, flags);
      else if (/^setopt\s.*pipefail/iu.test(pieces[0]!.stages[0]!)) {
        options = { ...options, pipefail: true };
      }

      let proof = NOWHERE;
      let firstStage = false;
      let onlyFinal = false;
      let chain = pieces;
      const end = pieces.at(-1)!;
      const bails =
        pieces.length > 1 &&
        pieces.at(-2)!.operator === "||" &&
        end.stages.length === 1 &&
        KEEPS_FAILURE.test(end.stages[0]!) &&
        // Only "exit" keeps what comes next from running.
        (/\bexit\b/u.test(end.stages[0]!) || options.errexit || index === lists.length - 1);
      if (end.operator === "&") {
        // "&" sends the whole chain to the background, so nothing waits for it.
      } else if (bails) {
        chain = pieces.slice(0, -1);
        chain = [...chain.slice(0, -1), { ...chain.at(-1)!, operator: ";" }];
        proof = status;
      } else if (index === lists.length - 1) {
        proof = status;
      } else {
        // "rc=$?" keeps the code for later; "echo $?" and "exit $?" use it now.
        const following = lists[index + 1]![0]!.stages[0]!;
        const saved = new RegExp(`^(\\w+)=(?:${STATUS}|${FIRST_STATUS})$`, "u").exec(following);
        const code = saved
          ? new RegExp(`\\$(?:${saved[1]}\\b|\\{${saved[1]}\\})`, "u")
          : ANY_STATUS;
        // Up to where the variable gets another value.
        const later = lists.slice(index + 2);
        const reused = saved
          ? later.findIndex((pieces) =>
              pieces.some((piece) =>
                piece.stages.some((stage) =>
                  new RegExp(
                    `\\b(?:${saved[1]}[+]?=|(?:read|unset)\\b.*\\b${saved[1]}\\b)`,
                    "u",
                  ).test(stage),
                ),
              ),
            )
          : -1;
        const users = saved
          ? later
              .slice(0, reused === -1 ? undefined : reused)
              .map((pieces) => pieces[0]!.stages[0]!)
          : [following];
        const read = saved ? following : (code.exec(following)?.[0] ?? "");
        firstStage = new RegExp(FIRST_STATUS, "u").test(read);
        const final = only(lists.length - 1);
        const exits =
          final !== null &&
          reused === -1 &&
          (saved || index === lists.length - 2) &&
          new RegExp(`^exit\\s+"?(?:${code.source})"?$`, "u").test(final);
        const line = users
          .map((user, position) => {
            const printedAs = printedLine(user, code);
            // A bare number can be anything, unless it is the last thing printed.
            const isEnd = last && index + (saved ? 2 : 1) + position === lists.length - 1;
            return printedAs === BARE_CODE && !isEnd ? null : printedAs;
          })
          .find((user) => user !== null);
        if (exits) {
          proof = status;
        } else if (line) {
          const nth = printed.get(line) ?? 0;
          printed.set(line, nth + 1);
          proof = { from: "output", pattern: line, nth };
        } else if (options.errexit) {
          proof = status;
          onlyFinal = true;
          firstStage = false;
        }
      }
      // After "a || b", only what a later "&&" needs has to have worked.
      const either = chain.findLastIndex((piece) => piece.operator === "||");
      chain.forEach((piece, position) => {
        const needed =
          (either === -1 || position > either + 1) && (!onlyFinal || position === chain.length - 1);
        readPiece(
          piece,
          needed ? proof : NOWHERE,
          options,
          firstStage,
          last && index === lists.length - 1 && position === chain.length - 1,
        );
      });
    });
  }

  readList(
    withoutHereDocumentBodies(command),
    { from: "exit" },
    { errexit: false, pipefail: false },
    true,
  );
  // A check this reading missed has no known result.
  if (analyzeShellCommand(command).checks.some((kind) => !kinds.has(kind))) checks.push(NOWHERE);
  if (unread.size > 0) summaryIsWhole = false;
  const oneTestRun = summaryIsWhole && checks.length === 1 && kinds.size === 1 && kinds.has("test");
  return { checks, printed, oneTestRun, shared, ending };
}

const PROOF_CACHE_LIMIT = 5_000;
const proofsByCommand = new Map<string, CheckProofs>();

/** Remembered by the command's text, which never changes. */
function checkProofs(command: string): CheckProofs {
  const cached = proofsByCommand.get(command);
  if (cached) return cached;
  const proofs = readProofs(command);
  if (proofsByCommand.size >= PROOF_CACHE_LIMIT) proofsByCommand.clear();
  proofsByCommand.set(command, proofs);
  return proofs;
}

/** Whether the end of the output shows that every test passed. "tail" can cut
 *  the line that says otherwise, so the lines around the counts must be there. */
function allTestsPassed(output: string): boolean {
  const lines = output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const summaries = lines.flatMap((line, index) =>
    /^Tests:?\s+.*(?:\(\d+\)|\b\d+ total)$/u.test(line) ? [index] : [],
  );
  if (summaries.length > 0) {
    // The next package of several can fail without printing any counts.
    if (lines.slice(summaries.at(-1)!).some((line) => /^(?:npm )?(?:error|ERR!)/iu.test(line))) {
      return false;
    }
    return summaries.every((index) => {
      const line = lines[index]!;
      // A run that was stopped partway counts fewer tests than its total.
      const total = Number(/(\d+)(?:\)| total)$/u.exec(line)![1]);
      const counted = [...line.matchAll(/(\d+) (?:passed|skipped|todo)\b/gu)];
      return (
        /^Test (?:Files|Suites:)\s/u.test(lines[index - 1] ?? "") &&
        /^(?:Start at|Snapshots:|Time:)/u.test(lines[index + 1] ?? "") &&
        /\b[1-9]\d* passed\b/u.test(line) &&
        counted.reduce((sum, match) => sum + Number(match[1]), 0) === total
      );
    });
  }
  const last = lines.at(-1) ?? "";
  // pytest prints a missed coverage target between its progress and this line.
  if (/^(?:=+ )?[1-9]\d* passed\b.* in [\d.]+s\b/u.test(last)) {
    return lines.some((line) => line.endsWith("[100%]"));
  }
  return last.startsWith("test result: ok. ");
}

/** Exits 1 when it finds nothing. */
const SEARCH = /^(?:\S*\/)?(?:[ef]?grep|rg)\s/u;
/** Claude reports exit 1 from these as an answer, not as a failure, also when
 *  the check before them set it: "npm test && grep TODO a.ts". */
const EXIT_1_IS_AN_ANSWER = /^(?:\S*\/)?(?:[ef]?grep|rg|find|diff|test|\[|git\s+(?:diff|grep))\s/u;

/** Whether the checks a command ran passed, going by an exit code that is
 *  their own, else by what they printed. */
export function checkVerdict(input: {
  readonly command: string;
  readonly failed: boolean;
  readonly exitCode: number | undefined;
  readonly output: string | undefined;
  /** What it printed says that a check failed. */
  readonly saysFailed: boolean;
}): CheckVerdict {
  const { command } = input;
  const output = input.output ? stripTerminalControlSequences(input.output) : "";
  const proofs = checkProofs(command);
  const commandFailed = input.failed || (input.exitCode ?? 0) !== 0;

  const verdicts = proofs.checks.map((proof): CheckVerdict => {
    if (proof.from === "nowhere") return "unconfirmed";
    if (proof.from === "exit") {
      if (!commandFailed) {
        const unsaid = input.exitCode === undefined && EXIT_1_IS_AN_ANSWER.test(proofs.ending);
        return unsaid ? "unconfirmed" : "passed";
      }
      // 141 is a pipe that closed early ("npm test | head").
      const notItsOwn =
        proofs.shared.has(proof) || input.exitCode === 141 || SAFE_ONE_FAILED.test(output);
      return notItsOwn ? "unconfirmed" : "failed";
    }
    const lines = output
      .split(/\r?\n/u)
      .flatMap((line) => new RegExp(proof.pattern, "u").exec(line.trim())?.[1] ?? []);
    // Kept output starts partway through, so a missing line shifts the rest.
    if (lines.length !== proofs.printed.get(proof.pattern)) return "unconfirmed";
    if (Number(lines[proof.nth]) === 0) return "passed";
    return proofs.shared.has(proof) ? "unconfirmed" : "failed";
  });
  if (verdicts.includes("failed")) return "failed";
  if (verdicts.length > 0 && !verdicts.includes("unconfirmed")) return "passed";
  if (input.saysFailed) return "failed";
  return proofs.oneTestRun && allTestsPassed(output) ? "passed" : "unconfirmed";
}

/** Whether a nonzero exit only says that a closing search found nothing. */
export function endsInEmptySearch(command: string): boolean {
  return SEARCH.test(checkProofs(command).ending);
}
