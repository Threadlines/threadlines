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

/** Whether any command line names something inside the folder: a tool run out of its own cache. */
export function runsFromFolder(
  rows: ReadonlyArray<Row>,
  folder: string,
  platform: NodeJS.Platform,
): boolean {
  const windows = platform === "win32";
  const tidy = (text: string) => (windows ? text.replaceAll("/", "\\").toLowerCase() : text);
  const needle = tidy(folder) + (windows ? "\\" : "/");
  return rows.some((row) => tidy(row.command).includes(needle));
}
