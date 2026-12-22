import {
  DEFAULT_TERMINAL_ID,
  type TerminalEvent,
  type TerminalOpenInput,
  type TerminalSessionSnapshot,
  type TerminalSessionStatus,
  type TerminalStreamEvent,
  type TerminalTab,
} from "@threadlines/contracts";
import { makeKeyedCoalescingWorker } from "@threadlines/shared/KeyedCoalescingWorker";
import { withUsualCommandLookup } from "@threadlines/shared/windowsCommandLookup";
import {
  isProcessAlive,
  listDescendantProcessIds,
  listTerminalProcessIds,
  signalProcessSilently,
} from "@threadlines/shared/processTree";
import {
  applyTerminalInputData,
  createTerminalCommandInputState,
  normalizeSubmittedTerminalCommand,
  normalizeTerminalActivityCommand,
  type TerminalCommandInputState,
} from "@threadlines/shared/terminalCommandTracker";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { restartAdmission } from "../../fleet/restartAdmission.ts";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { ChildProcessSpawner } from "effect/process";

import { writeFileStringAtomically } from "../../atomicWrite.ts";
import { ServerConfig } from "../../config.ts";
import { SecretScrubber } from "../../secrets/SecretScrubber.ts";
import { WorktreePorts } from "../../worktreePorts/WorktreePorts.ts";
import {
  ProcessSnapshot,
  readListeningPortRows,
  readProcessRows,
  readWindowsProcessName,
  type ListeningPortRow,
  type ProcessRow,
} from "../../diagnostics/ProcessDiagnostics.ts";
import {
  increment,
  terminalRestartsTotal,
  terminalSessionsTotal,
} from "../../observability/Metrics.ts";
import { readProcessCwds } from "../../preview/processCwd.ts";
import { holdWorktree } from "../../vcs/worktreeGate.ts";
import {
  TerminalCommandRunError,
  TerminalCwdError,
  TerminalHistoryError,
  TerminalLineBusyError,
  TerminalManager,
  TerminalNotRunningError,
  TerminalSessionLookupError,
  type TerminalCommandRunInput,
  type TerminalCommandRunUpdate,
  type TerminalManagerShape,
} from "../Services/Manager.ts";
import {
  clipCommandOutput,
  COMMAND_RUN_CAPTURE_LIMIT,
  COMMAND_RUN_ENV,
  type CommandRunMarker,
  parseCommandRunMarker,
  posixCommandRunWrapper,
  POWERSHELL_COMMAND_INSERT_WRAPPER,
  POWERSHELL_COMMAND_RUN_WRAPPER,
  renderTerminalText,
} from "../commandRunShell.ts";
import { scanPortsInUse, type PortInUseMention } from "../portInUse.ts";
import { dropPortNotice, makePortNotices, portInUseView, type PortNotice } from "../portNotices.ts";
import {
  PtyAdapter,
  PtySpawnError,
  type PtyAdapterShape,
  type PtyExitEvent,
  type PtyProcess,
} from "../Services/PTY.ts";

const DEFAULT_HISTORY_LINE_LIMIT = 5_000;
// Kept history is also bounded by size: a progress bar that redraws with a
// carriage return and never prints a newline is one line that keeps growing.
const DEFAULT_HISTORY_CHAR_LIMIT = 1_048_576;
// History is trimmed once it is this share over a limit, so a busy terminal
// doesn't rescan it on every chunk.
const HISTORY_TRIM_SLACK = 0.1;
// An escape sequence that never ends is dropped past this size rather than
// held, and rescanned, forever.
const MAX_PENDING_CONTROL_SEQUENCE_CHARS = 65_536;
const DEFAULT_PERSIST_DEBOUNCE_MS = 750;
const DEFAULT_SUBPROCESS_POLL_INTERVAL_MS = 2_000;
const SUBPROCESS_IDLE_CONFIRMATION_POLLS = 3;
// A command that keeps running is checked less and less often, up to this
// many poll intervals apart. Each check reads the whole process table (a
// PowerShell process on Windows), so a long-running dev server must not
// cost one every two seconds. Typing into the terminal, or its output going
// quiet for this share of an interval, checks again at the next tick.
const SUBPROCESS_POLL_BACKOFF_MAX_FACTOR = 15;
const SUBPROCESS_OUTPUT_QUIET_FACTOR = 0.75;
// A shell that reports finished commands through its prompt (PowerShell) is
// polled only to name a command recalled from history, and gives up after
// this many polls: a cmdlet runs inside the shell and has no process to find.
const MARKER_COMMAND_LOOKUP_MAX_POLLS = 3;
const DEFAULT_PROCESS_KILL_GRACE_MS = 1_000;
const DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS = 128;
const DEFAULT_OPEN_COLS = 120;
const DEFAULT_OPEN_ROWS = 30;
const TERMINAL_ENV_BLOCKLIST = new Set(["PORT", "ELECTRON_RENDERER_PORT", "ELECTRON_RUN_AS_NODE"]);
const COMMAND_FINISHED_OSC_CONTENT = "633;D";
/** How long an `insert` waits for a shell that never says its prompt is ready. */
const COMMAND_INSERT_READY_FALLBACK_MS = 1_500;
/** How long an `insert` waits for a shell that does say so (zsh, fish, PowerShell). */
const COMMAND_INSERT_READY_TIMEOUT_MS = 15_000;
/** Shells that announce their prompt, so an insert never types blind into them. */
const PROMPT_SIGNALING_SHELLS: ReadonlySet<string> = new Set(["zsh", "fish", "pwsh", "powershell"]);
/** Insert points kept per tab for "send output" after an insert. */
const MAX_INSERT_MARKS_PER_SESSION = 20;
/** Shells that can run a POSIX command line with `-i -c`. */
const POSIX_RUN_SHELLS: ReadonlySet<string> = new Set([
  "zsh",
  "bash",
  "sh",
  "dash",
  "ksh",
  "mksh",
  "yash",
  "ash",
]);
// PowerShell cmdlets can run entirely inside the shell process. Mark prompt
// completion directly, and repair the wrapper if prompt tooling replaces it.
// Capture each wrapped prompt inside a closure (`GetNewClosure()`) and guard
// re-entrancy so tools like Python `venv` (`_old_virtual_prompt`) or `conda`
// that save and invoke the previous `prompt` never trigger infinite mutual
// recursion (`Call depth overflow`).
const POWERSHELL_PROMPT_HOOK =
  "function global:__threadlinesMakePrompt($inner) { " +
  "{ if ($global:__threadlinesInPrompt) { return & $inner }; " +
  "$global:__threadlinesInPrompt = $true; try { " +
  "$threadlinesPrompt = & $inner; " +
  "[Console]::Write(([char]27).ToString() + ']633;D' + ([char]7).ToString()); " +
  "$threadlinesPrompt } finally { $global:__threadlinesInPrompt = $false } }.GetNewClosure() }; " +
  "$global:__threadlinesPromptWrapper = __threadlinesMakePrompt $function:prompt; " +
  "Set-Item Function:\\global:prompt $global:__threadlinesPromptWrapper; " +
  "Register-EngineEvent -SourceIdentifier PowerShell.OnIdle -Action { " +
  "if ($function:prompt -ne $global:__threadlinesPromptWrapper) { " +
  "$global:__threadlinesPromptWrapper = __threadlinesMakePrompt $function:prompt; " +
  "Set-Item Function:\\global:prompt $global:__threadlinesPromptWrapper; " +
  "[Console]::Write(([char]27).ToString() + ']633;D' + ([char]7).ToString()) " +
  "} } | Out-Null";
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

class TerminalSubprocessCheckError extends Schema.TaggedError<TerminalSubprocessCheckError>()(
  "TerminalSubprocessCheckError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    terminalPid: Schema.Number,
  },
) {}

class TerminalProcessSignalError extends Schema.TaggedError<TerminalProcessSignalError>()(
  "TerminalProcessSignalError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    signal: Schema.optional(Schema.Literals(["SIGTERM", "SIGKILL"])),
  },
) {}

interface TerminalSubprocessChecker {
  (terminalPid: number): Effect.Effect<boolean, TerminalSubprocessCheckError>;
}

interface ShellCandidate {
  shell: string;
  args?: string[];
  commandCompletionMarkersEnabled?: boolean;
  /** Variables for this spawn only, never kept as the session's environment. */
  extraEnv?: Record<string, string>;
}

interface TerminalStartInput {
  threadId: string;
  terminalId: string;
  cwd: string;
  worktreePath?: string | null;
  cols: number;
  rows: number;
  env?: Record<string, string>;
}

interface TerminalSessionState {
  threadId: string;
  terminalId: string;
  cwd: string;
  worktreePath: string | null;
  status: TerminalSessionStatus;
  pid: number | null;
  history: string;
  /** Newlines in `history`, kept as it changes so trimming needn't rescan it. */
  historyLineBreaks: number;
  pendingHistoryControlSequence: PendingHistoryControlSequence | null;
  pendingProcessEvents: Array<PendingProcessEvent>;
  pendingProcessEventIndex: number;
  processEventDrainRunning: boolean;
  exitCode: number | null;
  exitSignal: number | null;
  updatedAt: string;
  cols: number;
  rows: number;
  process: PtyProcess | null;
  unsubscribeData: (() => void) | null;
  unsubscribeExit: (() => void) | null;
  hasRunningSubprocess: boolean;
  runningSubprocessCommand: string | null;
  /** When polling first saw the running subprocess, so clients can show how
   *  long it has been going, including after they reconnect. */
  runningSubprocessStartedAt: string | null;
  submittedCommand: string | null;
  /**
   * The same line exactly as typed, when the input tracker could follow every
   * key: what "Run again" types after a restart. Null when it can't be sure.
   */
  submittedLine: string | null;
  commandGeneration: number;
  subprocessPollingArmed: boolean;
  consecutiveSubprocessIdlePolls: number;
  subprocessPoll: SubprocessPollSchedule;
  commandCompletionMarkersEnabled: boolean;
  /** True once the shell rendered its first prompt marker after spawn. */
  startupPromptMarkerSeen: boolean;
  terminalCommandInputState: TerminalCommandInputState;
  runtimeEnv: Record<string, string> | null;
  /**
   * Whether the shell's line editor is reading a line, from the bracketed
   * paste switch it sends (`ESC[?2004h` on at a prompt, `l` off when a line
   * is accepted). Null until the shell has sent either.
   */
  lineEditorActive: boolean | null;
  /**
   * The `commandGeneration` whose prompt turned `lineEditorActive` on.
   * Distinguishes a shell already back at its prompt from one that just
   * received Enter and has not turned its line editor off yet.
   */
  lineEditorPromptGeneration: number;
  /** Visible characters ever appended to history; `history` is the end of that stream. */
  historyAppendedTotal: number;
  /** Basename of the shell spawned last, e.g. `zsh`. */
  shellName: string | null;
  /** A suggested command this tab is carrying out. */
  commandRun: ActiveCommandRun | null;
  /** An `insert` the user pressed Enter on, followed until the command it started ends. */
  followedInsert: FollowedInsert | null;
  /**
   * The user's input reached this shell (keys or a paste; not the terminal's
   * own replies, nor a script Threadlines typed). Its folder, variables and
   * jobs may now be theirs, so no later command or script takes the tab over.
   * Reset per spawn.
   */
  typedIn: boolean;
  /** Held for a script whose caller picked this tab and has yet to type it. */
  scriptPending: boolean;
  /** A suggested command ran inside this shell itself (PowerShell's do), so it may have moved. */
  commandRanInShell: boolean;
  /** Where each `insert` went into this tab's history, for sending its output later. */
  insertMarks: Map<string, number>;
  /**
   * The viewer (one device's connection) using this tab: its size wins and
   * only it answers the terminal's queries. Null until a viewer claims it.
   */
  controllerId: string | null;
  /**
   * The size each viewer showing the tab last asked for, so the one that
   * takes control by typing gets its own size at once.
   */
  viewerSizes: Map<string, { readonly cols: number; readonly rows: number }>;
  /** Clients were told a command was entered and not yet seen running or done. */
  commandPendingPublished: boolean;
  /**
   * Part of the line being typed went in away from the shell's prompt (into
   * a program, or before the shell was back): it is no command to show.
   */
  lineOffPrompt: boolean;
  /** The unfinished line of output, read for a port that is taken (see portInUse.ts). */
  portScan: { tail: string };
  /** Ports already looked up for the command of `portsSeenGeneration`. */
  portsSeen: Set<number>;
  portsSeenGeneration: number;
  /** Bumped whenever the tab's port notice stops applying (portNotices.ts). */
  portRevision: number;
  /** A port the tab's last command said is taken, while something holds it. */
  portInUse: PortNotice | null;
}

interface ActiveCommandRun {
  readonly runId: string;
  readonly mode: "run" | "insert";
  readonly command: string;
  /** The process it belongs to; a restart spawns another, which never gets its writes. */
  pid: number | null;
  /** `starting` until spawned (run) or typed in (insert); then `running` or `waiting`. */
  phase: "starting" | "running" | "waiting";
  /** When its process started. */
  startedAt: string | null;
  /** A `run`'s raw output so far, end kept; collected from its start marker on. */
  output: string;
  outputClipped: boolean;
  /** The wrapper's start marker arrived: what follows is the command's output. */
  outputStarted: boolean;
  /** VT key sequence that triggers an armed PowerShell PSReadLine `insert` hook. */
  powershellInsertTrigger: string | null;
  /**
   * Prompt invariants checked right before writing an `insert` to the PTY so
   * typing that arrives while a shell boots or before write cannot be clobbered.
   */
  readonly insertGuard: {
    readonly commandGeneration: number;
    readonly untyped: boolean;
  } | null;
}

/**
 * An `insert` after the user's Enter. The tab is theirs from then on, like any
 * line they type; the run only watches for the command it started to end, to
 * report its output. PowerShell's prompt marker says so. A POSIX shell that
 * switches its line editor on and off says when it reads a line again, and
 * the process table then says whether that is its own prompt (the shell is
 * the terminal's foreground job again) or a program in front of it that reads
 * lines too (a REPL, ssh, a nested shell). A shell that says neither is done
 * once polling sees nothing run under it.
 */
interface FollowedInsert {
  readonly runId: string;
  /** The shell it was entered in; a restart spawns another. */
  readonly pid: number;
  /** When Enter was pressed. */
  readonly startedAt: string;
  /** The tab's command generation from that Enter on. */
  readonly generation: number;
  /**
   * The shell reports its line editor, so the command ends only after it is
   * back on: idle polls alone would end a builtin still waiting for input
   * (`read`).
   */
  readonly promptSignals: boolean;
  /** The line editor came back on since that Enter. */
  promptBack: boolean;
  /**
   * A line was entered before the line editor came back: maybe typed ahead
   * for the shell, which takes it the moment its prompt is back (and runs it
   * in front, so the process table can't tell that prompt from a program),
   * or maybe an answer to the command (a password).
   */
  typedAhead: boolean;
  /**
   * Where the first prompt after a line typed ahead began, while the line
   * editor stays on there and nobody types: switching off then means the
   * shell took the queued line, so the command ended at that prompt.
   */
  queuedLinePromptAt: number | null;
}

/** A followed insert ending: what the tab showed from the insert on, rendered off the drain loop. */
interface FollowedInsertEnd {
  readonly kind: "finished" | "interrupted";
  readonly insert: FollowedInsert;
  /** Null when the tab kept nothing from the insert on. */
  readonly output: InsertOutput | null;
}

/** What a tab showed from an insert on, raw. */
interface InsertOutput {
  readonly raw: string;
  /** The tab's history no longer reaches back to the insert. */
  readonly clipped: boolean;
  readonly cols: number;
}

/** When the process-table poll next looks at a terminal, and why sooner. */
interface SubprocessPollSchedule {
  delayMs: number;
  nextPollAtMs: number;
  lastOutputAtMs: number;
  outputSincePoll: boolean;
  /** Polls spent looking for the name of a command recalled from history. */
  commandLookupPolls: number;
}

interface PendingHistoryControlSequence {
  data: string;
  commandGeneration: number;
}

interface PersistHistoryRequest {
  history: string;
  version: number;
}

type PendingProcessEvent =
  | { type: "output"; data: string; commandGeneration: number }
  | { type: "exit"; event: PtyExitEvent };

/** A suggested command's run ending, decided while draining and published after. */
interface CommandRunEnd {
  readonly kind: "finished" | "interrupted";
  readonly run: ActiveCommandRun;
  readonly exitCode: number | null;
  readonly cols: number;
}

type DrainProcessEventAction =
  | { type: "idle" }
  | {
      type: "output";
      /** The time on this chunk's event, the same as the session's after it. */
      createdAt: string;
      threadId: string;
      terminalId: string;
      history: string | null;
      data: string;
      commandFinished: boolean;
      runEnd: CommandRunEnd | null;
      /** A followed insert whose command the prompt just reported done. */
      insertEnd: FollowedInsertEnd | null;
      /** A followed insert whose shell's line editor just came back on, and where. */
      insertAtPrompt: { insert: FollowedInsert; endAt: number } | null;
      /** An `insert` whose shell just reached its prompt. */
      insertReady: string | null;
      /** Ports this chunk says are taken, not yet looked up for this command. */
      portsInUse: ReadonlyArray<PortInUseMention>;
      commandGeneration: number;
      portRevision: number;
      /** The line typed for the command running now, when known. */
      typedCommand: string | null;
    }
  | {
      type: "exit";
      process: PtyProcess | null;
      threadId: string;
      terminalId: string;
      exitCode: number | null;
      exitSignal: number | null;
      runEnd: CommandRunEnd | null;
      insertEnd: FollowedInsertEnd | null;
    };

/** `now`, or a millisecond past `previous` when the clock has not moved on. */
function laterThan(previous: string, now: string): string {
  if (now > previous) return now;
  const previousMs = Date.parse(previous);
  return Number.isFinite(previousMs) ? new Date(previousMs + 1).toISOString() : now;
}

function appendRunOutput(run: ActiveCommandRun, text: string): void {
  if (text.length === 0) return;
  const next = `${run.output}${text}`;
  if (next.length > COMMAND_RUN_CAPTURE_LIMIT) {
    run.output = next.slice(next.length - COMMAND_RUN_CAPTURE_LIMIT);
    run.outputClipped = true;
  } else {
    run.output = next;
  }
}

/**
 * What the tab has shown since an insert went in, up to `endAt` (a position
 * in everything it ever showed) or now; null when it never went into this tab.
 */
function insertOutputOf(
  session: TerminalSessionState,
  runId: string,
  endAt?: number,
): InsertOutput | null {
  const mark = session.insertMarks.get(runId);
  if (mark === undefined) return null;
  const base = session.historyAppendedTotal - session.history.length;
  return {
    raw: session.history.slice(
      Math.max(0, mark - base),
      endAt === undefined ? undefined : Math.max(0, endAt - base),
    ),
    clipped: mark < base,
    cols: session.cols,
  };
}

/** Takes the followed insert of this shell, if any, to end it. */
function takeFollowedInsert(session: TerminalSessionState, pid: number): FollowedInsert | null {
  const followed = session.followedInsert;
  if (followed === null || followed.pid !== pid) return null;
  session.followedInsert = null;
  return followed;
}

/** A `run` is the tab's only activity while it lasts; clear it when the run ends. */
function clearRunActivity(session: TerminalSessionState): void {
  session.commandPendingPublished = false;
  session.hasRunningSubprocess = false;
  session.runningSubprocessCommand = null;
  session.runningSubprocessStartedAt = null;
  session.submittedCommand = null;
  session.submittedLine = null;
  session.subprocessPollingArmed = false;
  session.consecutiveSubprocessIdlePolls = 0;
  session.terminalCommandInputState = createTerminalCommandInputState();
  session.lineOffPrompt = false;
}

interface TerminalManagerState {
  sessions: Map<string, TerminalSessionState>;
  killFibers: Map<PtyProcess, Fiber.Fiber<void, never>>;
}

function snapshot(session: TerminalSessionState): TerminalSessionSnapshot {
  return {
    threadId: session.threadId,
    terminalId: session.terminalId,
    cwd: session.cwd,
    worktreePath: session.worktreePath,
    status: session.status,
    pid: session.pid,
    // With the start of an escape sequence still waiting for its end, so a
    // client drawing this snapshot gets the whole sequence once the next
    // chunk (which only carries the rest) arrives.
    history: `${session.history}${session.pendingHistoryControlSequence?.data ?? ""}`,
    exitCode: session.exitCode,
    exitSignal: session.exitSignal,
    updatedAt: session.updatedAt,
  };
}

function cleanupProcessHandles(session: TerminalSessionState): void {
  session.unsubscribeData?.();
  session.unsubscribeData = null;
  session.unsubscribeExit?.();
  session.unsubscribeExit = null;
}

function enqueueProcessEvent(
  session: TerminalSessionState,
  expectedPid: number,
  event: PendingProcessEvent,
): boolean {
  if (!session.process || session.status !== "running" || session.pid !== expectedPid) {
    return false;
  }

  session.pendingProcessEvents.push(event);
  if (session.processEventDrainRunning) {
    return false;
  }

  session.processEventDrainRunning = true;
  return true;
}

function defaultShellResolver(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === "win32") {
    return "pwsh.exe";
  }
  return env.SHELL ?? "bash";
}

