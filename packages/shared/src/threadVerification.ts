import type {
  MessageId,
  OrchestrationEvent,
  OrchestrationThreadVerificationState,
  OrchestrationVerificationRun,
  SidebarVerificationStatus,
  TurnId,
  VerificationRunId,
} from "@threadlines/contracts";

export type VerificationEvent = Extract<
  OrchestrationEvent,
  {
    type:
      | "thread.verification-requested"
      | "thread.verification-started"
      | "thread.verification-finished"
      | "thread.verification-skipped"
      | "thread.verification-cancelled"
      | "thread.verification-retry-failed"
      | "thread.verification-pause-set";
  }
>;

export const MAX_VERIFICATION_RUNS_PER_THREAD = 20;
export const VERIFICATION_UI_OUTPUT_MAX_CHARS = 16_000;
export const VERIFICATION_PROMPT_OUTPUT_MAX_CHARS = 6_000;

export const EMPTY_THREAD_VERIFICATION_STATE: OrchestrationThreadVerificationState = {
  paused: false,
  runs: [],
};

export function normalizeThreadVerificationState(
  state: OrchestrationThreadVerificationState | null | undefined,
): OrchestrationThreadVerificationState {
  return state ?? EMPTY_THREAD_VERIFICATION_STATE;
}

export function activeVerificationRun(
  state: OrchestrationThreadVerificationState | null | undefined,
): OrchestrationVerificationRun | undefined {
  return state?.runs.findLast((run) => run.status === "running");
}

export function pendingVerificationRetryRun(
  state: OrchestrationThreadVerificationState | null | undefined,
): OrchestrationVerificationRun | undefined {
  return state?.runs.findLast(
    (run) => run.status === "failed" && run.willRetry === true && run.retryMessageId != null,
  );
}

/**
 * True while a verification command is actively running or waiting for an
 * automatic retry turn it dispatched to start.
 */
export function isVerificationLive(
  state: OrchestrationThreadVerificationState | null | undefined,
): boolean {
  return (
    activeVerificationRun(state) !== undefined || pendingVerificationRetryRun(state) !== undefined
  );
}

export function isVerificationRunning(
  state: OrchestrationThreadVerificationState | null | undefined,
): boolean {
  return activeVerificationRun(state) !== undefined;
}

export function verificationRunForTurn(
  state: OrchestrationThreadVerificationState | null | undefined,
  turnId: TurnId,
): OrchestrationVerificationRun | undefined {
  return state?.runs.findLast((run) => run.turnId === turnId);
}

export function verificationRunForRetryMessage(
  state: OrchestrationThreadVerificationState | null | undefined,
  messageId: MessageId,
): OrchestrationVerificationRun | undefined {
  return state?.runs.findLast((run) => run.retryMessageId === messageId);
}

export function isTerminalVerificationRun(run: OrchestrationVerificationRun): boolean {
  if (run.status === "running") return false;
  if (run.status === "failed" && run.willRetry === true) return false;
  return true;
}

export function hasTerminalVerificationForTurn(
  state: OrchestrationThreadVerificationState | null | undefined,
  turnId: TurnId,
): boolean {
  const run = state?.runs.findLast((entry) => entry.turnId === turnId && entry.trigger === "auto");
  return run !== undefined && isTerminalVerificationRun(run);
}

export function latestVisibleVerificationRun(
  state: OrchestrationThreadVerificationState | null | undefined,
): OrchestrationVerificationRun | undefined {
  return state?.runs.findLast((run) => run.status !== "skipped");
}

export interface SidebarVerificationRunLike {
  readonly status: OrchestrationVerificationRun["status"];
  readonly turnId: string | null;
  readonly trigger: OrchestrationVerificationRun["trigger"];
  readonly willRetry?: boolean | undefined;
}

