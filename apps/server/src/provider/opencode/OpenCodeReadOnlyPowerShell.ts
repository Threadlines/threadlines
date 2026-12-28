/**
 * OpenCodeReadOnlyPowerShell — which PowerShell commands only look around.
 *
 * The Windows side of OpenCodeReadOnlyShell: OpenCode runs commands in
 * PowerShell there, which splits words, names commands and passes files along
 * in its own way. The same rule holds. It says yes to a short list, and a
 * command, option or character it doesn't know means "ask the user".
 *
 * The list has PowerShell's own commands and no programs, not even git or rg.
 * Windows hands a program its arguments as one text, which each splits its own
 * way (Windows PowerShell leaves out the quotes in it), and one started
 * through a `.cmd` file has cmd read them again. PowerShell looks up its own
 * names first, so no file in the project can stand in for one of these.
 *
 * @module provider/opencode/OpenCodeReadOnlyPowerShell
 */
import type { ReadOnlyShellCommand } from "./OpenCodeReadOnlyShell.ts";

interface Word {
  /** More than one for a list (`Name, Length`). */
  readonly values: ReadonlyArray<string>;
  /** Written without quotes, so a leading dash makes it an option. */
  readonly bare: boolean;
}

/** Characters that mean only themselves in an argument. The path check deals with `*` and `?`. */
const BARE_TEXT = /[A-Za-z0-9_%+=:./\\*?-]+/y;
/** PowerShell also takes curly quotes for quotes, so text with one in it isn't read. */
const SINGLE_QUOTED = /'((?:[^'\u2018-\u201b]|'')*)'/y;
/** No variables, escapes or doubled quotes. */
const DOUBLE_QUOTED = /"([^"`$\u201c-\u201e]*)"/y;
/** Output thrown away, or errors sent along with the output. Nothing else is redirected. */
const HARMLESS_REDIRECT = /(?:[1-6*]?>[ \t]*\$null|2>&1)(?=[ \t\r\n;|]|$)/iy;
const SEPARATOR = /&&|\|\||\r\n|[|;\r\n]/y;
/** Not a `>`: PowerShell reads `a>b` as one word. */
const WORD_END = /[ \t\r\n;|&,]/;

function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function readValue(
  text: string,
  index: number,
): { readonly value: string; readonly bare: boolean; readonly end: number } | null {
  const bare = matchAt(BARE_TEXT, text, index);
  const quoted = matchAt(SINGLE_QUOTED, text, index) ?? matchAt(DOUBLE_QUOTED, text, index);
  const match = bare ?? quoted;
  if (match === null) return null;
  const end = index + match[0].length;
  // PowerShell reads `'a'b` as two words, and `a'b'` as one.
  if (end < text.length && !WORD_END.test(text[end]!)) return null;
  const value = bare
    ? bare[0]
    : match[0].startsWith("'")
      ? match[1]!.replaceAll("''", "'")
      : match[1]!;
  // oxlint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(value) ? null : { value, bare: bare !== null, end };
}

function skipSpaces(text: string, index: number): number {
  let at = index;
  while (text[at] === " " || text[at] === "\t") at += 1;
  return at;
}

function readWord(
  text: string,
  start: number,
): { readonly word: Word; readonly end: number } | null {
  const first = readValue(text, start);
  if (first === null) return null;
  const values = [first.value];
  let end = first.end;
  for (;;) {
    const comma = skipSpaces(text, end);
    if (text[comma] !== ",") break;
    const next = readValue(text, skipSpaces(text, comma + 1));
    // An option is never part of a list.
    if (next === null || [first, next].some(({ bare, value }) => bare && value.startsWith("-"))) {
      return null;
    }
    values.push(next.value);
    end = next.end;
  }
  return { word: { values, bare: first.bare && values.length === 1 }, end };
}

/**
 * The commands of a command line, grouped into pipelines, or null when it uses
 * anything beyond plain words, quotes, lists, pipes and `;`, `&&`, `||`: variables,
 * script blocks, parentheses, redirects to files, comments.
 */
function parsePipelines(source: string): ReadonlyArray<ReadonlyArray<ReadonlyArray<Word>>> | null {
  const text = source.trim();
  const pipelines: Array<Array<Array<Word>>> = [[[]]];
  let index = 0;
  while ((index = skipSpaces(text, index)) < text.length) {
    const redirect = matchAt(HARMLESS_REDIRECT, text, index);
    if (redirect) {
      index += redirect[0].length;
      continue;
    }
    const separator = matchAt(SEPARATOR, text, index);
    if (separator) {
      if (separator[0] === "|") pipelines.at(-1)!.push([]);
      else pipelines.push([[]]);
      index += separator[0].length;
      continue;
    }
    const read = readWord(text, index);
    if (read === null) return null;
    pipelines.at(-1)!.at(-1)!.push(read.word);
    index = read.end;
  }
  return pipelines.flat().every((words) => words.length > 0) ? pipelines : null;
}

/** A file or folder, in a spelling Windows has one reading of. */
function isPlainPath(path: string, options: { readonly literal: boolean }): boolean {
  const rest = path.replace(/^[A-Za-z]:(?=[\\/])/, "");
  // A `:` names another drive (`Env:`) or a stream of the file, a `~` the home
  // folder or a short name (`ENV~1` is `.env`).
  if (rest === "" || /[<>:"|?*~]/.test(rest)) return false;
  if (!options.literal && /[[\]`]/.test(rest)) return false;
  // Two slashes in front reach another computer.
  if (/^[\\/]{2}/.test(rest)) return false;
  // Windows drops a closing dot or space, so `.env.` is `.env`. This leaves out `..` too.
  return rest.split(/[\\/]/).every((part) => part === "." || !/[. ]$/.test(part));
}

