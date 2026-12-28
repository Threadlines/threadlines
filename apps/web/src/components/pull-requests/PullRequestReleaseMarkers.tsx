import type { PullRequestEntryRelease, PullRequestReleaseChannel } from "@threadlines/contracts";

import { cn } from "../../lib/utils";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import { TooltipWrapper } from "../ui/tooltip";
import {
  pullRequestReleaseWord,
  shortPrereleaseTag,
  type PullRequestReleaseBucket,
  type PullRequestReleaseHeading,
} from "./pullRequestsReleases.logic";

const RELEASE_TAG_TONE: Readonly<Record<PullRequestReleaseChannel, string>> = {
  unreleased: "bg-warning/10 text-warning-foreground dark:bg-warning/16",
  prerelease: "bg-info/10 text-info-foreground dark:bg-info/16",
  stable: "bg-muted text-foreground/85",
};

function bucketAriaLabel(bucket: PullRequestReleaseBucket): string {
  const parts = [
    bucket.count === undefined
      ? bucket.label
      : `${bucket.label}: ${bucket.count} commit${bucket.count === 1 ? "" : "s"}`,
  ];
  if (bucket.tag) {
    parts.push(bucket.tag);
  } else if (bucket.projectCount !== undefined && bucket.projectCount > 1) {
    parts.push(`across ${bucket.projectCount} projects`);
  }
  if (bucket.projectLabel) {
    parts.push(bucket.projectLabel);
  }
  return parts.join(", ");
}

function bucketTooltip(bucket: PullRequestReleaseBucket) {
  if (bucket.tooltipLines && bucket.tooltipLines.length > 0) {
    return (
      <div className="flex max-w-xs flex-col gap-0.5">
        {bucket.tooltipLines.map((line) => (
          <div key={line.key} className="flex min-w-0 items-baseline gap-1.5">
            {line.label ? (
              <span className="max-w-32 shrink-0 truncate text-muted-foreground">{line.label}</span>
            ) : null}
            <span className={cn("min-w-0 truncate", line.mono && "font-mono")}>{line.text}</span>
            {line.trailing ? (
              <span className="shrink-0 text-muted-foreground">· {line.trailing}</span>
            ) : null}
          </div>
        ))}
      </div>
    );
  }
  return bucket.tag ? <span className="font-mono">{bucket.tag}</span> : null;
}

/**
 * Where merged work stands against release tags, one cell per bucket.
 * Read-only about releases: a cell only narrows the list below to its rows,
 * and pressing it again shows them all.
 */
export function PullRequestReleaseSummary({
  buckets,
  defaultBranch,
  active,
  onToggle,
}: {
  readonly buckets: readonly PullRequestReleaseBucket[];
  readonly defaultBranch?: string;
  readonly active: PullRequestReleaseChannel | undefined;
  readonly onToggle: (channel: PullRequestReleaseChannel | undefined) => void;
}) {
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
        // The tag is cut short in a narrow column, and aggregate cells summarize
        // several projects, so the tooltip names each project and full tag.
        const tooltip = bucketTooltip(bucket);
        const branch = bucket.defaultBranch ?? defaultBranch;
        const commitsWord = bucket.count === 1 ? "commit" : "commits";
        const unreleasedWhere =
          bucket.projectCount !== undefined && bucket.projectCount > 1
            ? `across ${bucket.projectCount} projects`
            : [branch ? `on ${branch}` : null, bucket.projectLabel ?? null]
                .filter((part) => part !== null)
                .join(" · ");
        const cell = (
          <button
            key={bucket.channel}
            type="button"
            aria-pressed={pressed}
            aria-label={bucketAriaLabel(bucket)}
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
              {bucket.count === undefined ? (
                <span className="text-sm font-normal text-muted-foreground">No count</span>
              ) : (
                <>
                  {bucket.count.toLocaleString()}
                  {/* A narrow column has room for the number alone. */}
                  <span className="text-xs font-normal text-muted-foreground @max-lg:hidden">
                    {" "}
                    {commitsWord}
                  </span>
                </>
              )}
            </span>
            <span className="flex w-full min-w-0 items-center gap-1 text-xs text-muted-foreground">
              {bucket.channel === "unreleased" ? (
                <span className="truncate">
                  {/* The one place a narrow column says what the numbers count. */}
                  <span className="@lg:hidden">{commitsWord}</span>
                  <span className="@max-lg:hidden">
                    {bucket.count ? unreleasedWhere : `Nothing new ${unreleasedWhere}`}
                  </span>
                </span>
              ) : bucket.tag ? (
                <>
                  {/* The divider below spells the whole tag; here the part that
                      changes from one prerelease to the next is what fits. */}
                  <span className="min-w-0 truncate font-mono">
                    {bucket.channel === "prerelease" ? shortPrereleaseTag(bucket.tag) : bucket.tag}
                  </span>
                  {bucket.taggedAt ? (
                    <span className="shrink-0 @max-lg:hidden">
                      · <RelativeTimeLabel at={bucket.taggedAt} compact />
                    </span>
                  ) : null}
                </>
              ) : bucket.projectCount !== undefined ? (
                <span className="truncate">{bucket.projectCount} projects</span>
              ) : null}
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
 * Where a merged row shipped, as a compact tinted mono tag in its meta line.
 * Shown when the list does not group rows under tag dividers (All projects, or
 * non-chronological sorts).
 */
export function PullRequestReleaseTag({ release }: { readonly release: PullRequestEntryRelease }) {
  const { word, description } = pullRequestReleaseWord(release);
  return (
    <TooltipWrapper tooltip={description}>
      <span
        className={cn(
          "pointer-events-auto inline-flex max-w-44 items-center truncate rounded-sm px-1.5 py-0.5 font-mono text-[11px] leading-3 tracking-[-0.01em]",
          RELEASE_TAG_TONE[release.channel],
        )}
        data-testid="pull-request-row-release"
        data-release-channel={release.channel}
      >
        {word}
      </span>
    </TooltipWrapper>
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
            {heading.channel === "prerelease"
              ? "Prerelease"
              : heading.superseded === true
                ? "Stable"
                : "Latest stable"}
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
