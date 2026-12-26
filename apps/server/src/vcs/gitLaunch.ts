// @effect-diagnostics nodeBuiltinImport:off
import { execFile } from "node:child_process";
import { win32 as WindowsPath } from "node:path";

import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { appleDeveloperToolsInstalled } from "@threadlines/shared/appleDeveloperTools";
import { validateCustomGitBinaryPath } from "@threadlines/shared/git";
import { defaultCommandFileSystem, resolveCommandPath } from "@threadlines/shared/shell";

export class InvalidGitBinaryPathError extends Data.TaggedError("InvalidGitBinaryPathError")<{
  readonly message: string;
}> {}

/**
 * How the server starts git on Windows, where every process start is felt.
 *
 * Git for Windows puts a launcher on PATH (`<Git>\cmd\git.exe`) that starts
 * the real git.exe as a second process, and Windows gives each console
 * program started from the server a console host process of its own. Plain
 * reads of refs, config and objects, which are most of what the server runs,
 * start the real git.exe directly, without a console and with the C locale
 * (which skips Git for Windows' slow locale lookup). Their output does not
 * change. Everything else (fetch, push, commit, status, diff, anything that
 * can run a hook, filter, credential helper or ssh) still starts through the
 * launcher: the real binary orders PATH slightly differently from it, so
 * helpers it finds could differ. Off Windows nothing here changes how git
 * starts.
 */
export interface GitInstall {
  /** Git for Windows' real git.exe behind the launcher on PATH; null to start `git` as is. */
  readonly realGit: string | null;
}

/** How one git command is started. */
export interface GitLaunch {
  readonly command: string;
  readonly detached?: true;
  readonly windowsHide?: true;
  /**
   * True when the user configured a custom git executable path explicitly.
   * Explicit paths fail directly on spawn error instead of falling back to PATH `git`.
   */
  readonly explicit?: true;
  /** Set when a configured custom `gitBinaryPath` fails safety validation (for example a relative path). */
  readonly invalidReason?: string;
  /**
   * Set when this computer has no git to start. The command must not run: it
   * ends as if git had started and failed (exit code 1) with this as its error.
   */
  readonly notSetUp?: string;
  readonly env: Readonly<Record<string, string>>;
}

export const GIT_NOT_SET_UP_ON_MAC =
  "Git isn't installed. Run xcode-select --install in Terminal, click Install, and try again when it finishes.";
/** The same, once Apple's installer has been opened for the person who asked for git. */
export const GIT_SETUP_OPENED_ON_MAC =
  "Git isn't installed. Apple's installer may be behind Threadlines. Click Install and try again when it finishes.";

const NO_REAL_GIT: GitInstall = { realGit: null };
export const PLAIN_GIT_LAUNCH: GitLaunch = { command: "git", env: {} };

// Options git takes before the subcommand that consume the next argument.
const GLOBAL_OPTIONS_WITH_VALUE = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);
// Options before the subcommand that start nothing; anything else (a pager,
// `--help`, `--exec-path=`) keeps today's launch.
const QUIET_GLOBAL_FLAGS = new Set([
  "--no-pager",
  "--no-optional-locks",
  "--literal-pathspecs",
  "--no-replace-objects",
  "--no-lazy-fetch",
]);
const GLOBAL_OPTIONS_WITH_INLINE_VALUE = ["--git-dir=", "--work-tree=", "--namespace="];

