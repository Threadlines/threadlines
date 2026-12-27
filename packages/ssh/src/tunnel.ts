import {
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentTarget,
  type DesktopSshResumeResult,
  MIGRATION_RUNNING_LOG_PREFIX,
  MIGRATIONS_COMPLETE_LOG_PREFIX,
} from "@threadlines/contracts";
import * as NetService from "@threadlines/shared/Net";
import { extractJsonObject, fromLenientJson } from "@threadlines/shared/schemaJson";
import { satisfiesSemverRange } from "@threadlines/shared/semver";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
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
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  buildSshChildEnvironment,
  type SshAuthOptions,
  SshPasswordPrompt,
  isSshAuthFailure,
} from "./auth.ts";
import {
  baseSshArgs,
  buildSshHostSpecEffect,
  getLastNonEmptyOutputLine,
  remoteStateKey,
  resolveSshTarget,
  runSshCommand,
  SSH_COMMAND,
  targetConnectionKey,
} from "./command.ts";
import {
  SshCommandError,
  SshHttpBridgeError,
  SshInvalidTargetError,
  SshLaunchError,
  SshPairingError,
  SshPasswordPromptError,
  SshReadinessError,
  SshServerStoppedError,
} from "./errors.ts";

export const DEFAULT_REMOTE_PORT = 3773;
const REMOTE_PORT_SCAN_WINDOW = 200;
const SSH_READY_TIMEOUT_MS = 20_000;
const SSH_READY_PROBE_TIMEOUT_MS = 1_000;
const TUNNEL_SHUTDOWN_TIMEOUT_MS = 2_000;
/**
 * How long a server gets to start. The first start after an app update also
 * downloads the server: 10 seconds on a fast Mac and connection. One that
 * exits is noticed at once, so the wait only costs time when it hangs.
 */
const REMOTE_READY_TIMEOUT_MS = 60_000;
/**
 * How long connecting waits for a server that is upgrading its database. One
 * that needs longer keeps running, and the next connect waits for it again.
 */
const REMOTE_UPGRADE_WAIT_MS = 3 * 60_000;
/** The script's longest run: an upgrade that ends just in time, then a full start. */
const REMOTE_LAUNCH_COMMAND_TIMEOUT_MS = REMOTE_UPGRADE_WAIT_MS + REMOTE_READY_TIMEOUT_MS + 30_000;
/** Written to the server's log before each start, so an earlier run's lines don't count. */
const REMOTE_LAUNCH_LOG_MARK = "Starting Threadlines over SSH";
/** Exit code of the wait script for a server that is still upgrading its database. */
const REMOTE_STILL_UPGRADING_EXIT_CODE = 75;
const REMOTE_REUSE_READY_TIMEOUT_MS = 2_000;
const REMOTE_FIND_READY_TIMEOUT_MS = 5_000;
const SSH_HTTP_BRIDGE_TIMEOUT_MS = 15_000;
const MAX_TUNNEL_CAPTURED_STDERR_BYTES = 16_384;

export interface RemoteThreadlinesRunnerOptions {
  readonly packageSpec?: string;
  readonly nodeScriptPath?: string | null;
  readonly nodeEngineRange?: string | null;
}

export interface SshEnvironmentManagerOptions {
  readonly resolveCliPackageSpec?: () => string;
  readonly resolveCliRunner?: Effect.Effect<RemoteThreadlinesRunnerOptions>;
}

interface SshTunnelEntry {
  readonly key: string;
  readonly target: DesktopSshEnvironmentTarget;
  readonly remotePort: number;
  readonly remoteServerKind: "external" | "managed" | null;
  readonly localPort: number;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly process: ChildProcessSpawner.ChildProcessHandle;
  readonly scope: Scope.Closeable;
  /** How often a caller found it working, so a slower check doesn't close it. */
  readyChecks: number;
}

type SshEnvironmentEffectContext =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | NetService.NetService
  | SshPasswordPrompt;

type SshEnvironmentEffectError =
  | SshCommandError
  | SshInvalidTargetError
  | SshLaunchError
  | SshPairingError
  | SshReadinessError
  | SshServerStoppedError
  | SshPasswordPromptError
  | NetService.NetError;

function makeSshTunnelCancelledError(target: DesktopSshEnvironmentTarget): SshCommandError {
  return new SshCommandError({
    command: [SSH_COMMAND],
    exitCode: null,
    stderr: "",
    message: `SSH environment connection was cancelled for ${target.alias || target.hostname}.`,
  });
}

function sshTargetLogFields(target: DesktopSshEnvironmentTarget) {
  return {
    alias: target.alias,
    hostname: target.hostname,
    username: target.username,
    port: target.port,
  };
}

function sshRunnerLogFields(runner: RemoteThreadlinesRunnerOptions | undefined) {
  if (runner?.nodeScriptPath?.trim()) {
    return { runner: "node-script", nodeScriptPath: runner.nodeScriptPath.trim() };
  }
  if (runner?.packageSpec?.trim()) {
    return { runner: "package", packageSpec: runner.packageSpec.trim() };
  }
  return { runner: "default" };
}

interface SshAuthOperationInput<T> {
  readonly key: string;
  readonly target: DesktopSshEnvironmentTarget;
  readonly operation: (
    authOptions: SshAuthOptions,
  ) => Effect.Effect<T, SshEnvironmentEffectError, SshEnvironmentEffectContext>;
}

interface SshAuthAttemptInput<T> extends SshAuthOperationInput<T> {
  readonly promptCount: number;
  readonly authSecret: string | null;
}

export interface SshEnvironmentManagerShape {
  readonly ensureEnvironment: (
    target: DesktopSshEnvironmentTarget,
    options?: { readonly issuePairingToken?: boolean },
  ) => Effect.Effect<
    DesktopSshEnvironmentBootstrap,
    SshEnvironmentEffectError,
    SshEnvironmentEffectContext
  >;
  /**
   * Opens the tunnel again to a Threadlines that is already running there, for
   * an app that lost its connection. It never asks for a password, and it
   * starts, stops and replaces nothing on that computer.
   */
  readonly resumeEnvironment: (
    target: DesktopSshEnvironmentTarget,
  ) => Effect.Effect<
    DesktopSshResumeResult,
    never,
    Exclude<SshEnvironmentEffectContext, SshPasswordPrompt>
  >;
  readonly disconnectEnvironment: (
    target: DesktopSshEnvironmentTarget,
  ) => Effect.Effect<void, SshEnvironmentEffectError, SshEnvironmentEffectContext>;
}

/** ssh exits with this when it could not connect, and with the remote command's own code otherwise. */
const SSH_CONNECTION_FAILED_EXIT_CODE = 255;

/** What a failed resume means for the app: try again later, or leave it to the user. */
export function classifySshResumeFailure(
  error: SshEnvironmentEffectError,
): Exclude<DesktopSshResumeResult, { readonly status: "ready" }> {
  const { message } = error;
  if (isSshAuthFailure(error) || error._tag === "SshPasswordPromptError") {
    return { status: "sign-in-needed", message };
  }
  switch (error._tag) {
    case "SshServerStoppedError":
      return { status: "server-stopped", message };
    case "SshCommandError": {
      const answered =
        (error.exitCode !== null && error.exitCode !== SSH_CONNECTION_FAILED_EXIT_CODE) ||
        message.includes("Host key verification failed");
      return { status: answered ? "failed" : "unreachable", message };
    }
    case "SshInvalidTargetError":
    case "SshLaunchError":
      return { status: "failed", message };
    default:
      return { status: "unreachable", message };
  }
}

const RemoteLaunchResult = Schema.Struct({
  remotePort: Schema.optionalKey(Schema.Number),
  serverKind: Schema.optional(Schema.Literals(["external", "managed"])),
  /** The server runs, but its database upgrade outlasted the wait. */
  upgrading: Schema.optionalKey(Schema.Boolean),
});

const RemoteFindResult = Schema.Struct({
  server: Schema.Literals(["running", "stopped", "busy"]),
  remotePort: Schema.optionalKey(Schema.Int),
});

const RemotePairingResult = Schema.Struct({
  credential: Schema.String,
});

const RemoteHttpError = Schema.Struct({
  error: Schema.optional(Schema.String),
});

const decodeRemoteLaunchResult = Schema.decodeEffect(fromLenientJson(RemoteLaunchResult));
const decodeRemoteFindResult = Schema.decodeEffect(fromLenientJson(RemoteFindResult));
const decodeRemotePairingResult = Schema.decodeEffect(fromLenientJson(RemotePairingResult));
const decodeRemoteHttpError = Schema.decodeEffect(Schema.fromJsonString(RemoteHttpError));

const decodeRemoteJsonOutput = <A, E>(
  stdout: string,
  decode: (input: string) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  decode(stdout).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const jsonObject = extractJsonObject(stdout);
        if (jsonObject === stdout.trim()) {
          return yield* Effect.fail(error);
        }
        const exit = yield* Effect.exit(decode(jsonObject));
        if (Exit.isSuccess(exit)) {
          return exit.value;
        }
        return yield* Effect.fail(error);
      }),
    ),
  );

const decodeRemoteLaunchOutput = (stdout: string) =>
  decodeRemoteJsonOutput(stdout, decodeRemoteLaunchResult);

const decodeRemoteFindOutput = (stdout: string) =>
  decodeRemoteJsonOutput(stdout, decodeRemoteFindResult);

const decodeRemotePairingOutput = (stdout: string) =>
  decodeRemoteJsonOutput(stdout, decodeRemotePairingResult);

const remoteNodeEngineCheckMain = function remoteNodeEngineCheckMain() {
  const range = process.argv[2] || "";
  const rawVersion =
    process.versions && process.versions.node ? process.versions.node : process.version;

  if (!satisfiesSemverRange(rawVersion, range)) {
    process.stderr.write(
      "Remote node " + rawVersion + " does not satisfy required range " + range + ".\n",
    );
    process.exit(1);
  }
};

function buildRemoteNodeEngineCheckScript(): string {
  return `${satisfiesSemverRange.toString()}
(${remoteNodeEngineCheckMain.toString()})();`;
}

export function normalizeSshErrorMessage(stderr: string, fallbackMessage: string): string {
  const cleaned = stderr.trim();
  return cleaned.length > 0 ? cleaned : fallbackMessage;
}

