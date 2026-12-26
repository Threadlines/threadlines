/**
 * This machine as a device host. Ported from T3
 * Code's LocalDeviceHost.
 *
 * The hub runs as a supervised child on a loopback port, with
 * `--require-token`: it prints a session token once in its startup line, the
 * server keeps it in memory and sends it as a bearer on every request, and
 * every hub route but its health checks refuses requests without it. A second
 * Threadlines server, an older release, or anything else on loopback cannot
 * use this hub.
 *
 * `<stateDir>/device/hub.json` records `{pid, port, entryPath}` so the next
 * server stops a hub this one left behind, checked by pid and command line,
 * never by name. agent-device's daemon is started by its own CLI (the pid we
 * spawn is the CLI's, not the daemon's) and stopped through the CLI's own stop
 * command with our isolated state folder.
 */
import * as OS from "node:os";

import type { DevicePlatform, DevicePlatformAvailability } from "@threadlines/contracts";
import { ANDROID_EMULATOR_VALUE_FLAGS } from "@threadlines/shared/agentDeviceGuardrails";
import { isCommandAvailable } from "@threadlines/shared/shell";
import * as NetService from "@threadlines/shared/Net";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import { ServerConfig } from "../config.ts";
import { ProcessRunner } from "../processRunner.ts";
import { releaseAgentDeviceSession } from "./AgentDeviceTarget.ts";
import { setOwnDeviceToolPort } from "../preview/deviceToolPorts.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { makeHostDeviceOperations } from "./DeviceHubOperations.ts";
import {
  AGENT_DEVICE_VERSION,
  agentDeviceStateDir,
  DEVICE_HUB_VERSION,
  type DeviceToolchainInstallError,
  type DeviceToolPaths,
  deviceStateDir,
  deviceToolVersions,
  ensureDeviceTool,
  installedAgentDeviceEntry,
  isDeviceToolInstalled,
  leaseDeviceNode,
  pruneDeviceTool,
} from "./DeviceToolchain.ts";

const HUB_READY_TIMEOUT_MS = 30_000;
const DAEMON_READY_TIMEOUT_MS = 30_000;
const DAEMON_POLL_MS = 100;
const HUB_RESTART_STABLE_UPTIME_MS = 60_000;
const HUB_RESTART_MAX_DELAY_MS = 30_000;

const HubStateFile = Schema.Struct({
  pid: Schema.Int,
  port: Schema.Int,
  entryPath: Schema.String,
});
const decodeHubStateFile = Schema.decodeUnknownEffect(Schema.fromJsonString(HubStateFile));
const encodeHubStateFile = Schema.encodeUnknownEffect(Schema.fromJsonString(HubStateFile));

const AgentDeviceDaemonFile = Schema.Struct({
  httpPort: Schema.Int,
  token: Schema.String,
  pid: Schema.optional(Schema.Int),
  version: Schema.optional(Schema.String),
});
const decodeDaemonFile = Schema.decodeUnknownEffect(Schema.fromJsonString(AgentDeviceDaemonFile));

/**
 * Records the environment properties Threadlines passed when starting the
 * agent-device daemon (e.g. `iosRunnerDetach: false`), so an upgrade never
 * adopts a pre-fix daemon whose environment still detaches iOS runners.
 */
const AgentDeviceDaemonEnvMarker = Schema.Struct({
  pid: Schema.Int,
  iosRunnerDetach: Schema.Boolean,
});
const decodeDaemonEnvMarker = Schema.decodeUnknownEffect(
  Schema.fromJsonString(AgentDeviceDaemonEnvMarker),
);
const encodeDaemonEnvMarker = Schema.encodeUnknownEffect(
  Schema.fromJsonString(AgentDeviceDaemonEnvMarker),
);

/** Environment variables passed when starting Threadlines' agent-device daemon. */
export const agentDeviceDaemonEnv = (
  base: NodeJS.ProcessEnv,
  stateDir: string,
): NodeJS.ProcessEnv => ({
  ...base,
  AGENT_DEVICE_STATE_DIR: stateDir,
  AGENT_DEVICE_DAEMON_SERVER_MODE: "http",
  // No five-minute idle timeout: the server owns shutdown.
  AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: "0",
  // Stop iOS XCTest runners with the daemon instead of detaching them to PID 1
  // (a detached xcodebuild runner lingers and can reboot a simulator on shutdown).
  AGENT_DEVICE_IOS_RUNNER_DETACH: "0",
  AGENT_DEVICE_NO_UPDATE_NOTIFIER: "1",
  FORCE_COLOR: "0",
  NO_COLOR: "1",
});

const PS_LSTART_LINE = /^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.+)$/;

/**
 * Finds the live `launchd_sim` boot-instance identity for an iOS simulator UDID
 * from `ps -axo pid=,lstart=,command=`. A reboot yields a new PID/start time.
 */
export const parseIosBootInstance = (psOutput: string, udid: string): string | null => {
  const needle = `/coresimulator/devices/${udid.toLowerCase()}/data/var/run/launchd_bootstrap.plist`;
  for (const line of psOutput.split(/\r?\n/)) {
    if (!line.toLowerCase().includes(needle)) continue;
    const match = PS_LSTART_LINE.exec(line);
    if (!match) continue;
    const command = match[3]!;
    if (!/\blaunchd_sim\b/.test(command)) continue;
    const lstart = match[2]!.trim().replace(/\s+/g, " ");
    return `ios:${match[1]!}:${lstart}`;
  }
  return null;
};

/** Parses `/proc/sys/kernel/random/boot_id` from an Android emulator into a boot instance token. */
export const parseAndroidBootInstance = (stdout: string): string | null => {
  const trimmed = stdout.trim();
  if (!/^[A-Za-z0-9-]{8,128}$/.test(trimmed)) return null;
  return `android:${trimmed}`;
};

/**
 * Checks `ps -axo command=` output for a running Android `qemu-system-*`
 * process matching `device` that was launched with a desktop window (not the
 * `-headless` binary and without `-no-window` / `-qt-hide-window`).
 */