const CONFIG_READ_OPTIONS = new Set(["--get", "--get-all", "--get-regexp", "--list", "-l"]);
const CONFIG_MODIFIERS = new Set([
  "-z",
  "--null",
  "--includes",
  "--no-includes",
  "--local",
  "--global",
  "--system",
  "--worktree",
  "--show-origin",
  "--show-scope",
  "--name-only",
]);
const SYMBOLIC_REF_OPTIONS = new Set(["-q", "--quiet", "--short"]);
// Each read below is limited to the forms the server's status and detection
// code runs. Wider forms can read the index (and run fsmonitor), fetch
// missing objects in a partial clone, verify signatures, or format dates by
// locale, so they keep today's launch.
const REV_PARSE_OPTIONS = new Set([
  "--abbrev-ref",
  "--symbolic-full-name",
  "--git-dir",
  "--git-common-dir",
  "--show-toplevel",
  "--show-prefix",
  "--path-format=absolute",
  "--is-inside-work-tree",
  "--verify",
  "--quiet",
  "-q",
]);
const GIT_VAR_READ_NAMES = new Set(["GIT_ATTR_GLOBAL", "GIT_ATTR_SYSTEM"]);
const REV_LIST_OPTIONS = new Set(["--count", "--left-right"]);
const SHOW_REF_OPTIONS = new Set(["--verify", "--quiet", "-q"]);
const WORKTREE_LIST_OPTIONS = new Set(["--porcelain", "-z"]);
const LS_FILES_INDEX_OPTIONS = new Set([
  "-s",
  "--stage",
  "-v",
  "-z",
  "-c",
  "--cached",
  "--full-name",
  "--error-unmatch",
]);
const LS_FILES_WORKTREE_OPTIONS = new Set([
  ...LS_FILES_INDEX_OPTIONS,
  "-o",
  "--others",
  "-i",
  "--ignored",
  "--exclude-standard",
]);
const CHECK_IGNORE_OPTIONS = new Set(["-z", "--stdin", "--no-index", "-v", "--non-matching"]);
const LS_TREE_OPTIONS = new Set([
  "-r",
  "-z",
  "--full-tree",
  "--name-only",
  "-d",
  "-t",
  "-l",
  "--long",
]);
const CAT_FILE_SAFE_OPTIONS = new Set(["-t", "-s", "-e"]);
const CAT_FILE_SAFE_TYPES = new Set(["commit", "blob", "tree"]);
const CAT_FILE_BATCH_SAFE_ATOMS = new Set([
  "objectname",
  "objecttype",
  "objectsize",
  "objectsize:disk",
  "deltabase",
  "rest",
]);
const FOR_EACH_REF_SAFE_ATOMS = new Set([
  "refname",
  "refname:short",
  "objectname",
  "objecttype",
  "*objecttype",
  "objectsize",
  "symref",
  "upstream",
  "upstream:short",
  "committerdate:unix",
  "committerdate:iso-strict",
  "tree",
  "contents",
]);
const FOR_EACH_REF_SAFE_SORTS = new Set(["refname", "-refname", "committerdate", "-committerdate"]);
const DIFF_TREE_SAFE_OPTIONS = new Set([
  "--no-commit-id",
  "--name-only",
  "--name-status",
  "--numstat",
  "--raw",
  "-r",
  "-z",
  "--root",
  "--no-renames",
  "-M",
  "--no-ext-diff",
  "--no-textconv",
]);
const MERGE_BASE_OPTIONS = new Set(["--is-ancestor", "--all", "--octopus", "--fork-point"]);

/** A revision that names a commit or ref: no `:path`, no tree or blob peeling. */
function isCommitRevision(arg: string, allowTreePeel = false): boolean {
  if (arg.length === 0 || arg.includes(":") || /\s/.test(arg)) {
    return false;
  }
  const peel = arg.indexOf("^{");
  return (
    peel === -1 ||
    arg.slice(peel) === "^{commit}" ||
    (allowTreePeel && arg.slice(peel) === "^{tree}")
  );
}

/**
 * Validates that a git `--format=` / `--batch-check=` template uses only
 * allowlisted `%(atom)` placeholders, `%%` escapes, and `%XX` hex byte escapes
 * (never signature checks, describe, trailers, or locale-sensitive dates).
 */
function hasOnlySafeFormatAtoms(format: string, allowedAtoms: ReadonlySet<string>): boolean {
  let index = 0;
  while (index < format.length) {
    const pct = format.indexOf("%", index);
    if (pct === -1) {
      return true;
    }
    const next = format[pct + 1];
    if (next === "%") {
      index = pct + 2;
      continue;
    }
    if (next === "(") {
      const close = format.indexOf(")", pct + 2);
      if (close === -1) {
        return false;
      }
      const atom = format.slice(pct + 2, close);
      if (!allowedAtoms.has(atom)) {
        return false;
      }
      index = close + 1;
      continue;
    }
    if (
      next !== undefined &&
      pct + 2 < format.length &&
      /^[0-9a-fA-F]{2}$/u.test(format.slice(pct + 1, pct + 3))
    ) {
      index = pct + 3;
      continue;
    }
    return false;
  }
  return true;
}

