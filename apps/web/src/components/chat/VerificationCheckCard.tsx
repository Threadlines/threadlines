import type { OrchestrationVerificationRun } from "@threadlines/contracts";
import {
  CheckCircle2Icon,
  ChevronRightIcon,
  LoaderIcon,
  PauseIcon,
  PlayIcon,
  RotateCwIcon,
  SquareIcon,
  WrenchIcon,
  XCircleIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { TickingText } from "../ui/TickingText";

export interface VerificationActions {
  readonly hasVerifyScript: boolean;
  readonly paused: boolean;
  readonly isRunning: boolean;
  readonly isWorking: boolean;
  readonly onRun: () => void;
  readonly onCancel: () => void;
  readonly onTogglePaused: (paused: boolean) => void;
  readonly onAskAgentToFix: (run: OrchestrationVerificationRun) => void;
}

function formatDurationMs(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs < 0) return "0s";
  if (durationMs < 1_000) return `${Math.max(1, Math.round(durationMs))}ms`;
  const totalSeconds = Math.floor(durationMs / 1_000);
  if (totalSeconds < 60) {
    if (durationMs < 10_000) {
      return `${(durationMs / 1_000).toFixed(1)}s`;
    }
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

function formatElapsedSince(startedAt: string, nowMs: number): string {
  const startedMs = Date.parse(startedAt);
  if (Number.isNaN(startedMs)) return "0s";
  const elapsedMs = Math.max(0, nowMs - startedMs);
  const totalSeconds = Math.floor(elapsedMs / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

function retryCountText(count: number): string {
  return count === 1 ? "1 retry" : `${count} retries`;
}

export function verificationRunHeadline(run: OrchestrationVerificationRun): string {
  if (run.status === "running") {
    if (run.trigger === "manual") return "Running verify check";
    if (run.attempt > 0) return `Re-verifying (retry ${run.attempt}/${run.maxRetries})`;
    return "Verifying";
  }
  if (run.status === "passed") {
    return "Checks passed";
  }
  if (run.status === "cancelled") {
    if (run.exhaustedReason === "server_restart") return "Verification stopped (server restarted)";
    return "Verification stopped";
  }
  if (run.status === "failed") {
    if (
      run.trigger !== "manual" &&
      (run.exhaustedReason === undefined || run.exhaustedReason === null) &&
      (run.willRetry === true || (run.retryMessageId !== undefined && run.retryMessageId !== null))
    ) {
      return `Check failed, retrying (${run.attempt + 1}/${run.maxRetries})`;
    }
    if (run.exhaustedReason === "max_retries") {
      return run.maxRetries > 0
        ? `Checks failed after ${retryCountText(run.maxRetries)}`
        : "Checks failed";
    }
    if (run.exhaustedReason === "no_changes") {
      return "Checks failed (no file changes on retry)";
    }
    if (run.exhaustedReason === "provider_failed") {
      return "Checks failed (couldn't start retry)";
    }
    if (run.exhaustedReason === "timeout") {
      return "Checks timed out";
    }
    return "Checks failed";
  }
  return "Verification skipped";
}

function verificationFailureDetail(run: OrchestrationVerificationRun): string | null {
  if (run.status !== "failed") return null;
  if (run.timedOut) return "Timed out before finishing.";
  if (run.exitCode !== undefined && run.exitCode !== null) {
    return `Exited with code ${run.exitCode}.`;
  }
  return null;
}

function shouldDefaultExpand(run: OrchestrationVerificationRun): boolean {
  if (run.status !== "failed") return false;
  return (
    (run.exhaustedReason !== undefined && run.exhaustedReason !== null) || run.trigger === "manual"
  );
}

export const VerificationCheckCard = memo(function VerificationCheckCard({
  run,
  isLatestRun,
  actions,
}: {
  readonly run: OrchestrationVerificationRun;
  readonly isLatestRun: boolean;
  readonly actions: VerificationActions | null;
}) {
  const defaultOpen = shouldDefaultExpand(run);
  const [userToggled, setUserToggled] = useState<boolean | null>(null);

  useEffect(() => {
    setUserToggled(null);
  }, [run.runId]);

  const expanded = userToggled ?? defaultOpen;
  const toggleExpanded = useCallback(() => {
    setUserToggled((current) => !(current ?? defaultOpen));
  }, [defaultOpen]);

  const headline = verificationRunHeadline(run);
  const failureDetail = verificationFailureDetail(run);
  const outputTail = run.outputTail ?? "";
  const isFinalFailure =
    run.status === "failed" &&
    ((run.exhaustedReason !== undefined && run.exhaustedReason !== null) ||
      run.trigger === "manual");

  const statusToneClass =
    run.status === "passed"
      ? "text-success-foreground"
      : run.status === "failed"
        ? "text-destructive-foreground"
        : run.status === "running"
          ? "text-info-foreground"
          : "text-muted-foreground";

  const showStop = run.status === "running" && actions !== null;
  const showAskToFix = isFinalFailure && isLatestRun && actions !== null;
  const showRerun =
    run.status !== "running" && isLatestRun && actions !== null && actions.hasVerifyScript;
  const showPauseToggle = isLatestRun && actions !== null && actions.hasVerifyScript;
  const hasFooterActions = showAskToFix || showRerun || showPauseToggle;

  return (
    <div
      className="mt-2 surface-group overflow-hidden"
      data-verification-card="true"
      data-verification-run-id={run.runId}
      data-verification-status={run.status}
    >
      <div className="flex min-w-0 items-center">
        <button
          type="button"
          aria-expanded={expanded}
          data-scroll-anchor-ignore
          onClick={toggleExpanded}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2.5 py-2 text-left transition-colors hover:bg-muted/40 focus-ring"
        >
          {run.status === "running" ? (
            <LoaderIcon
              aria-hidden="true"
              className="size-3.5 shrink-0 animate-spin text-info-foreground"
            />
          ) : run.status === "passed" ? (
            <CheckCircle2Icon
              aria-hidden="true"
              className="size-3.5 shrink-0 text-success-foreground"
            />
          ) : run.status === "failed" ? (
            <XCircleIcon
              aria-hidden="true"
              className="size-3.5 shrink-0 text-destructive-foreground"
            />
          ) : (
            <SquareIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className={cn("text-xs font-medium", statusToneClass)}>{headline}</span>
              <span
                className="min-w-0 truncate font-mono text-[11px] text-muted-foreground"
                title={run.command}
              >
                {run.scriptName}
                {run.command !== run.scriptName ? ` · ${run.command}` : ""}
              </span>
            </div>
          </div>
          <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
            {run.status === "running" ? (
              <TickingText
                active
                compute={() => formatElapsedSince(run.startedAt, Date.now())}
                className="font-mono text-[11px] text-muted-foreground tabular-nums"
              />
            ) : (
              formatDurationMs(run.durationMs ?? null)
            )}
          </span>
          <ChevronRightIcon
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-90",
            )}
          />
        </button>
        {showStop ? (
          <div className="shrink-0 pr-2">
            <Button
              type="button"
              size="xs"
              variant="destructive-outline"
              data-scroll-anchor-ignore
              onClick={actions.onCancel}
            >
              <SquareIcon className="size-3" />
              Stop
            </Button>
          </div>
        ) : null}
      </div>

      {expanded ? (
        <div className="border-t border-border/60 px-2.5 py-2">
          {failureDetail ? (
            <p className="mb-1.5 text-xs text-destructive-foreground">{failureDetail}</p>
          ) : null}
          {outputTail.trim().length > 0 ? (
            <pre
              data-verification-output="true"
              className="max-h-56 overflow-auto rounded-md bg-muted/50 px-2.5 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-foreground"
            >
              {outputTail}
            </pre>
          ) : (
            <p className="text-xs text-muted-foreground">
              {run.status === "running" ? "Running check in background..." : "No output captured."}
            </p>
          )}
          {hasFooterActions ? (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {showAskToFix ? (
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  disabled={actions.isWorking || actions.isRunning}
                  data-scroll-anchor-ignore
                  onClick={() => actions.onAskAgentToFix(run)}
                >
                  <WrenchIcon className="size-3" />
                  Ask agent to fix
                </Button>
              ) : null}
              {showRerun ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={actions.isRunning || actions.isWorking}
                  data-scroll-anchor-ignore
                  onClick={actions.onRun}
                >
                  <RotateCwIcon className="size-3" />
                  Re-run
                </Button>
              ) : null}
              {showPauseToggle ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-scroll-anchor-ignore
                  onClick={() => actions.onTogglePaused(!actions.paused)}
                >
                  {actions.paused ? (
                    <>
                      <PlayIcon className="size-3" />
                      Resume checks
                    </>
                  ) : (
                    <>
                      <PauseIcon className="size-3" />
                      Pause checks
                    </>
                  )}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

export const VerificationPausedNotice = memo(function VerificationPausedNotice({
  onResume,
}: {
  readonly onResume: () => void;
}) {
  return (
    <div
      className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5 text-xs text-muted-foreground"
      data-verification-paused-notice="true"
    >
      <span>Automatic verification checks are paused for this thread.</span>
      <Button type="button" size="xs" variant="ghost" data-scroll-anchor-ignore onClick={onResume}>
        <PlayIcon className="size-3" />
        Resume checks
      </Button>
    </div>
  );
});
