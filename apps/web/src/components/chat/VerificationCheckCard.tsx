import type {
  CheckReceipt,
  OrchestrationVerificationCheck,
  OrchestrationVerificationRun,
} from "@threadlines/contracts";
import { awaitsTestsDecision, verificationChecksOf } from "@threadlines/shared/threadVerification";
import {
  CheckIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  GitPullRequestIcon,
  LoaderIcon,
  PauseIcon,
  PlayIcon,
  ReceiptTextIcon,
  TriangleAlertIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { memo, useId, useState } from "react";

import { cn } from "~/lib/utils";
import { formatDuration } from "../../session-logic";
import { Button } from "../ui/button";
import { TickingText } from "../ui/TickingText";
import {
  type ReceiptNote,
  type ReceiptTone,
  checkRowWords,
  codeChangedSince,
  isFinalFailure,
  namedFiles,
  pullRequestAction,
  receiptNotes,
  receiptVerdict,
} from "./receiptCard.logic";

export interface VerificationActions {
  readonly hasVerifyScript: boolean;
  readonly paused: boolean;
  readonly isRunning: boolean;
  readonly isWorking: boolean;
  /** What is true now about the last finished run, where its computer can say. */
  readonly receipt: CheckReceipt | null;
  /** The agent that Ask to fix writes to. */
  readonly agentName: string | null;
  /** The computer the checks ran on. */
  readonly computerLabel: string;
  readonly onRun: () => void;
  readonly onCancel: () => void;
  readonly onTogglePaused: (paused: boolean) => void;
  readonly onAskAgentToFix: (run: OrchestrationVerificationRun) => void;
  readonly onUndoTests: (run: OrchestrationVerificationRun) => void;
  readonly onKeepTests: (run: OrchestrationVerificationRun) => void;
  readonly onAddToPullRequest: (
    run: OrchestrationVerificationRun,
    pullRequest: { readonly number: number; readonly url: string },
  ) => void;
}

const TONE_CLASS: Record<ReceiptTone, string> = {
  success: "text-success-foreground",
  warning: "text-warning-foreground",
  error: "text-destructive-foreground",
  muted: "text-muted-foreground",
};

export function formatElapsedSince(startedAt: string, nowMs: number): string {
  const startedMs = Date.parse(startedAt);
  const totalSeconds = Number.isNaN(startedMs)
    ? 0
    : Math.floor(Math.max(0, nowMs - startedMs) / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  return minutes === 0 ? `${totalSeconds}s` : `${minutes}m ${totalSeconds % 60}s`;
}

function CheckGlyph({ run, check }: CheckRowProps) {
  if (check.status === "passed") {
    return <CheckIcon aria-hidden="true" className="size-3.5 text-success-foreground" />;
  }
  if (check.status === "failed") {
    return <XIcon aria-hidden="true" className="size-3.5 text-destructive-foreground" />;
  }
  return check.status === "running" && run.status === "running" ? (
    <LoaderIcon
      aria-hidden="true"
      className="size-3.5 animate-spin text-muted-foreground motion-reduce:animate-none"
    />
  ) : (
    <CircleDashedIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
  );
}

interface CheckRowProps {
  readonly run: OrchestrationVerificationRun;
  readonly check: OrchestrationVerificationCheck;
}

/** On a narrow card the command moves under the name. */
const ROW_CLASS =
  "grid w-full grid-cols-[14px_minmax(0,1fr)_auto_14px] items-center gap-x-2 px-3 py-2 text-left @lg:py-1.5";

function CheckRow({ run, check, stale }: CheckRowProps & { readonly stale: boolean }) {
  const detailId = useId();
  const [toggled, setToggled] = useState<boolean | null>(null);
  const words = checkRowWords(run, check);
  const output = check.outputTail?.trim() ?? "";
  const canOpen = check.status === "passed" || check.status === "failed";
  const open = canOpen && (toggled ?? check.status === "failed");
  const row = (
    <>
      <CheckGlyph run={run} check={check} />
      <span className={cn("min-w-0 @lg:flex @lg:items-baseline @lg:gap-2", stale && "opacity-70")}>
        <span className="block truncate text-foreground @lg:shrink-0">{check.scriptName}</span>
        {check.command !== check.scriptName ? (
          <span className="block truncate font-mono text-[11px] text-muted-foreground">
            {check.command}
          </span>
        ) : null}
      </span>
      <span className={cn("flex items-baseline gap-2 whitespace-nowrap", stale && "opacity-70")}>
        <span className={TONE_CLASS[words.tone]}>{words.text}</span>
        <span className="font-mono text-[11px] text-muted-foreground tabular-nums min-w-10 text-right">
          {canOpen && check.durationMs != null ? (
            formatDuration(check.durationMs)
          ) : check.status === "running" && run.status === "running" ? (
            <TickingText
              active
              compute={() => formatElapsedSince(check.startedAt ?? run.startedAt, Date.now())}
            />
          ) : null}
        </span>
      </span>
      {canOpen ? (
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 text-muted-foreground transition-transform motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
      ) : null}
    </>
  );
  return (
    <div
      data-verification-check={check.scriptId}
      data-verification-check-status={check.status}
      className="relative not-first:before:pointer-events-none not-first:before:absolute not-first:before:top-0 not-first:before:right-0 not-first:before:left-8.5 not-first:before:h-px not-first:before:bg-group-divider"
    >
      {canOpen ? (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={detailId}
          data-scroll-anchor-ignore
          onClick={() => setToggled(!open)}
          className={cn(
            ROW_CLASS,
            "cursor-pointer transition-colors select-none hover:bg-muted/40 focus-ring",
          )}
        >
          {row}
        </button>
      ) : (
        <div className={ROW_CLASS}>{row}</div>
      )}
      {open ? (
        <div id={detailId} className="px-3 pt-0.5 pb-3 @lg:pl-8.5">
          {output.length > 0 ? (
            <pre
              data-verification-output="true"
              className="mb-1.5 max-h-56 overflow-auto rounded-md bg-muted/50 px-2.5 py-2 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-foreground"
            >
              {output}
            </pre>
          ) : null}
          <p className="text-xs text-pretty text-muted-foreground">
            {output.length > 0 ? words.detail : `No output. ${words.detail ?? ""}`}
          </p>
        </div>
      ) : null}
    </div>
  );
}

function NoteLine({ note }: { readonly note: ReceiptNote }) {
  const files = note.files === undefined ? null : namedFiles(note.files);
  return (
    <div
      data-receipt-note={note.key}
      className="grid grid-cols-[14px_minmax(0,1fr)] gap-x-2 border-t border-group-divider px-3 py-2 text-foreground"
    >
      {note.key === "pull-request" ? (
        <GitPullRequestIcon aria-hidden="true" className="mt-0.5 size-3.5 text-muted-foreground" />
      ) : (
        <TriangleAlertIcon
          aria-hidden="true"
          className={cn("mt-0.5 size-3.5", TONE_CLASS[note.tone])}
        />
      )}
      <p className="min-w-0 text-pretty break-words">
        {note.text}
        {files?.paths.map((path, index) => (
          <span key={path}>
            {index === 0 ? " " : ", "}
            <span className="font-mono text-[11px]">{path}</span>
          </span>
        ))}
        {files === null ? null : files.more > 0 ? ` and ${files.more} more.` : "."}
        {note.after === undefined ? null : ` ${note.after}`}
      </p>
    </div>
  );
}

function ReceiptFooter({
  run,
  actions,
  formatTime,
}: {
  readonly run: OrchestrationVerificationRun;
  readonly actions: VerificationActions;
  readonly formatTime: (iso: string) => string;
}) {
  const running = run.status === "running";
  const busy = actions.isWorking || actions.isRunning;
  // Keep and undo take the place of the usual buttons until one is picked.
  const testsUndecided = awaitsTestsDecision(run);
  const changed = codeChangedSince(run, actions.receipt);
  const pullRequest = testsUndecided ? null : pullRequestAction(run, actions.receipt);
  return (
    <div className="flex flex-wrap items-center gap-1.5 border-t border-group-divider px-3 py-2">
      {running ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-scroll-anchor-ignore
          onClick={actions.onCancel}
        >
          Stop
        </Button>
      ) : null}
      {testsUndecided ? (
        <>
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={busy}
            data-scroll-anchor-ignore
            onClick={() => actions.onUndoTests(run)}
          >
            <Undo2Icon className="size-3" />
            Undo test changes
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            data-scroll-anchor-ignore
            onClick={() => actions.onKeepTests(run)}
          >
            Keep them
          </Button>
        </>
      ) : null}
      {isFinalFailure(run) && !testsUndecided && !changed ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={busy}
          data-scroll-anchor-ignore
          onClick={() => actions.onAskAgentToFix(run)}
        >
          Ask {actions.agentName ?? "the agent"} to fix
        </Button>
      ) : null}
      {pullRequest === null ? null : pullRequest.kind === "view" ? (
        <Button
          size="xs"
          variant="outline"
          render={
            <a
              href={pullRequest.pullRequest.comment?.url ?? pullRequest.pullRequest.url}
              target="_blank"
              rel="noopener noreferrer"
            />
          }
        >
          View on PR #{pullRequest.pullRequest.number}
        </Button>
      ) : (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={pullRequest.kind === "adding"}
          data-scroll-anchor-ignore
          tooltip="Posts one comment from your account and keeps it up to date."
          onClick={() => actions.onAddToPullRequest(run, pullRequest.pullRequest)}
        >
          {pullRequest.kind === "adding" ? "Adding" : "Add"} to PR #{pullRequest.pullRequest.number}
        </Button>
      )}
      {!running && !testsUndecided && actions.hasVerifyScript ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={busy}
          data-scroll-anchor-ignore
          onClick={actions.onRun}
        >
          Run again
        </Button>
      ) : null}
      {run.status === "failed" && !testsUndecided && actions.hasVerifyScript && !actions.paused ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          data-scroll-anchor-ignore
          onClick={() => actions.onTogglePaused(true)}
        >
          <PauseIcon className="size-3" />
          Pause checks
        </Button>
      ) : null}
      <span className="w-full text-muted-foreground @lg:ml-auto @lg:w-auto">
        {actions.computerLabel}
        {run.finishedAt == null ? null : `, ${formatTime(run.finishedAt)}`}
      </span>
    </div>
  );
}

