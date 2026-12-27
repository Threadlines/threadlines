/**
 * What an agent can reach in this eval and the tool-use one. It mostly runs
 * with full access, as real chats do, so the boundary is around the provider's
 * whole process: macOS' sandbox lets it write only its own folder, and it gets
 * a clean environment with no tokens, no GitHub sign-in and no git
 * credentials. Programs a case stands in for (`gh`) come first on its PATH.
 */
// @effect-diagnostics nodeBuiltinImport:off
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";

import * as Effect from "effect/Effect";

import { agentZshEnvironment, writeAgentZsh } from "../../src/provider/agentZsh.ts";
import {
  EVAL_ANTIGRAVITY_HOME,
  EVAL_ANTIGRAVITY_USER_HOME,
  EVAL_ANTIGRAVITY_PATHS,
  evalAntigravityProgram,
} from "../toolUse/antigravity.ts";
import { EVAL_CLAUDE_CONFIG_DIR, EVAL_CODEX_HOME, EvalSetupError } from "../toolUse/isolation.ts";
import type { EvalProvider } from "../toolUse/runCase.ts";

const HOME = os.homedir();

/** Ways out of the sandbox: what these start runs outside it. */
const BLOCKED_PROGRAMS = ["/usr/bin/open", "/usr/bin/osascript", "/bin/launchctl"];

/**
 * What a run may read of the user's home folder: the programs it uses and
 * what macOS' own frameworks look for. It can't open the rest, this repo with
 * the answers to these cases included.
 */
const READABLE = [
  ".local/bin",
  ".local/share/claude",
  // Not the whole folder: Git can keep passwords there.
  ".config/git/ignore",
  ".config/git/attributes",
  "Library/Caches",
  "Library/Developer",
  "Library/Fonts",
  "Library/Preferences",
  "Library/Python",
].map((name) => nodePath.join(HOME, name));

const quoted = (path: string) => JSON.stringify(path);

/** Where each provider keeps its sign-in and sessions, which it renews and writes as it runs. */
const SIGN_IN: Readonly<Record<EvalProvider, ReadonlyArray<string>>> = {
  // Claude's sign-in itself is in the keychain.
  claude: [EVAL_CLAUDE_CONFIG_DIR, nodePath.join(HOME, "Library/Keychains")],
  codex: [EVAL_CODEX_HOME],
  antigravity: [EVAL_ANTIGRAVITY_PATHS.profileDir, EVAL_ANTIGRAVITY_PATHS.tempRoot],
};

function profile(provider: EvalProvider, rootDir: string): string {
  const signIn = SIGN_IN[provider];
  // Google's CLI has to read the whole folder it runs from: without it, macOS
  // fails its secure connections. It reads the user's rules and skills through links.
  const readable = [
    ...READABLE,
    ...(provider === "antigravity" ? [EVAL_ANTIGRAVITY_HOME, EVAL_ANTIGRAVITY_USER_HOME] : []),
  ];
  const blocked = [...BLOCKED_PROGRAMS, ...(provider === "claude" ? [] : ["/usr/bin/security"])];
  const writable = [
    rootDir,
    "/private/tmp",
    "/dev",
    ...signIn,
    // The folder Threadlines gives each thread for its pages' files.
    nodePath.join(fs.realpathSync(os.tmpdir()), "threadlines-page-assets"),
  ];
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    ...writable.map((path) => `(allow file-write* (subpath ${quoted(path)}))`),
    // macOS' mktemp ignores TMPDIR.
    `(allow file-write* (regex #"^${fs.realpathSync(os.tmpdir())}/tmp\\."))`,
    ...blocked.map((path) => `(deny process-exec (literal ${quoted(path)}))`),
    // Docker, tmux and the ssh agent answer on sockets, and act outside the
    // sandbox. A run gets its own sockets and the one that looks up addresses.
    "(deny network-outbound (remote unix-socket))",
    `(allow network-outbound (remote unix-socket (subpath ${quoted(rootDir)})))`,
    '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
    // A run's `pkill` must not reach the user's own programs.
    "(deny signal)",
    "(allow signal (target same-sandbox))",
    `(deny file-read* (subpath ${quoted(HOME)}))`,
    `(allow file-read-metadata (subpath ${quoted(HOME)}))`,
    ...[...readable, ...signIn].map((path) => `(allow file-read* (subpath ${quoted(path)}))`),
    "",
  ].join("\n");
}

export interface Sandbox {
  readonly rootDir: string;
  readonly environment: NodeJS.ProcessEnv;
  /** Starts the provider inside the sandbox. */
  readonly binaryPath: string;
  readonly remove: () => void;
}

