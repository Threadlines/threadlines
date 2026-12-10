/**
 * Detects shell commands that launch a windowed Android Emulator or macOS
 * Simulator.app directly, so Threadlines can redirect agents to `device_open`
 * while device tools are enabled for the session.
 *
 * Scoped strictly to unambiguous GUI launches:
 * - Android `emulator` / `qemu-system-*` invoked with an AVD target (`-avd` or
 *   `@name`) and without `-no-window` / `-qt-hide-window` (info flags such as
 *   `-list-avds`, `-version`, `-help`, and `-accel-check` are always allowed).
 * - macOS `open` targeting `Simulator` / `Simulator.app` /
 *   `com.apple.iphonesimulator`, or direct execution of
 *   `.../Simulator.app/Contents/MacOS/Simulator`.
 */
import {
  extractShellCommands,
  type ExtractedShellCommand,
  type ShellDialect,
} from "./shellCommandSafety.ts";

export type AgentDeviceShellLaunchKind = "android-emulator-windowed" | "ios-simulator-app";

export type AgentDeviceGuardVerdict =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly kind: AgentDeviceShellLaunchKind;
      readonly reason: string;
    };

/** Fast case-insensitive prefilter so ordinary shell commands skip lexing. */
const DEVICE_LAUNCH_CANDIDATE = /(?:emulator|qemu-system-|simulator|iphonesimulator)/i;

/** Non-launching Android emulator query/help flags. */
const EMULATOR_INFO_FLAG =
  /^--?(?:list-avds|version|accel-check|avd-arch|check|help(?:-[a-z0-9-]+)?)$/i;

/** Flags that launch the Android emulator without a desktop window. */
const EMULATOR_HEADLESS_FLAG = /^--?(?:no-window|qt-hide-window)$/i;

/** Common Android emulator flags that take the next token as a value. */
export const ANDROID_EMULATOR_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-accel",
  "-android-studio-path",
  "-bootchart",
  "-cache",
  "-camera-back",
  "-camera-front",
  "-cores",
  "-data",
  "-datadir",
  "-dns-server",
  "-engine",
  "-feature",
  "-gpu",
  "-grpc",
  "-grpc-ca",
  "-grpc-certificate",
  "-grpc-key",
  "-http-proxy",
  "-id",
  "-initdata",
  "-kernel",
  "-logcat",
  "-logcat-output",
  "-memory",
  "-metrics-collection",
  "-netdelay",
  "-netspeed",
  "-partition-size",
  "-phone-number",
  "-port",
  "-ports",
  "-prop",
  "-qt-window-scale",
  "-ramdisk",
  "-report-console",
  "-screen",
  "-sdcard",
  "-selinux",
  "-shell-serial",
  "-skin",
  "-skindir",
  "-snapshot",
  "-snapstorage",
  "-studio-params",
  "-sysdir",
  "-system",
  "-tcpdump",
  "-timezone",
  "-window-size",
]);

/** macOS `open` flags that consume the next argument (excluding `-a` and `-b`, handled directly). */
const OPEN_OTHER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-h",
  "--env",
  "--stdin",
  "--stdout",
  "--stderr",
]);

function pathBasenameLower(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const last = trimmed.split("/").pop() ?? trimmed;
  return last.toLowerCase();
}

function executableBasenameLower(raw: string): string {
  return pathBasenameLower(raw).replace(/\.(?:exe|cmd|bat|ps1)$/i, "");
}

function isAndroidEmulatorExecutable(name: string): boolean {
  if (name === "emulator") return true;
  return /^qemu-system-/i.test(name) && !name.endsWith("-headless");
}

