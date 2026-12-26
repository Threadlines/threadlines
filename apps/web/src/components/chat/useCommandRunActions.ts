/**
 * What the chat's command buttons do: start a
 * run in a free terminal tab or a new one, send a run's output to its agent,
 * skip a request, and bring a run's tab forward. ChatView builds this once per
 * thread and provides it through CommandRunActionsContext.
 */
import {
  CommandRunId,
  MAX_TERMINAL_REUSE_IDS,
  type CommandDialect,
  type EnvironmentId,
  type OrchestrationCommandRun,
  type ThreadId,
  type ThreadParticipantId,
} from "@threadlines/contracts";
import { shortenHomePath } from "@threadlines/shared/path";
import { projectScriptRuntimeEnv } from "@threadlines/shared/projectScripts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";

import { readEnvironmentApi } from "~/environmentApi";
import { usePrimaryEnvironmentDescriptor } from "~/environments/primary/context";
import { useSavedEnvironmentRuntimeStore } from "~/environments/runtime/catalog";
import { newCommandId, randomUUID } from "~/lib/utils";
import { isRetryableRequestFailure } from "~/rpc/transportError";
import { failureNotice, toastManager } from "../ui/toast";
import type { ThreadTerminalGroup } from "../../types";
import type { CommandRunActions } from "./CommandRuns";

/**
 * A new run's terminal starts at this size; the drawer fits it once it shows.
 * An insert starts at the drawer's own width instead (see `measureTerminalCols`).
 */
const RUN_TERMINAL_COLS = 120;
const RUN_TERMINAL_ROWS = 30;
const EMPTY_RUNS: ReadonlyArray<OrchestrationCommandRun> = [];
/** How long an insert waits for the drawer's width (the first one loads the terminal code). */
const MEASURE_TIMEOUT_MS = 3_000;
/** How long a locally started run waits to reveal its terminal across reconnects. */
const PENDING_COMMAND_RUN_REVEAL_TTL_MS = 60_000;

const pendingRunRevealsByThreadKey = new Map<string, Map<CommandRunId, number>>();

function commandRunThreadKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}\u0000${threadId}`;
}

function pruneExpiredPendingRunReveals(nowMs: number): void {
  for (const [threadKey, pending] of pendingRunRevealsByThreadKey) {
    for (const [runId, requestedAt] of pending) {
      if (nowMs - requestedAt >= PENDING_COMMAND_RUN_REVEAL_TTL_MS) {
        pending.delete(runId);
      }
    }
    if (pending.size === 0) {
      pendingRunRevealsByThreadKey.delete(threadKey);
    }
  }
}

export function requestCommandRunTerminalReveal(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  runId: CommandRunId,
  nowMs = Date.now(),
): void {
  pruneExpiredPendingRunReveals(nowMs);
  const threadKey = commandRunThreadKey(environmentId, threadId);
  let pending = pendingRunRevealsByThreadKey.get(threadKey);
  if (!pending) {
    pending = new Map();
    pendingRunRevealsByThreadKey.set(threadKey, pending);
  }
  pending.set(runId, nowMs);
}

export function consumePendingCommandRunReveal(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  runId: CommandRunId,
): boolean {
  const threadKey = commandRunThreadKey(environmentId, threadId);
  const pending = pendingRunRevealsByThreadKey.get(threadKey);
  if (!pending?.delete(runId)) {
    return false;
  }
  if (pending.size === 0) {
    pendingRunRevealsByThreadKey.delete(threadKey);
  }
  return true;
}

/**
 * Matches locally started runs against the thread's streamed `commandRuns`.
 * Returns the newest revealed terminal id (once per run), so the drawer opens
 * even if the unary `commandRuns.start` RPC response is slow or lost on a
 * mobile WebSocket reconnect.
 */
export function settleCommandRunTerminalReveal(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  runs: ReadonlyArray<OrchestrationCommandRun>,
  nowMs = Date.now(),
): string | null {
  pruneExpiredPendingRunReveals(nowMs);
  const threadKey = commandRunThreadKey(environmentId, threadId);
  const pending = pendingRunRevealsByThreadKey.get(threadKey);
  if (!pending || pending.size === 0) {
    return null;
  }
  let terminalIdToReveal: string | null = null;
  for (const run of runs) {
    if (!pending.has(run.runId)) {
      continue;
    }
    pending.delete(run.runId);
    if (run.status !== "failed" && run.status !== "cancelled") {
      terminalIdToReveal = run.terminalId;
    }
  }
  if (pending.size === 0) {
    pendingRunRevealsByThreadKey.delete(threadKey);
  }
  return terminalIdToReveal;
}

/** Test seam: drop any pending command-run terminal reveals. */
export function resetPendingCommandRunRevealsForTests(): void {
  pendingRunRevealsByThreadKey.clear();
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

/** The drawer's width, or null when it can't be told in time: the command goes in anyway. */
async function measuredCols(measure: () => Promise<number | null>): Promise<number | null> {
  let timer: number | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = window.setTimeout(() => resolve(null), MEASURE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([measure(), timedOut]);
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

export function useCommandRunActions(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly runs: ReadonlyArray<OrchestrationCommandRun> | undefined;
  /** Where the thread's terminals start: its checkout, or the project. */
  readonly cwd: string | null;
  readonly projectCwd: string | null;
  readonly worktreePath: string | null;
  /** Open terminal tabs, in the drawer's order. */
  readonly terminalIds: ReadonlyArray<string>;
  /** Which tabs share the drawer side by side: those don't have its full width. */
  readonly terminalGroups: ReadonlyArray<ThreadTerminalGroup>;
  /** How many columns a tab filling the drawer has on this device. */
  readonly measureTerminalCols: () => Promise<number | null>;
  /** Opens the drawer on a tab and puts the keyboard in it. */
  readonly focusTerminal: (terminalId: string) => void;
  readonly agentLabel: (participantId: ThreadParticipantId | null) => string;
}): CommandRunActions {
  const {
    environmentId,
    threadId,
    cwd,
    projectCwd,
    worktreePath,
    terminalIds,
    terminalGroups,
    measureTerminalCols,
    focusTerminal,
    agentLabel,
  } = input;
  const runs = input.runs ?? EMPTY_RUNS;
  const primary = usePrimaryEnvironmentDescriptor();
  const saved = useSavedEnvironmentRuntimeStore((state) =>
    environmentId === null ? null : (state.byId[environmentId]?.descriptor ?? null),
  );
  const descriptor = primary !== null && primary.environmentId === environmentId ? primary : saved;
  const dialect: CommandDialect = descriptor?.platform.os === "windows" ? "powershell" : "posix";
  const supported =
    descriptor?.capabilities.commandRuns === true &&
    environmentId !== null &&
    threadId !== null &&
    cwd !== null;
  const followsInserts = descriptor?.capabilities.followsInsertedCommands === true;
  const currentThreadKey =
    environmentId !== null && threadId !== null
      ? commandRunThreadKey(environmentId, threadId)
      : null;
  const currentThreadKeyRef = useRef(currentThreadKey);
  const focusTerminalRef = useRef(focusTerminal);
  const runsRef = useRef(runs);
  useLayoutEffect(() => {
    currentThreadKeyRef.current = currentThreadKey;
    focusTerminalRef.current = focusTerminal;
    runsRef.current = runs;
  }, [currentThreadKey, focusTerminal, runs]);

  useEffect(() => {
    if (environmentId === null || threadId === null) return;
    const revealedTerminalId = settleCommandRunTerminalReveal(environmentId, threadId, runs);
    if (revealedTerminalId !== null) {
      focusTerminal(revealedTerminalId);
    }
  }, [environmentId, focusTerminal, runs, threadId]);

  const beginRun = useCallback(
    async (
      { command, mode, source }: Parameters<CommandRunActions["startRun"]>[0],
      drawerCols: number | null,
    ): Promise<void> => {
      const api = environmentId === null ? undefined : readEnvironmentApi(environmentId);
      if (!api?.commandRuns || environmentId === null || threadId === null || cwd === null) return;
      const runId = CommandRunId.make(randomUUID());
      const terminalId = `terminal-${randomUUID()}`;
      const startThreadKey = commandRunThreadKey(environmentId, threadId);
      const reuseTerminalIds = terminalIds.slice(0, MAX_TERMINAL_REUSE_IDS);
      requestCommandRunTerminalReveal(environmentId, threadId, runId);
      return api.commandRuns
        .start({
          threadId,
          runId,
          // The server takes the first free tab of these, or opens this new one.
          terminalId,
          reuseTerminalIds,
          mode,
          dialect,
          command,
          source,
          cwd,
          ...(worktreePath !== null ? { worktreePath } : {}),
          // The same environment the drawer gives this tab, so opening it
          // later never restarts its shell.
          ...(projectCwd !== null
            ? { env: projectScriptRuntimeEnv({ project: { cwd: projectCwd }, worktreePath }) }
            : {}),
          cols: drawerCols ?? RUN_TERMINAL_COLS,
          rows: RUN_TERMINAL_ROWS,
          ...(drawerCols !== null
            ? {
                colsFitTerminalIds: reuseTerminalIds.filter(
                  (id) =>
                    !terminalGroups.some(
                      (group) => group.terminalIds.length > 1 && group.terminalIds.includes(id),
                    ),
                ),
              }
            : {}),
        })
        .then(
          (started) => {
            if (currentThreadKeyRef.current !== startThreadKey) return;
            if (!consumePendingCommandRunReveal(environmentId, threadId, runId)) return;
            focusTerminalRef.current(started?.terminalId ?? terminalId);
          },
          (error: unknown) => {
            const matchingRun =
              currentThreadKeyRef.current === startThreadKey
                ? runsRef.current.find(
                    (entry) =>
                      entry.runId === runId &&
                      entry.status !== "failed" &&
                      entry.status !== "cancelled",
                  )
                : undefined;
            const transportError = isRetryableRequestFailure(error);
            if (!transportError) {
              consumePendingCommandRunReveal(environmentId, threadId, runId);
            }
            if (matchingRun !== undefined) {
              if (consumePendingCommandRunReveal(environmentId, threadId, runId)) {
                focusTerminalRef.current(matchingRun.terminalId);
              }
              return;
            }
            toastManager.add(
              failureNotice({
                title:
                  mode === "run"
                    ? "Couldn't run the command"
                    : "Couldn't put the command in the terminal",
                reason: errorText(error, "The terminal did not open."),
              }),
            );
          },
        );
    },
    [cwd, dialect, environmentId, projectCwd, terminalGroups, terminalIds, threadId, worktreePath],
  );

  const insertsRef = useRef(new Map<string, Promise<void>>());
  const startRun = useCallback<CommandRunActions["startRun"]>(
    (run) => {
      if (run.mode === "run") return beginRun(run, null);
      // A second tap before the server has answered is the same request: a card
      // scrolled out of the chat and back offers its button again.
      const key = JSON.stringify([run.source, run.command]);
      const inserts = insertsRef.current;
      const underway = inserts.get(key);
      if (underway !== undefined) return underway;
      // The shell has to know its width before the command is typed into it:
      // told after, it draws a wrapped line a second time below the first.
      const insert = measuredCols(measureTerminalCols)
        .then((cols) => beginRun(run, cols))
        .finally(() => inserts.delete(key));
      inserts.set(key, insert);
      return insert;
    },
    [beginRun, measureTerminalCols],
  );

  const sendOutput = useCallback<CommandRunActions["sendOutput"]>(
    (runId) => {
      const api = environmentId === null ? undefined : readEnvironmentApi(environmentId);
      if (!api?.commandRuns || threadId === null) return;
      void api.commandRuns.sendOutput({ threadId, runId }).catch((error: unknown) => {
        toastManager.add(
          failureNotice({
            title: "Couldn't send the output",
            reason: errorText(error, "The output did not go out."),
          }),
        );
      });
    },
    [environmentId, threadId],
  );

  const setRequestDismissed = useCallback<CommandRunActions["setRequestDismissed"]>(
    (requestId, dismissed) => {
      const api = environmentId === null ? undefined : readEnvironmentApi(environmentId);
      if (!api || threadId === null) return;
      void api.orchestration
        .dispatchCommand({
          type: "thread.command-request.dismiss",
          commandId: newCommandId(),
          threadId,
          requestId,
          dismissed,
          createdAt: new Date().toISOString(),
        })
        .catch((error: unknown) => {
          toastManager.add(
            failureNotice({
              title: dismissed ? "Couldn't skip the command" : "Couldn't bring the command back",
              reason: errorText(error, "Try again."),
            }),
          );
        });
    },
    [environmentId, threadId],
  );

  const terminalLabel = useCallback<CommandRunActions["terminalLabel"]>(
    (terminalId) => {
      const index = terminalIds.indexOf(terminalId);
      return index < 0 ? null : `Terminal ${index + 1}`;
    },
    [terminalIds],
  );

  return useMemo(
    () => ({
      supported,
      followsInserts,
      dialect,
      cwdLabel: cwd === null ? null : shortenHomePath(cwd),
      runs,
      startRun,
      sendOutput,
      setRequestDismissed,
      showTerminal: focusTerminal,
      terminalLabel,
      agentLabel,
    }),
    [
      agentLabel,
      cwd,
      dialect,
      focusTerminal,
      followsInserts,
      runs,
      sendOutput,
      setRequestDismissed,
      startRun,
      supported,
      terminalLabel,
    ],
  );
}
