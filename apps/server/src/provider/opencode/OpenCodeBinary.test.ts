// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  openCodeDownloadTarget,
  openCodeMaintenanceResolver,
  openCodeOneMigrationCapabilities,
} from "./OpenCodeBinary.ts";
import { openCodeDatabaseLocation } from "./OpenCodeDataPaths.ts";

describe("openCodeMaintenanceResolver", () => {
  // Homebrew carries OpenCode 2 as core `opencode` and as the tap's
  // `opencode-v2`; upgrading the one that is not installed fails.
  it.each([
    ["/opt/homebrew/Cellar/opencode/2.0.20/bin/opencode", "opencode"],
    ["/opt/homebrew/Cellar/opencode-v2/2.0.22/bin/opencode", "anomalyco/tap/opencode-v2"],
    [
      "/home/linuxbrew/.linuxbrew/Cellar/opencode-v2/2.0.22/bin/opencode",
      "anomalyco/tap/opencode-v2",
    ],
  ])("upgrades the Homebrew formula %s belongs to", (realCommandPath, formula) => {
    const capabilities = openCodeMaintenanceResolver({ PATH: "" }, "opencode").resolve({
      binaryPath: "/opt/homebrew/bin/opencode",
      platform: "darwin",
      env: { PATH: "" },
      realCommandPath,
    });
    expect(capabilities.update?.args).toEqual(["upgrade", formula]);
  });

  // OpenCode 2 is a separate package: Update on a 1.x binary swaps the install
  // using the method that put 1.x there.
  const move = (input: {
    readonly commandPath: string;
    readonly realCommandPath?: string;
    readonly platform: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    /** What the regular resolution saw; a bare name that resolved nowhere falls back to npm. */
    readonly resolvedAs?: string;
  }) => {
    const env = input.env ?? { PATH: process.env.PATH };
    const base = openCodeMaintenanceResolver(env, input.commandPath).resolve({
      binaryPath: input.resolvedAs ?? input.commandPath,
      platform: input.platform,
      env: { PATH: "" },
      realCommandPath: input.realCommandPath ?? input.commandPath,
    });
    const moved = openCodeOneMigrationCapabilities(base, {
      commandPath: input.commandPath,
      realCommandPath: input.realCommandPath ?? input.commandPath,
      env,
      platform: input.platform,
    });
    // The regular reinstall aims at the 1.x copy; the move must not carry it along.
    expect(moved.repair).toBeUndefined();
    return moved.update;
  };

  it.each([
    [
      "npm",
      {
        commandPath: "/usr/local/bin/opencode",
        realCommandPath: "/usr/local/lib/node_modules/opencode-ai/bin/opencode.exe",
        platform: "linux",
      },
      "npm uninstall -g opencode-ai ; npm install -g @opencode/cli@latest",
    ],
    [
      "pnpm",
      { commandPath: "/Users/me/Library/pnpm/opencode", platform: "darwin" },
      "pnpm remove -g opencode-ai ; pnpm add -g @opencode/cli@latest --allow-build=@opencode/cli || pnpm add -g @opencode/cli@latest",
    ],
    [
      "bun",
      {
        commandPath: "/Users/me/.bun/bin/opencode",
        realCommandPath: "/Users/me/.bun/install/global/node_modules/opencode-ai/bin/opencode",
        platform: "darwin",
      },
      "bun remove -g opencode-ai ; bun i -g @opencode/cli@latest && bun pm -g trust @opencode/cli",
    ],
    [
      "Homebrew",
      {
        commandPath: "/opt/homebrew/bin/opencode",
        realCommandPath: "/opt/homebrew/Cellar/opencode/1.18.34/bin/opencode",
        platform: "darwin",
      },
      "brew uninstall opencode ; brew install anomalyco/tap/opencode-v2",
    ],
  ] as const)("moves a 1.x install from %s to OpenCode 2", (_method, input, script) => {
    const update = move(input);
    expect(update ? [update.executable, ...update.args] : null).toEqual(["/bin/sh", "-c", script]);
  });

  it.each([
    [
      "a download the npm fallback guessed at",
      { commandPath: "/srv/tools/opencode", platform: "linux", resolvedAs: "opencode" },
    ],
    [
      "a path inside the keg the move deletes",
      { commandPath: "/opt/homebrew/Cellar/opencode/1.18.34/bin/opencode", platform: "darwin" },
    ],
    [
      "Homebrew's per-formula link, which the move deletes",
      {
        commandPath: "/opt/homebrew/opt/opencode/bin/opencode",
        realCommandPath: "/opt/homebrew/Cellar/opencode/1.18.34/bin/opencode",
        platform: "darwin",
      },
    ],
  ] as const)("offers no move for %s", (_case, input) => {
    expect(move(input)).toBeNull();
  });

  const downloads = {
    command: "Install OpenCode (Threadlines downloads it)",
    run: expect.anything(),
  };
  const updates = {
    command: "Update OpenCode (Threadlines downloads it)",
    run: expect.anything(),
  };

  it("downloads OpenCode itself on Windows without npm, and updates that copy the same way", () => {
    const env = { PATH: "", USERPROFILE: "C:/Users/me" };
    const resolver = openCodeMaintenanceResolver(env, "opencode");
    const missing = resolver.resolve({ binaryPath: "opencode", platform: "win32", env });
    expect(missing.install).toMatchObject(downloads);
    expect(missing.installBlocker).toBeUndefined();

    const commandPath = "C:/Users/me/.opencode/bin/opencode.exe";
    const installed = resolver.resolve({ binaryPath: commandPath, platform: "win32", env });
    // OpenCode's own upgrade runs a bash script, which Windows doesn't have.
    expect(installed.update).toMatchObject({ ...updates, lockKey: "opencode-native" });
    expect(installed.repair).toMatchObject({ ...downloads, lockKey: "opencode-native" });
    // The same download moves a 1.x copy to OpenCode 2.
    expect(move({ commandPath, platform: "win32", env })).toMatchObject(updates);
  });

  it.skipIf(process.platform === "win32")(
    "runs OpenCode's script only where it can, and downloads OpenCode itself elsewhere",
    () => {
      const tools = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "opencode-tools-"));
      const addTool = (dir: string, name: string) => {
        const folder = NodePath.join(tools, dir);
        NodeFS.mkdirSync(folder, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(folder, name), "#!/bin/sh\n", { mode: 0o755 });
        return folder;
      };
      const bash = addTool("bash", "bash");
      const withCurl = { PATH: `${bash}:${addTool("curl", "curl")}`, HOME: process.env.HOME };
      // A new Ubuntu: OpenCode's script calls curl itself, so wget doesn't do.
      const withWget = { PATH: `${bash}:${addTool("wget", "wget")}`, HOME: process.env.HOME };
      const install = (env: NodeJS.ProcessEnv) =>
        openCodeMaintenanceResolver(env, "opencode").resolve({
          binaryPath: "opencode",
          platform: "linux",
          env,
        }).install;
      const script = {
        command: "curl -fsSL https://opencode.ai/v2/install | bash",
        executable: "bash",
        // A download that fails must not read as an install that worked.
        args: ["-c", "set -o pipefail; curl -fsSL https://opencode.ai/v2/install | bash"],
      };
      expect(install(withCurl)).toMatchObject(script);
      expect(install(withWget)).toMatchObject(downloads);

      const commandPath = "/home/me/.opencode/bin/opencode";
      expect(move({ commandPath, platform: "linux", env: withCurl })).toMatchObject(script);
      expect(move({ commandPath, platform: "linux", env: withWget })).toMatchObject(updates);
    },
  );

  it("downloads over the copy in use, also in another home folder, and never over another install", () => {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "opencode-target-")),
    );
    const program = process.platform === "win32" ? "opencode.exe" : "opencode";
    const makeCopy = (...folders: ReadonlyArray<string>) => {
      const folder = NodePath.join(root, ...folders);
      NodeFS.mkdirSync(folder, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(folder, program), "", { mode: 0o755 });
      return NodePath.join(folder, program);
    };
    const home = NodePath.join(root, "home");
    const env = { HOME: home, PATH: "" };
    const inHome = NodePath.join(home, ".opencode", "bin", program);
    const elsewhere = makeCopy("tools", ".opencode", "bin");
    expect(openCodeDownloadTarget(elsewhere, env)).toBe(elsewhere);
    expect(openCodeDownloadTarget(makeCopy("scoop"), env)).toBe(inHome);
  });

  it("runs the move with the instance's own PATH", () => {
    const update = move({
      commandPath: "/Users/me/.bun/bin/opencode",
      platform: "darwin",
      env: { PATH: "/opt/node-20/bin:/usr/bin" },
    });
    expect(update?.environmentPatch).toEqual({ PATH: "/opt/node-20/bin:/usr/bin" });
  });
});

describe("openCodeDatabaseLocation", () => {
  it("expands ~ in accountFolder and overrides mixed-case opencode_db on Windows", () => {
    expect(
      openCodeDatabaseLocation({
        accountFolder: "~/opencode-work",
        environment: {},
      }),
    ).toEqual({
      file: NodePath.join(NodeOS.homedir(), "opencode-work", "opencode.db"),
    });

    expect(
      openCodeDatabaseLocation({
        accountFolder: "/Users/alice/opencode-work",
        environment: {},
        platform: "darwin",
      }),
    ).toEqual({
      file: "/Users/alice/opencode-work/opencode.db",
    });

    expect(
      openCodeDatabaseLocation({
        accountFolder: "C:\\accounts\\opencode-work",
        environment: { opencode_db: "C:\\old\\opencode.db" },
        platform: "win32",
      }),
    ).toEqual({
      file: "C:\\accounts\\opencode-work\\opencode.db",
    });
  });
});
