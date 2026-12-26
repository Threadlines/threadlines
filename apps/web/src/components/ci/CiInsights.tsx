import type { CiInsightLine, CiInsightSpan, CiInsightsResult } from "@threadlines/contracts";
import { useQuery } from "@tanstack/react-query";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import {
  ciErrorReason,
  ciErrorText,
  isCiSignInError,
  useCiEnvironments,
} from "../../lib/ciReactQuery";
import { ciInsightsQueryOptions, ciStoredInsightsQueryOptions } from "../../lib/ciInsightsQuery";
import { viewerTimeZone } from "../../lib/timeZones";
import { cn } from "../../lib/utils";
import { MetaSeparator, TEXT_BUTTON_CLASS } from "../pull-requests/pullRequestPresentation";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { Skeleton } from "../ui/skeleton";
import { ciDuration, type CiRepositoryEntry } from "./ci.logic";
import { CiInsightDetail, CiInsightDetailSkeleton } from "./CiInsightDetail";
import {
  CI_STAGE_LABELS,
  formatInsightDay,
  insightNumbers,
  insightPasses,
  insightPeriod,
  isInsightCovered,
  isInsightReady,
} from "./ciInsights.logic";
import { CI_CHEVRON_CLASS } from "./ciPresentation";
import { CiSignIn } from "./CiSignIn";

const LINES_SHOWN = 5;
const COLUMN_CLASS = "shrink-0 text-right";
const TIME_COLUMN_CLASS = cn(COLUMN_CLASS, "w-18 @lg:w-20");
const PASSED_COLUMN_CLASS = cn(COLUMN_CLASS, "w-13 @lg:w-24");
const BOX_CLASS = "surface-group -mx-2 flex flex-col divide-y divide-group-divider";
const ROW_CLASS = "flex h-13 w-full items-center gap-2 px-2";

export function CiInsightSpanControl({
  span,
  onSpanChange,
}: {
  readonly span: CiInsightSpan;
  readonly onSpanChange: (span: CiInsightSpan) => void;
}) {
  return (
    <SegmentedControl
      className="ms-auto"
      aria-label="How far back"
      value={span === 7 ? "7" : "30"}
      onValueChange={(value) => onSpanChange(value === "7" ? 7 : 30)}
    >
      <SegmentedControlItem value="7">7 days</SegmentedControlItem>
      <SegmentedControlItem value="30">30 days</SegmentedControlItem>
    </SegmentedControl>
  );
}

/** How long one repository's workflows take, how often they pass and what fails. */
export function CiInsights({
  repository,
  span,
  onOpenRun,
}: {
  readonly repository: CiRepositoryEntry;
  readonly span: CiInsightSpan;
  readonly onOpenRun: (runId: string) => void;
}) {
  const environments = useCiEnvironments();
  const sources = repository.sources.filter(({ environmentId }) =>
    environments.some(
      (entry) => entry.environmentId === environmentId && entry.capabilities.ciInsights === true,
    ),
  );
  const of = {
    repositoryKey: repository.key,
    sources,
    timeZone: viewerTimeZone(),
  };
  const fresh = useQuery({ ...ciInsightsQueryOptions(of), enabled: sources.length > 0 });
  const stored = useQuery({
    ...ciStoredInsightsQueryOptions(of),
    enabled: sources.length > 0 && fresh.data === undefined,
  });
  // Kept numbers are only for an account that can still read the repository.
  const reason = ciErrorReason(fresh.error);
  const isRefused =
    isCiSignInError(fresh.error) || reason === "forbidden" || reason === "not-found";
  // The fresh answer reads the oldest days last, and may start out with less than was kept.
  const answer = isRefused
    ? undefined
    : [fresh.data, stored.data].find((known) => known !== undefined && isInsightReady(known, span));
  const [lineId, setLineId] = useState<string | null>(null);

  if (sources.length === 0) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyDescription>
            Update Threadlines on the computer with this project to see insights.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  if (answer === undefined) {
    if (fresh.error) {
      if (isCiSignInError(fresh.error)) {
        return <CiSignIn error={fresh.error} provider={repository.provider} />;
      }
      return (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>Couldn't load insights</EmptyTitle>
            <EmptyDescription className="wrap-anywhere">
              {ciErrorText(fresh.error)}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" size="sm" onClick={() => void fresh.refetch()}>
              Try again
            </Button>
          </EmptyContent>
        </Empty>
      );
    }
    return <CiInsightsSkeleton since={fresh.data?.since ?? null} />;
  }

  const lines = answer.lines.filter((line) => insightNumbers(line, span).runs > 0);
  const [first] = lines;
  if (first === undefined) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyDescription>No finished runs {insightPeriod(answer, span)}.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  const line = lines.find(({ id }) => id === lineId) ?? first;
  return (
    <div className="@container flex flex-col" data-testid="ci-insights">
      {fresh.error ? (
        <p className="mt-4 text-xs text-muted-foreground">
          <span className="wrap-anywhere">
            Couldn't load {fresh.data?.reading === "more" ? "older" : "the latest"} runs:{" "}
            {ciErrorText(fresh.error)}
          </span>{" "}
          <button
            type="button"
            className={cn(TEXT_BUTTON_CLASS, "underline underline-offset-2")}
            onClick={() => void fresh.refetch()}
          >
            Try again
          </button>
        </p>
      ) : null}
      <CiInsightLines
        lines={lines}
        span={span}
        countsReruns={answer.countsReruns}
        selectedId={line.id}
        onSelect={setLineId}
      />
      <CiInsightDetail
        key={`${repository.key} ${line.id}`}
        of={of}
        line={line}
        span={span}
        answer={answer}
        onOpenRun={onOpenRun}
      />
      <p className="mt-6 text-xs text-muted-foreground">
        Times are from runs that passed{answer.countsReruns ? " on the first try" : ""}. Half of
        them took less than the typical time.
        <CiInsightCoverage answer={answer} span={span} />
      </p>
    </div>
  );
}

