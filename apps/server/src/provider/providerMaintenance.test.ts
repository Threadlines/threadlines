// @effect-diagnostics nodeBuiltinImport:off
import { afterEach, describe, expect, it } from "@effect/vitest";
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import os from "node:os";
import path from "node:path";
import { ProviderDriverKind, ProviderInstanceId } from "@threadlines/contracts";
import { randomUUIDv4 } from "@threadlines/shared/uuid";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import {
  type ProviderMaintenanceCapabilities,
  clearLatestProviderVersionCacheForTests,
  createProviderVersionAdvisory,
  enrichProviderSnapshotWithVersionAdvisory,
  makePackageManagedProviderMaintenanceResolver,
  makeProviderMaintenanceCapabilities,
  makeStaticProviderMaintenanceResolver,
  makeWindowsNativeInstaller,
  normalizeCommandPath,
  pinProviderUpdate,
  resolveProviderMaintenanceCapabilitiesEffect,
  npmGlobalReinstallAction,
} from "./providerMaintenance.ts";
import { buildServerProvider } from "./providerSnapshot.ts";
import { resolveClaudeMaintenanceCapabilities } from "./Drivers/ClaudeMaintenance.ts";
import { CODEX_MAINTENANCE_RESOLVER } from "./Drivers/CodexDriver.ts";

const driver = (value: string) => ProviderDriverKind.make(value);
const noInstallOrManualUpdate = {
  install: null,
  manualUpdateCommand: null,
  advisoryMessage: null,
} as const;
const windowsInstallerCommand = "irm https://example.test/install.ps1 | iex";
const windowsInstallerCommandEncoded = Buffer.from(windowsInstallerCommand, "utf16le").toString(
  "base64",
);
const makeTempDir = Effect.fn("makeTempDir")(function* (name: string) {
  const id = yield* randomUUIDv4;
  return path.join(os.tmpdir(), `${name}-${id}`);
});

const WINDOWS_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const nativeWindowsInstall = makeWindowsNativeInstaller({
  url: "https://example.test/install.ps1",
  lockKey: "package-tool-native",
  environmentPatch: { PACKAGE_TOOL_NON_INTERACTIVE: "1" },
});
const nativeWindowsTool = makePackageManagedProviderMaintenanceResolver({
  provider: driver("packageTool"),
  npmPackageName: "@example/package-tool",
  homebrewFormula: null,
  nativeInstall: { win32: nativeWindowsInstall },
  nativeUpdate: {
    ...nativeWindowsInstall,
    isCommandPath: (value) => value.endsWith("package-tool.exe"),
  },
});

/**
 * Put an executable named `name` in `dir` for the platform the test is
 * actually running on, so PATH lookups behave the way they would in
 * production. Returns the directory, for use as a PATH entry.
 */
function writeCommandShim(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    writeFileSync(path.join(dir, `${name}.cmd`), "@echo off\r\n");
    return dir;
  }
  const commandPath = path.join(dir, name);
  writeFileSync(commandPath, "#!/bin/sh\n");
  chmodSync(commandPath, 0o755);
  return dir;
}

function linkPackageCommand(input: {
  readonly packageBinDir: string;
  readonly packageBinPath: string;
  readonly commandPath: string;
}): void {
  if (process.platform === "win32") {
    symlinkSync(input.packageBinDir, input.commandPath, "junction");
    return;
  }
  symlinkSync(input.packageBinPath, input.commandPath);
}

const isNativeTestCommandPath =
  (expectedPathSegment: string) =>
  (commandPath: string): boolean =>
    normalizeCommandPath(commandPath).includes(expectedPathSegment);
const packageToolUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("packageTool"),
  npmPackageName: "@example/package-tool",
  homebrewFormula: "package-tool",
  nativeUpdate: null,
});
const nativePackageToolUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("nativePackageTool"),
  npmPackageName: "@example/native-package-tool",
  homebrewFormula: "native-package-tool",
  nativeUpdate: {
    executable: "native-package-tool",
    args: ["update"],
    lockKey: "native-package-tool-native",
    isCommandPath: isNativeTestCommandPath("/.local/bin/native-package-tool"),
  },
});
const nativePackageToolPlatformOverrideUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("nativePackageTool"),
  npmPackageName: "@example/native-package-tool",
  homebrewFormula: "native-package-tool",
  nativeUpdate: {
    executable: "native-package-tool",
    args: ["update"],
    lockKey: "native-package-tool-native",
    isCommandPath: isNativeTestCommandPath("/.local/bin/native-package-tool"),
    platformUpdateOverrides: {
      win32: {
        executable: "powershell.exe",
        args: [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-EncodedCommand",
          windowsInstallerCommandEncoded,
        ],
        lockKey: "native-package-tool-installer-win32",
        displayCommand: windowsInstallerCommand,
        advisoryMessage:
          "Run the native-package-tool Windows installer instead of native-package-tool update.",
      },
    },
  },
});
const scopedPackageToolUpdate = makePackageManagedProviderMaintenanceResolver({
  provider: driver("scopedPackageTool"),
  npmPackageName: "@example/scoped-package-tool",
  homebrewFormula: "example/tap/scoped-package-tool",
  nativeUpdate: {
    executable: "scoped-package-tool",
    args: ["upgrade"],
    lockKey: "scoped-package-tool-native",
    isCommandPath: isNativeTestCommandPath("/.scoped-package-tool/bin/scoped-package-tool"),
  },
});
const staticToolUpdate = makeStaticProviderMaintenanceResolver(
  makeProviderMaintenanceCapabilities({
    provider: driver("staticTool"),
    packageName: null,
    updateExecutable: "static-tool",
    updateArgs: ["update"],
    updateLockKey: "static-tool",
  }),
);