/** Properties that are plain text or numbers. `Parent` and `Directory` are folders to go on from. */
const PLAIN_PROPERTY =
  /^(?:name|fullname|basename|extension|length|mode|count|lines|line|linenumber|path|filename|lastwritetime|creationtime)$/i;

const VALUES = {
  path: (value: string) => isPlainPath(value, { literal: false }),
  literalPath: (value: string) => isPlainPath(value, { literal: true }),
  /** A file name pattern (`*.ts`), which leads to no other folder. */
  filter: (value: string) => /^[\w .*?@()+-]+$/.test(value) && !value.includes(".."),
  number: (value: string) => /^\d{1,9}$/.test(value),
  name: (value: string) => /^[\w.*-]+$/.test(value),
  plainProperty: (value: string) => PLAIN_PROPERTY.test(value),
  onError: (value: string) => /^(?:silentlycontinue|ignore|continue|stop)$/i.test(value),
  text: () => true,
};

type Kind = keyof typeof VALUES | "switch";

interface Command {
  /** Its options, in lower case. PowerShell also takes shortened ones; those ask. */
  readonly options: Readonly<Record<string, Kind>>;
  /** The options that words without a name are for, in order. */
  readonly order: ReadonlyArray<string>;
  /** Options PowerShell has none of, so it prints an error and runs nothing. No need to ask. */
  readonly unknown?: RegExp;
  /** Words without a name are all for the last of those (`echo a b`). */
  readonly takesRest?: boolean;
  /** Prints what is in the files it is given. */
  readonly reads?: boolean;
  /**
   * What it may be piped. Commands that take files take them from a pipe as
   * well (`Get-ChildItem -Force | Select-String KEY` reads every file), so one of
   * those takes text or nothing.
   */
  readonly takes: "nothing" | "text" | "anything";
  /** What it passes on. Whatever isn't sure to be text can name a file. */
  readonly gives: "text" | "objects" | "what it took";
}