function isSafeForEachRefOption(option: string): boolean {
  if (option.startsWith("--format=")) {
    return hasOnlySafeFormatAtoms(option.slice("--format=".length), FOR_EACH_REF_SAFE_ATOMS);
  }
  if (option.startsWith("--count=")) {
    return /^--count=[1-9]\d*$/u.test(option);
  }
  if (option.startsWith("--sort=")) {
    return FOR_EACH_REF_SAFE_SORTS.has(option.slice("--sort=".length));
  }
  return false;
}

function isSafeCatFileBatchOption(option: string): boolean {
  if (option === "--batch" || option === "--batch-check") {
    return true;
  }
  if (option.startsWith("--batch-check=")) {
    return hasOnlySafeFormatAtoms(option.slice("--batch-check=".length), CAT_FILE_BATCH_SAFE_ATOMS);
  }
  return false;
}

/**
 * True for the git commands that only read refs, config, index, or commits and
 * start no other program: no hook, fsmonitor, filter, pager, signature check,
 * credential helper or fetch. Only these may skip the launcher and the
 * console.
 */
export function isPlainGitRead(args: ReadonlyArray<string>): boolean {
  let index = 0;
  let noLazyFetch = false;
  let fsmonitorDisabled = false;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (GLOBAL_OPTIONS_WITH_VALUE.has(arg)) {
      if (arg === "-c" && (args[index + 1] ?? "").toLowerCase() === "core.fsmonitor=false") {
        fsmonitorDisabled = true;
      }
      index += 2;
      continue;
    }
    if (!arg.startsWith("-")) {
      break;
    }
    if (arg === "--no-lazy-fetch") {
      noLazyFetch = true;
    }
    if (
      !QUIET_GLOBAL_FLAGS.has(arg) &&
      !GLOBAL_OPTIONS_WITH_INLINE_VALUE.some((prefix) => arg.startsWith(prefix))
    ) {
      return false;
    }
    index += 1;
  }
  const subcommand = args[index];
  const rest = args.slice(index + 1);
  if (subcommand === undefined) {
    return false;
  }
  const options = rest.filter((arg) => arg.startsWith("-"));
  const positionals = rest.filter((arg) => !arg.startsWith("-"));
  switch (subcommand) {
    case "rev-parse":
      return (
        options.every((option) => REV_PARSE_OPTIONS.has(option)) &&
        positionals.every((arg) => isCommitRevision(arg, noLazyFetch))
      );
    case "rev-list": {
      const [range] = positionals;
      return (
        options.every((option) => REV_LIST_OPTIONS.has(option)) &&
        positionals.length === 1 &&
        range !== undefined &&
        range.includes("..") &&
        isCommitRevision(range)
      );
    }
    case "show-ref":
      return (
        options.every((option) => SHOW_REF_OPTIONS.has(option)) &&
        positionals.length > 0 &&
        positionals.every((ref) => ref.startsWith("refs/") && isCommitRevision(ref))
      );
    case "symbolic-ref":
      return (
        positionals.length === 1 &&
        positionals.every((arg) => isCommitRevision(arg)) &&
        options.every((option) => SYMBOLIC_REF_OPTIONS.has(option))
      );
    case "config": {
      if (positionals[0] === "get" || positionals[0] === "list") {
        return options.every((option) => CONFIG_MODIFIERS.has(option));
      }
      const reads = options.filter((option) => CONFIG_READ_OPTIONS.has(option));
      return (
        reads.length === 1 &&
        options.every((option) => CONFIG_READ_OPTIONS.has(option) || CONFIG_MODIFIERS.has(option))
      );
    }
    case "remote":
      if (positionals.length === 0) {
        return options.every((option) => option === "-v" || option === "--verbose");
      }
      return (
        positionals[0] === "get-url" &&
        positionals.length === 2 &&
        options.every((option) => option === "--push" || option === "--all")
      );
    case "worktree":
      return (
        positionals.length === 1 &&
        positionals[0] === "list" &&
        options.every((option) => WORKTREE_LIST_OPTIONS.has(option))
      );
    case "ls-files":
      // Pure index reads (`-s`/`-v`/`-c`) never scan the working tree, invoke
      // fsmonitor, or trigger promisor fetches. Worktree/ignore scans
      // (`--others`/`--ignored`/`--exclude-standard`) are also safe direct
      // reads once both `--no-lazy-fetch` and `-c core.fsmonitor=false` are set.
      return (
        options.length > 0 &&
        positionals.length === 0 &&
        (options.every((option) => LS_FILES_INDEX_OPTIONS.has(option)) ||
          (noLazyFetch &&
            fsmonitorDisabled &&
            options.every((option) => LS_FILES_WORKTREE_OPTIONS.has(option))))
      );
    case "check-ignore":
      return options.every((option) => CHECK_IGNORE_OPTIONS.has(option));
    case "ls-tree":
      return (
        noLazyFetch &&
        positionals.length === 1 &&
        isCommitRevision(positionals[0] ?? "", true) &&
        options.every((option) => LS_TREE_OPTIONS.has(option))
      );
    case "cat-file": {
      if (!noLazyFetch) {
        return false;
      }
      if (
        options.length === 1 &&
        options.every((option) => CAT_FILE_SAFE_OPTIONS.has(option)) &&
        positionals.length === 1 &&
        isCommitRevision(positionals[0] ?? "", true)
      ) {
        return true;
      }
      if (
        options.length === 0 &&
        positionals.length === 2 &&
        CAT_FILE_SAFE_TYPES.has(positionals[0] ?? "") &&
        isCommitRevision(positionals[1] ?? "", true)
      ) {
        return true;
      }
      if (
        options.length === 1 &&
        positionals.length === 0 &&
        isSafeCatFileBatchOption(options[0] ?? "")
      ) {
        return true;
      }
      return false;
    }
    case "for-each-ref":
      return (
        noLazyFetch &&
        positionals.length > 0 &&
        positionals.every((ref) => ref.startsWith("refs/") && !/\s/.test(ref)) &&
        options.every((option) => isSafeForEachRefOption(option))
      );
    case "merge-base":
      return (
        noLazyFetch &&
        positionals.length >= 2 &&
        positionals.every((arg) => isCommitRevision(arg)) &&
        options.every((option) => MERGE_BASE_OPTIONS.has(option))
      );
    case "diff-tree":
      return (
        noLazyFetch &&
        options.includes("--no-ext-diff") &&
        options.includes("--no-textconv") &&
        options.every((option) => DIFF_TREE_SAFE_OPTIONS.has(option)) &&
        positionals.length >= 1 &&
        positionals.length <= 2 &&
        positionals.every((arg) => isCommitRevision(arg, true))
      );
    case "version":
      return options.length === 0 && positionals.length === 0;
    case "var":
      return (
        options.length === 0 &&
        positionals.length === 1 &&
        GIT_VAR_READ_NAMES.has(positionals[0] ?? "")
      );
    default:
      return false;
  }
}