afterEach(() => {
  clearLatestProviderVersionCacheForTests();
});

describe("providerMaintenance", () => {
  it("installs a missing Windows provider without npm and keeps its native updater", () => {
    const install = nativeWindowsTool.resolve({
      binaryPath: "missing-package-tool",
      platform: "win32",
      env: { PATH: "" },
    }).install;
    expect(install).toMatchObject({
      executable: "powershell.exe",
      lockKey: "package-tool-native",
      environmentPatch: { PACKAGE_TOOL_NON_INTERACTIVE: "1" },
    });
    const encoded = install?.args.at(-1);
    expect(Buffer.from(encoded ?? "", "base64").toString("utf16le")).toContain(
      "irm 'https://example.test/install.ps1' | iex",
    );
    const found = nativeWindowsTool.resolve({
      binaryPath: "C:\\Users\\alice\\.local\\bin\\package-tool.exe",
      platform: "win32",
      env: { PATH: "" },
    });
    expect(found.update).toEqual(install);
    // A copy the installer made that cannot start is put back by the installer.
    expect(found.repair).toEqual(install);
  });

  it.effect("preserves an explicit npm install prefix even when a native installer exists", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-native-install-prefix");
      mkdirSync(tempDir, { recursive: true });
      writeFileSync(path.join(tempDir, "npm.cmd"), "@echo off\r\n");
      const install = nativeWindowsTool.resolve({
        binaryPath: "missing-package-tool",
        platform: "win32",
        env: { PATH: tempDir, PATHEXT: WINDOWS_PATHEXT, NPM_CONFIG_PREFIX: tempDir },
      }).install;
      expect(install).toMatchObject({
        executable: "npm",
        environmentPatch: { NPM_CONFIG_PREFIX: tempDir },
      });
    }),
  );

  it("does not offer a default install for an explicit custom binary path", () => {
    expect(
      nativeWindowsTool.resolve({
        binaryPath: "C:\\custom\\missing.exe",
        platform: "win32",
        env: { PATH: "" },
      }).install,
    ).toBeNull();
  });
  it("marks providers with unknown current versions as unknown", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("packageTool"),
        currentVersion: null,
        latestVersion: "9.9.9",
      }),
    ).toMatchObject({
      status: "unknown",
      currentVersion: null,
      latestVersion: "9.9.9",
    });
  });

  it("marks providers with unknown latest versions as unknown", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("packageTool"),
        currentVersion: "1.0.0",
        latestVersion: null,
      }),
    ).toMatchObject({
      status: "unknown",
      currentVersion: "1.0.0",
      latestVersion: null,
      message: null,
    });
  });

  it("marks installed providers behind latest when a newer provider version is available", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("nativePackageTool"),
        currentVersion: "2.1.110",
        latestVersion: "2.1.117",
        maintenanceCapabilities: nativePackageToolUpdate.resolve(),
      }),
    ).toMatchObject({
      status: "behind_latest",
      currentVersion: "2.1.110",
      latestVersion: "2.1.117",
      updateCommand: "npm install -g @example/native-package-tool@latest",
      canUpdate: true,
      message: "Install the update now or review provider settings.",
    });
  });

  it.effect("offers an update from the provider's own latest release when it is not on npm", () =>
    Effect.gen(function* () {
      // fx and Cursor ship outside npm; their status check reports the newest
      // release (GitHub, `agent about`) and that alone must light up Update.
      const draft = buildServerProvider({
        driver: driver("staticTool"),
        presentation: { displayName: "Static Tool" },
        enabled: true,
        checkedAt: "2026-09-24T00:00:00.000Z",
        models: [],
        probe: {
          installed: true,
          version: "0.0.7",
          latestVersion: "0.0.10",
          status: "ready",
          auth: { status: "authenticated" },
        },
      });
      const enriched = yield* enrichProviderSnapshotWithVersionAdvisory(
        {
          ...draft,
          instanceId: ProviderInstanceId.make("staticTool"),
          driver: driver("staticTool"),
        },
        staticToolUpdate.resolve(),
      ).pipe(Effect.provide(FetchHttpClient.layer));

      expect(enriched.versionAdvisory).toMatchObject({
        status: "behind_latest",
        currentVersion: "0.0.7",
        latestVersion: "0.0.10",
        updateCommand: "static-tool update",
        canUpdate: true,
      });
    }),
  );

  it("keeps update commands owned by provider maintenance capabilities", () => {
    expect(staticToolUpdate.resolve()).toEqual({
      provider: driver("staticTool"),
      packageName: null,
      update: {
        command: "static-tool update",

        executable: "static-tool",

        args: ["update"],

        lockKey: "static-tool",
      },
      ...noInstallOrManualUpdate,
    });
  });

  it.effect(
    "switches package-managed providers to vite-plus updates when the resolved binary lives in vite-plus global bin",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-vite-plus-capabilities");
        const vitePlusBinDir = path.join(tempDir, ".vite-plus", "bin");
        mkdirSync(vitePlusBinDir, { recursive: true });
        const packageToolPath = path.join(vitePlusBinDir, "package-tool");
        writeFileSync(packageToolPath, "#!/bin/sh\n");
        chmodSync(packageToolPath, 0o755);

        expect(
          packageToolUpdate.resolve({
            binaryPath: packageToolPath,
            platform: "darwin",
            env: {
              PATH: vitePlusBinDir,
            },
          }),
        ).toEqual({
          provider: driver("packageTool"),
          packageName: "@example/package-tool",
          update: {
            command: "vp i -g @example/package-tool",

            executable: "vp",

            args: ["i", "-g", "@example/package-tool"],

            lockKey: "vite-plus-global",
          },
          ...noInstallOrManualUpdate,
        });
      }),
  );

  it.effect(
    "switches package-managed providers to bun updates when the resolved binary lives in bun's global bin",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-bun-capabilities");
        const bunBinDir = path.join(tempDir, ".bun", "bin");
        mkdirSync(bunBinDir, { recursive: true });
        writeFileSync(path.join(bunBinDir, "native-package-tool.exe"), "MZ");
        const bunUpdate = {
          command: "bun i -g @example/native-package-tool@latest",
          executable: "bun",
          args: ["i", "-g", "@example/native-package-tool@latest"],
          lockKey: "bun-global",
        };

        expect(
          nativePackageToolUpdate.resolve({
            binaryPath: "native-package-tool",
            platform: "win32",
            env: {
              PATH: bunBinDir,
              PATHEXT: ".COM;.EXE;.BAT;.CMD",
            },
          }),
        ).toEqual({
          provider: driver("nativePackageTool"),
          packageName: "@example/native-package-tool",
          update: bunUpdate,
          // bun's install of `@latest` also fetches a platform package that went
          // missing; the reinstall is aimed at the bun home this copy is in.
          repair: {
            ...bunUpdate,
            environmentPatch: { BUN_INSTALL: path.join(tempDir, ".bun") },
          },
          ...noInstallOrManualUpdate,
        });
      }),
  );

  it.effect(
    "switches package-managed providers to pnpm updates when the resolved binary lives in pnpm's global bin",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-pnpm-capabilities");
        const pnpmHomeDir = path.join(tempDir, ".local", "share", "pnpm");
        mkdirSync(pnpmHomeDir, { recursive: true });
        const scopedPackageToolPath = path.join(pnpmHomeDir, "scoped-package-tool");
        writeFileSync(scopedPackageToolPath, "#!/bin/sh\n");
        chmodSync(scopedPackageToolPath, 0o755);

        expect(
          scopedPackageToolUpdate.resolve({
            binaryPath: scopedPackageToolPath,
            platform: "darwin",
            env: {
              PATH: pnpmHomeDir,
            },
          }),
        ).toEqual({
          provider: driver("scopedPackageTool"),
          packageName: "@example/scoped-package-tool",
          update: {
            command: "pnpm add -g @example/scoped-package-tool@latest",

            executable: "pnpm",

            args: ["add", "-g", "@example/scoped-package-tool@latest"],

            lockKey: "pnpm-global",
          },
          ...noInstallOrManualUpdate,
        });
      }),
  );

  it("binds Windows npm updates to the prefix containing the resolved provider shim", () => {
    const appData = "C:\\Users\\Alice Smith\\AppData\\Roaming";
    const npmPrefix = `${appData}\\npm`;
    const windowsNpmUpdate = {
      command: `npm --prefix "${npmPrefix}" install -g @example/package-tool@latest`,
      executable: "npm",
      args: ["install", "-g", "@example/package-tool@latest"],
      lockKey: "npm-global",
      environmentPatch: { NPM_CONFIG_PREFIX: npmPrefix },
    };

    expect(
      packageToolUpdate.resolve({
        binaryPath: `${npmPrefix}\\package-tool.cmd`,
        platform: "win32",
        env: {
          APPDATA: appData,
          PATH: "C:\\fnm\\current;C:\\Program Files\\nodejs",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
      }),
    ).toEqual({
      provider: driver("packageTool"),
      packageName: "@example/package-tool",
      update: windowsNpmUpdate,
      // Found in npm's folder: the same command, same prefix, reinstalls it.
      repair: windowsNpmUpdate,
      ...noInstallOrManualUpdate,
    });
  });

  it("binds FNM-managed Windows provider shims to their multishell prefix", () => {
    const npmPrefix = "C:\\Users\\alice\\AppData\\Local\\fnm_multishells\\1234_session";

    expect(
      packageToolUpdate.resolve({
        binaryPath: `${npmPrefix}\\package-tool.cmd`,
        platform: "win32",
        env: {
          PATH: "C:\\Windows\\System32",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
      }),
    ).toMatchObject({
      update: {
        command: `npm --prefix "${npmPrefix}" install -g @example/package-tool@latest`,
        executable: "npm",
        args: ["install", "-g", "@example/package-tool@latest"],
        environmentPatch: { NPM_CONFIG_PREFIX: npmPrefix },
      },
    });
  });

  it("switches package-tool to Homebrew updates when the binary resolves through Homebrew", () => {
    expect(
      packageToolUpdate.resolve({
        binaryPath: "/opt/homebrew/bin/package-tool",
        platform: "darwin",
        env: {
          PATH: "",
        },
      }),
    ).toEqual({
      provider: driver("packageTool"),
      packageName: "@example/package-tool",
      update: {
        command: "brew upgrade package-tool",

        executable: "brew",

        args: ["upgrade", "package-tool"],

        lockKey: "homebrew",
      },
      repair: {
        command: "brew reinstall package-tool",
        // The Homebrew this copy belongs to, not whichever `brew` is first on PATH.
        executable: "/opt/homebrew/bin/brew",
        args: ["reinstall", "package-tool"],
        lockKey: "homebrew",
      },
      ...noInstallOrManualUpdate,
    });
  });

  it("switches package-tool to Homebrew updates when the binary resolves through Linuxbrew", () => {
    expect(
      packageToolUpdate.resolve({
        binaryPath: "/home/linuxbrew/.linuxbrew/bin/package-tool",
        platform: "linux",
        env: {
          PATH: "",
        },
      }).update,
    ).toEqual({
      command: "brew upgrade package-tool",
      executable: "brew",
      args: ["upgrade", "package-tool"],
      lockKey: "homebrew",
    });
  });

  it.effect(
    "switches native-package-tool to native updates when the binary resolves through the native installer",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-native-package-tool-native-capabilities");
        const nativeBinDir = path.join(tempDir, ".local", "bin");
        mkdirSync(nativeBinDir, { recursive: true });
        const nativePackageToolPath = path.join(nativeBinDir, "native-package-tool");
        writeFileSync(nativePackageToolPath, "#!/bin/sh\n");
        chmodSync(nativePackageToolPath, 0o755);

        expect(
          nativePackageToolUpdate.resolve({
            binaryPath: nativePackageToolPath,
            platform: "darwin",
            env: {
              PATH: nativeBinDir,
            },
          }),
        ).toEqual({
          provider: driver("nativePackageTool"),
          packageName: "@example/native-package-tool",
          update: {
            command: "native-package-tool update",

            executable: "native-package-tool",

            args: ["update"],

            lockKey: "native-package-tool-native",
          },
          ...noInstallOrManualUpdate,
        });
      }),
  );

  it("uses configured platform update overrides for native providers", () => {
    expect(
      nativePackageToolPlatformOverrideUpdate.resolve({
        binaryPath: "C:\\Users\\alice\\.local\\bin\\native-package-tool.exe",
        platform: "win32",
        env: {
          PATH: "",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
      }),
    ).toEqual({
      provider: driver("nativePackageTool"),
      packageName: "@example/native-package-tool",
      update: {
        command: windowsInstallerCommand,

        executable: "powershell.exe",

        args: [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-EncodedCommand",
          windowsInstallerCommandEncoded,
        ],

        lockKey: "native-package-tool-installer-win32",
      },
      install: null,
      manualUpdateCommand: null,
      advisoryMessage:
        "Run the native-package-tool Windows installer instead of native-package-tool update.",
    });

    expect(
      nativePackageToolPlatformOverrideUpdate.resolve({
        binaryPath: "/Users/alice/.local/bin/native-package-tool",
        platform: "darwin",
        env: {
          PATH: "",
        },
      }),
    ).toEqual({
      provider: driver("nativePackageTool"),
      packageName: "@example/native-package-tool",
      update: {
        command: "native-package-tool update",

        executable: "native-package-tool",

        args: ["update"],

        lockKey: "native-package-tool-native",
      },
      ...noInstallOrManualUpdate,
    });
  });

  it("keeps platform update overrides as one-click version advisories", () => {
    expect(
      createProviderVersionAdvisory({
        driver: driver("nativePackageTool"),
        currentVersion: "2.1.183",
        latestVersion: "2.1.185",
        maintenanceCapabilities: nativePackageToolPlatformOverrideUpdate.resolve({
          binaryPath: "C:\\Users\\alice\\.local\\bin\\native-package-tool.exe",
          platform: "win32",
          env: {
            PATH: "",
            PATHEXT: ".COM;.EXE;.BAT;.CMD",
          },
        }),
      }),
    ).toMatchObject({
      status: "behind_latest",
      currentVersion: "2.1.183",
      latestVersion: "2.1.185",
      updateCommand: windowsInstallerCommand,
      canUpdate: true,
      message:
        "Run the native-package-tool Windows installer instead of native-package-tool update.",
    });
  });

  it.effect(
    "switches scoped-package-tool to native upgrades when the binary resolves through the standalone installer",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* makeTempDir("t3-scoped-package-tool-native-capabilities");
        const nativeBinDir = path.join(tempDir, ".scoped-package-tool", "bin");
        mkdirSync(nativeBinDir, { recursive: true });
        const scopedPackageToolPath = path.join(nativeBinDir, "scoped-package-tool");
        writeFileSync(scopedPackageToolPath, "#!/bin/sh\n");
        chmodSync(scopedPackageToolPath, 0o755);

        expect(
          scopedPackageToolUpdate.resolve({
            binaryPath: scopedPackageToolPath,
            platform: "darwin",
            env: {
              PATH: nativeBinDir,
            },
          }),
        ).toEqual({
          provider: driver("scopedPackageTool"),
          packageName: "@example/scoped-package-tool",
          update: {
            command: "scoped-package-tool upgrade",

            executable: "scoped-package-tool",

            args: ["upgrade"],

            lockKey: "scoped-package-tool-native",
          },
          ...noInstallOrManualUpdate,
        });
      }),
  );

  it.effect("derives an npm global install for a provider CLI that resolves nowhere on PATH", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-npm-install-capabilities");
      const npmBinDir = writeCommandShim(path.join(tempDir, "npm-bin"), "npm");

      expect(
        packageToolUpdate.resolve({
          binaryPath: "package-tool",
          platform: process.platform,
          env: { PATH: npmBinDir, PATHEXT: WINDOWS_PATHEXT },
        }).install,
      ).toEqual({
        command: "npm install -g @example/package-tool@latest",
        executable: "npm",
        args: ["install", "-g", "@example/package-tool@latest"],
        lockKey: "npm-global",
      });
    }),
  );

  it.effect("offers no install capability when npm itself is missing", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-npm-install-capabilities-missing");
      const emptyBinDir = writeCommandShim(path.join(tempDir, "empty-bin"), "unrelated-tool");

      expect(
        packageToolUpdate.resolve({
          binaryPath: "package-tool",
          platform: process.platform,
          env: { PATH: emptyBinDir, PATHEXT: WINDOWS_PATHEXT },
        }).install,
      ).toBeNull();
    }),
  );

  it.effect("installs Claude and Codex with their own installers only where there is no npm", () =>
    Effect.gen(function* () {
      // Looks for commands the way macOS and Linux do, which a Windows PATH can't.
      if (process.platform === "win32") return;
      const tempDir = yield* makeTempDir("t3-script-install-capabilities");
      const curl = writeCommandShim(path.join(tempDir, "curl"), "curl");
      const bash = writeCommandShim(path.join(tempDir, "bash"), "bash");
      const npm = writeCommandShim(path.join(tempDir, "npm"), "npm");
      const configDir = path.join(tempDir, "claude-config");
      const installs = (folders: ReadonlyArray<string>, extraEnv: NodeJS.ProcessEnv = {}) =>
        Effect.gen(function* () {
          const options = {
            platform: "darwin" as const,
            env: { PATH: folders.join(":"), HOME: "/Users/alice", ...extraEnv },
          };
          const claude = yield* resolveClaudeMaintenanceCapabilities(configDir, {
            ...options,
            binaryPath: "claude",
          });
          return [
            claude.install,
            CODEX_MAINTENANCE_RESOLVER.resolve({ ...options, binaryPath: "codex" }).install,
          ];
        });

      expect(yield* installs([curl, bash])).toEqual([
        {
          command: "curl -fsSL https://claude.ai/install.sh | bash -s latest",
          executable: "bash",
          // A download that breaks off must not read as an install that worked.
          args: ["-c", "set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash -s latest"],
          lockKey: "claude-native",
        },
        {
          command: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
          executable: "bash",
          args: ["-c", "set -o pipefail; curl -fsSL https://chatgpt.com/codex/install.sh | sh"],
          lockKey: "codex-native",
          environmentPatch: { CODEX_NON_INTERACTIVE: "1" },
        },
      ]);
      expect((yield* installs([curl, bash, npm])).map((install) => install?.executable)).toEqual([
        "npm",
        "npm",
      ]);
      expect(yield* installs([bash])).toEqual([null, null]);
      // An npm prefix says where installs belong, so npm is waited for.
      expect(yield* installs([curl, bash], { NPM_CONFIG_PREFIX: tempDir })).toEqual([null, null]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("updates the Codex its own installer made by running that installer again", () => {
    const codex = CODEX_MAINTENANCE_RESOLVER.resolve({
      binaryPath: "/Users/alice/.local/bin/codex",
      realCommandPath: "/Users/alice/.codex/packages/standalone/releases/0.180.0/bin/codex",
      platform: "darwin",
      // An instance with its own HOME: the update must reach its copy, not the server's.
      env: { PATH: "", HOME: "/Users/alice" },
    });
    expect(codex.update).toMatchObject({
      command: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
      lockKey: "codex-native",
      environmentPatch: { CODEX_NON_INTERACTIVE: "1", HOME: "/Users/alice" },
    });
    expect(codex.repair).toEqual(codex.update);
  });

  it.effect("scopes the derived install to the configured npm prefix", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-npm-install-capabilities-prefix");
      const npmBinDir = writeCommandShim(path.join(tempDir, "npm-bin"), "npm");
      const npmPrefix = path.join(tempDir, "npm prefix");

      expect(
        packageToolUpdate.resolve({
          binaryPath: "package-tool",
          platform: process.platform,
          env: {
            PATH: npmBinDir,
            PATHEXT: WINDOWS_PATHEXT,
            NPM_CONFIG_PREFIX: npmPrefix,
          },
        }).install,
      ).toEqual({
        command: `npm --prefix "${npmPrefix}" install -g @example/package-tool@latest`,
        executable: "npm",
        args: ["install", "-g", "@example/package-tool@latest"],
        lockKey: "npm-global",
        environmentPatch: { NPM_CONFIG_PREFIX: npmPrefix },
      });
    }),
  );

  it.effect("keeps an installed provider free of an install capability", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-npm-install-capabilities-installed");
      const npmBinDir = writeCommandShim(path.join(tempDir, "npm-bin"), "npm");
      writeCommandShim(npmBinDir, "package-tool");

      expect(
        packageToolUpdate.resolve({
          binaryPath: "package-tool",
          platform: process.platform,
          env: { PATH: npmBinDir, PATHEXT: WINDOWS_PATHEXT },
        }).install,
      ).toBeNull();
    }),
  );

  it("switches native-package-tool to Homebrew updates when the binary resolves through Homebrew", () => {
    expect(
      nativePackageToolUpdate.resolve({
        binaryPath: "/opt/homebrew/bin/native-package-tool",
        platform: "darwin",
        env: {
          PATH: "",
        },
      }),
    ).toEqual({
      provider: driver("nativePackageTool"),
      packageName: "@example/native-package-tool",
      update: {
        command: "brew upgrade native-package-tool",

        executable: "brew",

        args: ["upgrade", "native-package-tool"],

        lockKey: "homebrew",
      },
      repair: {
        command: "brew reinstall native-package-tool",
        // The Homebrew this copy belongs to, not whichever `brew` is first on PATH.
        executable: "/opt/homebrew/bin/brew",
        args: ["reinstall", "native-package-tool"],
        lockKey: "homebrew",
      },
      ...noInstallOrManualUpdate,
    });
  });

  it("switches scoped-package-tool to Homebrew updates when the binary resolves through Homebrew", () => {
    expect(
      scopedPackageToolUpdate.resolve({
        binaryPath: "/opt/homebrew/bin/scoped-package-tool",
        platform: "darwin",
        env: {
          PATH: "",
        },
      }),
    ).toEqual({
      provider: driver("scopedPackageTool"),
      packageName: "@example/scoped-package-tool",
      update: {
        command: "brew upgrade example/tap/scoped-package-tool",

        executable: "brew",

        args: ["upgrade", "example/tap/scoped-package-tool"],

        lockKey: "homebrew",
      },
      repair: {
        command: "brew reinstall example/tap/scoped-package-tool",
        // The Homebrew this copy belongs to, not whichever `brew` is first on PATH.
        executable: "/opt/homebrew/bin/brew",
        args: ["reinstall", "example/tap/scoped-package-tool"],
        lockKey: "homebrew",
      },
      ...noInstallOrManualUpdate,
    });
  });

  it.effect("updates the npm copy that owns the configured binary, including when idle", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-npm-capabilities");
      const binDir = path.join(tempDir, "bin");
      const packageBinDir = path.join(
        tempDir,
        "lib",
        "node_modules",
        "@example",
        "package-tool",
        "bin",
      );
      mkdirSync(binDir, { recursive: true });
      mkdirSync(packageBinDir, { recursive: true });
      const packageBinPath = path.join(packageBinDir, "package-tool.js");
      const symlinkPath = path.join(binDir, "package-tool");
      writeFileSync(packageBinPath, "#!/usr/bin/env node\n");
      chmodSync(packageBinPath, 0o755);
      linkPackageCommand({ packageBinDir, packageBinPath, commandPath: symlinkPath });

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: symlinkPath,
        platform: "darwin",
        env: {
          PATH: "",
          NPM_CONFIG_PREFIX: path.join(tempDir, "other"),
        },
      }).pipe(Effect.provide(NodeServices.layer));

      // The link resolves through the temp folder's real path. The native
      // resolver also expands Windows short (8.3) folder names, as the code does.
      const npmPrefix = realpathSync.native(tempDir);
      const npmUpdate = {
        command: `npm --prefix "${npmPrefix}" install -g @example/package-tool@latest`,
        executable: "npm",
        args: ["install", "-g", "@example/package-tool@latest"],
        lockKey: "npm-global",
        environmentPatch: { NPM_CONFIG_PREFIX: npmPrefix },
      };
      expect(capabilities).toEqual({
        provider: driver("packageTool"),
        packageName: "@example/package-tool",
        update: npmUpdate,
        repair: npmUpdate,
        ...noInstallOrManualUpdate,
      });
      const pinned = pinProviderUpdate(capabilities, "1.2.3");
      expect(pinned?.update).toMatchObject({
        args: ["install", "-g", "@example/package-tool@1.2.3"],
        environmentPatch: npmUpdate.environmentPatch,
      });
      expect(pinned?.repair).toEqual(pinned?.update);
    }),
  );

  it("aims an npm reinstall at the tree that holds the package, even one nested in another", () => {
    const action = npmGlobalReinstallAction({
      packageName: "@example/package-tool",
      commandPath: "/srv/lib/node_modules/tools/bin/package-tool",
      realCommandPath:
        "/srv/lib/node_modules/tools/lib/node_modules/@example/package-tool/bin/tool.js",
      platform: "linux",
    });
    expect(action?.environmentPatch).toEqual({
      NPM_CONFIG_PREFIX: "/srv/lib/node_modules/tools",
    });
    // Another package's folder is not this one's tree.
    expect(
      npmGlobalReinstallAction({
        packageName: "@example/package-tool",
        commandPath: "/usr/local/bin/package-tool",
        realCommandPath: "/usr/lib/node_modules/other-tool/bin/package-tool",
        platform: "linux",
      }),
    ).toBeNull();
  });

  it.effect("uses Effect FileSystem realPath when detecting pnpm global symlinks", () =>
    Effect.gen(function* () {
      const tempDir = yield* makeTempDir("t3-pnpm-realpath-capabilities");
      const binDir = path.join(tempDir, "bin");
      const packageBinDir = path.join(
        tempDir,
        ".local",
        "share",
        "pnpm",
        "global",
        "5",
        "node_modules",
        "@example",
        "package-tool",
        "bin",
      );
      mkdirSync(binDir, { recursive: true });
      mkdirSync(packageBinDir, { recursive: true });
      const packageBinPath = path.join(packageBinDir, "package-tool.js");
      const symlinkPath = path.join(binDir, "package-tool");
      writeFileSync(packageBinPath, "#!/usr/bin/env node\n");
      chmodSync(packageBinPath, 0o755);
      linkPackageCommand({ packageBinDir, packageBinPath, commandPath: symlinkPath });

      const capabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(packageToolUpdate, {
        binaryPath: symlinkPath,
        platform: "darwin",
        env: {
          PATH: "",
        },
      }).pipe(Effect.provide(NodeServices.layer));

      expect(capabilities).toEqual({
        provider: driver("packageTool"),
        packageName: "@example/package-tool",
        update: {
          command: "pnpm add -g @example/package-tool@latest",

          executable: "pnpm",

          args: ["add", "-g", "@example/package-tool@latest"],

          lockKey: "pnpm-global",
        },
        ...noInstallOrManualUpdate,
      });
    }),
  );

  it("disables one-click updates for explicit custom binary paths it cannot safely map", () => {
    expect(
      packageToolUpdate.resolve({
        binaryPath: "C:\\Tools\\package-tool\\package-tool.exe",
        platform: "win32",
        env: {
          PATH: "",
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        },
      }),
    ).toEqual({
      provider: driver("packageTool"),
      packageName: "@example/package-tool",
      update: null,
      ...noInstallOrManualUpdate,
    });
  });

  describe("latest version source", () => {
    const NPM_URL = "https://registry.npmjs.org/%40example%2Fpackage-tool/latest";
    const POINTER_URL = "https://example.test/releases/latest";
    const npmAhead = { [NPM_URL]: () => Response.json({ version: "2.1.316" }) };
    const pointerUpdate = makePackageManagedProviderMaintenanceResolver({
      provider: driver("packageTool"),
      npmPackageName: "@example/package-tool",
      homebrewFormula: "package-tool",
      nativeUpdate: {
        executable: "package-tool",
        args: ["update"],
        lockKey: "package-tool-native",
        isCommandPath: isNativeTestCommandPath("/.local/bin/package-tool"),
        latestVersionSource: { kind: "releasePointer", url: POINTER_URL },
      },
    });

    /** The advisory for `currentVersion` when each URL answers as given, and what was asked. */
    const advisoryFor = Effect.fn("advisoryFor")(function* (input: {
      readonly currentVersion: string;
      readonly capabilities: ProviderMaintenanceCapabilities;
      readonly responses: Readonly<Record<string, () => Response>>;
    }) {
      const requested: Array<string> = [];
      const draft = buildServerProvider({
        driver: driver("packageTool"),
        presentation: { displayName: "Package Tool" },
        enabled: true,
        checkedAt: "2026-10-30T00:00:00.000Z",
        models: [],
        probe: {
          installed: true,
          version: input.currentVersion,
          status: "ready",
          auth: { status: "authenticated" },
        },
      });
      const { versionAdvisory } = yield* enrichProviderSnapshotWithVersionAdvisory(
        {
          ...draft,
          instanceId: ProviderInstanceId.make("packageTool"),
          driver: driver("packageTool"),
        },
        input.capabilities,
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requested.push(request.url);
            const respond = input.responses[request.url];
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                respond ? respond() : new Response("", { status: 404 }),
              ),
            );
          }),
        ),
      );
      return { versionAdvisory, requested };
    });

    it.effect("compares a native install to its own channel, not a newer npm release", () =>
      Effect.gen(function* () {
        const capabilities = pointerUpdate.resolve({
          binaryPath: "/Users/alice/.local/bin/package-tool",
          platform: "darwin",
          env: { PATH: "" },
        });

        const caughtUp = yield* advisoryFor({
          currentVersion: "2.1.314",
          capabilities,
          responses: { ...npmAhead, [POINTER_URL]: () => new Response("2.1.314\n") },
        });
        expect(caughtUp.requested).toEqual([POINTER_URL]);
        expect(caughtUp.versionAdvisory).toMatchObject({
          status: "current",
          latestVersion: "2.1.314",
        });

        clearLatestProviderVersionCacheForTests();
        const channelMoved = yield* advisoryFor({
          currentVersion: "2.1.314",
          capabilities,
          responses: { ...npmAhead, [POINTER_URL]: () => new Response("2.1.316") },
        });
        expect(channelMoved.versionAdvisory).toMatchObject({
          status: "behind_latest",
          latestVersion: "2.1.316",
        });
      }),
    );

    it.effect("offers nothing when the channel answers with something other than a version", () =>
      Effect.gen(function* () {
        const { versionAdvisory } = yield* advisoryFor({
          currentVersion: "2.1.314",
          capabilities: pointerUpdate.resolve({
            binaryPath: "/Users/alice/.local/bin/package-tool",
            platform: "darwin",
            env: { PATH: "" },
          }),
          responses: { ...npmAhead, [POINTER_URL]: () => new Response("<html>blocked</html>") },
        });
        expect(versionAdvisory).toMatchObject({ status: "unknown", latestVersion: null });
      }),
    );

    it.effect("upgrades and checks the cask the binary actually belongs to", () =>
      Effect.gen(function* () {
        const caskUrl = "https://formulae.brew.sh/api/cask/package-tool@latest.json";
        const capabilities = pointerUpdate.resolve({
          binaryPath: "/opt/homebrew/bin/package-tool",
          realCommandPath: "/opt/homebrew/Caskroom/package-tool@latest/2.1.314/package-tool",
          platform: "darwin",
          env: { PATH: "" },
        });
        expect(capabilities.update?.args).toEqual(["upgrade", "package-tool@latest"]);
        expect(capabilities.repair?.args).toEqual(["reinstall", "--cask", "package-tool@latest"]);

        const { versionAdvisory, requested } = yield* advisoryFor({
          currentVersion: "2.1.314",
          capabilities,
          responses: { ...npmAhead, [caskUrl]: () => Response.json({ version: "2.1.315,99" }) },
        });
        expect(requested).toEqual([caskUrl]);
        expect(versionAdvisory).toMatchObject({
          status: "behind_latest",
          latestVersion: "2.1.315",
        });
      }),
    );

    it.effect("checks a core formula through Homebrew and a tap formula through npm", () =>
      Effect.gen(function* () {
        const formulaUrl = "https://formulae.brew.sh/api/formula/package-tool.json";
        const core = yield* advisoryFor({
          currentVersion: "2.1.314",
          capabilities: pointerUpdate.resolve({
            binaryPath: "/opt/homebrew/bin/package-tool",
            realCommandPath: "/opt/homebrew/Cellar/package-tool/2.1.314/bin/package-tool",
            platform: "darwin",
            env: { PATH: "" },
          }),
          responses: {
            ...npmAhead,
            [formulaUrl]: () => Response.json({ versions: { stable: "2.1.314" } }),
          },
        });
        expect(core.requested).toEqual([formulaUrl]);
        expect(core.versionAdvisory).toMatchObject({ status: "current" });

        const tapped = yield* advisoryFor({
          currentVersion: "2.1.314",
          capabilities: makePackageManagedProviderMaintenanceResolver({
            provider: driver("packageTool"),
            npmPackageName: "@example/package-tool",
            homebrewFormula: "example/tap/package-tool",
            nativeUpdate: null,
          }).resolve({
            binaryPath: "/opt/homebrew/bin/package-tool",
            realCommandPath: "/opt/homebrew/Cellar/package-tool/2.1.314/bin/package-tool",
            platform: "darwin",
            env: { PATH: "" },
          }),
          responses: npmAhead,
        });
        expect(tapped.requested).toEqual([NPM_URL]);
      }),
    );
  });
});