function stripTrailingNewlines(value: string): string {
  return value.replace(/\n+$/u, "");
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function applyScriptPlaceholders(
  template: string,
  replacements: Readonly<Record<string, string>>,
): string {
  let result = template;
  for (const [token, value] of Object.entries(replacements)) {
    result = result.replaceAll(`@@${token}@@`, value);
  }
  return result;
}

export function describeReadinessCause(cause: unknown): unknown {
  if (cause instanceof SshReadinessError) {
    return {
      _tag: cause._tag,
      message: cause.message,
      ...(cause.cause === undefined ? {} : { cause: describeReadinessCause(cause.cause) }),
    };
  }
  if (cause instanceof Error) {
    return {
      name: cause.name,
      message: cause.message,
      ...(cause.cause === undefined ? {} : { cause: describeReadinessCause(cause.cause) }),
    };
  }
  if (typeof cause !== "object" || cause === null) {
    return cause;
  }

  const record = cause as Readonly<Record<string, unknown>>;
  return {
    ...(typeof record._tag === "string" ? { _tag: record._tag } : {}),
    ...(typeof record.message === "string" ? { message: record.message } : {}),
    ...(record.reason === undefined ? {} : { reason: describeReadinessCause(record.reason) }),
    ...(record.cause === undefined ? {} : { cause: describeReadinessCause(record.cause) }),
  };
}

export const REMOTE_PICK_PORT_SCRIPT = `const fs = require("node:fs");
const net = require("node:net");
const filePath = process.argv[2] ?? "";
const defaultPort = Number.parseInt(process.argv[3] ?? "", 10);
const scanWindow = Number.parseInt(process.argv[4] ?? "", 10);
const raw = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8").trim() : "";
const preferred = Number.parseInt(raw, 10);
const start = Number.isInteger(preferred) ? preferred : defaultPort;
const end = start + scanWindow;

function tryPort(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close((error) => resolve(error ? false : port));
    });
  });
}

(async () => {
  for (let port = start; port < end; port += 1) {
    const available = await tryPort(port);
    if (available) {
      process.stdout.write(String(port));
      return;
    }
  }
  process.exit(1);
})().catch(() => process.exit(1));
`;

/**
 * Waits for a server to answer. Given the server's pid and log as well, it
 * stops waiting once that process is gone, and it doesn't count the time the
 * log says a database upgrade takes: SQLite blocks the server until it ends,
 * and stopping it halfway throws the current step away.
 */
export const REMOTE_WAIT_READY_SCRIPT = `const fs = require("node:fs");
const http = require("node:http");
const port = Number.parseInt(process.argv[2] ?? "", 10);
const timeoutMs = Number.parseInt(process.argv[3] ?? "", 10);
const probeTimeoutMs = Number.parseInt(process.argv[4] ?? "", 10);
const serverPid = Number.parseInt(process.argv[5] ?? "", 10);
const logPath = process.argv[6] ?? "";
if (!Number.isInteger(port) || !Number.isInteger(timeoutMs) || !Number.isInteger(probeTimeoutMs)) {
  process.exit(1);
}
let deadline = Date.now() + timeoutMs;
const upgradeDeadline = Date.now() + @@THREADLINES_UPGRADE_WAIT_MS@@;

function serverIsGone() {
  if (!Number.isInteger(serverPid)) return false;
  try {
    process.kill(serverPid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

function databaseIsUpgrading() {
  if (logPath === "") return false;
  let log = "";
  try {
    const file = fs.openSync(logPath, "r");
    try {
      const size = fs.fstatSync(file).size;
      const tail = Buffer.alloc(Math.min(size, 65536));
      fs.readSync(file, tail, 0, tail.length, size - tail.length);
      log = tail.toString("utf8");
    } finally {
      fs.closeSync(file);
    }
  } catch {
    return false;
  }
  const started = log.lastIndexOf("@@THREADLINES_MIGRATION_RUNNING@@");
  return (
    started > log.lastIndexOf("@@THREADLINES_MIGRATIONS_COMPLETE@@") &&
    started > log.lastIndexOf("@@THREADLINES_LAUNCH_LOG_MARK@@")
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probe() {
  return new Promise((resolve) => {
    const request = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/",
        timeout: probeTimeoutMs,
      },
      (response) => {
        response.resume();
        response.once("end", () => {
          resolve(response.statusCode >= 200 && response.statusCode < 300);
        });
      },
    );
    request.once("timeout", () => {
      request.destroy();
      resolve(false);
    });
    request.once("error", () => resolve(false));
  });
}

(async () => {
  for (;;) {
    if (await probe()) {
      process.exit(0);
    }
    if (serverIsGone()) {
      process.exit(1);
    }
    const now = Date.now();
    if (databaseIsUpgrading()) {
      if (now >= upgradeDeadline) {
        process.exit(@@THREADLINES_STILL_UPGRADING_EXIT_CODE@@);
      }
      // It still has to start once the upgrade is done.
      deadline = now + @@THREADLINES_READY_TIMEOUT_MS@@;
    } else if (now >= deadline) {
      process.exit(1);
    }
    await sleep(100);
  }
})().catch(() => process.exit(1));
`;

export const REMOTE_NODE_ENV_SCRIPT = `prepend_path_if_dir() {
  if [ -d "$1" ]; then
    case ":$PATH:" in
      *":$1:"*) ;;
      *) PATH="$1:$PATH" ;;
    esac
  fi
}

remote_node_satisfies_engine() {
  THREADLINES_NODE_ENGINE_RANGE=@@THREADLINES_NODE_ENGINE_RANGE@@
  if [ -z "$THREADLINES_NODE_ENGINE_RANGE" ]; then
    return 0
  fi
  node - "$THREADLINES_NODE_ENGINE_RANGE" <<'NODE'
@@THREADLINES_NODE_ENGINE_CHECK_SCRIPT@@
NODE
}

has_compatible_node() {
  command -v node >/dev/null 2>&1 && remote_node_satisfies_engine >/dev/null 2>&1
}

ensure_remote_node_path() {
  if has_compatible_node; then
    return 0
  fi

  prepend_path_if_dir "$HOME/.local/bin"
  prepend_path_if_dir "$HOME/bin"
  prepend_path_if_dir "/opt/homebrew/bin"
  prepend_path_if_dir "/usr/local/bin"
  prepend_path_if_dir "/usr/bin"
  prepend_path_if_dir "/bin"

  if [ -z "\${VOLTA_HOME:-}" ]; then
    VOLTA_HOME="$HOME/.volta"
  fi
  export VOLTA_HOME
  prepend_path_if_dir "$VOLTA_HOME/bin"

  prepend_path_if_dir "$HOME/.asdf/shims"
  prepend_path_if_dir "$HOME/.asdf/bin"
  if ! has_compatible_node && [ ! -x "$HOME/.asdf/shims/node" ] && [ -s "$HOME/.asdf/asdf.sh" ]; then
    # shellcheck disable=SC1090
    . "$HOME/.asdf/asdf.sh"
  fi

  prepend_path_if_dir "$HOME/.local/share/mise/shims"
  prepend_path_if_dir "$HOME/.mise/shims"
  if ! has_compatible_node && command -v mise >/dev/null 2>&1; then
    eval "$(mise activate sh)" >/dev/null 2>&1 || true
  fi

  if [ -z "\${FNM_DIR:-}" ]; then
    FNM_DIR="$HOME/.local/share/fnm"
  fi
  export FNM_DIR
  prepend_path_if_dir "$FNM_DIR"
  prepend_path_if_dir "$HOME/.fnm"
  if ! has_compatible_node && command -v fnm >/dev/null 2>&1; then
    eval "$(fnm env --use-on-cd --shell sh)" >/dev/null 2>&1 || eval "$(fnm env --shell sh)" >/dev/null 2>&1 || true
  fi

  prepend_path_if_dir "$HOME/.nodenv/bin"
  prepend_path_if_dir "$HOME/.nodenv/shims"
  if ! has_compatible_node && command -v nodenv >/dev/null 2>&1; then
    eval "$(nodenv init -)" >/dev/null 2>&1 || true
  fi

  if [ -z "\${NVM_DIR:-}" ]; then
    NVM_DIR="$HOME/.nvm"
  fi
  export NVM_DIR

  if ! has_compatible_node && [ -s "$NVM_DIR/nvm.sh" ]; then
    # shellcheck disable=SC1090
    . "$NVM_DIR/nvm.sh"
    if ! has_compatible_node && command -v nvm >/dev/null 2>&1; then
      nvm use --silent default >/dev/null 2>&1 || nvm use --silent node >/dev/null 2>&1 || nvm use --silent --lts >/dev/null 2>&1 || true
    fi
  fi

  if ! has_compatible_node && [ -d "$NVM_DIR/versions/node" ]; then
    for THREADLINES_NODE_BIN in "$NVM_DIR"/versions/node/*/bin; do
      if [ -x "$THREADLINES_NODE_BIN/node" ]; then
        PATH="$THREADLINES_NODE_BIN:$PATH"
        export PATH
        if has_compatible_node; then
          break
        fi
      fi
    done
  fi

  command -v node >/dev/null 2>&1 && remote_node_satisfies_engine
}
`;

export const REMOTE_RUNNER_SCRIPT = `#!/bin/sh
set -eu
@@THREADLINES_NODE_ENV_SCRIPT@@
ensure_remote_node_path || true
THREADLINES_NODE_SCRIPT_PATH=@@THREADLINES_NODE_SCRIPT_PATH@@
if [ -n "$THREADLINES_NODE_SCRIPT_PATH" ]; then
  if ! command -v node >/dev/null 2>&1; then
    printf 'Remote host is missing node on PATH. Install Node or configure a supported version manager for non-interactive shells.\\n' >&2
    exit 1
  fi
  exec node "$THREADLINES_NODE_SCRIPT_PATH" "$@"
fi
if command -v threadlines >/dev/null 2>&1; then
  exec threadlines "$@"
fi
if command -v npx >/dev/null 2>&1; then
  exec npx --yes @@THREADLINES_PACKAGE_SPEC@@ "$@"
fi
if command -v npm >/dev/null 2>&1; then
  exec npm exec --yes @@THREADLINES_PACKAGE_SPEC@@ -- "$@"
fi
printf 'Remote host is missing the Threadlines CLI and could not install @@THREADLINES_PACKAGE_SPEC@@ because node/npm/npx are unavailable on PATH. Install Node or configure a supported version manager for non-interactive shells.\\n' >&2
exit 1
`;

/** Prints the pid and port of the server running from the default data folder, if one is. */
const REMOTE_RUNTIME_PORT_SCRIPT = `const fs = require("node:fs");
const runtimePath = process.argv[2] ?? "";
try {
    const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
    const pid = Number(runtime.pid);
    const port = Number(runtime.port);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port)) {
      process.exit(1);
    }
  const origin = new URL(String(runtime.origin ?? ""));
  if (origin.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(origin.hostname)) {
    process.exit(1);
  }
  process.kill(pid, 0);
  process.stdout.write(\`\${pid} \${port}\`);
} catch {
  process.exit(1);
}
`;

export const REMOTE_LAUNCH_SCRIPT = `set -eu
@@THREADLINES_NODE_ENV_SCRIPT@@
STATE_KEY="$1"
STATE_DIR="$HOME/.threadlines/ssh-launch/$STATE_KEY"
DEFAULT_SERVER_HOME="$HOME/.threadlines"
DEFAULT_RUNTIME_FILE="$DEFAULT_SERVER_HOME/userdata/server-runtime.json"
PORT_FILE="$STATE_DIR/port"
PID_FILE="$STATE_DIR/pid"
MANAGED_FILE="$STATE_DIR/managed"
# There from a launch until the server first answers.
STARTING_FILE="$STATE_DIR/starting"
LOG_FILE="$STATE_DIR/server.log"
RUNNER_FILE="$STATE_DIR/run-threadlines.sh"
RUNNER_NEXT="$STATE_DIR/run-threadlines.next.$$"
mkdir -p "$STATE_DIR"
cleanup_runner_next() {
  rm -f "$RUNNER_NEXT"
}
trap cleanup_runner_next EXIT
cat >"$RUNNER_NEXT" <<'SH'
@@THREADLINES_RUNNER_SCRIPT@@
SH
RUNNER_CHANGED=0
if [ ! -f "$RUNNER_FILE" ] || ! cmp -s "$RUNNER_NEXT" "$RUNNER_FILE"; then
  RUNNER_CHANGED=1
fi
mv "$RUNNER_NEXT" "$RUNNER_FILE"
chmod 700 "$RUNNER_FILE"
if ! ensure_remote_node_path; then
  printf 'Remote host is missing node on PATH. Install Node or configure a supported version manager for non-interactive shells.\\n' >&2
  exit 1
fi
pick_port() {
  node - "$PORT_FILE" "@@THREADLINES_DEFAULT_REMOTE_PORT@@" "@@THREADLINES_REMOTE_PORT_SCAN_WINDOW@@" <<'NODE'
@@THREADLINES_PICK_PORT_SCRIPT@@
NODE
}
wait_ready() {
  node - "$REMOTE_PORT" "$1" "@@THREADLINES_READY_PROBE_TIMEOUT_MS@@" "\${2:-}" "\${3:-}" <<'NODE'
@@THREADLINES_WAIT_READY_SCRIPT@@
NODE
}
wait_for_pid_exit() {
  PID_TO_WAIT="$1"
  WAIT_COUNT=0
  while kill -0 "$PID_TO_WAIT" 2>/dev/null && [ "$WAIT_COUNT" -lt 20 ]; do
    WAIT_COUNT=$((WAIT_COUNT + 1))
    sleep 0.1
  done
}
# Waits for a server this script started, now or in an earlier connect, and
# stops it if it fails to start. One that is still upgrading its database keeps
# running, and its files stay for the next connect to find it.
wait_for_start() {
  WAIT_STATUS=0
  wait_ready "@@THREADLINES_READY_TIMEOUT_MS@@" "$REMOTE_PID" "$LOG_FILE" || WAIT_STATUS=$?
  if [ "$WAIT_STATUS" -eq 0 ]; then
    rm -f "$STARTING_FILE"
    return 0
  fi
  if [ "$WAIT_STATUS" -eq @@THREADLINES_STILL_UPGRADING_EXIT_CODE@@ ]; then
    printf '{"upgrading":true}\\n'
    exit 0
  fi
  printf 'Remote Threadlines server did not become ready on 127.0.0.1:%s.\\n' "$REMOTE_PORT" >&2
  tail -n 80 "$LOG_FILE" >&2 2>/dev/null || true
  kill "$REMOTE_PID" 2>/dev/null || true
  wait_for_pid_exit "$REMOTE_PID"
  # Another connect may have replaced this server, and these are its files then.
  if [ "$(cat "$PID_FILE" 2>/dev/null || true)" = "$REMOTE_PID" ]; then
    rm -f "$PID_FILE" "$PORT_FILE" "$MANAGED_FILE" "$STARTING_FILE"
  fi
  exit 1
}
resolve_default_runtime_port() {
  node - "$DEFAULT_RUNTIME_FILE" <<'NODE'
@@THREADLINES_RUNTIME_PORT_SCRIPT@@
NODE
}
REMOTE_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
REMOTE_PORT="$(cat "$PORT_FILE" 2>/dev/null || true)"
REMOTE_MANAGED="$(cat "$MANAGED_FILE" 2>/dev/null || true)"
DEFAULT_RUNTIME_INFO="$(resolve_default_runtime_port 2>/dev/null || true)"
DEFAULT_RUNTIME_PID=""
DEFAULT_REMOTE_PORT=""
if [ -n "$DEFAULT_RUNTIME_INFO" ]; then
  DEFAULT_RUNTIME_PID="\${DEFAULT_RUNTIME_INFO%% *}"
  DEFAULT_REMOTE_PORT="\${DEFAULT_RUNTIME_INFO#* }"
fi
IS_OWN_MANAGED=0
if [ "$REMOTE_MANAGED" = "managed" ] && [ -n "$REMOTE_PID" ] && kill -0 "$REMOTE_PID" 2>/dev/null; then
  if [ "$DEFAULT_RUNTIME_PID" = "$REMOTE_PID" ] || [ "$DEFAULT_REMOTE_PORT" = "$REMOTE_PORT" ]; then
    IS_OWN_MANAGED=1
  fi
fi
if [ -n "$DEFAULT_REMOTE_PORT" ] && [ "$IS_OWN_MANAGED" -eq 0 ]; then
  REMOTE_PORT="$DEFAULT_REMOTE_PORT"
  if wait_ready "@@THREADLINES_REUSE_READY_TIMEOUT_MS@@"; then
    if [ "$REMOTE_MANAGED" = "managed" ]; then
      PID_TO_STOP="\${REMOTE_PID:-$DEFAULT_RUNTIME_PID}"
      if [ -n "$PID_TO_STOP" ] && [ "$PID_TO_STOP" != "$DEFAULT_RUNTIME_PID" ] && kill -0 "$PID_TO_STOP" 2>/dev/null; then
        kill "$PID_TO_STOP" 2>/dev/null || true
        wait_for_pid_exit "$PID_TO_STOP"
      fi
      REMOTE_PID=""
      REMOTE_PORT="$DEFAULT_REMOTE_PORT"
      REMOTE_MANAGED="external"
      rm -f "$PID_FILE"
      printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
      printf 'external\\n' >"$MANAGED_FILE"
    else
      printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
      printf 'external\\n' >"$MANAGED_FILE"
      REMOTE_PID=""
      REMOTE_MANAGED="external"
    fi
  else
    REMOTE_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
    REMOTE_PORT="$(cat "$PORT_FILE" 2>/dev/null || true)"
    REMOTE_MANAGED="$(cat "$MANAGED_FILE" 2>/dev/null || true)"
  fi
fi
if [ "$REMOTE_MANAGED" = "external" ]; then
  if [ -z "$REMOTE_PORT" ] || ! wait_ready "@@THREADLINES_REUSE_READY_TIMEOUT_MS@@"; then
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  fi
elif [ -n "$REMOTE_PID" ] && [ -n "$REMOTE_PORT" ] && kill -0 "$REMOTE_PID" 2>/dev/null; then
  if [ "$RUNNER_CHANGED" -eq 1 ]; then
    kill "$REMOTE_PID" 2>/dev/null || true
    wait_for_pid_exit "$REMOTE_PID"
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  elif [ -f "$STARTING_FILE" ]; then
    wait_for_start
  elif ! wait_ready "@@THREADLINES_REUSE_READY_TIMEOUT_MS@@"; then
    kill "$REMOTE_PID" 2>/dev/null || true
    wait_for_pid_exit "$REMOTE_PID"
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  fi
else
  REMOTE_PID=""
  REMOTE_PORT=""
  REMOTE_MANAGED=""
fi
if [ -z "$REMOTE_PORT" ]; then
  REMOTE_PORT="$(pick_port)" || true
  if [ -z "$REMOTE_PORT" ]; then
    printf 'Failed to find an available port on the remote host. Ensure node is available on PATH.\\n' >&2
    exit 1
  fi
  # The wait learns of a database upgrade from the log, so the log can't be quieter.
  case "\${THREADLINES_LOG_LEVEL:-}" in
    Warn | Error | Fatal | None) export THREADLINES_LOG_LEVEL=Info ;;
  esac
  printf '%s\\n' "@@THREADLINES_LAUNCH_LOG_MARK@@" >>"$LOG_FILE"
  : >"$STARTING_FILE"
  nohup env THREADLINES_NO_BROWSER=1 "$RUNNER_FILE" serve --host 127.0.0.1 --port "$REMOTE_PORT" --base-dir "$DEFAULT_SERVER_HOME" >>"$LOG_FILE" 2>&1 < /dev/null &
  REMOTE_PID="$!"
  printf '%s\\n' "$REMOTE_PID" >"$PID_FILE"
  printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
  printf 'managed\\n' >"$MANAGED_FILE"
  wait_for_start
fi
printf '{"remotePort":%s,"serverKind":"%s"}\\n' "$REMOTE_PORT" "\${REMOTE_MANAGED:-managed}"
`;

/**
 * Finds the Threadlines server already running there. It only looks: unlike
 * the launch script it starts, stops and replaces nothing, so an app may run it
 * unasked. "busy" is a server process that did not answer in time.
 */
export const REMOTE_FIND_SCRIPT = `set -eu
@@THREADLINES_NODE_ENV_SCRIPT@@
STATE_DIR="$HOME/.threadlines/ssh-launch/$1"
DEFAULT_RUNTIME_FILE="$HOME/.threadlines/userdata/server-runtime.json"
if ! ensure_remote_node_path; then
  printf 'Remote host is missing node on PATH. Install Node or configure a supported version manager for non-interactive shells.\\n' >&2
  exit 1
fi
REMOTE_PORT="$(node - "$DEFAULT_RUNTIME_FILE" 2>/dev/null <<'NODE' || true
@@THREADLINES_RUNTIME_PORT_SCRIPT@@
NODE
)"
REMOTE_PORT="\${REMOTE_PORT#* }"
if [ -z "$REMOTE_PORT" ]; then
  REMOTE_PID="$(cat "$STATE_DIR/pid" 2>/dev/null || true)"
  if [ -n "$REMOTE_PID" ] && kill -0 "$REMOTE_PID" 2>/dev/null; then
    REMOTE_PORT="$(cat "$STATE_DIR/port" 2>/dev/null || true)"
  fi
fi
if [ -z "$REMOTE_PORT" ]; then
  printf '{"server":"stopped"}\\n'
elif node - "$REMOTE_PORT" "@@THREADLINES_FIND_READY_TIMEOUT_MS@@" "@@THREADLINES_READY_PROBE_TIMEOUT_MS@@" <<'NODE'
@@THREADLINES_WAIT_READY_SCRIPT@@
NODE
then
  printf '{"server":"running","remotePort":%s}\\n' "$REMOTE_PORT"
else
  printf '{"server":"busy"}\\n'
fi
`;

export const REMOTE_PAIRING_SCRIPT = `set -eu
STATE_DIR="$HOME/.threadlines/ssh-launch/@@THREADLINES_STATE_KEY@@"
DEFAULT_SERVER_HOME="$HOME/.threadlines"
RUNNER_FILE="$STATE_DIR/run-threadlines.sh"
mkdir -p "$STATE_DIR"
cat >"$RUNNER_FILE" <<'SH'
@@THREADLINES_RUNNER_SCRIPT@@
SH
chmod 700 "$RUNNER_FILE"
PAIRING_BASE_DIR="$DEFAULT_SERVER_HOME"
"$RUNNER_FILE" auth pairing create --base-dir "$PAIRING_BASE_DIR" --json
`;

export const REMOTE_STOP_SCRIPT = `set -eu
STATE_DIR="$HOME/.threadlines/ssh-launch/@@THREADLINES_STATE_KEY@@"
PID_FILE="$STATE_DIR/pid"
PORT_FILE="$STATE_DIR/port"
MANAGED_FILE="$STATE_DIR/managed"
REMOTE_MANAGED="$(cat "$MANAGED_FILE" 2>/dev/null || true)"
REMOTE_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
if [ "$REMOTE_MANAGED" != "external" ] && [ -n "$REMOTE_PID" ] && kill -0 "$REMOTE_PID" 2>/dev/null; then
  kill "$REMOTE_PID" 2>/dev/null || true
  WAIT_COUNT=0
  while kill -0 "$REMOTE_PID" 2>/dev/null && [ "$WAIT_COUNT" -lt 20 ]; do
    WAIT_COUNT=$((WAIT_COUNT + 1))
    sleep 0.1
  done
fi
rm -f "$PID_FILE" "$PORT_FILE" "$MANAGED_FILE"
printf '{"stopped":true}\\n'
`;

const REMOTE_LOG_TAIL_SCRIPT = `set -eu
STATE_DIR="$HOME/.threadlines/ssh-launch/@@THREADLINES_STATE_KEY@@"
LOG_FILE="$STATE_DIR/server.log"
if [ -f "$LOG_FILE" ]; then
  tail -n 80 "$LOG_FILE" 2>/dev/null || true
fi
`;

export function buildRemoteThreadlinesRunnerScript(input?: RemoteThreadlinesRunnerOptions): string {
  const packageSpec = shellSingleQuote(input?.packageSpec?.trim() || "@threadlines/server@latest");
  const nodeScriptPath = input?.nodeScriptPath?.trim() || "";
  return stripTrailingNewlines(
    applyScriptPlaceholders(REMOTE_RUNNER_SCRIPT, {
      THREADLINES_PACKAGE_SPEC: packageSpec,
      THREADLINES_NODE_SCRIPT_PATH: shellSingleQuote(nodeScriptPath),
      THREADLINES_NODE_ENV_SCRIPT: buildRemoteNodeEnvScript(input),
    }),
  );
}

function buildRemoteNodeEnvScript(input?: RemoteThreadlinesRunnerOptions): string {
  return stripTrailingNewlines(
    applyScriptPlaceholders(REMOTE_NODE_ENV_SCRIPT, {
      THREADLINES_NODE_ENGINE_RANGE: shellSingleQuote(input?.nodeEngineRange?.trim() || ""),
      THREADLINES_NODE_ENGINE_CHECK_SCRIPT: stripTrailingNewlines(
        buildRemoteNodeEngineCheckScript(),
      ),
    }),
  );
}

export interface RemoteLaunchWaits {
  readonly readyTimeoutMs: number;
  readonly upgradeWaitMs: number;
}

const DEFAULT_REMOTE_LAUNCH_WAITS: RemoteLaunchWaits = {
  readyTimeoutMs: REMOTE_READY_TIMEOUT_MS,
  upgradeWaitMs: REMOTE_UPGRADE_WAIT_MS,
};

function buildRemoteWaitReadyScript(waits = DEFAULT_REMOTE_LAUNCH_WAITS): string {
  return stripTrailingNewlines(
    applyScriptPlaceholders(REMOTE_WAIT_READY_SCRIPT, {
      THREADLINES_MIGRATION_RUNNING: MIGRATION_RUNNING_LOG_PREFIX,
      THREADLINES_MIGRATIONS_COMPLETE: MIGRATIONS_COMPLETE_LOG_PREFIX,
      THREADLINES_LAUNCH_LOG_MARK: REMOTE_LAUNCH_LOG_MARK,
      THREADLINES_UPGRADE_WAIT_MS: String(waits.upgradeWaitMs),
      THREADLINES_READY_TIMEOUT_MS: String(waits.readyTimeoutMs),
      THREADLINES_STILL_UPGRADING_EXIT_CODE: String(REMOTE_STILL_UPGRADING_EXIT_CODE),
    }),
  );
}

/** `waits` lets tests run the script without its real, minutes-long waits. */
export function buildRemoteLaunchScript(
  input?: RemoteThreadlinesRunnerOptions,
  waits = DEFAULT_REMOTE_LAUNCH_WAITS,
): string {
  return applyScriptPlaceholders(REMOTE_LAUNCH_SCRIPT, {
    THREADLINES_NODE_ENV_SCRIPT: buildRemoteNodeEnvScript(input),
    THREADLINES_RUNNER_SCRIPT: stripTrailingNewlines(buildRemoteThreadlinesRunnerScript(input)),
    THREADLINES_PICK_PORT_SCRIPT: stripTrailingNewlines(REMOTE_PICK_PORT_SCRIPT),
    THREADLINES_WAIT_READY_SCRIPT: buildRemoteWaitReadyScript(waits),
    THREADLINES_RUNTIME_PORT_SCRIPT: stripTrailingNewlines(REMOTE_RUNTIME_PORT_SCRIPT),
    THREADLINES_DEFAULT_REMOTE_PORT: String(DEFAULT_REMOTE_PORT),
    THREADLINES_REMOTE_PORT_SCAN_WINDOW: String(REMOTE_PORT_SCAN_WINDOW),
    THREADLINES_LAUNCH_LOG_MARK: REMOTE_LAUNCH_LOG_MARK,
    THREADLINES_STILL_UPGRADING_EXIT_CODE: String(REMOTE_STILL_UPGRADING_EXIT_CODE),
    THREADLINES_READY_TIMEOUT_MS: String(waits.readyTimeoutMs),
    THREADLINES_REUSE_READY_TIMEOUT_MS: String(REMOTE_REUSE_READY_TIMEOUT_MS),
    THREADLINES_READY_PROBE_TIMEOUT_MS: String(SSH_READY_PROBE_TIMEOUT_MS),
  });
}

export function buildRemoteFindScript(input?: RemoteThreadlinesRunnerOptions): string {
  return applyScriptPlaceholders(REMOTE_FIND_SCRIPT, {
    THREADLINES_NODE_ENV_SCRIPT: buildRemoteNodeEnvScript(input),
    THREADLINES_RUNTIME_PORT_SCRIPT: stripTrailingNewlines(REMOTE_RUNTIME_PORT_SCRIPT),
    THREADLINES_WAIT_READY_SCRIPT: buildRemoteWaitReadyScript(),
    THREADLINES_FIND_READY_TIMEOUT_MS: String(REMOTE_FIND_READY_TIMEOUT_MS),
    THREADLINES_READY_PROBE_TIMEOUT_MS: String(SSH_READY_PROBE_TIMEOUT_MS),
  });
}

export function buildRemotePairingScript(
  target: DesktopSshEnvironmentTarget,
  input?: RemoteThreadlinesRunnerOptions,
): string {
  return applyScriptPlaceholders(REMOTE_PAIRING_SCRIPT, {
    THREADLINES_STATE_KEY: remoteStateKey(target),
    THREADLINES_RUNNER_SCRIPT: stripTrailingNewlines(buildRemoteThreadlinesRunnerScript(input)),
  });
}

export function buildRemoteStopScript(target: DesktopSshEnvironmentTarget): string {
  return applyScriptPlaceholders(REMOTE_STOP_SCRIPT, {
    THREADLINES_STATE_KEY: remoteStateKey(target),
  });
}

function buildRemoteLogTailScript(target: DesktopSshEnvironmentTarget): string {
  return applyScriptPlaceholders(REMOTE_LOG_TAIL_SCRIPT, {
    THREADLINES_STATE_KEY: remoteStateKey(target),
  });
}

export const launchOrReuseRemoteServer = Effect.fn("ssh/tunnel.launchOrReuseRemoteServer")(
  function* (
    target: DesktopSshEnvironmentTarget,
    input?: SshAuthOptions,
    runner?: RemoteThreadlinesRunnerOptions,
  ): Effect.fn.Return<
    { readonly remotePort: number; readonly remoteServerKind: "external" | "managed" | null },
    SshCommandError | SshInvalidTargetError | SshLaunchError | SshReadinessError,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  > {
    yield* Effect.logInfo("ssh.remoteServer.launch.start", {
      ...sshTargetLogFields(target),
      ...sshRunnerLogFields(runner),
      stateKey: remoteStateKey(target),
    });
    const result = yield* runSshCommand(target, {
      // The wait can be long, so notice a dropped connection before it ends.
      preHostArgs: ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"],
      remoteCommandArgs: ["sh", "-s", "--", remoteStateKey(target)],
      stdin: buildRemoteLaunchScript(runner),
      timeoutMs: REMOTE_LAUNCH_COMMAND_TIMEOUT_MS,
      ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
      ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
      ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
    });
    if (!getLastNonEmptyOutputLine(result.stdout)) {
      return yield* new SshLaunchError({
        message: "SSH launch did not return a remote port.",
        stdout: result.stdout,
      });
    }
    const parsed = yield* decodeRemoteLaunchOutput(result.stdout).pipe(
      Effect.mapError(
        (cause) =>
          new SshLaunchError({
            message: "SSH launch returned unparseable output.",
            stdout: result.stdout,
            cause,
          }),
      ),
    );
    if (parsed.upgrading) {
      yield* Effect.logInfo("ssh.remoteServer.launch.upgrading", {
        ...sshTargetLogFields(target),
        stateKey: remoteStateKey(target),
      });
      return yield* new SshReadinessError({
        message: `Threadlines on ${target.alias || target.hostname} is still upgrading its database. The upgrade keeps running there. Try connecting again in a few minutes.`,
      });
    }
    if (parsed.remotePort === undefined || !Number.isInteger(parsed.remotePort)) {
      return yield* new SshLaunchError({
        message: `SSH launch returned an invalid remote port: ${String(parsed.remotePort)}.`,
        stdout: result.stdout,
      });
    }
    yield* Effect.logInfo("ssh.remoteServer.launch.ready", {
      ...sshTargetLogFields(target),
      remotePort: parsed.remotePort,
      remoteServerKind: parsed.serverKind ?? null,
      stateKey: remoteStateKey(target),
    });
    return {
      remotePort: parsed.remotePort,
      remoteServerKind: parsed.serverKind ?? null,
    };
  },
);

/** The port of the server already running there. Fails when there is none to reach. */
export const findRunningRemoteServer = Effect.fn("ssh/tunnel.findRunningRemoteServer")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshAuthOptions,
  runner?: RemoteThreadlinesRunnerOptions,
): Effect.fn.Return<
  { readonly remotePort: number; readonly remoteServerKind: null },
  | SshCommandError
  | SshInvalidTargetError
  | SshLaunchError
  | SshReadinessError
  | SshServerStoppedError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const result = yield* runSshCommand(target, {
    remoteCommandArgs: ["sh", "-s", "--", remoteStateKey(target)],
    stdin: buildRemoteFindScript(runner),
    ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
    ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
    ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
  });
  const found = yield* decodeRemoteFindOutput(result.stdout).pipe(
    Effect.mapError(
      (cause) =>
        new SshLaunchError({
          message: "SSH returned unparseable output while looking for Threadlines.",
          stdout: result.stdout,
          cause,
        }),
    ),
  );
  yield* Effect.logInfo("ssh.remoteServer.find.done", {
    ...sshTargetLogFields(target),
    server: found.server,
    remotePort: found.remotePort ?? null,
  });
  const name = target.alias || target.hostname;
  if (found.server === "stopped") {
    return yield* new SshServerStoppedError({ message: `Threadlines isn't running on ${name}.` });
  }
  if (found.server === "busy" || found.remotePort === undefined) {
    return yield* new SshReadinessError({ message: `Threadlines on ${name} didn't answer.` });
  }
  return { remotePort: found.remotePort, remoteServerKind: null };
});

