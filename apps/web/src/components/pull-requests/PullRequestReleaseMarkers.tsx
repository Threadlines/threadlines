import type { PullRequestReleaseChannel } from "@threadlines/contracts";

import { cn } from "../../lib/utils";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import { TooltipWrapper } from "../ui/tooltip";
import {
  shortPrereleaseTag,
  type PullRequestReleaseBucket,
  type PullRequestReleaseHeading,
} from "./pullRequestsReleases.logic";

/**
 * Where the project's merged work stands against its release tags, one cell
 * per bucket. Read-only about releases: a cell only narrows the list below to
 * its rows, and pressing it again shows them all.
 */
export function PullRequestReleaseSummary({
  buckets,
  defaultBranch,
  active,
  onToggle,
}: {
  readonly buckets: readonly PullRequestReleaseBucket[];
  readonly defaultBranch: string;
  readonly active: PullRequestReleaseChannel | undefined;
  readonly onToggle: (channel: PullRequestReleaseChannel | undefined) => void;
}) {
  // A narrow column (a phone, or beside an open pull request) keeps the count
  // and drops the branch name it can already see in every divider.
  const onBranch = <span className="@max-lg:hidden"> on {defaultBranch}</span>;
  return (
    <div
      role="group"
      aria-label="Release status"
      data-testid="pull-requests-release-summary"
      className={cn(
        "surface-group mt-4 grid gap-1 p-1 select-none",
        buckets.length === 3 ? "grid-cols-3" : "grid-cols-2",
      )}
    >
      {buckets.map((bucket) => {
        const pressed = active === bucket.channel;
        const countLabel = `${bucket.count} pull request${bucket.count === 1 ? "" : "s"}`;
        // The tag is cut short in a narrow column, so the cell names it whole.
        const tooltip = bucket.tag ? <span className="font-mono">{bucket.tag}</span> : null;
        const cell = (
          <button
            key={bucket.channel}
            type="button"
            aria-pressed={pressed}
            aria-label={`${bucket.label}: ${countLabel}${bucket.tag ? `, ${bucket.tag}` : ""}`}
            data-testid={`pull-requests-release-bucket-${bucket.channel}`}
            className={cn(
              "flex min-w-0 cursor-pointer flex-col items-start gap-0.5 rounded-md px-3 py-2 text-left transition-colors focus-ring",
              pressed ? "bg-control-active" : "hover:bg-accent",
            )}
            onClick={() => onToggle(pressed ? undefined : bucket.channel)}
          >
            <span className="text-xs text-muted-foreground">{bucket.label}</span>
            <span
              className={cn(
                "text-lg leading-6 font-medium",
                bucket.warn ? "text-warning-foreground" : "text-foreground",
              )}
            >
              {bucket.count}
            </span>
            <span className="flex w-full min-w-0 items-center gap-1 text-xs text-muted-foreground">
              {bucket.channel === "unreleased" ? (
                <span className="truncate">
                  {bucket.commitCount === undefined || bucket.commitCount === 0 ? (
                    <>Nothing new{onBranch}</>
                  ) : (
                    <>
                      {bucket.commitCount} commit{bucket.commitCount === 1 ? "" : "s"}
                      {onBranch}
                    </>
                  )}
                </span>
              ) : (
                <>
                  {/* The divider below spells the whole tag; here the part that
                      changes from one prerelease to the next is what fits. */}
                  <span className="min-w-0 truncate font-mono">
                    {bucket.channel === "prerelease" && bucket.tag
                      ? shortPrereleaseTag(bucket.tag)
                      : bucket.tag}
                  </span>
                  {bucket.taggedAt ? (
                    <span className="shrink-0 @max-lg:hidden">
                      · <RelativeTimeLabel at={bucket.taggedAt} compact />
                    </span>
                  ) : null}
                </>
              )}
            </span>
          </button>
        );
        return tooltip ? (
          <TooltipWrapper key={bucket.channel} tooltip={tooltip} delay={600}>
            {cell}
          </TooltipWrapper>
        ) : (
          cell
        );
      })}
    </div>
  );
}

/**
 * The line a run of merged rows sits under: the tag they shipped in on a flat
 * hairline, or a plain group name for the rows no tag places.
 */
export function PullRequestReleaseDivider({
  heading,
}: {
  readonly heading: PullRequestReleaseHeading;
}) {
  return (
    <h2
      className="flex min-w-0 items-center gap-2 py-1 text-xs text-muted-foreground select-none"
      data-testid="pull-requests-release-divider"
    >
      {heading.kind === "tag" ? (
        <>
          <span className="min-w-0 truncate rounded-sm bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
            {heading.tag}
          </span>
          <span className="shrink-0">
            {heading.channel === "stable" ? "Latest stable" : "Prerelease"}
            {heading.taggedAt ? (
              <>
                {" · "}
                <RelativeTimeLabel at={heading.taggedAt} />
              </>
            ) : null}
          </span>
        </>
      ) : (
        <span className="shrink-0">{heading.label}</span>
      )}
      <span aria-hidden className="h-px min-w-6 flex-1 bg-border" />
    </h2>
  );
}

/** One muted line in the timeline for what no row stands for. */
export function PullRequestReleaseNote({ children }: { readonly children: string }) {
  return (
    <p
      className="py-1.5 text-xs text-muted-foreground select-none"
      data-testid="pull-requests-release-note"
    >
      {children}
    </p>
  );
}
