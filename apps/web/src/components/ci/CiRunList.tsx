import type { CiRun } from "@threadlines/contracts";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { ciRunPlace, ciRunStatusLine, groupCiRuns, isCiLive, type CiRunRow } from "./ci.logic";
import {
  CI_CHEVRON_CLASS,
  CI_FOLD_CLASS,
  CI_TIME_CLASS,
  CiAge,
  CiElapsed,
  CiStatusGlyph,
} from "./ciPresentation";

const GROUP_LABEL_CLASS = "mb-1 text-xs font-medium text-muted-foreground select-none";

/** The runs, what is going on first. */
export function CiRunList({
  rows,
  repositoryLabels,
  showsRepository,
  selectedRow,
  onSelect,
  older,
}: {
  readonly rows: readonly CiRunRow[];
  readonly repositoryLabels: ReadonlyMap<string, string>;
  /** Several repositories are on show, so each row names its own. */
  readonly showsRepository: boolean;
  readonly selectedRow: { readonly repositoryKey: string; readonly runId: string } | null;
  readonly onSelect: (row: CiRunRow) => void;
  /** Reads further back; null when there is nothing older to read. */
  readonly older: { readonly isLoading: boolean; readonly load: () => void } | null;
}) {
  const [opensBackground, setOpensBackground] = useState(false);
  const { running, finished, background } = groupCiRuns(rows);
  const isSelected = (row: CiRunRow) =>
    selectedRow !== null &&
    row.repositoryKey === selectedRow.repositoryKey &&
    row.run.id === selectedRow.runId;
  // The run on screen is never folded away.
  const showsBackground = opensBackground || background.some(isSelected);
  const renderRow = (row: CiRunRow) => (
    // The line between two rows is this box's, or it would bend with the row's corners.
    <div key={`${row.repositoryKey}/${row.run.id}`}>
      <CiRunRowButton
        row={row}
        repositoryLabel={showsRepository ? (repositoryLabels.get(row.repositoryKey) ?? null) : null}
        selected={isSelected(row)}
        onSelect={onSelect}
      />
    </div>
  );
  return (
    <>
      {running.length > 0 ? (
        <section className="mt-6">
          <h2 className={GROUP_LABEL_CLASS}>In progress</h2>
          <div className="flex flex-col divide-y divide-border/50">{running.map(renderRow)}</div>
        </section>
      ) : null}
      {finished.length > 0 || background.length > 0 ? (
        <section className="mt-6">
          <h2 className={GROUP_LABEL_CLASS}>Finished</h2>
          <div className="flex flex-col divide-y divide-border/50">
            {finished.map(renderRow)}
            {background.length > 0 ? (
              <div>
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
                  {background.length === 1
                    ? "1 quick passing run"
                    : `${background.length} quick passing runs`}
                </button>
                {showsBackground ? (
                  <div className="flex flex-col divide-y divide-border/50">
                    {background.map(renderRow)}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </section>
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
    </>
  );
}

function CiRunRowButton({
  row,
  repositoryLabel,
  selected,
  onSelect,
}: {
  readonly row: CiRunRow;
  readonly repositoryLabel: string | null;
  readonly selected: boolean;
  readonly onSelect: (row: CiRunRow) => void;
}) {
  const { run, environmentId } = row;
  const statusLine = ciRunStatusLine(run);
  return (
    <button
      type="button"
      className={cn(
        "-mx-2 flex w-[calc(100%+1rem)] cursor-pointer items-start gap-2.5 rounded-md px-2 py-2.5 text-left transition-colors select-none hover:bg-muted focus-ring",
        selected && "bg-accent",
      )}
      aria-current={selected ? "true" : undefined}
      data-testid="ci-run-row"
      onClick={() => onSelect(row)}
    >
      <CiStatusGlyph status={run.status} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="line-clamp-2 text-sm wrap-anywhere text-foreground">{run.title}</span>
        {statusLine === null ? null : (
          <span className="text-xs font-medium wrap-anywhere text-foreground">{statusLine}</span>
        )}
        <span className="text-xs wrap-anywhere text-muted-foreground">
          {[...ciRunPlace(run), ...(repositoryLabel === null ? [] : [repositoryLabel])].join(" · ")}
        </span>
      </span>
      <CiRunTime run={run} environmentId={environmentId} />
    </button>
  );
}

function CiRunTime({
  run,
  environmentId,
}: {
  readonly run: CiRun;
  readonly environmentId: CiRunRow["environmentId"];
}) {
  return (
    <span className={CI_TIME_CLASS}>
      {isCiLive(run.status) ? (
        <CiElapsed environmentId={environmentId} since={run.startedAt} />
      ) : (
        <CiAge environmentId={environmentId} at={run.updatedAt} />
      )}
    </span>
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