export const parseAndroidEmulatorWindowed = (
  psOutput: string,
  device: { readonly id: string; readonly name: string },
): boolean => {
  const expectedPort = /^emulator-(\d+)$/i.exec(device.id.trim())?.[1];
  const trimmedName = device.name.trim();
  const expectedAvd = trimmedName.length > 0 && trimmedName !== device.id ? trimmedName : undefined;
  if (expectedPort === undefined && expectedAvd === undefined) return false;

  let avdFallbackWindowed: boolean | undefined;

  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const flagStart = line.search(/\s+(?=-|@)/);
    if (flagStart <= 0) continue;

    const execPath = line.slice(0, flagStart).trim();
    // Reject shell wrappers or tools like `grep /path/qemu-system-... -avd x`.
    if (/\s\//.test(execPath) || (!execPath.startsWith("/") && /\s/.test(execPath))) continue;
    const basename = (execPath.split("/").pop() ?? execPath).toLowerCase();
    if (!/^qemu-system-[a-z0-9_-]+$/.test(basename)) continue;
    const isHeadlessBinary = basename.endsWith("-headless");

    const tokens = line
      .slice(flagStart)
      .trim()
      .split(/\s+/)
      .filter((token) => token.length > 0);
    let hasHeadlessFlag = isHeadlessBinary;
    let procAvd: string | undefined;
    let procPort: string | undefined;

    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      const lower = token.toLowerCase();
      if (lower === "-qemu" || lower === "--qemu") break;
      if (lower === "-no-window" || lower === "--no-window" || lower === "-qt-hide-window") {
        hasHeadlessFlag = true;
        continue;
      }
      if (lower === "-avd" || lower === "--avd") {
        const next = tokens[index + 1];
        if (next !== undefined && !next.startsWith("-")) {
          procAvd = next;
          index += 1;
        }
        continue;
      }
      const avdEq = /^--?avd=(.+)$/i.exec(token);
      if (avdEq?.[1]) {
        procAvd = avdEq[1];
        continue;
      }
      if (lower === "-port" || lower === "--port") {
        const next = tokens[index + 1];
        if (next !== undefined && /^\d+$/.test(next)) {
          procPort = next;
          index += 1;
        }
        continue;
      }
      const portEq = /^--?port=(\d+)$/i.exec(token);
      if (portEq?.[1]) {
        procPort = portEq[1];
        continue;
      }
      if (lower === "-ports" || lower === "--ports") {
        const next = tokens[index + 1];
        const portsMatch = next ? /^(\d+),/.exec(next) : null;
        if (portsMatch?.[1]) {
          procPort = portsMatch[1];
          index += 1;
        }
        continue;
      }
      const portsEq = /^--?ports=(\d+),/i.exec(token);
      if (portsEq?.[1]) {
        procPort = portsEq[1];
        continue;
      }
      if (ANDROID_EMULATOR_VALUE_FLAGS.has(lower)) {
        index += 1;
        continue;
      }
      if (token.startsWith("@") && token.length > 1 && procAvd === undefined) {
        procAvd = token.slice(1);
      }
    }

    if (procPort !== undefined && expectedPort !== undefined) {
      if (procPort !== expectedPort) continue;
      if (procAvd !== undefined && expectedAvd !== undefined && procAvd !== expectedAvd) continue;
      return !hasHeadlessFlag;
    }
    if (procPort === undefined && procAvd !== undefined && expectedAvd !== undefined) {
      if (procAvd === expectedAvd) {
        avdFallbackWindowed = !hasHeadlessFlag;
      }
    }
  }

  return avdFallbackWindowed ?? false;
};

/**
 * The hub's startup line with `--require-token` (expo-device-hub 0.22.1,
 * `startupMessage` in its cli.mjs): `  Local:   http://localhost:<port>/?token=<token>`.
 * The token is 32 random bytes in base64url.
 */
export const parseHubStartupLine = (
  line: string,
): { readonly port: number; readonly token: string } | null => {
  const match = /^\s*Local:\s+http:\/\/localhost:(\d+)\/\?token=([A-Za-z0-9_-]{16,})\s*$/.exec(
    line,
  );
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 && port < 65536 ? { port, token: match[2]! } : null;
};

/** A hub output line with any token in it hidden, for the log. */
const redactHubLine = (line: string) => line.replace(/token=[A-Za-z0-9_-]+/g, "token=<hidden>");

interface HubProcess {
  readonly nodePath: string;
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  /** Holds the child and the lease on the managed Node.js it runs on. */
  readonly scope: Scope.Closeable;
  readonly origin: string;
  readonly token: string;
  readonly startedAtMillis: number;
  /** False when it was started for Android only. */
  readonly listsSimulators: boolean;
}

interface RunningHost {
  readonly hub: HubProcess;
  readonly agentDevice: DeviceHost.AgentDeviceEndpoint | null;
  readonly helpers: DeviceHost.DeviceHostReady["helpers"];
}

interface AndroidSdk {
  readonly root: string | null;
  readonly adb: boolean;
  readonly emulator: boolean;
  readonly avdmanager: boolean;
  readonly legacyAvdmanager: boolean;
  /**
   * A Java the SDK's command-line tools can run on (avdmanager is Java), or
   * null. Without one, existing emulators can still start and run, but
   * avdmanager cannot read full AVD details.
   */
  readonly javaHome: string | null;
}

/** What Android SDK command-line tools need when no Java is found. */
export const ANDROID_JAVA_NOTE =
  "Existing emulators can still start and run, but Android SDK tools (avdmanager) need Java for full AVD details. Install Android Studio or a JDK, then restart Threadlines.";

/** Where the Android SDK is, the way Android Studio and the hub look for it. */
const EMPTY_ANDROID_SDK: AndroidSdk = {
  root: null,
  adb: false,
  emulator: false,
  avdmanager: false,
  legacyAvdmanager: false,
  javaHome: null,
};

