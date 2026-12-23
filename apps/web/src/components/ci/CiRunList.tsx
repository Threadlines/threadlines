import type { CiRun, EnvironmentId } from "@threadlines/contracts";
import { ChevronRightIcon } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";

import { useSharedAgeTick } from "../../hooks/useSharedTimeTick";
import { ciServerTime } from "../../lib/ciReactQuery";
import { cn } from "../../lib/utils";
import { MetaSeparator, PullRequestActorAvatar } from "../pull-requests/pullRequestPresentation";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { TickingText } from "../ui/TickingText";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { CI_STATUS_WORDS, ciLiveText, ciSpan, isCiLive, type CiRunRow } from "./ci.logic";
import {
  arrangeCiChanges,
  ciChangeHasRun,
  ciChangePlace,
  ciDays,
  ciFailureText,
  ciMainRun,
  ciRunLabel,
  ciTimeLeft,
  ciUsualMs,
  isCiBot,
  isCiFailing,
  type CiChange,
} from "./ciChanges.logic";
import {
  CI_CHEVRON_CLASS,
  CI_FOLD_CLASS,
  CI_TIME_CLASS,
  CiAge,
  CiElapsed,
  CiJobBar,
  CiStatusGlyph,
  ciFillClass,
  ciJobStatuses,
} from "./ciPresentation";

const GROUP_LABEL_CLASS = "mb-1 text-xs font-medium text-muted-foreground select-none";

/** Opens one run of a repository. */
type SelectRun = (repositoryKey: string, runId: string) => void;

/** What changed and how its runs went: what is going on first, then day by day. */
export function CiRunList({
  changes,
  pastRows,
  repositoryLabels,
  showsRepository,
  selectedRun,
  onSelect,
  older,
  children,
}: {
  readonly changes: readonly CiChange[];
  /** Every run the page knows, to tell how long one usually takes. */
  readonly pastRows: readonly CiRunRow[];
  readonly repositoryLabels: ReadonlyMap<string, string>;
  /** Several repositories are on show, so each row names its own. */
  readonly showsRepository: boolean;
  readonly selectedRun: { readonly repositoryKey: string; readonly runId: string } | null;
  readonly onSelect: SelectRun;
  /** Reads further back; null when there is nothing older to read. */
  readonly older: { readonly isLoading: boolean; readonly load: () => void } | null;
  /** Stands between what runs now and what is over. */
  readonly children?: ReactNode;
}) {
  const [opensBackground, setOpensBackground] = useState(false);
  const nowMs = useSharedAgeTick(60_000);
  const { live, finished, background } = arrangeCiChanges(changes);
  const backgroundRuns = background.reduce((count, { runs }) => count + runs.length, 0);
  const isSelected = (change: CiChange) =>
    selectedRun !== null && ciChangeHasRun(change, selectedRun.repositoryKey, selectedRun.runId);
  // The run on screen is never folded away.
  const showsBackground = opensBackground || background.some(isSelected);
  const renderRow = (change: CiChange) => (
    // The line between two rows is this box's, or it would bend with the row's corners.
    <div key={change.key}>
      <CiChangeRow
        change={change}
        pastRows={pastRows}
        repositoryLabel={
          showsRepository ? (repositoryLabels.get(change.repositoryKey) ?? null) : null
        }
        selected={isSelected(change)}
        onSelect={onSelect}
      />
    </div>
  );
  return (
    <div className="@container flex flex-col">
      {live.length > 0 ? (
        <section className="mt-6">
          <h2 className={GROUP_LABEL_CLASS}>In progress</h2>
          <div className="flex flex-col divide-y divide-border/50">{live.map(renderRow)}</div>
        </section>
      ) : null}
      {children}
      {ciDays(finished, nowMs).map((day) => (
        <section key={day.label} className="mt-6">
          <h2 className={GROUP_LABEL_CLASS}>{day.label}</h2>
          <div className="flex flex-col divide-y divide-border/50">
            {day.changes.map(renderRow)}
          </div>
        </section>
      ))}
      {background.length > 0 ? (
        <div className="mt-2">
          <button
            type="button"
            className={CI_FOLD_CLASS}
            aria-expanded={showsBackground}
            onClick={() => setOpensBackground(!showsBackground)}
          >
            <ChevronRightIcon
              aria-hidden
              className={cn(CI_CHEVRON_CLASS, showsBackground && "rotate-90")}
            />
            {backgroundRuns === 1 ? "1 quick passing run" : `${backgroundRuns} quick passing runs`}
          </button>
          {showsBackground ? (
            <div className="flex flex-col divide-y divide-border/50">
              {background.map(renderRow)}
            </div>
          ) : null}
        </div>
      ) : null}
      {older ? (
        <Button
          variant="outline"
          size="sm"
          className="mt-4 self-start"
          disabled={older.isLoading}
          onClick={older.load}
        >
          {older.isLoading ? "Loading…" : "Show older runs"}
        </Button>
      ) : null}
    </div>
  );
}

