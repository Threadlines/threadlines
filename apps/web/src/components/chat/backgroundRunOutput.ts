/**
 * The newest line a command printed, for the rows that show one:
 *
 * - a background run's row in the run list, while the list is open. A
 *   terminal's line is read from its thread's output stream, held while the
 *   row shows (terminalStreams.ts); a command Claude sent to the
 *   background writes to a file the server can read, so the row polls the
 *   end of that file. Runs whose output never reaches Threadlines (a process
 *   found by its port, a provider task without a file) have no line.
 * - the working row, while the agent runs a command. Output a provider
 *   streams (Codex) is already on the step; Claude's is asked of the live
 *   session.
 */
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@threadlines/contracts";
import { useEffect, useEffectEvent, useState } from "react";

import { readEnvironmentApi } from "../../environmentApi";
import { lastPrintedLine, looksLikeInputPrompt } from "../../lib/terminalText";
import {
  acquireTerminalThreadStream,
  readTerminalBuffer,
  subscribeTerminalBuffer,
  type TerminalEventEntry,
} from "../../terminalStreams";
import type { ThreadBackgroundRunItem } from "./threadActivity";

/** How often a row on screen re-reads a command's output. */
const OUTPUT_POLL_MS = 2_000;
/** How many recent output chunks a terminal's line is read from. */
const TERMINAL_OUTPUT_LOOKBACK = 24;

/** The newest printed line among a terminal's recent events. Output from
 *  before the screen was last cleared or the shell restarted doesn't count. */
export function lastTerminalOutputLine(entries: ReadonlyArray<TerminalEventEntry>): string | null {
  const chunks: string[] = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const event = entries[index]!.event;
    if (event.type === "cleared" || event.type === "started" || event.type === "restarted") {
      break;
    }
    if (event.type !== "output") continue;
    chunks.unshift(event.data);
    if (chunks.length >= TERMINAL_OUTPUT_LOOKBACK) break;
  }
  return chunks.length > 0 ? lastPrintedLine(chunks.join("")) : null;
}

function useTerminalOutputLine(
  threadRef: ScopedThreadRef | null,
  terminalId: string | null,
): string | null {
  const environmentId = threadRef?.environmentId ?? null;
  const threadId = threadRef?.threadId ?? null;
  const sourceKey =
    environmentId !== null && threadId !== null && terminalId !== null
      ? `${environmentId}:${threadId}:${terminalId}`
      : null;
  const [state, setState] = useState<{ key: string; line: string | null } | null>(null);

  useEffect(() => {
    if (environmentId === null || threadId === null || terminalId === null) return;
    const key = `${environmentId}:${threadId}:${terminalId}`;
    const release = acquireTerminalThreadStream(environmentId, threadId);
    const read = () => {
      const line = lastTerminalOutputLine(
        readTerminalBuffer(environmentId, threadId, terminalId).entries,
      );
      setState((previous) =>
        previous?.key === key && previous.line === line ? previous : { key, line },
      );
    };
    read();
    const unsubscribe = subscribeTerminalBuffer(environmentId, threadId, terminalId, read);
    return () => {
      unsubscribe();
      release();
    };
  }, [environmentId, terminalId, threadId]);

  return state !== null && state.key === sourceKey ? state.line : null;
}

/** One read of a command's output: its text (null when there was none to
 *  read this time), or `stop` when there will never be any. */
type OutputRead = { readonly text: string | null } | "stop";

/**
 * The newest printed line from polling `read` every OUTPUT_POLL_MS, one read
 * at a time, while `source` names what is read. The line is kept with its
 * source, so a row that starts reading something else never shows the old
 * line. A read that fails keeps the last line (the client cancels one that
 * hangs, see wsRpcClient); a hidden page skips reads until it shows again.
 */