const switches = (...names: ReadonlyArray<string>): Record<string, Kind> =>
  Object.fromEntries(names.map((name) => [name, "switch"]));

const PATHS: Record<string, Kind> = { path: "path", literalpath: "literalPath" };

const GET_CHILD_ITEM: Command = {
  options: {
    ...PATHS,
    // Not -Recurse or -Depth, which follow a link in the project to a folder elsewhere:
    // always in Windows PowerShell, and in PowerShell 7 with -Name, -Include or -Exclude.
    ...switches("force", "name", "file", "directory", "hidden"),
    filter: "filter",
    include: "filter",
    exclude: "filter",
  },
  order: ["path", "filter"],
  // `ls -la`, out of habit from other systems. Not `-l`, `-a` or `-ah`, which it reads as its own.
  unknown: /^(?=.*l)[lah]{2,4}$/,
  takes: "nothing",
  gives: "objects",
};

const GET_CONTENT: Command = {
  options: {
    ...PATHS,
    // Not -Wait, which keeps running, or -Stream, which reads another part of the file.
    ...switches("raw", "force"),
    totalcount: "number",
    head: "number",
    first: "number",
    tail: "number",
    last: "number",
    readcount: "number",
    encoding: "name",
  },
  order: ["path"],
  reads: true,
  takes: "nothing",
  gives: "text",
};

const SELECT_STRING: Command = {
  options: {
    ...PATHS,
    ...switches("simplematch", "casesensitive", "allmatches", "notmatch", "list", "quiet"),
    pattern: "text",
    include: "filter",
    exclude: "filter",
    context: "number",
    encoding: "name",
  },
  order: ["pattern", "path"],
  reads: true,
  takes: "text",
  gives: "objects",
};

const GET_ITEM: Command = {
  options: { ...PATHS, ...switches("force") },
  order: ["path"],
  takes: "nothing",
  gives: "objects",
};

const TEST_PATH: Command = {
  options: { ...PATHS, pathtype: "name" },
  order: ["path"],
  takes: "nothing",
  gives: "text",
};

const RESOLVE_PATH: Command = {
  options: { ...PATHS, ...switches("relative") },
  order: ["path"],
  takes: "nothing",
  gives: "objects",
};

const GET_LOCATION: Command = { options: {}, order: [], takes: "nothing", gives: "objects" };

const WRITE_OUTPUT: Command = {
  options: { inputobject: "text" },
  order: ["inputobject"],
  takesRest: true,
  takes: "nothing",
  gives: "text",
};

const SELECT_OBJECT: Command = {
  options: {
    ...switches("unique"),
    property: "name",
    excludeproperty: "name",
    expandproperty: "plainProperty",
    first: "number",
    last: "number",
    skip: "number",
    skiplast: "number",
    index: "number",
  },
  order: ["property"],
  takes: "anything",
  gives: "what it took",
};

const SORT_OBJECT: Command = {
  options: { ...switches("descending", "unique", "casesensitive"), property: "name" },
  order: ["property"],
  takes: "anything",
  gives: "what it took",
};

const MEASURE_OBJECT: Command = {
  options: {
    ...switches("line", "word", "character", "sum", "average", "minimum", "maximum"),
    property: "name",
  },
  order: ["property"],
  takes: "anything",
  gives: "objects",
};

const FORMAT_TABLE: Command = {
  options: { ...switches("autosize", "wrap", "hidetableheaders"), property: "name" },
  order: ["property"],
  takes: "anything",
  gives: "objects",
};

const FORMAT_LIST: Command = {
  options: { property: "name" },
  order: ["property"],
  takes: "anything",
  gives: "objects",
};

const OUT_STRING: Command = {
  options: { ...switches("stream"), width: "number" },
  order: [],
  takes: "anything",
  gives: "text",
};

