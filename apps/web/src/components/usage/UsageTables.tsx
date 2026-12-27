import { formatCount, formatPercent, formatTokensCompact } from "@threadlines/shared/usageFormat";
import { NO_PROJECT_KEY, type UsageTally } from "@threadlines/shared/usageMerge";
import { useMemo, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";

import { ProjectFavicon, ProjectLetter } from "../ProjectFavicon";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import type { UsageProjectDirectory } from "./usageProjects";
import {
  USAGE_NUMBER_CLASS,
  USAGE_PROVIDER_ICONS,
  UsageMetricPicker,
  UsageNote,
  UsageRowChevron,
  UsageShareBar,
  UsageSwatch,
  UsageTrendBars,
  useShortList,
} from "./usageParts";
import {
  buildUsageModelRows,
  buildUsageProjectRows,
  formatEmptyRange,
  formatUsageCost,
  formatUsageMetric,
  formatUsageShare,
  USAGE_COMPUTER_STATE_LABELS,
  USAGE_PROJECTS_UNAVAILABLE,
  USAGE_PROVIDER_LABELS,
  USAGE_TOKEN_KIND_LABELS,
  usageCacheHitShare,
  usageMetricValue,
  type UsageComputerRow,
  type UsageMetric,
  type UsageModelRow,
  type UsageProjectRow,
  type UsageTrend,
  type UsageWindowView,
} from "./usageView.logic";

/** A screenful; the rest are one click away. */
const TABLE_ROW_LIMIT = 12;

/**
 * Name, share and the measure being counted on a phone; then the trend and
 * both tokens and cost. Container queries, because the pane shares the window
 * with the sidebar and the viewport says little about its width.
 */
const TABLE_GRID_CLASS =
  "grid grid-cols-[minmax(0,1fr)_3rem_3.75rem] items-center gap-3 px-3 @2xl:grid-cols-[minmax(0,1.4fr)_minmax(5rem,8rem)_minmax(6rem,1fr)_4.5rem_5rem]";

/** The measures a row shows on a phone, where there is room for only one of them. */
function wideOnlyUnless(shown: boolean): string {
  return shown ? "" : "hidden @2xl:block";
}

function UsageTable<Row extends { readonly key: string }>({
  children,
  metric,
  nameLabel,
  plural,
  rows,
}: {
  readonly children: (row: Row) => ReactNode;
  readonly metric: UsageMetric;
  readonly nameLabel: string;
  readonly plural: string;
  readonly rows: readonly Row[];
}) {
  const { shown, toggle } = useShortList(rows, TABLE_ROW_LIMIT, plural);
  return (
    <>
      <div
        aria-hidden
        className={cn(TABLE_GRID_CLASS, "pb-1.5 text-xs text-muted-foreground select-none")}
      >
        <span className="pl-5">{nameLabel}</span>
        <span className="hidden @2xl:block">Trend</span>
        <span className="text-right @2xl:text-left">Share</span>
        <span className={cn("text-right", wideOnlyUnless(metric !== "cost"))}>
          {metric === "new" ? "New" : "Tokens"}
        </span>
        <span className={cn("text-right", wideOnlyUnless(metric === "cost"))}>API cost*</span>
      </div>
      <div className="surface-group divide-y divide-group-divider overflow-hidden">
        {shown.map(children)}
      </div>
      {toggle}
    </>
  );
}

/** One line of either table, which opens to what is behind its figures. */
function UsageTableRow({
  children,
  icon,
  metric,
  row,
  testId,
}: {
  readonly children: ReactNode;
  readonly icon: ReactNode;
  readonly metric: UsageMetric;
  readonly row: {
    readonly color: string;
    readonly label: string;
    readonly share: number;
    readonly tally: UsageTally;
    readonly trend: UsageTrend;
  };
  readonly testId: string;
}) {
  const [open, setOpen] = useState(false);
  const tokens = usageMetricValue(row.tally, metric === "new" ? "new" : "tokens");
  return (
    <div data-testid={testId}>
      <button
        type="button"
        aria-expanded={open}
        className={cn(
          TABLE_GRID_CLASS,
          "w-full cursor-pointer py-2.5 text-left text-[13px] transition-colors select-none hover:bg-accent/60 focus-ring ring-inset",
        )}
        onClick={() => setOpen(!open)}
      >
        <span className="flex min-w-0 items-center gap-2">
          <UsageRowChevron open={open} />
          {/* The bars carry the color where there is room for them. */}
          <span className="@2xl:hidden">
            <UsageSwatch color={row.color} />
          </span>
          {icon}
          <span className="truncate">{row.label}</span>
        </span>
        <UsageTrendBars color={row.color} trend={row.trend} className="hidden @2xl:flex" />
        <span className="flex min-w-0 items-center justify-end gap-3">
          <UsageShareBar color={row.color} share={row.share} className="hidden flex-1 @2xl:block" />
          <span className={cn(USAGE_NUMBER_CLASS, "text-right text-xs @2xl:w-10")}>
            {formatUsageShare(row.share)}
          </span>
        </span>
        <span
          className={cn(
            USAGE_NUMBER_CLASS,
            "text-right text-xs",
            wideOnlyUnless(metric !== "cost"),
          )}
        >
          {formatTokensCompact(tokens)}
        </span>
        <span
          className={cn(
            USAGE_NUMBER_CLASS,
            "text-right text-xs",
            wideOnlyUnless(metric === "cost"),
          )}
        >
          {formatUsageCost(row.tally.costUsd)}
        </span>
      </button>
      {open ? <div className="px-3 pt-1 pb-3.5 pl-8">{children}</div> : null}
    </div>
  );
}

/** Label and figure pairs behind a row. */
function UsageFacts({
  facts,
}: {
  readonly facts: readonly {
    readonly label: string;
    readonly value: string;
    readonly note?: string | null;
  }[];
}) {
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-2.5 text-xs @2xl:grid-cols-3 @4xl:grid-cols-6">
      {facts.map((fact) => (
        <div key={fact.label} className="min-w-0">
          <dt className="truncate text-muted-foreground">{fact.label}</dt>
          <dd className={USAGE_NUMBER_CLASS}>{fact.value}</dd>
          {fact.note ? <dd className="text-muted-foreground">{fact.note}</dd> : null}
        </div>
      ))}
    </dl>
  );
}

