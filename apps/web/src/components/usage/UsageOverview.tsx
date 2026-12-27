import { formatPercent, formatTokensCompact } from "@threadlines/shared/usageFormat";
import { ChevronRightIcon } from "lucide-react";
import { useMemo, type ReactNode } from "react";

import { cn } from "~/lib/utils";

import { ProviderInstanceIconById } from "../chat/ProviderInstanceIcon";
import { Skeleton } from "../ui/skeleton";
import { UsageYearSummary } from "./UsageCalendar";
import { UsageMiniChart } from "./UsageChart";
import {
  UsageLimitNotice,
  UsageLimitsEmpty,
  UsageResetButton,
  type UsageResetControls,
} from "./UsageLimits";
import {
  formatUsageResetCount,
  rankUsageLimitAccounts,
  type UsageLimitAccount,
} from "./usageLimits.logic";
import type { UsageProjectDirectory } from "./usageProjects";
import {
  USAGE_NUMBER_CLASS,
  USAGE_PROVIDER_ICONS,
  UsageLimitBar,
  UsageNote,
  UsageShareBar,
} from "./usageParts";
import type { UsageTab } from "./usageRoute.logic";
import type { UsageYearHistory } from "./usageYear.logic";
import { UsageProjectIcon } from "./UsageTables";
import {
  buildUsageBarChart,
  buildUsageModelRows,
  buildUsageProjectRows,
  formatEmptyRange,
  formatReadSince,
  formatUsageComparison,
  formatUsageCost,
  formatUsageShare,
  USAGE_PROJECTS_UNAVAILABLE,
  usageMetricValue,
  type UsageWindowView,
} from "./usageView.logic";

/** Accounts and rows per panel: enough to answer the question, few enough to fit side by side. */
const PANEL_ACCOUNTS = 5;
const PANEL_ROWS = 5;
const PROJECT_BAR_COLOR = "color-mix(in srgb, var(--foreground) 55%, transparent)";

/** What the window's panels draw, once the first read is in. */
export interface UsageOverviewWindow {
  readonly view: UsageWindowView;
  readonly modelSlots: ReadonlyMap<string, number>;
  readonly projects: UsageProjectDirectory | null;
  /** Names the computers the split by project leaves out. */
  readonly projectsMissingNote: string | null;
}

/** The page at a glance: a panel per tab, each opening the tab it stands for. */
export function UsageOverview({
  accounts,
  computerLabel,
  histories,
  onOpenTab,
  resetControls,
  window,
  windowTitle,
}: {
  readonly accounts: readonly UsageLimitAccount[];
  /** The computer the accounts are on, when there are others they could be on. */
  readonly computerLabel: string | null;
  readonly histories: readonly UsageYearHistory[];
  readonly onOpenTab: (tab: UsageTab) => void;
  readonly resetControls: UsageResetControls;
  /** Null when no computer's usage could be read. */
  readonly window: UsageOverviewWindow | "loading" | null;
  readonly windowTitle: string;
}) {
  const accountsAside = computerLabel === null ? null : `On ${computerLabel}`;
  return (
    <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-2">
      <UsagePanel title="Limits" aside={accountsAside} onOpen={() => onOpenTab("limits")}>
        <LimitsPanel accounts={accounts} resetControls={resetControls} />
      </UsagePanel>
      {window === null ? null : window === "loading" ? (
        <UsagePanelSkeletons windowTitle={windowTitle} />
      ) : (
        <WindowPanels {...window} windowTitle={windowTitle} onOpenTab={onOpenTab} />
      )}
      {histories.length > 0 ? (
        <UsagePanel
          title="Past year"
          aside={accountsAside}
          className="@3xl:col-span-2"
          onOpen={() => onOpenTab("activity")}
        >
          <UsageYearSummary histories={histories} />
        </UsagePanel>
      ) : null}
    </div>
  );
}

