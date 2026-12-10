/**
 * Bounded, filtered device logs for both Android Emulators (`adb logcat`) and
 * iOS Simulators (`xcrun simctl spawn <udid> log show`), shared between the
 * Device tab (`device.logs` RPC) and the `device_logs` MCP tool.
 *
 * Security & fidelity invariants:
 * - Android `appId` is validated as a package/process identifier and escaped
 *   with `androidShellWord` before crossing `adb shell`.
 * - iOS `appId` is validated against safe bundle/process identifier characters
 *   before entering an NSPredicate string.
 * - `foregroundOnly: true` never falls through to device-wide logs when the
 *   foreground app is absent or undetectable; explicit `appId` never falls
 *   through to arbitrary message-substring matching on unrelated processes.
 * - Both commands run with `outputMode: "truncate"` and a hard byte cap so a
 *   noisy device returns partial recent records with `truncated: true` instead
 *   of failing with an output-limit error.
 */
import {
  type DeviceForegroundApp,
  type DeviceLogEntry,
  type DeviceLogLevel,
  type DeviceLogsInput,
  type DeviceLogsResult,
  DeviceOperationError,
  type DeviceSummary,
} from "@threadlines/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { androidShellWord, readAndroidForegroundApp } from "./DeviceActions.ts";
import type { DeviceHostReady } from "./DeviceHost.ts";

export const DEVICE_LOGS_DEFAULT_LIMIT = 150;
export const DEVICE_LOGS_MAX_LIMIT = 500;
export const DEVICE_LOGS_DEFAULT_SINCE_SECONDS = 120;
export const DEVICE_LOGS_MAX_OUTPUT_BYTES = 1024 * 1024;
const LOG_COMMAND_TIMEOUT_MS = 12_000;

const LEVEL_RANK: Record<DeviceLogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

/** Valid Android package or `package:process` name. */
const ANDROID_APP_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*(:[A-Za-z0-9_.-]+)?$/;

/** Valid iOS bundle ID or executable/process name for safe NSPredicate interpolation. */
const IOS_APP_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * `adb logcat -v threadtime` line:
 * `04-12 14:02:07.123  4812  4812 E AndroidRuntime: FATAL EXCEPTION: main`
 */
const LOGCAT_THREADTIME_LINE =
  /^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEFA])\s+(.*?):\s?(.*)$/;

function mapLogcatLevel(code: string): DeviceLogLevel {
  switch (code) {
    case "E":
    case "F":
    case "A":
      return "error";
    case "W":
      return "warn";
    case "I":
      return "info";
    default:
      return "debug";
  }
}

function mapIosMessageType(type: unknown): DeviceLogLevel {
  if (typeof type !== "string") return "info";
  switch (type.toLowerCase()) {
    case "fault":
    case "error":
      return "error";
    case "warning":
    case "warn":
      return "warn";
    case "debug":
      return "debug";
    default:
      return "info";
  }
}

/** Splits stdout into complete lines, dropping any trailing partial line when truncated. */
function completeLines(stdout: string, stdoutTruncated: boolean): ReadonlyArray<string> {
  if (stdout.length === 0) return [];
  const raw = stdout.split(/\r?\n/);
  if (stdoutTruncated && !stdout.endsWith("\n") && raw.length > 0) {
    raw.pop();
  }
  return raw;
}

/** Parses `adb logcat -v threadtime` output into structured entries. */
export function parseLogcatThreadtime(
  stdout: string,
  options?: { readonly stdoutTruncated?: boolean },
): ReadonlyArray<DeviceLogEntry> {
  const entries: DeviceLogEntry[] = [];
  for (const line of completeLines(stdout, options?.stdoutTruncated === true)) {
    if (line.length === 0 || line.startsWith("--------- ")) continue;
    const match = LOGCAT_THREADTIME_LINE.exec(line);
    if (!match) continue;
    const timestamp = match[1]!;
    const pid = Number(match[2]);
    const level = mapLogcatLevel(match[4]!);
    const tag = match[5]!.trim();
    const message = match[6]!;
    entries.push({
      timestamp,
      level,
      ...(tag.length > 0 ? { tag } : {}),
      ...(Number.isInteger(pid) ? { pid } : {}),
      message,
    });
  }
  return entries;
}