function UsageTabEmpty({ children }: { readonly children: ReactNode }) {
  return <p className="py-10 text-center text-sm text-muted-foreground">{children}</p>;
}

/** Which models did the work, and what kind of tokens each one used. */
export function UsageModels({
  metric,
  modelSlots,
  onMetricChange,
  view,
}: {
  readonly metric: UsageMetric;
  readonly modelSlots: ReadonlyMap<string, number>;
  readonly onMetricChange: (metric: UsageMetric) => void;
  readonly view: UsageWindowView;
}) {
  const rows = useMemo(
    () => buildUsageModelRows({ view, metric, modelSlots }),
    [metric, modelSlots, view],
  );
  if (rows.length === 0)
    return <UsageTabEmpty>No models used {formatEmptyRange(view)}.</UsageTabEmpty>;
  return (
    <section>
      <UsageMetricPicker metric={metric} onMetricChange={onMetricChange} />
      <div className="mt-4">
        <UsageTable metric={metric} nameLabel="Model" plural="models" rows={rows}>
          {(row) => <UsageModelTableRow key={row.key} metric={metric} row={row} />}
        </UsageTable>
      </div>
    </section>
  );
}

function UsageModelTableRow({
  metric,
  row,
}: {
  readonly metric: UsageMetric;
  readonly row: UsageModelRow;
}) {
  const ProviderIcon = USAGE_PROVIDER_ICONS[row.provider];
  const { tally } = row;
  return (
    <UsageTableRow
      icon={<ProviderIcon aria-hidden className="size-3.5 shrink-0" />}
      metric={metric}
      row={row}
      testId="usage-model-row"
    >
      <UsageFacts
        facts={[
          {
            label: USAGE_TOKEN_KIND_LABELS.output,
            value: formatTokensCompact(tally.outputTokens),
            note:
              tally.reasoningTokens > 0
                ? `Includes ${formatTokensCompact(tally.reasoningTokens)} reasoning`
                : null,
          },
          {
            label: USAGE_TOKEN_KIND_LABELS.fresh,
            value: formatTokensCompact(tally.uncachedInputTokens),
          },
          {
            label: USAGE_TOKEN_KIND_LABELS.writes,
            value: formatTokensCompact(tally.cacheCreationTokens),
          },
          {
            label: USAGE_TOKEN_KIND_LABELS.reads,
            value: formatTokensCompact(tally.cachedInputTokens),
          },
          { label: "Cache hit rate", value: formatPercent(usageCacheHitShare(tally), 0) },
          { label: "Responses", value: formatCount(tally.records) },
        ]}
      />
    </UsageTableRow>
  );
}