export const issueRemotePairingToken = Effect.fn("ssh/tunnel.issueRemotePairingToken")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshAuthOptions,
  runner?: RemoteThreadlinesRunnerOptions,
): Effect.fn.Return<
  {
    readonly credential: string;
  },
  SshCommandError | SshInvalidTargetError | SshPairingError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  yield* Effect.logDebug("ssh.remoteServer.pairingToken.start", {
    ...sshTargetLogFields(target),
    stateKey: remoteStateKey(target),
  });
  const result = yield* runSshCommand(target, {
    remoteCommandArgs: ["sh", "-s"],
    stdin: buildRemotePairingScript(target, runner),
    ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
    ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
    ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
  });
  if (!getLastNonEmptyOutputLine(result.stdout)) {
    return yield* new SshPairingError({
      message: "SSH pairing did not return a credential.",
      stdout: result.stdout,
    });
  }
  const parsed = yield* decodeRemotePairingOutput(result.stdout).pipe(
    Effect.mapError(
      (cause) =>
        new SshPairingError({
          message: "SSH pairing returned unparseable output.",
          stdout: result.stdout,
          cause,
        }),
    ),
  );
  if (parsed.credential.trim().length === 0) {
    return yield* new SshPairingError({
      message: "SSH pairing command returned an invalid credential.",
      stdout: result.stdout,
    });
  }
  yield* Effect.logDebug("ssh.remoteServer.pairingToken.created", {
    ...sshTargetLogFields(target),
    stateKey: remoteStateKey(target),
  });
  return {
    credential: parsed.credential,
  };
});

