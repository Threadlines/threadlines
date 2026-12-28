/**
 * OpenCodeReadOnlyShell — which shell commands only look around the project.
 *
 * In Auto-accept edits, OpenCode asks before every shell command, also `ls`
 * and `git status`. Its own rules can't tell those apart from commands that
 * change something: they match text, so "`git log *`" also covers
 * `git log --output=file`. This module reads the command as a shell would and
 * answers one question: does every part of it only print something?
 *
 * It says yes to a short list and nothing else. A command, option or character
 * it doesn't know means "ask the user", so a gap here costs a click, never a
 * change. Options are allowed by name rather than refused by name, because
 * tools accept shortened ones (`--outp` for `--output`).
 *
 * The words alone don't settle where a path leads or what the user's own rules
 * say; `resolveReadOnlyShellPaths` and the adapter answer those.
 *
 * @module provider/opencode/OpenCodeReadOnlyShell
 */
// @effect-diagnostics nodeBuiltinImport:off
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import * as NodePath from "node:path";

export interface ReadOnlyShellCommand {
  /** The folder it goes to before anything else (`cd /the/project && ls`), if any. */
  readonly folder: string | null;
  /** Every word that could name a file or folder, as written. */
  readonly paths: ReadonlyArray<string>;
  /** Of those, the ones whose contents could be printed. */
  readonly reads: ReadonlyArray<string>;
  /** Text searched for through whole folders. */
  readonly searches: ReadonlyArray<string>;
  /** Environment variables its commands take more options from, if the user has set them. */
  readonly optionVariables: ReadonlyArray<string>;
  /** Git runs programs its config names, so the adapter checks who can edit that. */
  readonly usesGit: boolean;
}

/** Characters that mean only themselves outside quotes, in every POSIX shell. */
const PLAIN_CHARACTER = /[A-Za-z0-9_@%+=:,./-]/;
/** Output thrown away, or errors sent along with the output. Nothing else is redirected. */
const HARMLESS_REDIRECT = /(?:[12]?>[ \t]*\/dev\/null|2>&1)(?=[ \t;|&\n]|$)/y;
const SEPARATOR = /&&|\|\||[|;\n]/y;

interface SimpleCommands {
  readonly commands: ReadonlyArray<ReadonlyArray<string>>;
  /** What stands between each command and the next. */
  readonly separators: ReadonlyArray<string>;
}

/**
 * The simple commands of a command line, as words, or null when it uses
 * anything beyond plain words, quotes, pipes and `&&`, `||`, `;`: variables,
 * substitutions, wildcards, redirects to files, background jobs, comments.
 */
function parseSimpleCommands(source: string): SimpleCommands | null {
  const text = source.replace(/^[ \t\n]+|[ \t\n]+$/g, "");
  const commands: Array<Array<string>> = [[]];
  const separators: Array<string> = [];
  let index = 0;
  while (index < text.length) {
    if (text[index] === " " || text[index] === "\t") {
      index += 1;
      continue;
    }
    HARMLESS_REDIRECT.lastIndex = index;
    const redirect = HARMLESS_REDIRECT.exec(text);
    if (redirect) {
      index += redirect[0].length;
      continue;
    }
    SEPARATOR.lastIndex = index;
    const separator = SEPARATOR.exec(text);
    if (separator) {
      commands.push([]);
      separators.push(separator[0]);
      index += separator[0].length;
      continue;
    }
    const word = readWord(text, index);
    if (word === null) return null;
    commands.at(-1)!.push(word.value);
    index = word.end;
  }
  return commands.every((words) => words.length > 0) ? { commands, separators } : null;
}

/**
 * The folder a command line goes to first, or null when it asks for anything
 * else of `cd`. The path is absolute, because `CDPATH` can send a relative one
 * elsewhere. And `&&` follows: after a pipe, or a `cd` that failed, the rest
 * would run in the folder it started in.
 */