export function sidebarVerificationStatusOf(
  state: { readonly runs: ReadonlyArray<SidebarVerificationRunLike> } | null | undefined,
  latestTurnId: string | null,
): SidebarVerificationStatus | null {
  if (!state || state.runs.length === 0) return null;
  if (state.runs.some((run) => run.status === "running")) {
    return "running";
  }
  const latest = state.runs.findLast((run) => run.status !== "skipped");
  if (!latest) return null;
  const appliesToLatestTurn =
    latest.turnId === latestTurnId || (latest.trigger === "manual" && latest.turnId === null);
  if (!appliesToLatestTurn) return null;
  if (latest.status === "passed") return "passed";
  if (latest.status === "failed" && latest.willRetry !== true) return "failed";
  return null;
}

export function appendVerificationRun(
  state: OrchestrationThreadVerificationState | null | undefined,
  run: OrchestrationVerificationRun,
): OrchestrationThreadVerificationState {
  const base = normalizeThreadVerificationState(state);
  const withoutSameId = base.runs.filter((entry) => entry.runId !== run.runId);
  const nextRuns = [...withoutSameId, run];
  const trimmed =
    nextRuns.length > MAX_VERIFICATION_RUNS_PER_THREAD
      ? nextRuns.slice(nextRuns.length - MAX_VERIFICATION_RUNS_PER_THREAD)
      : nextRuns;
  return {
    paused: base.paused,
    runs: trimmed,
  };
}

export function updateVerificationRun(
  state: OrchestrationThreadVerificationState | null | undefined,
  runId: VerificationRunId,
  updater: (run: OrchestrationVerificationRun) => OrchestrationVerificationRun,
): OrchestrationThreadVerificationState {
  const base = normalizeThreadVerificationState(state);
  return {
    paused: base.paused,
    runs: base.runs.map((entry) => (entry.runId === runId ? updater(entry) : entry)),
  };
}

export function clipVerificationOutputTail(
  output: string | null | undefined,
  maxChars: number,
): string | null {
  if (!output) return null;
  const trimmed = output.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length <= maxChars) return trimmed;
  const omitted = trimmed.length - maxChars;
  return `... (${omitted} characters truncated)\n${trimmed.slice(-maxChars)}`;
}

export function buildVerificationRetryPrompt(input: {
  readonly scriptName: string;
  readonly command: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly timeoutSeconds: number;
  readonly nextAttempt: number;
  readonly maxRetries: number;
  readonly outputTail: string | null;
}): string {
  const outcomeLine = input.timedOut
    ? `timed out after ${input.timeoutSeconds}s`
    : input.exitCode === null
      ? "stopped unexpectedly"
      : `failed with exit code ${input.exitCode}`;
  const clipped = clipVerificationOutputTail(
    input.outputTail,
    VERIFICATION_PROMPT_OUTPUT_MAX_CHARS,
  );
  const lines = [
    `The project verification script "${input.scriptName}" (\`${input.command}\`) ${outcomeLine} (auto-retry ${input.nextAttempt} of ${input.maxRetries}).`,
    "Fix the underlying cause so this verification check passes. Do not disable, skip, or weaken existing tests to make the check pass.",
  ];
  if (clipped !== null) {
    lines.push("", "Verification output:", "```", clipped, "```");
  }
  return lines.join("\n");
}

export function buildManualVerificationFixPrompt(
  run: Pick<
    OrchestrationVerificationRun,
    "scriptName" | "command" | "exitCode" | "timedOut" | "outputTail"
  >,
): string {
  const outcomeLine = run.timedOut
    ? "timed out"
    : run.exitCode === null
      ? "failed"
      : `failed with exit code ${run.exitCode}`;
  const clipped = clipVerificationOutputTail(run.outputTail, VERIFICATION_PROMPT_OUTPUT_MAX_CHARS);
  const lines = [
    `The project verification script "${run.scriptName}" (\`${run.command}\`) ${outcomeLine}. Please fix the failure without weakening the check.`,
  ];
  if (clipped !== null) {
    lines.push("", "Verification output:", "```", clipped, "```");
  }
  return lines.join("\n");
}