/** The checks Threadlines ran after a turn: how each went, and on which code. */
export const VerificationCheckCard = memo(function VerificationCheckCard({
  run,
  isLatestRun,
  actions,
  formatTime,
}: {
  readonly run: OrchestrationVerificationRun;
  readonly isLatestRun: boolean;
  readonly actions: VerificationActions | null;
  readonly formatTime: (iso: string) => string;
}) {
  const bodyId = useId();
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? isLatestRun;

  const receipt = isLatestRun ? (actions?.receipt ?? null) : null;
  const verdict = receiptVerdict(run, receipt);
  const stale = codeChangedSince(run, receipt);
  const commit = receipt?.runId === run.runId ? receipt.commit : null;

  return (
    <section
      aria-label="Receipt"
      className="@container mt-2 overflow-hidden surface-group text-xs"
      data-verification-card="true"
      data-verification-run-id={run.runId}
      data-verification-status={run.status}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        data-scroll-anchor-ignore
        onClick={() => setToggled(!open)}
        className="flex w-full min-w-0 cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors select-none hover:bg-muted/40 focus-ring"
      >
        <ReceiptTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0 font-semibold text-foreground">Receipt</span>
        <span
          className={cn(
            "min-w-0 flex-1",
            isLatestRun ? TONE_CLASS[verdict.tone] : TONE_CLASS.muted,
          )}
        >
          {verdict.text}
        </span>
        {commit === null ? null : (
          <span
            aria-label={`Commit ${commit.slice(0, 7)}`}
            className="hidden shrink-0 font-mono text-[11px] text-muted-foreground @lg:inline"
          >
            {commit.slice(0, 7)}
          </span>
        )}
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
      </button>
      {open ? (
        <div id={bodyId}>
          {receiptNotes(run, receipt).map((note) => (
            <NoteLine key={note.key} note={note} />
          ))}
          <div className="border-t border-group-divider">
            {verificationChecksOf(run).map((check) => (
              <CheckRow key={check.scriptId} run={run} check={check} stale={stale} />
            ))}
          </div>
          {isLatestRun && actions !== null ? (
            <ReceiptFooter run={run} actions={actions} formatTime={formatTime} />
          ) : null}
        </div>
      ) : null}
    </section>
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
      <span>Automatic checks are paused for this thread.</span>
      <Button type="button" size="xs" variant="ghost" data-scroll-anchor-ignore onClick={onResume}>
        <PlayIcon className="size-3" />
        Resume checks
      </Button>
    </div>
  );
});
