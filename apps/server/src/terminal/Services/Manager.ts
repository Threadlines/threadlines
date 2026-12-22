/**
 * TerminalManager - Terminal session orchestration service interface.
 *
 * Owns terminal lifecycle operations, output fanout, and session state
 * transitions for thread-scoped terminals.
 *
 * @module TerminalManager
 */
import {
  TerminalClearInput,
  TerminalCloseInput,
  TerminalResolveInterruptedInput,
  TerminalResolvePortInUseInput,
  TerminalEvent,
  TerminalCwdError,
  TerminalError,
  TerminalHistoryError,
  TerminalLineBusyError,
  TerminalNotRunningError,
  TerminalOpenInput,
  TerminalPortStillInUseError,
  TerminalResizeInput,
  TerminalRestartInput,
  TerminalSessionSnapshot,
  TerminalSessionLookupError,
  TerminalSessionStatus,
  TerminalStreamEvent,
  TerminalWriteInput,
} from "@threadlines/contracts";
import type { TerminalCommandInputState } from "@threadlines/shared/terminalCommandTracker";
import type { PtyProcess } from "./PTY.ts";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

export {
  TerminalCwdError,
  TerminalError,
  TerminalHistoryError,
  TerminalLineBusyError,
  TerminalNotRunningError,
  TerminalPortStillInUseError,
  TerminalSessionLookupError,
};

export interface TerminalSessionState {
  threadId: string;
  terminalId: string;
  cwd: string;
  worktreePath: string | null;
  status: TerminalSessionStatus;
  pid: number | null;
  history: string;
  pendingHistoryControlSequence: string;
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
  submittedCommand: string | null;
  subprocessPollingArmed: boolean;
  consecutiveSubprocessIdlePolls: number;
  commandCompletionMarkersEnabled: boolean;
  terminalCommandInputState: TerminalCommandInputState;
  runtimeEnv: Record<string, string> | null;
}

export interface ShellCandidate {
  shell: string;
  args?: string[];
}

export interface TerminalStartInput extends TerminalOpenInput {
  cols: number;
  rows: number;
}

/** Why a suggested command could not start in a new terminal tab. */
export class TerminalCommandRunError extends Schema.TaggedError<TerminalCommandRunError>()(
  "TerminalCommandRunError",
  {
    unsupportedShell: Schema.optional(Schema.Boolean),
    message: Schema.String,
  },
) {}

/**
 * A suggested command for a terminal tab.
 * `run` spawns it as its own tracked process; `insert` types it at an idle
 * shell's prompt (or starts a fresh shell if none is idle) and leaves Enter to
 * the user. It reuses the first suitable tab of `reuseTerminalIds`, or opens
 * `terminalId` when none fits.
 */
export interface TerminalCommandRunInput {
  readonly threadId: string;
  readonly terminalId: string;
  readonly reuseTerminalIds?: ReadonlyArray<string>;
  readonly runId: string;
  readonly mode: "run" | "insert";
  readonly dialect: "posix" | "powershell";
  readonly requirePreferredShell?: boolean;
  readonly command: string;
  readonly cwd: string;
  readonly worktreePath?: string | null;
  readonly env?: Record<string, string>;
  readonly cols?: number;
  readonly rows?: number;
  /** The open tabs that take `cols` before an `insert` goes in. */
  readonly colsFitTerminalIds?: ReadonlyArray<string>;
  /** The device asking, which is about to show the tab. */
  readonly viewerId?: string;
}

/**
 * How a run moved on. `output` is the rendered text (redraws collapsed, end
 * kept) a `run` left when it stopped, or what an `insert`'s tab showed from
 * the insert on. An insert is `waiting` at the prompt, then `running` from
 * the user's Enter until the command it started ends (`finished`, with no exit
 * code); `submitted` when the shell can't say when that is.
 */
export type TerminalCommandRunUpdate =
  | { readonly type: "running"; readonly runId: string; readonly at: string }
  | { readonly type: "waiting"; readonly runId: string; readonly at: string }
  | { readonly type: "submitted"; readonly runId: string; readonly at: string }
  | { readonly type: "cancelled"; readonly runId: string; readonly at: string }
  | {
      readonly type: "finished";
      readonly runId: string;
      readonly at: string;
      /** When its process started; the "running" update may come after this one. */
      readonly startedAt: string | null;
      readonly exitCode: number | null;
      readonly output: string;
    }
  | {
      readonly type: "interrupted";
      readonly runId: string;
      readonly at: string;
      readonly startedAt: string | null;
      readonly output: string | null;
    }
  | {
      readonly type: "failed";
      readonly runId: string;
      readonly at: string;
      readonly error: string;
    };

/**
 * TerminalManagerShape - Service API for terminal session lifecycle operations.
 */
export interface TerminalManagerShape {
  /**
   * Open or attach to a terminal session.
   *
   * Reuses an existing session for the same thread/terminal id and restores
   * persisted history on first open. A live shell is never stopped because
   * the cwd or environment asked for differs; the snapshot says where it
   * runs. With `attach`, never makes a tab the thread doesn't list and leaves
   * an ended shell ended. With `reuseTerminalIds`, opens the first free one
   * of those instead and claims it; the snapshot names the tab.
   */
  readonly open: (
    input: TerminalOpenInput,
  ) => Effect.Effect<TerminalSessionSnapshot, TerminalError>;

  /**
   * Write input bytes to a terminal session. `viewerId` names the connection
   * it came from: typing makes it the tab's controlling viewer, and the
   * terminal's automatic replies from any other viewer are dropped.
   */
  readonly write: (
    input: TerminalWriteInput,
    viewerId?: string,
  ) => Effect.Effect<void, TerminalError>;