/** A group whose whole heading row opens the tab with the rest. */
function UsagePanel({
  aside,
  children,
  className,
  onOpen,
  title,
}: {
  readonly aside?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
  readonly onOpen?: () => void;
  readonly title: string;
}) {
  return (
    <section
      className={cn("surface-group flex min-w-0 flex-col overflow-hidden", className)}
      data-testid="usage-panel"
    >
      <h2 className="text-sm font-medium">
        <button
          type="button"
          className="group/panel flex w-full items-center gap-1 px-4 pt-3 pb-2 text-left select-none focus-ring ring-inset enabled:cursor-pointer"
          disabled={onOpen === undefined}
          onClick={onOpen}
        >
          {title}
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 text-muted-foreground transition-transform group-hover/panel:translate-x-0.5 group-hover/panel:text-foreground motion-reduce:transition-none"
          />
          {aside ? (
            <span className="ms-auto min-w-0 truncate pl-3 text-xs font-normal text-muted-foreground">
              {aside}
            </span>
          ) : null}
        </button>
      </h2>
      <div className="flex flex-1 flex-col px-4 pt-1 pb-4">{children}</div>
    </section>
  );
}

function LimitsPanel({
  accounts,
  resetControls,
}: {
  readonly accounts: readonly UsageLimitAccount[];
  readonly resetControls: UsageResetControls;
}) {
  if (accounts.length === 0) return <UsageLimitsEmpty />;
  const ranked = rankUsageLimitAccounts(accounts);
  const hidden = ranked.length - PANEL_ACCOUNTS;
  return (
    <div className="flex flex-col gap-4" data-testid="usage-plan-limits">
      {ranked.slice(0, PANEL_ACCOUNTS).map((account) => (
        <LimitsPanelAccount
          key={account.instanceId}
          account={account}
          resetControls={resetControls}
        />
      ))}
      {hidden > 0 ? <p className="text-xs text-muted-foreground">{hidden} more</p> : null}
    </div>
  );
}

function LimitsPanelAccount({
  account,
  resetControls,
}: {
  readonly account: UsageLimitAccount;
  readonly resetControls: UsageResetControls;
}) {
  const { headline, resets } = account;
  const heldResets = resets?.kind === "credits" && resets.heldCount > 0 ? resets : null;
  // The one thing worth saying about the limit: that it is about to run out,
  // or when it starts over.
  const outlook = headline?.warning && headline.forecast ? headline.forecast : null;
  const status = headline
    ? headline.reachedLimit
      ? ["limit reached", headline.resetDetail].filter(Boolean).join(", ")
      : (outlook ?? headline.resetDetail)
    : null;
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="usage-plan-limit-row">
      <div className="flex min-w-0 items-center gap-2 text-[13px]">
        <ProviderInstanceIconById
          instanceId={account.instanceId}
          driverKind={account.driver}
          environmentId={null}
          className="size-3.5"
        />
        <span className="min-w-0 truncate">{account.label}</span>
        {headline ? (
          <span
            className={cn(
              "ms-auto shrink-0",
              headline.usedPercent === null
                ? "text-xs text-muted-foreground"
                : cn(USAGE_NUMBER_CLASS, "text-xs"),
            )}
          >
            {headline.usedPercent === null ? headline.detail : `${headline.usedPercent}%`}
          </span>
        ) : null}
      </div>
      {headline && headline.usedPercent !== null ? (
        <>
          <UsageLimitBar
            accountLabel={account.label}
            meter={headline}
            provider={account.provider}
            usedPercent={headline.usedPercent}
          />
          <p
            className={cn(
              "text-xs",
              headline.reachedLimit || outlook
                ? "text-warning-foreground"
                : "text-muted-foreground",
            )}
          >
            {[headline.label, status].filter(Boolean).join(", ")}
          </p>
        </>
      ) : null}
      <UsageLimitNotice account={account} />
      {heldResets ? (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <span className="min-w-0 text-xs text-muted-foreground">
            {formatUsageResetCount(heldResets)}
            {heldResets.detail ? `, ${heldResets.detail}` : null}
          </span>
          <UsageResetButton account={account} controls={resetControls} />
        </div>
      ) : null}
    </div>
  );
}