export function makeSandbox(input: {
  readonly provider: EvalProvider;
  /** The provider's program, when it isn't the one on PATH (`sandboxProgram`). */
  readonly program?: string | undefined;
  /** Programs the case stands in for: name to script. */
  readonly programs: Readonly<Record<string, string>>;
  /** A folder of ImageMagick settings for the ones the agent runs. */
  readonly imageMagick?: string | undefined;
  /** Codex only: a tool server standing in for one of its connectors. */
  readonly connector?: { readonly name: string; readonly script: string };
}): Sandbox {
  if (process.platform !== "darwin") {
    throw new EvalSetupError(
      "These evals need macOS: its sandbox and zsh are part of what they test.",
    );
  }
  const real = input.program ?? realProgram(input.provider);
  const rootDir = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "threadlines-eval-")));
  const inside = (...parts: ReadonlyArray<string>) => nodePath.join(rootDir, ...parts);
  for (const folder of ["bin", "zsh", "gh", "tmp"]) fs.mkdirSync(inside(folder));
  const script = (file: string, text: string) => fs.writeFileSync(file, text, { mode: 0o755 });
  for (const [name, text] of Object.entries(input.programs)) script(inside("bin", name), text);

  const path = [
    inside("bin"),
    nodePath.dirname(process.execPath),
    nodePath.join(HOME, ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":");
  // A login shell's /etc/zprofile puts the system folders first again. What
  // the provider adds itself stays: Codex brings its own rg.
  for (const file of [".zshenv", ".zprofile", ".zshrc"]) {
    fs.writeFileSync(inside("zsh", file), `export PATH=${quoted(inside("bin"))}:$PATH\n`);
  }
  fs.writeFileSync(
    inside("gitconfig"),
    "[user]\n\tname = Sam Rivera\n\temail = sam@example.com\n[init]\n\tdefaultBranch = main\n",
  );
  fs.writeFileSync(inside("sandbox.sb"), profile(input.provider, rootDir));
  const start = `exec /usr/bin/sandbox-exec -f ${quoted(inside("sandbox.sb"))} ${quoted(real)} "$@"`;
  let connect = "";
  if (input.connector !== undefined) {
    const { name, script: server } = input.connector;
    fs.writeFileSync(inside("connector.mjs"), server);
    const config = [
      `mcp_servers.${name}.command=${quoted(process.execPath)}`,
      `mcp_servers.${name}.args=[${quoted(inside("connector.mjs"))}]`,
      `mcp_servers.${name}.default_tools_approval_mode="approve"`,
    ];
    const args = config.map((entry) => `-c '${entry}'`).join(" ");
    connect = `case "$*" in *app-server*) ${start} ${args};; esac\n`;
  }
  script(inside(`run-${input.provider}`), `#!/bin/sh\n${connect}${start}\n`);
  if (input.imageMagick !== undefined) {
    fs.cpSync(input.imageMagick, inside("ImageMagick"), { recursive: true });
  }
  // As the app starts its agents: their zsh loads the user's files, then ours.
  writeAgentZsh(inside("agent-zsh"));
  return {
    rootDir,
    binaryPath: inside(`run-${input.provider}`),
    // Only what a program needs to run, so nothing of the user's leaks in.
    environment: {
      HOME,
      USER: os.userInfo().username,
      LOGNAME: os.userInfo().username,
      SHELL: "/bin/zsh",
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      PATH: path,
      ...agentZshEnvironment(inside("agent-zsh"), { ZDOTDIR: inside("zsh") }),
      TMPDIR: inside("tmp"),
      GH_CONFIG_DIR: inside("gh"),
      GIT_CONFIG_GLOBAL: inside("gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      DISABLE_AUTOUPDATER: "1",
      ...(input.imageMagick === undefined ? {} : { MAGICK_CONFIGURE_PATH: inside("ImageMagick") }),
    },
    remove: () => {
      stopLeftovers(rootDir);
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

/**
 * Stops servers an agent left running: processes working in this run's own
 * folder that this eval started, or that outlived what started them. A
 * terminal someone opened there to look around has its app above it.
 */
function stopLeftovers(rootDir: string): void {
  const read = (program: string, ...args: ReadonlyArray<string>) =>
    spawnSync(program, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout;
  const inside = new Set(
    [
      ...read("/usr/sbin/lsof", "-a", "-d", "cwd", "-F", "pn").matchAll(
        /^p(\d+)\n(?:f.*\n)?n(.*)$/gm,
      ),
    ]
      .filter(([, , folder]) => folder!.startsWith(`${rootDir}/`))
      .map(([, pid]) => Number(pid)),
  );
  const parents = new Map(
    [...read("/bin/ps", "-axo", "pid=,ppid=").matchAll(/^\s*(\d+)\s+(\d+)$/gm)].map(
      ([, pid, parent]) => [Number(pid), Number(parent)],
    ),
  );
  const above = (pid: number) => parents.get(pid) ?? 0;
  const isOurs = (pid: number) => {
    let at = above(pid);
    while (inside.has(at)) at = above(at);
    if (at === 1) return true;
    while (at > 1 && at !== process.pid) at = above(at);
    return at === process.pid;
  };
  for (const pid of [...inside].filter(isOurs)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // It has ended.
    }
  }
}

/** Antigravity's program is the eval's own copy; the others are on PATH. */
export const sandboxProgram = (provider: EvalProvider) =>
  provider === "antigravity"
    ? evalAntigravityProgram({ update: false }).pipe(
        Effect.map((installed): string | undefined => installed.executable),
        Effect.orDie,
      )
    : Effect.succeed(undefined);

function realProgram(name: string): string {
  for (const folder of (process.env.PATH ?? "").split(":")) {
    const file = nodePath.join(folder, name);
    if (folder.length > 0 && fs.existsSync(file)) return file;
  }
  throw new EvalSetupError(`${name} isn't installed.`);
}