  /**
   * Resize the PTY backing a terminal session. With a `viewerId`, a claiming
   * resize makes it the controlling viewer, and another viewer's unclaimed
   * resize is ignored while one holds the tab.
   */
  readonly resize: (
    input: TerminalResizeInput,
    viewerId?: string,
  ) => Effect.Effect<void, TerminalError>;

  /** A connection went away: it no longer controls any tab. */
  readonly releaseViewer: (viewerId: string) => Effect.Effect<void>;

  /**
   * Clear terminal output history.
   */
  readonly clear: (input: TerminalClearInput) => Effect.Effect<void, TerminalError>;

  /**
   * Restart a terminal session in place, in the cwd given. The new shell
   * starts below what the old one printed (`clear` empties it).
   */
  readonly restart: (
    input: TerminalRestartInput,
  ) => Effect.Effect<TerminalSessionSnapshot, TerminalError>;

  /**
   * Close an active terminal session.
   *
   * When `terminalId` is omitted, closes all sessions for the thread. Only
   * the deletion reactor passes the command that owns a pending deletion.
   */
  readonly close: (
    input: TerminalCloseInput,
    deletedBy?: string | null,
  ) => Effect.Effect<void, TerminalError>;

  /**
   * Refuse busy threads, otherwise keep new calls out until the review ends.
   * After a successful delete the target stays held until its terminals close.
   */
  readonly reserveForThreadAction: (
    ids: ReadonlySet<string>,
    deletion?: { readonly threadId: string; readonly commandId: string },
  ) => Effect.Effect<boolean, never, Scope.Scope>;

  /**
   * Settle the command a restart stopped in a tab, on every device: type it
   * into the tab's shell (only on an empty line with nothing running), or
   * forget it.
   */
  readonly resolveInterrupted: (
    input: TerminalResolveInterruptedInput,
    viewerId?: string,
  ) => Effect.Effect<void, TerminalError>;

  /**
   * Settle a tab's `portInUse` on every device: dismiss it, or stop the
   * terminal tab holding the port (Ctrl+C there) and wait a few seconds for
   * the port to come free. Stopping does nothing when another tab no longer
   * holds the port, and fails with `TerminalPortStillInUseError` when it
   * still does afterwards.
   */
  readonly resolvePortInUse: (
    input: TerminalResolvePortInUseInput,
  ) => Effect.Effect<void, TerminalError>;

  /**
   * Subscribe to terminal runtime events with a direct callback.
   *
   * Replays the manager's current per-terminal activity state before live
   * events so reconnecting clients can reconstruct running indicators.
   *
   * Returns an unsubscribe function.
   */
  readonly subscribe: (
    listener: (event: TerminalEvent) => Effect.Effect<void>,
  ) => Effect.Effect<() => void>;

  /**
   * Every thread's tabs (a `catalog` event first, then `tabs` on change) and
   * what their shells do, without output or history.
   */
  readonly subscribeMetadata: (
    listener: (event: TerminalStreamEvent) => Effect.Effect<void>,
  ) => Effect.Effect<() => void>;

  /**
   * Everything one thread's terminals do, output included, after a
   * `subscribed` event sent once the listener can miss nothing.
   */
  readonly subscribeThread: (
    threadId: string,
    listener: (event: TerminalStreamEvent) => Effect.Effect<void>,
  ) => Effect.Effect<() => void>;

  /**
   * Start a suggested command in a free tab or a new one, and return the tab.
   * `onTabChosen` runs once the tab is picked and before anything in it
   * changes, with no other open or run of the thread in between; a failure
   * there leaves every tab as it was. Returns once the shell is spawned; how
   * the run goes arrives through `subscribeCommandRuns`. Fails when the new
   * tab's id is taken, the tab was typed in meanwhile, or the shell can't run
   * commands this way.
   */
  readonly startCommandRun: <E = never>(
    input: TerminalCommandRunInput,
    onTabChosen?: (terminalId: string) => Effect.Effect<void, E>,
  ) => Effect.Effect<string, TerminalCommandRunError | TerminalCwdError | E>;

  /**
   * The output a run has so far, while its tab is open: a `run` still going,
   * or everything an `insert`'s tab printed since the command went in (until
   * now, also after its command ended). Null once the tab is gone.
   */
  readonly readCommandRunOutput: (runId: string) => Effect.Effect<string | null>;

  /**
   * The shell process of every running terminal, by thread, for the
   * CPU-by-thread view in Settings > Diagnostics. Reads memory only.
   */
  readonly listShells: Effect.Effect<
    ReadonlyArray<{ readonly threadId: string; readonly pid: number }>
  >;

  /** Active terminals for which a fresh probe could not confirm an idle prompt. */
  readonly restartBlockerCount?: Effect.Effect<number>;

  /**
   * Every starting or running terminal session's checkout metadata and PID,
   * read from memory so worktree cleanup can refuse deleting active folders.
   */
  readonly listActiveSessions?: Effect.Effect<
    ReadonlyArray<{
      readonly threadId: string;
      readonly terminalId: string;
      readonly cwd: string;
      readonly worktreePath: string | null;
      readonly status: TerminalSessionStatus;
      readonly pid: number | null;
    }>
  >;

  /** Subscribe to run updates. Returns an unsubscribe function. */
  readonly subscribeCommandRuns: (
    listener: (update: TerminalCommandRunUpdate) => Effect.Effect<void>,
  ) => Effect.Effect<() => void>;
}

/**
 * TerminalManager - Service tag for terminal session orchestration.
 */
export class TerminalManager extends Context.Service<TerminalManager, TerminalManagerShape>()(
  "threadlines/terminal/Services/Manager/TerminalManager",
) {}