export const stopRemoteServer = Effect.fn("ssh/tunnel.stopRemoteServer")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshAuthOptions,
): Effect.fn.Return<
  void,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  yield* Effect.logInfo("ssh.remoteServer.stop.start", {
    ...sshTargetLogFields(target),
    stateKey: remoteStateKey(target),
  });
  yield* runSshCommand(target, {
    remoteCommandArgs: ["sh", "-s"],
    stdin: buildRemoteStopScript(target),
    ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
    ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
    ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
  });
  yield* Effect.logInfo("ssh.remoteServer.stop.succeeded", {
    ...sshTargetLogFields(target),
    stateKey: remoteStateKey(target),
  });
});

const readRemoteServerLogTail = Effect.fn("ssh/tunnel.readRemoteServerLogTail")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshAuthOptions,
): Effect.fn.Return<
  string,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const result = yield* runSshCommand(target, {
    remoteCommandArgs: ["sh", "-s"],
    stdin: buildRemoteLogTailScript(target),
    timeoutMs: 10_000,
    ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
    ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
    ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
  });
  return result.stdout.trim();
});

export const waitForHttpReady = Effect.fn("ssh/tunnel.waitForHttpReady")(function* (input: {
  readonly baseUrl: string;
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly probeTimeoutMs?: number;
  readonly path?: string;
}): Effect.fn.Return<void, SshReadinessError, HttpClient.HttpClient> {
  const timeoutMs = input.timeoutMs ?? 30_000;
  const intervalMs = input.intervalMs ?? 100;
  const probeTimeoutMs = input.probeTimeoutMs ?? SSH_READY_PROBE_TIMEOUT_MS;
  const retryPolicy = Schedule.spaced(Duration.millis(intervalMs)).pipe(
    Schedule.upTo({ times: Math.max(0, Math.ceil(timeoutMs / intervalMs)) }),
  );
  const requestUrl = new URL(input.path ?? "/", input.baseUrl).toString();
  const client = yield* HttpClient.HttpClient;
  const lastProbeFailure = yield* Ref.make<unknown>(null);
  let attempt = 0;

  yield* Effect.logDebug("ssh.tunnel.httpReady.start", {
    baseUrl: input.baseUrl,
    requestUrl,
    timeoutMs,
    intervalMs,
    probeTimeoutMs,
  });

  const readinessClient = client.pipe(
    HttpClient.filterStatusOk,
    HttpClient.transform((effect) =>
      Effect.gen(function* () {
        attempt += 1;
        const responseOption = yield* effect.pipe(
          Effect.timeoutOption(Duration.millis(probeTimeoutMs)),
          Effect.mapError(
            (cause) =>
              new SshReadinessError({
                message: `Backend readiness probe failed at ${requestUrl}.`,
                cause,
              }),
          ),
        );
        return yield* Option.match(responseOption, {
          onSome: Effect.succeed,
          onNone: () =>
            Effect.fail(
              new SshReadinessError({
                message: `Backend readiness probe exceeded ${probeTimeoutMs}ms at ${requestUrl}.`,
                cause: {
                  kind: "probe-timeout",
                  attempt,
                  probeTimeoutMs,
                },
              }),
            ),
        });
      }).pipe(
        Effect.mapError((cause) =>
          cause instanceof SshReadinessError
            ? cause
            : new SshReadinessError({
                message: `Backend readiness probe failed at ${requestUrl}.`,
                cause,
              }),
        ),
        Effect.tapError((cause) =>
          Ref.set(lastProbeFailure, {
            attempt,
            cause: describeReadinessCause(cause),
          }),
        ),
      ),
    ),
    HttpClient.tap((response) => response.text.pipe(Effect.ignore)),
    HttpClient.retry(retryPolicy),
  );

  const result = yield* readinessClient.execute(HttpClientRequest.get(requestUrl)).pipe(
    Effect.mapError((cause) =>
      cause instanceof SshReadinessError
        ? cause
        : new SshReadinessError({
            message: `Backend readiness probe failed at ${requestUrl}.`,
            cause,
          }),
    ),
    Effect.timeoutOption(Duration.millis(timeoutMs)),
  );

  return yield* Option.match(result, {
    onSome: () =>
      Effect.logDebug("ssh.tunnel.httpReady.succeeded", {
        baseUrl: input.baseUrl,
        requestUrl,
        attempts: attempt,
      }),
    onNone: () =>
      Effect.gen(function* () {
        const lastFailure = yield* Ref.get(lastProbeFailure);
        yield* Effect.logWarning("ssh.tunnel.httpReady.timedOut", {
          baseUrl: input.baseUrl,
          requestUrl,
          timeoutMs,
          intervalMs,
          probeTimeoutMs,
          attempts: attempt,
          lastFailure,
        });
        return yield* new SshReadinessError({
          message: `Timed out waiting ${timeoutMs}ms for backend readiness at ${input.baseUrl}.`,
          cause: lastFailure,
        });
      }),
  });
});

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

