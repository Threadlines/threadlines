import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  GIT_NOT_SET_UP_ON_MAC,
  GitInstallProbe,
  isPlainGitRead,
  planGitLaunch,
  probeGitInstall,
  resolveGitLaunch,
  spawnGitWithFallback,
} from "./gitLaunch.ts";
import type { GitInstallProbeShape } from "./gitLaunch.ts";

const GIT_FOR_WINDOWS = "C:\\Program Files\\Git";
const REAL_GIT = `${GIT_FOR_WINDOWS}\\mingw64\\bin\\git.exe`;
const LAUNCHER = `${GIT_FOR_WINDOWS}\\cmd\\git.exe`;

function windowsProbe(input: {
  readonly onPath: string | null;
  readonly execPath?: string | null;
  readonly files?: ReadonlyArray<string>;
}): GitInstallProbeShape {
  const files = new Set(input.files ?? [REAL_GIT, `${GIT_FOR_WINDOWS}\\usr\\bin\\sh.exe`]);
  return {
    platform: "win32",
    findOnPath: () => input.onPath,
    isFile: (path) => files.has(path),
    readExecPath: async () =>
      input.execPath === undefined
        ? "C:/Program Files/Git/mingw64/libexec/git-core"
        : input.execPath,
  };
}

describe("isPlainGitRead", () => {
  it("accepts reads of refs, config and commits that start nothing else", () => {
    for (const args of [
      ["rev-parse", "--abbrev-ref", "HEAD"],
      ["rev-parse", "--verify", "--quiet", "origin/main^{commit}"],
      ["rev-list", "--left-right", "--count", "HEAD...origin/main"],
      ["rev-list", "--count", "main..HEAD"],
      ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
      ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-common-dir"],
      ["show-ref", "--verify", "--quiet", "refs/heads/main"],
      ["config", "-z", "--list"],
      ["config", "--get", "remote.origin.url"],
      ["config", "get", "remote.origin.url"],
      ["symbolic-ref", "refs/remotes/origin/HEAD"],
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      ["remote"],
      ["remote", "-v"],
      ["remote", "get-url", "origin"],
      ["-c", "core.quotepath=false", "-C", "/repo", "--git-dir", "/repo/.git", "rev-parse", "HEAD"],
      ["--no-optional-locks", "--git-dir=/repo/.git", "rev-parse", "--git-common-dir"],
      ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
      ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir", "--show-prefix"],
      ["version"],
      ["var", "GIT_ATTR_GLOBAL"],
      ["var", "GIT_ATTR_SYSTEM"],
      ["worktree", "list", "--porcelain"],
      ["ls-files", "-s", "-z"],
      ["ls-files", "-v", "-z"],
      [
        "--no-lazy-fetch",
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
      ],
      [
        "--no-lazy-fetch",
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "--cached",
        "--ignored",
        "--exclude-standard",
        "-z",
      ],
      ["check-ignore", "--stdin", "-z"],
      ["--no-lazy-fetch", "rev-parse", "HEAD^{tree}"],
      ["--no-lazy-fetch", "ls-tree", "-r", "-z", "--full-tree", "HEAD"],
      ["--no-lazy-fetch", "cat-file", "-t", "HEAD"],
      ["--no-lazy-fetch", "cat-file", "-e", "0123456789abcdef0123456789abcdef01234567^{commit}"],
      ["--no-lazy-fetch", "cat-file", "commit", "refs/threadlines/checkpoints/t/1^{commit}"],
      ["--no-lazy-fetch", "cat-file", "blob", "0123456789abcdef0123456789abcdef01234567"],
      ["--no-lazy-fetch", "cat-file", "--batch"],
      ["--no-lazy-fetch", "cat-file", "--batch-check"],
      ["--no-lazy-fetch", "cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
      ["--no-lazy-fetch", "for-each-ref", "--format=%(refname)", "refs/heads"],
      ["--no-lazy-fetch", "for-each-ref", "--count=1", "--format=%(refname)", "refs/heads/main"],
      [
        "--git-dir",
        "/repo/.git",
        "--no-lazy-fetch",
        "for-each-ref",
        "--format=%(refname)%09%(committerdate:unix)%09%(symref)",
        "refs/heads",
        "refs/remotes",
      ],
      [
        "--no-lazy-fetch",
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname)%00%(objectname)%00%(tree)%00%(committerdate:iso-strict)%00%(contents)%1e",
        "refs/threadlines/worktree-snapshots",
      ],
      [
        "--no-lazy-fetch",
        "for-each-ref",
        "--format=%(refname) %(objecttype) %(*objecttype) %(objectname)",
        "refs/threadlines/checkpoints/t/1",
      ],
      ["--no-lazy-fetch", "merge-base", "HEAD", "main"],
      [
        "--no-lazy-fetch",
        "diff-tree",
        "--no-ext-diff",
        "--no-textconv",
        "--no-commit-id",
        "--name-only",
        "-r",
        "HEAD",
      ],
    ]) {
      expect(isPlainGitRead(args), args.join(" ")).toBe(true);
    }
  });

  it("refuses anything that can write, ask for help, or start another program", () => {
    for (const args of [
      ["status", "--porcelain=2"],
      ["-c", "diff.autoRefreshIndex=false", "diff", "HEAD", "--numstat"],
      ["log", "-1"],
      ["commit", "-m", "message"],
      ["fetch", "origin"],
      ["config", "user.name", "Someone"],
      ["config", "--unset", "branch.main.remote"],
      ["config", "--edi"],
      ["symbolic-ref", "HEAD", "refs/heads/other"],
      ["symbolic-ref", "--del", "HEAD"],
      ["remote", "add", "fork", "https://example.com/fork.git"],
      // Formats can verify signatures, run describe or follow the locale.
      ["for-each-ref", "--format=%(refname)", "refs/heads"],
      ["--no-lazy-fetch", "for-each-ref", "--format=%(describe)", "refs/heads"],
      ["--no-lazy-fetch", "for-each-ref", "--format=%(committerdate:relative)", "refs/heads"],
      ["--no-lazy-fetch", "for-each-ref", "--format=%(signature)", "refs/heads"],
      ["--no-lazy-fetch", "for-each-ref", "--format=%(refname", "refs/heads"],
      ["--no-lazy-fetch", "for-each-ref", "--format=%(refname)"],
      ["--no-lazy-fetch", "for-each-ref", "--merged", "refs/heads"],
      ["cat-file", "commit", "HEAD"],
      ["--no-lazy-fetch", "cat-file", "-p", "HEAD"],
      ["--no-lazy-fetch", "cat-file", "--textconv", "HEAD:README.md"],
      ["--no-lazy-fetch", "cat-file", "--filters", "HEAD:README.md"],
      ["--no-lazy-fetch", "cat-file", "--batch-check=%(describe)"],
      ["--no-lazy-fetch", "cat-file", "--batch-all-objects", "--batch-check"],
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      ["--no-lazy-fetch", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      [
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
      ],
      ["merge-base", "HEAD", "main"],
      ["rev-list", "--count", "--grep=^fix", "HEAD..main"],
      // Paths, trees and the index can fetch in a partial clone or run fsmonitor.
      ["rev-list", "--objects", "--all"],
      ["rev-list", "--count", "HEAD", "src"],
      ["rev-list", "--count", "HEAD..main", "--", "src"],
      ["rev-parse", "HEAD~1:dir/file"],
      ["rev-parse", ":file"],
      ["rev-parse", "HEAD^{tree}"],
      ["rev-parse", "--shared-index-path"],
      ["show-ref", "--heads"],
      ["rev-parse", "--help"],
      ["--help", "rev-parse"],
      ["-h", "rev-parse"],
      ["--paginate", "rev-parse", "HEAD"],
      ["--exec-path=C:\\other", "rev-parse", "HEAD"],
      ["-c", "a=b"],
      [],
    ]) {
      expect(isPlainGitRead(args), args.join(" ")).toBe(false);
    }
  });
});

describe("planGitLaunch", () => {
  it("starts plain reads on the real git.exe, detached and with the C locale", () => {
    expect(planGitLaunch({ realGit: REAL_GIT }, ["rev-parse", "HEAD"])).toEqual({
      command: REAL_GIT,
      detached: true,
      windowsHide: true,
      env: { LC_ALL: "C" },
    });
  });

  it("starts everything else through the launcher, as before", () => {
    expect(planGitLaunch({ realGit: REAL_GIT }, ["status"])).toEqual({ command: "git", env: {} });
    expect(planGitLaunch({ realGit: null }, ["rev-parse", "HEAD"])).toEqual({
      command: "git",
      env: {},
    });
  });
});

describe("probeGitInstall", () => {
  it("finds the real git.exe behind Git for Windows' launcher", async () => {
    expect(await probeGitInstall({ PATH: "x" }, windowsProbe({ onPath: LAUNCHER }))).toEqual({
      realGit: REAL_GIT,
    });
    // Newer x64 builds live under ucrt64.
    const ucrt = `${GIT_FOR_WINDOWS}\\ucrt64\\bin\\git.exe`;
    expect(
      await probeGitInstall(
        {},
        windowsProbe({
          onPath: `${GIT_FOR_WINDOWS}\\bin\\git.exe`,
          execPath: `${GIT_FOR_WINDOWS}\\ucrt64\\libexec\\git-core`,
          files: [ucrt, `${GIT_FOR_WINDOWS}\\usr\\bin\\sh.exe`],
        }),
      ),
    ).toEqual({ realGit: ucrt });
  });

  it("leaves git alone wherever the real binary can't be trusted to act the same", async () => {
    const none = { realGit: null };
    // Started from Git Bash: the real binary would leave PATH without `sh`.
    expect(
      await probeGitInstall({ MSYSTEM: "MINGW64" }, windowsProbe({ onPath: LAUNCHER })),
    ).toEqual(none);
    // GIT_EXEC_PATH can point the probe at another install.
    expect(
      await probeGitInstall(
        { GIT_EXEC_PATH: "D:\\git\\mingw64\\libexec\\git-core" },
        windowsProbe({ onPath: LAUNCHER }),
      ),
    ).toEqual(none);
    // A shim can add arguments or settings of its own; it is not even run.
    let shimRan = false;
    expect(
      await probeGitInstall(
        {},
        {
          ...windowsProbe({ onPath: "C:\\Users\\me\\scoop\\shims\\git.exe" }),
          readExecPath: async () => {
            shimRan = true;
            return "C:/Users/me/scoop/apps/git/current/mingw64/libexec/git-core";
          },
        },
      ),
    ).toEqual(none);
    expect(shimRan).toBe(false);
    expect(await probeGitInstall({}, windowsProbe({ onPath: "C:\\tools\\git.cmd" }))).toEqual(none);
    expect(await probeGitInstall({}, windowsProbe({ onPath: null }))).toEqual(none);
    expect(await probeGitInstall({}, windowsProbe({ onPath: LAUNCHER, execPath: null }))).toEqual(
      none,
    );
    // Cygwin or MSYS2 git reports a POSIX exec path.
    expect(
      await probeGitInstall({}, windowsProbe({ onPath: LAUNCHER, execPath: "/usr/lib/git-core" })),
    ).toEqual(none);
    // No shell for hooks: not a Git for Windows layout.
    expect(
      await probeGitInstall({}, windowsProbe({ onPath: LAUNCHER, files: [REAL_GIT] })),
    ).toEqual(none);
    expect(
      await probeGitInstall({}, { ...windowsProbe({ onPath: LAUNCHER }), platform: "darwin" }),
    ).toEqual(none);
  });
});

describe("git on a Mac without Apple's developer tools", () => {
  const launchWith = (onPath: string | null, installed: boolean, configured?: string) =>
    resolveGitLaunch(["status"], {}, configured).pipe(
      Effect.provideService(GitInstallProbe, {
        ...windowsProbe({ onPath }),
        platform: "darwin",
        appleDeveloperToolsInstalled: () => installed,
      }),
    );

  it.effect("starts another git on PATH, or none at all", () =>
    Effect.gen(function* () {
      const none = { command: "git", notSetUp: GIT_NOT_SET_UP_ON_MAC, env: {} };
      expect(yield* launchWith(null, false)).toEqual(none);
      expect(yield* launchWith("/opt/homebrew/bin/git", false, "/usr/bin/git")).toEqual(none);
      expect(yield* launchWith("/opt/homebrew/bin/git", false)).toMatchObject({
        command: "/opt/homebrew/bin/git",
      });
      // With the tools, or a git the user picked, nothing changes.
      expect(yield* launchWith(null, true)).toEqual({ command: "git", env: {} });
      expect(yield* launchWith(null, false, "/opt/custom/git")).toMatchObject({
        command: "/opt/custom/git",
      });
    }),
  );
});

describe("custom gitBinaryPath launch", () => {
  it.effect("uses explicit custom gitBinaryPath directly without falling back to PATH git", () =>
    Effect.gen(function* () {
      const customGitPath =
        process.platform === "win32" ? "C:\\Custom\\Git\\cmd\\git.exe" : "/opt/custom/bin/git";
      const launch = yield* resolveGitLaunch(["rev-parse", "HEAD"], {}, customGitPath);
      expect(launch).toEqual({
        command: customGitPath,
        explicit: true,
        env: {},
      });

      const attempted: string[] = [];
      const error = yield* spawnGitWithFallback(launch, {}, (candidate) => {
        attempted.push(candidate.command);
        return Effect.fail("spawn-failed");
      }).pipe(Effect.flip);

      expect(error).toBe("spawn-failed");
      expect(attempted).toEqual([customGitPath]);
    }),
  );

  it.effect("rejects relative custom gitBinaryPath values before spawning anything", () =>
    Effect.gen(function* () {
      const launch = yield* resolveGitLaunch(["status"], {}, "./tools/git");
      expect(launch.invalidReason).toMatch(/absolute (?:Windows )?path/iu);

      const attempted: string[] = [];
      const error = yield* spawnGitWithFallback(launch, {}, (candidate) => {
        attempted.push(candidate.command);
        return Effect.succeed("should-not-run");
      }).pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "InvalidGitBinaryPathError" });
      expect(attempted).toEqual([]);
    }),
  );
});
