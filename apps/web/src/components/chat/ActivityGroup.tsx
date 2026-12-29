import { ChevronRightIcon, SquarePenIcon } from "lucide-react";
import { Fragment, memo, useCallback, useMemo, useState, type ReactNode } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { formatDuration } from "../../session-logic";
import {
  activityLineItems,
  liveStretchLines,
  OPEN_TAIL_LINES,
  partitionActivitySteps,
  summarizeRoutineSteps,
  summarizeStretch,
  type ActivityStep,
  type StretchPart,
} from "./activitySteps";
import { activityStepIcon } from "./activityStepIcon";
import { countWord } from "./activityWording";
import { ChatWebLink } from "./ChatWebLink";
import { DiffStatLabel } from "./DiffStatLabel";
import { detailEntranceRef } from "./timelineEntrance";

/**
 * The shared shape of an agent's activity between two things it said, used by
 * the conversation and the Agents tab alike:
 *
 *   › Read 5 files and searched 4 times        ← looking around, folded
 *   ✎ Edited Watcher.ts  +31/-8                ← a line of its own
 *   ✗ 1 of 12 tests failed  21s
 *     refreshes status after a merge: …        ← the failure, no click needed
 *
 * Every line opens: the summary into its steps, a step into the exact command
 * and its output. Steps still running are not drawn here; the surface's live
 * line names them.
 *
 * The stretch the agent is on right now (`live`) is drawn as it happens
 * instead, so work in progress reads as work: its newest steps each on a line,
 * looking around included, and everything before them as one folded line.
 *
 *   › Read 19 files and searched 27 times      ← everything before, folded
 *   ◉ Read Watcher.ts
 *   ⌕ Searched for refreshStatus
 *   ◉ Read Watcher.test.ts
 *   ✎ Edited Watcher.ts  +31/-8                ← the step that just landed
 */

/** Only long steps say how long they took; a 783ms search is noise. */
const SHOW_DURATION_FROM_MS = 10_000;
const OUTPUT_TAIL_LINES = 20;

/** What stopped the agent reads red. A step that failed on the way keeps the
 *  red to its icon, since the agent goes on from it. */
function toneTextClass(step: ActivityStep): string {
  if (step.icon === "error") return "text-destructive-foreground";
  if (step.tone === "fail") return "text-foreground";
  if (step.tone === "warning") return "text-warning-foreground";
  return "text-muted-foreground";
}

function toneIconClass(step: ActivityStep): string {
  if (step.tone === "fail") return "text-destructive-foreground";
  if (step.tone === "warning") return "text-warning-foreground";
  if (step.tone === "pass") return "text-success-foreground";
  return "text-muted-foreground";
}

function outputTail(output: string): string {
  return output.replace(/\r\n/gu, "\n").split("\n").slice(-OUTPUT_TAIL_LINES).join("\n").trimEnd();
}

function CopyTextButton({ label, text }: { label: string; text: string }) {
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({ timeout: 1200 });
  return (
    <button
      type="button"
      className="text-muted-foreground transition-colors duration-150 hover:text-foreground"
      onClick={() => copyToClipboard(text)}
    >
      {isCopied ? "Copied" : label}
    </button>
  );
}

/** The exact call behind a step: the command or tool call, the files it
 *  touched, the tail of its output, how long it took. */