function resolveLoopbackSshHttpUrl(
  rawHttpBaseUrl: unknown,
  pathname: string,
): Effect.Effect<URL, SshHttpBridgeError> {
  return Effect.try({
    try: () => {
      if (typeof rawHttpBaseUrl !== "string" || rawHttpBaseUrl.trim().length === 0) {
        throw new Error("Invalid SSH forwarded http base URL.");
      }
      const baseUrl = new URL(rawHttpBaseUrl);
      if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
        throw new Error("SSH desktop bridge only supports HTTP(S) loopback URLs.");
      }
      if (!isLoopbackHostname(baseUrl.hostname)) {
        throw new Error("SSH desktop bridge only supports loopback forwarded URLs.");
      }
      const url = new URL(baseUrl.toString());
      url.pathname = pathname;
      url.search = "";
      url.hash = "";
      return url;
    },
    catch: (cause) =>
      new SshHttpBridgeError({
        message: cause instanceof Error ? cause.message : "Invalid SSH forwarded http base URL.",
        cause,
      }),
  });
}

export const fetchLoopbackSshJson = Effect.fn("ssh/tunnel.fetchLoopbackSshJson")(function* <
  T,
>(input: {
  readonly httpBaseUrl: unknown;
  readonly pathname: string;
  readonly method?: "GET" | "POST";
  readonly bearerToken?: unknown;
  readonly body?: unknown;
}): Effect.fn.Return<T, SshHttpBridgeError, HttpClient.HttpClient> {
  const requestUrl = yield* resolveLoopbackSshHttpUrl(input.httpBaseUrl, input.pathname);
  const bearerToken =
    typeof input.bearerToken === "string" && input.bearerToken.trim().length > 0
      ? input.bearerToken
      : null;

  const request = (
    input.method === "POST"
      ? HttpClientRequest.post(requestUrl.toString())
      : HttpClientRequest.get(requestUrl.toString())
  ).pipe(
    input.body === undefined ? (req) => req : HttpClientRequest.bodyJsonUnsafe(input.body),
    bearerToken
      ? HttpClientRequest.setHeader("authorization", `Bearer ${bearerToken}`)
      : (req) => req,
  );
  const client = yield* HttpClient.HttpClient;
  const result = yield* Effect.gen(function* () {
    const response = yield* client.execute(request).pipe(
      Effect.mapError(
        (cause) =>
          new SshHttpBridgeError({
            message: `Failed to reach SSH forwarded endpoint ${requestUrl.toString()}.`,
            cause,
          }),
      ),
    );
    if (response.status < 200 || response.status >= 300) {
      const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
      const parsedError = yield* decodeRemoteHttpError(text).pipe(Effect.orElseSucceed(() => null));
      const message =
        parsedError?.error && parsedError.error.trim().length > 0
          ? parsedError.error
          : text || `SSH forwarded request failed (${response.status}).`;
      return yield* new SshHttpBridgeError({
        status: response.status,
        message: `[ssh_http:${response.status}] ${message} (${input.method ?? "GET"} ${requestUrl.toString()})`,
      });
    }
    return (yield* response.json.pipe(
      Effect.mapError(
        (cause) =>
          new SshHttpBridgeError({
            message: `SSH forwarded endpoint ${requestUrl.toString()} returned invalid JSON.`,
            cause,
          }),
      ),
    )) as T;
  }).pipe(Effect.timeoutOption(Duration.millis(SSH_HTTP_BRIDGE_TIMEOUT_MS)));

  return yield* Option.match(result, {
    onSome: Effect.succeed,
    onNone: () =>
      Effect.fail(
        new SshHttpBridgeError({
          message: `SSH forwarded request timed out after ${SSH_HTTP_BRIDGE_TIMEOUT_MS}ms (${input.method ?? "GET"} ${requestUrl.toString()}).`,
        }),
      ),
  });
});