export const findAndroidSdk = Effect.fn("LocalDeviceHost.findAndroidSdk")(function* (
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  options?: {
    readonly systemJvmDirs?: ReadonlyArray<readonly [string, boolean]>;
    readonly defaultHomebrewPrefixes?: ReadonlyArray<string>;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const windows = platform === "win32";
  const home = environment.HOME ?? environment.USERPROFILE ?? "";
  const explicit = [environment.ANDROID_HOME?.trim(), environment.ANDROID_SDK_ROOT?.trim()].filter(
    (root): root is string => !!root,
  );
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));
  const isExecutableFile = (file: string) =>
    fs.stat(file).pipe(
      Effect.map((info) => info.type === "File" && (windows || (info.mode & 0o111) !== 0)),
      Effect.orElseSucceed(() => false),
    );
  const adbBinary = windows ? "adb.exe" : "adb";
  const avdmanagerBinary = windows ? "avdmanager.bat" : "avdmanager";
  // The Java avdmanager runs on: JAVA_HOME, Android Studio's own, or an installed JDK.
  // The macOS /usr/bin/java is a stub that asks to install Java, so it never counts.
  const javaBinary = windows ? "java.exe" : "java";
  const hasJava = (javaHome: string) => exists(path.join(javaHome, "bin", javaBinary));
  const hasExecutableJava = (javaHome: string) =>
    isExecutableFile(path.join(javaHome, "bin", javaBinary));
  const listDirectory = (directory: string) =>
    fs.readDirectory(directory).pipe(Effect.orElseSucceed((): Array<string> => []));
  const findJavaHome = Effect.gen(function* () {
    const programFiles = environment.ProgramFiles ?? "C:\\Program Files";
    const fixed = [
      environment.JAVA_HOME?.trim(),
      ...(platform === "darwin"
        ? [
            "/Applications/Android Studio.app/Contents/jbr/Contents/Home",
            home
              ? path.join(
                  home,
                  "Applications",
                  "Android Studio.app",
                  "Contents",
                  "jbr",
                  "Contents",
                  "Home",
                )
              : undefined,
          ]
        : []),
      ...(windows ? [path.join(programFiles, "Android", "Android Studio", "jbr")] : []),
      ...(platform === "linux"
        ? ["/opt/android-studio/jbr", home ? path.join(home, "android-studio", "jbr") : undefined]
        : []),
    ].filter((candidate): candidate is string => !!candidate);
    for (const candidate of fixed) {
      if (yield* hasJava(candidate)) return candidate;
    }
    const compareDescending = (a: string, b: string) =>
      b.localeCompare(a, undefined, { numeric: true });
    const findInJvmDir = (parent: string, macBundle: boolean) =>
      Effect.gen(function* () {
        for (const entry of (yield* listDirectory(parent)).toSorted(compareDescending)) {
          const candidate = macBundle
            ? path.join(parent, entry, "Contents", "Home")
            : path.join(parent, entry);
          if (yield* hasJava(candidate)) return candidate;
        }
        return null;
      });
    const findInHomebrew = (prefix: string) =>
      Effect.gen(function* () {
        const optDir = path.join(prefix, "opt");
        const candidates = [
          path.join(optDir, "openjdk", "libexec", "openjdk.jdk", "Contents", "Home"),
          path.join(optDir, "openjdk"),
        ];
        for (const candidate of candidates) {
          if (yield* hasJava(candidate)) return candidate;
        }
        const versioned = (yield* listDirectory(optDir))
          .filter((entry) => /^openjdk@\d+$/.test(entry))
          .toSorted(compareDescending);
        for (const entry of versioned) {
          for (const candidate of [
            path.join(optDir, entry, "libexec", "openjdk.jdk", "Contents", "Home"),
            path.join(optDir, entry),
          ]) {
            if (yield* hasJava(candidate)) return candidate;
          }
        }
        return null;
      });
    if (platform === "darwin" && home) {
      const userJvm = yield* findInJvmDir(
        path.join(home, "Library", "Java", "JavaVirtualMachines"),
        true,
      );
      if (userJvm) return userJvm;
    }
    const explicitBrewPrefix = environment.HOMEBREW_PREFIX?.trim();
    if (explicitBrewPrefix) {
      const brewJava = yield* findInHomebrew(explicitBrewPrefix);
      if (brewJava) return brewJava;
    }
    const systemJvmDirs =
      options?.systemJvmDirs ??
      (platform === "darwin"
        ? ([["/Library/Java/JavaVirtualMachines", true]] as const)
        : platform === "linux"
          ? ([["/usr/lib/jvm", false]] as const)
          : ([] as const));
    for (const [parent, macBundle] of systemJvmDirs) {
      const found = yield* findInJvmDir(parent, macBundle);
      if (found) return found;
    }
    const defaultBrewPrefixes =
      options?.defaultHomebrewPrefixes ??
      (platform === "darwin" ? ["/opt/homebrew", "/usr/local"] : []);
    for (const prefix of defaultBrewPrefixes) {
      if (prefix === explicitBrewPrefix) continue;
      const brewJava = yield* findInHomebrew(prefix);
      if (brewJava) return brewJava;
    }
    // PATH entries can be slow to stat, so check them after standard install locations.
    const searchPath = environment.PATH ?? environment.Path ?? "";
    for (const directory of searchPath.split(windows ? ";" : ":")) {
      if (!directory) continue;
      if (platform === "darwin" && directory === "/usr/bin") continue;
      const javaPath = path.join(directory, javaBinary);
      if (!(yield* isExecutableFile(javaPath))) continue;
      const resolved = yield* fs.realPath(javaPath).pipe(Effect.orElseSucceed(() => javaPath));
      if (
        platform === "darwin" &&
        (resolved === "/usr/bin/java" ||
          resolved.startsWith("/System/Library/Frameworks/JavaVM.framework/"))
      ) {
        continue;
      }
      const candidate = path.dirname(path.dirname(resolved));
      if (candidate === "/usr" || candidate === "/") continue;
      if (yield* hasExecutableJava(candidate)) return candidate;
    }
    return null;
  });
  const inspect = Effect.fnUntraced(function* (root: string) {
    const adb = yield* exists(path.join(root, "platform-tools", adbBinary));
    const emulator = yield* exists(
      path.join(root, "emulator", windows ? "emulator.exe" : "emulator"),
    );
    const avdmanager = yield* exists(
      path.join(root, "cmdline-tools", "latest", "bin", avdmanagerBinary),
    );
    const legacyAvdmanager =
      !avdmanager && (yield* exists(path.join(root, "tools", "bin", avdmanagerBinary)));
    const javaHome = adb || emulator ? yield* findJavaHome : null;
    return { root, adb, emulator, avdmanager, legacyAvdmanager, javaHome } satisfies AndroidSdk;
  });
  const defaultCandidates =
    platform === "darwin"
      ? [path.join(home, "Library", "Android", "sdk"), path.join(home, "Android", "Sdk")]
      : windows
        ? [
            path.join(
              environment.LOCALAPPDATA ?? path.join(home, "AppData", "Local"),
              "Android",
              "Sdk",
            ),
            path.join(home, "Android", "Sdk"),
          ]
        : [path.join(home, "Android", "Sdk")];
  const explicitSet = new Set(explicit);
  const candidates = [...new Set([...explicit, ...defaultCandidates])];
  for (const root of candidates) {
    if (!explicitSet.has(root) && !(yield* exists(root))) continue;
    const sdk = yield* inspect(root);
    if (sdk.adb || sdk.emulator) return sdk;
  }
  // PATH entries can be slow to stat (network shares), so only after the standard places miss.
  // Probe entries concurrently (up to 8 at a time) while consuming results in strict PATH order
  // so an earlier valid SDK resolves immediately without waiting for slow later entries.
  const searchPath = environment.PATH ?? environment.Path ?? "";
  const uniquePathDirs = [...new Set(searchPath.split(windows ? ";" : ":").filter(Boolean))];
  if (uniquePathDirs.length > 0) {
    const probeLock = yield* Semaphore.make(8);
    let stopped = false;
    const deferreds = yield* Effect.forEach(uniquePathDirs, () => Deferred.make<string | null>());
    const fibers: Array<Fiber.Fiber<void>> = [];
    const foundOnPath = yield* Effect.gen(function* () {
      for (let index = 0; index < uniquePathDirs.length; index += 1) {
        const directory = uniquePathDirs[index]!;
        const slot = deferreds[index]!;
        const fiber = yield* Effect.forkDetach(
          probeLock
            .withPermits(1)(
              Effect.gen(function* () {
                if (stopped) {
                  return null;
                }
                const adb = path.join(directory, adbBinary);
                const found = yield* exists(adb);
                return found ? adb : null;
              }),
            )
            .pipe(
              Effect.matchEffect({
                onFailure: () => Deferred.succeed(slot, null).pipe(Effect.asVoid),
                onSuccess: (adb) => Deferred.succeed(slot, adb).pipe(Effect.asVoid),
              }),
              Effect.onInterrupt(() => Deferred.succeed(slot, null).pipe(Effect.asVoid)),
            ),
        );
        fibers.push(fiber);
      }
      for (const slot of deferreds) {
        const adb = yield* Deferred.await(slot);
        if (adb === null) continue;
        const resolved = yield* fs.realPath(adb).pipe(Effect.orElseSucceed(() => adb));
        const sdk = yield* inspect(path.dirname(path.dirname(resolved)));
        if (sdk.adb || sdk.emulator) return sdk;
      }
      return null;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          stopped = true;
        }).pipe(Effect.andThen(Effect.forkDetach(Fiber.interruptAll(fibers))), Effect.asVoid),
      ),
    );
    if (foundOnPath !== null) return foundOnPath;
  }
  // No real SDK anywhere: report what the configured root is missing.
  if (explicit[0]) return yield* inspect(explicit[0]);
  return EMPTY_ANDROID_SDK;
});

/** Why a platform can't run here, in words the user can act on, or null when it can. */
export const platformReason = (
  platform: DevicePlatform,
  hostPlatform: NodeJS.Platform,
  sdk: AndroidSdk,
  hasXcrun: boolean,
): string | null => {
  if (platform === "ios") {
    if (hostPlatform !== "darwin") return "iOS Simulators need macOS with Xcode.";
    if (!hasXcrun) return "Xcode command line tools were not found.";
    return null;
  }
  if (!sdk.root)
    return "Android SDK was not found. Install it with Android Studio or set ANDROID_HOME to your SDK folder.";
  if (!sdk.adb)
    return `Android SDK Platform-Tools are missing from ${sdk.root}. Install them in Android Studio's SDK Manager.`;
  if (!sdk.emulator)
    return `Android Emulator is missing from ${sdk.root}. Install it in Android Studio's SDK Manager.`;
  if (!sdk.avdmanager) {
    if (sdk.legacyAvdmanager)
      return `The Android SDK command-line tools in ${sdk.root} are an older, unsupported version. Install Android SDK Command-line Tools (latest) in Android Studio's SDK Manager under SDK Tools.`;
    return `Android SDK Command-line Tools (latest) are missing from ${sdk.root}. Install them in Android Studio's SDK Manager.`;
  }
  return null;
};