function usePolledOutputLine(
  source: string | null,
  read: (() => Promise<OutputRead>) | null,
): string | null {
  const [state, setState] = useState<{ source: string; line: string | null } | null>(null);
  // The newest read, since its closure changes every render.
  const latestRead = useEffectEvent(() => read);
  const polling = source !== null && read !== null;

  useEffect(() => {
    if (!polling || source === null) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      const current = latestRead();
      if (current && document.visibilityState !== "hidden") {
        const answer = await current().catch(() => null);
        if (cancelled) return;
        if (answer === "stop") return;
        const line = answer ? lastPrintedLine(answer.text) : null;
        setState((previous) => {
          const sameSource = previous?.source === source;
          const nextLine = line ?? (sameSource ? previous.line : null);
          // An unchanged line keeps the same state, so a quiet run doesn't re-render.
          return sameSource && previous.line === nextLine ? previous : { source, line: nextLine };
        });
      }
      if (!cancelled) {
        timer = window.setTimeout(() => void poll(), OUTPUT_POLL_MS);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [polling, source]);

  return state !== null && state.source === source ? state.line : null;
}

function useOutputFileLine(
  threadRef: ScopedThreadRef | null,
  outputFile: string | null,
): string | null {
  const environmentId = threadRef?.environmentId ?? null;
  const threadId = threadRef?.threadId ?? null;
  const readOutput = environmentId
    ? readEnvironmentApi(environmentId)?.backgroundRuns?.readOutput
    : undefined;
  return usePolledOutputLine(
    environmentId && threadId && outputFile
      ? `${environmentId}\u0000${threadId}\u0000${outputFile}`
      : null,
    readOutput && threadId && outputFile
      ? // A dropped connection or an older server keeps the last line read.
        () => readOutput({ threadId, outputFile }).then((result) => ({ text: result.tail }))
      : null,
  );
}

/** The command the agent is running right now, as the working row knows it. */
export interface LiveCommandOutput {
  /** Stable work-log entry id for per-command tracking across parallel calls. */
  readonly id: string;
  /** The provider tool call that started it, to ask the live session by. */
  readonly toolCallId: string | null;
  /** Short human-readable label for the command (shown when parallel commands run). */
  readonly label: string;
  /** ISO timestamp when this foreground command started. */
  readonly startedAt: string;
  /** Output the provider streamed onto the step (Codex), when it did. */
  readonly streamedOutput: string | null;
  /** ISO timestamp of the latest streamed output chunk, when known. */
  readonly outputUpdatedAt: string | null;
}

/** Silence duration after which the working row says how long a running
 *  foreground command has printed nothing. Most such commands are fine: they
 *  wait on CI, or send their output to a file or through `tail`. */
export const FOREGROUND_COMMAND_STALL_THRESHOLD_MS = 3 * 60 * 1_000;

export interface LiveStalledCommand {
  readonly command: LiveCommandOutput;
  readonly silentSinceMs: number;
  readonly silentMinutes: number;
  /** True when more than one foreground command is currently running. */
  readonly hasSiblings: boolean;
  /** True when the last line it printed asks for input. Silence alone never says so. */
  readonly awaitingInput: boolean;
}

export interface LiveCommandsStatus {
  /** The newest printed line among the running foreground commands. */
  readonly outputLine: string | null;
  /** The running foreground command past the stall threshold, if any: one that
   *  asks for input first, then the longest silent. */
  readonly stalled: LiveStalledCommand | null;
}

interface PolledCommandObservation {
  readonly line: string | null;
  /** Last observed byte count from `readCommandOutput` (`null` until a `running` response). */
  readonly totalBytes: number | null;
  /** Wall-clock time when polled output was last observed changing (or first seen non-empty). */
  readonly lastOutputAtMs: number | null;
  /** True once the server answered `unavailable` so we stop polling this call. */
  readonly stopped: boolean;
}

export function commandSilentSinceMs(
  command: Pick<LiveCommandOutput, "startedAt" | "outputUpdatedAt">,
  polledLastOutputAtMs: number | null,
): number | null {
  const startedAtMs = Date.parse(command.startedAt);
  if (!Number.isFinite(startedAtMs)) {
    return null;
  }
  const streamedAtMs = command.outputUpdatedAt ? Date.parse(command.outputUpdatedAt) : Number.NaN;
  return Math.max(
    startedAtMs,
    Number.isFinite(streamedAtMs) ? streamedAtMs : -Infinity,
    polledLastOutputAtMs ?? -Infinity,
  );
}

/**
 * Observes every currently running foreground command in the active exchange:
 * - Polls `readCommandOutput` (Claude, OpenCode) for both live output preview
 *   and `totalBytes` progress, stopping per call once the server answers
 *   `unavailable` (streaming-only providers like Codex/Pi/ACP/Muse/Cursor).
 * - Tracks silence independently per command so a noisy parallel command or
 *   reasoning update cannot hide a silently hung sibling.
 * - Schedules a single deadline timer at `stallThresholdMs` (and once per
 *   minute after) so unchanged output still brings up the silence note.
 */
export function useLiveCommandsStatus(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
  commands: ReadonlyArray<LiveCommandOutput>,
  options?: {
    readonly active?: boolean;
    readonly stallThresholdMs?: number;
  },
): LiveCommandsStatus {
  const active = options?.active ?? true;
  const stallThresholdMs = options?.stallThresholdMs ?? FOREGROUND_COMMAND_STALL_THRESHOLD_MS;
  const [polledByKey, setPolledByKey] = useState<ReadonlyMap<string, PolledCommandObservation>>(
    () => new Map(),
  );
  const [nowMs, setNowMs] = useState(() => Date.now());

  const commandsKey =
    active && environmentId !== null && threadId !== null && commands.length > 0
      ? commands.map((command) => `${command.id}\u0000${command.toolCallId ?? ""}`).join("\u0001")
      : "";
  const latestCommands = useEffectEvent(() => commands);

  useEffect(() => {
    if (!active || environmentId === null || threadId === null || commandsKey.length === 0) {
      return;
    }
    const readCommandOutput = readEnvironmentApi(environmentId)?.backgroundRuns?.readCommandOutput;
    if (!readCommandOutput) {
      return;
    }

    let cancelled = false;
    let timer: number | undefined;
    const stoppedKeys = new Set<string>();

    const poll = async () => {
      const current = latestCommands();
      const pollable = current.filter((command) => {
        if (!command.toolCallId) return false;
        const key = `${environmentId}\u0000${threadId}\u0000${command.id}\u0000${command.toolCallId}`;
        return !stoppedKeys.has(key);
      });
      if (pollable.length === 0) {
        return;
      }
      if (document.visibilityState !== "hidden") {
        const results = await Promise.all(
          pollable.map(async (command) => {
            const key = `${environmentId}\u0000${threadId}\u0000${command.id}\u0000${command.toolCallId!}`;
            const answer = await readCommandOutput({
              threadId,
              toolCallId: command.toolCallId!,
            }).catch(() => null);
            return { key, answer };
          }),
        );
        if (cancelled) return;
        const observedAt = Date.now();
        setPolledByKey((previous) => {
          let next: Map<string, PolledCommandObservation> | null = null;
          const activeKeys = new Set(
            current
              .filter((command) => command.toolCallId !== null)
              .map(
                (command) =>
                  `${environmentId}\u0000${threadId}\u0000${command.id}\u0000${command.toolCallId!}`,
              ),
          );
          for (const existingKey of previous.keys()) {
            if (!activeKeys.has(existingKey)) {
              next ??= new Map(previous);
              next.delete(existingKey);
            }
          }
          for (const { key, answer } of results) {
            if (answer === null) continue;
            const prev = (next ?? previous).get(key);
            if (answer.status === "unavailable") {
              stoppedKeys.add(key);
              if (prev?.stopped === true) continue;
              next ??= new Map(previous);
              next.set(key, {
                line: prev?.line ?? null,
                totalBytes: prev?.totalBytes ?? null,
                lastOutputAtMs: prev?.lastOutputAtMs ?? null,
                stopped: true,
              });
              continue;
            }
            if (answer.status !== "running") {
              // Command has not registered output yet; keep its silence anchor at startedAt.
              continue;
            }
            const line = lastPrintedLine(answer.tail);
            const totalBytes = answer.totalBytes;
            let nextLastOutputAtMs = prev?.lastOutputAtMs ?? null;
            if (prev === undefined || prev.totalBytes === null) {
              // First `running` observation: `totalBytes === 0` confirms zero
              // output since `startedAt`; positive bytes seed silence from now.
              if (totalBytes > 0 || line !== null) {
                nextLastOutputAtMs = observedAt;
              }
            } else if (totalBytes > prev.totalBytes || (line !== null && line !== prev.line)) {
              nextLastOutputAtMs = observedAt;
            }
            const nextLine = line ?? prev?.line ?? null;
            if (
              prev !== undefined &&
              prev.line === nextLine &&
              prev.totalBytes === totalBytes &&
              prev.lastOutputAtMs === nextLastOutputAtMs &&
              prev.stopped === false
            ) {
              continue;
            }
            next ??= new Map(previous);
            next.set(key, {
              line: nextLine,
              totalBytes,
              lastOutputAtMs: nextLastOutputAtMs,
              stopped: false,
            });
          }
          return next ?? previous;
        });
      }
      if (!cancelled) {
        const anyRemaining = latestCommands().some((command) => {
          if (!command.toolCallId) return false;
          const key = `${environmentId}\u0000${threadId}\u0000${command.id}\u0000${command.toolCallId}`;
          return !stoppedKeys.has(key);
        });
        if (anyRemaining) {
          timer = window.setTimeout(() => void poll(), OUTPUT_POLL_MS);
        }
      }
    };

    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [active, commandsKey, environmentId, threadId]);

  let outputLine: string | null = null;
  let earliestSilentSinceMs: number | null = null;
  let stalled: LiveStalledCommand | null = null;

  for (let index = commands.length - 1; index >= 0; index -= 1) {
    const command = commands[index]!;
    const key =
      environmentId !== null && threadId !== null && command.toolCallId !== null
        ? `${environmentId}\u0000${threadId}\u0000${command.id}\u0000${command.toolCallId}`
        : null;
    const polled = key !== null ? polledByKey.get(key) : undefined;
    const line = lastPrintedLine(command.streamedOutput) ?? polled?.line ?? null;
    outputLine ??= line;
    if (!active) continue;
    const silentSince = commandSilentSinceMs(command, polled?.lastOutputAtMs ?? null);
    if (silentSince === null) continue;
    if (earliestSilentSinceMs === null || silentSince < earliestSilentSinceMs) {
      earliestSilentSinceMs = silentSince;
    }
    const elapsed = nowMs - silentSince;
    if (elapsed < stallThresholdMs) continue;
    const awaitingInput = looksLikeInputPrompt(line);
    if (
      stalled === null ||
      (awaitingInput === stalled.awaitingInput
        ? silentSince < stalled.silentSinceMs
        : awaitingInput)
    ) {
      stalled = {
        command,
        silentSinceMs: silentSince,
        silentMinutes: Math.max(1, Math.floor(elapsed / 60_000)),
        hasSiblings: commands.length > 1,
        awaitingInput,
      };
    }
  }

  useEffect(() => {
    if (!active || earliestSilentSinceMs === null) return;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      const now = Date.now();
      const elapsed = now - earliestSilentSinceMs;
      const delayMs =
        elapsed < stallThresholdMs
          ? Math.max(50, stallThresholdMs - elapsed + 50)
          : Math.max(250, 60_000 - (elapsed % 60_000) + 50);
      timer = window.setTimeout(() => {
        setNowMs(Date.now());
        schedule();
      }, delayMs);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        setNowMs(Date.now());
        schedule();
      }
    };
    schedule();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [active, earliestSilentSinceMs, stallThresholdMs]);

  return {
    outputLine,
    stalled: active ? stalled : null,
  };
}

/**
 * Compatibility wrapper returning just the newest printed line for one command.
 */
export function useLiveCommandOutputLine(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
  command: LiveCommandOutput | null,
): string | null {
  return useLiveCommandsStatus(environmentId, threadId, command ? [command] : [], {
    active: command !== null,
  }).outputLine;
}

export function useBackgroundRunOutputLine(
  run: ThreadBackgroundRunItem,
  threadRef: ScopedThreadRef | null,
): string | null {
  const terminalLine = useTerminalOutputLine(
    threadRef,
    run.source === "terminal" ? run.terminalId : null,
  );
  const fileLine = useOutputFileLine(threadRef, run.outputFile ?? null);
  return run.outputLine ?? terminalLine ?? fileLine;
}