function basenameOf(filePath: string): string {
  const trimmed = filePath.trim();
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

/** Parses `xcrun simctl spawn <udid> log show --style ndjson` output into structured entries. */
export function parseIosUnifiedLogNdjson(
  stdout: string,
  options?: { readonly stdoutTruncated?: boolean },
): ReadonlyArray<DeviceLogEntry> {
  const entries: DeviceLogEntry[] = [];
  for (const line of completeLines(stdout, options?.stdoutTruncated === true)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const record = parsed as Record<string, unknown>;
    const message = typeof record.eventMessage === "string" ? record.eventMessage : "";
    if (message.length === 0) continue;
    const timestamp = typeof record.timestamp === "string" ? record.timestamp : "";
    const level = mapIosMessageType(record.messageType);
    const pid =
      typeof record.processID === "number" && Number.isInteger(record.processID)
        ? record.processID
        : undefined;
    const processPath = typeof record.processImagePath === "string" ? record.processImagePath : "";
    const process = processPath.length > 0 ? basenameOf(processPath) : undefined;
    const subsystem = typeof record.subsystem === "string" ? record.subsystem.trim() : "";
    const category = typeof record.category === "string" ? record.category.trim() : "";
    const tag =
      subsystem && category ? `${subsystem}:${category}` : subsystem || category || undefined;
    entries.push({
      timestamp,
      level,
      ...(tag ? { tag } : {}),
      ...(pid !== undefined ? { pid } : {}),
      ...(process ? { process } : {}),
      message,
    });
  }
  return entries;
}

function filterAndSliceLogs(
  entries: ReadonlyArray<DeviceLogEntry>,
  options: {
    readonly level?: DeviceLogLevel | undefined;
    readonly search?: string | undefined;
    readonly pids?: ReadonlySet<number> | undefined;
    readonly limit: number;
    readonly stdoutTruncated: boolean;
  },
): { readonly entries: ReadonlyArray<DeviceLogEntry>; readonly truncated: boolean } {
  const minRank = options.level !== undefined ? LEVEL_RANK[options.level] : 0;
  const query = options.search?.trim().toLowerCase() ?? "";
  const filtered = entries.filter((entry) => {
    if (LEVEL_RANK[entry.level] < minRank) return false;
    if (options.pids !== undefined && (entry.pid === undefined || !options.pids.has(entry.pid))) {
      return false;
    }
    if (query.length > 0) {
      const haystacks = [entry.tag, entry.process, entry.message];
      if (!haystacks.some((field) => field?.toLowerCase().includes(query) === true)) {
        return false;
      }
    }
    return true;
  });
  const sliced = filtered.length > options.limit ? filtered.slice(-options.limit) : filtered;
  return {
    entries: sliced,
    truncated: options.stdoutTruncated || filtered.length > options.limit,
  };
}

/** Parses `pidof <package>` stdout into positive integer PIDs. */
export function parsePidofOutput(stdout: string): ReadonlyArray<number> {
  return stdout
    .trim()
    .split(/\s+/)
    .map((token) => Number(token))
    .filter((value) => Number.isInteger(value) && value > 0);
}

const commandFailed = (
  operation: string,
  result: { readonly code: number; readonly stderr: string; readonly stdout: string },
) => {
  const detail = (result.stderr.trim() || result.stdout.trim()).slice(0, 1_999);
  return new DeviceOperationError({
    operation,
    reason: "command_failed",
    exitCode: result.code,
    ...(detail ? { detail } : {}),
  });
};

const readAndroidLogs = Effect.fn("DeviceLogs.readAndroid")(function* (
  ready: DeviceHostReady,
  device: DeviceSummary,
  input: DeviceLogsInput,
  readAt: string,
): Effect.fn.Return<DeviceLogsResult, DeviceOperationError> {
  const limit = Math.min(
    DEVICE_LOGS_MAX_LIMIT,
    Math.max(1, input.limit ?? DEVICE_LOGS_DEFAULT_LIMIT),
  );
  if (input.appId !== undefined && !ANDROID_APP_ID_PATTERN.test(input.appId)) {
    return yield* new DeviceOperationError({
      operation: "logs",
      reason: "invalid_payload",
      detail: "Android appId must be a valid package name (for example com.example.app).",
    });
  }
  const foregroundApp = yield* readAndroidForegroundApp(ready.run, device.id);
  if (input.foregroundOnly === true) {
    if (foregroundApp === null) {
      return {
        deviceId: device.id,
        platform: "android",
        foregroundApp: null,
        entries: [],
        truncated: false,
        source: "logcat",
        filterNote: "No foreground app is active or detectable on this device.",
        readAt,
      };
    }
    if (input.appId !== undefined && foregroundApp.id !== input.appId) {
      return {
        deviceId: device.id,
        platform: "android",
        foregroundApp,
        entries: [],
        truncated: false,
        source: "logcat",
        filterNote: `App ${input.appId} is not in the foreground (foreground app is ${foregroundApp.id}).`,
        readAt,
      };
    }
  }
  const targetAppId = input.foregroundOnly === true ? foregroundApp?.id : input.appId;
  let pids: ReadonlyArray<number> = [];
  if (targetAppId !== undefined) {
    if (!ANDROID_APP_ID_PATTERN.test(targetAppId)) {
      return {
        deviceId: device.id,
        platform: "android",
        foregroundApp,
        entries: [],
        truncated: false,
        source: "logcat",
        filterNote: `Could not match logs for ${targetAppId}.`,
        readAt,
      };
    }
    const pidResult = yield* ready.run(
      "adb",
      ["-s", device.id, "shell", "pidof", androidShellWord(targetAppId)],
      { timeoutMs: 5_000, maxOutputBytes: 16 * 1024, outputMode: "truncate" },
    );
    pids = pidResult.code === 0 ? parsePidofOutput(pidResult.stdout) : [];
    if (pids.length === 0) {
      return {
        deviceId: device.id,
        platform: "android",
        foregroundApp,
        entries: [],
        truncated: false,
        source: "logcat",
        filterNote: `App ${targetAppId} is not currently running on this device.`,
        readAt,
      };
    }
  }

  const hasPostFilter =
    input.level !== undefined || (input.search?.trim().length ?? 0) > 0 || pids.length > 1;
  const rawLineLimit = hasPostFilter
    ? Math.min(4_000, Math.max(limit * 8, 800))
    : Math.min(2_000, Math.max(limit * 2, 400));

  const runLogcat = (usePidFlag: boolean) =>
    ready.run(
      "adb",
      [
        "-s",
        device.id,
        "logcat",
        "-d",
        "-b",
        "main",
        "-b",
        "crash",
        "-v",
        "threadtime",
        "-t",
        String(rawLineLimit),
        ...(usePidFlag && pids.length === 1 ? [`--pid=${pids[0]}`] : []),
      ],
      {
        timeoutMs: LOG_COMMAND_TIMEOUT_MS,
        maxOutputBytes: DEVICE_LOGS_MAX_OUTPUT_BYTES,
        outputMode: "truncate",
      },
    );

  let result = yield* runLogcat(pids.length === 1);
  // Older Android images may reject `--pid=`; retry without it and post-filter strictly by PID.
  if (result.code !== 0 && pids.length === 1 && /\bpid\b/i.test(result.stderr)) {
    result = yield* runLogcat(false);
  }
  if (result.code !== 0) {
    return yield* commandFailed("logs", result);
  }

  const parsed = parseLogcatThreadtime(result.stdout, {
    stdoutTruncated: result.stdoutTruncated === true,
  });
  const { entries, truncated } = filterAndSliceLogs(parsed, {
    level: input.level,
    search: input.search,
    pids: pids.length > 0 ? new Set(pids) : undefined,
    limit,
    stdoutTruncated: result.stdoutTruncated === true,
  });

  return {
    deviceId: device.id,
    platform: "android",
    foregroundApp,
    entries,
    truncated,
    source: "logcat",
    readAt,
  };
});

/** Extracts the `.app` executable stem from `simctl get_app_container <udid> <bundleId> app`. */
function appStemFromContainerPath(stdout: string): string | null {
  const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine.endsWith(".app")) return null;
  const stem = basenameOf(firstLine).slice(0, -4).trim();
  return IOS_APP_ID_PATTERN.test(stem) ? stem : null;
}