/** How to start one git command on `install`. */
export function planGitLaunch(install: GitInstall, args: ReadonlyArray<string>): GitLaunch {
  if (install.realGit === null || !isPlainGitRead(args)) {
    return PLAIN_GIT_LAUNCH;
  }
  return {
    command: install.realGit,
    // libuv maps this to DETACHED_PROCESS: no console host for the child.
    detached: true,
    windowsHide: true,
    // Without a locale, Git for Windows picks C.UTF-8 and then enumerates
    // every system locale looking for it, ~11 ms per process.
    env: { LC_ALL: "C" },
  };
}

export interface GitInstallProbeShape {
  readonly platform: NodeJS.Platform;
  readonly findOnPath: (env: NodeJS.ProcessEnv) => string | null;
  readonly isFile: (path: string) => boolean;
  /** `git --exec-path` from the given executable; null when it fails. */
  readonly readExecPath: (executable: string, env: NodeJS.ProcessEnv) => Promise<string | null>;
  /** Whether a Mac has Apple's developer tools, which its own git needs. */
  readonly appleDeveloperToolsInstalled?: () => boolean;
}

const defaultProbe: GitInstallProbeShape = {
  platform: process.platform,
  findOnPath: (env) => resolveCommandPath("git", { env }),
  isFile: (path) => {
    try {
      return defaultCommandFileSystem.isFile(path);
    } catch {
      return false;
    }
  },
  readExecPath: (executable, env) =>
    new Promise((resolve) => {
      execFile(
        executable,
        ["--exec-path"],
        { env, timeout: 10_000, windowsHide: true, encoding: "utf8" },
        (error, stdout) => resolve(error ? null : stdout.trim() || null),
      );
    }),
  appleDeveloperToolsInstalled,
};