/** Which projects the work was for. */
export function UsageProjectsTab({
  computerLabels,
  metric,
  missingNote,
  onMetricChange,
  projects,
  view,
}: {
  readonly computerLabels: ReadonlyMap<string, string>;
  /** Names the computers the split leaves out. */
  readonly missingNote: string | null;
  readonly metric: UsageMetric;
  readonly onMetricChange: (metric: UsageMetric) => void;
  /** Null when no computer can split its usage by project. */
  readonly projects: UsageProjectDirectory | null;
  readonly view: UsageWindowView;
}) {
  const rows = useMemo(
    () => (projects ? buildUsageProjectRows({ view, metric, projects }) : []),
    [metric, projects, view],
  );
  if (projects === null) {
    return <UsageTabEmpty>{USAGE_PROJECTS_UNAVAILABLE}</UsageTabEmpty>;
  }
  return (
    <section>
      {rows.length === 0 ? (
        <UsageTabEmpty>No project usage {formatEmptyRange(view)}.</UsageTabEmpty>
      ) : (
        <>
          <UsageMetricPicker metric={metric} onMetricChange={onMetricChange} />
          <div className="mt-4">
            <UsageTable metric={metric} nameLabel="Project" plural="projects" rows={rows}>
              {(row) => (
                <UsageProjectTableRow
                  key={row.key}
                  computerLabels={computerLabels}
                  metric={metric}
                  projects={projects}
                  row={row}
                />
              )}
            </UsageTable>
          </div>
        </>
      )}
      {missingNote ? <UsageNote className="mt-4">{missingNote}</UsageNote> : null}
    </section>
  );
}