export const ActivityStepDetail = memo(function ActivityStepDetail({
  step,
}: {
  step: ActivityStep;
}) {
  const { command, call, output, exitCode, files, webLinks } = step.detail;
  const tail = output ? outputTail(output) : null;
  const meta = [
    step.durationMs !== null ? formatDuration(step.durationMs) : null,
    exitCode !== undefined ? `exit ${exitCode}` : null,
  ].filter((part): part is string => part !== null);
  const hasBody = Boolean(
    command || call || webLinks?.length || tail || (files && files.length > 0),
  );

  return (
    <div
      className="mt-0.5 mb-1.5 ml-[18px] min-w-0 border-l border-border pl-2.5 font-mono text-[11px] leading-4 text-muted-foreground"
      data-activity-detail="true"
    >
      {command ? (
        <p className="whitespace-pre-wrap break-all text-muted-foreground">
          <span className="text-muted-foreground select-none">$ </span>
          {command}
        </p>
      ) : null}
      {call ? <p className="whitespace-pre-wrap break-all">{call}</p> : null}
      {webLinks?.length ? (
        <ul className="max-h-40 space-y-1 overflow-y-auto font-sans text-xs">
          {webLinks.map(({ url, title }) => (
            <li key={url} className="flex min-w-0 items-baseline gap-2">
              <ChatWebLink
                href={url}
                threadRef={step.detail.threadRef ?? null}
                data-standalone=""
                className="web-link truncate"
              >
                {title ?? url}
              </ChatWebLink>
              {title ? <span className="max-w-1/2 truncate">{new URL(url).hostname}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {files && files.length > 0 ? (
        <ul className="space-y-px">
          {files.map((file) => (
            <li key={file.path} className="flex min-w-0 items-baseline gap-2">
              <span className="min-w-0 truncate" title={file.path}>
                {file.path}
              </span>
              {file.additions !== null && file.deletions !== null ? (
                <span className="shrink-0 text-[10px]">
                  <DiffStatLabel additions={file.additions} deletions={file.deletions} />
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {tail ? (
        <pre className="mt-1 max-h-40 overflow-y-auto font-[inherit] whitespace-pre-wrap wrap-break-word text-muted-foreground">
          {tail}
        </pre>
      ) : null}
      {!hasBody && meta.length === 0 ? (
        // A notice is all in its line, which a narrow window cuts short.
        <p className="font-sans text-muted-foreground">
          {step.icon === "info" ? step.label : "No details recorded for this step."}
        </p>
      ) : null}
      {meta.length > 0 || command || tail ? (
        <p className="mt-0.5 flex flex-wrap items-center gap-x-2.5 font-sans text-[10px] text-muted-foreground">
          {meta.length > 0 ? <span>{meta.join(" · ")}</span> : null}
          {command ? <CopyTextButton label="Copy command" text={command} /> : null}
          {tail ? <CopyTextButton label="Copy output" text={tail} /> : null}
        </p>
      ) : null}
    </div>
  );
});

/** A step inside an opened summary: quieter than a line of its own. */
function ListedStep({
  step,
  open,
  onToggle,
}: {
  step: ActivityStep;
  open: boolean;
  onToggle: (id: string) => void;
}) {
  return (
    <div data-activity-listed-step="true" data-open-fold={open ? "header" : undefined}>
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-[7px] text-left text-xs leading-5 text-muted-foreground transition-colors duration-150 hover:text-foreground"
        aria-expanded={open}
        onClick={() => onToggle(step.id)}
      >
        {activityStepIcon(step, "size-[11px] shrink-0 text-muted-foreground")}
        <span className="min-w-0 truncate">{step.label}</span>
        {step.diff ? (
          <span className="shrink-0 font-mono text-[10px]">
            <DiffStatLabel additions={step.diff.additions} deletions={step.diff.deletions} />
          </span>
        ) : null}
      </button>
      {open ? <ActivityStepDetail step={step} /> : null}
    </div>
  );
}

/** A step on a line of its own: one worth noticing, or any step the agent
 *  just took in the stretch it is on. */
function StepLine({
  step,
  open,
  onToggle,
  extras,
}: {
  step: ActivityStep;
  open: boolean;
  onToggle: (id: string) => void;
  extras: ReactNode;
}) {
  const duration =
    step.durationMs !== null && step.durationMs >= SHOW_DURATION_FROM_MS
      ? formatDuration(step.durationMs)
      : null;
  return (
    <div
      data-activity-line="true"
      data-activity-tone={step.tone}
      data-open-fold={open ? "header" : undefined}
    >
      <button
        type="button"
        className={cn(
          "flex w-full min-w-0 items-center gap-[7px] text-left text-xs leading-5 transition-colors duration-150 hover:text-foreground",
          toneTextClass(step),
        )}
        aria-expanded={open}
        onClick={() => onToggle(step.id)}
      >
        {activityStepIcon(step, cn("size-3 shrink-0", toneIconClass(step)))}
        <span className="min-w-0 truncate">{step.label}</span>
        {step.diff ? (
          <span className="shrink-0 font-mono text-[11px]">
            <DiffStatLabel additions={step.diff.additions} deletions={step.diff.deletions} />
          </span>
        ) : null}
        {duration ? (
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
            {duration}
          </span>
        ) : null}
      </button>
      {step.note && !open ? (
        <p
          className={cn(
            "ml-[19px] truncate text-[11px] leading-4",
            step.tone === "fail"
              ? cn(
                  "font-mono",
                  step.icon === "error" ? "text-destructive-foreground" : "text-muted-foreground",
                )
              : step.tone === "warning"
                ? "text-warning-foreground"
                : "text-muted-foreground",
          )}
          title={step.note}
          data-activity-note="true"
        >
          {step.note}
        </p>
      ) : null}
      {open ? <ActivityStepDetail step={step} /> : null}
      {extras ? <div className="mt-1 ml-[19px]">{extras}</div> : null}
    </div>
  );
}

function EditRunLine({
  label,
  diff,
  steps,
  open,
  onToggle,
  openStepIds,
  onToggleStep,
}: {
  label: string;
  diff: ActivityStep["diff"];
  steps: ReadonlyArray<ActivityStep>;
  open: boolean;
  onToggle: () => void;
  openStepIds: ReadonlySet<string>;
  onToggleStep: (id: string) => void;
}) {
  return (
    <div
      data-activity-line="true"
      data-activity-edit-run="true"
      data-open-fold={open ? "header" : undefined}
    >
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-[7px] text-left text-xs leading-5 text-muted-foreground transition-colors duration-150 hover:text-foreground"
        aria-expanded={open}
        onClick={onToggle}
      >
        <SquarePenIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 truncate">{label}</span>
        {diff ? (
          <span className="shrink-0 font-mono text-[11px]">
            <DiffStatLabel additions={diff.additions} deletions={diff.deletions} />
          </span>
        ) : null}
      </button>
      {open ? (
        <div className="ml-[19px]">
          {steps.map((step) => (
            <ListedStep
              key={step.id}
              step={step}
              open={openStepIds.has(step.id)}
              onToggle={onToggleStep}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function partToneClass(part: StretchPart): string | undefined {
  return part.tone === "fail" || part.tone === "warning" ? "text-foreground" : undefined;
}

/** A stretch the agent has moved on from, as one line: what it looked at,
 *  changed, and ran, with failures brighter than the rest. */
function FoldedLine({
  parts,
  durationMs,
  open,
  onToggle,
}: {
  parts: ReadonlyArray<StretchPart>;
  durationMs: number | null;
  open: boolean;
  onToggle: () => void;
}) {
  const duration =
    durationMs !== null && durationMs >= SHOW_DURATION_FROM_MS ? formatDuration(durationMs) : null;
  return (
    <button
      type="button"
      className="flex w-full min-w-0 items-center gap-[7px] text-left text-xs leading-5 text-muted-foreground transition-colors duration-150 hover:text-foreground"
      aria-expanded={open}
      onClick={onToggle}
      data-activity-fold-line="true"
    >
      <ChevronRightIcon
        className={cn(
          "size-3 shrink-0 text-muted-foreground transition-transform duration-150",
          open && "rotate-90",
        )}
        aria-hidden="true"
      />
      <span className="min-w-0 truncate">
        {parts.map((part, index) => (
          <Fragment key={part.id}>
            {index > 0 ? <span className="text-muted-foreground"> · </span> : null}
            <span className={partToneClass(part)}>{part.text}</span>
            {part.diff ? (
              <span className="ml-1.5 font-mono text-[11px]">
                <DiffStatLabel additions={part.diff.additions} deletions={part.diff.deletions} />
              </span>
            ) : null}
          </Fragment>
        ))}
      </span>
      {duration ? (
        <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
          {duration}
        </span>
      ) : null}
    </button>
  );
}

/** Which of a group's steps stand open, and the toggle for one. The group
 *  holds this, so a step stays open as its stretch goes from live to folded. */
interface OpenSteps {
  openIds: ReadonlySet<string>;
  toggle: (id: string) => void;
}

/**
 * Steps in their settled shape: the looking around as one sentence, then each
 * step worth a line of its own. Folded, they read as one line that opens into
 * that; steps that are one line anyway stay as they are.
 */
function SettledStretch({
  steps,
  renderExtras,
  open: { openIds, toggle },
  folded,
  foldLoneLine = false,
  durationMs,
}: {
  steps: ReadonlyArray<ActivityStep>;
  renderExtras: ((step: ActivityStep) => ReactNode) | undefined;
  open: OpenSteps;
  folded: boolean;
  /** Fold even a single step worth a line, so it drops its note and extras:
   *  above the live lines, whatever came before is one plain line. */
  foldLoneLine?: boolean;
  durationMs: number | null;
}) {
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [foldOpen, setFoldOpen] = useState(false);
  const [earlierOpen, setEarlierOpen] = useState(false);
  const { routine, notable } = useMemo(() => partitionActivitySteps(steps), [steps]);
  const summary = useMemo(
    () => (routine.length > 0 ? summarizeRoutineSteps(routine) : null),
    [routine],
  );
  const lineItems = useMemo(() => activityLineItems(notable), [notable]);
  const lineCount = (summary !== null ? 1 : 0) + lineItems.length;
  const folds = folded && (lineCount > 1 || (foldLoneLine && lineItems.length > 0));
  const stretch = useMemo(
    () => (folds ? summarizeStretch(steps, foldOpen) : null),
    [folds, steps, foldOpen],
  );
  // Neither folded nor live (the Agents tab's last run): the newest lines
  // show, and the ones before them read as one folded line above.
  const earlierCount = stretch === null ? Math.max(0, lineItems.length - OPEN_TAIL_LINES) : 0;
  const earlier = useMemo(
    () =>
      earlierCount > 0
        ? summarizeStretch(
            lineItems
              .slice(0, earlierCount)
              .flatMap((item) => (item.kind === "step" ? [item.step] : item.steps)),
            earlierOpen,
          )
        : null,
    [earlierCount, lineItems, earlierOpen],
  );

  if (summary === null && lineItems.length === 0) {
    return null;
  }

  // A summary standing for a single step opens straight into that step.
  const lone = routine.length === 1 ? routine[0]! : null;
  const summaryExpanded = lone ? openIds.has(lone.id) : summaryOpen;

  const renderItem = (item: (typeof lineItems)[number]) =>
    item.kind === "step" ? (
      <StepLine
        key={item.step.id}
        step={item.step}
        open={openIds.has(item.step.id)}
        onToggle={toggle}
        extras={renderExtras?.(item.step) ?? null}
      />
    ) : (
      <EditRunLine
        key={item.id}
        label={item.label}
        diff={item.diff}
        steps={item.steps}
        open={openIds.has(item.id)}
        onToggle={() => toggle(item.id)}
        openStepIds={openIds}
        onToggleStep={toggle}
      />
    );

  const lines = (
    <>
      {summary !== null ? (
        <div data-activity-summary="true" data-open-fold={summaryExpanded ? "header" : undefined}>
          <button
            type="button"
            className="flex w-full min-w-0 items-center gap-[7px] text-left text-xs leading-5 text-muted-foreground transition-colors duration-150 hover:text-foreground"
            aria-expanded={summaryExpanded}
            onClick={() => (lone ? toggle(lone.id) : setSummaryOpen((value) => !value))}
          >
            <ChevronRightIcon
              className={cn(
                "size-3 shrink-0 text-muted-foreground transition-transform duration-150",
                summaryExpanded && "rotate-90",
              )}
              aria-hidden="true"
            />
            <span className="min-w-0 truncate">{summary}</span>
          </button>
          {lone && summaryExpanded ? <ActivityStepDetail step={lone} /> : null}
          {!lone && summaryOpen ? (
            <div className="ml-[19px]" data-activity-steps="true">
              {routine.map((step) => (
                <ListedStep
                  key={step.id}
                  step={step}
                  open={openIds.has(step.id)}
                  onToggle={toggle}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {earlier !== null ? (
        <div data-activity-earlier="true" data-open-fold={earlierOpen ? "header" : undefined}>
          <FoldedLine
            parts={earlier}
            durationMs={null}
            open={earlierOpen}
            onToggle={() => setEarlierOpen((value) => !value)}
          />
          {earlierOpen ? (
            <div className="ml-[19px]">{lineItems.slice(0, earlierCount).map(renderItem)}</div>
          ) : null}
        </div>
      ) : null}
      {lineItems.slice(earlierCount).map(renderItem)}
    </>
  );

  if (stretch === null) {
    return lines;
  }
  return (
    <div data-open-fold={foldOpen ? "header" : undefined}>
      <FoldedLine
        parts={stretch}
        durationMs={durationMs}
        open={foldOpen}
        onToggle={() => setFoldOpen((value) => !value)}
      />
      {foldOpen ? <div className="ml-[19px]">{lines}</div> : null}
    </div>
  );
}

/** The stretch the agent is on, drawn as it happens: everything before its
 *  newest steps as one folded line, then those steps, each on a line. */
function LiveStretch({
  earlier,
  tail,
  renderExtras,
  open,
}: {
  earlier: ReadonlyArray<ActivityStep>;
  tail: ReadonlyArray<ActivityStep>;
  renderExtras: ((step: ActivityStep) => ReactNode) | undefined;
  open: OpenSteps;
}) {
  // Lines already there when the stretch first draws stay put (a thread opened
  // mid-turn, a row scrolled back into view); one that lands later fades in.
  const [drawnAtMount] = useState<ReadonlySet<string>>(() => new Set(tail.map((step) => step.id)));
  return (
    <>
      {earlier.length > 0 ? (
        <div data-activity-earlier="true">
          <SettledStretch
            steps={earlier}
            renderExtras={renderExtras}
            open={open}
            folded
            foldLoneLine
            durationMs={null}
          />
        </div>
      ) : null}
      {tail.map((step) => (
        <div key={step.id} ref={drawnAtMount.has(step.id) ? undefined : detailEntranceRef}>
          <StepLine
            step={step}
            open={open.openIds.has(step.id)}
            onToggle={open.toggle}
            extras={renderExtras?.(step) ?? null}
          />
        </div>
      ))}
    </>
  );
}

export interface StepsBehind {
  readonly steps: ReadonlyArray<ActivityStep>;
  readonly open: boolean;
  readonly onToggle: () => void;
}

export interface ActivityGroupProps {
  /** Every step between two things the agent said, in order. Running steps
   *  are skipped: the live line names them. */
  steps: ReadonlyArray<ActivityStep>;
  /** Anything a surface hangs under a step of its own: a sign-in card, the
   *  images a step produced. */
  renderExtras?: ((step: ActivityStep) => ReactNode) | undefined;
  /** The agent has moved on from this stretch: it reads as one line that
   *  opens into the group. A group that is one line anyway stays as it is. */
  folded?: boolean | undefined;
  /** The agent is on this stretch right now: its newest steps each take a
   *  line as they land, and the ones before them fold above. A folded stretch
   *  is never live. */
  live?: boolean | undefined;
  /** Every step takes a line, in the order they landed, and nothing folds. */
  listed?: boolean | undefined;
  /** Steps after `steps` that wait behind one line, which opens them. */
  behind?: StepsBehind | undefined;
  /** How long the stretch took, shown on its folded line. */
  durationMs?: number | null | undefined;
  className?: string | undefined;
}

export const ActivityGroup = memo(function ActivityGroup({
  steps,
  renderExtras,
  folded = false,
  live = false,
  listed = false,
  behind,
  durationMs = null,
  className,
}: ActivityGroupProps) {
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback((id: string) => {
    setOpenIds((current) => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);
  const open = useMemo(() => ({ openIds, toggle }), [openIds, toggle]);
  const liveLines = useMemo(
    () =>
      listed
        ? { earlier: [], tail: steps.filter((step) => !step.running) }
        : live && !folded
          ? liveStretchLines(steps)
          : null,
    [folded, listed, live, steps],
  );

  if (!steps.some((step) => !step.running)) {
    return null;
  }
  return (
    <div
      className={cn("min-w-0", className)}
      data-activity-group="true"
      data-activity-folded={folded ? "true" : undefined}
    >
      {/* Until a step worth a line lands (so far only a thought, a tool
          load), a live stretch reads as its settled lines. */}
      {liveLines !== null && liveLines.tail.length > 0 ? (
        <LiveStretch
          earlier={liveLines.earlier}
          tail={liveLines.tail}
          renderExtras={renderExtras}
          open={open}
        />
      ) : (
        <SettledStretch
          steps={steps}
          renderExtras={renderExtras}
          open={open}
          folded={folded}
          durationMs={durationMs}
        />
      )}
      {behind !== undefined && behind.steps.length > 0 ? (
        <div data-activity-behind="true" data-open-fold={behind.open ? "header" : undefined}>
          <div className="tabular-nums">
            <FoldedLine
              parts={[
                {
                  id: "behind",
                  text: countWord(behind.steps.length, "more step"),
                  tone: "neutral",
                  diff: null,
                },
              ]}
              durationMs={null}
              open={behind.open}
              onToggle={behind.onToggle}
            />
          </div>
          {behind.open ? (
            <div className="ml-[19px]">
              {behind.steps.map((step) => (
                <StepLine
                  key={step.id}
                  step={step}
                  open={openIds.has(step.id)}
                  onToggle={toggle}
                  extras={renderExtras?.(step) ?? null}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
