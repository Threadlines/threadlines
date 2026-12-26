import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@threadlines/shared/Net";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { FetchHttpClient } from "effect/http";

import { ServerConfig } from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  agentDeviceDaemonEnv,
  findAndroidSdk,
  hubArguments,
  make as makeLocalDeviceHost,
  parseAndroidBootInstance,
  parseAndroidEmulatorWindowed,
  parseHubStartupLine,
  parseIosBootInstance,
  platformReason,
} from "./LocalDeviceHost.ts";

describe("parseHubStartupLine", () => {
  // expo-device-hub 0.22.1 with --require-token prints exactly this (cli.mjs `startupMessage`).
  it("reads the port and token from the pinned hub's Local line", () => {
    expect(
      parseHubStartupLine(
        "  Local:   http://localhost:47811/?token=e0t5_0X1M1GVlfqrVNtbToKqFRKH6Rr0heuytDHo_HY",
      ),
    ).toEqual({ port: 47811, token: "e0t5_0X1M1GVlfqrVNtbToKqFRKH6Rr0heuytDHo_HY" });
  });

  it("ignores every other line, including a Local line without a token", () => {
    expect(parseHubStartupLine("Expo Device Hub ready")).toBeNull();
    expect(parseHubStartupLine("  Local:   http://localhost:47811")).toBeNull();
    expect(
      parseHubStartupLine("  Network: pass --host 0.0.0.0 to expose on your local network"),
    ).toBeNull();
  });
});

describe("hubArguments", () => {
  it("binds loopback and requires the token", () => {
    const args = hubArguments("/tools/cli.mjs", 4000, true);
    expect(args.slice(0, 5)).toEqual(["/tools/cli.mjs", "--port", "4000", "--host", "127.0.0.1"]);
    expect(args).toContain("--require-token");
    expect(args).toContain("--hide-sidebar");
    expect(args).toContain("--hide-boot-device");
    expect(args).not.toContain("android");
    // Without Apple's developer tools, listing simulators would open Apple's installer.
    expect(hubArguments("/tools/cli.mjs", 4000, false)).toContain("android");
  });
});

describe("platformReason", () => {
  const sdk = {
    root: "/sdk",
    adb: true,
    emulator: true,
    avdmanager: true,
    legacyAvdmanager: false,
    javaHome: "/jdk",
  };

  it("names what is missing in words the user can act on", () => {
    expect(platformReason("ios", "linux", sdk, false)).toBe(
      "iOS Simulators need macOS with Xcode.",
    );
    expect(platformReason("ios", "darwin", sdk, false)).toBe(
      "Xcode command line tools were not found.",
    );
    expect(platformReason("android", "darwin", { ...sdk, avdmanager: false }, true)).toContain(
      "Command-line Tools (latest) are missing from /sdk",
    );
    expect(platformReason("android", "darwin", { ...sdk, root: null }, true)).toContain(
      "Android SDK was not found",
    );
  });

  it("is null when the platform can run", () => {
    expect(platformReason("ios", "darwin", sdk, true)).toBeNull();
    expect(platformReason("android", "darwin", sdk, true)).toBeNull();
  });
});

