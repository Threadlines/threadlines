import type {
  CheckReceipt,
  OrchestrationVerificationCheck,
  OrchestrationVerificationRun,
} from "@threadlines/contracts";
import { awaitsTestsDecision, verificationChecksOf } from "@threadlines/shared/threadVerification";
import {
  CircleDashedIcon,
  GitPullRequestIcon,
  LoaderIcon,
  PauseIcon,
  PlayIcon,
  ReceiptTextIcon,
  TriangleAlertIcon,
  Undo2Icon,
} from "lucide-react";
import { memo, useId, useState } from "react";

import { cn } from "~/lib/utils";
import { formatDuration } from "../../session-logic";
import { Button } from "../ui/button";
import { TickingText } from "../ui/TickingText";
import type { AgentCheck } from "./agentChecks.logic";
import { AgentChecks, type SaveCheckActions } from "./AgentChecks";
import type { TurnOnChecksActions } from "./ChecksToTurnOn";
import {
  FailedGlyph,
  PassedGlyph,
  ReceiptRow,
  ROW_BUTTON_CLASS,
  RowChevron,
  RowOutput,
  TONE_CLASS,
} from "./ReceiptRow";
import {
  type ReceiptNote,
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
  /** Null where the project can't get another check. */
  readonly saveCheck: SaveCheckActions | null;
  /** Null outside the threads "Set up checks" started. */
  readonly turnOnChecks: TurnOnChecksActions | null;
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

export function formatElapsedSince(startedAt: string, nowMs: number): string {
  const startedMs = Date.parse(startedAt);
  const totalSeconds = Number.isNaN(startedMs)
    ? 0
    : Math.floor(Math.max(0, nowMs - startedMs) / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  return minutes === 0 ? `${totalSeconds}s` : `${minutes}m ${totalSeconds % 60}s`;
}

function CheckGlyph({ run, check }: CheckRowProps) {
  if (check.status === "passed") return <PassedGlyph />;
  if (check.status === "failed") return <FailedGlyph />;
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

function CheckRow({ run, check, stale }: CheckRowProps & { readonly stale: boolean }) {
  const words = checkRowWords(run, check);
  const ended = check.status === "passed" || check.status === "failed";
  return (
    <ReceiptRow
      data-verification-check={check.scriptId}
      data-verification-check-status={check.status}
      glyph={<CheckGlyph run={run} check={check} />}
      name={check.scriptName}
      command={check.command === check.scriptName ? null : check.command}
      result={words.text}
      tone={words.tone}
      time={
        ended && check.durationMs != null ? (
          formatDuration(check.durationMs)
        ) : check.status === "running" && run.status === "running" ? (
          <TickingText
            active
            compute={() => formatElapsedSince(check.startedAt ?? run.startedAt, Date.now())}
          />
        ) : null
      }
      faded={stale}
      startsOpen={check.status === "failed"}
      detail={
        ended ? <RowOutput output={check.outputTail?.trim() ?? ""} text={words.detail} /> : null
      }
    />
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
  agentChecks,
  agentName,
}: {
  readonly run: OrchestrationVerificationRun;
  readonly isLatestRun: boolean;
  readonly actions: VerificationActions | null;
  readonly formatTime: (iso: string) => string;
  /** What the turn's agent ran itself, and who that is. */
  readonly agentChecks: ReadonlyArray<AgentCheck>;
  readonly agentName: string | null;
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
      data-open-fold={toggled === true ? "header" : undefined}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        data-scroll-anchor-ignore
        onClick={() => setToggled(!open)}
        className={cn(
          "flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left",
          ROW_BUTTON_CLASS,
        )}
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
        <RowChevron open={open} />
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
          {agentChecks.length > 0 ? (
            <AgentChecks
              checks={agentChecks}
              agentName={agentName}
              save={actions?.saveCheck ?? null}
              besideReceipt
            />
          ) : null}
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