function isWindowedAndroidEmulatorLaunch(
  args: ReadonlyArray<string>,
  options: { readonly allowAtShorthand: boolean },
): boolean {
  let hasAvdTarget = false;
  let hasHeadlessFlag = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const lower = arg.toLowerCase();
    if (lower === "-qemu" || lower === "--qemu") {
      break;
    }
    if (EMULATOR_INFO_FLAG.test(arg)) {
      return false;
    }
    if (EMULATOR_HEADLESS_FLAG.test(arg)) {
      hasHeadlessFlag = true;
      continue;
    }
    if (lower === "-avd" || lower === "--avd") {
      const value = args[index + 1];
      if (value !== undefined && value.trim().length > 0 && !value.startsWith("-")) {
        hasAvdTarget = true;
        index += 1;
      }
      continue;
    }
    if (/^--?avd=.+/i.test(arg)) {
      hasAvdTarget = true;
      continue;
    }
    if (ANDROID_EMULATOR_VALUE_FLAGS.has(lower)) {
      index += 1;
      continue;
    }
    if (options.allowAtShorthand && arg.startsWith("@") && arg.length > 1) {
      hasAvdTarget = true;
    }
  }

  return hasAvdTarget && !hasHeadlessFlag;
}

function isSimulatorAppName(raw: string | undefined): boolean {
  if (!raw) return false;
  const base = pathBasenameLower(raw);
  return base === "simulator" || base === "simulator.app";
}

function isSimulatorBundlePath(raw: string | undefined): boolean {
  if (!raw) return false;
  return pathBasenameLower(raw) === "simulator.app";
}

function isSimulatorBundleId(raw: string | undefined): boolean {
  return raw?.trim().toLowerCase() === "com.apple.iphonesimulator";
}

function isOpenLaunchingSimulator(args: ReadonlyArray<string>): boolean {
  let optionsEnded = false;
  let revealInFinder = false;
  let targetsSimulator = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!optionsEnded) {
      if (arg === "--args") {
        break;
      }
      if (arg === "--") {
        optionsEnded = true;
        continue;
      }
      if (arg === "-a" || /^-[FWRfngjet]+a$/.test(arg)) {
        if (arg.includes("R")) revealInFinder = true;
        if (isSimulatorAppName(args[index + 1])) targetsSimulator = true;
        index += 1;
        continue;
      }
      if (arg.startsWith("-a") && arg.length > 2) {
        if (isSimulatorAppName(arg.slice(2))) targetsSimulator = true;
        continue;
      }
      if (arg === "-b" || /^-[FWRfngjet]+b$/.test(arg)) {
        if (arg.includes("R")) revealInFinder = true;
        if (isSimulatorBundleId(args[index + 1])) targetsSimulator = true;
        index += 1;
        continue;
      }
      if (arg.startsWith("-b") && arg.length > 2) {
        if (isSimulatorBundleId(arg.slice(2))) targetsSimulator = true;
        continue;
      }
      if (OPEN_OTHER_VALUE_FLAGS.has(arg)) {
        index += 1;
        continue;
      }
      if (arg.startsWith("-")) {
        if (/^-[FWRfngjet]+$/.test(arg) && arg.includes("R")) {
          revealInFinder = true;
        }
        continue;
      }
    }
    if (isSimulatorBundlePath(arg)) {
      targetsSimulator = true;
    }
  }

  return targetsSimulator && !revealInFinder;
}