describe("findAndroidSdk", () => {
  it.live("finds the Java the SDK tools need through JAVA_HOME", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-android-sdk-" });
      const sdkRoot = path.join(base, "sdk");
      const javaHome = path.join(base, "jdk");
      yield* fs.makeDirectory(path.join(sdkRoot, "platform-tools"), { recursive: true });
      yield* fs.writeFileString(path.join(sdkRoot, "platform-tools", "adb"), "");
      yield* fs.makeDirectory(path.join(javaHome, "bin"), { recursive: true });
      yield* fs.writeFileString(path.join(javaHome, "bin", "java"), "");

      const sdk = yield* findAndroidSdk(
        { ANDROID_HOME: sdkRoot, JAVA_HOME: javaHome, HOME: base, PATH: "" },
        "darwin",
      );
      expect(sdk.root).toBe(sdkRoot);
      expect(sdk.javaHome).toBe(javaHome);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("finds keg-only Homebrew OpenJDK and prefers the highest versioned formula", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-android-brew-" });
      const sdkRoot = path.join(base, "sdk");
      yield* fs.makeDirectory(path.join(sdkRoot, "platform-tools"), { recursive: true });
      yield* fs.writeFileString(path.join(sdkRoot, "platform-tools", "adb"), "");

      const brewPrefix = path.join(base, "homebrew");
      const jdk8 = path.join(
        brewPrefix,
        "opt",
        "openjdk@8",
        "libexec",
        "openjdk.jdk",
        "Contents",
        "Home",
      );
      const jdk21 = path.join(
        brewPrefix,
        "opt",
        "openjdk@21",
        "libexec",
        "openjdk.jdk",
        "Contents",
        "Home",
      );
      for (const home of [jdk8, jdk21]) {
        yield* fs.makeDirectory(path.join(home, "bin"), { recursive: true });
        yield* fs.writeFileString(path.join(home, "bin", "java"), "");
      }

      const versioned = yield* findAndroidSdk(
        { ANDROID_HOME: sdkRoot, HOME: base, HOMEBREW_PREFIX: brewPrefix, PATH: "" },
        "darwin",
      );
      expect(versioned.javaHome).toBe(jdk21);

      const unversioned = path.join(
        brewPrefix,
        "opt",
        "openjdk",
        "libexec",
        "openjdk.jdk",
        "Contents",
        "Home",
      );
      yield* fs.makeDirectory(path.join(unversioned, "bin"), { recursive: true });
      yield* fs.writeFileString(path.join(unversioned, "bin", "java"), "");

      const defaultFormula = yield* findAndroidSdk(
        { ANDROID_HOME: sdkRoot, HOME: base, HOMEBREW_PREFIX: brewPrefix, PATH: "" },
        "darwin",
      );
      expect(defaultFormula.javaHome).toBe(unversioned);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("finds a user macOS JDK under ~/Library/Java/JavaVirtualMachines", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "tl-android-user-jdk-" });
      const sdkRoot = path.join(base, "sdk");
      yield* fs.makeDirectory(path.join(sdkRoot, "platform-tools"), { recursive: true });
      yield* fs.writeFileString(path.join(sdkRoot, "platform-tools", "adb"), "");

      const userJdk = path.join(
        base,
        "Library",
        "Java",
        "JavaVirtualMachines",
        "temurin-21.jdk",
        "Contents",
        "Home",
      );
      yield* fs.makeDirectory(path.join(userJdk, "bin"), { recursive: true });
      yield* fs.writeFileString(path.join(userJdk, "bin", "java"), "");

      const sdk = yield* findAndroidSdk({ ANDROID_HOME: sdkRoot, HOME: base, PATH: "" }, "darwin");
      expect(sdk.javaHome).toBe(userJdk);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "finds an executable java on PATH while skipping the macOS /usr/bin stub and non-executable files",
    () => {
      const base = "/tmp/tl-android-path-jdk";
      const sdkRoot = `${base}/sdk`;
      const staleJdk = `${base}/stale-jdk`;
      const jdkHome = `${base}/custom-jdk`;
      const files = new Map<string, number>([
        [`${sdkRoot}/platform-tools/adb`, 0o755],
        [`${staleJdk}/bin/java`, 0o644],
        [`${jdkHome}/bin/java`, 0o755],
      ]);
      const mockFs = FileSystem.layerNoop({
        exists: (file) => Effect.succeed(files.has(file)),
        stat: (file) => {
          const mode = files.get(file);
          if (mode === undefined) {
            return Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "FileSystem",
                method: "stat",
                pathOrDescriptor: file,
              }),
            );
          }
          return Effect.succeed({ type: "File", mode } as FileSystem.File.Info);
        },
        realPath: (file) => Effect.succeed(file),
        readDirectory: () => Effect.succeed([]),
      });
      const testLayer = Layer.merge(mockFs, Path.layer);

      return Effect.gen(function* () {
        const sdk = yield* findAndroidSdk(
          {
            ANDROID_HOME: sdkRoot,
            HOME: base,
            PATH: `/usr/bin:${staleJdk}/bin:${jdkHome}/bin`,
          },
          "darwin",
          { systemJvmDirs: [], defaultHomebrewPrefixes: [] },
        );
        expect(sdk.javaHome).toBe(jdkHome);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.live("finds java.exe on Windows PATH using semicolon separators", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "tl-android-win-jdk-" }),
      );
      const sdkRoot = path.join(base, "sdk");
      yield* fs.makeDirectory(path.join(sdkRoot, "platform-tools"), { recursive: true });
      yield* fs.writeFileString(path.join(sdkRoot, "platform-tools", "adb.exe"), "");

      const jdkHome = path.join(base, "win-jdk");
      yield* fs.makeDirectory(path.join(jdkHome, "bin"), { recursive: true });
      yield* fs.writeFileString(path.join(jdkHome, "bin", "java.exe"), "");

      const sdk = yield* findAndroidSdk(
        {
          ANDROID_HOME: sdkRoot,
          USERPROFILE: base,
          PATH: `${path.join(base, "missing")};${path.join(jdkHome, "bin")}`,
        },
        "win32",
        { systemJvmDirs: [], defaultHomebrewPrefixes: [] },
      );
      expect(sdk.javaHome).toBe(jdkHome);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("falls back past a PATH adb whose resolved SDK root fails inspection", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hostPlatform = process.platform === "win32" ? "win32" : "linux";
      const adbBinary = hostPlatform === "win32" ? "adb.exe" : "adb";
      const delimiter = hostPlatform === "win32" ? ";" : ":";
      const base = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "tl-android-adb-fallback-" }),
      );
      // First PATH entry has a standalone `adb` binary outside a `platform-tools/` SDK layout.
      const standaloneBin = path.join(base, "standalone-bin");
      yield* fs.makeDirectory(standaloneBin, { recursive: true });
      yield* fs.writeFileString(path.join(standaloneBin, adbBinary), "");

      // Second PATH entry points inside a valid Android SDK layout.
      const validSdkRoot = path.join(base, "real-sdk");
      const validPlatformTools = path.join(validSdkRoot, "platform-tools");
      yield* fs.makeDirectory(validPlatformTools, { recursive: true });
      yield* fs.writeFileString(path.join(validPlatformTools, adbBinary), "");

      const sdk = yield* findAndroidSdk(
        {
          HOME: base,
          USERPROFILE: base,
          PATH: `${standaloneBin}${delimiter}${validPlatformTools}`,
        },
        hostPlatform,
        { systemJvmDirs: [], defaultHomebrewPrefixes: [] },
      );
      expect(sdk.root).toBe(validSdkRoot);
      expect(sdk.adb).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "resolves an earlier valid PATH SDK immediately without waiting for slow later PATH entries",
    () => {
      const base = "/tmp/tl-android-fast-path";
      const standaloneBin = `${base}/standalone-bin`;
      const validSdkRoot = `${base}/valid-sdk`;
      const validPlatformTools = `${validSdkRoot}/platform-tools`;
      const slowShare = `${base}/offline-share`;
      const existingFiles = new Set<string>([`${standaloneBin}/adb`, `${validPlatformTools}/adb`]);
      const mockFs = FileSystem.layerNoop({
        exists: (file) => {
          if (file.startsWith(slowShare)) {
            return Effect.never;
          }
          return Effect.succeed(existingFiles.has(file));
        },
        stat: (file) =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "stat",
              pathOrDescriptor: file,
            }),
          ),
        realPath: (file) => Effect.succeed(file),
        readDirectory: () => Effect.succeed([]),
      });
      const testLayer = Layer.merge(mockFs, Path.layer);

      return Effect.gen(function* () {
        const sdk = yield* findAndroidSdk(
          {
            HOME: base,
            PATH: `${standaloneBin}:${validPlatformTools}:${slowShare}`,
          },
          "linux",
          { systemJvmDirs: [], defaultHomebrewPrefixes: [] },
        );
        expect(sdk.root).toBe(validSdkRoot);
        expect(sdk.adb).toBe(true);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect("skips non-host default SDK directories and missing default roots", () => {
    const probedPaths: string[] = [];
    const mockFs = FileSystem.layerNoop({
      exists: (file) => {
        probedPaths.push(file);
        return Effect.succeed(false);
      },
      stat: (file) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "stat",
            pathOrDescriptor: file,
          }),
        ),
      realPath: (file) => Effect.succeed(file),
      readDirectory: () => Effect.succeed([]),
    });
    const testLayer = Layer.merge(mockFs, Path.layer);

    return Effect.gen(function* () {
      const sdk = yield* findAndroidSdk(
        {
          USERPROFILE: "C:\\Users\\dev",
          LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
          PATH: "",
        },
        "win32",
        { systemJvmDirs: [], defaultHomebrewPrefixes: [] },
      );
      expect(sdk.root).toBeNull();
      expect(probedPaths.some((entry) => entry.includes("Library"))).toBe(false);
      // Missing default roots should not probe inner binaries like platform-tools/adb.exe.
      expect(probedPaths.some((entry) => entry.includes("platform-tools"))).toBe(false);
    }).pipe(Effect.provide(testLayer));
  });

  it.effect(
    "probes Android SDK only once during LocalDeviceHost.summary across ios and android",
    () => {
      const adbProbes: string[] = [];
      const mockFs = FileSystem.layerNoop({
        exists: (file) => {
          if (file.endsWith("adb") || file.endsWith("adb.exe")) {
            adbProbes.push(file);
          }
          return Effect.succeed(false);
        },
        stat: (file) =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "stat",
              pathOrDescriptor: file,
            }),
          ),
        realPath: (file) => Effect.succeed(file),
        readDirectory: () => Effect.succeed([]),
        readFileString: (file) =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "readFileString",
              pathOrDescriptor: file,
            }),
          ),
      });
      const prevAndroidHome = process.env.ANDROID_HOME;
      const prevAndroidSdkRoot = process.env.ANDROID_SDK_ROOT;
      const prevPath = process.env.PATH;
      process.env.ANDROID_HOME = "/tmp/tl-single-probe-sdk";
      delete process.env.ANDROID_SDK_ROOT;
      process.env.PATH = "";
      const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
        prefix: "tl-device-host-probe-",
      }).pipe(Layer.provide(NodeServices.layer));
      const testLayer = Layer.mergeAll(
        serverConfigLayer,
        NetService.layer,
        ProcessRunner.layer,
        FetchHttpClient.layer,
      ).pipe(Layer.provideMerge(NodeServices.layer));

      return Effect.gen(function* () {
        const host = yield* makeLocalDeviceHost().pipe(Effect.provide(mockFs));
        const summary = yield* host.summary;
        expect(summary.platforms.map((entry) => entry.platform)).toEqual(["ios", "android"]);
        // One inspection for ANDROID_HOME (initial loop) + one fallback inspection for missing explicit root:
        // never doubled by the iOS platform availability check.
        const probesForExplicitRoot = adbProbes.filter((entry) =>
          entry.includes("tl-single-probe-sdk"),
        );
        expect(probesForExplicitRoot).toHaveLength(2);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (prevAndroidHome === undefined) delete process.env.ANDROID_HOME;
            else process.env.ANDROID_HOME = prevAndroidHome;
            if (prevAndroidSdkRoot === undefined) delete process.env.ANDROID_SDK_ROOT;
            else process.env.ANDROID_SDK_ROOT = prevAndroidSdkRoot;
            if (prevPath === undefined) delete process.env.PATH;
            else process.env.PATH = prevPath;
          }),
        ),
        Effect.scoped,
        Effect.provide(testLayer),
      );
    },
  );
});

