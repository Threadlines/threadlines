import type { CiRun, EnvironmentId } from "@threadlines/contracts";
import { ChevronRightIcon, PlayIcon } from "lucide-react";
import { type KeyboardEvent, useState } from "react";

import { cn } from "../../lib/utils";
import { MetaSeparator } from "../pull-requests/pullRequestPresentation";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { CI_STATUS_WORDS, ciSpan, isCiLive } from "./ci.logic";
import { ciRunMs } from "./ciChanges.logic";
import { ciFullBarMs, pickCiTracks, type CiTrack } from "./ciOverview.logic";
import { CI_CHEVRON_CLASS, CiAge, CiElapsed, CiStatusGlyph, ciFillClass } from "./ciPresentation";

const HEADING_CLASS = "mb-2 text-xs font-medium text-muted-foreground select-none";
/** As wide as a row's hover fill, so the glyphs in here and in the rows share one edge. */
const BOX_CLASS = "surface-group -mx-2 flex flex-col divide-y divide-group-divider";
const ROW_CLASS = "flex h-13 items-center gap-2.5 px-2";

/** How main and the releases are doing: one line per workflow, with its latest runs as bars. */
export function CiWorkflowOverview({
  tracks,
  repositoryLabels,
  showsRepository,
  canStart,
  showsAll,
  onShowsAllChange,
  onOpenRun,
  onStart,
}: {
  readonly tracks: readonly CiTrack[];
  readonly repositoryLabels: ReadonlyMap<string, string>;
  readonly showsRepository: boolean;
  /** Whether the account may start workflows in this repository. */
  readonly canStart: (repositoryKey: string) => boolean;
  readonly showsAll: boolean;
  readonly onShowsAllChange: (showsAll: boolean) => void;
  readonly onOpenRun: (repositoryKey: string, runId: string) => void;
  readonly onStart: (track: CiTrack) => void;
}) {
  const picked = pickCiTracks(tracks);
  const shown = showsAll ? tracks : picked;
  const hidden = tracks.length - picked.length;
  const startable = shown.filter((track) => track.canStart && canStart(track.repositoryKey));
  return (
    <section className="mt-6" data-testid="ci-workflows">
      <h2 className={HEADING_CLASS}>Workflows</h2>
      <div className={BOX_CLASS}>
        {shown.map((track) => (
          <CiTrackRow
            key={track.key}
            track={track}
            repositoryLabel={
              showsRepository ? (repositoryLabels.get(track.repositoryKey) ?? null) : null
            }
            hasStartColumn={startable.length > 0}
            onOpenRun={(runId) => onOpenRun(track.repositoryKey, runId)}
            onStart={startable.includes(track) ? () => onStart(track) : null}
          />
        ))}
        {hidden > 0 ? (
          <button
            type="button"
            className="flex cursor-pointer items-center gap-2.5 rounded-b-lg px-2 py-2 text-left text-xs text-muted-foreground transition-colors select-none hover:text-foreground focus-ring"
            aria-expanded={showsAll}
            onClick={() => onShowsAllChange(!showsAll)}
          >
            <ChevronRightIcon
              aria-hidden
              className={cn(CI_CHEVRON_CLASS, showsAll && "rotate-90")}
            />
            {showsAll ? "Show fewer" : `${hidden} more`}
          </button>
        ) : null}
      </div>
    </section>
  );
}

function CiTrackRow({
  track,
  repositoryLabel,
  hasStartColumn,
  onOpenRun,
  onStart,
}: {
  readonly track: CiTrack;
  readonly repositoryLabel: string | null;
  /** Another line has a button, so this one leaves its place empty to keep the bars in line. */
  readonly hasStartColumn: boolean;
  readonly onOpenRun: (runId: string) => void;
  readonly onStart: (() => void) | null;
}) {
  const [pointedId, setPointedId] = useState<string | null>(null);
  const latest = track.runs[0]!;
  const told = track.runs.find((run) => run.id === pointedId) ?? latest;
  const name = repositoryLabel === null ? track.name : `${track.name} in ${repositoryLabel}`;
  return (
    <div className={cn(ROW_CLASS, "relative")}>
      <button
        type="button"
        className="absolute inset-0 w-full cursor-pointer rounded-lg transition-colors hover:bg-foreground/3 focus-ring"
        aria-label={`${name}, latest run: ${CI_STATUS_WORDS[latest.status]}`}
        data-testid="ci-workflow-row"
        onClick={() => onOpenRun(latest.id)}
      />
      <div className="pointer-events-none relative flex min-w-0 flex-1 items-center gap-2.5 select-none">
        <CiStatusGlyph status={latest.status} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-foreground/90">{track.name}</p>
          <p className="flex min-w-0 items-center gap-1.5 overflow-hidden text-xs whitespace-nowrap text-muted-foreground">
            {repositoryLabel === null ? null : (
              <>
                <span className="truncate">{repositoryLabel}</span>
                <MetaSeparator />
              </>
            )}
            <CiToldRun run={told} environmentId={track.environmentId} />
          </p>
        </div>
        <CiHistoryBars
          name={name}
          environmentId={track.environmentId}
          runs={track.runs}
          pointedId={pointedId}
          onPoint={setPointedId}
          onOpenRun={onOpenRun}
        />
      </div>
      {onStart ? (
        <Button
          variant="outline"
          size="xs"
          className="relative w-15 shrink-0"
          aria-label={`Run ${name}…`}
          onClick={onStart}
        >
          <PlayIcon className="size-3" />
          Run…
        </Button>
      ) : hasStartColumn ? (
        <span aria-hidden className="w-15 shrink-0" />
      ) : null}
    </div>
  );
}