function WindowPanels({
  modelSlots,
  onOpenTab,
  projects,
  projectsMissingNote,
  view,
  windowTitle,
}: UsageOverviewWindow & {
  readonly onOpenTab: (tab: UsageTab) => void;
  readonly windowTitle: string;
}) {
  const chart = useMemo(
    () =>
      buildUsageBarChart({ view, group: "models", metric: "tokens", modelSlots, projects: null }),
    [modelSlots, view],
  );
  const models = useMemo(
    () => buildUsageModelRows({ view, metric: "tokens", modelSlots }),
    [modelSlots, view],
  );
  const projectRows = useMemo(
    () => (projects ? buildUsageProjectRows({ view, metric: "tokens", projects }) : []),
    [projects, view],
  );
  const { breakdown } = view;
  const readSince = formatReadSince(view);

  return (
    <>
      <UsagePanel
        title={windowTitle}
        aside={readSince ?? formatUsageComparison(view, "tokens")}
        onOpen={() => onOpenTab("activity")}
      >
        <p className="text-[28px] leading-tight font-semibold tracking-tight">
          {formatTokensCompact(breakdown.totalTokens)}
          <span className="ml-1.5 text-[13px] font-normal tracking-normal text-muted-foreground">
            tokens
          </span>
        </p>
        <p className="text-xs text-muted-foreground">
          {formatTokensCompact(usageMetricValue(breakdown, "new"))} new,{" "}
          {formatPercent(
            breakdown.totalTokens === 0 ? 0 : breakdown.cachedInputTokens / breakdown.totalTokens,
            0,
          )}{" "}
          from cache. Would cost {formatUsageCost(breakdown.costUsd)} at API list prices.
        </p>
        <div className="mt-auto pt-4">
          <UsageMiniChart chart={chart} />
        </div>
      </UsagePanel>
      <UsagePanel
        title="Models"
        aside={readSince ?? windowTitle}
        onOpen={() => onOpenTab("models")}
      >
        <PanelRows
          empty={`No models used ${formatEmptyRange(view)}.`}
          rows={models.slice(0, PANEL_ROWS).map((row) => {
            const ProviderIcon = USAGE_PROVIDER_ICONS[row.provider];
            return { ...row, icon: <ProviderIcon aria-hidden className="size-3.5 shrink-0" /> };
          })}
        />
      </UsagePanel>
      <UsagePanel
        title="Projects"
        aside={readSince ?? windowTitle}
        onOpen={() => onOpenTab("projects")}
      >
        <PanelRows
          empty={
            projects ? `No project usage ${formatEmptyRange(view)}.` : USAGE_PROJECTS_UNAVAILABLE
          }
          rows={projectRows.slice(0, PANEL_ROWS).map((row) => ({
            ...row,
            // The model colors above belong to the chart; the same ones here
            // would tie a project to a model.
            color: PROJECT_BAR_COLOR,
            icon: projects ? <UsageProjectIcon projectKey={row.key} projects={projects} /> : null,
          }))}
        />
        {projectsMissingNote ? <UsageNote className="mt-3">{projectsMissingNote}</UsageNote> : null}
      </UsagePanel>
    </>
  );
}

function PanelRows({
  empty,
  rows,
}: {
  readonly empty: string;
  readonly rows: readonly {
    readonly key: string;
    readonly label: string;
    readonly color: string;
    readonly share: number;
    readonly icon: ReactNode;
  }[];
}) {
  if (rows.length === 0) return <p className="py-2 text-[13px] text-muted-foreground">{empty}</p>;
  return (
    <ul className="flex flex-col gap-3">
      {rows.map((row) => (
        <li key={row.key} className="flex min-w-0 flex-col gap-1.5">
          <span className="flex min-w-0 items-center gap-2 text-[13px]">
            {row.icon}
            <span className="min-w-0 flex-1 truncate">{row.label}</span>
            <span className={cn(USAGE_NUMBER_CLASS, "shrink-0 text-xs text-muted-foreground")}>
              {formatUsageShare(row.share)}
            </span>
          </span>
          <UsageShareBar color={row.color} share={row.share} />
        </li>
      ))}
    </ul>
  );
}

function UsagePanelSkeletons({ windowTitle }: { readonly windowTitle: string }) {
  return (
    <>
      <UsagePanel title={windowTitle}>
        <div role="status" aria-label="Loading usage" data-testid="usage-loading-skeleton">
          <Skeleton className="h-8 w-32" />
          <Skeleton className="mt-2 h-3 w-52 max-w-full" />
          <Skeleton className="mt-5 h-24 w-full" />
        </div>
      </UsagePanel>
      {["Models", "Projects"].map((title) => (
        <UsagePanel key={title} title={title} aside={windowTitle}>
          <div aria-hidden className="flex flex-col gap-3">
            {["w-32", "w-24", "w-28", "w-20"].map((width) => (
              <div key={width} className="flex flex-col gap-2">
                <Skeleton className={cn("h-3.5", width)} />
                <Skeleton className="h-1 w-full rounded-full" />
              </div>
            ))}
          </div>
        </UsagePanel>
      ))}
    </>
  );
}