/** Said only when some of the span's runs are left out. */
function CiInsightCoverage({
  answer,
  span,
}: {
  readonly answer: CiInsightsResult;
  readonly span: CiInsightSpan;
}) {
  if (answer.since === null || isInsightCovered(answer, span)) return null;
  return (
    <>
      {" "}
      Only runs since {formatInsightDay(answer.since)} are counted
      {answer.reading === "paused"
        ? " to stay within the hourly request limit. Older runs will be added later."
        : "."}
    </>
  );
}

/** The workflows, each at one stage; the pressed one is told about below. */
function CiInsightLines({
  lines,
  span,
  countsReruns,
  selectedId,
  onSelect,
}: {
  readonly lines: readonly CiInsightLine[];
  readonly span: CiInsightSpan;
  readonly countsReruns: boolean;
  readonly selectedId: string;
  readonly onSelect: (lineId: string) => void;
}) {
  const [showsAll, setShowsAll] = useState(false);
  // One line that hides one workflow saves nothing.
  const isLong = lines.length > LINES_SHOWN + 1;
  const shown = isLong && !showsAll ? lines.slice(0, LINES_SHOWN) : lines;
  return (
    <section className="mt-6">
      <div className="mb-2 flex items-baseline gap-2 text-xs text-muted-foreground select-none">
        <h2 className="min-w-0 flex-1 font-medium">Workflows</h2>
        <span className={TIME_COLUMN_CLASS}>Typical time</span>
        <span className={PASSED_COLUMN_CLASS}>
          {countsReruns ? (
            <>
              <span className="@max-lg:hidden">Passed first try</span>
              <span className="@lg:hidden">First try</span>
            </>
          ) : (
            "Passed"
          )}
        </span>
      </div>
      <div className={BOX_CLASS}>
        {shown.map((line) => {
          const numbers = insightNumbers(line, span);
          return (
            // The box draws its lines on the rows, so the rounded fill is one inside.
            <div key={line.id} className="h-13">
              <button
                type="button"
                aria-pressed={line.id === selectedId}
                className={cn(
                  "flex size-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left transition-colors select-none focus-ring",
                  line.id === selectedId ? "bg-foreground/6" : "hover:bg-foreground/3",
                )}
                data-testid="ci-insight-line"
                onClick={() => onSelect(line.id)}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-foreground/90">
                    {line.name}
                  </span>
                  <span className="flex min-w-0 items-center gap-1.5 overflow-hidden text-xs whitespace-nowrap text-muted-foreground">
                    {CI_STAGE_LABELS[line.kind]}
                    <MetaSeparator />
                    <span className="truncate tabular-nums">
                      {numbers.runs === 1 ? "1 run" : `${numbers.runs.toLocaleString()} runs`}
                    </span>
                  </span>
                </span>
                <span className={cn(TIME_COLUMN_CLASS, "font-mono text-xs tabular-nums")}>
                  {numbers.typicalMs === null ? "-" : ciDuration(numbers.typicalMs)}
                </span>
                <span className={cn(PASSED_COLUMN_CLASS, "font-mono text-xs tabular-nums")}>
                  {insightPasses(numbers, countsReruns).share}
                </span>
              </button>
            </div>
          );
        })}
        {isLong ? (
          <button
            type="button"
            className="flex h-8 cursor-pointer items-center gap-2.5 rounded-b-lg px-2 text-left text-xs text-muted-foreground transition-colors select-none hover:text-foreground focus-ring"
            aria-expanded={showsAll}
            onClick={() => setShowsAll(!showsAll)}
          >
            <ChevronRightIcon
              aria-hidden
              className={cn(CI_CHEVRON_CLASS, showsAll && "rotate-90")}
            />
            {showsAll ? "Show fewer" : `${lines.length - LINES_SHOWN} more`}
          </button>
        ) : null}
      </div>
    </section>
  );
}

/** `since`: how far back the first look at a repository has come. */
export function CiInsightsSkeleton({ since }: { readonly since: string | null }) {
  return (
    <div className="@container flex flex-col" role="status" aria-label="Loading insights">
      <section className="mt-6">
        <div className="mb-2 flex items-baseline gap-2 text-xs text-muted-foreground select-none">
          <h2 className="min-w-0 flex-1 font-medium">Workflows</h2>
          {since === null ? null : (
            <span>Reading runs, back to {formatInsightDay(since)} so far</span>
          )}
        </div>
        <div className={BOX_CLASS}>
          {["w-10", "w-16", "w-24", "w-10", "w-36"].map((width, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- a line is only its place
            <div key={index} className={ROW_CLASS}>
              <span className="flex flex-1 flex-col gap-2">
                <Skeleton className={cn("h-3 rounded-full", width)} />
                <Skeleton className="h-2.5 w-28 rounded-full" />
              </span>
              <Skeleton className="h-2.5 w-12 rounded-full" />
              <Skeleton className="ms-6 h-2.5 w-8 rounded-full" />
            </div>
          ))}
          <div className="flex h-8 items-center px-2">
            <Skeleton className="h-2.5 w-14 rounded-full" />
          </div>
        </div>
      </section>
      <CiInsightDetailSkeleton />
    </div>
  );
}
