import {
  ACP_REGISTRY_DRIVER_KIND,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ServerProviderUpdateError,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderMaintenanceAction,
  type ServerProviderUpdateBlockerResolutionResult,
  type ServerProviderUpdatedPayload,
  type ServerProviderUpdateState,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_MAINTENANCE_SLOW_MESSAGE,
} from "@threadlines/contracts";
import { hideWindowsConsole } from "@threadlines/shared/childProcess";
import { clearCommandPathCache, refreshWindowsPath } from "@threadlines/shared/shell";
import { describeWslLaunchFailure, WSL_SETUP_HINT } from "@threadlines/shared/wsl";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { restartAdmission } from "../fleet/restartAdmission.ts";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { ProviderInstanceRegistry } from "./Services/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "./Services/ProviderRegistry.ts";
import { analyticsAgentProperties } from "../telemetry/AnalyticsProperties.ts";
import { AnalyticsService } from "../telemetry/Services/AnalyticsService.ts";
import { downloadProxyEnv } from "./managedRuntime/downloadProxy.ts";
import { makeProviderMaintenanceCommandCoordinator } from "./providerMaintenanceCommandCoordinator.ts";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  pinProviderUpdate,
} from "./providerMaintenance.ts";
import type {
  ProviderMaintenanceCapabilities,
  ProviderMaintenanceCommandAction,
} from "./providerMaintenance.ts";
import { collectUint8StreamText } from "../stream/collectUint8StreamText.ts";
import { planCliSpawn } from "../cliSpawn.ts";
const isServerProviderUpdateError = Schema.is(ServerProviderUpdateError);

/**
 * How long a command may print nothing before it counts as stuck. Vendor
 * installers stay silent for a whole download, which takes many minutes on a
 * slow connection, so this is long; anything they print starts it over.
 */
const COMMAND_SILENCE_LIMIT_MS = 30 * 60_000;
/** Asking Windows about running processes takes seconds, or never answers. */
const WINDOWS_PROCESS_SCRIPT_LIMIT_MS = 5 * 60_000;
/** Past this, a running command says it is slow instead of looking stuck. */
const SLOW_COMMAND_AFTER_MS = 2 * 60_000;
const UPDATE_OUTPUT_MAX_BYTES = 10_000;
const POWERSHELL_EXECUTABLE = "powershell.exe";
const WINDOWS_CLAUDE_PROCESS_QUERY_SCRIPT = `
$ErrorActionPreference = "Stop"
$processes = @(Get-CimInstance Win32_Process -Filter "name = 'claude.exe'" | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine)
if ($processes.Count -gt 0) {
  ConvertTo-Json -InputObject $processes -Compress -Depth 4
}
`;
const WINDOWS_CLAUDE_PROCESS_STOP_SCRIPT = `
$ErrorActionPreference = "Stop"
$processes = @(Get-CimInstance Win32_Process -Filter "name = 'claude.exe'" | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine)
$initialCount = $processes.Count
foreach ($process in $processes) {
  try {
    Stop-Process -Id ([int]$process.ProcessId) -Force -ErrorAction Stop
  } catch {
  }
}
Start-Sleep -Milliseconds 400
$remaining = @(Get-CimInstance Win32_Process -Filter "name = 'claude.exe'" | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine)
$resolvedCount = [Math]::Max(0, $initialCount - $remaining.Count)
[pscustomobject]@{
  StoppedProcessCount = $resolvedCount
  RemainingProcessCount = $remaining.Count
  Remaining = $remaining
} | ConvertTo-Json -Compress -Depth 4
`;

export interface ProviderMaintenanceCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  /** Why it failed, already in plain words: an install Threadlines does itself says so. */
  readonly reason?: string;
}

export interface ProviderMaintenanceRunnerShape {
  /**
   * Run one package-manager command for the target instance. `action`
   * selects which capability supplies the command: `"update"` (default)
   * refreshes an installed CLI, `"install"` puts a missing one on the
   * machine, `"repair"` reinstalls one that cannot start. All share this
   * path so they also share the lock, the captured output, the progress
   * state, and the post-command re-probe. An update or install that leaves
   * the CLI unable to start runs the reinstall once before reporting.
   */
  readonly updateProvider: (
    target:
      | ProviderDriverKind
      | {
          readonly provider: ProviderDriverKind;
          readonly instanceId?: ProviderInstanceId | undefined;
          readonly action?: ServerProviderMaintenanceAction | undefined;
          /** Internal only. Recheck the request under the package lock before starting. */
          readonly whenIdle?: {
            readonly version: string;
            readonly command: string;
            readonly claim: Effect.Effect<boolean>;
          };
        },
  ) => Effect.Effect<ServerProviderUpdatedPayload, ServerProviderUpdateError>;
  readonly resolveUpdateBlockers: (
    target:
      | ProviderDriverKind
      | {
          readonly provider: ProviderDriverKind;
          readonly instanceId?: ProviderInstanceId | undefined;
          readonly action?: ServerProviderMaintenanceAction | undefined;
        },
  ) => Effect.Effect<ServerProviderUpdateBlockerResolutionResult, ServerProviderUpdateError>;
}

export class ProviderMaintenanceRunner extends Context.Service<
  ProviderMaintenanceRunner,
  ProviderMaintenanceRunnerShape
>()("threadlines/provider/ProviderMaintenanceRunner") {}