function UsageProjectTableRow({
  computerLabels,
  metric,
  projects,
  row,
}: {
  readonly computerLabels: ReadonlyMap<string, string>;
  readonly metric: UsageMetric;
  readonly projects: UsageProjectDirectory;
  readonly row: UsageProjectRow;
}) {
  const places = projects.places.get(row.key) ?? [];
  return (
    <UsageTableRow
      icon={<UsageProjectIcon projectKey={row.key} projects={projects} />}
      metric={metric}
      row={row}
      testId="usage-project-row"
    >
      <div className="flex max-w-xl flex-col gap-3 text-xs">
        {row.key === NO_PROJECT_KEY ? (
          <p className="text-muted-foreground">
            Work in home, temporary, or deleted folders, and in sessions that didn't record a
            folder.
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {places.map((place) => (
              <li
                key={`${place.environmentId}:${place.path}`}
                className="flex min-w-0 gap-3 text-muted-foreground"
              >
                <span className="min-w-0 truncate font-mono text-[11px]">{place.path}</span>
                {computerLabels.size > 1 ? (
                  <span className="shrink-0">{computerLabels.get(place.environmentId)}</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <ul className="flex flex-col gap-1.5">
          {row.providers.map((entry) => {
            const ProviderIcon = USAGE_PROVIDER_ICONS[entry.provider];
            return (
              <li key={entry.provider} className="flex min-w-0 items-center gap-2">
                <ProviderIcon aria-hidden className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate">
                  {USAGE_PROVIDER_LABELS[entry.provider]}
                </span>
                <span className={USAGE_NUMBER_CLASS}>{formatUsageMetric(entry.value, metric)}</span>
                <span className={cn(USAGE_NUMBER_CLASS, "w-10 text-right text-muted-foreground")}>
                  {formatUsageShare(entry.share)}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
    </UsageTableRow>
  );
}

/** A project's own icon when it is open in Threadlines, else its letter. */
export function UsageProjectIcon({
  projectKey,
  projects,
}: {
  readonly projectKey: string;
  readonly projects: UsageProjectDirectory;
}) {
  const name = projects.labels.get(projectKey) ?? "";
  const folder = projects.iconFolders.get(projectKey);
  return folder ? (
    <ProjectFavicon environmentId={folder.environmentId} cwd={folder.path} name={name} />
  ) : (
    <ProjectLetter cwd={projects.places.get(projectKey)?.[0]?.path ?? projectKey} name={name} />
  );
}

/** Where the numbers come from, and which computers they leave out. */
export function UsageComputers({
  computers,
  duplicateSources,
}: {
  readonly computers: readonly UsageComputerRow[];
  readonly duplicateSources: readonly string[];
}) {
  return (
    <section>
      <div className="surface-group divide-y divide-group-divider">
        {computers.map((computer) => (
          <div
            key={computer.environmentId}
            className="flex flex-col gap-2 px-4 py-3"
            data-testid="usage-machine-row"
          >
            <div className="flex min-w-0 items-baseline gap-3 text-[13px]">
              <h2 className="min-w-0 truncate font-medium">{computer.label}</h2>
              <span
                className={cn(
                  "min-w-0 truncate text-xs",
                  computer.state === "reporting"
                    ? "text-muted-foreground"
                    : "text-warning-foreground",
                )}
              >
                {computer.state !== "reporting" ? (
                  USAGE_COMPUTER_STATE_LABELS[computer.state]
                ) : computer.checkedAt ? (
                  <>
                    Checked <RelativeTimeLabel at={computer.checkedAt} />
                  </>
                ) : null}
              </span>
              {computer.state === "reporting" ? (
                <span className="ms-auto flex shrink-0 gap-3 text-xs">
                  <span className={USAGE_NUMBER_CLASS}>{formatTokensCompact(computer.value)}</span>
                  <span className={cn(USAGE_NUMBER_CLASS, "w-10 text-right text-muted-foreground")}>
                    {formatUsageShare(computer.share)}
                  </span>
                </span>
              ) : null}
            </div>
            {computer.state === "reporting" ? (
              <UsageShareBar color="var(--color-primary-graph)" share={computer.share} />
            ) : null}
            {computer.detail ? <UsageNote>{computer.detail}</UsageNote> : null}
            {computer.sources.length > 0 ? (
              <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
                {computer.sources.map((source) => {
                  const ProviderIcon = USAGE_PROVIDER_ICONS[source.fingerprint.provider];
                  return (
                    <li
                      key={`${source.fingerprint.provider}:${source.fingerprint.resolvedHomePath}`}
                      className="flex min-w-0 items-center gap-2"
                    >
                      <ProviderIcon aria-hidden className="size-3 shrink-0" />
                      <span className="sr-only">
                        {USAGE_PROVIDER_LABELS[source.fingerprint.provider]}
                      </span>
                      <span className="min-w-0 truncate font-mono text-[11px]">
                        {source.fingerprint.resolvedHomePath}
                      </span>
                      {source.status === "missing" ? (
                        <span className="ms-auto shrink-0">Not found</span>
                      ) : source.status === "failed" ? (
                        <span className="ms-auto shrink-0 text-warning-foreground">
                          Couldn't read
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
        ))}
      </div>
      {duplicateSources.length > 0 ? (
        <UsageNote className="mt-4">
          Counted once. Another computer already reported{" "}
          {duplicateSources.length === 1 ? "this folder" : "these folders"}:{" "}
          {duplicateSources.join(", ")}
        </UsageNote>
      ) : null}
    </section>
  );
}