export function formatVerificationChildReportSuffix(
  run: OrchestrationVerificationRun | undefined,
): string {
  if (!run || run.status === "skipped" || run.status === "running") {
    return "";
  }
  if (run.status === "passed") {
    return `\n\nVerification passed ("${run.scriptName}").`;
  }
  if (run.status === "cancelled") {
    const why =
      run.exhaustedReason === "server_restart"
        ? "interrupted by a Threadlines restart"
        : "cancelled";
    return `\n\nVerification "${run.scriptName}" was ${why}.`;
  }
  const detail = run.timedOut
    ? "timed out"
    : run.exitCode === null
      ? "failed"
      : `failed with exit code ${run.exitCode}`;
  const clipped = clipVerificationOutputTail(run.outputTail, 2_000);
  if (clipped === null) {
    return `\n\nVerification "${run.scriptName}" ${detail}.`;
  }
  return `\n\nVerification "${run.scriptName}" ${detail}:\n\n\`\`\`\n${clipped}\n\`\`\``;
}

export function applyVerificationEvent(
  state: OrchestrationThreadVerificationState | null | undefined,
  event: VerificationEvent,
): OrchestrationThreadVerificationState {
  const base = normalizeThreadVerificationState(state);
  switch (event.type) {
    case "thread.verification-requested":
      return base;
    case "thread.verification-started": {
      const cleanedRuns = base.runs.map((entry) => {
        if (entry.status === "running") {
          return {
            ...entry,
            status: "cancelled" as const,
            willRetry: false,
            finishedAt: event.payload.run.startedAt,
            exhaustedReason: "cancelled" as const,
          };
        }
        if (entry.status === "failed" && entry.willRetry === true) {
          return { ...entry, willRetry: false };
        }
        return entry;
      });
      return appendVerificationRun({ paused: base.paused, runs: cleanedRuns }, event.payload.run);
    }
    case "thread.verification-finished": {
      const {
        runId,
        status,
        finishedAt,
        durationMs,
        exitCode,
        timedOut,
        outputTail,
        willRetry,
        retryMessageId,
        exhaustedReason,
      } = event.payload;
      return updateVerificationRun(base, runId, (entry) => ({
        ...entry,
        status,
        finishedAt,
        durationMs,
        exitCode,
        timedOut,
        outputTail,
        willRetry,
        ...(retryMessageId !== undefined ? { retryMessageId } : {}),
        ...(exhaustedReason !== undefined ? { exhaustedReason } : {}),
      }));
    }
    case "thread.verification-skipped": {
      const cleanedRuns = base.runs.map((entry) =>
        entry.status === "failed" && entry.willRetry === true
          ? { ...entry, willRetry: false }
          : entry,
      );
      return appendVerificationRun({ paused: base.paused, runs: cleanedRuns }, event.payload.run);
    }
    case "thread.verification-cancelled": {
      const { runId, reason, cancelledAt } = event.payload;
      return {
        paused: base.paused,
        runs: base.runs.map((entry) => {
          const matchesRun = runId !== null ? entry.runId === runId : true;
          if (!matchesRun) return entry;
          if (entry.status === "running") {
            return {
              ...entry,
              status: "cancelled" as const,
              willRetry: false,
              finishedAt: cancelledAt,
              exhaustedReason: reason,
            };
          }
          if (entry.status === "failed" && entry.willRetry === true) {
            return {
              ...entry,
              willRetry: false,
              exhaustedReason: reason,
            };
          }
          return entry;
        }),
      };
    }
    case "thread.verification-retry-failed": {
      const { runId, reason } = event.payload;
      return updateVerificationRun(base, runId, (entry) => ({
        ...entry,
        willRetry: false,
        exhaustedReason: reason,
      }));
    }
    case "thread.verification-pause-set":
      return {
        paused: event.payload.paused,
        runs: base.runs,
      };
  }
}

export function pruneVerificationRunsForRevert(
  state: OrchestrationThreadVerificationState | null | undefined,
  keptTurnIds: ReadonlySet<TurnId>,
): OrchestrationThreadVerificationState | null | undefined {
  if (!state) return state;
  const runs = state.runs.filter((run) => run.turnId !== null && keptTurnIds.has(run.turnId));
  return { paused: state.paused, runs };
}