function normalizeShellCommand(
  value: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  if (platform === "win32") {
    return trimmed;
  }

  const firstToken = trimmed.split(/\s+/g)[0]?.trim();
  if (!firstToken) return null;
  return firstToken.replace(/^['"]|['"]$/g, "");
}

function basenameForPlatform(command: string, platform: NodeJS.Platform): string {
  const normalized =
    platform === "win32" ? command.replaceAll("/", "\\") : command.replaceAll("\\", "/");
  const parts = normalized
    .split(platform === "win32" ? /\\+/ : /\/+/)
    .filter((part) => part.length > 0);
  return parts.at(-1) ?? normalized;
}

function compactTerminalActivityCommand(command: string | null | undefined): string | null {
  return command ? normalizeTerminalActivityCommand(command) : null;
}

function buildProcessRowsByParent(rows: ReadonlyArray<ProcessRow>): Map<number, ProcessRow[]> {
  const rowsByParent = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const children = rowsByParent.get(row.ppid) ?? [];
    children.push(row);
    rowsByParent.set(row.ppid, children);
  }
  for (const children of rowsByParent.values()) {
    children.sort((left, right) => left.pid - right.pid);
  }
  return rowsByParent;
}

function findTerminalSubprocessCommand(
  rowsByParent: ReadonlyMap<number, ReadonlyArray<ProcessRow>>,
  terminalPid: number,
): string | null {
  const queue = [...(rowsByParent.get(terminalPid) ?? [])];
  const visited = new Set<number>();

  while (queue.length > 0) {
    const row = queue.shift();
    if (!row || visited.has(row.pid)) continue;
    visited.add(row.pid);

    const command = compactTerminalActivityCommand(row.command);
    if (command !== null) {
      return command;
    }

    queue.push(...(rowsByParent.get(row.pid) ?? []));
  }

  return null;
}

function joinWindowsPath(...parts: ReadonlyArray<string>): string {
  return parts
    .map((part, index) => {
      if (index === 0) return part.replace(/[\\/]+$/g, "");
      return part.replace(/^[\\/]+|[\\/]+$/g, "");
    })
    .filter((part) => part.length > 0)
    .join("\\");
}

function shellCandidateFromCommand(
  command: string | null,
  platform: NodeJS.Platform = process.platform,
): ShellCandidate | null {
  if (!command || command.length === 0) return null;
  const shellName = basenameForPlatform(command, platform).toLowerCase();
  if (platform === "win32" && (shellName === "pwsh.exe" || shellName === "powershell.exe")) {
    return {
      shell: command,
      args: ["-NoLogo", "-NoExit", "-Command", POWERSHELL_PROMPT_HOOK],
      commandCompletionMarkersEnabled: true,
    };
  }
  if (platform !== "win32" && shellName === "zsh") {
    return { shell: command, args: ["-o", "nopromptsp"] };
  }
  return { shell: command };
}

function windowsSystemRoot(env: NodeJS.ProcessEnv): string {
  return env.SystemRoot?.trim() || env.windir?.trim() || "C:\\Windows";
}

function windowsPowerShellPath(env: NodeJS.ProcessEnv): string {
  return joinWindowsPath(
    windowsSystemRoot(env),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

function windowsCmdPath(env: NodeJS.ProcessEnv): string {
  return joinWindowsPath(windowsSystemRoot(env), "System32", "cmd.exe");
}

function formatShellCandidate(candidate: ShellCandidate): string {
  if (!candidate.args || candidate.args.length === 0) return candidate.shell;
  return `${candidate.shell} ${candidate.args.join(" ")}`;
}

function uniqueShellCandidates(candidates: Array<ShellCandidate | null>): ShellCandidate[] {
  const seen = new Set<string>();
  const ordered: ShellCandidate[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const key = formatShellCandidate(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(candidate);
  }
  return ordered;
}

function resolveShellCandidates(
  shellResolver: () => string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ShellCandidate[] {
  const requested = shellCandidateFromCommand(
    normalizeShellCommand(shellResolver(), platform),
    platform,
  );

  if (platform === "win32") {
    return uniqueShellCandidates([
      requested,
      shellCandidateFromCommand("pwsh.exe", platform),
      shellCandidateFromCommand(windowsPowerShellPath(env), platform),
      shellCandidateFromCommand("powershell.exe", platform),
      shellCandidateFromCommand(env.ComSpec ?? null, platform),
      shellCandidateFromCommand(windowsCmdPath(env), platform),
      shellCandidateFromCommand("cmd.exe", platform),
    ]);
  }

  return uniqueShellCandidates([
    requested,
    shellCandidateFromCommand(normalizeShellCommand(env.SHELL, platform), platform),
    shellCandidateFromCommand("/bin/zsh", platform),
    shellCandidateFromCommand("/bin/bash", platform),
    shellCandidateFromCommand("/bin/sh", platform),
    shellCandidateFromCommand("zsh", platform),
    shellCandidateFromCommand("bash", platform),
    shellCandidateFromCommand("sh", platform),
  ]);
}

/**
 * Shells to spawn a `run` with, in the order a normal tab would try them. A
 * POSIX command runs in the first POSIX shell, then execs the user's own
 * shell so the tab carries on as usual (a fish user still ends up in fish).
 * A PowerShell command runs in PowerShell only, on Windows.
 */
function planCommandRunCandidates(
  candidates: ReadonlyArray<ShellCandidate>,
  input: {
    readonly dialect: "posix" | "powershell";
    readonly command: string;
    readonly runId: string;
  },
  platform: NodeJS.Platform,
): { readonly candidates: ShellCandidate[] } | { readonly error: string } {
  const runEnv = (shell: string) => ({
    [COMMAND_RUN_ENV.command]: input.command,
    [COMMAND_RUN_ENV.runId]: input.runId,
    [COMMAND_RUN_ENV.shell]: shell,
  });
  const nameOf = (candidate: ShellCandidate) =>
    basenameForPlatform(candidate.shell, platform)
      .toLowerCase()
      .replace(/\.exe$/, "");

  if (input.dialect === "powershell") {
    if (platform !== "win32") {
      return { error: "PowerShell commands run only on a Windows computer." };
    }
    const shells = candidates.filter((candidate) =>
      ["pwsh", "powershell"].includes(nameOf(candidate)),
    );
    if (shells.length === 0) {
      return { error: "Threadlines can only run commands directly in PowerShell." };
    }
    return {
      candidates: shells.map((candidate) => ({
        shell: candidate.shell,
        args: [
          "-NoLogo",
          "-NoExit",
          "-Command",
          `${POWERSHELL_PROMPT_HOOK}; ${POWERSHELL_COMMAND_RUN_WRAPPER}`,
        ],
        commandCompletionMarkersEnabled: true,
        extraEnv: runEnv(candidate.shell),
      })),
    };
  }

  if (platform === "win32") {
    return { error: "This command is written for macOS or Linux shells." };
  }
  const preferred = candidates[0];
  const runners = candidates.filter((candidate) => POSIX_RUN_SHELLS.has(nameOf(candidate)));
  if (!preferred || runners.length === 0) {
    return { error: "Threadlines found no zsh, bash or sh to run this command in." };
  }
  const preferredIsPosix = POSIX_RUN_SHELLS.has(nameOf(preferred));
  return {
    candidates: runners.map((runner) => {
      const after = preferredIsPosix ? runner : preferred;
      return {
        shell: runner.shell,
        args: [...(runner.args ?? []), "-i", "-c", posixCommandRunWrapper(after.args ?? [])],
        extraEnv: runEnv(after.shell),
      };
    }),
  };
}

/**
 * Shells to spawn an `insert` with. Multi-line or tab-containing commands on
 * Windows PowerShell get a one-shot PSReadLine hook so they land in the prompt
 * buffer without executing (Windows ConPTY does not emit bracketed paste).
 * Plain single-line commands skip the hook and type directly at the prompt.
 */
function planCommandInsertCandidates(
  candidates: ReadonlyArray<ShellCandidate>,
  input: {
    readonly dialect: "posix" | "powershell";
    readonly command: string;
    readonly runId: string;
  },
  platform: NodeJS.Platform,
): ShellCandidate[] | undefined {
  if (
    platform !== "win32" ||
    input.dialect !== "powershell" ||
    (!input.command.includes("\n") && !input.command.includes("\t"))
  ) {
    return undefined;
  }
  const nameOf = (candidate: ShellCandidate) =>
    basenameForPlatform(candidate.shell, platform)
      .toLowerCase()
      .replace(/\.exe$/, "");
  return candidates.map((candidate) =>
    ["pwsh", "powershell"].includes(nameOf(candidate))
      ? {
          shell: candidate.shell,
          args: [
            "-NoLogo",
            "-NoExit",
            "-Command",
            `${POWERSHELL_PROMPT_HOOK}; ${POWERSHELL_COMMAND_INSERT_WRAPPER}`,
          ],
          commandCompletionMarkersEnabled: true,
          extraEnv: {
            [COMMAND_RUN_ENV.command]: input.command,
            [COMMAND_RUN_ENV.runId]: input.runId,
          },
        }
      : candidate,
  );
}

function isRetryableShellSpawnError(error: PtySpawnError): boolean {
  const queue: unknown[] = [error];
  const seen = new Set<unknown>();
  const messages: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || seen.has(current)) {
      continue;
    }
    seen.add(current);

    if (typeof current === "string") {
      messages.push(current);
      continue;
    }

    if (current instanceof Error) {
      messages.push(current.message);
      if (current.cause) {
        queue.push(current.cause);
      }
      continue;
    }

    if (typeof current === "object") {
      const value = current as { message?: unknown; cause?: unknown };
      if (typeof value.message === "string") {
        messages.push(value.message);
      }
      if (value.cause) {
        queue.push(value.cause);
      }
    }
  }

  const message = messages.join(" ").toLowerCase();
  return (
    message.includes("posix_spawnp failed") ||
    message.includes("enoent") ||
    message.includes("not found") ||
    message.includes("file not found") ||
    message.includes("no such file")
  );
}

function countLineBreaks(text: string): number {
  let count = 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    count += 1;
  }
  return count;
}

/**
 * Where kept history may start at or after `from` so it doesn't begin in the
 * middle of something: after a newline, at a carriage return (a redraw starts
 * there), or at an escape sequence. Plain text can be cut anywhere.
 */
function safeHistoryCut(history: string, from: number): number {
  const end = Math.min(history.length, from + 65_536);
  for (let index = from; index < end; index += 1) {
    const codePoint = history.charCodeAt(index);
    if (codePoint === 0x0a) return index + 1;
    if (codePoint === 0x0d || codePoint === 0x1b) return index;
  }
  return from;
}

interface KeptHistory {
  readonly history: string;
  /** Newlines in `history`. */
  readonly lineBreaks: number;
}

/** The end of `history` that fits in `maxLines` lines and `maxChars` characters. */
function trimHistory(kept: KeptHistory, maxLines: number, maxChars: number): KeptHistory {
  let { history, lineBreaks } = kept;
  const lines = lineBreaks + (history.length > 0 && !history.endsWith("\n") ? 1 : 0);
  if (lines > maxLines) {
    let drop = lines - maxLines;
    let start = 0;
    while (drop > 0) {
      const next = history.indexOf("\n", start);
      if (next === -1) break;
      start = next + 1;
      drop -= 1;
    }
    lineBreaks -= countLineBreaks(history.slice(0, start));
    history = history.slice(start);
  }
  if (history.length > maxChars) {
    const start = safeHistoryCut(history, history.length - maxChars);
    lineBreaks -= countLineBreaks(history.slice(0, start));
    history = history.slice(start);
  }
  return { history, lineBreaks };
}

function capHistory(history: string, maxLines: number, maxChars: number): string {
  return trimHistory({ history, lineBreaks: countLineBreaks(history) }, maxLines, maxChars).history;
}

function isCsiFinalByte(codePoint: number): boolean {
  return codePoint >= 0x40 && codePoint <= 0x7e;
}

function shouldStripCsiSequence(body: string, finalByte: string): boolean {
  if (finalByte === "n") {
    return true;
  }
  if (finalByte === "R" && /^[0-9;?]*$/.test(body)) {
    return true;
  }
  if (finalByte === "c" && /^[>0-9;?]*$/.test(body)) {
    return true;
  }
  return false;
}

function shouldStripOscSequence(content: string): boolean {
  return (
    content === COMMAND_FINISHED_OSC_CONTENT ||
    parseCommandRunMarker(content) !== null ||
    /^(10|11|12);(?:\?|rgb:)/.test(content)
  );
}

/** `ESC[?2004h` / `ESC[?2004l`: the shell's line editor starting or done reading a line. */
function lineEditorSignalOf(body: string, finalByte: string): boolean | null {
  if (finalByte !== "h" && finalByte !== "l") return null;
  if (!body.startsWith("?") || !body.slice(1).split(";").includes("2004")) return null;
  return finalByte === "h";
}

function stripStringTerminator(value: string): string {
  if (value.endsWith("\u001b\\")) {
    return value.slice(0, -2);
  }
  const lastCharacter = value.at(-1);
  if (lastCharacter === "\u0007" || lastCharacter === "\u009c") {
    return value.slice(0, -1);
  }
  return value;
}

function findStringTerminatorIndex(input: string, start: number): number | null {
  for (let index = start; index < input.length; index += 1) {
    const codePoint = input.charCodeAt(index);
    if (codePoint === 0x07 || codePoint === 0x9c) {
      return index + 1;
    }
    if (codePoint === 0x1b && input.charCodeAt(index + 1) === 0x5c) {
      return index + 2;
    }
  }
  return null;
}

function isEscapeIntermediateByte(codePoint: number): boolean {
  return codePoint >= 0x20 && codePoint <= 0x2f;
}

function isEscapeFinalByte(codePoint: number): boolean {
  return codePoint >= 0x30 && codePoint <= 0x7e;
}

function findEscapeSequenceEndIndex(input: string, start: number): number | null {
  let cursor = start;
  while (cursor < input.length && isEscapeIntermediateByte(input.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor >= input.length) {
    return null;
  }
  return isEscapeFinalByte(input.charCodeAt(cursor)) ? cursor + 1 : start + 1;
}

function sanitizeTerminalHistoryChunk(
  pendingControlSequence: PendingHistoryControlSequence | null,
  data: string,
  commandGeneration: number,
): {
  visibleText: string;
  pendingControlSequence: PendingHistoryControlSequence | null;
  commandFinishedGenerations: number[];
  /** Line editor on/off switches, in order. */
  lineEditorSignals: boolean[];
  /** The length of visible text before each of `lineEditorSignals`. */
  lineEditorSignalOffsets: number[];
  /** End-of-run markers, with the length of visible text before each. */
  runMarkers: Array<CommandRunMarker & { visibleOffset: number }>;
} {
  const pendingData = pendingControlSequence?.data ?? "";
  const input = `${pendingData}${data}`;
  let visibleText = "";
  const commandFinishedGenerations: number[] = [];
  const lineEditorSignals: boolean[] = [];
  const lineEditorSignalOffsets: number[] = [];
  const runMarkers: Array<CommandRunMarker & { visibleOffset: number }> = [];
  let index = 0;

  const generationAt = (offset: number) =>
    pendingControlSequence !== null && offset < pendingData.length
      ? pendingControlSequence.commandGeneration
      : commandGeneration;

  const result = (pendingStartIndex: number | null) => {
    const nextPendingData = pendingStartIndex === null ? "" : input.slice(pendingStartIndex);
    return {
      visibleText,
      pendingControlSequence:
        nextPendingData.length > 0
          ? {
              data: nextPendingData,
              commandGeneration: generationAt(pendingStartIndex ?? input.length),
            }
          : null,
      commandFinishedGenerations,
      lineEditorSignals,
      lineEditorSignalOffsets,
      runMarkers,
    };
  };

  const append = (value: string) => {
    visibleText += value;
  };

  while (index < input.length) {
    const codePoint = input.charCodeAt(index);

    if (codePoint === 0x1b) {
      const nextCodePoint = input.charCodeAt(index + 1);
      if (Number.isNaN(nextCodePoint)) {
        return result(index);
      }

      if (nextCodePoint === 0x5b) {
        let cursor = index + 2;
        while (cursor < input.length) {
          if (isCsiFinalByte(input.charCodeAt(cursor))) {
            const sequence = input.slice(index, cursor + 1);
            const body = input.slice(index + 2, cursor);
            const lineEditorSignal = lineEditorSignalOf(body, input[cursor] ?? "");
            if (lineEditorSignal !== null) {
              lineEditorSignals.push(lineEditorSignal);
              lineEditorSignalOffsets.push(visibleText.length);
            }
            if (!shouldStripCsiSequence(body, input[cursor] ?? "")) {
              append(sequence);
            }
            index = cursor + 1;
            break;
          }
          cursor += 1;
        }
        if (cursor >= input.length) {
          return result(index);
        }
        continue;
      }

      if (
        nextCodePoint === 0x5d ||
        nextCodePoint === 0x50 ||
        nextCodePoint === 0x5e ||
        nextCodePoint === 0x5f
      ) {
        const terminatorIndex = findStringTerminatorIndex(input, index + 2);
        if (terminatorIndex === null) {
          return result(index);
        }
        const sequence = input.slice(index, terminatorIndex);
        const content = stripStringTerminator(input.slice(index + 2, terminatorIndex));
        if (nextCodePoint === 0x5d && content === COMMAND_FINISHED_OSC_CONTENT) {
          commandFinishedGenerations.push(generationAt(index));
        }
        const runMarker = nextCodePoint === 0x5d ? parseCommandRunMarker(content) : null;
        if (runMarker !== null) {
          runMarkers.push({ ...runMarker, visibleOffset: visibleText.length });
        }
        if (nextCodePoint !== 0x5d || !shouldStripOscSequence(content)) {
          append(sequence);
        }
        index = terminatorIndex;
        continue;
      }

      const escapeSequenceEndIndex = findEscapeSequenceEndIndex(input, index + 1);
      if (escapeSequenceEndIndex === null) {
        return result(index);
      }
      append(input.slice(index, escapeSequenceEndIndex));
      index = escapeSequenceEndIndex;
      continue;
    }

    if (codePoint === 0x9b) {
      let cursor = index + 1;
      while (cursor < input.length) {
        if (isCsiFinalByte(input.charCodeAt(cursor))) {
          const sequence = input.slice(index, cursor + 1);
          const body = input.slice(index + 1, cursor);
          const lineEditorSignal = lineEditorSignalOf(body, input[cursor] ?? "");
          if (lineEditorSignal !== null) {
            lineEditorSignals.push(lineEditorSignal);
            lineEditorSignalOffsets.push(visibleText.length);
          }
          if (!shouldStripCsiSequence(body, input[cursor] ?? "")) {
            append(sequence);
          }
          index = cursor + 1;
          break;
        }
        cursor += 1;
      }
      if (cursor >= input.length) {
        return result(index);
      }
      continue;
    }

    if (codePoint === 0x9d || codePoint === 0x90 || codePoint === 0x9e || codePoint === 0x9f) {
      const terminatorIndex = findStringTerminatorIndex(input, index + 1);
      if (terminatorIndex === null) {
        return result(index);
      }
      const sequence = input.slice(index, terminatorIndex);
      const content = stripStringTerminator(input.slice(index + 1, terminatorIndex));
      if (codePoint === 0x9d && content === COMMAND_FINISHED_OSC_CONTENT) {
        commandFinishedGenerations.push(generationAt(index));
      }
      const runMarker = codePoint === 0x9d ? parseCommandRunMarker(content) : null;
      if (runMarker !== null) {
        runMarkers.push({ ...runMarker, visibleOffset: visibleText.length });
      }
      if (codePoint !== 0x9d || !shouldStripOscSequence(content)) {
        append(sequence);
      }
      index = terminatorIndex;
      continue;
    }

    const plainStart = index;
    index += 1;
    while (index < input.length) {
      const nextCode = input.charCodeAt(index);
      if (
        nextCode === 0x1b ||
        nextCode === 0x9b ||
        nextCode === 0x9d ||
        nextCode === 0x90 ||
        nextCode === 0x9e ||
        nextCode === 0x9f
      ) {
        break;
      }
      index += 1;
    }
    append(input.slice(plainStart, index));
  }

  return result(null);
}

export function legacySafeThreadId(threadId: string): string {
  return threadId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function toSafeThreadId(threadId: string): string {
  return `terminal_${Base64Url.encode(threadId)}`;
}

function toSafeTerminalId(terminalId: string): string {
  return Base64Url.encode(terminalId);
}

function toSessionKey(threadId: string, terminalId: string): string {
  return `${threadId}\u0000${terminalId}`;
}

function shouldExcludeTerminalEnvKey(key: string): boolean {
  const normalizedKey = key.toUpperCase();
  if (normalizedKey.startsWith("THREADLINES_")) {
    return true;
  }
  if (normalizedKey.startsWith("BADCODE_")) {
    return true;
  }
  if (normalizedKey.startsWith("T3CODE_")) {
    return true;
  }
  if (normalizedKey.startsWith("VITE_")) {
    return true;
  }
  return TERMINAL_ENV_BLOCKLIST.has(normalizedKey);
}

function isPathEnvKey(key: string): boolean {
  return key.toUpperCase() === "PATH";
}

function pathListDelimiter(platform: NodeJS.Platform): string {
  return platform === "win32" ? ";" : ":";
}

function pathEnvKey(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (env.PATH !== undefined) return "PATH";
  if (platform === "win32") {
    if (env.Path !== undefined) return "Path";
    if (env.path !== undefined) return "path";
  }
  return "PATH";
}

function localNodeModulesBinPath(root: string, platform: NodeJS.Platform): string | null {
  const trimmedRoot = root.trim();
  if (trimmedRoot.length === 0) return null;
  if (platform === "win32") {
    return joinWindowsPath(trimmedRoot, "node_modules", ".bin");
  }
  return `${trimmedRoot.replace(/\/+$/g, "")}/node_modules/.bin`;
}

function pathDedupeKey(pathEntry: string, platform: NodeJS.Platform): string {
  const normalizedEntry = platform === "win32" ? pathEntry.replaceAll("/", "\\") : pathEntry;
  return platform === "win32" ? normalizedEntry.toLowerCase() : normalizedEntry;
}

function appendUniquePathEntry(
  entries: string[],
  seen: Set<string>,
  pathEntry: string | null | undefined,
  platform: NodeJS.Platform,
): void {
  if (!pathEntry) return;
  const trimmedEntry = pathEntry.trim();
  if (trimmedEntry.length === 0) return;
  const dedupeKey = pathDedupeKey(trimmedEntry, platform);
  if (seen.has(dedupeKey)) return;
  seen.add(dedupeKey);
  entries.push(trimmedEntry);
}

function localProjectBinPathEntries(input: {
  cwd: string;
  worktreePath?: string | null;
  runtimeEnv?: Record<string, string> | null;
  platform: NodeJS.Platform;
}): string[] {
  const entries: string[] = [];
  const seen = new Set<string>();
  const appendRoot = (root: string | null | undefined) =>
    appendUniquePathEntry(
      entries,
      seen,
      root ? localNodeModulesBinPath(root, input.platform) : null,
      input.platform,
    );

  appendRoot(input.cwd);
  appendRoot(input.worktreePath);
  appendRoot(input.runtimeEnv?.THREADLINES_WORKTREE_PATH);
  appendRoot(input.runtimeEnv?.THREADLINES_PROJECT_ROOT);
  return entries;
}

function mergeTerminalPath(input: {
  spawnEnv: NodeJS.ProcessEnv;
  baseEnv: NodeJS.ProcessEnv;
  runtimePath: string | null;
  runtimePathKey: string | null;
  cwd: string;
  worktreePath?: string | null;
  runtimeEnv?: Record<string, string> | null;
  platform: NodeJS.Platform;
}): void {
  const delimiter = pathListDelimiter(input.platform);
  const basePathKey = pathEnvKey(input.baseEnv, input.platform);
  const finalPathKey = input.runtimePathKey ?? pathEnvKey(input.spawnEnv, input.platform);
  const basePath = input.baseEnv[basePathKey];
  const entries = localProjectBinPathEntries(input);
  const seen = new Set(entries.map((entry) => pathDedupeKey(entry, input.platform)));

  for (const pathValue of [input.runtimePath, basePath]) {
    if (!pathValue) continue;
    for (const pathEntry of pathValue.split(delimiter)) {
      appendUniquePathEntry(entries, seen, pathEntry, input.platform);
    }
  }

  if (entries.length === 0) return;
  for (const key of Object.keys(input.spawnEnv)) {
    if (isPathEnvKey(key) && key !== finalPathKey) {
      delete input.spawnEnv[key];
    }
  }
  input.spawnEnv[finalPathKey] = entries.join(delimiter);
}

function createTerminalSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  runtimeEnv?: Record<string, string> | null,
  options?: {
    cwd?: string;
    worktreePath?: string | null;
    platform?: NodeJS.Platform;
  },
): NodeJS.ProcessEnv {
  const spawnEnv: NodeJS.ProcessEnv = {};
  // First, while the server's marker is still there to say what it added:
  // the filter below drops every THREADLINES_ variable.
  for (const [key, value] of Object.entries(withUsualCommandLookup(baseEnv))) {
    if (value === undefined) continue;
    if (shouldExcludeTerminalEnvKey(key)) continue;
    spawnEnv[key] = value;
  }
  let runtimePath: string | null = null;
  let runtimePathKey: string | null = null;
  if (runtimeEnv) {
    for (const [key, value] of Object.entries(runtimeEnv)) {
      if (isPathEnvKey(key)) {
        runtimePath = value;
        runtimePathKey = key;
        continue;
      }
      spawnEnv[key] = value;
    }
  }
  if (options?.cwd) {
    mergeTerminalPath({
      spawnEnv,
      baseEnv,
      runtimePath,
      runtimePathKey,
      cwd: options.cwd,
      ...(options.worktreePath !== undefined ? { worktreePath: options.worktreePath } : {}),
      ...(runtimeEnv !== undefined ? { runtimeEnv } : {}),
      platform: options.platform ?? process.platform,
    });
  } else if (runtimePath !== null) {
    spawnEnv[runtimePathKey ?? pathEnvKey(spawnEnv, options?.platform ?? process.platform)] =
      runtimePath;
  }
  return spawnEnv;
}

function normalizedRuntimeEnv(
  env: Record<string, string> | undefined,
): Record<string, string> | null {
  if (!env) return null;
  const entries = Object.entries(env);
  if (entries.length === 0) return null;
  return Object.fromEntries(entries.toSorted(([left], [right]) => left.localeCompare(right)));
}

/** A tab before its shell spawns. */
function createSessionState(input: {
  readonly threadId: string;
  readonly terminalId: string;
  readonly cwd: string;
  readonly worktreePath: string | null;
  readonly history: string;
  readonly createdAt: string;
  readonly cols: number;
  readonly rows: number;
  readonly env: Record<string, string> | undefined;
  readonly subprocessPoll: SubprocessPollSchedule;
}): TerminalSessionState {
  return {
    threadId: input.threadId,
    terminalId: input.terminalId,
    cwd: input.cwd,
    worktreePath: input.worktreePath,
    status: "starting",
    pid: null,
    history: input.history,
    historyLineBreaks: countLineBreaks(input.history),
    pendingHistoryControlSequence: null,
    pendingProcessEvents: [],
    pendingProcessEventIndex: 0,
    processEventDrainRunning: false,
    exitCode: null,
    exitSignal: null,
    updatedAt: input.createdAt,
    cols: input.cols,
    rows: input.rows,
    process: null,
    unsubscribeData: null,
    unsubscribeExit: null,
    hasRunningSubprocess: false,
    runningSubprocessCommand: null,
    runningSubprocessStartedAt: null,
    submittedCommand: null,
    submittedLine: null,
    commandGeneration: 0,
    subprocessPollingArmed: false,
    consecutiveSubprocessIdlePolls: 0,
    subprocessPoll: input.subprocessPoll,
    commandCompletionMarkersEnabled: false,
    startupPromptMarkerSeen: false,
    terminalCommandInputState: createTerminalCommandInputState(),
    runtimeEnv: normalizedRuntimeEnv(input.env),
    lineEditorActive: null,
    lineEditorPromptGeneration: -1,
    historyAppendedTotal: input.history.length,
    shellName: null,
    commandRun: null,
    followedInsert: null,
    insertMarks: new Map(),
    typedIn: false,
    scriptPending: false,
    commandRanInShell: false,
    controllerId: null,
    viewerSizes: new Map(),
    commandPendingPublished: false,
    lineOffPrompt: false,
    portScan: { tail: "" },
    portsSeen: new Set(),
    portsSeenGeneration: 0,
    portRevision: 0,
    portInUse: null,
  };
}

/**
 * A live tab nothing has claimed: its shell is up, nothing the user typed or
 * a script started may still be running (polling clears that a few checks
 * after it ends), nothing was typed in it and no suggested command ran inside
 * it. Free when, in addition, no other process lives on its terminal (see
 * `takeIfFree`).
 */
function isTabUnclaimed(
  session: TerminalSessionState,
): session is TerminalSessionState & { pid: number } {
  return (
    session.status === "running" &&
    session.process !== null &&
    session.pid !== null &&
    session.commandRun === null &&
    !session.hasRunningSubprocess &&
    !session.subprocessPollingArmed &&
    !session.typedIn &&
    !session.scriptPending &&
    !session.commandRanInShell
  );
}

/** Whether no partial draft or untracked edits sit on the shell's prompt line. */
function hasCleanPromptLine(session: TerminalSessionState): boolean {
  const line = session.terminalCommandInputState;
  return (
    line.draft.length === 0 &&
    line.inexact !== true &&
    line.pasting !== true &&
    !session.lineOffPrompt
  );
}

type LiveInsertCandidateState =
  | "none"
  | "booting"
  | "ready"
  | "ready-if-foreground"
  | "ready-needs-foreground";

/**
 * Whether a live shell can take a `Put in terminal` (`insert`) command at its
 * own prompt without restarting its process.
 */
function liveInsertState(
  session: TerminalSessionState,
  input: Pick<TerminalCommandRunInput, "command" | "cwd">,
  runtimeEnv: Record<string, string> | null,
  needsInsertWrapper: boolean,
): LiveInsertCandidateState {
  if (
    needsInsertWrapper ||
    session.status !== "running" ||
    session.process === null ||
    session.pid === null ||
    session.commandRun !== null ||
    session.followedInsert !== null ||
    session.scriptPending ||
    session.hasRunningSubprocess ||
    session.cwd !== input.cwd ||
    !Equal.equals(session.runtimeEnv, runtimeEnv) ||
    !hasCleanPromptLine(session)
  ) {
    return "none";
  }

  const multilineOrTab = input.command.includes("\n") || input.command.includes("\t");

  if (session.commandCompletionMarkersEnabled) {
    if (multilineOrTab || session.commandPendingPublished) return "none";
    if (session.startupPromptMarkerSeen) return "ready";
    return !session.typedIn && session.commandGeneration === 0 && !session.subprocessPollingArmed
      ? "booting"
      : "none";
  }

  if (session.lineEditorActive === false) return "none";

  if (session.lineEditorActive === true) {
    if (!session.subprocessPollingArmed && !session.commandPendingPublished) {
      return "ready-if-foreground";
    }
    return session.lineEditorPromptGeneration === session.commandGeneration
      ? "ready-needs-foreground"
      : "none";
  }

  // `lineEditorActive === null`: shell has not signaled a bracketed-paste prompt.
  // Without prompt signals we cannot tell an idle prompt from a running shell
  // builtin (e.g. `read`), so only an untouched shell can accept a live insert.
  if (
    session.typedIn ||
    session.commandGeneration !== 0 ||
    session.subprocessPollingArmed ||
    session.commandPendingPublished
  ) {
    return "none";
  }
  if (PROMPT_SIGNALING_SHELLS.has(session.shellName ?? "")) {
    return "booting";
  }
  if (multilineOrTab) return "none";
  return session.history.length > 0 ? "ready-if-foreground" : "booting";
}

// Built from the escape and bell characters so the pattern itself holds no
// control codes: the reports a terminal sends on its own (cursor position,
// device attributes, status, mode and window reports, focus in and out,
// keyboard flags) and its string replies (OSC colors, DCS).
const REPLY_ESC = String.fromCharCode(0x1b);
const REPLY_BEL = String.fromCharCode(0x07);
const TERMINAL_REPLY_PATTERN = new RegExp(
  [
    `${REPLY_ESC}\\[[?>=]?[0-9;]*\\$?[RcnytIO]`,
    `${REPLY_ESC}\\[\\?[0-9;]*u`,
    `${REPLY_ESC}\\][^${REPLY_BEL}${REPLY_ESC}]*(?:${REPLY_BEL}|${REPLY_ESC}\\\\)`,
    `${REPLY_ESC}P[^${REPLY_ESC}]*${REPLY_ESC}\\\\`,
  ].join("|"),
  "g",
);

// Shift/Ctrl/Alt+F3 (`ESC[1;2R` to `ESC[1;8R`) reads exactly like a cursor
// report from the first row, so it always counts as typing.
const MODIFIED_F3_PATTERN = new RegExp(`${REPLY_ESC}\\[1;[2-8]R`);

/** Input that is only the terminal answering the shell, not anyone typing. */
function isTerminalReplyOnly(data: string): boolean {
  if (MODIFIED_F3_PATTERN.test(data)) return false;
  return data.replace(TERMINAL_REPLY_PATTERN, "").length === 0;
}

/** Inspects and signals the shell's descendant processes; injectable for tests. */
export interface TerminalProcessTreeControl {
  readonly listDescendants: (rootPid: number) => ReadonlyArray<number>;
  /** What else stopping this shell would touch; null when that can't be known. */
  readonly listTerminalProcesses: (shellPid: number) => ReadonlyArray<number> | null;
  readonly signal: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
  /** SIGINT to a whole process group, as Ctrl+C sends the job in front. */
  readonly interruptGroup: (pgid: number) => void;
  readonly isAlive: (pid: number) => boolean;
}

const defaultProcessTreeControl: TerminalProcessTreeControl = {
  listDescendants: listDescendantProcessIds,
  listTerminalProcesses: listTerminalProcessIds,
  signal: signalProcessSilently,
  interruptGroup: (pgid) => signalProcessSilently(-pgid, "SIGINT"),
  isAlive: isProcessAlive,
};

interface TerminalManagerOptions {
  logsDir: string;
  /**
   * Hides watched keys in a run's rendered output before it is cut to its
   * tail, so a cut can't leave part of one.
   */
  scrubText?: (text: string, options?: { readonly cutTail?: boolean }) => string;
  historyLineLimit?: number;
  historyCharLimit?: number;
  persistDebounceMs?: number;
  ptyAdapter: PtyAdapterShape;
  shellResolver?: () => string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  subprocessChecker?: TerminalSubprocessChecker;
  processRowsReader?: (
    platform: NodeJS.Platform,
  ) => Effect.Effect<ReadonlyArray<ProcessRow>, Error>;
  /** What listens on these TCP ports (see readListeningPortRows). */
  listeningPortReader?: (
    ports: ReadonlyArray<number>,
  ) => Effect.Effect<ReadonlyArray<ListeningPortRow>, Error>;
  /**
   * The process table, read afresh: who holds a port is worked out from it,
   * and a listener seconds old isn't in a cached copy. `processRowsReader`
   * may be cached.
   */
  freshProcessRowsReader?: (
    platform: NodeJS.Platform,
  ) => Effect.Effect<ReadonlyArray<ProcessRow>, Error>;
  /** Current OS working directories by PID (see readProcessCwds); injectable for tests. */
  processCwdsReader?: (pids: ReadonlyArray<number>) => Effect.Effect<ReadonlyMap<number, string>>;
  /** The variables a shell in this folder gets because the folder is a worktree. */
  worktreeEnvironment?: (
    cwd: string,
    projectRoot: string | undefined,
  ) => Effect.Effect<Record<string, string>>;
  /** This server's pid: a port it holds is named as Threadlines. */
  serverPid?: number;
  subprocessPollIntervalMs?: number;
  processKillGraceMs?: number;
  maxRetainedInactiveSessions?: number;
  processTree?: TerminalProcessTreeControl;
}

const LEGACY_TERMINAL_EVENT_TYPES: ReadonlySet<string> = new Set([
  "started",
  "output",
  "exited",
  "error",
  "cleared",
  "restarted",
  "activity",
]);

/** The events older clients understand (they subscribe without a mode). */
function isLegacyTerminalEvent(event: TerminalStreamEvent): event is TerminalEvent {
  return LEGACY_TERMINAL_EVENT_TYPES.has(event.type);
}

/**
 * The `metadata` stream's view of an event: no output, and snapshots without
 * their history (a `thread` stream carries those to the device showing it).
 */
function metadataView(event: TerminalStreamEvent): TerminalStreamEvent | null {
  switch (event.type) {
    case "output":
    case "cleared":
    case "subscribed":
    case "resync":
      return null;
    case "started":
    case "restarted":
      return { ...event, snapshot: { ...event.snapshot, history: "" } };
    default:
      return event;
  }
}

/** One tab in a thread's list, as kept on disk. */
interface CatalogTab {
  readonly terminalId: string;
  readonly number: number;
  readonly createdAt: string;
  /** The folder its shell last started in. */
  cwd: string | null;
  /**
   * The line typed at its prompt that runs now. Saved as it changes, so a
   * server that stops (even by crashing) leaves word of it behind.
   */
  runningCommand: string | null;
  /** What `runningCommand` was when the server last stopped: offered to run again. */
  interruptedCommand: string | null;
}

const TerminalCatalogFile = Schema.Struct({
  version: Schema.Literal(1),
  threadId: Schema.String,
  tabs: Schema.Array(
    Schema.Struct({
      terminalId: Schema.String,
      number: Schema.Int,
      createdAt: Schema.String,
      cwd: Schema.NullOr(Schema.String),
      runningCommand: Schema.optional(Schema.NullOr(Schema.String)),
      interruptedCommand: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});
const decodeTerminalCatalogFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(TerminalCatalogFile),
);

export const CATALOG_FILE_SUFFIX = ".tabs.json";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeSafeId(encoded: string): string | null {
  if (encoded.length === 0) return null;
  const decoded = Base64Url.decodeString(encoded);
  if (decoded._tag === "Failure") return null;
  const value = decoded.success;
  // Only a canonical encoding of printable text is an id we wrote.
  if (Base64Url.encode(value) !== encoded || !/^[\x20-\x7e]+$/.test(value)) return null;
  return value;
}

/**
 * The thread and tab a history file belongs to (`terminal_<thread>.log` for
 * the first tab, `terminal_<thread>_<tab>.log` for others). Both parts are
 * base64url, which can itself contain `_`; thread ids are UUIDs, so the split
 * that gives one wins, else the first split that decodes.
 */
export function historyFileOwner(
  fileName: string,
): { readonly threadId: string; readonly terminalId: string } | null {
  // The oldest name, `<thread>.log`, kept the first tab's history with other
  // characters as `_`: a thread id (a UUID) comes through it unchanged.
  const legacy = /^(.+)\.log$/.exec(fileName)?.[1];
  if (legacy !== undefined && UUID_PATTERN.test(legacy)) {
    return { threadId: legacy, terminalId: DEFAULT_TERMINAL_ID };
  }
  const match = /^terminal_(.+)\.log$/.exec(fileName);
  if (!match) return null;
  const rest = match[1]!;
  const candidates: Array<{ threadId: string; terminalId: string }> = [];
  const whole = decodeSafeId(rest);
  if (whole !== null) candidates.push({ threadId: whole, terminalId: DEFAULT_TERMINAL_ID });
  for (let index = rest.indexOf("_"); index !== -1; index = rest.indexOf("_", index + 1)) {
    const threadId = decodeSafeId(rest.slice(0, index));
    const terminalId = decodeSafeId(rest.slice(index + 1));
    if (threadId !== null && terminalId !== null) candidates.push({ threadId, terminalId });
  }
  return (
    candidates.find((candidate) => UUID_PATTERN.test(candidate.threadId)) ?? candidates[0] ?? null
  );
}

/** The lowest number no tab of the list has. */
function nextTabNumber(tabs: ReadonlyArray<CatalogTab>): number {
  const taken = new Set(tabs.map((tab) => tab.number));
  let number = 1;
  while (taken.has(number)) number += 1;
  return number;
}

const makeTerminalManager = Effect.fn("makeTerminalManager")(function* () {
  const { terminalLogsDir } = yield* ServerConfig;
  const ptyAdapter = yield* PtyAdapter;
  const processSnapshot = yield* ProcessSnapshot;
  const secretScrubber = yield* SecretScrubber;
  const worktreePorts = yield* WorktreePorts;
  return yield* makeTerminalManagerWithOptions({
    logsDir: terminalLogsDir,
    worktreeEnvironment: (cwd, projectRoot) => worktreePorts.environmentFor({ cwd, projectRoot }),
    scrubText: (text, options) => secretScrubber.scrubText(text, options).text,
    ptyAdapter,
    processRowsReader: () => processSnapshot.readTree,
  });
});

export const makeTerminalManagerWithOptions = Effect.fn("makeTerminalManagerWithOptions")(
  function* (options: TerminalManagerOptions) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const context = yield* Effect.context<never>();
    const runFork = Effect.runForkWith(context);

    const logsDir = options.logsDir;
    const scrubText = options.scrubText ?? ((text: string) => text);
    /**
     * A run's rendered output as it reaches the thread: keys hidden, then cut
     * to its tail. `live`: read while it may still be printing, so a tail
     * that could be the start of a key goes too.
     */
    const runOutputOf = (rendered: string, clipped: boolean, live = false) =>
      clipCommandOutput(scrubText(rendered, { cutTail: live }), clipped);
    const historyLineLimit = options.historyLineLimit ?? DEFAULT_HISTORY_LINE_LIMIT;
    const historyCharLimit = options.historyCharLimit ?? DEFAULT_HISTORY_CHAR_LIMIT;
    const persistDebounceMs = options.persistDebounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS;
    const setHistory = (session: TerminalSessionState, history: string) => {
      session.history = history;
      session.historyLineBreaks = countLineBreaks(history);
    };
    // Adds what a tab printed to its kept history, and trims it once it is
    // well past a limit (not on every chunk: trimming scans the history).
    const appendHistory = (session: TerminalSessionState, text: string) => {
      session.history += text;
      session.historyLineBreaks += countLineBreaks(text);
      if (
        session.historyLineBreaks + 1 > historyLineLimit * (1 + HISTORY_TRIM_SLACK) + 1 ||
        session.history.length > historyCharLimit * (1 + HISTORY_TRIM_SLACK)
      ) {
        const kept = trimHistory(
          { history: session.history, lineBreaks: session.historyLineBreaks },
          historyLineLimit,
          historyCharLimit,
        );
        session.history = kept.history;
        session.historyLineBreaks = kept.lineBreaks;
      }
    };
    const platform = options.platform ?? process.platform;
    const baseEnv = options.env ?? process.env;
    const shellResolver = options.shellResolver ?? (() => defaultShellResolver(platform, baseEnv));
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const subprocessChecker = options.subprocessChecker ?? null;
    const processRowsReader =
      options.processRowsReader ??
      ((targetPlatform: NodeJS.Platform) =>
        readProcessRows(targetPlatform).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
        ));
    const listeningPortReader =
      options.listeningPortReader ??
      ((ports: ReadonlyArray<number>) =>
        readListeningPortRows(ports, undefined, platform).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
        ));
    const freshProcessRowsReader =
      options.freshProcessRowsReader ??
      ((targetPlatform: NodeJS.Platform) =>
        readProcessRows(targetPlatform).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
        ));
    const processCwdsReader =
      options.processCwdsReader ??
      ((pids: ReadonlyArray<number>) => Effect.promise(() => readProcessCwds(pids)));
    const serverPid = options.serverPid ?? process.pid;
    const subprocessPollIntervalMs =
      options.subprocessPollIntervalMs ?? DEFAULT_SUBPROCESS_POLL_INTERVAL_MS;
    const subprocessPollMaxDelayMs = subprocessPollIntervalMs * SUBPROCESS_POLL_BACKOFF_MAX_FACTOR;
    const subprocessOutputQuietMs = subprocessPollIntervalMs * SUBPROCESS_OUTPUT_QUIET_FACTOR;
    const freshSubprocessPollSchedule = (): SubprocessPollSchedule => ({
      delayMs: subprocessPollIntervalMs,
      nextPollAtMs: 0,
      lastOutputAtMs: 0,
      outputSincePoll: false,
      commandLookupPolls: 0,
    });
    // Whether a poll can still tell anything about this terminal. Where the
    // prompt reports finished commands, a poll cannot end the activity; it
    // can only name a command whose text the server did not see.
    const needsSubprocessPoll = (
      session: TerminalSessionState,
    ): session is TerminalSessionState & { pid: number } =>
      session.status === "running" &&
      Number.isInteger(session.pid) &&
      session.subprocessPollingArmed &&
      (!session.commandCompletionMarkersEnabled ||
        (session.runningSubprocessCommand === null &&
          session.subprocessPoll.commandLookupPolls < MARKER_COMMAND_LOOKUP_MAX_POLLS));
    const subprocessPollDue = (session: TerminalSessionState, nowMs: number) =>
      nowMs >= session.subprocessPoll.nextPollAtMs ||
      (session.subprocessPoll.outputSincePoll &&
        nowMs - session.subprocessPoll.lastOutputAtMs >= subprocessOutputQuietMs);
    const processKillGraceMs = options.processKillGraceMs ?? DEFAULT_PROCESS_KILL_GRACE_MS;
    const processTree = options.processTree ?? defaultProcessTreeControl;
    const maxRetainedInactiveSessions =
      options.maxRetainedInactiveSessions ?? DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS;

    yield* fileSystem.makeDirectory(logsDir, { recursive: true }).pipe(Effect.orDie);

    const managerStateRef = yield* SynchronizedRef.make<TerminalManagerState>({
      sessions: new Map(),
      killFibers: new Map(),
    });
    const threadLocksRef = yield* SynchronizedRef.make(new Map<string, Semaphore.Semaphore>());
    const terminalEventListeners = new Set<(event: TerminalStreamEvent) => Effect.Effect<void>>();
    const workerScope = yield* Scope.make("sequential");
    yield* Effect.addFinalizer(() => Scope.close(workerScope, Exit.void));

    const publishEvent = (event: TerminalStreamEvent): Effect.Effect<void> =>
      Effect.gen(function* () {
        for (const listener of terminalEventListeners) {
          yield* listener(event).pipe(Effect.ignoreCause({ log: true }));
        }
        // A shell started, ended or finished a command: a port it held may be free.
        if (
          event.type === "started" ||
          event.type === "restarted" ||
          event.type === "exited" ||
          (event.type === "activity" && !event.hasRunningSubprocess)
        ) {
          yield* portNotices.recheckSoon;
        }
      });

    const historyPath = (threadId: string, terminalId: string) => {
      const threadPart = toSafeThreadId(threadId);
      if (terminalId === DEFAULT_TERMINAL_ID) {
        return path.join(logsDir, `${threadPart}.log`);
      }
      return path.join(logsDir, `${threadPart}_${toSafeTerminalId(terminalId)}.log`);
    };

    const legacyHistoryPath = (threadId: string) =>
      path.join(logsDir, `${legacySafeThreadId(threadId)}.log`);

    const toTerminalHistoryError =
      (operation: "read" | "truncate" | "migrate", threadId: string, terminalId: string) =>
      (cause: unknown) =>
        new TerminalHistoryError({
          operation,
          threadId,
          terminalId,
          cause,
        });

    const readManagerState = SynchronizedRef.get(managerStateRef);

    const modifyManagerState = <A>(
      f: (state: TerminalManagerState) => readonly [A, TerminalManagerState],
    ) => SynchronizedRef.modify(managerStateRef, f);

    const portNotices = yield* makePortNotices<TerminalSessionState>({
      sessions: readManagerState.pipe(Effect.map((state) => [...state.sessions.values()])),
      publishTabs: (threadId) => Effect.suspend(() => publishTabs(threadId)),
      listeningPortReader,
      processRowsReader: freshProcessRowsReader(platform),
      processNameReader: (pid) =>
        platform === "win32"
          ? readWindowsProcessName(pid).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
            )
          : Effect.succeed(null),
      interruptGroup: processTree.interruptGroup,
      serverPid,
      scope: workerScope,
    });

    const getThreadSemaphore = (threadId: string) =>
      SynchronizedRef.modifyEffect(threadLocksRef, (current) => {
        const existing: Option.Option<Semaphore.Semaphore> = Option.fromNullishOr(
          current.get(threadId),
        );
        return Option.match(existing, {
          onNone: () =>
            Semaphore.make(1).pipe(
              Effect.map((semaphore) => {
                const next = new Map(current);
                next.set(threadId, semaphore);
                return [semaphore, next] as const;
              }),
            ),
          onSome: (semaphore) => Effect.succeed([semaphore, current] as const),
        });
      });

    const withThreadLock = <A, E, R>(
      threadId: string,
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      Effect.flatMap(getThreadSemaphore(threadId), (semaphore) => semaphore.withPermit(effect));

    const clearKillFiber = Effect.fn("terminal.clearKillFiber")(function* (
      process: PtyProcess | null,
    ) {
      if (!process) return;
      const fiber: Option.Option<Fiber.Fiber<void, never>> = yield* modifyManagerState<
        Option.Option<Fiber.Fiber<void, never>>
      >((state) => {
        const existing: Option.Option<Fiber.Fiber<void, never>> = Option.fromNullishOr(
          state.killFibers.get(process),
        );
        if (Option.isNone(existing)) {
          return [Option.none<Fiber.Fiber<void, never>>(), state] as const;
        }
        const killFibers = new Map(state.killFibers);
        killFibers.delete(process);
        return [existing, { ...state, killFibers }] as const;
      });
      if (Option.isSome(fiber)) {
        yield* Fiber.interrupt(fiber.value).pipe(Effect.ignore);
      }
    });

    const registerKillFiber = Effect.fn("terminal.registerKillFiber")(function* (
      process: PtyProcess,
      fiber: Fiber.Fiber<void, never>,
    ) {
      yield* modifyManagerState((state) => {
        const killFibers = new Map(state.killFibers);
        killFibers.set(process, fiber);
        return [undefined, { ...state, killFibers }] as const;
      });
    });

    const sweepDescendantProcesses = Effect.fn("terminal.sweepDescendantProcesses")(function* (
      descendantPids: ReadonlyArray<number>,
      threadId: string,
      terminalId: string,
    ) {
      yield* Effect.sleep(processKillGraceMs);
      const survivors = yield* Effect.sync(() => {
        const alive = descendantPids.filter((pid) => processTree.isAlive(pid));
        for (const pid of alive) {
          processTree.signal(pid, "SIGKILL");
        }
        return alive;
      });
      if (survivors.length > 0) {
        yield* Effect.logWarning("force-killed terminal descendant processes", {
          threadId,
          terminalId,
          pids: survivors,
        });
      }
    });

    const runKillEscalation = Effect.fn("terminal.runKillEscalation")(function* (
      process: PtyProcess,
      threadId: string,
      terminalId: string,
    ) {
      if (platform === "win32") {
        // node-pty throws on Windows whenever a signal is passed; a signal-less
        // kill terminates every process attached to the pty's console
        // (shell and child processes such as dev servers), so no escalation step.
        yield* Effect.try({
          try: () => process.kill(),
          catch: (cause) =>
            new TerminalProcessSignalError({
              message: "Failed to kill terminal console process tree.",
              cause,
            }),
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to kill terminal process", {
              threadId,
              terminalId,
              error: error.message,
            }),
          ),
        );
        return;
      }

      // Snapshot before signaling anything: the shell's descendants (dev
      // servers, build watchers, …) run in their own process groups, so
      // signaling the shell alone strands them — and once the shell dies
      // they reparent to pid 1 and can no longer be attributed.
      const descendantPids = yield* Effect.sync(() => processTree.listDescendants(process.pid));

      const terminated = yield* Effect.try({
        try: () => process.kill("SIGTERM"),
        catch: (cause) =>
          new TerminalProcessSignalError({
            message: "Failed to send SIGTERM to terminal process.",
            cause,
            signal: "SIGTERM",
          }),
      }).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("failed to kill terminal process", {
            threadId,
            terminalId,
            signal: "SIGTERM",
            error: error.message,
          }).pipe(Effect.as(false)),
        ),
      );

      if (descendantPids.length > 0) {
        yield* Effect.sync(() => {
          for (const pid of descendantPids) {
            processTree.signal(pid, "SIGTERM");
          }
        });
        // Swept in its own fiber: the shell usually exits promptly, which
        // interrupts this kill fiber before the grace period elapses.
        yield* sweepDescendantProcesses(descendantPids, threadId, terminalId).pipe(
          Effect.forkIn(workerScope),
        );
      }

      if (!terminated) {
        return;
      }

      yield* Effect.sleep(processKillGraceMs);

      yield* Effect.try({
        try: () => process.kill("SIGKILL"),
        catch: (cause) =>
          new TerminalProcessSignalError({
            message: "Failed to send SIGKILL to terminal process.",
            cause,
            signal: "SIGKILL",
          }),
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to force-kill terminal process", {
            threadId,
            terminalId,
            signal: "SIGKILL",
            error: error.message,
          }),
        ),
      );
    });

    const startKillEscalation = Effect.fn("terminal.startKillEscalation")(function* (
      process: PtyProcess,
      threadId: string,
      terminalId: string,
    ) {
      const fiber = yield* runKillEscalation(process, threadId, terminalId).pipe(
        Effect.ensuring(
          modifyManagerState((state) => {
            if (!state.killFibers.has(process)) {
              return [undefined, state] as const;
            }
            const killFibers = new Map(state.killFibers);
            killFibers.delete(process);
            return [undefined, { ...state, killFibers }] as const;
          }),
        ),
        Effect.forkIn(workerScope),
      );

      yield* registerKillFiber(process, fiber);
    });

    // Saving history: each tab waits out its own debounce (so one busy tab
    // never holds up the shared writer), then hands the newest copy to the
    // writer. Every copy carries a version, and the writer skips one older
    // than what it last wrote or deleted, so a save that lost a race never
    // overwrites newer history or brings back a deleted file.
    let persistVersion = 0;
    const writtenVersions = new Map<string, number>();
    const writtenHistoryByKey = new Map<string, string>();
    const UNAVAILABLE_WINDOWS_SHELL_TTL_MS = 5 * 60_000;
    const unavailableWindowsShells = new Map<string, number>();
    const pendingPersists = new Map<
      string,
      { history: string; version: number; timer: Fiber.Fiber<void, never> | null }
    >();

    const persistWorker = yield* makeKeyedCoalescingWorker<
      string,
      PersistHistoryRequest,
      never,
      never
    >({
      merge: (current, next) => (next.version >= current.version ? next : current),
      process: Effect.fn("terminal.persistHistoryWorker")(function* (sessionKey, request) {
        if (request.version <= (writtenVersions.get(sessionKey) ?? -1)) return;
        writtenVersions.set(sessionKey, request.version);
        const previousWritten = writtenHistoryByKey.get(sessionKey);
        if (previousWritten === request.history) return;

        const [threadId, terminalId] = sessionKey.split("\u0000");
        if (!threadId || !terminalId) {
          return;
        }

        const filePath = historyPath(threadId, terminalId);
        // Append only the new suffix when history grew monotonically instead of
        // hashing and rewriting up to 1 MiB from scratch on NTFS every 750 ms.
        const canAppend =
          previousWritten !== undefined &&
          previousWritten.length > 0 &&
          request.history.length > previousWritten.length &&
          request.history.startsWith(previousWritten);

        const wrote = yield* (
          canAppend
            ? fileSystem.writeFileString(filePath, request.history.slice(previousWritten.length), {
                flag: "a",
              })
            : fileSystem.writeFileString(filePath, request.history)
        ).pipe(
          Effect.as(true),
          Effect.catch((error) =>
            Effect.logWarning("failed to persist terminal history", {
              threadId,
              terminalId,
              error,
            }).pipe(Effect.as(false)),
          ),
        );
        if (wrote) {
          writtenHistoryByKey.set(sessionKey, request.history);
        } else {
          // A partial write may have altered disk contents; clear the cached
          // history so a subsequent Clear or retry always overwrites disk.
          writtenHistoryByKey.delete(sessionKey);
        }
      }),
    });

    /** Drops a tab's waiting save; returns it so the caller can write it now. */
    const takePendingPersist = (sessionKey: string) =>
      Effect.gen(function* () {
        const pending = pendingPersists.get(sessionKey);
        if (pending === undefined) return null;
        pendingPersists.delete(sessionKey);
        if (pending.timer !== null) yield* Fiber.interrupt(pending.timer);
        return pending;
      });

    const queuePersist = Effect.fn("terminal.queuePersist")(function* (
      threadId: string,
      terminalId: string,
      history: string,
    ) {
      const sessionKey = toSessionKey(threadId, terminalId);
      persistVersion += 1;
      const waiting = pendingPersists.get(sessionKey);
      if (waiting !== undefined) {
        waiting.history = history;
        waiting.version = persistVersion;
        return;
      }
      const pending = {
        history,
        version: persistVersion,
        timer: null as Fiber.Fiber<void, never> | null,
      };
      pendingPersists.set(sessionKey, pending);
      pending.timer = yield* Effect.sleep(persistDebounceMs).pipe(
        Effect.andThen(
          Effect.uninterruptible(
            Effect.suspend(() => {
              if (pendingPersists.get(sessionKey) !== pending) return Effect.void;
              pendingPersists.delete(sessionKey);
              return persistWorker.enqueue(sessionKey, {
                history: pending.history,
                version: pending.version,
              });
            }),
          ),
        ),
        Effect.forkIn(workerScope),
      );
    });

    /** Writes a tab's waiting save now and waits for every save of it to land. */
    const flushPersist = Effect.fn("terminal.flushPersist")(function* (
      threadId: string,
      terminalId: string,
    ) {
      const sessionKey = toSessionKey(threadId, terminalId);
      const pending = yield* takePendingPersist(sessionKey);
      if (pending !== null) {
        yield* persistWorker.enqueue(sessionKey, {
          history: pending.history,
          version: pending.version,
        });
      }
      yield* persistWorker.drainKey(sessionKey);
    });

    const persistHistory = Effect.fn("terminal.persistHistory")(function* (
      threadId: string,
      terminalId: string,
      history: string,
    ) {
      const sessionKey = toSessionKey(threadId, terminalId);
      yield* takePendingPersist(sessionKey);
      persistVersion += 1;
      yield* persistWorker.enqueue(sessionKey, { history, version: persistVersion });
      yield* persistWorker.drainKey(sessionKey);
    });

    /** No save of this tab may land after this point (its file is about to go). */
    const sealPersist = Effect.fn("terminal.sealPersist")(function* (sessionKey: string) {
      yield* takePendingPersist(sessionKey);
      persistVersion += 1;
      writtenVersions.set(sessionKey, persistVersion);
      writtenHistoryByKey.delete(sessionKey);
      yield* persistWorker.drainKey(sessionKey);
    });

    const readHistory = Effect.fn("terminal.readHistory")(function* (
      threadId: string,
      terminalId: string,
    ) {
      const nextPath = historyPath(threadId, terminalId);
      if (
        yield* fileSystem
          .exists(nextPath)
          .pipe(Effect.mapError(toTerminalHistoryError("read", threadId, terminalId)))
      ) {
        const raw = yield* fileSystem
          .readFileString(nextPath)
          .pipe(Effect.mapError(toTerminalHistoryError("read", threadId, terminalId)));
        const capped = capHistory(raw, historyLineLimit, historyCharLimit);
        if (capped !== raw) {
          yield* fileSystem
            .writeFileString(nextPath, capped)
            .pipe(Effect.mapError(toTerminalHistoryError("truncate", threadId, terminalId)));
        }
        return capped;
      }

      if (terminalId !== DEFAULT_TERMINAL_ID) {
        return "";
      }

      const legacyPath = legacyHistoryPath(threadId);
      if (
        !(yield* fileSystem
          .exists(legacyPath)
          .pipe(Effect.mapError(toTerminalHistoryError("migrate", threadId, terminalId))))
      ) {
        return "";
      }

      const raw = yield* fileSystem
        .readFileString(legacyPath)
        .pipe(Effect.mapError(toTerminalHistoryError("migrate", threadId, terminalId)));
      const capped = capHistory(raw, historyLineLimit, historyCharLimit);
      yield* fileSystem
        .writeFileString(nextPath, capped)
        .pipe(Effect.mapError(toTerminalHistoryError("migrate", threadId, terminalId)));
      yield* fileSystem.remove(legacyPath, { force: true }).pipe(
        Effect.catch((cleanupError) =>
          Effect.logWarning("failed to remove legacy terminal history", {
            threadId,
            error: cleanupError,
          }),
        ),
      );
      return capped;
    });

    const deleteHistory = Effect.fn("terminal.deleteHistory")(function* (
      threadId: string,
      terminalId: string,
    ) {
      yield* sealPersist(toSessionKey(threadId, terminalId));
      yield* fileSystem.remove(historyPath(threadId, terminalId), { force: true }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to delete terminal history", {
            threadId,
            terminalId,
            error,
          }),
        ),
      );
      if (terminalId === DEFAULT_TERMINAL_ID) {
        yield* fileSystem.remove(legacyHistoryPath(threadId), { force: true }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to delete terminal history", {
              threadId,
              terminalId,
              error,
            }),
          ),
        );
      }
    });

    const deleteAllHistoryForThread = Effect.fn("terminal.deleteAllHistoryForThread")(function* (
      threadId: string,
    ) {
      const keyPrefix = toSessionKey(threadId, "");
      for (const sessionKey of new Set([...pendingPersists.keys(), ...writtenVersions.keys()])) {
        if (sessionKey.startsWith(keyPrefix)) yield* sealPersist(sessionKey);
      }
      const threadPrefix = `${toSafeThreadId(threadId)}_`;
      const entries = yield* fileSystem
        .readDirectory(logsDir, { recursive: false })
        .pipe(Effect.catch(() => Effect.succeed([] as Array<string>)));
      yield* Effect.forEach(
        entries.filter(
          (name) =>
            name === `${toSafeThreadId(threadId)}.log` ||
            name === `${legacySafeThreadId(threadId)}.log` ||
            name.startsWith(threadPrefix),
        ),
        (name) =>
          fileSystem.remove(path.join(logsDir, name), { force: true }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to delete terminal histories for thread", {
                threadId,
                error,
              }),
            ),
          ),
        { discard: true },
      );
    });

    // Each thread's tab list: which tabs exist, their
    // numbers and folders, the same for every device. Read from disk the
    // first time it is needed; a thread whose history files predate tab lists
    // gets one built from them, so nobody loses a tab on upgrade. Changed only
    // with the thread's lock held.
    const catalogs = new Map<string, CatalogTab[]>();
    /**
     * How listed tabs ended whose sessions were let go to save memory (their
     * history is on disk). Gone when the tab closes or gets a session again.
     */
    const endedTabs = new Map<
      string,
      {
        readonly status: "exited" | "error";
        readonly exitCode: number | null;
        readonly exitSignal: number | null;
        readonly cwd: string;
        readonly worktreePath: string | null;
      }
    >();
    const catalogPath = (threadId: string) =>
      path.join(logsDir, `${toSafeThreadId(threadId)}${CATALOG_FILE_SUFFIX}`);

    const writeCatalog = Effect.fn("terminal.writeCatalog")(function* (threadId: string) {
      const tabs = catalogs.get(threadId) ?? [];
      yield* writeFileStringAtomically({
        filePath: catalogPath(threadId),
        contents: JSON.stringify({ version: 1, threadId, tabs }),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.catch((error) =>
          Effect.logWarning("failed to save terminal tab list", { threadId, error }),
        ),
      );
    });

    const loadCatalogs = Effect.gen(function* () {
      const entries = yield* fileSystem
        .readDirectory(logsDir)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const name of entries) {
        if (!name.endsWith(CATALOG_FILE_SUFFIX)) continue;
        const parsed = yield* fileSystem
          .readFileString(path.join(logsDir, name))
          .pipe(Effect.flatMap(decodeTerminalCatalogFile), Effect.option);
        if (Option.isNone(parsed)) continue;
        // A command still running when the server stopped was stopped with it.
        let interrupted = false;
        catalogs.set(
          parsed.value.threadId,
          parsed.value.tabs.map((tab) => {
            if (tab.runningCommand) interrupted = true;
            return {
              terminalId: tab.terminalId,
              number: tab.number,
              createdAt: tab.createdAt,
              cwd: tab.cwd,
              runningCommand: null,
              interruptedCommand: tab.runningCommand || tab.interruptedCommand || null,
            };
          }),
        );
        if (interrupted) yield* writeCatalog(parsed.value.threadId);
      }
      const found = new Map<string, Array<{ terminalId: string; createdMs: number }>>();
      for (const name of entries) {
        const owner = historyFileOwner(name);
        if (owner === null || catalogs.has(owner.threadId)) continue;
        // The first tab can have an old file beside its new one.
        if (found.get(owner.threadId)?.some((file) => file.terminalId === owner.terminalId)) {
          continue;
        }
        const info = yield* fileSystem.stat(path.join(logsDir, name)).pipe(Effect.option);
        const created = Option.isSome(info)
          ? Option.orElse(info.value.birthtime, () => info.value.mtime)
          : Option.none<Date>();
        const files = found.get(owner.threadId) ?? [];
        files.push({
          terminalId: owner.terminalId,
          createdMs: Option.match(created, { onNone: () => 0, onSome: (date) => date.getTime() }),
        });
        found.set(owner.threadId, files);
      }
      for (const [threadId, files] of found) {
        files.sort((left, right) =>
          left.terminalId === DEFAULT_TERMINAL_ID
            ? -1
            : right.terminalId === DEFAULT_TERMINAL_ID
              ? 1
              : left.createdMs - right.createdMs,
        );
        catalogs.set(
          threadId,
          files.map((file, index) => ({
            terminalId: file.terminalId,
            number: index + 1,
            createdAt: new Date(file.createdMs).toISOString(),
            cwd: null,
            runningCommand: null,
            interruptedCommand: null,
          })),
        );
        yield* writeCatalog(threadId);
      }
    });
    const ensureCatalogs = yield* Effect.cached(loadCatalogs);

    const catalogTabs = (threadId: string): ReadonlyArray<CatalogTab> =>
      catalogs.get(threadId) ?? [];

    /** Lists a tab the first time its shell starts. */
    const addCatalogTab = Effect.fn("terminal.addCatalogTab")(function* (
      threadId: string,
      terminalId: string,
      cwd: string,
    ) {
      yield* ensureCatalogs;
      const tabs = catalogTabs(threadId);
      if (tabs.some((tab) => tab.terminalId === terminalId)) return;
      catalogs.set(threadId, [
        ...tabs,
        {
          terminalId,
          number: nextTabNumber(tabs),
          createdAt: yield* nowIso,
          cwd,
          runningCommand: null,
          interruptedCommand: null,
        },
      ]);
      yield* writeCatalog(threadId);
    });

    const removeCatalogTab = Effect.fn("terminal.removeCatalogTab")(function* (
      threadId: string,
      terminalId: string,
    ) {
      yield* ensureCatalogs;
      endedTabs.delete(toSessionKey(threadId, terminalId));
      const tabs = catalogTabs(threadId);
      if (!tabs.some((tab) => tab.terminalId === terminalId)) return;
      catalogs.set(
        threadId,
        tabs.filter((tab) => tab.terminalId !== terminalId),
      );
      yield* writeCatalog(threadId);
    });

    /** Remembers the folder a listed tab's shell started in, for after a restart. */
    const noteCatalogCwd = Effect.fn("terminal.noteCatalogCwd")(function* (
      threadId: string,
      terminalId: string,
      cwd: string,
    ) {
      yield* ensureCatalogs;
      const tab = catalogTabs(threadId).find((entry) => entry.terminalId === terminalId);
      if (tab === undefined || tab.cwd === cwd) return;
      tab.cwd = cwd;
      yield* writeCatalog(threadId);
    });

    const tabsOf = (threadId: string, state: TerminalManagerState): TerminalTab[] =>
      catalogTabs(threadId).map((tab) => {
        const key = toSessionKey(threadId, tab.terminalId);
        const session = state.sessions.get(key);
        const ended = session === undefined ? endedTabs.get(key) : undefined;
        return {
          terminalId: tab.terminalId,
          number: tab.number,
          createdAt: tab.createdAt,
          cwd: session?.cwd ?? ended?.cwd ?? tab.cwd,
          status: session?.status ?? ended?.status ?? "stopped",
          exitCode: session?.exitCode ?? ended?.exitCode ?? null,
          exitSignal: session?.exitSignal ?? ended?.exitSignal ?? null,
          interruptedCommand: tab.interruptedCommand,
          portInUse: session === undefined ? null : portInUseView(session),
        };
      });

    const publishTabs = Effect.fn("terminal.publishTabs")(function* (threadId: string) {
      yield* ensureCatalogs;
      const state = yield* readManagerState;
      yield* publishEvent({
        type: "tabs",
        threadId,
        createdAt: yield* nowIso,
        tabs: tabsOf(threadId, state),
      });
    });

    let shuttingDown = false;

    /** The line typed at a tab's prompt that runs in it now, when known exactly. */
    const runningLineOf = (session: TerminalSessionState | null): string | null =>
      session !== null &&
      session.status === "running" &&
      session.hasRunningSubprocess &&
      session.commandRun === null
        ? session.submittedLine
        : null;

    /**
     * Brings a listed tab's saved commands up to date: what runs in it now
     * (read from the session when this runs, so updates that land out of
     * order still end right) and, when asked, forgets the one a restart
     * stopped.
     */
    const updateCatalogCommands = (
      threadId: string,
      terminalId: string,
      options?: { readonly forgetInterrupted?: boolean },
    ) =>
      withThreadLock(
        threadId,
        Effect.gen(function* () {
          if (shuttingDown) return;
          yield* ensureCatalogs;
          const tab = catalogTabs(threadId).find((entry) => entry.terminalId === terminalId);
          if (tab === undefined) return;
          const running = runningLineOf(Option.getOrNull(yield* getSession(threadId, terminalId)));
          const interrupted = options?.forgetInterrupted ? null : tab.interruptedCommand;
          if (tab.runningCommand === running && tab.interruptedCommand === interrupted) return;
          const interruptedChanged = tab.interruptedCommand !== interrupted;
          tab.runningCommand = running;
          tab.interruptedCommand = interrupted;
          yield* writeCatalog(threadId);
          if (interruptedChanged) yield* publishTabs(threadId);
        }),
      );

    /** {@link updateCatalogCommands} on its own, for callers that may hold the thread's lock. */
    const syncCatalogCommands = (
      threadId: string,
      terminalId: string,
      options?: { readonly forgetInterrupted?: boolean },
    ) =>
      updateCatalogCommands(threadId, terminalId, options).pipe(
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(workerScope),
        Effect.asVoid,
      );

    /** Whether a listed tab still offers to run again what a restart stopped. */
    const hasInterruptedCommand = (threadId: string, terminalId: string) =>
      catalogTabs(threadId).some(
        (tab) => tab.terminalId === terminalId && tab.interruptedCommand !== null,
      );

    const assertValidCwd = Effect.fn("terminal.assertValidCwd")(function* (cwd: string) {
      // On Windows a clear moves the folder aside for a moment.
      const stats = yield* holdWorktree(cwd, fileSystem.stat(cwd)).pipe(
        Effect.mapError(
          (cause) =>
            new TerminalCwdError({
              cwd,
              reason: cause.reason._tag === "NotFound" ? "notFound" : "statFailed",
              cause,
            }),
        ),
      );
      if (stats.type !== "Directory") {
        return yield* new TerminalCwdError({
          cwd,
          reason: "notDirectory",
        });
      }
    });

    const getSession = Effect.fn("terminal.getSession")(function* (
      threadId: string,
      terminalId: string,
    ): Effect.fn.Return<Option.Option<TerminalSessionState>> {
      return yield* Effect.map(readManagerState, (state) =>
        Option.fromNullishOr(state.sessions.get(toSessionKey(threadId, terminalId))),
      );
    });

    const requireSession = Effect.fn("terminal.requireSession")(function* (
      threadId: string,
      terminalId: string,
    ): Effect.fn.Return<TerminalSessionState, TerminalSessionLookupError> {
      return yield* Effect.flatMap(getSession(threadId, terminalId), (session) =>
        Option.match(session, {
          onNone: () =>
            Effect.fail(
              new TerminalSessionLookupError({
                threadId,
                terminalId,
              }),
            ),
          onSome: Effect.succeed,
        }),
      );
    });

    const sessionsForThread = Effect.fn("terminal.sessionsForThread")(function* (threadId: string) {
      return yield* readManagerState.pipe(
        Effect.map((state) =>
          [...state.sessions.values()].filter((session) => session.threadId === threadId),
        ),
      );
    });

    const evictInactiveSessionsIfNeeded = Effect.fn("terminal.evictInactiveSessionsIfNeeded")(
      function* () {
        const evicted = yield* modifyManagerState((state) => {
          const inactiveSessions = [...state.sessions.values()].filter(
            (session) => session.status !== "running",
          );
          if (inactiveSessions.length <= maxRetainedInactiveSessions) {
            return [[] as TerminalSessionState[], state] as const;
          }

          inactiveSessions.sort(
            (left, right) =>
              left.updatedAt.localeCompare(right.updatedAt) ||
              left.threadId.localeCompare(right.threadId) ||
              left.terminalId.localeCompare(right.terminalId),
          );

          const sessions = new Map(state.sessions);

          const toEvict = inactiveSessions.slice(
            0,
            inactiveSessions.length - maxRetainedInactiveSessions,
          );
          for (const session of toEvict) {
            const key = toSessionKey(session.threadId, session.terminalId);
            sessions.delete(key);
            writtenHistoryByKey.delete(key);
          }

          return [toEvict, { ...state, sessions }] as const;
        });
        // A tab still listed keeps how its shell ended: it shows ended, not
        // as a tab to start again.
        for (const session of evicted) {
          if (session.status !== "exited" && session.status !== "error") continue;
          if (!catalogTabs(session.threadId).some((tab) => tab.terminalId === session.terminalId)) {
            continue;
          }
          endedTabs.set(toSessionKey(session.threadId, session.terminalId), {
            status: session.status,
            exitCode: session.exitCode,
            exitSignal: session.exitSignal,
            cwd: session.cwd,
            worktreePath: session.worktreePath,
          });
        }
      },
    );

    const commandRunListeners = new Set<
      (update: TerminalCommandRunUpdate) => Effect.Effect<void>
    >();
    const publishRunUpdate = (update: TerminalCommandRunUpdate) =>
      Effect.gen(function* () {
        for (const listener of commandRunListeners) {
          yield* listener(update).pipe(Effect.ignoreCause({ log: true }));
        }
      });

    /** Renders what a `run` printed and reports how it ended, off the drain loop. */
    const endCommandRun = (end: CommandRunEnd) =>
      Effect.gen(function* () {
        const at = yield* nowIso;
        if (end.run.mode === "insert") {
          yield* publishRunUpdate({
            type: "interrupted",
            runId: end.run.runId,
            at,
            startedAt: end.run.startedAt,
            output: null,
          });
          return;
        }
        const rendered = yield* Effect.promise(() => renderTerminalText(end.run.output, end.cols));
        const output = runOutputOf(rendered, end.run.outputClipped);
        yield* publishRunUpdate(
          end.kind === "finished"
            ? {
                type: "finished",
                runId: end.run.runId,
                at,
                startedAt: end.run.startedAt,
                exitCode: end.exitCode,
                output,
              }
            : {
                type: "interrupted",
                runId: end.run.runId,
                at,
                startedAt: end.run.startedAt,
                output,
              },
        );
      }).pipe(Effect.forkIn(workerScope), Effect.asVoid);

    /**
     * Renders what the tab showed from an insert on and reports how the command
     * the user entered ended, off the drain loop. A shell can't say its exit
     * code, so a finished insert has none.
     */
    const endFollowedInsert = (end: FollowedInsertEnd) =>
      Effect.gen(function* () {
        const at = yield* nowIso;
        const { runId, startedAt } = end.insert;
        const captured = end.output;
        const output =
          captured === null
            ? null
            : runOutputOf(
                yield* Effect.promise(() => renderTerminalText(captured.raw, captured.cols)),
                captured.clipped,
              );
        yield* publishRunUpdate(
          end.kind === "finished"
            ? { type: "finished", runId, at, startedAt, exitCode: null, output: output ?? "" }
            : { type: "interrupted", runId, at, startedAt, output },
        );
      }).pipe(Effect.forkIn(workerScope), Effect.asVoid);

    /**
     * Whether a shell is its terminal's foreground job, from a fresh process
     * table (`+` in its state): no program it started runs in front of it.
     * Null where that can't be read (Windows, a failed read).
     */
    const shellInForeground = (pid: number) =>
      platform === "win32"
        ? Effect.succeed(null)
        : freshProcessRowsReader(platform).pipe(
            Effect.withTracerEnabled(false),
            Effect.map((rows) => {
              const row = rows.find((entry) => entry.pid === pid);
              return row === undefined ? null : row.status.includes("+");
            }),
            Effect.catch((reason) =>
              Effect.logWarning("failed to check the terminal's foreground job", {
                pid,
                reason,
              }).pipe(Effect.as(null)),
            ),
          );

    /**
     * The line editor came back on after an entered insert (at `endAt`): when
     * the shell is in front again, it is at its own prompt and the command is
     * over (a job it left in the background is not part of it). Otherwise a
     * program it started reads lines, and the next time the line editor comes
     * back on looks again. When the table can't be read, polling looks
     * instead (see publishSubprocessActivityIfChanged), armed again in case
     * it had stopped. PowerShell's prompt marker ends it there.
     */
    const checkFollowedInsertAtPrompt = (
      session: TerminalSessionState,
      insert: FollowedInsert,
      endAt: number,
    ) =>
      Effect.gen(function* () {
        if (platform === "win32") return;
        const inFront = yield* shellInForeground(insert.pid);
        if (session.followedInsert !== insert || session.pid !== insert.pid) return;
        if (inFront === null) {
          session.subprocessPollingArmed = true;
          session.consecutiveSubprocessIdlePolls = 0;
          session.subprocessPoll = freshSubprocessPollSchedule();
          return;
        }
        if (!inFront) return;
        const ended = takeFollowedInsert(session, insert.pid);
        if (ended === null) return;
        yield* endFollowedInsert({
          kind: "finished",
          insert: ended,
          output: insertOutputOf(session, ended.runId, endAt),
        });
      }).pipe(Effect.forkIn(workerScope), Effect.asVoid);

    /** Ends a followed insert when its shell stops, with what the tab showed until then. */
    const interruptFollowedInsert = (session: TerminalSessionState, pid: number | null) =>
      Effect.suspend(() => {
        const insert = pid === null ? null : takeFollowedInsert(session, pid);
        return insert === null
          ? Effect.void
          : endFollowedInsert({
              kind: "interrupted",
              insert,
              output: insertOutputOf(session, insert.runId),
            });
      });

    /**
     * Types a pending `insert` at the prompt of the process it was meant for:
     * as a bracketed paste when the line editor is reading (so no line runs
     * on its own), as plain text when it is one line, otherwise not at all.
     */
    const insertCommand = Effect.fn("terminal.insertCommand")(function* (
      session: TerminalSessionState,
      runId: string,
      pid: number,
    ) {
      const outcome = yield* Effect.sync((): "written" | "refused" | "busy" | "skipped" => {
        const run = session.commandRun;
        const process = session.process;
        if (
          run === null ||
          run.runId !== runId ||
          run.mode !== "insert" ||
          run.phase !== "starting" ||
          session.pid !== pid ||
          process === null ||
          session.status !== "running"
        ) {
          return "skipped";
        }
        if (
          !hasCleanPromptLine(session) ||
          (run.insertGuard !== null &&
            (session.commandGeneration !== run.insertGuard.commandGeneration ||
              (run.insertGuard.untyped && session.typedIn)))
        ) {
          session.commandRun = null;
          return "busy";
        }
        let writeData: string;
        let trackedData: string;
        if (run.powershellInsertTrigger !== null) {
          writeData = run.powershellInsertTrigger;
          trackedData = `\u001b[200~${run.command}\u001b[201~`;
        } else if (session.lineEditorActive === true) {
          writeData = `\u001b[200~${run.command}\u001b[201~`;
          trackedData = writeData;
        } else if (!run.command.includes("\n") && !run.command.includes("\t")) {
          writeData = run.command;
          trackedData = writeData;
        } else {
          session.commandRun = null;
          return "refused";
        }
        session.terminalCommandInputState = applyTerminalInputData(
          session.terminalCommandInputState,
          trackedData,
        ).state;
        run.phase = "waiting";
        session.insertMarks.set(runId, session.historyAppendedTotal);
        if (session.insertMarks.size > MAX_INSERT_MARKS_PER_SESSION) {
          const oldest = session.insertMarks.keys().next().value;
          if (oldest !== undefined) session.insertMarks.delete(oldest);
        }
        process.write(writeData);
        return "written";
      });
      if (outcome === "skipped") return;
      const at = yield* nowIso;
      yield* publishRunUpdate(
        outcome === "written"
          ? { type: "waiting", runId, at }
          : {
              type: "failed",
              runId,
              at,
              error:
                outcome === "busy"
                  ? "Someone started typing in that terminal tab, so the command didn't go in."
                  : "This terminal can't take a pasted command with more than one line.",
            },
      );
    });

    /** An insert whose shell never reached a prompt it announced gives up. */
    const abandonStuckInsert = Effect.fn("terminal.abandonStuckInsert")(function* (
      session: TerminalSessionState,
      runId: string,
      pid: number,
    ) {
      const abandoned = yield* Effect.sync(() => {
        const run = session.commandRun;
        if (run?.runId !== runId || run.phase !== "starting" || session.pid !== pid) return false;
        session.commandRun = null;
        return true;
      });
      if (!abandoned) return;
      yield* publishRunUpdate({
        type: "failed",
        runId,
        at: yield* nowIso,
        error: "The terminal didn't reach a prompt, so the command wasn't put in.",
      });
    });

    const drainProcessEvents = Effect.fn("terminal.drainProcessEvents")(function* (
      session: TerminalSessionState,
      expectedPid: number,
    ) {
      while (true) {
        const updatedAt = yield* nowIso;
        const nowMs = yield* Clock.currentTimeMillis;
        const action: DrainProcessEventAction = yield* Effect.sync(() => {
          if (session.pid !== expectedPid || !session.process || session.status !== "running") {
            session.pendingProcessEvents = [];
            session.pendingProcessEventIndex = 0;
            session.processEventDrainRunning = false;
            return { type: "idle" } as const;
          }

          const nextEvent = session.pendingProcessEvents[session.pendingProcessEventIndex];
          if (!nextEvent) {
            session.pendingProcessEvents = [];
            session.pendingProcessEventIndex = 0;
            session.processEventDrainRunning = false;
            return { type: "idle" } as const;
          }

          session.pendingProcessEventIndex += 1;
          const hasCommandCompletionOsc = (data: string) =>
            data.includes("\u001b]633;") || data.includes("\u009d633;");
          let eventData = nextEvent.type === "output" ? nextEvent.data : "";
          if (nextEvent.type === "output" && !hasCommandCompletionOsc(eventData)) {
            // Merge consecutive queued output chunks sharing the same command
            // generation so bursty PTY output (including ConPTY title/progress
            // OSCs) sanitizes and publishes once, while never merging past
            // OSC 633 command-completion markers.
            const MAX_COALESCED_OUTPUT_CHARS = 64 * 1024;
            while (session.pendingProcessEventIndex < session.pendingProcessEvents.length) {
              const queued = session.pendingProcessEvents[session.pendingProcessEventIndex];
              if (
                !queued ||
                queued.type !== "output" ||
                queued.commandGeneration !== nextEvent.commandGeneration ||
                hasCommandCompletionOsc(queued.data) ||
                eventData.length + queued.data.length > MAX_COALESCED_OUTPUT_CHARS
              ) {
                break;
              }
              eventData += queued.data;
              session.pendingProcessEventIndex += 1;
            }
          }
          if (session.pendingProcessEventIndex >= session.pendingProcessEvents.length) {
            session.pendingProcessEvents = [];
            session.pendingProcessEventIndex = 0;
          }

          if (nextEvent.type === "output") {
            session.subprocessPoll.lastOutputAtMs = nowMs;
            session.subprocessPoll.outputSincePoll = true;
            const sanitized = sanitizeTerminalHistoryChunk(
              session.pendingHistoryControlSequence,
              eventData,
              nextEvent.commandGeneration,
            );
            // A sequence that never ends (a broken program) is dropped
            // rather than held and rescanned with every chunk.
            session.pendingHistoryControlSequence =
              sanitized.pendingControlSequence !== null &&
              sanitized.pendingControlSequence.data.length > MAX_PENDING_CONTROL_SEQUENCE_CHARS
                ? null
                : sanitized.pendingControlSequence;
            let portsInUse: PortInUseMention[] = [];
            // Read before this chunk's end of a command clears it below.
            const typedCommand =
              session.commandRun?.command ??
              session.submittedCommand ??
              session.runningSubprocessCommand;
            if (sanitized.visibleText.length > 0) {
              appendHistory(session, sanitized.visibleText);
              session.historyAppendedTotal += sanitized.visibleText.length;
              // Output printed before the latest line was entered is the last
              // command's: no news about the one running now.
              if (nextEvent.commandGeneration !== session.commandGeneration) {
                session.portScan = { tail: "" };
              } else {
                if (session.portsSeenGeneration !== session.commandGeneration) {
                  // A new command: the last one's unfinished line is no part of it.
                  session.portsSeen.clear();
                  session.portScan = { tail: "" };
                  session.portsSeenGeneration = session.commandGeneration;
                }
                portsInUse = scanPortsInUse(session.portScan, sanitized.visibleText).filter(
                  (mention) => !session.portsSeen.has(mention.port),
                );
                for (const mention of portsInUse) session.portsSeen.add(mention.port);
              }
            }
            for (const signal of sanitized.lineEditorSignals) {
              session.lineEditorActive = signal;
              if (signal) {
                session.lineEditorPromptGeneration = nextEvent.commandGeneration;
              }
            }
            // An entered insert's shell switching its line editor in output
            // printed after that Enter (a line typed ahead since counts too).
            // Back on, it may be at its next prompt: checked right away, before
            // the user can start something else there. The output ends where
            // that prompt's line editor began.
            const followed = session.followedInsert;
            let insertAtPrompt: { insert: FollowedInsert; endAt: number } | null = null;
            let queuedLineTakenAt: number | null = null;
            const signals = sanitized.lineEditorSignals;
            if (
              followed !== null &&
              followed.pid === expectedPid &&
              signals.length > 0 &&
              nextEvent.commandGeneration >= followed.generation
            ) {
              const chunkStart = session.historyAppendedTotal - sanitized.visibleText.length;
              const firstOn = signals.indexOf(true);
              if (followed.queuedLinePromptAt !== null && signals[0] === false) {
                queuedLineTakenAt = followed.queuedLinePromptAt;
              } else if (firstOn >= 0) {
                const endAt = chunkStart + sanitized.lineEditorSignalOffsets[firstOn]!;
                const firstPrompt = !followed.promptBack;
                followed.promptBack = true;
                if (firstPrompt && followed.typedAhead && signals.slice(firstOn).includes(false)) {
                  queuedLineTakenAt = endAt;
                } else {
                  if (firstPrompt && followed.typedAhead) followed.queuedLinePromptAt = endAt;
                  insertAtPrompt = { insert: followed, endAt };
                }
              }
            }

            // A suggested command in this tab: a `run` collects its output up
            // to its own end marker; an `insert` waits for the first prompt.
            let runEnd: CommandRunEnd | null = null;
            let insertReady: string | null = null;
            const run = session.commandRun;
            if (run !== null && run.pid === expectedPid) {
              const promptMarker = sanitized.commandFinishedGenerations.length > 0;
              if (run.mode === "run" && run.phase === "running") {
                const ownMarkers = sanitized.runMarkers.filter(
                  (entry) => entry.runId === run.runId,
                );
                const start = ownMarkers.find((entry) => entry.kind === "start");
                const end = ownMarkers.find((entry) => entry.kind === "end");
                // What comes before the start marker (the shell's startup files,
                // the echoed command line) is not the command's output.
                if (start) run.outputStarted = true;
                if (run.outputStarted) {
                  appendRunOutput(
                    run,
                    sanitized.visibleText.slice(
                      start?.visibleOffset ?? 0,
                      end?.visibleOffset ?? sanitized.visibleText.length,
                    ),
                  );
                }
                if (end?.kind === "end") {
                  runEnd = { kind: "finished", run, exitCode: end.exitCode, cols: session.cols };
                } else if (session.commandCompletionMarkersEnabled && promptMarker) {
                  // PowerShell stopped the whole script (Ctrl+C) and is back at its prompt.
                  runEnd = { kind: "interrupted", run, exitCode: null, cols: session.cols };
                }
                if (runEnd !== null) {
                  session.commandRun = null;
                  clearRunActivity(session);
                }
              } else if (run.mode === "insert" && run.phase === "starting") {
                const armed = sanitized.runMarkers.find(
                  (entry) => entry.kind === "insertReady" && entry.runId === run.runId,
                );
                if (armed?.kind === "insertReady") {
                  run.powershellInsertTrigger = armed.trigger;
                }
                if (
                  sanitized.lineEditorSignals.includes(true) ||
                  (session.commandCompletionMarkersEnabled && promptMarker)
                ) {
                  insertReady = run.runId;
                }
              }
            }

            // The first prompt marker after spawn is the shell's startup
            // prompt. Callers (e.g. the run-script flow) can submit a command
            // while PowerShell is still booting, so that marker arrives with
            // the submitted command's generation and must mark the shell
            // ready instead of completing the command.
            let completionGenerations = sanitized.commandFinishedGenerations;
            if (!session.startupPromptMarkerSeen && completionGenerations.length > 0) {
              session.startupPromptMarkerSeen = true;
              completionGenerations = completionGenerations.slice(1);
            }
            const commandFinished =
              session.commandCompletionMarkersEnabled &&
              completionGenerations.includes(session.commandGeneration) &&
              session.hasRunningSubprocess;
            if (commandFinished) {
              session.hasRunningSubprocess = false;
              session.runningSubprocessCommand = null;
              session.runningSubprocessStartedAt = null;
              session.submittedCommand = null;
              session.submittedLine = null;
              session.subprocessPollingArmed = false;
              session.consecutiveSubprocessIdlePolls = 0;
              session.terminalCommandInputState = createTerminalCommandInputState();
            }
            // The prompt reported the entered command done (PowerShell), or the
            // shell took a line typed ahead at its prompt. Read now, before later
            // output belongs to whatever comes next.
            const finishedInsert =
              commandFinished || queuedLineTakenAt !== null
                ? takeFollowedInsert(session, expectedPid)
                : null;
            if (finishedInsert !== null) insertAtPrompt = null;
            const insertEnd: FollowedInsertEnd | null =
              finishedInsert === null
                ? null
                : {
                    kind: "finished",
                    insert: finishedInsert,
                    output: insertOutputOf(
                      session,
                      finishedInsert.runId,
                      commandFinished ? undefined : (queuedLineTakenAt ?? undefined),
                    ),
                  };
            // The chunk's event carries the same time the snapshot now does,
            // later than anything before it: a client that opens the tab
            // after this chunk replays only the events its snapshot lacks.
            const stamp = laterThan(session.updatedAt, updatedAt);
            session.updatedAt = stamp;

            return {
              type: "output",
              createdAt: stamp,
              threadId: session.threadId,
              terminalId: session.terminalId,
              history: sanitized.visibleText.length > 0 ? session.history : null,
              data: eventData,
              commandFinished: commandFinished || (runEnd !== null && runEnd.run.mode === "run"),
              runEnd,
              insertEnd,
              insertAtPrompt,
              insertReady,
              portsInUse,
              commandGeneration: session.commandGeneration,
              portRevision: session.portRevision,
              typedCommand,
            } as const;
          }

          // The shell itself ended: a `run` ends with its exit code (or as
          // interrupted when a signal killed it); an `insert` never ran.
          const endedRun = session.commandRun;
          session.commandRun = null;
          const exitSignal = Number.isInteger(nextEvent.event.signal)
            ? nextEvent.event.signal
            : null;
          const runEnd: CommandRunEnd | null =
            endedRun === null
              ? null
              : {
                  kind: endedRun.mode === "run" && !exitSignal ? "finished" : "interrupted",
                  run: endedRun,
                  exitCode: Number.isInteger(nextEvent.event.exitCode)
                    ? nextEvent.event.exitCode
                    : null,
                  cols: session.cols,
                };
          // So does a command the user entered from an insert.
          const endedInsert = takeFollowedInsert(session, expectedPid);
          const insertEnd: FollowedInsertEnd | null =
            endedInsert === null
              ? null
              : {
                  kind: "interrupted",
                  insert: endedInsert,
                  output: insertOutputOf(session, endedInsert.runId),
                };

          const process = session.process;
          cleanupProcessHandles(session);
          session.process = null;
          session.pid = null;
          session.lineEditorActive = null;
          session.lineEditorPromptGeneration = -1;
          session.hasRunningSubprocess = false;
          session.runningSubprocessCommand = null;
          session.runningSubprocessStartedAt = null;
          session.submittedCommand = null;
          session.submittedLine = null;
          session.subprocessPollingArmed = false;
          session.commandPendingPublished = false;
          session.lineOffPrompt = false;
          session.consecutiveSubprocessIdlePolls = 0;
          session.commandCompletionMarkersEnabled = false;
          session.startupPromptMarkerSeen = false;
          session.terminalCommandInputState = createTerminalCommandInputState();
          dropPortNotice(session);
          session.status = "exited";
          session.pendingHistoryControlSequence = null;
          session.pendingProcessEvents = [];
          session.pendingProcessEventIndex = 0;
          session.processEventDrainRunning = false;
          session.exitCode = Number.isInteger(nextEvent.event.exitCode)
            ? nextEvent.event.exitCode
            : null;
          session.exitSignal = Number.isInteger(nextEvent.event.signal)
            ? nextEvent.event.signal
            : null;
          session.updatedAt = laterThan(session.updatedAt, updatedAt);

          return {
            type: "exit",
            process,
            threadId: session.threadId,
            terminalId: session.terminalId,
            exitCode: session.exitCode,
            exitSignal: session.exitSignal,
            runEnd,
            insertEnd,
          } as const;
        });

        if (action.type === "idle") {
          return;
        }

        if (action.type === "output") {
          if (action.history !== null) {
            yield* queuePersist(action.threadId, action.terminalId, action.history);
          }

          const createdAt = action.createdAt;
          yield* publishEvent({
            type: "output",
            threadId: action.threadId,
            terminalId: action.terminalId,
            createdAt,
            data: action.data,
          });
          if (action.commandFinished) {
            yield* publishEvent({
              type: "activity",
              threadId: action.threadId,
              terminalId: action.terminalId,
              createdAt,
              hasRunningSubprocess: false,
              command: null,
            });
            // A command that ended by itself is nothing a restart could stop.
            yield* syncCatalogCommands(action.threadId, action.terminalId);
          }
          if (action.runEnd !== null) {
            yield* endCommandRun(action.runEnd);
          }
          if (action.insertEnd !== null) {
            yield* endFollowedInsert(action.insertEnd);
          }
          if (action.insertAtPrompt !== null) {
            yield* checkFollowedInsertAtPrompt(
              session,
              action.insertAtPrompt.insert,
              action.insertAtPrompt.endAt,
            );
          }
          if (action.insertReady !== null) {
            yield* insertCommand(session, action.insertReady, expectedPid);
          }
          if (action.portsInUse.length > 0) {
            yield* portNotices.check({
              session,
              pid: expectedPid,
              generation: action.commandGeneration,
              revision: action.portRevision,
              mentions: action.portsInUse,
              seenAt: createdAt,
              typedCommand: action.typedCommand,
            });
          }
          continue;
        }

        if (action.runEnd !== null) {
          yield* endCommandRun(action.runEnd);
        }
        if (action.insertEnd !== null) {
          yield* endFollowedInsert(action.insertEnd);
        }
        yield* clearKillFiber(action.process);
        const createdAt = yield* nowIso;
        yield* publishEvent({
          type: "exited",
          threadId: action.threadId,
          terminalId: action.terminalId,
          createdAt,
          exitCode: action.exitCode,
          exitSignal: action.exitSignal,
        });
        // A shell that ended by itself without an error (`exit`) closes its
        // tab on every device; one that failed stays, output and all, until
        // someone restarts or closes it.
        if (action.exitCode === 0 && !action.exitSignal) {
          yield* closeExitedTab(session).pipe(Effect.forkIn(workerScope));
        } else {
          yield* publishTabs(action.threadId);
          // Nothing runs in an ended shell, so a later restart stops nothing.
          yield* syncCatalogCommands(action.threadId, action.terminalId);
        }
        yield* evictInactiveSessionsIfNeeded();
        return;
      }
    });

    /** Closes a tab whose shell exited cleanly, unless it was restarted meanwhile. */
    const closeExitedTab = (session: TerminalSessionState) =>
      withThreadLock(
        session.threadId,
        Effect.gen(function* () {
          const live = yield* getSession(session.threadId, session.terminalId);
          // A restart meanwhile may have ended differently: a failure stays.
          if (
            Option.isNone(live) ||
            live.value !== session ||
            session.process !== null ||
            session.status !== "exited" ||
            session.exitCode !== 0 ||
            Boolean(session.exitSignal)
          ) {
            return;
          }
          yield* closeSession(session.threadId, session.terminalId, true);
          yield* publishTabs(session.threadId);
        }),
      ).pipe(Effect.ignoreCause({ log: true }));

    const stopProcess = Effect.fn("terminal.stopProcess")(function* (
      session: TerminalSessionState,
    ) {
      const process = session.process;
      if (!process) return;

      const updatedAt = yield* nowIso;
      const stoppedRun = session.commandRun;
      // Before its pid goes: a command the user entered ends with the shell.
      yield* interruptFollowedInsert(session, session.pid);
      yield* modifyManagerState((state) => {
        session.commandRun = null;
        session.lineEditorActive = null;
        session.lineEditorPromptGeneration = -1;
        cleanupProcessHandles(session);
        session.process = null;
        session.pid = null;
        session.hasRunningSubprocess = false;
        session.runningSubprocessCommand = null;
        session.runningSubprocessStartedAt = null;
        session.submittedCommand = null;
        session.submittedLine = null;
        session.subprocessPollingArmed = false;
        session.commandPendingPublished = false;
        session.lineOffPrompt = false;
        session.consecutiveSubprocessIdlePolls = 0;
        session.commandCompletionMarkersEnabled = false;
        session.startupPromptMarkerSeen = false;
        session.terminalCommandInputState = createTerminalCommandInputState();
        // A stopped shell's notice is moot, also while its tab is still closing.
        dropPortNotice(session);
        session.status = "exited";
        session.pendingHistoryControlSequence = null;
        session.pendingProcessEvents = [];
        session.pendingProcessEventIndex = 0;
        session.processEventDrainRunning = false;
        session.updatedAt = laterThan(session.updatedAt, updatedAt);
        return [undefined, state] as const;
      });

      yield* clearKillFiber(process);
      yield* startKillEscalation(process, session.threadId, session.terminalId);
      if (stoppedRun !== null) {
        yield* endCommandRun({
          kind: "interrupted",
          run: stoppedRun,
          exitCode: null,
          cols: session.cols,
        });
      }
      yield* evictInactiveSessionsIfNeeded();
    });

    const trySpawn = Effect.fn("terminal.trySpawn")(function* (
      shellCandidates: ReadonlyArray<ShellCandidate>,
      spawnEnv: NodeJS.ProcessEnv,
      session: TerminalSessionState,
      index = 0,
      lastError: PtySpawnError | null = null,
    ): Effect.fn.Return<
      {
        process: PtyProcess;
        shellLabel: string;
        shellName: string;
        commandCompletionMarkersEnabled: boolean;
      },
      PtySpawnError
    > {
      if (index >= shellCandidates.length) {
        const detail = lastError?.message ?? "Failed to spawn PTY process";
        const tried =
          shellCandidates.length > 0
            ? ` Tried shells: ${shellCandidates.map((candidate) => formatShellCandidate(candidate)).join(", ")}.`
            : "";
        return yield* new PtySpawnError({
          adapter: "terminal-manager",
          message: `${detail}.${tried}`.trim(),
          ...(lastError ? { cause: lastError } : {}),
        });
      }

      const candidate = shellCandidates[index];
      if (!candidate) {
        return yield* (
          lastError ??
          new PtySpawnError({
            adapter: "terminal-manager",
            message: "No shell candidate available for PTY spawn.",
          })
        );
      }

      const missingShellKey =
        platform === "win32" && index < shellCandidates.length - 1
          ? `${candidate.shell.toLowerCase()}\0${spawnEnv.PATH ?? spawnEnv.Path ?? ""}`
          : null;
      if (missingShellKey !== null) {
        const expiresAt = unavailableWindowsShells.get(missingShellKey);
        if (expiresAt !== undefined && expiresAt > Date.now()) {
          return yield* trySpawn(shellCandidates, spawnEnv, session, index + 1, lastError);
        }
      }

      const attempt = yield* Effect.result(
        options.ptyAdapter.spawn({
          shell: candidate.shell,
          ...(candidate.args ? { args: candidate.args } : {}),
          cwd: session.cwd,
          cols: session.cols,
          rows: session.rows,
          env: candidate.extraEnv ? { ...spawnEnv, ...candidate.extraEnv } : spawnEnv,
        }),
      );

      if (attempt._tag === "Success") {
        if (missingShellKey !== null) {
          unavailableWindowsShells.delete(missingShellKey);
        }
        return {
          process: attempt.success,
          shellLabel: formatShellCandidate(candidate),
          shellName: basenameForPlatform(candidate.shell, platform)
            .toLowerCase()
            .replace(/\.exe$/, ""),
          commandCompletionMarkersEnabled: candidate.commandCompletionMarkersEnabled ?? false,
        };
      }

      const spawnError = attempt.failure;
      if (!isRetryableShellSpawnError(spawnError)) {
        return yield* spawnError;
      }
      if (missingShellKey !== null) {
        unavailableWindowsShells.set(
          missingShellKey,
          Date.now() + UNAVAILABLE_WINDOWS_SHELL_TTL_MS,
        );
      }

      return yield* trySpawn(shellCandidates, spawnEnv, session, index + 1, spawnError);
    });

    /** Holds the worktree until the shell runs in it (vcs/worktreeGate.ts). */
    const startSession = (...args: Parameters<typeof spawnSession>) =>
      holdWorktree(args[1].cwd, spawnSession(...args));

    const spawnSession = Effect.fn("terminal.startSession")(function* (
      session: TerminalSessionState,
      input: TerminalStartInput,
      eventType: "started" | "restarted",
      /** A suggested command's own spawn plan (see planCommandRunCandidates). */
      runCandidates?: ReadonlyArray<ShellCandidate>,
    ) {
      yield* stopProcess(session);
      yield* Effect.annotateCurrentSpan({
        "terminal.thread_id": session.threadId,
        "terminal.id": session.terminalId,
        "terminal.event_type": eventType,
        "terminal.cwd": input.cwd,
      });

      const startingAt = yield* nowIso;
      yield* modifyManagerState((state) => {
        session.status = "starting";
        session.lineEditorActive = null;
        session.lineEditorPromptGeneration = -1;
        session.typedIn = false;
        session.scriptPending = false;
        session.commandRanInShell = false;
        session.cwd = input.cwd;
        session.worktreePath = input.worktreePath ?? null;
        session.cols = input.cols;
        session.rows = input.rows;
        session.exitCode = null;
        session.exitSignal = null;
        session.hasRunningSubprocess = false;
        session.runningSubprocessCommand = null;
        session.runningSubprocessStartedAt = null;
        session.submittedCommand = null;
        session.submittedLine = null;
        session.commandGeneration = 0;
        session.subprocessPollingArmed = false;
        session.commandPendingPublished = false;
        session.lineOffPrompt = false;
        session.consecutiveSubprocessIdlePolls = 0;
        session.commandCompletionMarkersEnabled = false;
        session.startupPromptMarkerSeen = false;
        session.terminalCommandInputState = createTerminalCommandInputState();
        session.pendingHistoryControlSequence = null;
        session.pendingProcessEvents = [];
        session.pendingProcessEventIndex = 0;
        session.processEventDrainRunning = false;
        session.portScan = { tail: "" };
        session.portsSeen.clear();
        dropPortNotice(session);
        session.updatedAt = laterThan(session.updatedAt, startingAt);
        return [undefined, state] as const;
      });

      let ptyProcess: PtyProcess | null = null;
      let startedShell: string | null = null;

      const startResult = yield* Effect.result(
        increment(terminalSessionsTotal, { lifecycle: eventType }).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const shellCandidates =
                runCandidates !== undefined
                  ? [...runCandidates]
                  : resolveShellCandidates(shellResolver, platform, baseEnv);
              const terminalEnv = createTerminalSpawnEnv(baseEnv, session.runtimeEnv, {
                cwd: input.cwd,
                ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
                platform,
              });
              const spawnResult = yield* trySpawn(shellCandidates, terminalEnv, session);
              ptyProcess = spawnResult.process;
              startedShell = spawnResult.shellLabel;

              const processPid = ptyProcess.pid;
              const unsubscribeData = ptyProcess.onData((data) => {
                // PTY callbacks can outpace the event drain. Preserve the
                // command generation from receipt time so an initial or prior
                // prompt marker cannot finish a command submitted afterward.
                if (
                  !enqueueProcessEvent(session, processPid, {
                    type: "output",
                    data,
                    commandGeneration: session.commandGeneration,
                  })
                ) {
                  return;
                }
                runFork(drainProcessEvents(session, processPid));
              });
              const unsubscribeExit = ptyProcess.onExit((event) => {
                if (!enqueueProcessEvent(session, processPid, { type: "exit", event })) {
                  return;
                }
                runFork(drainProcessEvents(session, processPid));
              });

              const runningAt = yield* nowIso;
              yield* modifyManagerState((state) => {
                session.process = ptyProcess;
                session.pid = processPid;
                session.status = "running";
                session.shellName = spawnResult.shellName;
                session.commandCompletionMarkersEnabled =
                  spawnResult.commandCompletionMarkersEnabled;
                // Bind a pending suggested command to this process before any
                // of its output can be drained.
                const run = session.commandRun;
                if (run !== null && run.pid === null) {
                  run.pid = processPid;
                  run.startedAt = runningAt;
                  if (run.mode === "run") {
                    // The command is the tab's activity from the start.
                    run.phase = "running";
                    session.hasRunningSubprocess = true;
                    session.runningSubprocessCommand = normalizeSubmittedTerminalCommand(
                      run.command,
                    );
                    session.runningSubprocessStartedAt = runningAt;
                  }
                }
                session.updatedAt = laterThan(session.updatedAt, runningAt);
                session.unsubscribeData = unsubscribeData;
                session.unsubscribeExit = unsubscribeExit;
                return [undefined, state] as const;
              });

              // Dated as of the snapshot it carries: output the shell printed
              // before this went out is in that snapshot, so a client that
              // opens the tab later must not replay this over its own.
              const startedSnapshot = snapshot(session);
              yield* publishEvent({
                type: eventType,
                threadId: session.threadId,
                terminalId: session.terminalId,
                createdAt: startedSnapshot.updatedAt,
                snapshot: startedSnapshot,
              });
            }),
          ),
        ),
      );

      if (startResult._tag === "Success") {
        yield* noteCatalogCwd(session.threadId, session.terminalId, session.cwd);
        yield* publishTabs(session.threadId);
        return;
      }

      {
        const error = startResult.failure;
        if (ptyProcess) {
          yield* startKillEscalation(ptyProcess, session.threadId, session.terminalId);
        }
        const erroredAt = yield* nowIso;

        yield* modifyManagerState((state) => {
          session.status = "error";
          session.pid = null;
          session.process = null;
          session.lineEditorActive = null;
          session.lineEditorPromptGeneration = -1;
          session.unsubscribeData = null;
          session.unsubscribeExit = null;
          session.hasRunningSubprocess = false;
          session.runningSubprocessCommand = null;
          session.runningSubprocessStartedAt = null;
          session.submittedCommand = null;
          session.submittedLine = null;
          session.commandGeneration = 0;
          session.subprocessPollingArmed = false;
          session.commandPendingPublished = false;
          session.lineOffPrompt = false;
          session.consecutiveSubprocessIdlePolls = 0;
          session.commandCompletionMarkersEnabled = false;
          session.startupPromptMarkerSeen = false;
          session.terminalCommandInputState = createTerminalCommandInputState();
          session.pendingHistoryControlSequence = null;
          session.pendingProcessEvents = [];
          session.pendingProcessEventIndex = 0;
          session.processEventDrainRunning = false;
          session.updatedAt = laterThan(session.updatedAt, erroredAt);
          return [undefined, state] as const;
        });

        yield* evictInactiveSessionsIfNeeded();

        const message = error.message;
        const createdAt = yield* nowIso;
        yield* publishEvent({
          type: "error",
          threadId: session.threadId,
          terminalId: session.terminalId,
          createdAt,
          message,
        });
        yield* Effect.logError("failed to start terminal", {
          threadId: session.threadId,
          terminalId: session.terminalId,
          error: message,
          ...(startedShell ? { shell: startedShell } : {}),
        });
        yield* publishTabs(session.threadId);
      }
    });

    const closeSession = Effect.fn("terminal.closeSession")(function* (
      threadId: string,
      terminalId: string,
      deleteHistoryOnClose: boolean,
    ) {
      const key = toSessionKey(threadId, terminalId);
      const session = yield* getSession(threadId, terminalId);

      if (Option.isSome(session)) {
        yield* stopProcess(session.value);
        yield* persistHistory(threadId, terminalId, session.value.history);
      }

      yield* flushPersist(threadId, terminalId);

      yield* modifyManagerState((state) => {
        if (!state.sessions.has(key)) {
          return [undefined, state] as const;
        }
        const sessions = new Map(state.sessions);
        sessions.delete(key);
        writtenHistoryByKey.delete(key);
        return [undefined, { ...state, sessions }] as const;
      });
      yield* removeCatalogTab(threadId, terminalId);

      if (deleteHistoryOnClose) {
        yield* deleteHistory(threadId, terminalId);
      }
      // A port this tab held is free now, or held by what it left running.
      yield* portNotices.recheckSoon;
    });

    const publishSubprocessActivityIfChanged = Effect.fn(
      "terminal.publishSubprocessActivityIfChanged",
    )(function* (
      session: TerminalSessionState & { pid: number },
      activity: { hasRunningSubprocess: boolean; command: string | null },
    ) {
      const terminalPid = session.pid;
      const updatedAt = yield* nowIso;
      const createdAt = yield* nowIso;
      // A command the user entered from an insert can end where polling stops
      // looking. (Set inside the update; the cast keeps it from reading as null.)
      let insertEnd = null as FollowedInsertEnd | null;
      const event = yield* modifyManagerState((state) => {
        const liveSession: Option.Option<TerminalSessionState> = Option.fromNullishOr(
          state.sessions.get(toSessionKey(session.threadId, session.terminalId)),
        );
        if (
          Option.isNone(liveSession) ||
          liveSession.value.status !== "running" ||
          liveSession.value.pid !== terminalPid ||
          !liveSession.value.subprocessPollingArmed ||
          // A `run` reports its own activity; its wrapper shell's children are not news.
          liveSession.value.commandRun?.mode === "run"
        ) {
          return [Option.none(), state] as const;
        }

        if (
          !activity.hasRunningSubprocess &&
          liveSession.value.commandCompletionMarkersEnabled &&
          liveSession.value.hasRunningSubprocess
        ) {
          return [Option.none(), state] as const;
        }

        if (activity.hasRunningSubprocess) {
          liveSession.value.consecutiveSubprocessIdlePolls = 0;
        } else {
          liveSession.value.consecutiveSubprocessIdlePolls += 1;
          if (
            liveSession.value.consecutiveSubprocessIdlePolls < SUBPROCESS_IDLE_CONFIRMATION_POLLS
          ) {
            return [Option.none(), state] as const;
          }
          liveSession.value.subprocessPollingArmed = false;
          // Where the shell reports its line editor, only once it was back on
          // (normally the prompt check ends it first; this covers a process
          // table that couldn't be read).
          const followed = liveSession.value.followedInsert;
          const ended =
            followed !== null && (!followed.promptSignals || followed.promptBack)
              ? takeFollowedInsert(liveSession.value, terminalPid)
              : null;
          if (ended !== null) {
            insertEnd = {
              kind: "finished",
              insert: ended,
              output: insertOutputOf(liveSession.value, ended.runId),
            };
          }
        }

        const command = activity.hasRunningSubprocess
          ? (liveSession.value.submittedCommand ?? activity.command)
          : null;
        const activityUnchanged =
          liveSession.value.hasRunningSubprocess === activity.hasRunningSubprocess &&
          liveSession.value.runningSubprocessCommand === command;
        const shouldClearSubmittedCommand =
          !activity.hasRunningSubprocess && liveSession.value.submittedCommand !== null;
        // A pending command is settled once it is seen running, or polling has
        // seen the terminal idle long enough to stop looking.
        const pendingSettled =
          liveSession.value.commandPendingPublished &&
          (activity.hasRunningSubprocess || !liveSession.value.subprocessPollingArmed);
        if (pendingSettled) liveSession.value.commandPendingPublished = false;
        if (activityUnchanged && !shouldClearSubmittedCommand && !pendingSettled) {
          return [Option.none(), state] as const;
        }

        // A subprocess keeps the start it was first seen at; a new one starts
        // now, including a different command that took over before polling
        // saw the terminal go idle.
        const previousCommand = liveSession.value.runningSubprocessCommand;
        const sameSubprocess =
          liveSession.value.hasRunningSubprocess &&
          (previousCommand === null || command === null || previousCommand === command);
        const keptStartedAt = sameSubprocess ? liveSession.value.runningSubprocessStartedAt : null;
        liveSession.value.runningSubprocessStartedAt = activity.hasRunningSubprocess
          ? (keptStartedAt ?? createdAt)
          : null;
        liveSession.value.hasRunningSubprocess = activity.hasRunningSubprocess;
        liveSession.value.runningSubprocessCommand = command;
        if (!activity.hasRunningSubprocess) {
          liveSession.value.submittedCommand = null;
          liveSession.value.submittedLine = null;
          liveSession.value.terminalCommandInputState = createTerminalCommandInputState();
        }
        liveSession.value.updatedAt = laterThan(liveSession.value.updatedAt, updatedAt);

        if (activityUnchanged && !pendingSettled) {
          return [Option.none(), state] as const;
        }

        return [
          Option.some({
            type: "activity" as const,
            threadId: liveSession.value.threadId,
            terminalId: liveSession.value.terminalId,
            createdAt,
            hasRunningSubprocess: activity.hasRunningSubprocess,
            command,
            startedAt: liveSession.value.runningSubprocessStartedAt,
            commandPending: false,
          }),
          state,
        ] as const;
      });

      if (Option.isSome(event)) {
        yield* publishEvent(event.value);
        yield* syncCatalogCommands(session.threadId, session.terminalId);
      }
      if (insertEnd !== null) {
        yield* endFollowedInsert(insertEnd);
      }
    });

    /** Tells clients a command was entered and may be about to run. */
    const publishCommandPending = Effect.fn("terminal.publishCommandPending")(function* (
      session: TerminalSessionState & { pid: number },
    ) {
      if (session.commandPendingPublished) return;
      session.commandPendingPublished = true;
      yield* publishEvent({
        type: "activity",
        threadId: session.threadId,
        terminalId: session.terminalId,
        createdAt: yield* nowIso,
        hasRunningSubprocess: false,
        command: null,
        startedAt: null,
        commandPending: true,
      });
    });

    // After a poll: back off while nothing changes, and stay quick while a
    // command is starting or an exit is being confirmed.
    const rescheduleSubprocessPoll = (
      session: TerminalSessionState,
      before: { readonly running: boolean; readonly command: string | null },
      nowMs: number,
    ) => {
      const schedule = session.subprocessPoll;
      const settled =
        session.hasRunningSubprocess === before.running &&
        session.runningSubprocessCommand === before.command &&
        session.consecutiveSubprocessIdlePolls === 0;
      schedule.delayMs = settled
        ? Math.min(schedule.delayMs * 2, subprocessPollMaxDelayMs)
        : subprocessPollIntervalMs;
      schedule.nextPollAtMs = nowMs + schedule.delayMs;
      // Output that arrived while the process table was being read (an exit
      // and its prompt, say) still asks for the next look.
      if (schedule.lastOutputAtMs < nowMs) {
        schedule.outputSincePoll = false;
      }
      if (session.commandCompletionMarkersEnabled) {
        schedule.commandLookupPolls += 1;
      }
    };

    const pollSubprocessActivity = Effect.fn("terminal.pollSubprocessActivity")(function* () {
      const state = yield* readManagerState;
      const nowMs = yield* Clock.currentTimeMillis;
      const sessionsNeedingSubprocessCheck = [...state.sessions.values()].filter(
        (session): session is TerminalSessionState & { pid: number } =>
          needsSubprocessPoll(session) && subprocessPollDue(session, nowMs),
      );

      if (sessionsNeedingSubprocessCheck.length === 0) {
        return;
      }
      const before = new Map(
        sessionsNeedingSubprocessCheck.map((session) => [
          session,
          { running: session.hasRunningSubprocess, command: session.runningSubprocessCommand },
        ]),
      );
      const reschedulePolled = Effect.sync(() => {
        for (const [session, previous] of before) {
          rescheduleSubprocessPoll(session, previous, nowMs);
        }
      });

      if (subprocessChecker) {
        const checkSubprocessActivity = Effect.fn("terminal.checkSubprocessActivity")(function* (
          session: TerminalSessionState & { pid: number },
        ) {
          const terminalPid = session.pid;
          const hasRunningSubprocess = yield* subprocessChecker(terminalPid).pipe(
            Effect.map(Option.some),
            Effect.catch((reason) =>
              Effect.logWarning("failed to check terminal subprocess activity", {
                threadId: session.threadId,
                terminalId: session.terminalId,
                terminalPid,
                reason,
              }).pipe(Effect.as(Option.none<boolean>())),
            ),
          );

          if (Option.isSome(hasRunningSubprocess)) {
            yield* publishSubprocessActivityIfChanged(session, {
              hasRunningSubprocess: hasRunningSubprocess.value,
              command: null,
            });
          }
        });

        yield* Effect.forEach(sessionsNeedingSubprocessCheck, checkSubprocessActivity, {
          concurrency: "unbounded",
          discard: true,
        });
        yield* reschedulePolled;
        return;
      }

      const subprocessActivityByPid = yield* processRowsReader(platform).pipe(
        Effect.withTracerEnabled(false),
        Effect.map((rows) => {
          const rowsByParent = buildProcessRowsByParent(rows);
          return new Map(
            sessionsNeedingSubprocessCheck.map((session) => {
              const command = findTerminalSubprocessCommand(rowsByParent, session.pid);
              return [
                session.pid,
                {
                  hasRunningSubprocess: command !== null,
                  command,
                },
              ];
            }),
          );
        }),
        Effect.map(Option.some),
        Effect.catch((reason) =>
          Effect.logWarning("failed to check terminal subprocess activity", {
            terminalCount: sessionsNeedingSubprocessCheck.length,
            reason,
          }).pipe(
            Effect.as(
              Option.none<
                ReadonlyMap<number, { hasRunningSubprocess: boolean; command: string | null }>
              >(),
            ),
          ),
        ),
      );

      if (Option.isNone(subprocessActivityByPid)) {
        yield* reschedulePolled;
        return;
      }

      yield* Effect.forEach(
        sessionsNeedingSubprocessCheck,
        (session) =>
          publishSubprocessActivityIfChanged(
            session,
            subprocessActivityByPid.value.get(session.pid) ?? {
              hasRunningSubprocess: false,
              command: null,
            },
          ),
        {
          concurrency: "unbounded",
          discard: true,
        },
      );
      yield* reschedulePolled;
    });

    const hasSessionsNeedingSubprocessCheck = readManagerState.pipe(
      Effect.map((state) => [...state.sessions.values()].some(needsSubprocessPoll)),
    );

    yield* Effect.forever(
      hasSessionsNeedingSubprocessCheck.pipe(
        Effect.flatMap((active) =>
          active
            ? pollSubprocessActivity().pipe(
                Effect.flatMap(() => Effect.sleep(subprocessPollIntervalMs)),
              )
            : Effect.sleep(subprocessPollIntervalMs),
        ),
      ),
    ).pipe(Effect.forkIn(workerScope));

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        // What runs as the server stops is what a restart offers to run
        // again: saved once from the sessions as they are now, then left
        // alone (an update still waiting would find the sessions gone).
        shuttingDown = true;
        const stopping = yield* readManagerState;
        const changedThreads = new Set<string>();
        for (const session of stopping.sessions.values()) {
          const tab = catalogTabs(session.threadId).find(
            (entry) => entry.terminalId === session.terminalId,
          );
          const running = runningLineOf(session);
          if (tab === undefined || tab.runningCommand === running) continue;
          tab.runningCommand = running;
          changedThreads.add(session.threadId);
        }
        yield* Effect.forEach(changedThreads, writeCatalog, { discard: true });
        const sessions = yield* modifyManagerState(
          (state) =>
            [
              [...state.sessions.values()],
              {
                ...state,
                sessions: new Map(),
              },
            ] as const,
        );

        const cleanupSession = Effect.fn("terminal.cleanupSession")(function* (
          session: TerminalSessionState,
        ) {
          cleanupProcessHandles(session);
          if (!session.process) return;
          yield* clearKillFiber(session.process);
          yield* runKillEscalation(session.process, session.threadId, session.terminalId);
        });

        yield* Effect.forEach(sessions, cleanupSession, {
          concurrency: "unbounded",
          discard: true,
        });
        // Saves still waiting out their debounce, or handed to the writer and
        // not yet written, land before the server goes.
        const unsaved = new Set([
          ...pendingPersists.keys(),
          ...sessions.map((session) => toSessionKey(session.threadId, session.terminalId)),
        ]);
        yield* Effect.forEach(
          unsaved,
          (sessionKey) => {
            const [threadId, terminalId] = sessionKey.split("\u0000");
            return threadId && terminalId ? flushPersist(threadId, terminalId) : Effect.void;
          },
          { discard: true },
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

    /**
     * Whether a live tab could be stopped or typed into without touching
     * anything else: unclaimed (see isTabUnclaimed), `fits`, and no other
     * process on its terminal. `claim` holds it for a script within the same
     * step, so nothing else picks it between the check and the claim.
     */
    const takeIfFree = (
      session: TerminalSessionState,
      fits: (session: TerminalSessionState) => boolean,
      claim: boolean,
    ) =>
      Effect.sync(() => {
        if (!isTabUnclaimed(session) || !fits(session)) return false;
        const others = processTree.listTerminalProcesses(session.pid);
        if (others === null || others.length > 0) return false;
        if (claim) session.scriptPending = true;
        return true;
      });

    /**
     * The first free tab of `candidates`: a
     * live one (see takeIfFree), or one with no shell and no saved output.
     * Null when none is. Call with the thread's lock held.
     */
    const chooseFreeTab = Effect.fn("terminal.chooseFreeTab")(function* (
      threadId: string,
      candidates: ReadonlyArray<string>,
      options: {
        readonly fits?: (session: TerminalSessionState) => boolean;
        readonly claim?: boolean;
      } = {},
    ): Effect.fn.Return<{
      readonly terminalId: string;
      readonly session: TerminalSessionState | null;
    } | null> {
      const fits = options.fits ?? (() => true);
      for (const terminalId of new Set(candidates)) {
        const existing = yield* getSession(threadId, terminalId);
        if (Option.isSome(existing)) {
          if (yield* takeIfFree(existing.value, fits, options.claim === true)) {
            return { terminalId, session: existing.value };
          }
          continue;
        }
        yield* flushPersist(threadId, terminalId);
        const history = yield* readHistory(threadId, terminalId).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (history === "") return { terminalId, session: null };
      }
      return null;
    });

    type ChosenInsertTab =
      | {
          readonly kind: "live-insert";
          readonly terminalId: string;
          readonly session: TerminalSessionState & { pid: number };
          readonly state: Exclude<LiveInsertCandidateState, "none">;
          readonly pid: number;
          readonly commandGeneration: number;
        }
      | {
          readonly kind: "restart";
          readonly terminalId: string;
          readonly session: TerminalSessionState;
        }
      | {
          readonly kind: "spawn";
          readonly terminalId: string;
          readonly history: string;
        };

    /**
     * Picks the first candidate tab for `Put in terminal` (`insert`). Prefers
     * typing directly onto an existing idle shell's prompt without restarting it
     * (even if the user ran earlier commands there), then falls back to an
     * unclaimed tab or a clean tab whose shell has not started yet. Call with
     * the thread's lock held.
     */
    const chooseInsertTab = Effect.fn("terminal.chooseInsertTab")(function* (
      threadId: string,
      candidates: ReadonlyArray<string>,
      input: TerminalCommandRunInput,
      runtimeEnv: Record<string, string> | null,
      needsInsertWrapper: boolean,
    ): Effect.fn.Return<ChosenInsertTab | null> {
      const uniqueCandidates = [...new Set(candidates)];
      if (uniqueCandidates.length === 0) return null;
      yield* ensureCatalogs;

      let freshRows: ReadonlyArray<ProcessRow> | null | undefined;
      const checkShellInForeground = (pid: number): Effect.Effect<boolean | null> =>
        Effect.gen(function* () {
          if (platform === "win32") return null;
          if (freshRows === undefined) {
            freshRows = yield* freshProcessRowsReader(platform).pipe(
              Effect.withTracerEnabled(false),
              Effect.catch((reason) =>
                Effect.logWarning("failed to check the terminal's foreground job", {
                  pid,
                  reason,
                }).pipe(Effect.as(null)),
              ),
            );
          }
          if (freshRows === null) return null;
          const row = freshRows.find((entry) => entry.pid === pid);
          return row === undefined ? null : row.status.includes("+");
        });

      let canonicalInputCwd: string | undefined;
      const resolveCanonicalPath = (dir: string) =>
        fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => path.resolve(dir)));
      const matchesLiveCwd = (session: TerminalSessionState, pid: number) =>
        Effect.gen(function* () {
          if (!session.typedIn || platform === "win32") return true;
          const cwds = yield* processCwdsReader([pid]);
          const liveCwd = cwds.get(pid);
          if (liveCwd === undefined) return true;
          if (canonicalInputCwd === undefined) {
            canonicalInputCwd = yield* resolveCanonicalPath(input.cwd);
          }
          return (yield* resolveCanonicalPath(liveCwd)) === canonicalInputCwd;
        });

      for (const terminalId of uniqueCandidates) {
        // Leave tabs showing an interrupted-command recovery banner intact.
        if (hasInterruptedCommand(threadId, terminalId)) continue;
        const existing = yield* getSession(threadId, terminalId);
        if (Option.isSome(existing)) {
          const session = existing.value;
          const state = liveInsertState(session, input, runtimeEnv, needsInsertWrapper);
          if ((state === "ready" || state === "booting") && session.pid !== null) {
            const candidatePid = session.pid;
            const candidateGeneration = session.commandGeneration;
            const cwdOk = yield* matchesLiveCwd(session, candidatePid);
            const afterCwd = liveInsertState(session, input, runtimeEnv, needsInsertWrapper);
            if (
              cwdOk &&
              session.pid === candidatePid &&
              session.commandGeneration === candidateGeneration &&
              (afterCwd === "ready" || afterCwd === "booting")
            ) {
              return {
                kind: "live-insert",
                terminalId,
                session: session as TerminalSessionState & { pid: number },
                state: afterCwd,
                pid: candidatePid,
                commandGeneration: candidateGeneration,
              };
            }
          }
          if (
            (state === "ready-if-foreground" || state === "ready-needs-foreground") &&
            session.pid !== null
          ) {
            const candidatePid = session.pid;
            const candidateGeneration = session.commandGeneration;
            const inFront = yield* checkShellInForeground(candidatePid);
            const afterFg = liveInsertState(session, input, runtimeEnv, needsInsertWrapper);
            const fgOk =
              afterFg === "ready-needs-foreground"
                ? inFront === true
                : afterFg === "ready-if-foreground"
                  ? inFront !== false
                  : false;
            if (
              fgOk &&
              session.pid === candidatePid &&
              session.commandGeneration === candidateGeneration &&
              (yield* matchesLiveCwd(session, candidatePid))
            ) {
              const afterCheck = liveInsertState(session, input, runtimeEnv, needsInsertWrapper);
              const stillFgOk =
                afterCheck === "ready-needs-foreground"
                  ? inFront === true
                  : afterCheck === "ready-if-foreground"
                    ? inFront !== false
                    : false;
              if (
                stillFgOk &&
                session.pid === candidatePid &&
                session.commandGeneration === candidateGeneration &&
                (afterCheck === "ready-if-foreground" || afterCheck === "ready-needs-foreground")
              ) {
                return {
                  kind: "live-insert",
                  terminalId,
                  session: session as TerminalSessionState & { pid: number },
                  state: afterCheck,
                  pid: candidatePid,
                  commandGeneration: candidateGeneration,
                };
              }
            }
          }
          const canFallbackRestart =
            needsInsertWrapper ||
            session.cwd !== input.cwd ||
            !Equal.equals(session.runtimeEnv, runtimeEnv);
          if (canFallbackRestart && (yield* takeIfFree(session, () => true, false))) {
            return { kind: "restart", terminalId, session };
          }
          continue;
        }
        const sessionKey = toSessionKey(threadId, terminalId);
        if (endedTabs.has(sessionKey)) continue;
        const listed = catalogTabs(threadId).find((tab) => tab.terminalId === terminalId);
        if (listed?.cwd != null && listed.cwd !== input.cwd) continue;
        yield* flushPersist(threadId, terminalId);
        const history = yield* readHistory(threadId, terminalId).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (history === "") {
          return { kind: "spawn", terminalId, history: "" };
        }
        if (history !== null && listed !== undefined) {
          return { kind: "spawn", terminalId, history };
        }
      }
      return null;
    });

    /** The environment asked for, plus what a shell in this folder gets for being in a worktree. */
    const shellEnvironment = (
      env: Record<string, string> | undefined,
      cwd: string,
    ): Effect.Effect<Record<string, string>> =>
      options.worktreeEnvironment === undefined
        ? Effect.succeed(env ?? {})
        : Effect.map(
            options.worktreeEnvironment(cwd, env?.THREADLINES_PROJECT_ROOT),
            (worktreeEnv) => ({ ...worktreeEnv, ...env }),
          );

    /** Whether a folder is there to start a shell in. */
    const isUsableCwd = (cwd: string) =>
      assertValidCwd(cwd).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );

    /**
     * `open` for one tab, with the thread's lock held. A tab that exists is
     * shown as it is: its shell is never stopped because the thread's folder
     * or environment moved on. The snapshot's cwd says
     * where it really runs, and moving it is the user's call (`restart`).
     */
    const openTab = Effect.fn("terminal.openTab")(function* (
      input: TerminalOpenInput,
      terminalId: string,
    ) {
      const attach = input.attach === true;
      yield* ensureCatalogs;
      const sessionKey = toSessionKey(input.threadId, terminalId);
      const existing = yield* getSession(input.threadId, terminalId);
      if (Option.isNone(existing)) {
        const listed = catalogTabs(input.threadId).find((tab) => tab.terminalId === terminalId);
        // Attaching never makes a tab: one closed on another device stays closed.
        if (attach && listed === undefined) {
          return yield* new TerminalSessionLookupError({ threadId: input.threadId, terminalId });
        }
        const ended = endedTabs.get(sessionKey);
        endedTabs.delete(sessionKey);
        if (attach && ended !== undefined) {
          // A shell that ended stays ended, as if it had been kept all along.
          yield* flushPersist(input.threadId, terminalId);
          const history = yield* readHistory(input.threadId, terminalId);
          const session = createSessionState({
            threadId: input.threadId,
            terminalId,
            cwd: ended.cwd,
            worktreePath: ended.worktreePath,
            history,
            createdAt: yield* nowIso,
            cols: input.cols ?? DEFAULT_OPEN_COLS,
            rows: input.rows ?? DEFAULT_OPEN_ROWS,
            env: input.env,
            subprocessPoll: freshSubprocessPollSchedule(),
          });
          session.status = ended.status;
          session.exitCode = ended.exitCode;
          session.exitSignal = ended.exitSignal;
          yield* modifyManagerState((state) => {
            const sessions = new Map(state.sessions);
            sessions.set(sessionKey, session);
            return [undefined, { ...state, sessions }] as const;
          });
          yield* evictInactiveSessionsIfNeeded();
          return snapshot(session);
        }
        // A listed tab without a shell (the server restarted) comes back in
        // the folder it was in, while that folder is still there.
        const cwd =
          attach && listed?.cwd != null && (yield* isUsableCwd(listed.cwd))
            ? listed.cwd
            : input.cwd;
        yield* assertValidCwd(cwd);
        yield* flushPersist(input.threadId, terminalId);
        const history = yield* readHistory(input.threadId, terminalId);
        const cols = input.cols ?? DEFAULT_OPEN_COLS;
        const rows = input.rows ?? DEFAULT_OPEN_ROWS;
        const createdAt = yield* nowIso;
        const session: TerminalSessionState = createSessionState({
          threadId: input.threadId,
          terminalId,
          cwd,
          worktreePath: input.worktreePath ?? null,
          history,
          createdAt,
          cols,
          rows,
          env: yield* shellEnvironment(input.env, cwd),
          subprocessPoll: freshSubprocessPollSchedule(),
        });

        const createdSession = session;
        yield* modifyManagerState((state) => {
          const sessions = new Map(state.sessions);
          sessions.set(sessionKey, createdSession);
          return [undefined, { ...state, sessions }] as const;
        });

        yield* evictInactiveSessionsIfNeeded();
        yield* addCatalogTab(input.threadId, terminalId, cwd);
        yield* startSession(
          session,
          {
            threadId: input.threadId,
            terminalId,
            cwd,
            ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
            cols,
            rows,
            ...(input.env ? { env: input.env } : {}),
          },
          "started",
        );
        return snapshot(session);
      }

      const liveSession = existing.value;
      if (!liveSession.process) {
        // A shell that ended stays ended for a client that attaches: it shows
        // the output and how it ended, and the user restarts it.
        if (attach) return snapshot(liveSession);
        // Older clients reopen an ended tab: a new shell, below the old output.
        yield* assertValidCwd(input.cwd);
        liveSession.runtimeEnv = normalizedRuntimeEnv(
          yield* shellEnvironment(input.env, input.cwd),
        );
        liveSession.worktreePath = input.worktreePath ?? null;
        if (liveSession.history.length > 0 && !liveSession.history.endsWith("\n")) {
          appendHistory(liveSession, "\r\n");
          liveSession.historyAppendedTotal += 2;
        }
        liveSession.runningSubprocessCommand = null;
        liveSession.submittedCommand = null;
        liveSession.submittedLine = null;
        liveSession.terminalCommandInputState = createTerminalCommandInputState();
        yield* startSession(
          liveSession,
          {
            threadId: input.threadId,
            terminalId,
            cwd: input.cwd,
            worktreePath: liveSession.worktreePath,
            cols: input.cols ?? liveSession.cols,
            rows: input.rows ?? liveSession.rows,
            ...(input.env ? { env: input.env } : {}),
          },
          "started",
        );
        return snapshot(liveSession);
      }

      // Older clients size the tab when they open it; newer ones send a
      // resize that says whether they are the one using it.
      const targetCols = input.cols ?? liveSession.cols;
      const targetRows = input.rows ?? liveSession.rows;
      if (!attach && (liveSession.cols !== targetCols || liveSession.rows !== targetRows)) {
        liveSession.cols = targetCols;
        liveSession.rows = targetRows;
        liveSession.updatedAt = laterThan(liveSession.updatedAt, yield* nowIso);
        liveSession.process.resize(targetCols, targetRows);
      }

      return snapshot(liveSession);
    });

    const open: TerminalManagerShape["open"] = (input) =>
      withThreadLock(
        input.threadId,
        Effect.gen(function* () {
          if (input.reuseTerminalIds === undefined) {
            return yield* openTab(input, input.terminalId ?? DEFAULT_TERMINAL_ID);
          }
          // A script is about to be typed in: only a shell already in its
          // folder and environment can take it as is.
          const runtimeEnv = normalizedRuntimeEnv(yield* shellEnvironment(input.env, input.cwd));
          const chosen = yield* chooseFreeTab(input.threadId, input.reuseTerminalIds, {
            fits: (session) =>
              session.cwd === input.cwd && Equal.equals(session.runtimeEnv, runtimeEnv),
            claim: true,
          });
          const terminalId = chosen?.terminalId ?? input.terminalId ?? DEFAULT_TERMINAL_ID;
          // A shell already showing keeps its size; the size asked for is a new tab's.
          const { cols: _cols, rows: _rows, ...sized } = input;
          const opened = yield* openTab(chosen?.session ? sized : input, terminalId);
          // Held (a live tab already was, when it was picked): a second script
          // or run must not pick it before this caller's script arrives.
          const session = yield* getSession(input.threadId, terminalId);
          if (Option.isSome(session)) session.value.scriptPending = true;
          return opened;
        }),
      );

    const write: TerminalManagerShape["write"] = Effect.fn("terminal.write")(
      function* (input, viewerId) {
        const terminalId = input.terminalId ?? DEFAULT_TERMINAL_ID;
        const session = yield* requireSession(input.threadId, terminalId);
        const process = session.process;
        if (!process || session.status !== "running") {
          if (session.status === "exited") return;
          return yield* new TerminalNotRunningError({
            threadId: input.threadId,
            terminalId,
          });
        }
        const replyOnly = isTerminalReplyOnly(input.data);
        // Every device showing the tab answers the terminal's queries; only the
        // answer of the one using it goes on, or the shell would read the second
        // answer as typing.
        if (
          replyOnly &&
          viewerId !== undefined &&
          session.controllerId !== null &&
          session.controllerId !== viewerId
        ) {
          return;
        }
        if (input.origin === "script") {
          session.scriptPending = false;
        } else if (!replyOnly) {
          // Also while a command runs: keys typed ahead reach the shell after it.
          session.typedIn = true;
          if (viewerId !== undefined && session.controllerId !== viewerId) {
            // Typing takes the tab over, size and all.
            session.controllerId = viewerId;
            const size = session.viewerSizes.get(viewerId);
            if (size !== undefined && (size.cols !== session.cols || size.rows !== session.rows)) {
              session.cols = size.cols;
              session.rows = size.rows;
              session.updatedAt = laterThan(session.updatedAt, yield* nowIso);
              yield* Effect.sync(() => process.resize(size.cols, size.rows));
            }
          }
        }
        if (session.commandRun?.mode === "run") {
          // Keys typed into a running command (an answer, a password) are not a
          // shell command line: nothing to track or show as the tab's activity.
          session.terminalCommandInputState = createTerminalCommandInputState();
          yield* Effect.sync(() => process.write(input.data));
          // An answer entered (say, to "use another port?") moves past a port notice.
          if (!replyOnly && /[\r\n]/.test(input.data) && dropPortNotice(session)) {
            yield* publishTabs(input.threadId);
          }
          return;
        }
        // Only a line typed at the shell's own prompt is a command. Anything
        // else (a password for sudo or ssh, an answer to a program) must never
        // become the tab's label. The line editor's bracketed paste switch says
        // when a POSIX shell is reading a line, while no command of it runs or
        // is starting: a program in the shell (a REPL, a shell over ssh) can
        // turn the same switch on. PowerShell reads one whenever no command of
        // it is running (its prompt marker ends each one). When nothing tells,
        // the label comes from the process table instead. A script Threadlines
        // types is its own text either way.
        const atPrompt =
          input.origin === "script" ||
          (session.commandCompletionMarkersEnabled
            ? !session.hasRunningSubprocess
            : session.lineEditorActive === true &&
              !session.hasRunningSubprocess &&
              !session.commandPendingPublished);
        // The terminal's own replies are no keys: the line stays as it was.
        const result = replyOnly
          ? {
              state: session.terminalCommandInputState,
              submittedCommand: null,
              submittedLine: null,
              didSubmit: false,
            }
          : applyTerminalInputData(session.terminalCommandInputState, input.data);
        if (!replyOnly) {
          session.terminalCommandInputState = atPrompt
            ? result.state
            : createTerminalCommandInputState();
        }
        // A line begun away from the prompt and finished at it would show
        // only its end.
        const lineOffPrompt = session.lineOffPrompt || (!atPrompt && !replyOnly);
        session.lineOffPrompt =
          result.didSubmit ||
          (atPrompt && !replyOnly && input.data.includes("\u0003") && !result.state.pasting)
            ? false
            : lineOffPrompt;
        const submittedCommand = atPrompt && !lineOffPrompt ? result.submittedCommand : null;
        const submittedLine = submittedCommand !== null ? result.submittedLine : null;
        // Input (Ctrl+C included) may end or start a command: look again soon.
        session.subprocessPoll.delayMs = subprocessPollIntervalMs;
        session.subprocessPoll.nextPollAtMs = 0;
        const waitingInsert =
          session.commandRun?.mode === "insert" && session.commandRun.phase === "waiting"
            ? session.commandRun
            : null;
        // The user ran the command they were given (followed below, once the
        // line is counted) or cleared it. Either way the tab is theirs from
        // here, like any line they type.
        const enteredInsert = waitingInsert !== null && result.didSubmit ? waitingInsert : null;
        if (enteredInsert !== null) {
          session.commandRun = null;
        } else if (waitingInsert !== null && input.data.includes("\u0003")) {
          session.commandRun = null;
          yield* publishRunUpdate({
            type: "cancelled",
            runId: waitingInsert.runId,
            at: yield* nowIso,
          });
        }
        if (submittedCommand !== null) {
          session.submittedCommand = submittedCommand;
          session.submittedLine = submittedLine;
        }
        // A line entered in the tab (the stopped command run again, or anything
        // else) means it is in use: the offer to run it again has done its job.
        if (result.didSubmit && !replyOnly && hasInterruptedCommand(input.threadId, terminalId)) {
          yield* syncCatalogCommands(input.threadId, terminalId, { forgetInterrupted: true });
        }
        // So does a port notice: it was about the command before.
        if (result.didSubmit && !replyOnly && dropPortNotice(session)) {
          yield* publishTabs(input.threadId);
        }
        if (result.didSubmit) {
          const markers = session.commandCompletionMarkersEnabled;
          if (!markers || atPrompt) {
            // Keep checking this PTY after a submitted command even if an early
            // process snapshot misses its child. This also covers commands
            // recalled through shell history, whose text cannot be reconstructed.
            session.commandGeneration += 1;
            session.subprocessPollingArmed = true;
            session.consecutiveSubprocessIdlePolls = 0;
            session.subprocessPoll = freshSubprocessPollSchedule();
          }
          if (markers && atPrompt && session.pid !== null) {
            // PowerShell runs cmdlets and pipelines inside the shell process, so
            // there may never be a child process to discover. Treat submission as
            // active and let the injected prompt marker end the activity.
            yield* publishSubprocessActivityIfChanged(
              session as TerminalSessionState & { pid: number },
              {
                hasRunningSubprocess: true,
                command: submittedCommand,
              },
            );
          } else if (
            !markers &&
            !session.hasRunningSubprocess &&
            session.lineEditorActive !== false &&
            session.pid !== null
          ) {
            // Busy until polling sees the command run or end: stopping the tab
            // asks first in between.
            yield* publishCommandPending(session as TerminalSessionState & { pid: number });
          }
        }
        const followed = session.followedInsert;
        if (followed !== null && !replyOnly) {
          if (result.didSubmit && !followed.promptBack) followed.typedAhead = true;
          // Typed at the prompt that came back: no queued line is taken there.
          if (followed.promptBack) followed.queuedLinePromptAt = null;
        }
        if (enteredInsert !== null) {
          const at = yield* nowIso;
          // Followed while the tab follows the line just entered: PowerShell's
          // prompt marker or the POSIX prompt coming back ends it (FollowedInsert).
          if (
            session.pid !== null &&
            (!session.commandCompletionMarkersEnabled || session.hasRunningSubprocess)
          ) {
            session.followedInsert = {
              runId: enteredInsert.runId,
              pid: session.pid,
              startedAt: at,
              generation: session.commandGeneration,
              promptSignals: session.lineEditorActive !== null,
              promptBack: false,
              typedAhead: false,
              queuedLinePromptAt: null,
            };
            yield* publishRunUpdate({ type: "running", runId: enteredInsert.runId, at });
          } else {
            yield* publishRunUpdate({ type: "submitted", runId: enteredInsert.runId, at });
          }
        }
        yield* Effect.sync(() => process.write(input.data));
      },
    );

    const resize: TerminalManagerShape["resize"] = Effect.fn("terminal.resize")(
      function* (input, viewerId) {
        const terminalId = input.terminalId ?? DEFAULT_TERMINAL_ID;
        const session = yield* requireSession(input.threadId, terminalId);
        const process = session.process;
        if (!process || session.status !== "running") {
          return yield* new TerminalNotRunningError({
            threadId: input.threadId,
            terminalId,
          });
        }
        // The device someone is using sets the size; another one showing the
        // same tab doesn't shrink it under them.
        if (viewerId !== undefined) {
          session.viewerSizes.set(viewerId, { cols: input.cols, rows: input.rows });
          if (input.claim === true) {
            session.controllerId = viewerId;
          } else if (session.controllerId !== null && session.controllerId !== viewerId) {
            return;
          }
        }
        if (session.cols === input.cols && session.rows === input.rows) return;
        session.cols = input.cols;
        session.rows = input.rows;
        session.updatedAt = laterThan(session.updatedAt, yield* nowIso);
        yield* Effect.sync(() => process.resize(input.cols, input.rows));
      },
    );

    const releaseViewer: TerminalManagerShape["releaseViewer"] = (viewerId) =>
      Effect.map(readManagerState, (state) => {
        for (const session of state.sessions.values()) {
          if (session.controllerId === viewerId) session.controllerId = null;
          session.viewerSizes.delete(viewerId);
        }
      });

    const clear: TerminalManagerShape["clear"] = (input) =>
      withThreadLock(
        input.threadId,
        Effect.gen(function* () {
          const terminalId = input.terminalId ?? DEFAULT_TERMINAL_ID;
          const session = yield* requireSession(input.threadId, terminalId);
          const now = yield* nowIso;
          // Clients hear of it before anything printed after it (output
          // drains while the save below waits), or they would wipe that too.
          // Output read but not yet drained was printed before: it goes. A
          // drain under way finds nothing left and stops by itself.
          let hadPortNotice = false;
          const createdAt = yield* Effect.sync(() => {
            setHistory(session, "");
            session.pendingHistoryControlSequence = null;
            session.pendingProcessEvents = [];
            session.pendingProcessEventIndex = 0;
            // The message it was about is gone with the rest.
            session.portScan = { tail: "" };
            hadPortNotice = dropPortNotice(session);
            session.updatedAt = laterThan(session.updatedAt, now);
            return session.updatedAt;
          });
          yield* publishEvent({
            type: "cleared",
            threadId: input.threadId,
            terminalId,
            createdAt,
          });
          if (hadPortNotice) yield* publishTabs(input.threadId);
          yield* persistHistory(input.threadId, terminalId, session.history);
        }),
      );

    const restart: TerminalManagerShape["restart"] = (input) =>
      withThreadLock(
        input.threadId,
        Effect.gen(function* () {
          yield* increment(terminalRestartsTotal, { scope: "thread" });
          const terminalId = input.terminalId ?? DEFAULT_TERMINAL_ID;
          yield* assertValidCwd(input.cwd);
          const env = yield* shellEnvironment(input.env, input.cwd);

          const sessionKey = toSessionKey(input.threadId, terminalId);
          const existingSession = yield* getSession(input.threadId, terminalId);
          let session: TerminalSessionState;
          if (Option.isNone(existingSession)) {
            endedTabs.delete(sessionKey);
            const cols = input.cols ?? DEFAULT_OPEN_COLS;
            const rows = input.rows ?? DEFAULT_OPEN_ROWS;
            const createdAt = yield* nowIso;
            yield* flushPersist(input.threadId, terminalId);
            const history = yield* readHistory(input.threadId, terminalId);
            session = createSessionState({
              threadId: input.threadId,
              terminalId,
              cwd: input.cwd,
              worktreePath: input.worktreePath ?? null,
              history,
              createdAt,
              cols,
              rows,
              env,
              subprocessPoll: freshSubprocessPollSchedule(),
            });
            const createdSession = session;
            yield* modifyManagerState((state) => {
              const sessions = new Map(state.sessions);
              sessions.set(sessionKey, createdSession);
              return [undefined, { ...state, sessions }] as const;
            });
            yield* evictInactiveSessionsIfNeeded();
            yield* addCatalogTab(input.threadId, terminalId, input.cwd);
          } else {
            session = existingSession.value;
            yield* stopProcess(session);
            session.cwd = input.cwd;
            session.worktreePath = input.worktreePath ?? null;
            session.runtimeEnv = normalizedRuntimeEnv(env);
          }

          const cols = input.cols ?? session.cols;
          const rows = input.rows ?? session.rows;

          // The new shell starts below what the old one printed; clearing the
          // output is its own action.
          if (session.history.length > 0 && !session.history.endsWith("\n")) {
            appendHistory(session, "\r\n");
            session.historyAppendedTotal += 2;
          }
          session.pendingHistoryControlSequence = null;
          session.pendingProcessEvents = [];
          session.pendingProcessEventIndex = 0;
          session.processEventDrainRunning = false;
          yield* startSession(
            session,
            {
              threadId: input.threadId,
              terminalId,
              cwd: input.cwd,
              ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
              cols,
              rows,
              ...(input.env ? { env: input.env } : {}),
            },
            "restarted",
          );
          // Whatever ran in the old shell is gone; the new one runs nothing yet.
          yield* syncCatalogCommands(input.threadId, terminalId);
          return snapshot(session);
        }),
      );

    const resolveInterrupted: TerminalManagerShape["resolveInterrupted"] = Effect.fn(
      "terminal.resolveInterrupted",
    )(function* (input, viewerId) {
      const terminalId = input.terminalId ?? DEFAULT_TERMINAL_ID;
      if (!input.run) {
        return yield* updateCatalogCommands(input.threadId, terminalId, {
          forgetInterrupted: true,
        });
      }
      yield* ensureCatalogs;
      const command =
        catalogTabs(input.threadId).find((tab) => tab.terminalId === terminalId)
          ?.interruptedCommand ?? null;
      // Settled meanwhile, maybe on another device.
      if (command === null) return;
      const session = yield* requireSession(input.threadId, terminalId);
      if (!session.process || session.status !== "running") {
        return yield* new TerminalNotRunningError({ threadId: input.threadId, terminalId });
      }
      // Typed onto a line that already holds text, or into a running program,
      // the command would become something else.
      if (
        session.hasRunningSubprocess ||
        session.commandPendingPublished ||
        session.commandRun !== null
      ) {
        return yield* new TerminalLineBusyError({
          threadId: input.threadId,
          terminalId,
          reason: "running",
        });
      }
      const line = session.terminalCommandInputState;
      if (line.draft.length > 0 || line.inexact === true || session.lineOffPrompt) {
        return yield* new TerminalLineBusyError({
          threadId: input.threadId,
          terminalId,
          reason: "typing",
        });
      }
      // As if typed: the entered line settles the offer and names the tab.
      yield* write({ threadId: input.threadId, terminalId, data: `${command}\r` }, viewerId);
    });

    const resolvePortInUse: TerminalManagerShape["resolvePortInUse"] = Effect.fn(
      "terminal.resolvePortInUse",
    )(function* (input) {
      const session = yield* requireSession(
        input.threadId,
        input.terminalId ?? DEFAULT_TERMINAL_ID,
      );
      yield* portNotices.resolve(session, input);
    });

    const startCommandRun: TerminalManagerShape["startCommandRun"] = <E = never>(
      input: TerminalCommandRunInput,
      onTabChosen?: (terminalId: string) => Effect.Effect<void, E>,
    ) =>
      withThreadLock(
        input.threadId,
        Effect.gen(function* () {
          const env = yield* shellEnvironment(input.env, input.cwd);
          const runtimeEnv = normalizedRuntimeEnv(env);
          const insertCandidates =
            input.mode === "insert"
              ? planCommandInsertCandidates(
                  resolveShellCandidates(shellResolver, platform, baseEnv),
                  input,
                  platform,
                )
              : undefined;
          const needsInsertWrapper = insertCandidates !== undefined;

          const chosen: ChosenInsertTab | null =
            input.mode === "insert"
              ? yield* chooseInsertTab(
                  input.threadId,
                  input.reuseTerminalIds ?? [],
                  input,
                  runtimeEnv,
                  needsInsertWrapper,
                )
              : yield* chooseFreeTab(input.threadId, input.reuseTerminalIds ?? []).pipe(
                  Effect.map((picked): ChosenInsertTab | null =>
                    picked === null
                      ? null
                      : picked.session !== null
                        ? {
                            kind: "restart",
                            terminalId: picked.terminalId,
                            session: picked.session,
                          }
                        : { kind: "spawn", terminalId: picked.terminalId, history: "" },
                  ),
                );
          const terminalId = chosen?.terminalId ?? input.terminalId;
          if (chosen === null && Option.isSome(yield* getSession(input.threadId, terminalId))) {
            return yield* new TerminalCommandRunError({
              message: "That terminal tab is already open.",
            });
          }
          if (onTabChosen !== undefined) yield* onTabChosen(terminalId);

          yield* assertValidCwd(input.cwd);
          if (chosen?.kind === "live-insert") {
            const session = chosen.session;
            const startedAt = yield* nowIso;
            // Validate synchronously with no async yield between this check and
            // arming/writing to the PTY, so concurrent `write` calls cannot race.
            const currentState = liveInsertState(session, input, runtimeEnv, needsInsertWrapper);
            const stillValid =
              session.pid === chosen.pid &&
              session.commandGeneration === chosen.commandGeneration &&
              currentState !== "none" &&
              (chosen.state !== "booting" || !session.typedIn);
            if (!stillValid) {
              return yield* new TerminalCommandRunError({
                message:
                  session.status !== "running" || session.pid !== chosen.pid
                    ? "That terminal closed before the command could go in."
                    : "Someone started typing in that terminal tab, so the command didn't go in.",
              });
            }
            const pid = session.pid;
            // The width of the device about to show the tab, before the command
            // goes in: resized after it, a shell redraws a wrapped line from the
            // wrong row and leaves part of the old copy above the new one. That
            // device also takes the tab over, so another one can't size it back.
            if (input.cols !== undefined && input.colsFitTerminalIds?.includes(terminalId)) {
              if (input.viewerId !== undefined) session.controllerId = input.viewerId;
              if (input.cols !== session.cols) {
                session.cols = input.cols;
                session.updatedAt = laterThan(session.updatedAt, startedAt);
                session.process?.resize(input.cols, session.rows);
              }
            }
            // If an earlier fast command already returned to the prompt before
            // idle polling finished, settle that stale pending state now so
            // delayed idle polls cannot clear the inserted draft.
            const hadCommandPending = currentState !== "booting" && session.commandPendingPublished;
            if (
              currentState !== "booting" &&
              (session.subprocessPollingArmed || hadCommandPending)
            ) {
              session.subprocessPollingArmed = false;
              session.consecutiveSubprocessIdlePolls = 0;
              session.commandPendingPublished = false;
              session.submittedCommand = null;
              session.submittedLine = null;
            }
            session.commandRun = {
              runId: input.runId,
              mode: "insert",
              command: input.command,
              pid,
              phase: "starting",
              startedAt,
              output: "",
              outputClipped: false,
              outputStarted: false,
              powershellInsertTrigger: null,
              insertGuard: {
                commandGeneration: chosen.commandGeneration,
                untyped: currentState === "booting",
              },
            };
            if (currentState === "booting") {
              yield* (
                PROMPT_SIGNALING_SHELLS.has(session.shellName ?? "")
                  ? Effect.sleep(COMMAND_INSERT_READY_TIMEOUT_MS).pipe(
                      Effect.andThen(abandonStuckInsert(session, input.runId, pid)),
                    )
                  : Effect.sleep(COMMAND_INSERT_READY_FALLBACK_MS).pipe(
                      Effect.andThen(insertCommand(session, input.runId, pid)),
                    )
              ).pipe(Effect.forkIn(workerScope));
            } else {
              yield* insertCommand(session, input.runId, pid);
              if (hadCommandPending) {
                yield* publishEvent({
                  type: "activity",
                  threadId: session.threadId,
                  terminalId,
                  createdAt: yield* nowIso,
                  hasRunningSubprocess: false,
                  command: null,
                  startedAt: null,
                  commandPending: false,
                });
              }
            }
            return terminalId;
          }

          let runCandidates: ShellCandidate[] | undefined;
          if (input.mode === "run") {
            const shells = resolveShellCandidates(shellResolver, platform, baseEnv);
            const plan = planCommandRunCandidates(
              input.requirePreferredShell ? shells.slice(0, 1) : shells,
              input,
              platform,
            );
            if ("error" in plan) {
              return yield* new TerminalCommandRunError({
                message: plan.error,
                unsupportedShell: true,
              });
            }
            runCandidates = plan.candidates;
          } else {
            runCandidates = insertCandidates;
          }

          const cols = input.cols ?? DEFAULT_OPEN_COLS;
          const rows = input.rows ?? DEFAULT_OPEN_ROWS;
          let session: TerminalSessionState;
          const taken = chosen?.kind === "restart" ? chosen.session : null;
          if (taken !== null) {
            // Keys can reach a tab without this lock: typed in while the run
            // was being recorded, it is the user's now. (No second look at the
            // process table: only the untouched shell itself could have started
            // something meanwhile, a prompt helper that goes with it.)
            if (!isTabUnclaimed(taken)) {
              return yield* new TerminalCommandRunError({
                message:
                  "Someone started typing in that terminal tab, so the command didn't go in.",
              });
            }
            // A suggested command takes the tab: what a restart stopped there
            // is no longer the thing to run in it.
            if (hasInterruptedCommand(input.threadId, terminalId)) {
              yield* syncCatalogCommands(input.threadId, terminalId, { forgetInterrupted: true });
            }
            // The idle shell goes first: stopping it later would also end this run.
            yield* stopProcess(taken);
            // What the tab showed stays above; the command starts on a line of its own.
            if (taken.history.length > 0 && !taken.history.endsWith("\n")) {
              appendHistory(taken, "\r\n");
              taken.historyAppendedTotal += 2;
              yield* queuePersist(input.threadId, terminalId, taken.history);
            }
            taken.runtimeEnv = runtimeEnv;
            session = taken;
          } else {
            if (hasInterruptedCommand(input.threadId, terminalId)) {
              yield* syncCatalogCommands(input.threadId, terminalId, { forgetInterrupted: true });
            }
            const restoredHistory = chosen?.kind === "spawn" ? chosen.history : "";
            const initialHistory =
              restoredHistory.length > 0 && !restoredHistory.endsWith("\n")
                ? `${restoredHistory}\r\n`
                : restoredHistory;
            const created = createSessionState({
              threadId: input.threadId,
              terminalId,
              cwd: input.cwd,
              worktreePath: input.worktreePath ?? null,
              history: initialHistory,
              createdAt: yield* nowIso,
              cols,
              rows,
              env,
              subprocessPoll: freshSubprocessPollSchedule(),
            });
            endedTabs.delete(toSessionKey(input.threadId, terminalId));
            yield* modifyManagerState((state) => {
              const sessions = new Map(state.sessions);
              sessions.set(toSessionKey(input.threadId, terminalId), created);
              return [undefined, { ...state, sessions }] as const;
            });
            yield* evictInactiveSessionsIfNeeded();
            yield* addCatalogTab(input.threadId, terminalId, input.cwd);
            if (initialHistory !== restoredHistory) {
              yield* queuePersist(input.threadId, terminalId, initialHistory);
            }
            session = created;
          }
          session.commandRun = {
            runId: input.runId,
            mode: input.mode,
            command: input.command,
            pid: null,
            phase: "starting",
            startedAt: null,
            output: "",
            outputClipped: false,
            outputStarted: false,
            powershellInsertTrigger: null,
            insertGuard: input.mode === "insert" ? { commandGeneration: 0, untyped: true } : null,
          };

          yield* startSession(
            session,
            {
              threadId: input.threadId,
              terminalId,
              cwd: input.cwd,
              worktreePath: input.worktreePath ?? null,
              cols,
              rows,
              ...(input.env ? { env: input.env } : {}),
            },
            "started",
            runCandidates,
          );

          const pid = session.pid;
          if (session.status !== "running" || pid === null) {
            if (session.commandRun?.runId === input.runId) session.commandRun = null;
            clearRunActivity(session);
            return yield* new TerminalCommandRunError({
              message: "The terminal could not start.",
            });
          }
          // PowerShell runs the command in the tab's own shell, which may then
          // be somewhere else; a POSIX run's command gets a subshell of its own.
          if (input.mode === "run" && input.dialect === "powershell") {
            session.commandRanInShell = true;
          }
          const at = yield* nowIso;
          if (input.mode === "run") {
            // Unless it already ended (a quick command can finish before
            // this): its end then published the tab going idle instead.
            if (session.commandRun?.runId === input.runId) {
              yield* publishEvent({
                type: "activity",
                threadId: input.threadId,
                terminalId,
                createdAt: at,
                hasRunningSubprocess: true,
                command: session.runningSubprocessCommand,
                startedAt: session.runningSubprocessStartedAt,
              });
              yield* publishRunUpdate({ type: "running", runId: input.runId, at });
            }
            return terminalId;
          }
          // An insert waits for the prompt (see the drain loop); shells that
          // never announce one get it typed after a short pause.
          yield* (
            PROMPT_SIGNALING_SHELLS.has(session.shellName ?? "")
              ? Effect.sleep(COMMAND_INSERT_READY_TIMEOUT_MS).pipe(
                  Effect.andThen(abandonStuckInsert(session, input.runId, pid)),
                )
              : Effect.sleep(COMMAND_INSERT_READY_FALLBACK_MS).pipe(
                  Effect.andThen(insertCommand(session, input.runId, pid)),
                )
          ).pipe(Effect.forkIn(workerScope));
          return terminalId;
        }),
      );

    const readCommandRunOutput: TerminalManagerShape["readCommandRunOutput"] = (runId) =>
      Effect.gen(function* () {
        const found = yield* readManagerState.pipe(
          Effect.map((state) => {
            for (const session of state.sessions.values()) {
              const run = session.commandRun;
              if (run?.runId === runId && run.mode === "run") {
                return { raw: run.output, clipped: run.outputClipped, cols: session.cols };
              }
              const inserted = insertOutputOf(session, runId);
              if (inserted !== null) return inserted;
            }
            return null;
          }),
        );
        if (found === null) return null;
        const text = yield* Effect.promise(() => renderTerminalText(found.raw, found.cols));
        return runOutputOf(text, found.clipped, true);
      });

    const close: TerminalManagerShape["close"] = (input) =>
      withThreadLock(
        input.threadId,
        Effect.gen(function* () {
          if (input.terminalId) {
            yield* closeSession(input.threadId, input.terminalId, input.deleteHistory === true);
            yield* publishTabs(input.threadId);
            return;
          }

          const threadSessions = yield* sessionsForThread(input.threadId);
          yield* Effect.forEach(
            threadSessions,
            (session) => closeSession(input.threadId, session.terminalId, false),
            { discard: true },
          );

          // Every tab goes, listed ones without a shell too. An empty list is
          // kept (rather than none) so the tabs aren't rebuilt from history.
          yield* ensureCatalogs;
          for (const tab of catalogTabs(input.threadId)) {
            endedTabs.delete(toSessionKey(input.threadId, tab.terminalId));
          }
          if (input.deleteHistory) {
            catalogs.delete(input.threadId);
            yield* fileSystem.remove(catalogPath(input.threadId), { force: true }).pipe(
              Effect.catch((error) =>
                Effect.logWarning("failed to delete terminal tab list", {
                  threadId: input.threadId,
                  error,
                }),
              ),
            );
            yield* deleteAllHistoryForThread(input.threadId);
          } else {
            catalogs.set(input.threadId, []);
            yield* writeCatalog(input.threadId);
          }
          yield* publishTabs(input.threadId);
        }),
      );

    /** What each live tab is doing, for a new subscriber to start from. */
    const activityReplay = (state: TerminalManagerState): TerminalEvent[] =>
      [...state.sessions.values()].map((session) => {
        const running = session.status === "running" && session.hasRunningSubprocess;
        return {
          type: "activity",
          threadId: session.threadId,
          terminalId: session.terminalId,
          createdAt: session.updatedAt,
          hasRunningSubprocess: running,
          command: running ? session.runningSubprocessCommand : null,
          startedAt: running ? session.runningSubprocessStartedAt : null,
          commandPending: session.status === "running" && session.commandPendingPublished,
        };
      });

    /**
     * Registers a listener for the events `view` lets through, after first
     * sending `initial`, which is built in the same step as the registration:
     * nothing published around it is missed or sent twice.
     */
    const subscribeStream = (
      listener: (event: TerminalStreamEvent) => Effect.Effect<void>,
      view: (event: TerminalStreamEvent) => TerminalStreamEvent | null,
      initial: (
        state: TerminalManagerState,
        createdAt: string,
      ) => ReadonlyArray<TerminalStreamEvent>,
    ) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const createdAt = yield* nowIso;
          let bufferedEvents: TerminalStreamEvent[] | null = [];
          const deliver = (event: TerminalStreamEvent) => {
            const shown = view(event);
            return shown === null ? Effect.void : listener(shown);
          };
          const bufferedListener = (event: TerminalStreamEvent) => {
            if (bufferedEvents !== null) {
              bufferedEvents.push(event);
              return Effect.void;
            }
            return deliver(event);
          };
          const firstEvents = yield* modifyManagerState((state) => {
            terminalEventListeners.add(bufferedListener);
            return [initial(state, createdAt), state] as const;
          });

          yield* Effect.forEach(firstEvents, listener, { discard: true });
          while (true) {
            const nextEvents = yield* Effect.sync(() => {
              if (bufferedEvents === null || bufferedEvents.length === 0) {
                bufferedEvents = null;
                return null;
              }
              const pending = bufferedEvents;
              bufferedEvents = [];
              return pending;
            });
            if (nextEvents === null) break;
            yield* Effect.forEach(nextEvents, deliver, { discard: true });
          }

          return () => {
            terminalEventListeners.delete(bufferedListener);
          };
        }),
      );

    // A tab can be claimed before it appears in the session list. Refuse an
    // approval if any input is in flight, and refuse new input (including
    // writes, which do not take the thread lock) until cleanup finishes.
    const inputs = new Map<string, number>();
    const reservations = new Map<string, { deletedBy?: string }>();
    const reserveForThreadAction: TerminalManagerShape["reserveForThreadAction"] = (
      ids,
      deletion,
    ) =>
      Effect.acquireRelease(
        Effect.map(readManagerState, (state) => {
          for (const id of ids) {
            if (inputs.has(id) || reservations.has(id)) return false;
          }
          for (const tab of state.sessions.values()) {
            if (!ids.has(tab.threadId)) continue;
            if (
              tab.status === "starting" ||
              (tab.status === "running" &&
                (tab.hasRunningSubprocess ||
                  tab.commandPendingPublished ||
                  tab.commandRun !== null ||
                  tab.followedInsert !== null ||
                  tab.scriptPending ||
                  // A shell builtin can wait for input without a subprocess.
                  // After an Enter, wait for a prompt or a completion marker.
                  tab.lineEditorActive === false ||
                  (!tab.commandCompletionMarkersEnabled &&
                    tab.commandGeneration > 0 &&
                    tab.lineEditorPromptGeneration !== tab.commandGeneration) ||
                  !hasCleanPromptLine(tab)))
            )
              return false;
          }
          for (const id of ids) {
            reservations.set(
              id,
              deletion?.threadId === id ? { deletedBy: deletion.commandId } : {},
            );
          }
          return true;
        }),
        (reserved, exit) =>
          Effect.sync(() => {
            if (!reserved) return;
            for (const id of ids) {
              if (id === deletion?.threadId && Exit.isSuccess(exit)) continue;
              reservations.delete(id);
            }
          }),
      );
    const admit = <A, E, F>(id: string, work: Effect.Effect<A, E>, refused: () => F) =>
      restartAdmission.admit(
        Effect.acquireUseRelease(
          Effect.suspend(() => {
            if (reservations.has(id)) return Effect.fail(refused());
            inputs.set(id, (inputs.get(id) ?? 0) + 1);
            return Effect.void;
          }),
          () => work,
          () =>
            Effect.sync(() => {
              const left = inputs.get(id)! - 1;
              if (left) inputs.set(id, left);
              else inputs.delete(id);
            }),
        ),
      );
    const guardInput =
      <
        Input extends Pick<TerminalOpenInput, "threadId" | "terminalId">,
        Args extends unknown[],
        A,
        E,
      >(
        operation: (input: Input, ...args: Args) => Effect.Effect<A, E>,
      ) =>
      (input: Input, ...args: Args) =>
        admit(
          input.threadId,
          operation(input, ...args),
          () =>
            new TerminalNotRunningError({
              threadId: input.threadId,
              terminalId: input.terminalId ?? DEFAULT_TERMINAL_ID,
            }),
        );

    return {
      reserveForThreadAction,
      open: guardInput(open),
      write: guardInput(write),
      resize,
      clear,
      restart: guardInput(restart),
      close: (input, deletedBy) =>
        close(input).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (deletedBy && reservations.get(input.threadId)?.deletedBy === deletedBy) {
                reservations.delete(input.threadId);
              }
            }),
          ),
        ),
      resolveInterrupted: guardInput(resolveInterrupted),
      resolvePortInUse: restartAdmission.guard(resolvePortInUse),
      startCommandRun: (input, onTabChosen) =>
        admit(
          input.threadId,
          startCommandRun(input, onTabChosen),
          () => new TerminalCommandRunError({ message: "This thread is closing." }),
        ),
      readCommandRunOutput,
      listShells: readManagerState.pipe(
        Effect.map((state) =>
          [...state.sessions.values()].flatMap((session) =>
            session.status === "running" && session.pid !== null
              ? [{ threadId: session.threadId, pid: session.pid }]
              : [],
          ),
        ),
      ),
      restartBlockerCount: Effect.gen(function* () {
        const active = [...(yield* readManagerState).sessions.values()].filter(
          (session) => session.status === "starting" || session.status === "running",
        );
        if (!active.length) return 0;
        const rows = yield* freshProcessRowsReader(platform).pipe(Effect.orElseSucceed(() => []));
        return active.filter((session) => {
          if (
            session.status !== "running" ||
            session.pid === null ||
            session.hasRunningSubprocess ||
            session.commandRun ||
            session.followedInsert ||
            session.processEventDrainRunning ||
            session.lineEditorActive !== true ||
            session.lineEditorPromptGeneration !== session.commandGeneration
          )
            return true;
          return (
            !rows.some((row) => row.pid === session.pid && row.status.includes("+")) ||
            rows.some((row) => row.ppid === session.pid)
          );
        }).length;
      }),
      listActiveSessions: readManagerState.pipe(
        Effect.map((state) =>
          [...state.sessions.values()].flatMap((session) =>
            session.status === "starting" || session.status === "running"
              ? [
                  {
                    threadId: session.threadId,
                    terminalId: session.terminalId,
                    cwd: session.cwd,
                    worktreePath: session.worktreePath,
                    status: session.status,
                    pid: session.pid,
                  },
                ]
              : [],
          ),
        ),
      ),
      subscribeCommandRuns: (listener) =>
        Effect.sync(() => {
          commandRunListeners.add(listener);
          return () => {
            commandRunListeners.delete(listener);
          };
        }),
      subscribe: (listener) =>
        subscribeStream(
          (event) => (isLegacyTerminalEvent(event) ? listener(event) : Effect.void),
          (event) => event,
          (state) => activityReplay(state),
        ),
      subscribeMetadata: (listener) =>
        Effect.flatMap(ensureCatalogs, () =>
          subscribeStream(listener, metadataView, (state, createdAt) => [
            {
              type: "catalog",
              createdAt,
              threads: [...catalogs.keys()].map((threadId) => ({
                threadId,
                tabs: tabsOf(threadId, state),
              })),
            },
            ...activityReplay(state),
          ]),
        ),
      subscribeThread: (threadId, listener) =>
        subscribeStream(
          listener,
          (event) =>
            "threadId" in event && event.threadId === threadId && event.type !== "tabs"
              ? event
              : null,
          (_state, createdAt) => [{ type: "subscribed", threadId, createdAt }],
        ),
      releaseViewer,
    } satisfies TerminalManagerShape;
  },
);

export const TerminalManagerLive = Layer.effect(TerminalManager, makeTerminalManager());
