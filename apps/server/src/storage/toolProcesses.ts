/**
 * Whether a tool is writing to its cache right now. A guard for clearing: a
 * running install would lose files under its feet.
 */
import type { ProcessRow } from "../diagnostics/ProcessDiagnostics.ts";

type Row = Pick<ProcessRow, "pid" | "ppid" | "command">;

export interface ToolMatch {
  /** "npm", as in "npm is running." */
  readonly name: string;
  /** Finds the tool in a command line, however it was started. */
  readonly command: RegExp;
  /**
   * Package managers also stay around as the parent of a script or a server
   * they started. Those don't touch the cache, so only these words count, or a
   * process with nothing under it.
   */
  readonly writes?: RegExp;
}

const program = (names: string) =>
  new RegExp(
    `(?:^|[\\\\/"\\s])(?:${names})(?:-cli\\.js|\\.c?js|\\.mjs|\\.cmd|\\.exe)?(?=["\\s]|$)`,
    "iu",
  );

const INSTALL_WORDS =
  /(?:^|\s)(?:install|i|ci|add|update|up|upgrade|import|fetch|store|deploy|rebuild|cache|sync|pip|lock|build|remove|dedupe)(?=\s|$)/u;

export const NPM: ToolMatch = { name: "npm", command: program("npm|npx"), writes: INSTALL_WORDS };
export const PNPM: ToolMatch = {
  name: "pnpm",
  command: program("pnpm|pnpx"),
  writes: INSTALL_WORDS,
};
const YARN: ToolMatch = { name: "Yarn", command: program("yarn|yarnpkg"), writes: INSTALL_WORDS };
const BUN: ToolMatch = { name: "Bun", command: program("bun|bunx"), writes: INSTALL_WORDS };
/** Any of these can be installing Electron, or a test browser. */
export const NODE_INSTALLERS: ReadonlyArray<ToolMatch> = [NPM, PNPM, YARN, BUN];
export const ELECTRON_BUILDER: ToolMatch = {
  name: "electron-builder",
  command: program("electron-builder"),
};
export const PIP: ToolMatch = {
  name: "pip",
  command: /(?:^|[\\/"\s])(?:pip[\d.]*(?:\.exe)?|-m\s+pip)(?=["\s]|$)/iu,
};
export const UV: ToolMatch = { name: "uv", command: program("uv|uvx"), writes: INSTALL_WORDS };
export const NODE_GYP: ToolMatch = { name: "node-gyp", command: program("node-gyp") };
export const SWIFT: ToolMatch = {
  name: "Swift",
  command: program("swift-build|swift-package|swift-test|swift-run|swift|swiftc|swift-frontend"),
};
export const XCODE: ToolMatch = {
  name: "Xcode",
  command:
    /Xcode[^/]*\.app\/Contents\/MacOS\/Xcode|(?:^|[/\s])(?:xcodebuild|simctl|devicectl|xcdevice)(?=\s|$)/u,
};
export const HOMEBREW: ToolMatch = {
  name: "Homebrew",
  command: /Homebrew\/brew\.(?:sh|rb)|(?:^|[/\s])brew(?=\s|$)/u,
};
export const GRADLE: ToolMatch = {
  name: "Gradle",
  command:
    /org\.gradle\.|gradle-launcher|gradle-wrapper\.jar|(?:^|[\\/"\s])gradlew?(?:\.bat)?(?=["\s]|$)/u,
};
export const PLAYWRIGHT: ToolMatch = {
  name: "Playwright",
  command: /playwright(?:-core)?[\\/ ](?:cli\.js\s+)?install/iu,
};

/** The first tool that is busy, or null. */
export function busyTool(
  rows: ReadonlyArray<Row>,
  tools: ReadonlyArray<ToolMatch>,
): ToolMatch | null {
  const parents = new Set(rows.map((row) => row.ppid));
  for (const tool of tools) {
    for (const row of rows) {
      if (!tool.command.test(row.command)) continue;
      if (tool.writes && !tool.writes.test(row.command) && parents.has(row.pid)) continue;
      return tool;
    }
  }
  return null;
}

/** A file URL has `%20` for a space and `%C3%A9` for é. */
const decodeUrlLetters = (text: string) =>
  text.replace(/(?:%[0-9a-f]{2})+/giu, (letters) => {
    try {
      return decodeURIComponent(letters);
    } catch {
      return letters;
    }
  });

/** One spelling for a path. JSON doubles every backslash. */
const tidyPath = (text: string, windows: boolean) =>
  windows ? text.replace(/[\\/]+/gu, "\\").toLowerCase() : text;

/** One list is searched for every worktree there is. */
const tidied = new WeakMap<object, ReadonlyArray<string>>();
const tidyCommands = (rows: ReadonlyArray<Pick<Row, "command">>, windows: boolean) => {
  const known = tidied.get(rows);
  if (known) return known;
  const commands = rows.flatMap(({ command }) =>
    [...new Set([command, decodeUrlLetters(command)])].map((text) => tidyPath(text, windows)),
  );
  tidied.set(rows, commands);
  return commands;
};

/**
 * Whether any command line names the folder or something inside: a tool run out
 * of its own cache. When in doubt it does, since a yes only skips a clear.
 */
export function runsFromFolder(
  rows: ReadonlyArray<Pick<Row, "command">>,
  folder: string,
  platform: NodeJS.Platform,
): boolean {
  const windows = platform === "win32";
  const needle = tidyPath(folder, windows);
  // Git Bash writes `C:\Users` as `/c/Users`.
  const needles = windows ? [needle, needle.replace(/^([a-z]):/u, "\\$1")] : [needle];
  return tidyCommands(rows, windows).some((command) =>
    needles.some((name) => {
      for (let at = command.indexOf(name); at !== -1; at = command.indexOf(name, at + 1)) {
        // Not `.npmrc` for `.npm`, or `app-2` for `app`.
        if (
          /^(?:$|[^\p{L}\p{N}._-])/u.test(command.slice(at + name.length, at + name.length + 1))
        ) {
          return true;
        }
      }
      return false;
    }),
  );
}