/** The environment device tools run in: the SDK's tools first on PATH. */
const deviceHostEnvironment = (
  environment: NodeJS.ProcessEnv,
  sdk: Pick<AndroidSdk, "root" | "javaHome">,
  hostPlatform: NodeJS.Platform,
  path: Path.Path,
): NodeJS.ProcessEnv => {
  const { NODE_OPTIONS: _nodeOptions, ...rest } = environment;
  const sdkRoot = sdk.root;
  return sdkRoot
    ? {
        ...rest,
        ANDROID_HOME: sdkRoot,
        // Android Studio users often have its Java and no JAVA_HOME; avdmanager needs one.
        ...(sdk.javaHome ? { JAVA_HOME: sdk.javaHome } : {}),
        PATH: [
          path.join(sdkRoot, "platform-tools"),
          path.join(sdkRoot, "emulator"),
          environment.PATH ?? environment.Path ?? "",
        ].join(hostPlatform === "win32" ? ";" : ":"),
      }
    : rest;
};

/** Only a Mac with Apple's developer tools can list simulators; without them `xcrun` offers to install them. */
const canListSimulators = (hostPlatform: NodeJS.Platform) =>
  hostPlatform === "darwin" && isCommandAvailable("xcrun");

/** The hub's arguments: loopback only, token required, no device list or boot controls of its own. */
export const hubArguments = (entryPath: string, port: number, listsSimulators: boolean) => [
  entryPath,
  "--port",
  String(port),
  "--host",
  "127.0.0.1",
  "--require-token",
  "--hide-sidebar",
  "--hide-boot-device",
  ...(listsSimulators ? [] : ["--platform", "android"]),
];

const isProcessAlive = (pid: number) =>
  Effect.sync(() => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });

/** Where the emulator keeps AVDs: `ANDROID_AVD_HOME`, `ANDROID_USER_HOME/avd`, or `~/.android/avd`. */
const androidAvdHome = (environment: NodeJS.ProcessEnv, path: Path.Path) =>
  environment.ANDROID_AVD_HOME?.trim() ||
  path.join(environment.ANDROID_USER_HOME?.trim() || path.join(OS.homedir(), ".android"), "avd");

const hostError =
  (step: string, detail?: string) =>
  (cause: unknown): DeviceHost.DeviceHostError =>
    new DeviceHost.DeviceHostError({ step, ...(detail ? { detail } : {}), cause });

const installFailure = (step: string) => (cause: DeviceToolchainInstallError) =>
  new DeviceHost.DeviceHostError({ step, detail: cause.message, cause });