describe("agentDeviceDaemonEnv", () => {
  it("disables iOS runner detach so stopping the daemon cleans up xcodebuild runners", () => {
    const env = agentDeviceDaemonEnv({ PATH: "/usr/bin" }, "/state/agent-device");
    expect(env.AGENT_DEVICE_IOS_RUNNER_DETACH).toBe("0");
    expect(env.AGENT_DEVICE_STATE_DIR).toBe("/state/agent-device");
    expect(env.AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS).toBe("0");
  });
});

describe("boot instance parsers", () => {
  it("extracts the unique iOS launchd_sim pid and start time for a UDID", () => {
    const psOutput = [
      " 9657 Tue Dec  1 07:03:20 2026 launchd_sim /Users/will/Library/Developer/CoreSimulator/Devices/D47677A8-2989-49D3-B3E1-F7EA25E82B09/data/var/run/launchd_bootstrap.plist",
      "62768 Tue Dec  1 08:04:12 2026 launchd_sim /Users/will/Library/Developer/CoreSimulator/Devices/F5C4EE5F-F461-44BC-AA80-37BE9A08221E/data/var/run/launchd_bootstrap.plist",
    ].join("\n");
    expect(parseIosBootInstance(psOutput, "d47677a8-2989-49d3-b3e1-f7ea25e82b09")).toBe(
      "ios:9657:Tue Dec 1 07:03:20 2026",
    );
    expect(parseIosBootInstance(psOutput, "1D913FF1-DB11-403F-8033-3AAE56472723")).toBeNull();
  });

  it("parses Android kernel boot_id into a boot instance token", () => {
    expect(parseAndroidBootInstance("a1b2c3d4-e5f6-7890-abcd-ef1234567890\n")).toBe(
      "android:a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    );
    expect(parseAndroidBootInstance("")).toBeNull();
    expect(parseAndroidBootInstance("error: device offline")).toBeNull();
  });

  it("detects externally launched windowed Android emulators without false positives", () => {
    const windowedPs = [
      "/bin/zsh -c eval '/Users/will/Library/Android/sdk/emulator/emulator -avd fat-play-pixel10'",
      "/Users/will/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd fat-play-pixel10 -no-snapshot-save -no-boot-anim",
    ].join("\n");
    expect(
      parseAndroidEmulatorWindowed(windowedPs, { id: "emulator-5554", name: "fat-play-pixel10" }),
    ).toBe(true);
    expect(
      parseAndroidEmulatorWindowed(windowedPs, { id: "emulator-5556", name: "other-avd" }),
    ).toBe(false);

    // Headless binary and explicit -no-window / -qt-hide-window flags are not windowed.
    expect(
      parseAndroidEmulatorWindowed(
        "/Users/will/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -avd fat-play-pixel10 -no-window -port 5554",
        { id: "emulator-5554", name: "fat-play-pixel10" },
      ),
    ).toBe(false);
    expect(
      parseAndroidEmulatorWindowed(
        "/Users/will/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd fat-play-pixel10 -no-window",
        { id: "emulator-5554", name: "fat-play-pixel10" },
      ),
    ).toBe(false);
    expect(
      parseAndroidEmulatorWindowed(
        "/Users/will/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd fat-play-pixel10 -qt-hide-window",
        { id: "emulator-5554", name: "fat-play-pixel10" },
      ),
    ).toBe(false);

    // Paths with spaces and @avd syntax (including after boolean flags like -verbose) match,
    // while flag values like `-http-proxy @name` and grep/shell wrappers do not.
    expect(
      parseAndroidEmulatorWindowed(
        "/Users/Will Smith/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 @fat-play-pixel10",
        { id: "emulator-5554", name: "fat-play-pixel10" },
      ),
    ).toBe(true);
    expect(
      parseAndroidEmulatorWindowed(
        "/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -verbose @fat-play-pixel10",
        { id: "emulator-5554", name: "fat-play-pixel10" },
      ),
    ).toBe(true);
    expect(
      parseAndroidEmulatorWindowed(
        "/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -http-proxy @fat-play-pixel10",
        { id: "emulator-5554", name: "fat-play-pixel10" },
      ),
    ).toBe(false);
    expect(
      parseAndroidEmulatorWindowed(
        [
          "grep /Users/will/qemu-system-aarch64 -avd fat-play-pixel10",
          "/usr/bin/grep /Users/will/qemu-system-aarch64 -avd fat-play-pixel10",
        ].join("\n"),
        { id: "emulator-5554", name: "fat-play-pixel10" },
      ),
    ).toBe(false);

    // Exact port match beats a port-less AVD process on another port.
    const mixedPorts = [
      "/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd fat-play-pixel10",
      "/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -avd fat-play-pixel10 -no-window -port 5556",
    ].join("\n");
    expect(
      parseAndroidEmulatorWindowed(mixedPorts, { id: "emulator-5556", name: "fat-play-pixel10" }),
    ).toBe(false);
    expect(
      parseAndroidEmulatorWindowed(mixedPorts, { id: "emulator-5554", name: "fat-play-pixel10" }),
    ).toBe(true);
  });
});
