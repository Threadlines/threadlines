import { useQuery } from "@tanstack/react-query";
import { RotateCwIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { usePrimaryEnvironmentId } from "~/environments/primary";
import { useUtcDayStartMs } from "~/hooks/useLocalDayStartMs";
import { useIsMobile } from "~/hooks/useMediaQuery";
import { useRelativeTimeTick } from "~/hooks/useRelativeTimeTick";
import {
  deriveUsageWindow,
  usageSummaryQueryOptions,
  useUsageEnvironmentTargets,
  type UsageAcrossEnvironments,
} from "~/lib/usageReactQuery";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { useServerProviders } from "~/rpc/serverState";
import { glassPage } from "~/theme/glassPage";

import { AnimatedHeight } from "../AnimatedHeight";
import { PageTitlebar } from "../PageTitlebar";
import { useProviderRateLimitResetCredit } from "../ProviderRateLimitResetCredit";
import { Button } from "../ui/button";
import { PageTabButton, pageTabId } from "../ui/page-tabs";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { Skeleton } from "../ui/skeleton";
import { UsageActivity } from "./UsageActivity";
import { UsageLimits, type UsageResetControls } from "./UsageLimits";
import { buildUsageLimitAccounts } from "./usageLimits.logic";
import { UsageOverview } from "./UsageOverview";
import { UsageNote } from "./usageParts";
import { useUsageProjectDirectory } from "./usageProjects";
import { USAGE_TABS, type UsageTab } from "./usageRoute.logic";
import { UsageComputers, UsageModels, UsageProjectsTab } from "./UsageTables";
import { buildUsageYearHistories } from "./usageYear.logic";
import {
  assignUsageModelSlots,
  buildDayWindowView,
  buildHourWindowView,
  buildUsageComputerRows,
  formatHourlyMissingNote,
  formatNotCountedNote,
  formatProjectsMissingNote,
  formatStillReadingNote,
  formatUnpricedNote,
  formatUsagePageWindow,
  USAGE_COST_FOOTNOTE,
  USAGE_PAGE_WINDOWS,
  usageWindowTitle,
  visibleUsageModels,
  type UsageMetric,
  type UsagePageWindow,
  type UsageWindowView,
} from "./usageView.logic";

const PANEL_ID = "usage-panel";
/** Plan-limit resets are relative labels; one slow clock drives them. */
const FRESHNESS_TICK_MS = 30_000;
/** The window a first-time reader gets: a week is too short to see a pattern. */
const DEFAULT_WINDOW: UsagePageWindow = 30;
/** The tabs that show a cost, which needs its caveat with it. */
const TABS_WITH_COST: ReadonlySet<UsageTab> = new Set(["activity", "models", "projects"]);

/** The selected window of a scan. Day windows narrow it; the 24h one reads the scan's own hours. */
function buildWindowView(scan: UsageAcrossEnvironments, window: UsagePageWindow): UsageWindowView {
  if (window === "24h") {
    return buildHourWindowView({
      hourly: scan.merged.hourly,
      anchorMs: scan.readAtMs,
      reach: scan,
      timeZone: scan.window.timeZone,
    });
  }
  const narrowed = deriveUsageWindow(scan, window);
  return buildDayWindowView({
    merged: narrowed.merged,
    scanDaily: scan.merged.daily,
    scanSinceDay: scan.window.sinceDay,
    reach: scan,
    sinceDay: narrowed.window.sinceDay,
    untilDay: narrowed.window.untilDay,
  });
}

/**
 * How much of each plan is used and what the work was, merged across every
 * computer Threadlines knows about: an overview, and a tab for each part of
 * it. Tokens lead; cost is what they would come to at API prices, never billed
 * spend, and the page says so.
 *
 * One scan covers the longest window on offer and the selector narrows it here,
 * so switching between 24 hours and 7, 30 or 90 days is a recompute rather
 * than a wait. The first scan of all shows its newest days while it reads on.
 */
export function UsageView({
  onTabChange,
  tab,
}: {
  readonly tab: UsageTab;
  /** `replace` keeps the browser's back button from walking through every tab. */
  readonly onTabChange: (tab: UsageTab, options: { readonly replace: boolean }) => void;
}) {
  const [selectedWindow, setSelectedWindow] = useState<UsagePageWindow>(DEFAULT_WINDOW);
  const [metric, setMetric] = useState<UsageMetric>("tokens");
  const isMobile = useIsMobile();
  const nowMs = useRelativeTimeTick(FRESHNESS_TICK_MS);
  const todayMs = useUtcDayStartMs();

  const targets = useUsageEnvironmentTargets();
  const usageQuery = useQuery(usageSummaryQueryOptions({ targets }));
  const scan = usageQuery.data ?? null;
  const view = useMemo(
    () => (scan ? buildWindowView(scan, selectedWindow) : null),
    [scan, selectedWindow],
  );
  // Slots come from the whole scan, so a window switch never repaints a model.
  const modelSlots = useMemo(
    () =>
      scan ? assignUsageModelSlots(visibleUsageModels(scan.merged)) : new Map<string, number>(),
    [scan],
  );
  const projects = useUsageProjectDirectory(scan);
  const computers = useMemo(
    () =>
      scan && view
        ? buildUsageComputerRows({
            environments: scan.environments,
            staleEnvironments: scan.merged.staleEnvironments,
            breakdown: view.breakdown,
            metric: "tokens",
          })
        : [],
    [scan, view],
  );
  const computerLabels = useMemo(
    () => new Map<string, string>(targets.map((target) => [target.environmentId, target.label])),
    [targets],
  );

  // Accounts are read from the computer the app runs on, which needs saying
  // once the tokens beside them come from several.
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const accountsComputer =
    targets.length > 1 && primaryEnvironmentId !== null
      ? (computerLabels.get(primaryEnvironmentId) ?? null)
      : null;
  const providers = useServerProviders();
  const accounts = useMemo(() => buildUsageLimitAccounts(providers, nowMs), [nowMs, providers]);
  const histories = useMemo(
    () => buildUsageYearHistories(providers, todayMs),
    [providers, todayMs],
  );
  const {
    isConsumingRateLimitResetCredit,
    pendingRateLimitResetCredit,
    rateLimitResetCreditDialog,
    requestRateLimitResetCredit,
  } = useProviderRateLimitResetCredit();
  const resetControls: UsageResetControls = {
    resettingInstanceId: isConsumingRateLimitResetCredit
      ? (pendingRateLimitResetCredit?.instanceId ?? null)
      : null,
    onUseReset: (account) => {
      if (account.resets?.kind !== "credits" || account.resets.credits === null) return;
      requestRateLimitResetCredit({
        instanceId: account.instanceId,
        accountId: account.accountId,
        providerLabel: account.label,
        resetCredits: account.resets.credits,
      });
    },
  };

  const scrollRef = useRef<HTMLDivElement>(null);
  const activeTab = USAGE_TABS.find((entry) => entry.tab === tab) ?? USAGE_TABS[0]!;
  const activeTabId = pageTabId(PANEL_ID, activeTab.label);
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    // The strip scrolls sideways on a phone, where the open tab may be out of sight.
    document.getElementById(activeTabId)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTabId]);

  const problem =
    targets.length === 0
      ? "Connect a computer to see usage."
      : usageQuery.isError && scan === null
        ? "Couldn't read usage."
        : null;
  const hourlyMissing = new Set<string>(
    selectedWindow === "24h" ? scan?.merged.hourlyMissingEnvironments : [],
  );
  const hourlyMissingNote = formatHourlyMissingNote(
    targets.flatMap(({ environmentId, label }) =>
      hourlyMissing.has(environmentId) ? [label] : [],
    ),
  );
  const projectsMissingNote = formatProjectsMissingNote(
    (projects?.merged.missingEnvironments ?? []).map((id) => computerLabels.get(id) ?? id),
  );
  const notCountedNote = tab === "computers" ? null : formatNotCountedNote(computers);
  const stillReadingNote =
    tab !== "limits" && scan && view ? formatStillReadingNote(view, scan) : null;

  const controls = (
    <div className="ms-auto flex shrink-0 items-center gap-1.5">
      {tab === "limits" ? null : (
        <SegmentedControl
          aria-label="Time range"
          value={String(selectedWindow)}
          onValueChange={(value) => {
            const next = USAGE_PAGE_WINDOWS.find((option) => String(option) === value);
            if (next !== undefined) setSelectedWindow(next);
          }}
        >
          {USAGE_PAGE_WINDOWS.map((option) => (
            <SegmentedControlItem
              key={option}
              value={String(option)}
              className="px-2 tabular-nums"
              data-testid={`usage-window-${option}`}
            >
              {formatUsagePageWindow(option)}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      )}
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Refresh usage"
        tooltip="Refresh"
        data-testid="usage-refresh"
        disabled={usageQuery.isFetching}
        onClick={() => {
          if (targets.length > 0) void usageQuery.refetch();
          void readLocalApi()
            ?.server.refreshProviders()
            .catch(() => undefined);
        }}
      >
        <RotateCwIcon className={cn("size-3.5", usageQuery.isFetching && "animate-spin")} />
      </Button>
    </div>
  );

  const windowTab = (draw: (view: UsageWindowView) => ReactNode) =>
    problem !== null ? (
      <UsageProblem
        text={problem}
        onRetry={usageQuery.isError ? () => void usageQuery.refetch() : null}
      />
    ) : view === null ? (
      <UsageTabSkeleton />
    ) : (
      draw(view)
    );

  const body = (() => {
    switch (tab) {
      case "overview":
        return (
          <>
            {problem !== null ? (
              <UsageProblem
                text={problem}
                onRetry={usageQuery.isError ? () => void usageQuery.refetch() : null}
              />
            ) : null}
            <UsageOverview
              accounts={accounts}
              computerLabel={accountsComputer}
              histories={histories}
              onOpenTab={(next) => onTabChange(next, { replace: false })}
              resetControls={resetControls}
              window={
                view
                  ? { view, modelSlots, projects, projectsMissingNote }
                  : problem === null
                    ? "loading"
                    : null
              }
              windowTitle={usageWindowTitle(selectedWindow)}
            />
          </>
        );
      case "limits":
        return (
          <UsageLimits
            accounts={accounts}
            computerLabel={accountsComputer}
            resetControls={resetControls}
          />
        );
      case "activity":
        return windowTab((shown) => (
          <UsageActivity
            computerLabel={accountsComputer}
            histories={histories}
            metric={metric}
            modelSlots={modelSlots}
            onMetricChange={setMetric}
            projects={projects}
            projectsMissingNote={projectsMissingNote}
            view={shown}
          />
        ));
      case "models":
        return windowTab((shown) => (
          <UsageModels
            metric={metric}
            modelSlots={modelSlots}
            onMetricChange={setMetric}
            view={shown}
          />
        ));
      case "projects":
        return windowTab((shown) => (
          <UsageProjectsTab
            computerLabels={computerLabels}
            metric={metric}
            missingNote={projectsMissingNote}
            onMetricChange={setMetric}
            projects={projects}
            view={shown}
          />
        ));
      case "computers":
        return windowTab(() => (
          <UsageComputers
            computers={computers}
            duplicateSources={scan?.merged.duplicateSources ?? []}
          />
        ));
    }
  })();

  const unpricedNote = scan && view ? formatUnpricedNote(view, scan.merged.costQuality) : null;

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col" data-testid="usage-view">
      <PageTitlebar label="Usage">{isMobile ? controls : null}</PageTitlebar>
      {/* The pane-wide element scrolls so the scrollbar hugs the pane's edge
          (like Settings); the reading column centers inside it. */}
      <div
        ref={scrollRef}
        className="page-gutters min-h-0 flex-1 overflow-y-auto"
        data-testid="usage-scroll"
        {...glassPage.content}
      >
        <div
          className="@container mx-auto flex min-h-full w-full max-w-[1200px] flex-col px-4 py-6 phone:pt-2 sm:px-6 desktop:py-8"
          {...glassPage.column}
        >
          {/* On a phone the strip above has the name and the controls. */}
          {isMobile ? null : (
            <div className="flex min-h-7 items-center gap-3">
              <h1 className="text-lg font-medium tracking-tight">Usage</h1>
              {controls}
            </div>
          )}
          {/* The hairline is drawn inside the strip, which clips what hangs
              below it while it scrolls sideways. */}
          <div
            role="tablist"
            aria-label="Usage"
            className="mt-5 flex shrink-0 items-end gap-5 overflow-x-auto shadow-[inset_0_-1px_0_var(--border)] [scrollbar-width:none] phone:mt-0 [&::-webkit-scrollbar]:hidden [&>button]:mb-0 [&>button]:shrink-0 [&>button]:whitespace-nowrap"
          >
            {USAGE_TABS.map((entry) => (
              <PageTabButton
                key={entry.tab}
                label={entry.label}
                active={entry.tab === tab}
                panelId={PANEL_ID}
                onClick={() => onTabChange(entry.tab, { replace: true })}
              />
            ))}
          </div>

          <div
            id={PANEL_ID}
            role="tabpanel"
            aria-labelledby={activeTabId}
            className="flex flex-1 flex-col pt-5"
          >
            {/* It leaves by itself, so what is below glides up instead of jumping. */}
            <AnimatedHeight>
              <div role="status">
                {stillReadingNote ? (
                  <UsageNote className="pb-4" testId="usage-still-reading">
                    {stillReadingNote}
                  </UsageNote>
                ) : null}
              </div>
            </AnimatedHeight>
            {tab !== "limits" && (notCountedNote || hourlyMissingNote) ? (
              <div className="mb-4 flex flex-col gap-1">
                {notCountedNote ? (
                  <UsageNote testId="usage-not-counted">
                    {notCountedNote}{" "}
                    <button
                      type="button"
                      className="cursor-pointer rounded-sm text-foreground underline underline-offset-2 focus-ring"
                      onClick={() => onTabChange("computers", { replace: false })}
                    >
                      See Computers
                    </button>
                  </UsageNote>
                ) : null}
                {hourlyMissingNote ? (
                  <UsageNote testId="usage-hourly-missing">{hourlyMissingNote}</UsageNote>
                ) : null}
              </div>
            ) : null}
            {body}
            {view && TABS_WITH_COST.has(tab) ? (
              <UsageNote className="mt-8">
                {USAGE_COST_FOOTNOTE}
                {unpricedNote ? ` ${unpricedNote}` : null}
              </UsageNote>
            ) : null}
          </div>
        </div>
      </div>
      {rateLimitResetCreditDialog}
    </div>
  );
}

function UsageProblem({
  onRetry,
  text,
}: {
  readonly onRetry: (() => void) | null;
  readonly text: string;
}) {
  return (
    <div className="flex flex-col items-center gap-3 py-10 text-center">
      <p className="text-sm text-muted-foreground">{text}</p>
      {onRetry ? (
        <Button variant="outline" size="sm" onClick={onRetry}>
          Try again
        </Button>
      ) : null}
    </div>
  );
}

function UsageTabSkeleton() {
  return (
    <div role="status" aria-label="Loading usage" data-testid="usage-loading-skeleton">
      <Skeleton className="h-6 w-56" />
      <div className="surface-group mt-4 flex flex-col gap-4 px-4 py-4">
        {["w-2/3", "w-1/2", "w-3/5", "w-2/5", "w-1/3", "w-1/4"].map((width) => (
          <Skeleton key={width} className={cn("h-4", width)} />
        ))}
      </div>
    </div>
  );
}