export const make = Effect.fn("LocalDeviceHost.make")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const config = yield* ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const net = yield* NetService.NetService;
  const runner = yield* ProcessRunner;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = process.env;
  const hostPlatform = process.platform;
  const stateDir = config.stateDir;
  const services = Effect.provideService(FileSystem.FileSystem, fs);
  const withPath = Effect.provideService(Path.Path, path);

  // Resolved per use: an SDK installed after the server started is found without a restart.
  const currentSdk = findAndroidSdk(environment, hostPlatform).pipe(services, withPath);
  const currentHostEnvironment = currentSdk.pipe(
    Effect.map((sdk) => deviceHostEnvironment(environment, sdk, hostPlatform, path)),
  );
  const startLock = yield* Semaphore.make(1);
  const runningRef = yield* Ref.make<RunningHost | null>(null);
  const restartDelayRef = yield* Ref.make(0);
  const hubStatePath = path.join(deviceStateDir(path, stateDir), "hub.json");
  const daemonFilePath = path.join(agentDeviceStateDir(path, stateDir), "daemon.json");
  const daemonEnvMarkerPath = path.join(agentDeviceStateDir(path, stateDir), "daemon-env.json");

  const platformAvailability = Effect.fn("LocalDeviceHost.platformAvailability")(function* (
    platform: DevicePlatform,
  ): Effect.fn.Return<DevicePlatformAvailability> {
    if (platform === "ios") {
      const hasXcrun = canListSimulators(hostPlatform);
      const reason = platformReason(platform, hostPlatform, EMPTY_ANDROID_SDK, hasXcrun);
      return reason !== null
        ? { platform, available: false, reason }
        : { platform, available: true };
    }
    const sdk = yield* currentSdk;
    const reason = platformReason(platform, hostPlatform, sdk, false);
    if (reason !== null) return { platform, available: false, reason };
    // Available, with a note: existing emulators still work, but avdmanager needs Java.
    return sdk.javaHome === null
      ? { platform, available: true, reason: ANDROID_JAVA_NOTE }
      : { platform, available: true };
  });

  const readDaemonFile = fs
    .readFileString(daemonFilePath)
    .pipe(Effect.flatMap(decodeDaemonFile), Effect.option);

  const summary: DeviceHost.DeviceHost["Service"]["summary"] = Effect.gen(function* () {
    const [platforms, hubInstalled, agentDeviceInstalled] = yield* Effect.all([
      Effect.all([platformAvailability("ios"), platformAvailability("android")]),
      isDeviceToolInstalled(stateDir, "hub").pipe(services, withPath),
      isDeviceToolInstalled(stateDir, "agent").pipe(services, withPath),
    ]);
    const running = yield* Ref.get(runningRef);
    const hubAlive = running
      ? yield* running.hub.child.isRunning.pipe(Effect.orElseSucceed(() => false))
      : false;
    const daemon = running?.agentDevice ? yield* readDaemonFile : Option.none();
    const agentAlive =
      Option.isSome(daemon) && daemon.value.pid ? yield* isProcessAlive(daemon.value.pid) : false;
    const tools = yield* deviceToolVersions(stateDir, {
      ...(hubAlive ? { hub: DEVICE_HUB_VERSION } : {}),
      ...(agentAlive && Option.isSome(daemon) && daemon.value.version
        ? { agent: daemon.value.version }
        : {}),
    }).pipe(services, withPath, Effect.option);
    return {
      platforms,
      hubInstalled,
      agentDeviceInstalled,
      tools: Option.getOrUndefined(tools),
      toolInspectionError: Option.isNone(tools)
        ? "Could not read which device tool versions are installed."
        : undefined,
    };
  });

  const stopHub = (hub: HubProcess | undefined) =>
    hub ? Scope.close(hub.scope, Exit.void).pipe(Effect.ignore) : Effect.void;

  const commandLineOf = (pid: number) =>
    runner
      .run({
        command: "ps",
        args: ["-o", "command=", "-p", String(pid)],
        timeout: Duration.seconds(5),
        timeoutBehavior: "timedOutResult",
      })
      .pipe(
        Effect.map((result) => result.stdout),
        Effect.orElseSucceed(() => ""),
      );

  // A previous server's hub, stopped only if the recorded pid still runs the recorded entry:
  // the pid may have been reused by anything since.
  const reapStaleHub = Effect.gen(function* () {
    const previous = yield* fs
      .readFileString(hubStatePath)
      .pipe(Effect.flatMap(decodeHubStateFile), Effect.option);
    if (Option.isNone(previous)) return;
    const { pid, port, entryPath } = previous.value;
    if (hostPlatform !== "win32" && (yield* isProcessAlive(pid))) {
      if ((yield* commandLineOf(pid)).includes(entryPath)) {
        yield* Effect.logWarning("Stopping a device hub left behind by a previous server", {
          pid,
          port,
        });
        yield* Effect.sync(() => {
          try {
            process.kill(pid, "SIGTERM");
          } catch {}
        });
      }
    }
    yield* fs.remove(hubStatePath, { force: true }).pipe(Effect.ignore);
  }).pipe(Effect.ignoreCause);

  const recordHub = (hub: HubProcess, hubTool: DeviceToolPaths) =>
    encodeHubStateFile({
      pid: Number(hub.child.pid),
      port: Number(new URL(hub.origin).port),
      entryPath: hubTool.entryPath,
    }).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: hubStatePath, contents })),
      services,
      withPath,
      Effect.ignore,
    );

  const waitForReady = (origin: string, token: string) =>
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + HUB_READY_TIMEOUT_MS;
      while (true) {
        const ok = yield* httpClient
          .pipe(HttpClient.withScope)
          .get(`${origin}/readyz`, { headers: { authorization: `Bearer ${token}` } })
          .pipe(
            Effect.flatMap((response) =>
              response.arrayBuffer.pipe(Effect.as(response.status === 200)),
            ),
            Effect.scoped,
            Effect.timeout(Duration.seconds(2)),
            Effect.orElseSucceed(() => false),
          );
        if (ok) return;
        if ((yield* Clock.currentTimeMillis) > deadline) {
          return yield* new DeviceHost.DeviceHostError({
            step: "waiting for the device hub to answer",
            detail: `The device hub did not become ready within ${HUB_READY_TIMEOUT_MS / 1000} seconds.`,
          });
        }
        yield* Effect.sleep(Duration.millis(200));
      }
    });

  const hubEnvironment = (base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
    ...base,
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    // The hub writes `server-<port>.json` there; keep it out of the shared temp folder.
    EXPO_DEVICE_HUB_STATE_DIR: path.join(deviceStateDir(path, stateDir), "hub-state"),
  });

  const spawnHub = Effect.fn("LocalDeviceHost.spawnHub")(function* (hubTool: DeviceToolPaths) {
    yield* reapStaleHub;
    yield* fs
      .makeDirectory(deviceStateDir(path, stateDir), { recursive: true })
      .pipe(Effect.ignore);
    const reserved = yield* net
      .reserveLoopbackPort("127.0.0.1")
      .pipe(Effect.mapError(hostError("reserving a port for the device hub")));
    const scope = yield* Scope.make("sequential");
    // Not recorded yet: stop it on failure or interruption from the spawn on.
    return yield* Effect.gen(function* () {
      // Refuse this port in the preview tunnel before the hub binds it, on every platform.
      setOwnDeviceToolPort("hub", reserved);
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => setOwnDeviceToolPort("hub", null, reserved)),
      );
      const node = yield* leaseDeviceNode(stateDir).pipe(
        Effect.provideService(Scope.Scope, scope),
        services,
        withPath,
        Effect.mapError(installFailure("preparing Node.js")),
      );
      const listsSimulators = canListSimulators(hostPlatform);
      const child = yield* spawner
        .spawn(
          ChildProcess.make(node.node, hubArguments(hubTool.entryPath, reserved, listsSimulators), {
            cwd: deviceStateDir(path, stateDir),
            detached: false,
            shell: false,
            stdout: "pipe",
            stderr: "pipe",
            env: hubEnvironment(yield* currentHostEnvironment),
          }),
        )
        .pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.mapError(hostError("starting the device hub")),
        );
      const startedAtMillis = yield* Clock.currentTimeMillis;
      const started = yield* Deferred.make<{ readonly port: number; readonly token: string }>();
      yield* Effect.forkIn(observeHubOutput(child, started), scope);
      const announced = yield* Deferred.await(started).pipe(
        Effect.timeoutOption(Duration.millis(HUB_READY_TIMEOUT_MS)),
      );
      if (Option.isNone(announced)) {
        return yield* new DeviceHost.DeviceHostError({
          step: "waiting for the device hub to start",
          detail: "The device hub did not print its startup line. Update it in Settings → Devices.",
        });
      }
      if (announced.value.port !== reserved) {
        setOwnDeviceToolPort("hub", announced.value.port);
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => setOwnDeviceToolPort("hub", null, announced.value.port)),
        );
      }
      const origin = `http://127.0.0.1:${announced.value.port}`;
      yield* waitForReady(origin, announced.value.token);
      const hub: HubProcess = {
        child,
        scope,
        origin,
        token: announced.value.token,
        startedAtMillis,
        nodePath: node.node,
        listsSimulators,
      };
      yield* recordHub(hub, hubTool);
      yield* Effect.logInfo("Device hub started", {
        pid: Number(child.pid),
        port: announced.value.port,
      });
      return hub;
    }).pipe(Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)));
  });

  const lines = <E>(
    stream: Stream.Stream<Uint8Array, E>,
    onLine: (line: string) => Effect.Effect<void>,
  ) => stream.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(onLine));

  const logHubLine = (child: ChildProcessSpawner.ChildProcessHandle, line: string) => {
    const text = line.trim();
    return text.length === 0
      ? Effect.void
      : Effect.logDebug("Device hub output", {
          pid: Number(child.pid),
          output: redactHubLine(text),
        });
  };

  const observeHubOutput = (
    child: ChildProcessSpawner.ChildProcessHandle,
    started: Deferred.Deferred<{ readonly port: number; readonly token: string }>,
  ) =>
    Effect.all(
      [
        // The token is taken only from stdout, where the hub prints its startup line.
        lines(child.stdout, (line) =>
          Effect.gen(function* () {
            const startup = parseHubStartupLine(line);
            if (startup) {
              yield* Deferred.succeed(started, startup);
              return;
            }
            yield* logHubLine(child, line);
          }),
        ),
        lines(child.stderr, (line) => logHubLine(child, line)),
      ],
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.ignoreCause);

  // Waits for the hub's lifetime and starts a replacement with backoff; a span would nest across restarts.
  const superviseHub: (hub: HubProcess, hubTool: DeviceToolPaths) => Effect.Effect<void> =
    Effect.fnUntraced(
      function* (hub: HubProcess, hubTool: DeviceToolPaths) {
        yield* Effect.result(hub.child.exitCode);
        const running = yield* Ref.get(runningRef);
        if (running?.hub.child.pid !== hub.child.pid) return;
        const uptime = (yield* Clock.currentTimeMillis) - hub.startedAtMillis;
        const delay = yield* Ref.modify(restartDelayRef, (current) => {
          if (uptime >= HUB_RESTART_STABLE_UPTIME_MS) return [0, 0];
          const next = current === 0 ? 1_000 : Math.min(current * 2, HUB_RESTART_MAX_DELAY_MS);
          return [current, next];
        });
        yield* Effect.logWarning("Device hub exited; restarting", {
          pid: Number(hub.child.pid),
          delayMs: delay,
        });
        yield* stopHub(hub);
        // Tries again with backoff until a replacement starts, or the hub is stopped or replaced.
        let wait = delay;
        while (true) {
          yield* Effect.sleep(Duration.millis(wait));
          const outcome = yield* startLock.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* Ref.get(runningRef);
              if (current?.hub.child.pid !== hub.child.pid) return "done" as const;
              const replacement = yield* spawnHub(hubTool);
              yield* Ref.set(runningRef, { ...current, hub: replacement });
              yield* Effect.forkDetach(superviseHub(replacement, hubTool));
              return "done" as const;
            }).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Device hub restart failed; trying again", {
                  detail: error.message,
                }).pipe(Effect.as("retry" as const)),
              ),
            ),
          );
          if (outcome === "done") return;
          wait = Math.min(Math.max(wait * 2, 1_000), HUB_RESTART_MAX_DELAY_MS);
        }
      },
      Effect.catchCause((cause) => Effect.logWarning("Device hub supervisor failed", { cause })),
    );

  /** Every process's command line, for keeping tool versions a running process uses. */
  const runningCommandLines = runner
    .run({
      command: "ps",
      args: ["-ax", "-o", "command="],
      timeout: Duration.seconds(10),
      timeoutBehavior: "timedOutResult",
      maxOutputBytes: 16 * 1024 * 1024,
    })
    .pipe(
      Effect.map((result) => (result.code === 0 && !result.timedOut ? result.stdout : null)),
      Effect.orElseSucceed(() => null),
    );

  const pruneTool = (tool: "hub" | "agent") =>
    hostPlatform === "win32"
      ? Effect.void
      : pruneDeviceTool(stateDir, tool, runningCommandLines).pipe(
          services,
          withPath,
          Effect.ignore,
        );

  const daemonEnvironment = Effect.gen(function* () {
    return agentDeviceDaemonEnv(yield* currentHostEnvironment, agentDeviceStateDir(path, stateDir));
  });

  const readDaemonEnvMarker = fs
    .readFileString(daemonEnvMarkerPath)
    .pipe(Effect.flatMap(decodeDaemonEnvMarker), Effect.option);

  const writeDaemonEnvMarker = (pid: number | undefined) =>
    pid === undefined
      ? Effect.void
      : encodeDaemonEnvMarker({ pid, iosRunnerDetach: false }).pipe(
          Effect.flatMap((contents) =>
            writeFileStringAtomically({ filePath: daemonEnvMarkerPath, contents }),
          ),
          services,
          withPath,
          Effect.ignore,
        );

  const startAgentDeviceDaemon = Effect.fn("LocalDeviceHost.startAgentDeviceDaemon")(function* (
    entryPath: string,
    nodePath: string,
  ) {
    yield* fs
      .makeDirectory(agentDeviceStateDir(path, stateDir), { recursive: true })
      .pipe(Effect.ignore);
    const toEndpoint = (
      file: typeof AgentDeviceDaemonFile.Type,
    ): DeviceHost.AgentDeviceEndpoint => {
      // The preview tunnel refuses the daemon's port too (forgotten when it is stopped).
      setOwnDeviceToolPort("agent", file.httpPort);
      return { baseUrl: `http://127.0.0.1:${file.httpPort}`, token: file.token, entryPath };
    };
    const existing = yield* readDaemonFile;
    let replacedPid: number | undefined;
    if (Option.isSome(existing)) {
      const marker = yield* readDaemonEnvMarker;
      const envMatches =
        existing.value.pid !== undefined &&
        Option.isSome(marker) &&
        marker.value.pid === existing.value.pid &&
        marker.value.iosRunnerDetach === false;
      if (existing.value.version !== AGENT_DEVICE_VERSION || !envMatches) {
        // An earlier server's daemon on another pin or pre-fix env: confirm it stopped
        // before launching a replacement, so we never certify the old PID with our marker.
        replacedPid = existing.value.pid;
        const stopped = yield* stopAgentDeviceDaemon();
        if (!stopped) {
          return yield* new DeviceHost.DeviceHostError({
            step: "restarting agent tools",
            detail: `An older agent-device daemon did not stop cleanly. Its log is in ${agentDeviceStateDir(path, stateDir)}.`,
          });
        }
      } else {
        const alive = yield* httpClient
          .pipe(HttpClient.withScope)
          .get(`http://127.0.0.1:${existing.value.httpPort}/health`)
          .pipe(
            Effect.timeout(Duration.seconds(2)),
            Effect.flatMap((response) =>
              response.arrayBuffer.pipe(Effect.as(response.status === 200)),
            ),
            Effect.scoped,
            Effect.orElseSucceed(() => false),
          );
        if (alive) return toEndpoint(existing.value);
        yield* fs.remove(daemonFilePath, { force: true }).pipe(Effect.ignore);
        yield* fs.remove(daemonEnvMarkerPath, { force: true }).pipe(Effect.ignore);
      }
    }
    const acceptStarted = (file: typeof AgentDeviceDaemonFile.Type) =>
      Effect.gen(function* () {
        if (replacedPid !== undefined && file.pid === replacedPid) {
          return yield* new DeviceHost.DeviceHostError({
            step: "restarting agent tools",
            detail: `agent-device reused the previous daemon (pid ${replacedPid}) instead of starting a new one.`,
          });
        }
        yield* writeDaemonEnvMarker(file.pid);
        return toEndpoint(file);
      });
    // agent-device has no `daemon start`; `devices` is the cheapest command that starts and awaits it.
    const runResult = yield* runner
      .run({
        command: nodePath,
        args: [entryPath, "devices", "--json"],
        env: yield* daemonEnvironment,
        timeout: Duration.millis(DAEMON_READY_TIMEOUT_MS),
        timeoutBehavior: "timedOutResult",
      })
      .pipe(Effect.result);
    // Discovery may fail after startup; a published endpoint is enough.
    const started = yield* readDaemonFile;
    if (Option.isSome(started)) {
      return yield* acceptStarted(started.value);
    }
    if (runResult._tag === "Failure") {
      return yield* hostError("starting agent tools")(runResult.failure);
    }
    if (runResult.success.timedOut) {
      return yield* new DeviceHost.DeviceHostError({
        step: "starting agent tools",
        detail: `Agent tools did not start within ${DAEMON_READY_TIMEOUT_MS / 1000} seconds.`,
      });
    }
    if (runResult.success.code !== 0) {
      return yield* new DeviceHost.DeviceHostError({
        step: "starting agent tools",
        detail: `agent-device could not start (exit code ${runResult.success.code}). Its log is in ${agentDeviceStateDir(path, stateDir)}.`,
      });
    }
    const deadline = (yield* Clock.currentTimeMillis) + DAEMON_READY_TIMEOUT_MS;
    while (true) {
      const file = yield* readDaemonFile;
      if (Option.isSome(file)) {
        return yield* acceptStarted(file.value);
      }
      if ((yield* Clock.currentTimeMillis) > deadline) {
        return yield* new DeviceHost.DeviceHostError({
          step: "starting agent tools",
          detail: `Agent tools did not start within ${DAEMON_READY_TIMEOUT_MS / 1000} seconds.`,
        });
      }
      yield* Effect.sleep(Duration.millis(DAEMON_POLL_MS));
    }
  });

  /**
   * Stops the daemon with the CLI of its recorded version when that is
   * installed: it may predate this process (an earlier server was killed,
   * possibly on an older pin). True once no daemon runs for this state
   * folder; false when one may still be running.
   */
  const stopAgentDeviceDaemon = (options?: {
    readonly timeoutMs?: number;
  }): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const recorded = yield* readDaemonFile;
      if (Option.isNone(recorded)) {
        setOwnDeviceToolPort("agent", null);
        yield* fs.remove(daemonEnvMarkerPath, { force: true }).pipe(Effect.ignore);
        return true;
      }
      const pid = recorded.value.pid;
      const forget = Effect.gen(function* () {
        setOwnDeviceToolPort("agent", null, recorded.value.httpPort);
        yield* fs.remove(daemonFilePath, { force: true }).pipe(Effect.ignore);
        yield* fs.remove(daemonEnvMarkerPath, { force: true }).pipe(Effect.ignore);
        return true;
      });
      if (pid !== undefined && !(yield* isProcessAlive(pid))) return yield* forget;
      const entryPath = yield* installedAgentDeviceEntry(stateDir, [
        ...(recorded.value.version ? [recorded.value.version] : []),
        AGENT_DEVICE_VERSION,
      ]).pipe(withPath, services);
      if (!entryPath) return false;
      const totalBudgetMs = options?.timeoutMs ?? 15_000;
      const overallDeadline = (yield* Clock.currentTimeMillis) + totalBudgetMs;
      const cliTimeoutMs = Math.max(500, Math.min(10_000, Math.floor(totalBudgetMs * 0.75)));
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const node = yield* leaseDeviceNode(stateDir).pipe(services, withPath);
          return yield* runner.run({
            command: node.node,
            args: [entryPath, "daemon", "stop", "--state-dir", agentDeviceStateDir(path, stateDir)],
            env: { ...(yield* currentHostEnvironment), AGENT_DEVICE_NO_UPDATE_NOTIFIER: "1" },
            timeout: Duration.millis(cliTimeoutMs),
            timeoutBehavior: "timedOutResult",
          });
        }),
      ).pipe(Effect.option);
      // The CLI's word is not enough: the daemon is stopped once its pid is gone.
      if (pid === undefined) {
        if (Option.isNone(result) || result.value.code !== 0) return false;
      } else {
        const deadline = Math.min(overallDeadline, (yield* Clock.currentTimeMillis) + 5_000);
        while (yield* isProcessAlive(pid)) {
          if ((yield* Clock.currentTimeMillis) > deadline) {
            yield* Effect.logWarning("agent-device daemon did not stop", {
              pid,
              exitCode: Option.isSome(result) ? result.value.code : null,
            });
            return false;
          }
          yield* Effect.sleep(Duration.millis(100));
        }
      }
      return yield* forget;
    }).pipe(Effect.orElseSucceed(() => false));

  const serveSimHelpers = Effect.fn("LocalDeviceHost.serveSimHelpers")(function* (
    hubTool: DeviceToolPaths,
  ) {
    const serveSimDist = path.join(
      hubTool.installDir,
      "node_modules",
      "expo-device-hub",
      "vendor",
      "serve-sim",
      "dist",
    );
    const candidate = {
      serveSimAxSettings: path.join(serveSimDist, "simax", "serve-sim-ax-settings"),
      serveSimCli: path.join(serveSimDist, "serve-sim.js"),
    };
    const [axExists, cliExists] = yield* Effect.all([
      fs.exists(candidate.serveSimAxSettings).pipe(Effect.orElseSucceed(() => false)),
      fs.exists(candidate.serveSimCli).pipe(Effect.orElseSucceed(() => false)),
    ]);
    return {
      serveSimAxSettings: axExists ? candidate.serveSimAxSettings : null,
      serveSimCli: cliExists ? candidate.serveSimCli : null,
    };
  });

  const ensureHubReady = Effect.fn("LocalDeviceHost.ensureHubReady")(function* (
    onPhase: (phase: DeviceHost.DeviceHostPhase, detail?: string) => Effect.Effect<void>,
  ) {
    const running = yield* Ref.get(runningRef);
    // A dead hub's record stays until a replacement is published: the agent
    // daemon outlives the hub, and close needs its endpoint if the restart fails.
    if (running) {
      const alive = yield* running.hub.child.isRunning.pipe(Effect.orElseSucceed(() => false));
      // Apple's tools installed since it started: a new hub lists simulators too.
      const missesSimulators = !running.hub.listsSimulators && canListSimulators(hostPlatform);
      if (alive && !missesSimulators) return running;
    }
    if (!(yield* isDeviceToolInstalled(stateDir, "hub").pipe(services, withPath))) {
      yield* onPhase("installing", `Installing the device hub ${DEVICE_HUB_VERSION}…`);
    }
    const { paths: hubTool } = yield* Effect.scoped(
      ensureDeviceTool(stateDir, "hub").pipe(
        services,
        withPath,
        Effect.mapError(installFailure("installing device support")),
      ),
    );
    yield* onPhase("starting");
    const hub = yield* spawnHub(hubTool);
    const next = yield* Effect.gen(function* () {
      const nextRunning: RunningHost = {
        hub,
        agentDevice: running?.agentDevice ?? null,
        helpers: yield* serveSimHelpers(hubTool),
      };
      yield* Ref.set(runningRef, nextRunning);
      return nextRunning;
    }).pipe(Effect.onError(() => stopHub(hub)));
    if (running) yield* stopHub(running.hub);
    yield* Ref.set(restartDelayRef, 0);
    yield* Effect.forkDetach(superviseHub(hub, hubTool));
    yield* pruneTool("hub").pipe(Effect.forkDetach);
    return next;
  });

  const run: DeviceHost.DeviceHostReady["run"] = (command, args, options) =>
    currentSdk.pipe(
      Effect.flatMap((sdk) =>
        runner.run({
          command:
            command === "emulator" && sdk.root
              ? path.join(
                  sdk.root,
                  "emulator",
                  hostPlatform === "win32" ? "emulator.exe" : "emulator",
                )
              : command,
          args,
          env: deviceHostEnvironment(environment, sdk, hostPlatform, path),
          timeout: Duration.millis(options?.timeoutMs ?? 20_000),
          timeoutBehavior: "timedOutResult",
          ...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
          ...(options?.maxOutputBytes === undefined
            ? {}
            : { maxOutputBytes: options.maxOutputBytes }),
          ...(options?.outputMode === undefined ? {} : { outputMode: options.outputMode }),
        }),
      ),
      Effect.map((result) => ({
        stdout: result.stdout,
        stderr: result.stderr,
        code: result.timedOut ? 124 : Number(result.code ?? 127),
        ...(result.stdoutTruncated ? { stdoutTruncated: true } : {}),
      })),
      Effect.catch((cause) => Effect.succeed({ stdout: "", stderr: String(cause), code: 127 })),
    );

  // Made once per host: its model cache outlives every hub start and every refresh.
  const hubOperations = makeHostDeviceOperations({
    http: httpClient,
    run,
    platformAvailable: (platform) =>
      platformAvailability(platform).pipe(Effect.map((availability) => availability.available)),
    scratchDir: path.join(deviceStateDir(path, stateDir), "tmp"),
    fs,
    androidAvds: {
      home: androidAvdHome(environment, path),
      readTextFile: (file) =>
        fs.readFileString(file).pipe(
          Effect.map((text) => (text.length > 256 * 1024 ? undefined : text)),
          Effect.orElseSucceed(() => undefined),
        ),
    },
  });
  const toReady = (running: RunningHost): DeviceHost.DeviceHostReady => ({
    hub: { origin: running.hub.origin, token: running.hub.token },
    devices: hubOperations({ origin: running.hub.origin, token: running.hub.token }),
    nodePath: running.hub.nodePath,
    run,
    helpers: running.helpers,
    ...(running.agentDevice
      ? { releaseAgentSession: releaseAgentDeviceSession(httpClient, running.agentDevice) }
      : {}),
  });

  const ensureReady: DeviceHost.DeviceHost["Service"]["ensureReady"] = (onPhase) =>
    startLock.withPermits(1)(ensureHubReady(onPhase).pipe(Effect.map(toReady)));

  const ensureAgentReady: DeviceHost.DeviceHost["Service"]["ensureAgentReady"] = (onPhase) =>
    startLock.withPermits(1)(
      Effect.gen(function* () {
        const running = yield* ensureHubReady(onPhase);
        if (!(yield* isDeviceToolInstalled(stateDir, "agent").pipe(services, withPath))) {
          yield* onPhase("installing", `Installing agent tools ${AGENT_DEVICE_VERSION}…`);
        }
        const { paths: agentTool } = yield* Effect.scoped(
          ensureDeviceTool(stateDir, "agent").pipe(
            services,
            withPath,
            Effect.mapError(installFailure("installing agent tools")),
          ),
        );
        if (!running.agentDevice) yield* onPhase("starting");
        const agentDevice = yield* startAgentDeviceDaemon(
          agentTool.entryPath,
          running.hub.nodePath,
        );
        const next = { ...running, agentDevice };
        yield* Ref.set(runningRef, next);
        yield* pruneTool("agent").pipe(Effect.forkDetach);
        return { ...toReady(next), agentDevice };
      }),
    );

  // Only a hub that is running: a dead one's address may belong to something else by now.
  const current: DeviceHost.DeviceHost["Service"]["current"] = Ref.get(runningRef).pipe(
    Effect.flatMap((running) =>
      running
        ? running.hub.child.isRunning.pipe(
            Effect.orElseSucceed(() => false),
            Effect.map((alive) => (alive ? toReady(running) : null)),
          )
        : Effect.succeed(null),
    ),
  );

  const releaseAgentSession: DeviceHost.DeviceHost["Service"]["releaseAgentSession"] = (
    session,
    options,
  ) =>
    Effect.gen(function* () {
      const file = yield* readDaemonFile;
      // No daemon for this state folder, or its process is gone: its sessions went with it.
      if (Option.isNone(file)) return true;
      if (file.value.pid !== undefined && !(yield* isProcessAlive(file.value.pid))) {
        setOwnDeviceToolPort("agent", null, file.value.httpPort);
        yield* fs.remove(daemonFilePath, { force: true }).pipe(Effect.ignore);
        yield* fs.remove(daemonEnvMarkerPath, { force: true }).pipe(Effect.ignore);
        yield* Ref.update(runningRef, (running) =>
          running ? { ...running, agentDevice: null } : running,
        );
        return true;
      }
      const running = yield* Ref.get(runningRef);
      const endpoint = running?.agentDevice ?? {
        baseUrl: `http://127.0.0.1:${file.value.httpPort}`,
        token: file.value.token,
      };
      return yield* releaseAgentDeviceSession(httpClient, endpoint)(session, options).pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.logWarning("Could not end the agent-device session", { session, cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
    });

  const inspectBootInstance: DeviceHost.DeviceHost["Service"]["inspectBootInstance"] = (device) =>
    Effect.gen(function* () {
      if (device.platform === "ios") {
        if (hostPlatform !== "darwin") return { status: "unknown" } as const;
        const result = yield* runner
          .run({
            command: "ps",
            args: ["-axo", "pid=,lstart=,command="],
            timeout: Duration.seconds(5),
            timeoutBehavior: "timedOutResult",
            maxOutputBytes: 16 * 1024 * 1024,
          })
          .pipe(Effect.option);
        if (Option.isNone(result) || result.value.timedOut || result.value.code !== 0) {
          return { status: "unknown" } as const;
        }
        const instance = parseIosBootInstance(result.value.stdout, device.id);
        return instance !== null
          ? ({ status: "booted", instance } as const)
          : ({ status: "off" } as const);
      }
      const result = yield* run(
        "adb",
        ["-s", device.id, "shell", "cat", "/proc/sys/kernel/random/boot_id"],
        { timeoutMs: 5_000 },
      );
      if (result.code === 0) {
        const instance = parseAndroidBootInstance(result.stdout);
        return instance !== null
          ? ({ status: "booted", instance } as const)
          : ({ status: "unknown" } as const);
      }
      // Treat transient ADB offline/closed transports as unknown so a live emulator
      // is never dropped from ownership tracking while reconnecting.
      if (/device .* not found|no devices/i.test(`${result.stderr}\n${result.stdout}`)) {
        return { status: "off" } as const;
      }
      return { status: "unknown" } as const;
    });

  const isAndroidEmulatorWindowed: NonNullable<
    DeviceHost.DeviceHost["Service"]["isAndroidEmulatorWindowed"]
  > = (device) =>
    Effect.gen(function* () {
      if (hostPlatform === "win32") return false;
      const result = yield* runner
        .run({
          command: "ps",
          args: ["-axo", "command="],
          timeout: Duration.seconds(3),
          timeoutBehavior: "timedOutResult",
          maxOutputBytes: 16 * 1024 * 1024,
        })
        .pipe(Effect.option);
      if (Option.isNone(result) || result.value.timedOut || result.value.code !== 0) {
        return false;
      }
      return parseAndroidEmulatorWindowed(result.value.stdout, device);
    });

  const shutdownOwnedDevice: DeviceHost.DeviceHost["Service"]["shutdownOwnedDevice"] = (
    device,
    options,
  ) =>
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + (options?.timeoutMs ?? 15_000);
      const live = yield* inspectBootInstance({ id: device.id, platform: device.platform });
      if (live.status === "off") return "already_off" as const;
      if (live.status === "unknown") return "failed" as const;
      if (live.instance !== device.bootInstance) return "ownership_mismatch" as const;

      const remaining = () =>
        Clock.currentTimeMillis.pipe(Effect.map((now) => Math.max(0, deadline - now)));
      const budgetMs = yield* remaining();
      if (budgetMs <= 0) return "failed" as const;

      const ready = yield* current;
      if (ready !== null) {
        const hubShutdown = yield* ready.devices
          .shutdown({ id: device.id, platform: device.platform }, { timeoutMs: budgetMs })
          .pipe(Effect.result);
        if (hubShutdown._tag === "Success") return "shut_down" as const;
        const post = yield* inspectBootInstance({ id: device.id, platform: device.platform });
        return post.status === "off" ? ("already_off" as const) : ("failed" as const);
      }

      // No hub running (startup recovery or "Use devices" off): shut down directly
      // without booting the hub just to clean up an orphaned simulator or emulator.
      const direct =
        device.platform === "ios"
          ? yield* run("xcrun", ["simctl", "shutdown", device.id], { timeoutMs: budgetMs })
          : yield* run("adb", ["-s", device.id, "emu", "kill"], { timeoutMs: budgetMs });
      if (direct.code === 0) return "shut_down" as const;
      const post = yield* inspectBootInstance({ id: device.id, platform: device.platform });
      return post.status === "off" ? ("already_off" as const) : ("failed" as const);
    });

  const stopAgent: DeviceHost.DeviceHost["Service"]["stopAgent"] = (options) =>
    startLock.withPermits(1)(
      Effect.gen(function* () {
        const stopped = yield* stopAgentDeviceDaemon(options);
        yield* Ref.update(runningRef, (running) =>
          running ? { ...running, agentDevice: null } : running,
        );
        return stopped;
      }),
    );

  const stop: DeviceHost.DeviceHost["Service"]["stop"] = (options) =>
    startLock.withPermits(1)(
      Effect.gen(function* () {
        const running = yield* Ref.getAndSet(runningRef, null);
        // Hub cleanup waits for its exit; it must not strand the detached agent daemon.
        yield* Effect.all(
          [
            // No hub of ours: one an earlier run left may still be recorded, so reap it
            // rather than forget its pid.
            running
              ? stopHub(running.hub).pipe(
                  Effect.andThen(fs.remove(hubStatePath, { force: true }).pipe(Effect.ignore)),
                )
              : reapStaleHub,
            stopAgentDeviceDaemon(options),
          ],
          { concurrency: "unbounded", discard: true },
        );
      }),
    );

  /**
   * Installs the pinned version (a repair when its files went missing). The
   * hub always starts on the pinned version; a daemon an earlier server left
   * running on an older pin is restarted on this one.
   */
  const updateTool: DeviceHost.DeviceHost["Service"]["updateTool"] = (tool) =>
    Effect.gen(function* () {
      yield* Effect.scoped(
        ensureDeviceTool(stateDir, tool).pipe(
          services,
          withPath,
          Effect.mapError(
            installFailure(tool === "hub" ? "updating the device hub" : "updating agent tools"),
          ),
        ),
      );
      if (tool !== "agent") return;
      const running = yield* Ref.get(runningRef);
      if (!running?.agentDevice) return;
      const daemon = yield* readDaemonFile;
      if (Option.isSome(daemon) && daemon.value.version === AGENT_DEVICE_VERSION) return;
      yield* stopAgent();
      yield* ensureAgentReady(() => Effect.void);
    });

  yield* Effect.addFinalizer(() => stop({ timeoutMs: 2_000 }));
  // A hub an earlier run left behind holds a token nobody has any more: stop it now.
  yield* reapStaleHub.pipe(Effect.forkDetach);

  return DeviceHost.DeviceHost.of({
    summary,
    platformAvailability,
    ensureReady,
    ensureAgentReady,
    updateTool,
    current,
    releaseAgentSession,
    stopAgent,
    inspectBootInstance,
    isAndroidEmulatorWindowed,
    shutdownOwnedDevice,
    stop,
  });
});

export const layer = Layer.effect(DeviceHost.DeviceHost, make());