class ProviderMaintenanceCommandError extends Data.TaggedError("ProviderMaintenanceCommandError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

interface VerifiedProviderRefresh {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly verifiedProviders: ReadonlyArray<ServerProvider>;
}

interface ProviderUpdateSessionPreflight {
  readonly status: "ready" | "blocked";
  readonly message: string | null;
  readonly output: string | null;
}

interface WindowsClaudeProcessLock {
  readonly pid: number;
  readonly parentPid: number | null;
  readonly executablePath: string | null;
  readonly commandLine: string | null;
}

interface WindowsClaudeProcessStopResult {
  readonly stoppedProcessCount: number;
  readonly remainingProcessCount: number;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const runProviderMaintenanceCommandWithSpawner = Effect.fn("ProviderMaintenanceRunner.runCommand")(
  function* (input: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly environmentPatch?: Readonly<Record<string, string>>;
    readonly silenceLimitMs?: number;
  }) {
    const silenceLimitMs = input.silenceLimitMs ?? COMMAND_SILENCE_LIMIT_MS;
    const lastOutputAtRef = yield* Ref.make(yield* Clock.currentTimeMillis);
    const noteOutput = Clock.currentTimeMillis.pipe(
      Effect.flatMap((nowMs) => Ref.set(lastOutputAtRef, nowMs)),
    );
    const goneSilent = Effect.gen(function* () {
      for (;;) {
        const silentMs = (yield* Clock.currentTimeMillis) - (yield* Ref.get(lastOutputAtRef));
        if (silentMs >= silenceLimitMs) return;
        yield* Effect.sleep(Duration.millis(silenceLimitMs - silentMs));
      }
    });
    const collectCommandResult = Effect.fn("ProviderMaintenanceRunner.collectCommandResult")(
      function* () {
        const environmentPatch = { ...downloadProxyEnv(), ...input.environmentPatch };
        const commandEnvironment = { ...process.env, ...environmentPatch };
        const spawnPlan = planCliSpawn(input.command, input.args, commandEnvironment);
        const child = yield* input.spawner
          .spawn(
            ChildProcess.make(
              spawnPlan.command,
              [...spawnPlan.args],
              hideWindowsConsole({
                ...spawnPlan.options,
                ...(Object.keys(environmentPatch).length > 0
                  ? { env: environmentPatch, extendEnv: true as const }
                  : {}),
              }),
            ),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderMaintenanceCommandError({
                  message: `Failed to run ${input.command}: ${cause.message}`,
                  cause,
                }),
            ),
          );
        yield* Effect.addFinalizer(() =>
          child
            .kill({ forceKillAfter: "5 seconds" })
            .pipe(Effect.timeoutOption("7 seconds"), Effect.ignore),
        );

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectUint8StreamText({
              stream: child.stdout.pipe(Stream.tap(() => noteOutput)),
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            collectUint8StreamText({
              stream: child.stderr.pipe(Stream.tap(() => noteOutput)),
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderMaintenanceCommandError({
                message: cause instanceof Error ? cause.message : "Provider command failed to run.",
                cause,
              }),
          ),
        );

        return {
          stdout: stdout.text,
          stderr: stderr.text,
          exitCode: Number(exitCode),
          timedOut: false,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
        } satisfies ProviderMaintenanceCommandResult;
      },
    );

    return yield* collectCommandResult().pipe(
      Effect.scoped,
      Effect.map(Option.some),
      Effect.raceFirst(goneSilent.pipe(Effect.as(Option.none()))),
      Effect.map((result) =>
        Option.match(result, {
          onSome: (value) => value,
          onNone: () =>
            ({
              stdout: "",
              stderr: "",
              exitCode: null,
              timedOut: true,
              stdoutTruncated: false,
              stderrTruncated: false,
            }) satisfies ProviderMaintenanceCommandResult,
        }),
      ),
    );
  },
);

function powershellEncodedArgs(script: string): ReadonlyArray<string> {
  return [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  ];
}

function trimNullable(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncateText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

/**
 * What Windows PowerShell meant to say. With its output captured it writes
 * errors as XML ("#< CLIXML"), which nobody can read.
 */
function withoutClixml(text: string): string {
  const start = text.indexOf("#< CLIXML");
  if (start === -1) return text;
  const lines = [...text.slice(start).matchAll(/<S S="(?:Error|Warning)">([^<]*)/gu)].map(
    ([, line]) => line ?? "",
  );
  const decoded = lines
    .join("")
    .replace(/_x([0-9A-F]{4})_/gu, (_match, code: string) =>
      String.fromCharCode(Number.parseInt(code, 16)),
    )
    .replaceAll("\r\n", "\n")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
  return `${text.slice(0, start)}${decoded}`;
}

function commandOutput(result: ProviderMaintenanceCommandResult): string | null {
  const output = trimNullable(
    [withoutClixml(result.stderr), result.stdout].filter(Boolean).join("\n\n"),
  );
  if (!output) {
    return null;
  }
  return truncateText(output, UPDATE_OUTPUT_MAX_BYTES);
}

/**
 * A command's output with one closing line after it (why the CLI still cannot
 * start), kept inside the size the wire allows by trimming the output, never
 * the closing line.
 */
function outputEndingWith(output: string | null, closing: string | undefined): string | null {
  const lastLine = trimNullable(closing ?? "");
  if (!lastLine) {
    return output;
  }
  if (!output) {
    return truncateText(lastLine, UPDATE_OUTPUT_MAX_BYTES);
  }
  const separator = "\n\n";
  const room = UPDATE_OUTPUT_MAX_BYTES - lastLine.length - separator.length;
  return room > 0
    ? `${truncateText(output, room)}${separator}${lastLine}`
    : truncateText(lastLine, UPDATE_OUTPUT_MAX_BYTES);
}

function commandStdout(result: ProviderMaintenanceCommandResult): string | null {
  return trimNullable(result.stdout);
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function parseWindowsClaudeProcessLocks(
  output: string | null,
): ReadonlyArray<WindowsClaudeProcessLock> {
  if (!output) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(output);
    const records = Array.isArray(parsed) ? parsed : [parsed];
    return records.flatMap((record) => {
      if (record === null || typeof record !== "object") {
        return [];
      }
      const row = record as Record<string, unknown>;
      const pid = readNumber(row.ProcessId);
      if (pid === null || pid <= 0) {
        return [];
      }
      return [
        {
          pid,
          parentPid: readNumber(row.ParentProcessId),
          executablePath: readString(row.ExecutablePath),
          commandLine: readString(row.CommandLine),
        },
      ];
    });
  } catch {
    return [];
  }
}

function parseWindowsClaudeProcessStopResult(
  output: string | null,
): WindowsClaudeProcessStopResult | null {
  if (!output) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(output);
    if (parsed === null || typeof parsed !== "object") {
      return null;
    }
    const row = parsed as Record<string, unknown>;
    const stoppedProcessCount = readNumber(row.StoppedProcessCount);
    const remainingProcessCount = readNumber(row.RemainingProcessCount);
    if (stoppedProcessCount === null || remainingProcessCount === null) {
      return null;
    }
    return {
      stoppedProcessCount: Math.max(0, Math.trunc(stoppedProcessCount)),
      remainingProcessCount: Math.max(0, Math.trunc(remainingProcessCount)),
    };
  } catch {
    return null;
  }
}

function providerDisplayName(provider: ProviderDriverKind): string {
  return PROVIDER_DISPLAY_NAMES[provider] ?? provider;
}

function formatProcessCount(count: number): string {
  return `${count} process${count === 1 ? "" : "es"}`;
}

function windowsClaudeProcessLockMessage(
  provider: ProviderDriverKind,
  processCount: number,
): string {
  const displayName = providerDisplayName(provider);
  const countText = processCount > 0 ? ` (${formatProcessCount(processCount)} found)` : "";
  return `${displayName} is still running${countText}, so Windows cannot replace its executable. Stop ${displayName} processes, close other ${displayName} windows, or end terminal ${displayName} sessions and try again.`;
}

function windowsClaudeProcessStopMessage(
  provider: ProviderDriverKind,
  result: WindowsClaudeProcessStopResult,
): string {
  const displayName = providerDisplayName(provider);
  if (result.remainingProcessCount > 0) {
    return `${displayName} still has ${formatProcessCount(result.remainingProcessCount)} running. Close remaining ${displayName} sessions and try again.`;
  }
  if (result.stoppedProcessCount === 0) {
    return `No running ${displayName} processes were found. Try the update again.`;
  }
  return `Stopped ${formatProcessCount(result.stoppedProcessCount)} running ${displayName}. Run the update again.`;
}

function isWindowsExecutableReplaceFailure(result: ProviderMaintenanceCommandResult): boolean {
  if (process.platform !== "win32") {
    return false;
  }
  const output = `${result.stderr}\n${result.stdout}`.toLowerCase();
  return (
    (output.includes("cannot create a file when that file already exists") &&
      output.includes(".exe")) ||
    output.includes(
      "the process cannot access the file because it is being used by another process",
    )
  );
}

/**
 * Install and update run the same command through the same machinery, so the
 * only thing that varies is what we tell the user we are doing.
 */
interface ProviderMaintenanceActionCopy {
  readonly running: string;
  readonly succeeded: string;
  readonly unverified: string;
  readonly incomplete: string;
  readonly timedOut: string;
  /** Said when nothing known explains the failure; the output has the details. */
  readonly failed: string;
  /** The command itself couldn't be started. */
  readonly notStarted: string;
  readonly unsupported: string;
  /** The command exited cleanly and left a CLI that cannot start. */
  readonly cannotStart: string;
}

const PROVIDER_MAINTENANCE_ACTION_COPY: Record<
  ServerProviderMaintenanceAction,
  ProviderMaintenanceActionCopy
> = {
  update: {
    running: "Updating provider.",
    succeeded: "Provider updated.",
    unverified: "Update command completed, but Threadlines could not verify the provider version.",
    incomplete:
      "Update command completed, but Threadlines still detects an outdated provider version.",
    timedOut:
      "The update made no progress for 30 minutes, so Threadlines stopped it. Check your internet connection, then try again.",
    failed: "The update stopped before it finished. Try again in a few minutes.",
    notStarted: "Threadlines couldn't start the update. Restart Threadlines, then try again.",
    unsupported: "This provider does not support one-click updates.",
    cannotStart: "Update command completed, but the provider cannot start. Reinstall it.",
  },
  install: {
    running: "Installing provider.",
    succeeded: "Provider installed.",
    unverified: "Install command completed, but Threadlines could not verify the provider.",
    incomplete: "Install command completed, but Threadlines still cannot find the provider CLI.",
    timedOut:
      "The installer made no progress for 30 minutes, so Threadlines stopped it. Check your internet connection, then try again.",
    failed: "The installer stopped before it finished. Try again in a few minutes.",
    notStarted: "Threadlines couldn't start the installer. Restart Threadlines, then try again.",
    unsupported: "Threadlines cannot install this provider for you.",
    cannotStart: "Install command completed, but the provider cannot start.",
  },
  repair: {
    running: "Reinstalling provider.",
    succeeded: "Provider reinstalled.",
    unverified: "Reinstall command completed, but Threadlines could not verify the provider.",
    incomplete: "Reinstall command completed, but Threadlines still cannot find the provider CLI.",
    timedOut:
      "The reinstall made no progress for 30 minutes, so Threadlines stopped it. Check your internet connection, then try again.",
    failed: "The reinstall stopped before it finished. Try again in a few minutes.",
    notStarted: "Threadlines couldn't start the reinstall. Restart Threadlines, then try again.",
    unsupported: "Threadlines cannot reinstall this provider for you.",
    cannotStart: "Reinstall command completed, but the provider still cannot start.",
  },
};

/**
 * Did the command leave the provider in the state the user asked for? An
 * update has to move off the outdated version; an install or a reinstall has
 * to produce a CLI the probe can find. A CLI that is found and cannot start
 * is a failure of its own, see `cannotStart`.
 */
function isProviderMaintenanceIncomplete(
  action: ServerProviderMaintenanceAction,
  provider: ServerProvider,
): boolean {
  return action === "update" ? isOutdatedProvider(provider) : !provider.installed;
}

/** The CLI is on this computer and fails to start, as the fresh check found. */
function cannotStart(provider: ServerProvider): boolean {
  return provider.runnable === false;
}

function maintenanceAction(
  action: ServerProviderMaintenanceAction,
  capabilities: ProviderMaintenanceCapabilities,
): ProviderMaintenanceCommandAction | null {
  switch (action) {
    case "install":
      return capabilities.install;
    case "repair":
      return capabilities.repair ?? null;
    case "update":
      return capabilities.update;
  }
}

function shouldPrepareSessionsForUpdate(input: {
  readonly provider: ProviderDriverKind;
  readonly update: ProviderMaintenanceCapabilities["update"];
}): boolean {
  return (
    process.platform === "win32" &&
    input.provider === "claudeAgent" &&
    input.update?.lockKey === "claude-native-verified-win32"
  );
}

function isFolderPermissionFailure(output: string): boolean {
  if (!/\b(?:EACCES|EPERM|EROFS)\b/i.test(output)) return false;
  // npm reports the syscall separately. Node includes it in the error text.
  // A denied connect or spawn would need a different fix.
  const operation =
    /\bsyscall\s+(\w+)/i.exec(output)?.[1] ??
    /(?:permission denied|operation not permitted|read-only file system),\s*(\w+)/i.exec(
      output,
    )?.[1];
  return /^(?:mkdir|open|rename|unlink|rmdir|symlink|link|copyfile|chmod|write)$/i.test(
    operation ?? "",
  );
}

// "Couldn't download" is the installer's own line for wget, which stays quiet.
const NO_CONNECTION_PATTERN =
  /couldn't download https:|could not resolve|couldn't resolve|unable to resolve (?!dependency)|could not be resolved|no such host|unable to connect|failed to connect|couldn't connect|connection (?:timed out|refused|reset)|network is unreachable|\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ERR_SOCKET_TIMEOUT)\b|\bsyscall (?:connect|getaddrinfo)\b|curl: \((?:5|6|7|18|28|52|55|56)\)/iu;
const CERTIFICATE_PATTERN =
  /SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_(?:VERIFY_LEAF_SIGNATURE|GET_ISSUER_CERT)|CERT_(?:HAS_EXPIRED|NOT_YET_VALID)|trust relationship for the SSL|curl: \((?:35|60)\)/iu;
const DISK_FULL_PATTERN =
  /\b(?:ENOSPC|EDQUOT)\b|no space left on device|not enough space on the disk/iu;

/** The HTTP status a download was answered with, when the output says one. */
function refusedDownloadStatus(output: string): number | null {
  const status =
    /requested URL returned error: (\d{3})/iu.exec(output)?.[1] ??
    /\bnpm (?:error|ERR!) code E([45]\d{2})\b/u.exec(output)?.[1] ??
    // Windows PowerShell translates its words, not the number in brackets.
    (output.includes("WebCmdletWebResponseException")
      ? /\(([45]\d{2})\)/u.exec(output)?.[1]
      : undefined);
  return status === undefined ? null : Number(status);
}

/**
 * The likely cause, in plain words, when the output of a failed install or
 * update shows a known one. The output itself stays in the details and the log.
 */
function knownFailureCause(rawOutput: string): string | null {
  // PowerShell breaks its lines at 80 characters, in the middle of a phrase.
  const output = rawOutput.replace(/\s+/gu, " ");
  if (DISK_FULL_PATTERN.test(output)) {
    return "This computer is out of disk space. Free some up, then try again.";
  }
  const status = refusedDownloadStatus(output);
  if (status !== null) {
    if (status === 407) {
      return "Your network's proxy asked for a sign-in and blocked the download. Check your proxy settings, then try again.";
    }
    return status === 401 || status === 403 || status === 451
      ? "The download site blocked this computer. A VPN, a work network or your region can cause that. Try another network."
      : "The download site isn't working right now. Try again in a few minutes.";
  }
  if (output.includes("The download site refused https:")) {
    return "The download site refused the request. Try again in a few minutes, or on another network.";
  }
  if (CERTIFICATE_PATTERN.test(output)) {
    return "This computer doesn't trust the download site's certificate. Check your antivirus or work network settings, then try again.";
  }
  // Without a status, PowerShell's web error means no answer came at all.
  if (NO_CONNECTION_PATTERN.test(output) || output.includes("WebCmdletWebResponseException")) {
    return "Couldn't reach the download site. Check your internet connection, then try again.";
  }
  return null;
}

function failureMessage(
  provider: ProviderDriverKind,
  result: ProviderMaintenanceCommandResult,
  action: ServerProviderMaintenanceAction = "update",
  options?: { readonly canAutoStopBlockers?: boolean },
): string {
  const copy = PROVIDER_MAINTENANCE_ACTION_COPY[action];
  if (result.reason) {
    return result.reason;
  }
  if (result.timedOut) {
    return copy.timedOut;
  }
  if (isWindowsExecutableReplaceFailure(result)) {
    return options?.canAutoStopBlockers
      ? windowsClaudeProcessLockMessage(provider, 0)
      : "Another running process is using a file that needs to be replaced. Close running sessions and try again.";
  }
  // Commands run through WSL (fx on Windows) fail before reaching Linux when
  // WSL isn't set up; its own reason beats a bare exit code of 4294967295.
  const output = `${result.stdout}\n${withoutClixml(result.stderr)}`;
  const wslFailure = describeWslLaunchFailure(output);
  if (wslFailure) {
    return `WSL isn't ready: ${wslFailure} ${WSL_SETUP_HINT}`;
  }
  if (isFolderPermissionFailure(output)) {
    return "Permission denied. Check that Threadlines can write to the agent's install folder, then try again.";
  }
  return knownFailureCause(output) ?? copy.failed;
}

function isOutdatedProvider(provider: ServerProvider | undefined): boolean {
  return provider?.versionAdvisory?.status === "behind_latest";
}

function makeUpdateState(input: {
  readonly status: ServerProviderUpdateState["status"];
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly message: string | null;
  readonly output?: string | null;
}): ServerProviderUpdateState {
  return {
    status: input.status,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    message: input.message,
    output: input.output ?? null,
  };
}

/** Stopping the Claude processes that block an update failed; keeps what the command printed. */
class WindowsClaudeStopError extends Error {
  readonly output: string | null;

  constructor(message: string, output: string | null) {
    super(message);
    this.output = output;
  }
}

/**
 * The maintenance state the UI shows lives only in memory, and the next
 * attempt replaces it. An outcome other than success also goes to the server
 * log, so what the user saw (exit code, command output) can still be read
 * after a retry.
 */
function logUnsuccessfulMaintenance(input: {
  readonly provider: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly action: ServerProviderMaintenanceAction | "resolve-update-blockers";
  readonly state: ServerProviderUpdateState;
}) {
  return Effect.logWarning("Provider maintenance did not succeed", {
    provider: input.provider,
    instanceId: input.instanceId,
    action: input.action,
    status: input.state.status,
    message: input.state.message,
    output: input.state.output,
  });
}

export const make = Effect.fn("ProviderMaintenanceRunner.make")(function* () {
  const scope = yield* Effect.scope;
  const providerRegistry = yield* ProviderRegistry;
  const instanceRegistry = yield* Effect.serviceOption(ProviderInstanceRegistry);
  const analytics = yield* Effect.serviceOption(AnalyticsService);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const runMaintenanceCommand = (
    command: string,
    args: ReadonlyArray<string>,
    options?: {
      readonly environmentPatch?: Readonly<Record<string, string>> | undefined;
      readonly silenceLimitMs?: number;
    },
  ) =>
    runProviderMaintenanceCommandWithSpawner({
      spawner,
      command,
      args,
      ...(options?.environmentPatch ? { environmentPatch: options.environmentPatch } : {}),
      ...(options?.silenceLimitMs ? { silenceLimitMs: options.silenceLimitMs } : {}),
    });
  /** Runs one maintenance action, in-process when it brings its own `run`. */
  const runMaintenanceAction = (
    action: ProviderMaintenanceCommandAction,
  ): Effect.Effect<ProviderMaintenanceCommandResult, ProviderMaintenanceCommandError> =>
    action.run
      ? action.run.pipe(
          Effect.map(({ output }): ProviderMaintenanceCommandResult => ({
            stdout: output,
            stderr: "",
            exitCode: 0,
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          })),
          Effect.catch((failure) =>
            Effect.succeed<ProviderMaintenanceCommandResult>({
              stdout: "",
              stderr: failure.message,
              exitCode: 1,
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              reason: failure.message,
            }),
          ),
        )
      : runMaintenanceCommand(action.executable, action.args, {
          environmentPatch: action.environmentPatch,
        });
  const commandCoordinator = yield* makeProviderMaintenanceCommandCoordinator({
    makeAlreadyRunningError: () =>
      new ServerProviderUpdateError({
        provider: ProviderDriverKind.make("unknown"),
        reason: "Threadlines is already running a command for this provider.",
      }),
  });

  const verifyRefreshedProvider = (
    provider: ProviderDriverKind,
    maintenanceCapabilities: ProviderMaintenanceCapabilities,
    instanceId: ProviderInstanceId,
  ): Effect.Effect<VerifiedProviderRefresh> =>
    providerRegistry.getProviders.pipe(
      Effect.map((providers) =>
        providers
          .filter(
            (candidate) => candidate.driver === provider && candidate.instanceId === instanceId,
          )
          .map((candidate) => candidate.instanceId),
      ),
      Effect.flatMap((instanceIds) =>
        instanceIds.length === 0
          ? providerRegistry.refreshInstance(instanceId)
          : Effect.forEach(
              instanceIds,
              (instanceId) => providerRegistry.refreshInstance(instanceId),
              {
                concurrency: "unbounded",
                discard: true,
              },
            ).pipe(Effect.andThen(providerRegistry.getProviders)),
      ),
      Effect.flatMap((providers) => {
        const refreshedProviders = providers.filter(
          (candidate) => candidate.driver === provider && candidate.instanceId === instanceId,
        );
        if (refreshedProviders.length === 0) {
          return Effect.succeed<VerifiedProviderRefresh>({
            providers,
            verifiedProviders: [],
          });
        }
        return Effect.forEach(
          refreshedProviders,
          (refreshedProvider) =>
            enrichProviderSnapshotWithVersionAdvisory(
              refreshedProvider,
              maintenanceCapabilities,
            ).pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
          {
            concurrency: "unbounded",
          },
        ).pipe(
          Effect.map((verifiedProviders): VerifiedProviderRefresh => ({
            providers,
            verifiedProviders,
          })),
          Effect.catchCause((cause) =>
            Effect.logWarning("Provider post-update version verification failed", {
              provider,
              cause: Cause.pretty(cause),
            }).pipe(
              Effect.as<VerifiedProviderRefresh>({
                providers,
                verifiedProviders: refreshedProviders,
              }),
            ),
          ),
        );
      }),
    );

  const checkWindowsClaudeProcessLocks = Effect.fn(
    "ProviderMaintenanceRunner.checkWindowsClaudeProcessLocks",
  )(function* (provider: ProviderDriverKind) {
    const result = yield* runMaintenanceCommand(
      POWERSHELL_EXECUTABLE,
      powershellEncodedArgs(WINDOWS_CLAUDE_PROCESS_QUERY_SCRIPT),
      { silenceLimitMs: WINDOWS_PROCESS_SCRIPT_LIMIT_MS },
    );
    if (result.timedOut || result.exitCode !== 0) {
      return {
        status: "blocked",
        message:
          "Threadlines could not check whether Claude is still running before updating. Stop Claude processes or close Claude manually, then try again.",
        output: commandOutput(result),
      } satisfies ProviderUpdateSessionPreflight;
    }

    const output = commandStdout(result);
    const processLocks = parseWindowsClaudeProcessLocks(output);
    if (processLocks.length > 0) {
      return {
        status: "blocked",
        message: windowsClaudeProcessLockMessage(provider, processLocks.length),
        output,
      } satisfies ProviderUpdateSessionPreflight;
    }

    return {
      status: "ready",
      message: null,
      output: null,
    } satisfies ProviderUpdateSessionPreflight;
  });

  const stopWindowsClaudeProcesses = Effect.fn(
    "ProviderMaintenanceRunner.stopWindowsClaudeProcesses",
  )(function* () {
    const result = yield* runMaintenanceCommand(
      POWERSHELL_EXECUTABLE,
      powershellEncodedArgs(WINDOWS_CLAUDE_PROCESS_STOP_SCRIPT),
      { silenceLimitMs: WINDOWS_PROCESS_SCRIPT_LIMIT_MS },
    );
    if (result.timedOut || result.exitCode !== 0) {
      return yield* Effect.fail(
        new WindowsClaudeStopError(
          "Threadlines could not stop Claude processes. Close Claude manually and try again.",
          commandOutput(result),
        ),
      );
    }

    const stopResult = parseWindowsClaudeProcessStopResult(commandStdout(result));
    if (!stopResult) {
      return yield* Effect.fail(
        new WindowsClaudeStopError(
          "Threadlines could not read the Claude process stop result. Try the update again.",
          commandOutput(result),
        ),
      );
    }
    return stopResult;
  });

  const updateProvider: ProviderMaintenanceRunnerShape["updateProvider"] = Effect.fn(
    "ProviderMaintenanceRunner.updateProvider",
  )(function* (target) {
    const provider = typeof target === "string" ? target : target.provider;
    const instanceId =
      typeof target === "string"
        ? defaultInstanceIdForDriver(provider)
        : (target.instanceId ?? defaultInstanceIdForDriver(provider));
    const targetKey = `instance:${instanceId}`;
    const action: ServerProviderMaintenanceAction =
      typeof target === "string" ? "update" : (target.action ?? "update");
    const copy = PROVIDER_MAINTENANCE_ACTION_COPY[action];
    const capabilities = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
      instanceId,
      provider,
    );
    const idle = typeof target === "string" ? undefined : target.whenIdle;
    const pinned =
      idle && action === "update" && capabilities.update?.command === idle.command
        ? pinProviderUpdate(capabilities, idle.version)
        : null;
    const update = idle ? pinned?.update : maintenanceAction(action, capabilities);
    if (!update) {
      return yield* new ServerProviderUpdateError({
        provider,
        reason: copy.unsupported,
      });
    }
    // Derive telemetry identity from the live registry instance so a caller-supplied
    // `target.provider` slug or unverified local community id can never reach PostHog.
    const resolvedInstance = (yield* providerRegistry.getProviders).find(
      (candidate) => candidate.instanceId === instanceId,
    );
    const liveInstances = Option.isSome(instanceRegistry)
      ? yield* instanceRegistry.value.listInstances
      : [];
    const verifiedCommunityAgentId = liveInstances.find(
      (candidate) => candidate.instanceId === instanceId,
    )?.communityAgentId;
    const telemetryProvider = resolvedInstance
      ? resolvedInstance.driver
      : provider === ACP_REGISTRY_DRIVER_KIND || Object.hasOwn(PROVIDER_DISPLAY_NAMES, provider)
        ? provider
        : "unknown";
    const telemetryAgentProps = analyticsAgentProperties({
      provider: telemetryProvider,
      communityAgentId: verifiedCommunityAgentId,
    });

    const setUpdateState = (state: ServerProviderUpdateState | null) =>
      providerRegistry.setProviderMaintenanceActionState({
        instanceId,
        action,
        state,
      });
    const setQueuedState = setUpdateState(
      makeUpdateState({
        status: "queued",
        startedAt: null,
        finishedAt: null,
        message: "Waiting for another provider command to finish.",
      }),
    ).pipe(Effect.asVoid);

    const runProviderUpdate = Effect.fn("ProviderMaintenanceRunner.runProviderUpdate")(
      function* () {
        const finish = (state: ServerProviderUpdateState) => {
          const startedMs = state.startedAt ? Date.parse(state.startedAt) : Number.NaN;
          const finishedMs = state.finishedAt ? Date.parse(state.finishedAt) : Number.NaN;
          const durationMs =
            Number.isFinite(startedMs) && Number.isFinite(finishedMs)
              ? Math.max(0, finishedMs - startedMs)
              : undefined;
          const recordOutcome = Option.isSome(analytics)
            ? analytics.value.record("provider.runtime.maintained", {
                ...telemetryAgentProps,
                action,
                status: state.status,
                ...(durationMs !== undefined ? { durationMs } : {}),
              })
            : Effect.void;
          return (
            state.status === "succeeded"
              ? Effect.void
              : logUnsuccessfulMaintenance({ provider, instanceId, action, state })
          ).pipe(
            Effect.andThen(recordOutcome),
            Effect.andThen(setUpdateState(state)),
            Effect.map((providers) => ({ providers })),
          );
        };
        const startedAtRef = yield* Ref.make<string | null>(null);

        const runCommandAndVerify = Effect.fn("ProviderMaintenanceRunner.runCommandAndVerify")(
          function* () {
            const startedAt = yield* nowIso;
            yield* Ref.set(startedAtRef, startedAt);
            yield* setUpdateState(
              makeUpdateState({
                status: "running",
                startedAt,
                finishedAt: null,
                message: copy.running,
              }),
            );

            const canAutoStopBlockers = shouldPrepareSessionsForUpdate({ provider, update });
            const preflight = canAutoStopBlockers
              ? yield* checkWindowsClaudeProcessLocks(provider)
              : ({
                  status: "ready",
                  message: null,
                  output: null,
                } satisfies ProviderUpdateSessionPreflight);
            if (preflight.status === "blocked") {
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message: preflight.message,
                  output: preflight.output,
                }),
              );
            }

            const sayWhenSlow = Effect.sleep(Duration.millis(SLOW_COMMAND_AFTER_MS)).pipe(
              Effect.andThen(
                setUpdateState(
                  makeUpdateState({
                    status: "running",
                    startedAt,
                    finishedAt: null,
                    message: PROVIDER_MAINTENANCE_SLOW_MESSAGE,
                  }),
                ),
              ),
            );
            const runVisibly = (command: ProviderMaintenanceCommandAction) =>
              Effect.forkScoped(sayWhenSlow).pipe(
                Effect.andThen(runMaintenanceAction(command)),
                Effect.scoped,
              );

            const firstResult = yield* runVisibly(update);
            if (firstResult.timedOut || firstResult.exitCode !== 0) {
              yield* Effect.logWarning("Provider maintenance command failed", {
                provider,
                instanceId,
                action,
                exitCode: firstResult.exitCode,
                timedOut: firstResult.timedOut,
              });
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt: yield* nowIso,
                  message: failureMessage(provider, firstResult, action, {
                    canAutoStopBlockers,
                  }),
                  output: commandOutput(firstResult),
                }),
              );
            }

            yield* Effect.promise(() => refreshWindowsPath({ afterInstall: true }));
            // A lookup that missed just before the install finished is out of date.
            clearCommandPathCache();
            const firstCheck = yield* verifyRefreshedProvider(provider, capabilities, instanceId);

            // A clean exit is not proof. npm skips a platform package whose
            // download failed and still reports success, which leaves a CLI
            // that cannot start. Running the reinstall once fetches what the
            // first run left out. Only under the lock this run already holds.
            const repair =
              action === "repair" ? undefined : idle ? pinned?.repair : capabilities.repair;
            const reinstalled =
              repair !== undefined &&
              repair.lockKey === update.lockKey &&
              firstCheck.verifiedProviders.some(cannotStart)
                ? yield* Effect.logWarning(
                    "Provider cannot start after maintenance; reinstalling once",
                    { provider, instanceId, action },
                  ).pipe(Effect.andThen(runVisibly(repair)))
                : null;
            // What the reinstall printed is the story from here on, whether
            // or not it worked, and the check after it is the current state.
            const result = reinstalled ?? firstResult;
            const { verifiedProviders } =
              reinstalled === null
                ? firstCheck
                : yield* verifyRefreshedProvider(provider, capabilities, instanceId);
            const finishedAt = yield* nowIso;

            const broken = verifiedProviders.find(cannotStart);
            if (broken) {
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt,
                  message: trimNullable(broken.message ?? "") ?? copy.cannotStart,
                  output: outputEndingWith(commandOutput(result), broken.message),
                }),
              );
            }

            const couldNotVerify = verifiedProviders.length === 0;
            const isIncomplete =
              couldNotVerify ||
              verifiedProviders.some((verifiedProvider) =>
                isProviderMaintenanceIncomplete(action, verifiedProvider),
              );
            return yield* finish(
              makeUpdateState({
                status: isIncomplete ? "unchanged" : "succeeded",
                startedAt,
                finishedAt,
                message: couldNotVerify
                  ? copy.unverified
                  : isIncomplete
                    ? copy.incomplete
                    : copy.succeeded,
                output: commandOutput(result),
              }),
            );
          },
        );

        const recordFailedUpdate = Effect.fn("ProviderMaintenanceRunner.recordFailedUpdate")(
          function* (cause: Cause.Cause<unknown>) {
            const failure = Cause.squash(cause);
            const startedAt = yield* Ref.get(startedAtRef);
            return yield* finish(
              makeUpdateState({
                status: "failed",
                startedAt,
                finishedAt: yield* nowIso,
                message:
                  failure instanceof ProviderMaintenanceCommandError
                    ? copy.notStarted
                    : copy.failed,
                output: failure instanceof Error ? trimNullable(failure.message) : null,
              }),
            );
          },
        );

        return yield* runCommandAndVerify().pipe(Effect.catchCause(recordFailedUpdate));
      },
    );

    return yield* commandCoordinator
      .withCommandLock({
        targetKey,
        lockKey: update.lockKey,
        ...(idle ? {} : { onQueued: setQueuedState }),
        run: idle
          ? Effect.gen(function* () {
              if (!(yield* idle.claim)) return { providers: yield* providerRegistry.getProviders };
              return yield* restartAdmission.admitCritical(runProviderUpdate());
            })
          : runProviderUpdate(),
      })
      .pipe(
        Effect.mapError((error) =>
          isServerProviderUpdateError(error)
            ? new ServerProviderUpdateError({
                provider,
                reason: error.reason,
              })
            : error,
        ),
      );
  });

  const resolveUpdateBlockers: ProviderMaintenanceRunnerShape["resolveUpdateBlockers"] = Effect.fn(
    "ProviderMaintenanceRunner.resolveUpdateBlockers",
  )(function* (target) {
    const provider = typeof target === "string" ? target : target.provider;
    const instanceId =
      typeof target === "string"
        ? defaultInstanceIdForDriver(provider)
        : (target.instanceId ?? defaultInstanceIdForDriver(provider));
    const targetKey = `instance:${instanceId}`;
    const action: ServerProviderMaintenanceAction =
      typeof target === "string" ? "update" : (target.action ?? "update");
    const capabilities = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
      instanceId,
      provider,
    );
    const update = maintenanceAction(action, capabilities);
    if (!update || !shouldPrepareSessionsForUpdate({ provider, update })) {
      return yield* new ServerProviderUpdateError({
        provider,
        reason: "Threadlines cannot automatically stop blockers for this provider update.",
      });
    }

    const setUpdateState = (state: ServerProviderUpdateState | null) =>
      providerRegistry.setProviderMaintenanceActionState({
        instanceId,
        action,
        state,
      });

    // Stopping blockers is not an update run: never publish `status: "running"`,
    // which would make update buttons spin as "Updating" and open a bogus
    // "Updating Claude" progress toast.
    const runStopBlockers = Effect.fn("ProviderMaintenanceRunner.runStopBlockers")(function* () {
      const startedAt = yield* nowIso;

      const finish = Effect.fn("ProviderMaintenanceRunner.finishResolveUpdateBlockers")(function* (
        result: WindowsClaudeProcessStopResult,
      ) {
        const message = windowsClaudeProcessStopMessage(provider, result);
        if (result.remainingProcessCount > 0) {
          const state = makeUpdateState({
            status: "failed",
            startedAt,
            finishedAt: yield* nowIso,
            message,
            output: null,
          });
          yield* logUnsuccessfulMaintenance({
            provider,
            instanceId,
            action: "resolve-update-blockers",
            state,
          });
          const providers = yield* setUpdateState(state);
          return {
            providers,
            stoppedProcessCount: result.stoppedProcessCount,
            remainingProcessCount: result.remainingProcessCount,
            message,
          } satisfies ServerProviderUpdateBlockerResolutionResult;
        }

        // All blockers are gone: clear the stale lock error so callers can
        // immediately start the update without showing an "unchanged" warning.
        const providers = yield* setUpdateState(null);
        return {
          providers,
          stoppedProcessCount: result.stoppedProcessCount,
          remainingProcessCount: 0,
          message,
        } satisfies ServerProviderUpdateBlockerResolutionResult;
      });

      return yield* stopWindowsClaudeProcesses().pipe(
        Effect.flatMap(finish),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const failure = Cause.squash(cause);
            const reason =
              failure instanceof Error
                ? failure.message
                : "Threadlines could not stop provider update blockers.";
            const state = makeUpdateState({
              status: "failed",
              startedAt,
              finishedAt: yield* nowIso,
              message: reason,
              output: failure instanceof WindowsClaudeStopError ? failure.output : null,
            });
            yield* logUnsuccessfulMaintenance({
              provider,
              instanceId,
              action: "resolve-update-blockers",
              state,
            });
            yield* setUpdateState(state);
            return yield* new ServerProviderUpdateError({
              provider,
              reason,
            });
          }),
        ),
      );
    });

    return yield* commandCoordinator
      .withCommandLock({
        targetKey,
        lockKey: update.lockKey,
        run: runStopBlockers(),
      })
      .pipe(
        Effect.mapError((error) =>
          isServerProviderUpdateError(error)
            ? new ServerProviderUpdateError({
                provider,
                reason: error.reason,
              })
            : error,
        ),
      );
  });

  return ProviderMaintenanceRunner.of({
    updateProvider: (target) =>
      typeof target !== "string" && target.whenIdle
        ? updateProvider(target)
        : Effect.uninterruptibleMask((restore) =>
            updateProvider(target).pipe(
              restartAdmission.admitCritical,
              Effect.interruptible,
              Effect.forkIn(scope),
              Effect.flatMap((fiber) => restore(Fiber.join(fiber))),
            ),
          ),
    resolveUpdateBlockers,
  });
});

export const layer = Layer.effect(ProviderMaintenanceRunner, make());