const readIosLogs = Effect.fn("DeviceLogs.readIos")(function* (
  ready: DeviceHostReady,
  device: DeviceSummary,
  input: DeviceLogsInput,
  readAt: string,
): Effect.fn.Return<DeviceLogsResult, DeviceOperationError> {
  const limit = Math.min(
    DEVICE_LOGS_MAX_LIMIT,
    Math.max(1, input.limit ?? DEVICE_LOGS_DEFAULT_LIMIT),
  );
  const sinceSeconds = Math.min(
    3_600,
    Math.max(1, input.sinceSeconds ?? DEVICE_LOGS_DEFAULT_SINCE_SECONDS),
  );
  if (input.appId !== undefined && !IOS_APP_ID_PATTERN.test(input.appId)) {
    return yield* new DeviceOperationError({
      operation: "logs",
      reason: "invalid_payload",
      detail: "iOS appId must be a valid bundle identifier or process name.",
    });
  }
  const foregroundApp: DeviceForegroundApp | null = ready.devices.foregroundApp
    ? yield* ready.devices.foregroundApp(device)
    : null;

  if (input.foregroundOnly === true) {
    if (foregroundApp === null) {
      return {
        deviceId: device.id,
        platform: "ios",
        foregroundApp: null,
        entries: [],
        truncated: false,
        source: "simctl",
        filterNote: "No foreground app is active or detectable on this simulator.",
        readAt,
      };
    }
    if (input.appId !== undefined && foregroundApp.id !== input.appId) {
      return {
        deviceId: device.id,
        platform: "ios",
        foregroundApp,
        entries: [],
        truncated: false,
        source: "simctl",
        filterNote: `App ${input.appId} is not in the foreground (foreground app is ${foregroundApp.id}).`,
        readAt,
      };
    }
  }

  const targetAppId = input.foregroundOnly === true ? foregroundApp?.id : input.appId;
  let predicate: string | undefined;
  if (targetAppId !== undefined) {
    if (!IOS_APP_ID_PATTERN.test(targetAppId)) {
      return {
        deviceId: device.id,
        platform: "ios",
        foregroundApp,
        entries: [],
        truncated: false,
        source: "simctl",
        filterNote: `Could not match logs for ${targetAppId}.`,
        readAt,
      };
    }
    const container = yield* ready.run(
      "xcrun",
      ["simctl", "get_app_container", device.id, targetAppId, "app"],
      { timeoutMs: 3_000, maxOutputBytes: 16 * 1024, outputMode: "truncate" },
    );
    const appStem = container.code === 0 ? appStemFromContainerPath(container.stdout) : null;
    const subsystemMatch = `(subsystem ==[c] "${targetAppId}" OR subsystem BEGINSWITH[c] "${targetAppId}.")`;
    predicate = appStem
      ? `${subsystemMatch} OR process ==[c] "${appStem}" OR processImagePath CONTAINS[c] "/${appStem}.app/"`
      : `${subsystemMatch} OR process ==[c] "${targetAppId}" OR processImagePath CONTAINS[c] "/${targetAppId}.app/"`;
  }

  const args = [
    "simctl",
    "spawn",
    device.id,
    "log",
    "show",
    "--style",
    "ndjson",
    "--last",
    `${sinceSeconds}s`,
    ...(input.level === "debug"
      ? ["--info", "--debug"]
      : input.level === "info" || input.level === undefined
        ? ["--info"]
        : []),
    ...(predicate ? ["--predicate", predicate] : []),
  ];

  const result = yield* ready.run("xcrun", args, {
    timeoutMs: LOG_COMMAND_TIMEOUT_MS,
    maxOutputBytes: DEVICE_LOGS_MAX_OUTPUT_BYTES,
    outputMode: "truncate",
  });
  if (result.code !== 0) {
    return yield* commandFailed("logs", result);
  }

  const parsed = parseIosUnifiedLogNdjson(result.stdout, {
    stdoutTruncated: result.stdoutTruncated === true,
  });
  const { entries, truncated } = filterAndSliceLogs(parsed, {
    level: input.level,
    search: input.search,
    limit,
    stdoutTruncated: result.stdoutTruncated === true,
  });

  return {
    deviceId: device.id,
    platform: "ios",
    foregroundApp,
    entries,
    truncated,
    source: "simctl",
    readAt,
  };
});

/** Reads bounded, filtered device logs for an Android emulator/device or iOS simulator. */
export const readDeviceLogs = Effect.fn("DeviceLogs.read")(function* (
  ready: DeviceHostReady,
  device: DeviceSummary,
  input: DeviceLogsInput,
): Effect.fn.Return<DeviceLogsResult, DeviceOperationError> {
  const readAt = DateTime.formatIso(yield* DateTime.now);
  return device.platform === "ios"
    ? yield* readIosLogs(ready, device, input, readAt)
    : yield* readAndroidLogs(ready, device, input, readAt);
});