/** By name, and by the short names PowerShell has for them on Windows. */
const COMMANDS = new Map<string, Command>([
  ...["get-childitem", "ls", "dir", "gci"].map((name) => [name, GET_CHILD_ITEM] as const),
  ...["get-content", "cat", "type", "gc"].map((name) => [name, GET_CONTENT] as const),
  ...["select-string", "sls"].map((name) => [name, SELECT_STRING] as const),
  ...["get-item", "gi"].map((name) => [name, GET_ITEM] as const),
  ["test-path", TEST_PATH],
  ...["resolve-path", "rvpa"].map((name) => [name, RESOLVE_PATH] as const),
  ...["get-location", "pwd", "gl"].map((name) => [name, GET_LOCATION] as const),
  ...["write-output", "echo", "write"].map((name) => [name, WRITE_OUTPUT] as const),
  ...["select-object", "select"].map((name) => [name, SELECT_OBJECT] as const),
  ...["sort-object", "sort"].map((name) => [name, SORT_OBJECT] as const),
  ...["measure-object", "measure"].map((name) => [name, MEASURE_OBJECT] as const),
  ...["format-table", "ft"].map((name) => [name, FORMAT_TABLE] as const),
  ...["format-list", "fl"].map((name) => [name, FORMAT_LIST] as const),
  ["out-string", OUT_STRING],
]);

/** The files and folders a command is given, or null when it is given anything not on the list. */
function readPaths(command: Command, words: ReadonlyArray<Word>): ReadonlyArray<string> | null {
  const options: Readonly<Record<string, Kind>> = { ...command.options, erroraction: "onError" };
  const given = new Map<string, ReadonlyArray<string>>();
  const unnamed: Array<ReadonlyArray<string>> = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const isOption = ({ bare, values }: Word) => bare && values[0]!.startsWith("-");
    if (!isOption(word)) {
      unnamed.push(word.values);
      continue;
    }
    const name = word.values[0]!.slice(1).toLowerCase();
    if (command.unknown?.test(name)) continue;
    if (!Object.hasOwn(options, name) || given.has(name)) return null;
    if (options[name] === "switch") continue;
    const value = words[(index += 1)];
    if (value === undefined || isOption(value)) return null;
    given.set(name, value.values);
  }
  // PowerShell gives the words without a name to the options nobody named.
  const open = command.order.filter(
    (name) => !given.has(name) && !(name === "path" && given.has("literalpath")),
  );
  if (command.takesRest && open.length > 0) {
    given.set(open.at(-1)!, unnamed.flat());
  } else {
    if (unnamed.length > open.length) return null;
    unnamed.forEach((values, position) => given.set(open[position]!, values));
  }
  const paths: Array<string> = [];
  for (const [name, values] of given) {
    const kind = options[name]!;
    if (kind === "switch" || !values.every(VALUES[kind])) return null;
    if (kind === "path" || kind === "literalPath") paths.push(...values);
  }
  return paths;
}

/** What a PowerShell command that only looks around touches, or null when the user should be asked. */
export function parseReadOnlyPowerShellCommand(source: string): ReadOnlyShellCommand | null {
  const pipelines = parsePipelines(source);
  if (pipelines === null) return null;
  const paths: Array<string> = [];
  const reads: Array<string> = [];
  for (const pipeline of pipelines) {
    let piped: "nothing" | "text" | "objects" = "nothing";
    for (const [name, ...words] of pipeline) {
      const command = name!.bare ? COMMANDS.get(name!.values[0]!.toLowerCase()) : undefined;
      if (command === undefined) return null;
      if (piped !== "nothing" && command.takes !== "anything" && command.takes !== piped) {
        return null;
      }
      const found = readPaths(command, words);
      if (found === null) return null;
      paths.push(...found);
      if (command.reads) reads.push(...found);
      if (command.gives !== "what it took") piped = command.gives;
      else if (piped === "nothing") piped = "objects";
    }
  }
  return { folder: null, paths, reads, searches: [], usesGit: false, optionVariables: [] };
}