function inspectPowerShellStartProcess(
  args: ReadonlyArray<string>,
): AgentDeviceShellLaunchKind | null {
  let filePath: string | undefined;
  const rawArgValues: string[] = [];
  const positionals: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const lower = arg.toLowerCase();
    if (lower === "-filepath" || lower === "-path") {
      filePath = args[index + 1];
      index += 1;
      continue;
    }
    if (lower === "-argumentlist" || lower === "-args") {
      index += 1;
      while (index < args.length) {
        const token = args[index]!;
        if (
          token.startsWith("-") &&
          rawArgValues.length > 0 &&
          !rawArgValues.at(-1)!.endsWith(",")
        ) {
          index -= 1;
          break;
        }
        rawArgValues.push(token);
        index += 1;
      }
      continue;
    }
    if (lower.startsWith("-")) {
      // Skip known single-value Start-Process parameters so their values aren't read as FilePath.
      if (
        lower === "-workingdirectory" ||
        lower === "-windowstyle" ||
        lower === "-verb" ||
        lower === "-redirectstandardoutput" ||
        lower === "-redirectstandarderror" ||
        lower === "-redirectstandardinput" ||
        lower === "-credential"
      ) {
        index += 1;
      }
      continue;
    }
    positionals.push(arg);
  }

  const target = filePath ?? positionals[0];
  if (!target) return null;
  const targetExecutable = executableBasenameLower(target);
  if (!isAndroidEmulatorExecutable(targetExecutable)) return null;

  const argTokens: string[] = [];
  const sources = rawArgValues.length > 0 ? rawArgValues : positionals.slice(1);
  for (const item of sources) {
    const cleaned = item.replace(/^,+|,+$/g, "").trim();
    if (cleaned.length === 0) continue;
    for (const part of cleaned.split(/[\s,]+/)) {
      const stripped = part.replace(/^['"]|['"]$/g, "").trim();
      if (stripped.length > 0) argTokens.push(stripped);
    }
  }

  return isWindowedAndroidEmulatorLaunch(argTokens, {
    allowAtShorthand: targetExecutable === "emulator",
  })
    ? "android-emulator-windowed"
    : null;
}

function inspectExtractedCommand(
  command: ExtractedShellCommand,
  dialect: ShellDialect,
): AgentDeviceShellLaunchKind | null {
  if (isAndroidEmulatorExecutable(command.name)) {
    return isWindowedAndroidEmulatorLaunch(command.args, {
      allowAtShorthand: command.name === "emulator",
    })
      ? "android-emulator-windowed"
      : null;
  }

  if (command.name === "open") {
    return isOpenLaunchingSimulator(command.args) ? "ios-simulator-app" : null;
  }

  if (
    command.name === "simulator" &&
    /simulator\.app\/contents\/macos\/simulator$/i.test(command.rawName.replace(/\\/g, "/"))
  ) {
    return "ios-simulator-app";
  }

  if (
    dialect === "powershell" &&
    (command.name === "start-process" || command.name === "saps" || command.name === "start")
  ) {
    return inspectPowerShellStartProcess(command.args);
  }

  return null;
}

/**
 * Inspects a shell command for direct windowed Android Emulator or Simulator.app
 * launches. Only call this when Threadlines device tools are enabled for the
 * session so users with devices turned off keep full shell freedom.
 */
export function checkAgentDeviceShellCommand(input: {
  readonly command: string;
  readonly dialect: ShellDialect;
  readonly deviceOpenToolName?: string;
}): AgentDeviceGuardVerdict {
  const commandText = input.command.trim();
  if (commandText.length === 0) {
    return { allowed: true };
  }
  const normalizedCandidate = commandText
    .replace(/\\\r?\n/g, "")
    .replace(/\\(.)/g, "$1")
    .replace(/['"]/g, "");
  if (!DEVICE_LAUNCH_CANDIDATE.test(normalizedCandidate)) {
    return { allowed: true };
  }

  const toolName = input.deviceOpenToolName ?? "device_open";
  const commands = extractShellCommands(commandText, input.dialect);
  for (const command of commands) {
    const kind = inspectExtractedCommand(command, input.dialect);
    if (kind === "android-emulator-windowed") {
      return {
        allowed: false,
        kind,
        reason: `Blocked: do not launch the Android emulator with a desktop window while Threadlines device tools are available. Call \`${toolName}\` to boot it headless in the Device tab (or pass \`-no-window\` if you need custom emulator flags).`,
      };
    }
    if (kind === "ios-simulator-app") {
      return {
        allowed: false,
        kind,
        reason: `Blocked: do not launch Simulator.app from the shell while Threadlines device tools are available. Call \`${toolName}\` to boot and view an iOS Simulator in the Device tab.`,
      };
    }
  }

  return { allowed: true };
}