function CiChangeRow({
  change,
  pastRows,
  repositoryLabel,
  selected,
  onSelect,
}: {
  readonly change: CiChange;
  readonly pastRows: readonly CiRunRow[];
  readonly repositoryLabel: string | null;
  readonly selected: boolean;
  readonly onSelect: SelectRun;
}) {
  const { runs, environmentId, repositoryKey, actor } = change;
  const only = runs.length === 1 ? runs[0]! : null;
  const isLive = isCiLive(change.status);
  const live = runs.filter((run) => isCiLive(run.status));
  const failing = runs.filter(isCiFailing);
  const failures = failing.map((run) => ciFailureText(run, only !== null));
  const place = ciChangePlace(change);
  const facts: readonly { readonly key: string; readonly content: ReactNode }[] = [
    ...place.map((fact) => ({
      key: fact,
      content: <span className={cn("truncate", fact.startsWith("#") && "font-mono")}>{fact}</span>,
    })),
    ...(only && only.workflowName !== change.title && !isLive
      ? [{ key: "workflow", content: <span className="truncate">{only.workflowName}</span> }]
      : []),
    ...(repositoryLabel === null
      ? []
      : [{ key: "repository", content: <span className="truncate">{repositoryLabel}</span> }]),
    ...(actor
      ? [
          {
            key: "actor",
            content: (
              <>
                <PullRequestActorAvatar actor={{ ...actor, isBot: isCiBot(actor) }} />
                <span className="truncate">{actor.login.replace(/\[bot\]$/u, "")}</span>
              </>
            ),
          },
        ]
      : []),
  ];
  return (
    <div
      className={cn(
        "relative -mx-2 rounded-md transition-colors hover:bg-muted",
        selected && "bg-accent hover:bg-accent",
      )}
    >
      {/* Under the content rather than around it: a live run's line is a button
          of its own. The content lets every other click through to here. */}
      <button
        type="button"
        className="absolute inset-0 w-full cursor-pointer rounded-md focus-ring"
        aria-current={selected ? "true" : undefined}
        aria-label={[
          `${CI_STATUS_WORDS[change.status]}: ${change.title}`,
          ...place,
          ...(repositoryLabel === null ? [] : [repositoryLabel]),
          ...failures.filter((text) => text !== CI_STATUS_WORDS[change.status]),
        ].join(", ")}
        data-testid="ci-run-row"
        onClick={() => onSelect(repositoryKey, ciMainRun(change).id)}
      />
      <div className="pointer-events-none relative flex items-start gap-2.5 px-2 py-2.5 select-none">
        <CiStatusGlyph status={change.status} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex items-start gap-3">
            <span className="line-clamp-2 min-w-0 flex-1 text-sm font-medium wrap-anywhere text-foreground/90">
              {change.title}
            </span>
            <span className={cn(CI_TIME_CLASS, isLive && "text-foreground")}>
              {isLive ? (
                <CiElapsed environmentId={environmentId} since={change.at} />
              ) : (
                <CiAge environmentId={environmentId} at={change.at} />
              )}
            </span>
          </div>
          {failing.map((run, index) => (
            <span key={run.id} className="text-xs wrap-anywhere text-destructive-foreground">
              {failures[index]}
            </span>
          ))}
          <div className="flex min-w-0 items-center gap-3 text-xs text-muted-foreground">
            <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden whitespace-nowrap">
              {facts.map(({ key, content }, index) => (
                <Fragment key={key}>
                  {index > 0 ? <MetaSeparator /> : null}
                  <span
                    className={cn(
                      "flex items-center gap-1.5",
                      key.startsWith("#") ? "shrink-0" : "min-w-0",
                    )}
                  >
                    {content}
                  </span>
                </Fragment>
              ))}
            </span>
            {only === null ? (
              <CiRunPips runs={runs} />
            ) : isLive || only.status === "skipped" ? null : (
              <span className="shrink-0 font-mono tabular-nums">
                {ciSpan(only.startedAt, only.updatedAt)}
              </span>
            )}
          </div>
          {live.length > 0 ? (
            <div className="mt-1.5 flex flex-col">
              {live.map((run) => (
                <CiLiveLine
                  key={run.id}
                  run={run}
                  // The title above names a run that is alone.
                  label={only ? null : ciRunLabel(run)}
                  environmentId={environmentId}
                  usualMs={ciUsualMs(pastRows, { repositoryKey, environmentId, run })}
                  onSelect={() => onSelect(repositoryKey, run.id)}
                />
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * One run that is going on: its name, a piece of bar per job, and what it is
 * doing. One that has not started has no jobs to draw, only a reason.
 */
function CiLiveLine({
  run,
  label,
  environmentId,
  usualMs,
  onSelect,
}: {
  readonly run: CiRun;
  readonly label: string | null;
  readonly environmentId: EnvironmentId;
  readonly usualMs: number | null;
  readonly onSelect: () => void;
}) {
  const isRunning = run.status === "running";
  const doing = ciLiveText(run);
  const text = () => {
    const elapsed = ciServerTime(environmentId, Date.now()) - Date.parse(run.startedAt);
    const left = isRunning ? ciTimeLeft(usualMs, elapsed) : null;
    return left === null ? doing : `${doing} · ${left}`;
  };
  return (
    <button
      type="button"
      className={cn(
        "pointer-events-auto -mx-2 grid cursor-pointer grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-foreground/5 focus-ring",
        label === null
          ? isRunning && "@lg:grid-cols-[minmax(0,1fr)_15rem]"
          : isRunning
            ? "@lg:grid-cols-[7.5rem_minmax(0,1fr)_15rem]"
            : "@lg:grid-cols-[7.5rem_minmax(0,1fr)]",
      )}
      data-testid="ci-live-run"
      onClick={onSelect}
    >
      {label === null ? null : <span className="truncate text-foreground/90">{label}</span>}
      {isRunning ? (
        <span className="col-span-2 row-start-2 @lg:col-span-1 @lg:row-start-auto">
          <CiJobBar statuses={ciJobStatuses(run)} />
        </span>
      ) : null}
      <TickingText
        active={isRunning && usualMs !== null}
        compute={text}
        className={cn(
          "truncate text-muted-foreground tabular-nums",
          label !== null
            ? "text-right @lg:text-left"
            : isRunning
              ? "col-span-2 @lg:col-span-1"
              : "col-span-2",
        )}
      />
    </button>
  );
}

const PIPS_MAX = 12;

/** One mark per run of a change, with their names on hover. */
function CiRunPips({ runs }: { readonly runs: readonly CiRun[] }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className="pointer-events-auto relative -my-1 flex shrink-0 cursor-default items-center gap-[3px] py-1"
            data-testid="ci-pips"
          />
        }
      >
        {runs.slice(0, PIPS_MAX).map((run) => (
          <span key={run.id} className={cn("h-3 w-1 rounded-full", ciFillClass(run.status))} />
        ))}
        {runs.length > PIPS_MAX ? (
          <span className="ps-1 tabular-nums">+{runs.length - PIPS_MAX}</span>
        ) : null}
      </TooltipTrigger>
      <TooltipPopup side="top" align="end">
        <span className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-2 gap-y-0.5 py-0.5">
          {runs.map((run) => (
            <Fragment key={run.id}>
              <CiStatusGlyph status={run.status} size="step" />
              <span className="self-center">{ciRunLabel(run)}</span>
              <span className="self-center ps-3 text-right font-mono text-muted-foreground tabular-nums">
                {isCiLive(run.status) || run.status === "skipped"
                  ? CI_STATUS_WORDS[run.status]
                  : ciSpan(run.startedAt, run.updatedAt)}
              </span>
            </Fragment>
          ))}
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}

const SKELETON_ROWS = [
  { title: "w-3/5", meta: "w-28" },
  { title: "w-4/5", meta: "w-36" },
  { title: "w-2/5", meta: "w-24" },
  { title: "w-3/4", meta: "w-32" },
  { title: "w-1/2", meta: "w-28" },
] as const;

export function CiRunListSkeleton() {
  return (
    <section className="mt-6" role="status" aria-label="Loading runs">
      <Skeleton className="mb-2 h-2.5 w-20 rounded-full" />
      <div className="flex flex-col divide-y divide-border/50">
        {SKELETON_ROWS.map((row) => (
          <div key={row.title} className="flex items-start gap-2.5 py-2.5">
            <span className="flex h-5 items-center">
              <Skeleton className="size-4 rounded-full" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex h-5 items-center">
                <Skeleton className={cn("h-3 rounded-full", row.title)} />
              </span>
              <span className="flex h-4 items-center">
                <Skeleton className={cn("h-2.5 rounded-full", row.meta)} />
              </span>
            </span>
            <span className="flex h-5 items-center">
              <Skeleton className="h-2.5 w-10 rounded-full" />
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
