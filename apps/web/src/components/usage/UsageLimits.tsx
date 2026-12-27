import { Link } from "@tanstack/react-router";
import { RotateCcwIcon } from "lucide-react";

import { cn } from "~/lib/utils";

import { ProviderInstanceIconById } from "../chat/ProviderInstanceIcon";
import { ProviderUsageSignIn } from "../chat/providerSignIn";
import { ProviderExternalResetsButton } from "../ProviderRateLimitResetCredit";
import { Button } from "../ui/button";
import {
  formatUsageResetCount,
  type UsageLimitAccount,
  type UsageLimitMeter,
} from "./usageLimits.logic";
import { USAGE_NUMBER_CLASS, UsageLimitBar, UsageNote } from "./usageParts";

/** What the page needs to spend a reset: the dialog itself is the page's. */
export interface UsageResetControls {
  readonly onUseReset: (account: UsageLimitAccount) => void;
  /** The account whose reset is being spent right now. */
  readonly resettingInstanceId: string | null;
}

/** Opens the resets an account holds, or the provider's own page for them. */
export function UsageResetButton({
  account,
  controls,
}: {
  readonly account: UsageLimitAccount;
  readonly controls: UsageResetControls;
}) {
  const { resets } = account;
  if (resets === null) return null;
  if (resets.kind === "link") {
    return (
      <ProviderExternalResetsButton
        link={{ ...resets.link, label: "Resets on claude.ai" }}
        className="shrink-0"
      />
    );
  }
  if (resets.credits === null) return null;
  const isResetting = controls.resettingInstanceId === account.instanceId;
  const canUse = resets.availableCount > 0;
  return (
    <Button
      variant="outline"
      size="xs"
      disabled={isResetting}
      data-testid="usage-use-reset"
      aria-label={
        canUse
          ? `Use a reset for ${account.label}${resets.urgency ? " (one expires soon)" : ""}`
          : `View resets for ${account.label}`
      }
      onClick={() => controls.onUseReset(account)}
    >
      <RotateCcwIcon />
      {isResetting ? "Resetting" : canUse ? "Use a reset" : "View resets"}
      {resets.urgency ? (
        <span
          aria-hidden
          className={cn(
            "absolute -top-px -right-px size-1.5 rounded-full ring-2 ring-background",
            resets.urgency === "critical" ? "bg-destructive" : "bg-warning",
          )}
        />
      ) : null}
    </Button>
  );
}

/** Every limit of every plan, with what is left to reset them. */
export function UsageLimits({
  accounts,
  computerLabel,
  resetControls,
}: {
  readonly accounts: readonly UsageLimitAccount[];
  /** The computer the accounts are on, when there are others they could be on. */
  readonly computerLabel: string | null;
  readonly resetControls: UsageResetControls;
}) {
  if (accounts.length === 0) return <UsageLimitsEmpty />;
  return (
    <div className="flex flex-col gap-3" data-testid="usage-plan-limits">
      {accounts.map((account) => (
        <UsageLimitCard key={account.instanceId} account={account} resetControls={resetControls} />
      ))}
      {computerLabel === null ? null : (
        <UsageNote className="mt-1">These are the accounts on {computerLabel}.</UsageNote>
      )}
    </div>
  );
}

export function UsageLimitsEmpty() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-4 py-8 text-center">
      <p className="text-sm text-muted-foreground">No agents report plan limits.</p>
      <Button variant="outline" size="sm" render={<Link to="/settings/providers" />}>
        Open Providers
      </Button>
    </div>
  );
}

function UsageLimitCard({
  account,
  resetControls,
}: {
  readonly account: UsageLimitAccount;
  readonly resetControls: UsageResetControls;
}) {
  const { notice, resets } = account;
  return (
    <section
      className="surface-group px-4 py-3.5"
      aria-label={account.label}
      data-testid="usage-plan-limit-row"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="flex min-w-0 items-center gap-2 text-sm font-medium">
          <ProviderInstanceIconById
            instanceId={account.instanceId}
            driverKind={account.driver}
            environmentId={null}
            className="size-4"
          />
          <span className="truncate">{account.label}</span>
        </h2>
        {account.plan ? (
          <span className="min-w-0 truncate text-xs text-muted-foreground">{account.plan}</span>
        ) : null}
        {resets ? (
          <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 @2xl:ms-auto @2xl:w-auto @2xl:justify-end">
            {resets.kind === "credits" ? (
              <span className="text-xs text-muted-foreground" data-testid="usage-reset-count">
                {formatUsageResetCount(resets)}
                {resets.detail ? `, ${resets.detail}` : null}
              </span>
            ) : null}
            <UsageResetButton account={account} controls={resetControls} />
          </div>
        ) : null}
      </div>
      {account.meters.length > 0 ? (
        <div className="mt-3 grid gap-x-8 gap-y-4 @3xl:grid-cols-2">
          {account.meters.map((meter) => (
            <UsageLimitRow key={meter.key} account={account} meter={meter} />
          ))}
        </div>
      ) : null}
      {notice ? <UsageLimitNotice account={account} className="mt-3" /> : null}
    </section>
  );
}

function UsageLimitRow({
  account,
  meter,
}: {
  readonly account: UsageLimitAccount;
  readonly meter: UsageLimitMeter;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-xs">
      <div className="flex min-w-0 items-baseline gap-3">
        <span className="min-w-0 truncate text-[13px]">{meter.label}</span>
        <span
          className={cn(
            "ms-auto shrink-0 text-[13px]",
            meter.usedPercent === null ? "text-muted-foreground" : USAGE_NUMBER_CLASS,
          )}
        >
          {meter.usedPercent === null ? meter.detail : `${meter.usedPercent}%`}
        </span>
      </div>
      {meter.usedPercent === null ? null : (
        <>
          <UsageLimitBar
            accountLabel={account.label}
            meter={meter}
            provider={account.provider}
            usedPercent={meter.usedPercent}
          />
          <p className="text-muted-foreground first-letter:uppercase">
            {meter.detail}
            {meter.forecast ? (
              <span className={cn(meter.warning && "text-warning-foreground")}>
                {meter.detail ? ". " : null}
                At this pace, {meter.forecast}.
              </span>
            ) : null}
          </p>
        </>
      )}
    </div>
  );
}

/** Why an account's limits can't be read, with Sign in when that is what fixes it. */
export function UsageLimitNotice({
  account,
  className,
}: {
  readonly account: UsageLimitAccount;
  readonly className?: string;
}) {
  if (account.notice === null) return null;
  return (
    <div
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground",
        className,
      )}
      data-usage-notice={account.notice.signIn ? "sign-in" : "retrying"}
    >
      <span className="min-w-0">{account.notice.text}</span>
      {account.notice.signIn ? (
        <ProviderUsageSignIn instanceId={account.instanceId} className="h-6 px-2 text-[11px]" />
      ) : null}
    </div>
  );
}