function samePath(left: string, right: string): boolean {
  return WindowsPath.normalize(left).toLowerCase() === WindowsPath.normalize(right).toLowerCase();
}

/**
 * Finds the real git.exe of the Git for Windows install whose launcher is
 * on PATH. Git reports its exec path (`<Git>\<build>\libexec\git-core`), and
 * the real binary is `<Git>\<build>\bin\git.exe`. Only Git for Windows' own
 * `cmd\git.exe`, `bin\git.exe` or real binary in that same install counts:
 * a shim in front of it can add arguments or settings of its own, and
 * GIT_EXEC_PATH can point at another install. With MSYSTEM set (a server
 * started from Git Bash) the real binary would leave PATH without the tools
 * the launcher adds, so nothing changes there either.
 */
export async function probeGitInstall(
  env: NodeJS.ProcessEnv,
  probe: GitInstallProbeShape,
): Promise<GitInstall> {
  if (probe.platform !== "win32" || env.MSYSTEM || env.GIT_EXEC_PATH) {
    return NO_REAL_GIT;
  }
  const onPath = probe.findOnPath(env);
  // Git for Windows keeps its launcher in `cmd` (or `bin` in portable
  // builds) and the real binary in `<build>\bin`. Anything else, a shim
  // included, is not run even for the probe.
  const folder = onPath === null ? "" : WindowsPath.basename(WindowsPath.dirname(onPath));
  if (
    onPath === null ||
    WindowsPath.basename(onPath).toLowerCase() !== "git.exe" ||
    !["cmd", "bin"].includes(folder.toLowerCase())
  ) {
    return NO_REAL_GIT;
  }
  const execPath = await probe.readExecPath(onPath, env);
  if (execPath === null) {
    return NO_REAL_GIT;
  }
  const gitCore = WindowsPath.normalize(execPath);
  if (!gitCore.toLowerCase().endsWith(WindowsPath.join("libexec", "git-core"))) {
    return NO_REAL_GIT;
  }
  const buildRoot = WindowsPath.resolve(gitCore, "..", "..");
  const installRoot = WindowsPath.dirname(buildRoot);
  const realGit = WindowsPath.join(buildRoot, "bin", "git.exe");
  const ownExecutables = [
    WindowsPath.join(installRoot, "cmd", "git.exe"),
    WindowsPath.join(installRoot, "bin", "git.exe"),
    realGit,
  ];
  if (!ownExecutables.some((candidate) => samePath(candidate, onPath))) {
    return NO_REAL_GIT;
  }
  return probe.isFile(realGit) &&
    probe.isFile(WindowsPath.join(installRoot, "usr", "bin", "sh.exe"))
    ? { realGit }
    : NO_REAL_GIT;
}

/** How git is looked for; tests stand in a Windows machine here. */
export const GitInstallProbe = Context.Reference<GitInstallProbeShape>(
  "threadlines/GitInstallProbe",
  { defaultValue: () => defaultProbe },
);

// A probe that found nothing is asked again after this long: it may have
// timed out, or Git may have been installed since.
const NO_REAL_GIT_RECHECK_MS = 5 * 60_000;

interface RememberedInstall {
  readonly install: Promise<GitInstall>;
  readonly probedAtMs: number;
}

/**
 * One probe per PATH for the whole server: git's location does not change
 * while PATH stays the same. A spawn that fails on the remembered binary
 * (Git upgraded or moved) forgets it, and the next command probes again.
 */
const installsByProbe = new WeakMap<GitInstallProbeShape, Map<string, RememberedInstall>>();

function installsFor(probe: GitInstallProbeShape): Map<string, RememberedInstall> {
  let installs = installsByProbe.get(probe);
  if (installs === undefined) {
    installs = new Map();
    installsByProbe.set(probe, installs);
  }
  return installs;
}

function installCacheKey(env: NodeJS.ProcessEnv): string {
  const path = env.PATH ?? env.Path ?? env.path ?? "";
  return [path, env.PATHEXT ?? "", env.MSYSTEM ?? "", env.GIT_EXEC_PATH ?? ""].join("\0");
}

