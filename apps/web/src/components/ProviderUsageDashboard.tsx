"use client";

import { type ReactNode, useMemo, useState } from "react";
import { GaugeIcon, RotateCcwIcon } from "lucide-react";

import {
  type ProviderAccountUsagePresentation,
  type ProviderAccountUsageWindowPresentation,
  usageMeterColor,
} from "../lib/providerUsage";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control";
import { ProviderExternalResetsButton } from "./ProviderRateLimitResetCredit";
import {
  ACTIVITY_MODE_LABELS,
  buildTokenActivityWeeks,
  type TokenActivityMode,
} from "./tokenActivity.logic";
import { TokenActivityCalendar } from "./TokenActivityCalendar";
import { UsagePaceMark, usagePaceCutoutStyle, usagePaceLabel } from "./usage/UsagePaceMark";
import { useUtcDayStartMs } from "../hooks/useLocalDayStartMs";

type TokenActivityRange = "13-weeks" | "1-year";

function UsageLimitBar(props: {
  readonly usageLabel: string;
  readonly window: ProviderAccountUsageWindowPresentation;
}) {
  const meterColor = usageMeterColor(props.window.usedPercent, props.window.warning);
  return (
    <div className="space-y-1.5">
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs">
        <span className="font-medium text-foreground">{props.window.label}</span>
        <span className="text-muted-foreground">{props.window.detail}</span>
      </div>
      <div
        role="meter"
        aria-label={`${props.usageLabel} ${props.window.label} ${props.window.usedPercent}% used${usagePaceLabel(props.window.paceDetail)}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={props.window.usedPercent}
        className="relative h-1.5"
      >
        <div
          className="h-full w-full overflow-hidden rounded-full bg-muted"
          style={usagePaceCutoutStyle(
            props.window.elapsedPercent !== undefined && props.window.paceDetail !== undefined
              ? props.window.elapsedPercent
              : undefined,
          )}
        >
          <div
            className={cn("h-full rounded-full transition-[width]", !meterColor && "bg-primary")}
            style={{ width: `${props.window.usedPercent}%`, backgroundColor: meterColor }}
          />
        </div>
        {props.window.elapsedPercent !== undefined && props.window.paceDetail !== undefined ? (
          <UsagePaceMark
            elapsedPercent={props.window.elapsedPercent}
            usedPercent={props.window.usedPercent}
            detail={props.window.paceDetail}
          />
        ) : null}
      </div>
    </div>
  );
}

export function ProviderUsageDashboard(props: {
  readonly usage: ProviderAccountUsagePresentation;
  readonly displayName: string;
  /** The Sign in to offer beside a notice that asks for one. */
  readonly signInAction?: ReactNode | undefined;
  readonly showLimits?: boolean | undefined;
  readonly onResetAccountUsage?: (() => void) | undefined;
  readonly accountUsageResetInFlight?: boolean | undefined;
}) {
  const [activityMode, setActivityMode] = useState<TokenActivityMode>("daily");
  const [activityRange, setActivityRange] = useState<TokenActivityRange>("13-weeks");
  const tokenUsage = props.usage.tokenUsage ?? null;
  // Moves on at UTC midnight, so a page left open overnight shows the new day.
  const todayUtcMs = useUtcDayStartMs();
  const activityWeeks = useMemo(
    () =>
      tokenUsage === null ? [] : buildTokenActivityWeeks(tokenUsage, activityMode, todayUtcMs),
    [activityMode, todayUtcMs, tokenUsage],
  );
  const mobileActivityWeeks =
    activityRange === "13-weeks" ? activityWeeks.slice(-13) : activityWeeks;
  const showLimits = props.showLimits ?? true;
  const hasLimits =
    showLimits &&
    (props.usage.windows.length > 0 ||
      (props.usage.balances?.length ?? 0) > 0 ||
      props.usage.spendControl !== undefined ||
      props.usage.extraUsage !== undefined ||
      props.usage.resetCredits !== undefined ||
      props.usage.notice !== undefined);
  const availableResetCount = props.usage.resetCredits?.availableCount ?? 0;
  const bankedResetCount = props.usage.resetCredits?.bankedCount ?? 0;
  const canReset =
    showLimits &&
    props.onResetAccountUsage !== undefined &&
    (availableResetCount > 0 || bankedResetCount > 0);

  return (
    <div className="grid gap-5">
      {hasLimits ? (
        <section className="grid gap-3" aria-label={`${props.usage.label} limits`}>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2 text-xs">
              <GaugeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="font-medium text-foreground">{props.usage.label}</span>
            </div>
            {props.usage.resetCredits ? (
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>{props.usage.resetCredits.label}</span>
                <span aria-hidden>-</span>
                <span>{props.usage.resetCredits.detail}</span>
                {canReset ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="h-6 gap-1.5 px-2 text-[11px]"
                    disabled={props.accountUsageResetInFlight === true}
                    onClick={props.onResetAccountUsage}
                    aria-label={
                      availableResetCount === 0
                        ? `View banked ${props.displayName} usage resets`
                        : props.usage.resetCredits.expirationUrgency
                          ? `Reset ${props.displayName} usage (a reset expires soon)`
                          : `Reset ${props.displayName} usage`
                    }
                  >
                    <RotateCcwIcon className="size-3" />
                    {props.accountUsageResetInFlight
                      ? "Resetting"
                      : availableResetCount > 0
                        ? "Reset"
                        : "View resets"}
                    {props.usage.resetCredits.expirationUrgency ? (
                      <span
                        aria-hidden="true"
                        className={cn(
                          "-right-px -top-px absolute h-1.5 w-1.5 rounded-full ring-2 ring-background",
                          props.usage.resetCredits.expirationUrgency === "critical"
                            ? "bg-destructive"
                            : "bg-warning",
                        )}
                      />
                    ) : null}
                  </Button>
                ) : null}
              </div>
            ) : props.usage.externalResets ? (
              <ProviderExternalResetsButton
                link={props.usage.externalResets}
                className="h-6 px-2 text-[11px]"
              />
            ) : null}
          </div>
          <div className="grid gap-3 empty:hidden sm:grid-cols-2">
            {(props.usage.balances ?? []).map((balance) => (
              <div key={balance.key} className="space-y-1.5 sm:col-span-2">
                <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs">
                  <span className="font-medium text-foreground">{balance.label}</span>
                  <span className="text-muted-foreground tabular-nums">{balance.detail}</span>
                </div>
              </div>
            ))}
            {props.usage.spendControl ? (
              <div className="space-y-1.5 sm:col-span-2">
                <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs">
                  <span className="font-medium text-foreground">
                    {props.usage.spendControl.label}
                  </span>
                  <span className="text-muted-foreground">{props.usage.spendControl.detail}</span>
                </div>
                {!props.usage.spendControl.unlimited ? (
                  <div
                    role="meter"
                    aria-label={`${props.usage.label} ${props.usage.spendControl.label} ${props.usage.spendControl.usedPercent}% used`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={props.usage.spendControl.usedPercent}
                    className="h-1.5 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className={cn(
                        "h-full rounded-full transition-[width]",
                        !usageMeterColor(
                          props.usage.spendControl.usedPercent,
                          props.usage.spendControl.warning,
                        ) && "bg-primary",
                      )}
                      style={{
                        width: `${props.usage.spendControl.usedPercent}%`,
                        backgroundColor: usageMeterColor(
                          props.usage.spendControl.usedPercent,
                          props.usage.spendControl.warning,
                        ),
                      }}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
            {props.usage.windows.map((window) => (
              <UsageLimitBar key={window.key} usageLabel={props.usage.label} window={window} />
            ))}
            {props.usage.extraUsage ? (
              <div className="space-y-1.5 sm:col-span-2">
                <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs">
                  <span className="font-medium text-foreground">
                    {props.usage.extraUsage.label}
                  </span>
                  <span className="text-muted-foreground">{props.usage.extraUsage.detail}</span>
                </div>
                {!props.usage.extraUsage.unlimited ? (
                  <div
                    role="meter"
                    aria-label={`${props.usage.label} ${props.usage.extraUsage.label} ${props.usage.extraUsage.usedPercent}% used`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={props.usage.extraUsage.usedPercent}
                    className="h-1.5 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className={cn(
                        "h-full rounded-full transition-[width]",
                        !usageMeterColor(
                          props.usage.extraUsage.usedPercent,
                          props.usage.extraUsage.warning,
                        ) && "bg-primary",
                      )}
                      style={{
                        width: `${props.usage.extraUsage.usedPercent}%`,
                        backgroundColor: usageMeterColor(
                          props.usage.extraUsage.usedPercent,
                          props.usage.extraUsage.warning,
                        ),
                      }}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
          {props.usage.notice ? (
            <div
              className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground"
              data-usage-notice={props.usage.notice.signIn ? "sign-in" : "retrying"}
            >
              <span className="min-w-0">{props.usage.notice.text}</span>
              {props.usage.notice.signIn ? props.signInAction : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {tokenUsage ? (
        <section
          className="grid gap-4"
          aria-label={
            tokenUsage.scope === "local" ? tokenUsage.label : `${tokenUsage.label} activity`
          }
        >
          {tokenUsage.summary.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-5">
              {tokenUsage.summary.map((entry, index) => {
                const isFirstMobileRow = index < 2;
                const isRightMobileColumn = index % 2 === 1;
                const isLastUnpairedEntry =
                  tokenUsage.summary.length % 2 === 1 && index === tokenUsage.summary.length - 1;
                return (
                  <div
                    key={entry.key}
                    className={cn(
                      "min-w-0 border-group-divider px-3 py-2 sm:col-span-1 sm:border-t-0 sm:border-l sm:px-4 sm:first:border-l-0 sm:first:ps-0",
                      !isFirstMobileRow && "border-t",
                      isRightMobileColumn && "border-l",
                      isLastUnpairedEntry && "col-span-2",
                    )}
                  >
                    <div className="truncate text-sm font-medium text-foreground">
                      {entry.value}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">
                      {entry.label}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}

          <div className="grid gap-3">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <h4 className="text-sm font-semibold text-foreground">
                  {tokenUsage.scope === "local" ? "Local token activity" : "Token activity"}
                </h4>
                {tokenUsage.scope === "local" ? (
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Observed on this computer from Claude Code history.
                  </p>
                ) : null}
              </div>
              <SegmentedControl
                value={activityMode}
                onValueChange={setActivityMode}
                aria-label="Token activity view"
              >
                {(["daily", "weekly", "cumulative"] as const).map((mode) => (
                  <SegmentedControlItem key={mode} value={mode}>
                    {ACTIVITY_MODE_LABELS[mode]}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            </div>
            <SegmentedControl
              className="sm:hidden"
              value={activityRange}
              onValueChange={setActivityRange}
              aria-label="Token activity range"
            >
              {(["13-weeks", "1-year"] as const).map((range) => (
                <SegmentedControlItem key={range} value={range}>
                  {range === "13-weeks" ? "13 weeks" : "1 year"}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
            {activityWeeks.length > 0 ? (
              <>
                <div className="overflow-x-auto sm:hidden">
                  <TokenActivityCalendar
                    weeks={mobileActivityWeeks}
                    mode={activityMode}
                    usageLabel={tokenUsage.label}
                    className={activityRange === "1-year" ? "min-w-[40rem]" : undefined}
                  />
                </div>
                <div className="hidden sm:block">
                  <TokenActivityCalendar
                    weeks={activityWeeks}
                    mode={activityMode}
                    usageLabel={tokenUsage.label}
                  />
                </div>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">No token activity has been reported.</p>
            )}
          </div>
        </section>
      ) : null}

      {!hasLimits && !tokenUsage ? (
        <p className="text-xs text-muted-foreground">
          Usage data is not available for this provider instance yet.
        </p>
      ) : null}
    </div>
  );
}