const reserveLocalTunnelPort = Effect.fn("ssh/tunnel.reserveLocalTunnelPort")(function* () {
  const net = yield* NetService.NetService;
  return yield* net.reserveLoopbackPort();
});

const startSshTunnel = Effect.fn("ssh/tunnel.startSshTunnel")(function* (input: {
  readonly key: string;
  readonly resolvedTarget: DesktopSshEnvironmentTarget;
  readonly remotePort: number;
  readonly localPort: number;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly authOptions: SshAuthOptions;
  readonly remoteServerKind: "external" | "managed" | null;
  /** Owns the tunnel process; closing it stops the tunnel. */
  readonly scope: Scope.Closeable;
}): Effect.fn.Return<
  SshTunnelEntry,
  SshCommandError | SshInvalidTargetError | SshReadinessError,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | NetService.NetService
  | Scope.Scope
> {
  const hostSpec = yield* buildSshHostSpecEffect(input.resolvedTarget);
  const childEnvironment = yield* buildSshChildEnvironment({
    ...(input.authOptions.authSecret === undefined
      ? {}
      : { authSecret: input.authOptions.authSecret }),
    ...(input.authOptions.interactiveAuth === undefined
      ? {}
      : { interactiveAuth: input.authOptions.interactiveAuth }),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: [SSH_COMMAND],
          exitCode: null,
          stderr: "",
          message: "Failed to prepare SSH authentication helpers.",
          cause,
        }),
    ),
  );
  const args = [
    ...baseSshArgs(input.resolvedTarget, {
      batchMode: input.authOptions.batchMode ?? "no",
    }),
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-n",
    "-N",
    "-L",
    `127.0.0.1:${input.localPort}:127.0.0.1:${input.remotePort}`,
    "--",
    hostSpec,
  ];
  const tunnelCommand = [SSH_COMMAND, ...args];
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { scope } = input;
  yield* Effect.logDebug("ssh.tunnel.spawn.start", {
    ...sshTargetLogFields(input.resolvedTarget),
    command: tunnelCommand,
    localPort: input.localPort,
    remotePort: input.remotePort,
    remoteServerKind: input.remoteServerKind,
    httpBaseUrl: input.httpBaseUrl,
  });
  const child = yield* spawner
    .spawn(
      ChildProcess.make(SSH_COMMAND, args, {
        env: childEnvironment,
        stdout: "ignore",
        stdin: {
          stream: Stream.empty,
          endOnDone: true,
        },
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new SshCommandError({
            command: tunnelCommand,
            exitCode: null,
            stderr: "",
            message:
              cause instanceof Error
                ? cause.message
                : `Failed to spawn SSH tunnel for ${input.resolvedTarget.alias}.`,
            cause,
          }),
      ),
    );
  yield* Effect.logDebug("ssh.tunnel.spawn.succeeded", {
    ...sshTargetLogFields(input.resolvedTarget),
    command: tunnelCommand,
    pid: child.pid,
    localPort: input.localPort,
    remotePort: input.remotePort,
    httpBaseUrl: input.httpBaseUrl,
  });
  const tunnelEntry: SshTunnelEntry = {
    key: input.key,
    target: input.resolvedTarget,
    remotePort: input.remotePort,
    remoteServerKind: input.remoteServerKind,
    localPort: input.localPort,
    httpBaseUrl: input.httpBaseUrl,
    wsBaseUrl: input.wsBaseUrl,
    process: child,
    scope,
    readyChecks: 0,
  };
  // Continuously drain stderr for the lifetime of the tunnel so ssh warnings
  // cannot fill the OS pipe buffer and stall forwarding.
  let capturedStderr = "";
  const stderrDrainFiber = yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        if (capturedStderr.length < MAX_TUNNEL_CAPTURED_STDERR_BYTES) {
          capturedStderr += chunk.slice(
            0,
            MAX_TUNNEL_CAPTURED_STDERR_BYTES - capturedStderr.length,
          );
        }
      }),
    ),
    Effect.ignore,
    Effect.forkIn(scope, { startImmediately: true }),
  );
  const exitFailure = child.exitCode.pipe(
    Effect.map(Number),
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: tunnelCommand,
          exitCode: null,
          stderr: "",
          message:
            cause instanceof Error
              ? cause.message
              : `Failed to monitor SSH tunnel for ${input.resolvedTarget.alias}.`,
          cause,
        }),
    ),
    Effect.flatMap((exitCode) =>
      Effect.gen(function* () {
        yield* Fiber.await(stderrDrainFiber).pipe(
          Effect.timeoutOption(Duration.millis(500)),
          Effect.ignore,
        );
        const stderr = capturedStderr;
        const error = new SshCommandError({
          command: tunnelCommand,
          exitCode,
          stderr,
          message: normalizeSshErrorMessage(
            stderr,
            `SSH tunnel exited unexpectedly for ${input.resolvedTarget.alias} (exit ${exitCode}).`,
          ),
        });
        yield* Effect.logWarning("ssh.tunnel.process.exited", {
          ...sshTargetLogFields(input.resolvedTarget),
          command: tunnelCommand,
          pid: child.pid,
          localPort: input.localPort,
          remotePort: input.remotePort,
          httpBaseUrl: input.httpBaseUrl,
          exitCode,
          stderr,
        });
        return yield* Effect.fail(error);
      }),
    ),
  );
  yield* Effect.raceFirst(
    waitForHttpReady({
      baseUrl: input.httpBaseUrl,
      timeoutMs: SSH_READY_TIMEOUT_MS,
    }),
    exitFailure,
  ).pipe(
    Effect.tap(() =>
      Effect.logInfo("ssh.tunnel.ready", {
        ...sshTargetLogFields(input.resolvedTarget),
        command: tunnelCommand,
        pid: child.pid,
        localPort: input.localPort,
        remotePort: input.remotePort,
        httpBaseUrl: input.httpBaseUrl,
      }),
    ),
    Effect.tapError((cause) =>
      Effect.gen(function* () {
        const net = yield* NetService.NetService;
        const processRunningExit = yield* Effect.exit(child.isRunning);
        const localPortAvailableExit = yield* Effect.exit(
          net.canListenOnHost(input.localPort, "127.0.0.1"),
        );
        const remoteLogTailExit = yield* Effect.exit(
          readRemoteServerLogTail(input.resolvedTarget, input.authOptions),
        );
        const processRunning = Exit.isSuccess(processRunningExit) ? processRunningExit.value : null;
        const localPortAvailable = Exit.isSuccess(localPortAvailableExit)
          ? localPortAvailableExit.value
          : null;
        const remoteLogTail = Exit.isSuccess(remoteLogTailExit)
          ? remoteLogTailExit.value || null
          : null;
        yield* Effect.logWarning("ssh.tunnel.ready.failed", {
          ...sshTargetLogFields(input.resolvedTarget),
          command: tunnelCommand,
          pid: child.pid,
          processRunning,
          ...(Exit.isSuccess(processRunningExit)
            ? {}
            : { processRunningError: processRunningExit.cause }),
          localPort: input.localPort,
          localPortListening: localPortAvailable === null ? null : !localPortAvailable,
          remotePort: input.remotePort,
          httpBaseUrl: input.httpBaseUrl,
          ...(Exit.isSuccess(localPortAvailableExit)
            ? {}
            : { localPortProbeError: localPortAvailableExit.cause }),
          ...(remoteLogTail === null ? {} : { remoteLogTail }),
          ...(Exit.isSuccess(remoteLogTailExit)
            ? {}
            : { remoteLogTailError: remoteLogTailExit.cause }),
          cause,
        });
      }),
    ),
    Effect.onExit((exit) =>
      Exit.isSuccess(exit)
        ? Effect.void
        : child
            .kill({
              killSignal: "SIGTERM",
              forceKillAfter: TUNNEL_SHUTDOWN_TIMEOUT_MS,
            })
            .pipe(Effect.ignore),
    ),
  );
  return tunnelEntry;
});

/** "resume" only reaches a running server; "launch" also starts or updates one. */
type TunnelMode = "launch" | "resume";

interface PendingTunnelEntry {
  readonly mode: TunnelMode;
  readonly deferred: Deferred.Deferred<SshTunnelEntry, SshEnvironmentEffectError>;
  fiber: Fiber.Fiber<SshTunnelEntry, SshEnvironmentEffectError> | null;
  cancelled: boolean;
}