export const resolveGitInstall = Effect.fnUntraced(function* (env: NodeJS.ProcessEnv) {
  const probe = yield* GitInstallProbe;
  if (probe.platform !== "win32") {
    return NO_REAL_GIT;
  }
  return yield* Effect.promise(async () => {
    const installs = installsFor(probe);
    const key = installCacheKey(env);
    const remembered = installs.get(key);
    if (remembered !== undefined) {
      const install = await remembered.install;
      if (install.realGit !== null || Date.now() - remembered.probedAtMs < NO_REAL_GIT_RECHECK_MS) {
        return install;
      }
      // Another caller may already have started the recheck.
      const current = installs.get(key);
      if (current !== undefined && current !== remembered) {
        return current.install;
      }
    }
    const install = probeGitInstall(env, probe).catch(() => NO_REAL_GIT);
    installs.set(key, { install, probedAtMs: Date.now() });
    return install;
  });
});

export const forgetGitInstall = Effect.fnUntraced(function* (env: NodeJS.ProcessEnv) {
  const probe = yield* GitInstallProbe;
  installsFor(probe).delete(installCacheKey(env));
});

/**
 * On a Mac without Apple's developer tools, `/usr/bin/git` is a stand-in that
 * opens Apple's installer every time it is started. Another git on PATH is
 * started by its own path instead; without one there is no git to run.
 */
function planGitWithoutAppleTools(
  probe: GitInstallProbeShape,
  env: NodeJS.ProcessEnv,
  configured: string,
): GitLaunch | null {
  if (probe.platform !== "darwin" || !["", "git", "/usr/bin/git"].includes(configured)) return null;
  if (probe.appleDeveloperToolsInstalled?.() !== false) return null;
  const other = configured === "/usr/bin/git" ? null : probe.findOnPath(env);
  return other === null
    ? { command: "git", notSetUp: GIT_NOT_SET_UP_ON_MAC, env: {} }
    : // Explicit, so that a failed start does not fall back to the stand-in.
      { command: other, explicit: true, env: {} };
}

/**
 * How to start `git <args>` with `env`. An explicit custom `gitBinaryPath`
 * runs directly with no PATH fallback; otherwise only a plain read looks up
 * the real Windows binary.
 */
export const resolveGitLaunch = Effect.fnUntraced(function* (
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  gitBinaryPath?: string | null,
) {
  const explicitBinary = gitBinaryPath?.trim() ?? "";
  const withoutAppleTools = planGitWithoutAppleTools(yield* GitInstallProbe, env, explicitBinary);
  if (withoutAppleTools !== null) {
    return withoutAppleTools;
  }
  if (explicitBinary.length > 0 && explicitBinary !== "git") {
    const invalidReason = validateCustomGitBinaryPath(
      explicitBinary,
      process.platform === "win32" ? "windows" : "posix",
    );
    return {
      command: explicitBinary,
      explicit: true,
      ...(invalidReason !== null ? { invalidReason } : {}),
      env: {},
    } satisfies GitLaunch;
  }
  if (!isPlainGitRead(args)) {
    return PLAIN_GIT_LAUNCH;
  }
  return planGitLaunch(yield* resolveGitInstall(env), args);
});

/**
 * Starts one git command as `launch` says, falling back to plain `git` only
 * when the Windows direct-binary optimization could not be started (Git
 * upgraded or moved since the probe). Explicit user-configured paths fail
 * directly instead of silently running PATH `git`, and invalid relative paths
 * are rejected before spawning anything.
 */
export const spawnGitWithFallback = <A, E, R>(
  launch: GitLaunch,
  env: NodeJS.ProcessEnv,
  spawn: (launch: GitLaunch) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | InvalidGitBinaryPathError, R> => {
  if (launch.invalidReason !== undefined) {
    return Effect.fail(new InvalidGitBinaryPathError({ message: launch.invalidReason }));
  }
  return launch.explicit === true || launch.command === PLAIN_GIT_LAUNCH.command
    ? spawn(launch)
    : spawn(launch).pipe(
        Effect.catch(() => forgetGitInstall(env).pipe(Effect.andThen(spawn(PLAIN_GIT_LAUNCH)))),
      );
};