function readFirstFolder({ commands, separators }: SimpleCommands): string | null {
  const [program, folder, ...more] = commands[0]!;
  if (program !== "cd" || more.length > 0 || separators[0] !== "&&") return null;
  return folder?.startsWith("/") ? folder : null;
}

function readWord(
  text: string,
  start: number,
): { readonly value: string; readonly end: number } | null {
  // zsh reads a leading = as a program's path.
  if (text[start] === "=") return null;
  // `find . ! -name x`: a lone ! is a word.
  if (text[start] === "!" && /^![ \t]/.test(text.slice(start, start + 2))) {
    return { value: "!", end: start + 1 };
  }
  let value = "";
  let index = start;
  while (index < text.length) {
    const character = text[index]!;
    if (character === "'") {
      const end = text.indexOf("'", index + 1);
      const quoted = text.slice(index + 1, end);
      // Shells disagree on a backslash before the closing quote.
      if (end === -1 || quoted.endsWith("\\") || !isPrintable(quoted)) return null;
      value += quoted;
      index = end + 1;
    } else if (character === '"') {
      const quoted = readDoubleQuoted(text, index + 1);
      if (quoted === null) return null;
      value += quoted.value;
      index = quoted.end;
    } else if (character === "\\") {
      const escaped = text[index + 1];
      if (escaped === undefined || !/[!-/:-@[-`{-~ ]/.test(escaped)) return null;
      value += escaped;
      index += 2;
    } else if (PLAIN_CHARACTER.test(character) || (character === "~" && value === "HEAD")) {
      // `HEAD~1` is itself; elsewhere a ~ can be the home folder or a zsh pattern.
      value += character;
      index += 1;
    } else if (/[ \t\n;|>&]/.test(character)) {
      // `3>/dev/null` is all redirect, so the 3 is no word the command gets.
      if (character === ">" && /^\d+$/.test(text.slice(start, index))) return null;
      break;
    } else {
      return null;
    }
  }
  return index > start ? { value, end: index } : null;
}

function readDoubleQuoted(
  text: string,
  start: number,
): { readonly value: string; readonly end: number } | null {
  let value = "";
  for (let index = start; index < text.length; index += 1) {
    const character = text[index]!;
    if (character === '"') return isPrintable(value) ? { value, end: index + 1 } : null;
    if (character === "$" || character === "`" || character === "!") return null;
    if (character === "\\") {
      const escaped = text[index + 1];
      if (escaped === undefined || escaped === "`" || escaped === "!") return null;
      if (escaped === '"' || escaped === "\\" || escaped === "$") {
        value += escaped;
        index += 1;
        continue;
      }
    }
    value += character;
  }
  return null;
}

/** No control characters: a newline or an escape sequence has no place in a path or pattern here. */
function isPrintable(value: string): boolean {
  // oxlint-disable-next-line no-control-regex
  return !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * The options a command may be given. Any other option means asking.
 *
 * An option listed with a value has to need one in every version of the tool.
 * Were it optional (git's `-U`), the tool would read the next word by itself,
 * as an option nobody checked. So a value may not look like an option either.
 * None of these values names a file, so nobody looks them up as one.
 */
interface Options {
  /** One-letter options without a value; they can be written together (`-la`). */
  readonly letters?: string;
  /** One-letter options that take a number, attached or as the next word. */
  readonly numberLetters?: string;
  /** One-letter options that take any value, attached or as the next word. */
  readonly valueLetters?: string;
  /** One-letter options that stand alone, with their value as the next word (`-L 2`). */
  readonly aloneLetters?: string;
  readonly long?: ReadonlyArray<string>;
  /** Long options written with their value attached (`--format=%h`). */
  readonly longWithValue?: ReadonlyArray<string>;
  /** Long options that always take a value, also as the next word. */
  readonly longWithNextValue?: ReadonlyArray<string>;
  /** Short options allowed only written just like this (`-uno`). */
  readonly whole?: ReadonlyArray<string>;
  /** A count written as an option (`-20`). */
  readonly count?: boolean;
  /** Every version of the tool also reads options after its first file. */
  readonly optionsAnywhere?: boolean;
}

interface ParsedArguments {
  /**
   * The words that may be files. After the first one, macOS's tools take every
   * word for a file, options and their values too: `cut -c 1- a -d .env` prints
   * `.env`, and `uniq a -c` writes to a file named `-c`. Linux's tools go on
   * reading options there. So those words count as files, and also have to be
   * options the tool may be given.
   */
  readonly operands: ReadonlyArray<string>;
  readonly values: ReadonlyArray<string>;
  /** The options that were given a value, with it. */
  readonly options: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

function parseArguments(args: ReadonlyArray<string>, options: Options): ParsedArguments | null {
  const operands: Array<string> = [];
  const given: Array<{ readonly name: string; readonly value: string }> = [];
  let firstOperand = args.length;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      const rest = args.slice(index + 1);
      // Old versions of some tools go on reading options here.
      if (rest.some((word) => /^[-+]/.test(word))) return null;
      operands.push(...rest);
      firstOperand = Math.min(firstOperand, index + 1);
      break;
    }
    if (arg === "-" || !arg.startsWith("-")) {
      // `tail +1f` is an old way to write an option.
      if (arg.startsWith("+")) return null;
      operands.push(arg);
      firstOperand = Math.min(firstOperand, index);
      continue;
    }
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const name = equals === -1 ? arg : arg.slice(0, equals);
      if (equals !== -1) {
        if (!options.longWithValue?.includes(name) && !options.longWithNextValue?.includes(name)) {
          return null;
        }
        given.push({ name, value: arg.slice(equals + 1) });
      } else if (options.longWithNextValue?.includes(name)) {
        const next = args[(index += 1)];
        if (next === undefined || next.startsWith("-")) return null;
        given.push({ name, value: next });
      } else if (!options.long?.includes(name)) {
        return null;
      }
      continue;
    }
    if (options.whole?.includes(arg) || (options.count && /^-\d+$/.test(arg))) continue;
    if (arg.length === 2 && options.aloneLetters?.includes(arg[1]!)) {
      const value = args[(index += 1)];
      if (value === undefined || value.startsWith("-")) return null;
      given.push({ name: arg[1]!, value });
      continue;
    }
    for (let at = 1; at < arg.length; at += 1) {
      const letter = arg[at]!;
      if (options.letters?.includes(letter)) continue;
      const takesNumber = options.numberLetters?.includes(letter) === true;
      if (!takesNumber && !options.valueLetters?.includes(letter)) return null;
      const attached = arg.slice(at + 1);
      const value = attached.length > 0 ? attached : args[(index += 1)];
      if (value === undefined || value.startsWith("-")) return null;
      if (takesNumber && !/^\+?\d+$/.test(value)) return null;
      given.push({ name: letter, value });
      break;
    }
  }
  return {
    operands: options.optionsAnywhere ? operands : args.slice(firstOperand),
    values: given.map((option) => option.value),
    options: given,
  };
}

type Uses = Omit<ReadOnlyShellCommand, "folder" | "usesGit" | "optionVariables"> &
  Partial<Pick<ReadOnlyShellCommand, "usesGit" | "optionVariables">>;
type Reader = (args: ReadonlyArray<string>) => Uses | null;

const NOTHING: Uses = { paths: [], reads: [], searches: [] };

/** Prints names or text only: its words may be paths, but no file's contents come out. */
const lists =
  (options: Options): Reader =>
  (args) => {
    const parsed = parseArguments(args, options);
    if (parsed === null) return null;
    return { ...NOTHING, paths: parsed.operands };
  };

/** Prints what is in the files it is given. */
const reads =
  (options: Options, maxOperands = Number.POSITIVE_INFINITY): Reader =>
  (args) => {
    const parsed = parseArguments(args, options);
    if (parsed === null || parsed.operands.length > maxOperands) return null;
    return { ...NOTHING, paths: parsed.operands, reads: parsed.operands };
  };

/**
 * The words of a search that may name files. Its pattern, the first word, is
 * text: `rg '/api/users' src` stays in the project. With `-e` or `--files` the
 * first word is a file too, so then every word counts.
 */
function searchedFiles(
  args: ReadonlyArray<string>,
  parsed: ParsedArguments,
): ReadonlyArray<string> {
  const startsWithPattern =
    !args.includes("--files") && !parsed.options.some(({ name }) => name === "e");
  return parsed.operands.slice(startsWithPattern ? 1 : 0);
}

const GREP_OPTIONS: Options = {
  // Not -r: unlike rg it goes into ignored and hidden files, .env among them.
  letters: "nilcvwxohHsqFEGP",
  numberLetters: "ABCm",
  valueLetters: "e",
  long: ["--color", "--line-number", "--ignore-case", "--files-with-matches", "--count"],
  longWithValue: ["--color"],
};

const grep: Reader = (args) => {
  const parsed = parseArguments(args, GREP_OPTIONS);
  if (parsed === null) return null;
  const files = searchedFiles(args, parsed);
  // macOS's grep still reads this one.
  return { ...NOTHING, paths: files, reads: files, optionVariables: ["GREP_OPTIONS"] };
};

const RG_OPTIONS: Options = {
  // Not --hidden, --no-ignore or -u, which reach .env; not --pre, which runs a program.
  letters: "nilcvwxoHINsSFqpU",
  numberLetters: "ABCm",
  valueLetters: "egtT",
  long: [
    "--files",
    "--line-number",
    "--no-line-number",
    "--ignore-case",
    "--smart-case",
    "--fixed-strings",
    "--files-with-matches",
    "--count",
    "--no-heading",
    "--heading",
    "--multiline",
    "--only-matching",
    "--word-regexp",
    "--stats",
  ],
  longWithNextValue: ["--glob", "--type", "--type-not", "--max-count", "--max-depth", "--context"],
  longWithValue: ["--color", "--sort"],
  optionsAnywhere: true,
};

/**
 * A `-g` filter overrides what rg otherwise skips: `-g '*.local'` reaches an
 * ignored `.env.local`. So one may leave files out, or name code files, whose
 * endings no secrets file has.
 */
const CODE_ENDING =
  "(?:tsx?|jsx?|[cm][jt]s|css|scss|html|mdx?|vue|svelte|astro|py|rs|go|rb|java|kt|swift|php|cs|cc?|cpp|hh?|hpp)";
const CODE_FILE_GLOB = new RegExp(
  `^(?:[\\w./*-]*/)?\\*\\.(?:${CODE_ENDING}|\\{${CODE_ENDING}(?:,${CODE_ENDING})*\\})$`,
);
const CODE_FILE_TYPE = /^(?:ts|js|css|html|md|py|rust|go|ruby|java|kotlin|swift|php|cs|c|cpp)$/;

const ripgrep: Reader = (args) => {
  const parsed = parseArguments(args, RG_OPTIONS);
  if (parsed === null) return null;
  const onlyCode = parsed.options.every(({ name, value }) => {
    if (name === "g" || name === "--glob")
      return value.startsWith("!") || CODE_FILE_GLOB.test(value);
    return name === "t" || name === "--type" ? CODE_FILE_TYPE.test(value) : true;
  });
  if (!onlyCode) return null;
  const files = searchedFiles(args, parsed);
  return {
    paths: files,
    reads: files,
    searches: [...parsed.operands, ...parsed.values],
    optionVariables: ["RIPGREP_CONFIG_PATH"],
  };
};

const FIND_TESTS = new Set(["-empty", "-prune", "-print", "-print0", "-not", "!", "-o", "-or"]);
const FIND_GROUPS = new Set(["-a", "-and", "(", ")"]);
const FIND_TESTS_WITH_VALUE = new Set([
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-type",
  "-maxdepth",
  "-mindepth",
  "-size",
  "-mtime",
  "-mmin",
]);

const find: Reader = (args) => {
  const paths: Array<string> = [];
  let index = 0;
  while (index < args.length && !/^[-(!]/.test(args[index]!)) {
    paths.push(args[index]!);
    index += 1;
  }
  for (; index < args.length; index += 1) {
    const arg = args[index]!;
    if (FIND_TESTS.has(arg) || FIND_GROUPS.has(arg)) continue;
    if (!FIND_TESTS_WITH_VALUE.has(arg)) return null;
    const value = args[(index += 1)];
    if (value === undefined) return null;
    paths.push(value);
  }
  return { ...NOTHING, paths };
};

/** Only `sed -n '10,20p' file`: any other script can write files or run commands. */
const sed: Reader = (args) => {
  const [flag, script, ...files] = args;
  if (flag !== "-n" || script === undefined || !/^\d+(?:,(?:\d+|\$))?p$/.test(script)) return null;
  if (files.some((file) => file.startsWith("-"))) return null;
  return { ...NOTHING, paths: files, reads: files };
};

const GIT_LOG_OPTIONS: Options = {
  letters: "psziw",
  numberLetters: "n",
  valueLetters: "SG",
  count: true,
  long: [
    "--oneline",
    "--stat",
    "--shortstat",
    "--numstat",
    "--name-only",
    "--name-status",
    "--patch",
    "--no-patch",
    "--graph",
    "--all",
    "--decorate",
    "--no-decorate",
    "--merges",
    "--no-merges",
    "--first-parent",
    "--reverse",
    "--follow",
    "--summary",
    "--cached",
    "--staged",
    "--merge-base",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--abbrev-commit",
    "--ignore-all-space",
    "--ignore-space-change",
    "--exit-code",
    "--quiet",
  ],
  longWithValue: [
    "--format",
    "--pretty",
    "--date",
    "--since",
    "--until",
    "--after",
    "--before",
    "--author",
    "--grep",
    "--max-count",
    "--skip",
    "--unified",
    "--stat",
    "--diff-filter",
    "--decorate",
    "--color",
    "--abbrev",
  ],
};

/** `%G?` and `%(signature)` have git start gpg to check who signed a commit. */
const GIT_FORMAT_CHECKS_SIGNATURE = /%(?:[-+ ]?G|\(\*?signature)/;

const git =
  (options: Options, rules: { readonly operands: boolean }): Reader =>
  (args) => {
    const parsed = parseArguments(args, { ...options, optionsAnywhere: true });
    if (parsed === null || (!rules.operands && parsed.operands.length > 0)) return null;
    // `HEAD:.env` names a file inside a commit, which no path check sees.
    if (parsed.operands.some((operand) => operand.includes(":"))) return null;
    if (parsed.values.some((value) => GIT_FORMAT_CHECKS_SIGNATURE.test(value))) return null;
    return { ...NOTHING, paths: parsed.operands, reads: parsed.operands, usesGit: true };
  };

const GIT_COMMANDS = new Map<string, Reader>([
  [
    "status",
    git(
      {
        letters: "sbuz",
        whole: ["-uno", "-uall", "-unormal"],
        long: ["--short", "--branch", "--porcelain", "--long", "--show-stash", "--ignored"],
        longWithValue: ["--porcelain", "--untracked-files"],
      },
      { operands: true },
    ),
  ],
  ["diff", git(GIT_LOG_OPTIONS, { operands: true })],
  ["log", git(GIT_LOG_OPTIONS, { operands: true })],
  ["show", git(GIT_LOG_OPTIONS, { operands: true })],
  [
    "branch",
    // With a name it creates or moves a branch, so it may only be asked to list.
    git(
      {
        letters: "avr",
        long: ["--all", "--list", "--remotes", "--show-current", "--verbose", "--no-color"],
        longWithValue: ["--format", "--sort"],
      },
      { operands: false },
    ),
  ],
  ["remote", git({ letters: "v", long: ["--verbose"] }, { operands: false })],
  [
    "rev-parse",
    git(
      {
        long: [
          "--show-toplevel",
          "--abbrev-ref",
          "--short",
          "--verify",
          "--git-dir",
          "--is-inside-work-tree",
          "--show-prefix",
        ],
      },
      { operands: true },
    ),
  ],
  [
    "ls-files",
    git(
      {
        letters: "comdsz",
        long: ["--cached", "--others", "--modified", "--deleted", "--exclude-standard"],
      },
      { operands: true },
    ),
  ],
  [
    "blame",
    git({ letters: "wls", valueLetters: "L", longWithValue: ["--date"] }, { operands: true }),
  ],
  [
    "describe",
    git({ long: ["--tags", "--always", "--dirty", "--all", "--long"] }, { operands: true }),
  ],
  ["merge-base", git({ long: ["--is-ancestor"] }, { operands: true })],
]);

const COMMANDS = new Map<string, Reader>([
  ["pwd", (args) => (args.length === 0 ? NOTHING : null)],
  ["true", (args) => (args.length === 0 ? NOTHING : null)],
  ["echo", () => NOTHING],
  ["which", (args) => (args.every((arg) => /^[\w.+-]+$/.test(arg)) ? NOTHING : null)],
  [
    "ls",
    lists({
      letters: "alAhtrSR1Fdgpisnocxm",
      long: ["--all", "--almost-all", "--human-readable", "--group-directories-first", "--color"],
      longWithValue: ["--color", "--sort"],
    }),
  ],
  [
    "tree",
    lists({
      letters: "adfishpC",
      // tree reads `-Lo 1 x` as `-L 1 -o x`, which writes to x.
      aloneLetters: "LIP",
      long: ["--dirsfirst", "--noreport", "--gitignore", "--prune"],
    }),
  ],
  ["du", lists({ letters: "shackm", numberLetters: "d", longWithValue: ["--max-depth"] })],
  ["find", find],
  ["cat", reads({ letters: "nbsevtA" })],
  ["nl", reads({ valueLetters: "bw" })],
  ["head", reads({ letters: "qv", numberLetters: "nc", count: true })],
  ["tail", reads({ letters: "qvr", numberLetters: "nc", count: true })],
  ["wc", reads({ letters: "lwcmL" })],
  ["sort", reads({ letters: "nrufhVbg", valueLetters: "kt" })],
  // Its second file is where it writes.
  ["uniq", reads({ letters: "cdui" }, 1)],
  ["cut", reads({ letters: "s", valueLetters: "dfcb" })],
  ["sed", sed],
  ["grep", grep],
  ["egrep", grep],
  ["fgrep", grep],
  ["rg", ripgrep],
  [
    "git",
    (args) => {
      const [subcommand, ...rest] = args[0] === "--no-pager" ? args.slice(1) : args;
      return GIT_COMMANDS.get(subcommand ?? "")?.(rest) ?? null;
    },
  ],
]);

/** What a command that only looks around touches, or null when the user should be asked. */
export function parseReadOnlyShellCommand(command: string): ReadOnlyShellCommand | null {
  const parsed = parseSimpleCommands(command);
  if (parsed === null) return null;
  const folder = readFirstFolder(parsed);
  const paths: Array<string> = [];
  const contents: Array<string> = [];
  const searches: Array<string> = [];
  let usesGit = false;
  const optionVariables: Array<string> = [];
  // Any other `cd` isn't on the list, so it asks.
  for (const [program, ...args] of parsed.commands.slice(folder === null ? 0 : 1)) {
    const uses = COMMANDS.get(program!)?.(args) ?? null;
    if (uses === null) return null;
    paths.push(...uses.paths);
    contents.push(...uses.reads);
    searches.push(...uses.searches);
    usesGit ||= uses.usesGit === true;
    optionVariables.push(...(uses.optionVariables ?? []));
  }
  return { folder, paths, reads: contents, searches, usesGit, optionVariables };
}

function isInside(root: string, path: string): boolean {
  const relative = NodePath.relative(root, path);
  return (
    relative !== ".." && !relative.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(relative)
  );
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** The path with its links followed, as far as it exists. Any other trouble throws. */
async function followLinks(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
    return NodePath.join(await followLinks(NodePath.dirname(path)), NodePath.basename(path));
  }
}

async function readIfThere(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (!isMissing(error)) throw error;
    return "";
  }
}

/** Settings that make git read another config, run a program, or work on another folder. */
const GIT_CONFIG_REACHES_OUT =
  /(?:^|\])[ \t]*(?:\[[ \t]*include|(?:external|textconv|command|clean|process|program|worktree)[ \t]*=|fsmonitor[ \t]*=(?![ \t]*(?:true|false)[ \t]*$))/im;

/**
 * Whether the repository's config leaves git to itself. What it names can lie in
 * the project, where the agent edits without asking. Submodules have configs of
 * their own, so with those the answer is no. Throws without a repository.
 */
async function gitKeepsToItself(root: string): Promise<boolean> {
  let gitFolder = NodePath.join(root, ".git");
  if (!(await stat(gitFolder)).isDirectory()) {
    // In a worktree, .git is a file that points at the folder.
    const target = /^gitdir: (.+)/.exec(await readFile(gitFolder, "utf8"))?.[1];
    if (target === undefined) return false;
    gitFolder = NodePath.resolve(root, target.trim());
  }
  const shared = (await readIfThere(NodePath.join(gitFolder, "commondir"))).trim();
  const [submodules, ...configs] = await Promise.all([
    readdir(NodePath.resolve(gitFolder, shared)).then((names) => names.includes("modules")),
    readFile(NodePath.resolve(gitFolder, shared, "config"), "utf8"),
    readIfThere(NodePath.join(gitFolder, "config.worktree")),
  ]);
  return !submodules && !configs.some((config) => GIT_CONFIG_REACHES_OUT.test(config));
}

/**
 * Where each word leads, relative to the project: as written, and with links
 * followed. Null when one leads outside the project, or can't be followed.
 *
 * Git runs in the project folder itself, where its config is the project's own:
 * a folder the agent made elsewhere could carry a config of its own.
 */
export async function resolveReadOnlyShellPaths(input: {
  /** The project folder, links already followed. */
  readonly root: string;
  /** The folder the command starts in. */
  readonly cwd: string;
  /** The folder it goes to first; the rest runs there. Only the project folder will do. */
  readonly folder: string | null;
  readonly words: ReadonlyArray<string>;
  readonly usesGit: boolean;
}): Promise<ReadonlyMap<string, ReadonlyArray<string>> | null> {
  const resolved = new Map<string, ReadonlyArray<string>>();
  try {
    let cwd = await realpath(input.cwd);
    if (!isInside(input.root, cwd)) return null;
    if (input.folder !== null) {
      // The shell and the file system disagree on `..` after a link.
      if (input.folder.split("/").includes("..")) return null;
      cwd = await realpath(input.folder);
      if (cwd !== input.root) return null;
    }
    if (input.usesGit) {
      if (cwd !== input.root || !(await gitKeepsToItself(cwd))) return null;
    }
    for (const word of input.words) {
      if (word.split("/").includes("..")) return null;
      const path = NodePath.resolve(cwd, word);
      const real = await followLinks(path);
      if (!isInside(input.root, path) || !isInside(input.root, real)) return null;
      resolved.set(
        word,
        [path, real].map((target) => NodePath.relative(input.root, target)),
      );
    }
    return resolved;
  } catch {
    return null;
  }
}