const makeSshEnvironmentManager = Effect.fn("ssh/tunnel.SshEnvironmentManager.make")(function* (
  options: SshEnvironmentManagerOptions = {},
): Effect.fn.Return<SshEnvironmentManagerShape, never, Scope.Scope> {
  const managerScope = yield* Scope.Scope;
  const tunnels = new Map<string, SshTunnelEntry>();
  const pendingTunnelEntries = new Map<string, PendingTunnelEntry>();
  const disconnectingTargets = new Map<string, Deferred.Deferred<void>>();
  const authSecrets = new Map<string, string>();
  // When each target was last disconnected, so a resume that began before then gives up.
  let disconnectCount = 0;
  const lastDisconnects = new Map<string, number>();

  const closeTunnelEntry = Effect.fn("ssh/tunnel.closeTunnelEntry")(function* (
    entry: SshTunnelEntry,
  ) {
    yield* Effect.logDebug("ssh.tunnel.close.start", {
      ...sshTargetLogFields(entry.target),
      key: entry.key,
      localPort: entry.localPort,
      remotePort: entry.remotePort,
    });
    yield* Scope.close(entry.scope, Exit.void).pipe(Effect.ignore);
    yield* Effect.logInfo("ssh.tunnel.close.succeeded", {
      ...sshTargetLogFields(entry.target),
      key: entry.key,
      localPort: entry.localPort,
      remotePort: entry.remotePort,
    });
  });

  const cancelPendingTunnelEntry = Effect.fn("ssh/tunnel.cancelPendingTunnelEntry")(function* (
    key: string,
    target: DesktopSshEnvironmentTarget,
  ) {
    const pending = pendingTunnelEntries.get(key);
    if (!pending) {
      return;
    }
    pending.cancelled = true;
    pendingTunnelEntries.delete(key);
    yield* Deferred.fail(pending.deferred, makeSshTunnelCancelledError(target)).pipe(Effect.ignore);
    if (pending.fiber !== null) {
      yield* Fiber.interrupt(pending.fiber).pipe(Effect.ignore);
    }
  });

  yield* Scope.addFinalizer(
    managerScope,
    Effect.gen(function* () {
      const pending = [...pendingTunnelEntries.values()];
      pendingTunnelEntries.clear();
      for (const entry of pending) {
        entry.cancelled = true;
      }
      yield* Effect.forEach(
        pending,
        (entry) => (entry.fiber ? Fiber.interrupt(entry.fiber) : Effect.void),
        { concurrency: "unbounded", discard: true },
      );
      const entries = [...tunnels.values()];
      yield* Effect.forEach(entries, closeTunnelEntry, { concurrency: "unbounded", discard: true });
    }).pipe(Effect.ignore),
  );

  const promptForPassword = Effect.fn("ssh/tunnel.promptForPassword")(function* (
    target: DesktopSshEnvironmentTarget,
    attempt: number,
  ): Effect.fn.Return<string, SshInvalidTargetError | SshPasswordPromptError, SshPasswordPrompt> {
    const promptService = yield* SshPasswordPrompt;
    const hostSpec = yield* buildSshHostSpecEffect(target);
    if (!promptService.isAvailable) {
      yield* Effect.logWarning("ssh.auth.passwordPrompt.unavailable", {
        ...sshTargetLogFields(target),
        attempt,
      });
      return yield* new SshPasswordPromptError({
        message: `SSH authentication failed for ${hostSpec}.`,
      });
    }

    yield* Effect.logInfo("ssh.auth.passwordPrompt.request", {
      ...sshTargetLogFields(target),
      attempt,
    });
    const password = yield* promptService.request({
      attempt,
      destination: target.alias.trim() || target.hostname.trim(),
      username: target.username,
      prompt: `Enter the SSH password for ${hostSpec}.`,
    });
    if (password === null) {
      yield* Effect.logWarning("ssh.auth.passwordPrompt.cancelled", {
        ...sshTargetLogFields(target),
        attempt,
      });
      return yield* new SshPasswordPromptError({
        message: `SSH authentication cancelled for ${hostSpec}.`,
      });
    }
    yield* Effect.logInfo("ssh.auth.passwordPrompt.received", {
      ...sshTargetLogFields(target),
      attempt,
    });
    return password;
  });

  const handleSshAuthFailure = Effect.fn("ssh/tunnel.runWithSshAuthAttempt.handleFailure")(
    function* <T>(
      input: SshAuthAttemptInput<T> & {
        readonly error: SshEnvironmentEffectError;
      },
    ): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
      if (!isSshAuthFailure(input.error)) {
        return yield* input.error;
      }

      yield* Effect.logWarning("ssh.auth.failed", {
        ...sshTargetLogFields(input.target),
        key: input.key,
        promptCount: input.promptCount,
        cause: input.error,
      });
      const promptService = yield* SshPasswordPrompt;
      if (!promptService.isAvailable) {
        return yield* input.error;
      }
      if (input.authSecret !== null) {
        authSecrets.delete(input.key);
      }
      if (input.promptCount >= 2) {
        return yield* input.error;
      }

      const nextPromptCount = input.promptCount + 1;
      const nextAuthSecret = yield* promptForPassword(input.target, nextPromptCount);
      authSecrets.set(input.key, nextAuthSecret);
      return yield* runWithSshAuthAttempt({
        ...input,
        promptCount: nextPromptCount,
        authSecret: nextAuthSecret,
      });
    },
  );

  const runWithSshAuthAttempt = Effect.fn("ssh/tunnel.runWithSshAuthAttempt")(function* <T>(
    input: SshAuthAttemptInput<T>,
  ): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    const authOptions =
      input.authSecret === null
        ? {
            batchMode: "yes" as const,
            interactiveAuth: false,
          }
        : {
            authSecret: input.authSecret,
            batchMode: "no" as const,
            interactiveAuth: true,
          };

    return yield* input
      .operation(authOptions)
      .pipe(Effect.catch((error) => handleSshAuthFailure({ ...input, error })));
  });

  const runWithSshAuth = Effect.fn("ssh/tunnel.runWithSshAuth")(function* <T>(
    input: SshAuthOperationInput<T>,
  ): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    return yield* runWithSshAuthAttempt({
      ...input,
      promptCount: 0,
      authSecret: authSecrets.get(input.key) ?? null,
    });
  });

  const createTunnelEntry = Effect.fn("ssh/tunnel.ensureTunnelEntry.create")(function* (input: {
    readonly key: string;
    readonly resolvedTarget: DesktopSshEnvironmentTarget;
    readonly runner?: RemoteThreadlinesRunnerOptions;
    readonly mode: TunnelMode;
    readonly isCancelled: () => boolean;
  }): Effect.fn.Return<SshTunnelEntry, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    yield* Effect.logDebug("ssh.environment.tunnel.create.start", {
      ...sshTargetLogFields(input.resolvedTarget),
      ...sshRunnerLogFields(input.runner),
      key: input.key,
    });
    const remoteLaunch = yield* runWithSshAuth({
      key: input.key,
      target: input.resolvedTarget,
      operation: (
        authOptions,
      ): Effect.Effect<
        {
          readonly remotePort: number;
          readonly remoteServerKind: "external" | "managed" | null;
        },
        SshEnvironmentEffectError,
        SshEnvironmentEffectContext
      > =>
        input.mode === "resume"
          ? findRunningRemoteServer(input.resolvedTarget, authOptions, input.runner)
          : launchOrReuseRemoteServer(input.resolvedTarget, authOptions, input.runner),
    });
    const remotePort = remoteLaunch.remotePort;
    yield* Effect.logDebug("ssh.environment.remotePort.ready", {
      ...sshTargetLogFields(input.resolvedTarget),
      key: input.key,
      remotePort,
      remoteServerKind: remoteLaunch.remoteServerKind,
    });
    const localPort = yield* reserveLocalTunnelPort();
    const httpBaseUrl = `http://127.0.0.1:${localPort}/`;
    const wsBaseUrl = `ws://127.0.0.1:${localPort}/`;
    yield* Effect.logDebug("ssh.environment.localPort.reserved", {
      ...sshTargetLogFields(input.resolvedTarget),
      key: input.key,
      localPort,
      remotePort,
    });
    const entryScope = yield* Scope.make("sequential");
    const tunnelEntry = yield* runWithSshAuth({
      key: input.key,
      target: input.resolvedTarget,
      operation: (authOptions) =>
        startSshTunnel({
          key: input.key,
          resolvedTarget: input.resolvedTarget,
          remotePort,
          localPort,
          httpBaseUrl,
          wsBaseUrl,
          authOptions,
          remoteServerKind: remoteLaunch.remoteServerKind,
          scope: entryScope,
        }).pipe(Effect.provideService(Scope.Scope, entryScope)),
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) ? Effect.void : Scope.close(entryScope, Exit.void).pipe(Effect.ignore),
      ),
    );
    if (input.isCancelled()) {
      yield* Scope.close(entryScope, Exit.void).pipe(Effect.ignore);
      return yield* makeSshTunnelCancelledError(input.resolvedTarget);
    }
    tunnels.set(input.key, tunnelEntry);
    yield* Scope.addFinalizer(
      entryScope,
      Effect.gen(function* () {
        if (tunnels.get(tunnelEntry.key) === tunnelEntry) {
          tunnels.delete(tunnelEntry.key);
        }
        yield* Effect.logDebug("ssh.environment.tunnel.finalizer.start", {
          ...sshTargetLogFields(tunnelEntry.target),
          key: tunnelEntry.key,
          localPort: tunnelEntry.localPort,
          remotePort: tunnelEntry.remotePort,
        });
        yield* tunnelEntry.process
          .kill({
            killSignal: "SIGTERM",
            forceKillAfter: TUNNEL_SHUTDOWN_TIMEOUT_MS,
          })
          .pipe(Effect.ignore);
        yield* Effect.logDebug("ssh.environment.tunnel.finalizer.succeeded", {
          ...sshTargetLogFields(tunnelEntry.target),
          key: tunnelEntry.key,
          localPort: tunnelEntry.localPort,
          remotePort: tunnelEntry.remotePort,
        });
      }).pipe(Effect.ignore),
    );
    // Evict the cached tunnel entry immediately if the ssh process exits later
    // (including signal termination, which NodeChildProcessSpawner reports as a failed exitCode).
    yield* Effect.exit(tunnelEntry.process.exitCode).pipe(
      Effect.flatMap((exit) => {
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
          return Effect.void;
        }
        if (tunnels.get(tunnelEntry.key) !== tunnelEntry) {
          return Effect.void;
        }
        const exitCode = Exit.isSuccess(exit) ? Number(exit.value) : null;
        return Effect.gen(function* () {
          yield* Effect.logWarning("ssh.tunnel.process.exited", {
            ...sshTargetLogFields(tunnelEntry.target),
            key: tunnelEntry.key,
            pid: tunnelEntry.process.pid,
            localPort: tunnelEntry.localPort,
            remotePort: tunnelEntry.remotePort,
            exitCode,
            ...(Exit.isFailure(exit) ? { cause: exit.cause } : {}),
          });
          tunnels.delete(tunnelEntry.key);
          yield* Scope.close(entryScope, Exit.void).pipe(
            Effect.ignore,
            Effect.forkIn(managerScope),
          );
        });
      }),
      Effect.ignore,
      Effect.forkIn(entryScope, { startImmediately: true }),
    );
    yield* Effect.logDebug("ssh.environment.tunnel.create.succeeded", {
      ...sshTargetLogFields(input.resolvedTarget),
      key: input.key,
      localPort,
      remotePort,
    });
    return tunnelEntry;
  });

  const ensureTunnelEntry = Effect.fn("ssh/tunnel.ensureTunnelEntry")(function* (
    key: string,
    resolvedTarget: DesktopSshEnvironmentTarget,
    runner: RemoteThreadlinesRunnerOptions | undefined,
    mode: TunnelMode,
    isCancelled: () => boolean = () => false,
  ): Effect.fn.Return<SshTunnelEntry, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    // Wait for any in-flight disconnect on the same target to finish stopping
    // the remote server before attempting to launch or reuse it.
    for (;;) {
      const pendingDisconnect = disconnectingTargets.get(key);
      if (pendingDisconnect === undefined) {
        break;
      }
      yield* Deferred.await(pendingDisconnect);
    }

    let entry = tunnels.get(key) ?? null;

    if (entry !== null) {
      yield* Effect.logDebug("ssh.environment.tunnel.existing.check", {
        ...sshTargetLogFields(resolvedTarget),
        key,
        localPort: entry.localPort,
        remotePort: entry.remotePort,
      });
      const readyChecksBefore = entry.readyChecks;
      const readinessExit = yield* Effect.exit(
        waitForHttpReady({ baseUrl: entry.httpBaseUrl, timeoutMs: 2_000 }),
      );
      if (Exit.isSuccess(readinessExit)) {
        entry.readyChecks += 1;
        yield* Effect.logDebug("ssh.environment.tunnel.reused", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          localPort: entry.localPort,
          remotePort: entry.remotePort,
        });
        return entry;
      }
      if (entry.readyChecks !== readyChecksBefore && tunnels.get(key) === entry) {
        // Another caller found it working in the meantime and is using it.
        return entry;
      }
      yield* Effect.logWarning("ssh.environment.tunnel.existing.stale", {
        ...sshTargetLogFields(resolvedTarget),
        key,
        localPort: entry.localPort,
        remotePort: entry.remotePort,
        cause: readinessExit.cause,
      });
      yield* closeTunnelEntry(entry);
      // Do not cancel pendingTunnelEntries here: a concurrent caller that also
      // detected this stale tunnel may already be creating the replacement.
      const replacement = tunnels.get(key);
      if (replacement !== undefined && replacement !== entry) {
        return replacement;
      }
      entry = null;
    }

    for (;;) {
      const pendingDisconnect = disconnectingTargets.get(key);
      if (pendingDisconnect === undefined) {
        break;
      }
      yield* Deferred.await(pendingDisconnect);
    }
    for (;;) {
      const live = tunnels.get(key);
      if (live !== undefined) {
        return live;
      }
      const existingPending = pendingTunnelEntries.get(key);
      if (existingPending === undefined) {
        break;
      }
      yield* Effect.logDebug("ssh.environment.tunnel.pending.await", {
        ...sshTargetLogFields(resolvedTarget),
        key,
      });
      if (existingPending.mode === "resume" && mode === "launch") {
        // A resume gives up where a launch would ask for the password or start
        // the server, so its failure doesn't answer this call.
        const resumed = yield* Effect.exit(Deferred.await(existingPending.deferred));
        if (existingPending.cancelled) {
          return yield* makeSshTunnelCancelledError(resolvedTarget);
        }
        if (Exit.isFailure(resumed)) {
          continue;
        }
      }
      return yield* Deferred.await(existingPending.deferred);
    }

    const deferred = yield* Deferred.make<SshTunnelEntry, SshEnvironmentEffectError>();
    // Right before it registers: from here on, a disconnect finds and cancels it.
    if (isCancelled()) {
      return yield* makeSshTunnelCancelledError(resolvedTarget);
    }
    const pending: PendingTunnelEntry = {
      mode,
      deferred,
      fiber: null,
      cancelled: false,
    };
    pendingTunnelEntries.set(key, pending);

    const fiber = yield* createTunnelEntry({
      key,
      resolvedTarget,
      ...(runner === undefined ? {} : { runner }),
      mode,
      isCancelled: () => pending.cancelled,
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("ssh.environment.tunnel.create.failed", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          cause,
        }),
      ),
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          if (pending.cancelled && Exit.isSuccess(exit)) {
            yield* closeTunnelEntry(exit.value);
          }
          if (pendingTunnelEntries.get(key) === pending) {
            pendingTunnelEntries.delete(key);
          }
          yield* Deferred.done(
            deferred,
            pending.cancelled ? Exit.fail(makeSshTunnelCancelledError(resolvedTarget)) : exit,
          ).pipe(Effect.ignore);
        }),
      ),
      Effect.forkIn(managerScope),
    );
    pending.fiber = fiber;
    return yield* Deferred.await(deferred);
  });

  const resolveConnection = Effect.fn("ssh/tunnel.resolveConnection")(function* (
    target: DesktopSshEnvironmentTarget,
  ) {
    const baseResolved = yield* resolveSshTarget(target.alias || target.hostname);
    const resolvedTarget: DesktopSshEnvironmentTarget = {
      ...baseResolved,
      ...(target.username !== null ? { username: target.username } : {}),
      ...(target.port !== null ? { port: target.port } : {}),
    };
    const key = targetConnectionKey(resolvedTarget);
    yield* Effect.logDebug("ssh.environment.target.resolved", {
      ...sshTargetLogFields(resolvedTarget),
      key,
    });
    return { resolvedTarget, key };
  });

  const resolveRunner = Effect.fn("ssh/tunnel.resolveRunner")(function* () {
    const packageSpec = options.resolveCliPackageSpec?.();
    const runner: RemoteThreadlinesRunnerOptions | undefined =
      options.resolveCliRunner === undefined
        ? packageSpec === undefined
          ? undefined
          : { packageSpec }
        : yield* options.resolveCliRunner;
    yield* Effect.logDebug("ssh.environment.runner.resolved", sshRunnerLogFields(runner));
    return runner;
  });

  const resumeEnvironment: SshEnvironmentManagerShape["resumeEnvironment"] = Effect.fn(
    "ssh/tunnel.resumeEnvironment",
  )(
    function* (target: DesktopSshEnvironmentTarget) {
      const startedAfter = disconnectCount;
      const { resolvedTarget, key } = yield* resolveConnection(target);
      const runner = yield* resolveRunner();
      const entry = yield* ensureTunnelEntry(
        key,
        resolvedTarget,
        runner,
        "resume",
        () => (lastDisconnects.get(key) ?? 0) > startedAfter,
      );
      return {
        status: "ready",
        environment: {
          target: entry.target,
          httpBaseUrl: entry.httpBaseUrl,
          wsBaseUrl: entry.wsBaseUrl,
          pairingToken: null,
          remotePort: entry.remotePort,
          ...(entry.remoteServerKind ? { remoteServerKind: entry.remoteServerKind } : {}),
        },
      } satisfies DesktopSshResumeResult as DesktopSshResumeResult;
    },
    // Unavailable, so a refused sign-in fails at once and a saved password stays.
    Effect.provideService(
      SshPasswordPrompt,
      SshPasswordPrompt.of({ isAvailable: false, request: () => Effect.succeed(null) }),
    ),
    Effect.catch((error) => Effect.succeed(classifySshResumeFailure(error))),
  );

  const ensureEnvironment = Effect.fn("ssh/tunnel.ensureEnvironment")(function* (
    target: DesktopSshEnvironmentTarget,
    requestOptions?: { readonly issuePairingToken?: boolean },
  ): Effect.fn.Return<
    DesktopSshEnvironmentBootstrap,
    SshEnvironmentEffectError,
    SshEnvironmentEffectContext
  > {
    yield* Effect.logInfo("ssh.environment.ensure.start", {
      ...sshTargetLogFields(target),
      issuePairingToken: requestOptions?.issuePairingToken === true,
    });
    const { resolvedTarget, key } = yield* resolveConnection(target);
    const runner = yield* resolveRunner();
    const entry = yield* ensureTunnelEntry(key, resolvedTarget, runner, "launch");

    const pairingResult = requestOptions?.issuePairingToken
      ? yield* runWithSshAuth({
          key,
          target: entry.target,
          operation: (authOptions) => issueRemotePairingToken(entry.target, authOptions, runner),
        })
      : null;
    const pairingToken = pairingResult?.credential ?? null;

    yield* Effect.logInfo("ssh.environment.ensure.succeeded", {
      ...sshTargetLogFields(entry.target),
      key,
      localPort: entry.localPort,
      remotePort: entry.remotePort,
      remoteServerKind: entry.remoteServerKind,
      issuedPairingToken: pairingToken !== null,
    });
    return {
      target: entry.target,
      httpBaseUrl: entry.httpBaseUrl,
      wsBaseUrl: entry.wsBaseUrl,
      pairingToken,
      remotePort: entry.remotePort,
      ...(entry.remoteServerKind ? { remoteServerKind: entry.remoteServerKind } : {}),
    };
  });

  const disconnectEnvironment = Effect.fn("ssh/tunnel.disconnectEnvironment")(function* (
    target: DesktopSshEnvironmentTarget,
  ): Effect.fn.Return<void, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    yield* Effect.logInfo("ssh.environment.disconnect.start", sshTargetLogFields(target));
    const { resolvedTarget, key } = yield* resolveConnection(target);
    for (;;) {
      const priorDisconnect = disconnectingTargets.get(key);
      if (priorDisconnect === undefined) {
        break;
      }
      yield* Deferred.await(priorDisconnect);
    }
    const disconnectDone = yield* Deferred.make<void>();
    disconnectCount += 1;
    lastDisconnects.set(key, disconnectCount);
    disconnectingTargets.set(key, disconnectDone);
    return yield* Effect.gen(function* () {
      const entry = tunnels.get(key) ?? null;
      yield* Effect.logDebug("ssh.environment.disconnect.targetResolved", {
        ...sshTargetLogFields(resolvedTarget),
        key,
        hasTunnel: entry !== null,
        hasPendingTunnel: pendingTunnelEntries.has(key),
      });
      if (entry !== null) {
        yield* closeTunnelEntry(entry);
      }
      yield* cancelPendingTunnelEntry(key, resolvedTarget);
      yield* runWithSshAuth({
        key,
        target: resolvedTarget,
        operation: (authOptions) => stopRemoteServer(resolvedTarget, authOptions),
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            authSecrets.delete(key);
          }),
        ),
      );
      yield* Effect.logInfo("ssh.environment.disconnect.succeeded", {
        ...sshTargetLogFields(resolvedTarget),
        key,
      });
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (disconnectingTargets.get(key) === disconnectDone) {
            disconnectingTargets.delete(key);
          }
        }).pipe(Effect.andThen(Deferred.succeed(disconnectDone, undefined)), Effect.ignore),
      ),
    );
  });

  return SshEnvironmentManager.of({
    ensureEnvironment,
    resumeEnvironment,
    disconnectEnvironment,
  });
});

/**
 * @effect-expect-leaking ChildProcessSpawner | FileSystem | HttpClient | NetService | Path | SshPasswordPrompt
 */
export class SshEnvironmentManager extends Context.Service<
  SshEnvironmentManager,
  SshEnvironmentManagerShape
>()("@threadlines/ssh/tunnel/SshEnvironmentManager") {
  static readonly layer = (options: SshEnvironmentManagerOptions = {}) =>
    Layer.effect(SshEnvironmentManager, makeSshEnvironmentManager(options));
}