function CiToldRun({
  run,
  environmentId,
}: {
  readonly run: CiRun;
  readonly environmentId: EnvironmentId;
}) {
  if (isCiLive(run.status)) {
    return (
      <span className="shrink-0">
        {CI_STATUS_WORDS[run.status]}{" "}
        <span className="font-mono tabular-nums">
          <CiElapsed environmentId={environmentId} since={run.startedAt} />
        </span>
      </span>
    );
  }
  return (
    <>
      <span className="shrink-0">
        {CI_STATUS_WORDS[run.status]} <CiAge environmentId={environmentId} at={run.updatedAt} />
      </span>
      {/* A skipped run has times too, though it never ran. */}
      {run.status === "skipped" ? null : (
        <>
          <MetaSeparator />
          <span className="shrink-0 tabular-nums">{ciSpan(run.startedAt, run.updatedAt)}</span>
        </>
      )}
    </>
  );
}

const BARS = 24;
/** The rest have no room on a phone, or beside an open run. */
const BARS_NARROW = 12;
const BAR_MIN = 0.22;

/**
 * The latest runs, the newest at the right, each as tall as it took. Pointing at
 * one tells about it in the line's own words. For the keyboard they are one stop
 * on the way, with the arrow keys to move along them.
 */
function CiHistoryBars({
  name,
  environmentId,
  runs,
  pointedId,
  onPoint,
  onOpenRun,
}: {
  readonly name: string;
  readonly environmentId: EnvironmentId;
  readonly runs: readonly CiRun[];
  readonly pointedId: string | null;
  readonly onPoint: (runId: string | null) => void;
  readonly onOpenRun: (runId: string) => void;
}) {
  const shown = runs.slice(0, BARS);
  const full = ciFullBarMs(shown);
  const slots = Array.from({ length: BARS }, (_, index) => shown[BARS - 1 - index] ?? null);
  const stop = shown.some((run) => run.id === pointedId) ? pointedId : shown[0]?.id;
  const moveAlong = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const bars = [...event.currentTarget.querySelectorAll("button")];
    bars[bars.findIndex((bar) => bar === document.activeElement) + step]?.focus();
  };
  return (
    <div
      role="group"
      aria-label={`Latest runs of ${name}`}
      className="flex h-6 shrink-0 items-end"
      data-testid="ci-history"
      onPointerLeave={() => onPoint(null)}
      onBlur={() => onPoint(null)}
      onKeyDown={moveAlong}
    >
      {slots.map((run, index) => {
        const slotClass = cn(
          "flex h-full w-1.5 items-end justify-center",
          index < BARS - BARS_NARROW && "@max-lg:hidden",
        );
        if (run === null) {
          return (
            // oxlint-disable-next-line react/no-array-index-key -- an empty slot is only its place
            <span key={index} aria-hidden className={slotClass}>
              <span className="h-0.5 w-1 rounded-full bg-muted-foreground/15" />
            </span>
          );
        }
        const height = isCiLive(run.status)
          ? 1
          : Math.min(1, Math.max(BAR_MIN, ciRunMs(run) / full));
        return (
          <button
            key={run.id}
            type="button"
            tabIndex={run.id === stop ? 0 : -1}
            className={cn(
              slotClass,
              "cursor-pointer rounded-xs transition-opacity focus-ring can-hover:pointer-events-auto",
              pointedId !== null && pointedId !== run.id && "opacity-45",
            )}
            onPointerEnter={() => onPoint(run.id)}
            onFocus={() => onPoint(run.id)}
            onClick={() => onOpenRun(run.id)}
          >
            <span
              aria-hidden
              className={cn("w-1 rounded-full", ciFillClass(run.status))}
              style={{ height: `${Math.round(height * 100)}%` }}
            />
            <span className="sr-only">
              {CI_STATUS_WORDS[run.status]}{" "}
              <CiAge environmentId={environmentId} at={run.updatedAt} />
            </span>
          </button>
        );
      })}
    </div>
  );
}

const SKELETON_WIDTHS = ["w-16", "w-44", "w-28", "w-36"];

/** As many lines as there were the last time, so the rows below stay where they are drawn. */
export function CiWorkflowOverviewSkeleton({
  lines,
  hasMore,
}: {
  readonly lines: number;
  readonly hasMore: boolean;
}) {
  return (
    <section className="mt-6" role="status" aria-label="Loading workflows">
      <h2 className={HEADING_CLASS}>Workflows</h2>
      <div className={BOX_CLASS}>
        {Array.from({ length: lines === 0 ? 2 : lines }, (_, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- a line is only its place
          <div key={index} className={ROW_CLASS}>
            <Skeleton className="size-4 rounded-full" />
            <span className="flex flex-1 flex-col gap-2">
              <Skeleton
                className={cn("h-3 rounded-full", SKELETON_WIDTHS[index % SKELETON_WIDTHS.length])}
              />
              <Skeleton className="h-2.5 w-28 rounded-full" />
            </span>
          </div>
        ))}
        {hasMore ? (
          <div className="flex h-8 items-center gap-2.5 px-2">
            <Skeleton className="ms-6.5 h-2.5 w-12 rounded-full" />
          </div>
        ) : null}
      </div>
    </section>
  );
}
