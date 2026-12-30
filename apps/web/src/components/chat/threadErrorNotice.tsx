/**
 * The composer notice for a turn that already failed.
 *
 * @module threadErrorNotice
 */
import type { OrchestrationUsageLimitWindow, ScopedThreadRef } from "@threadlines/contracts";
import { isProviderPlanGateMessage } from "@threadlines/shared/providerPlan";
import { Link } from "@tanstack/react-router";
import { ChevronDownIcon, ExternalLinkIcon, RefreshCwIcon, RotateCcwIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useRelativeTimeTick } from "~/hooks/useRelativeTimeTick";
import { openExternalUrl } from "../../lib/externalLinks";
import { LinkifiedText } from "../../lib/linkifiedText";
import { placeArrivalHash } from "../../placeArrival";
import type { ProviderAuthReconnectPrompt } from "../ChatView.logic";
import { formatProviderRateLimitResetCreditTooltip } from "../ProviderRateLimitResetCredit";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Switch } from "../ui/switch";
import { formatCheckBackTime } from "./checkBacks";
import type { ComposerNotice } from "./composerNotices";
import { buildProviderSignInNotice } from "./providerReadinessNotice";
import type { ProviderSignInFlowView } from "./providerSignIn";

interface UsageResetAction {
  readonly availableCount: number;
  readonly scoped?: boolean;
  readonly isResetting?: boolean;
  readonly onReset: () => void;
}

/** A provider-owned page where the user can spend a limit reset themselves. */
interface UsageResetLink {
  readonly label: string;
  readonly url: string;
}

interface TurnRetryAction {
  readonly isRetrying: boolean;
  readonly onRetry: () => void;
}

/** The failure is the user's plan usage limit (OrchestrationSession.lastErrorUsageLimit). */
export interface UsageLimitNoticeState {
  readonly window: OrchestrationUsageLimitWindow;
  /** When it resets, when the agent said. */
  readonly resetsAt: string | null;
  /** The agent's free models ran out, not a plan: another agent is the way on. */
  readonly free?: boolean;
  /** When the thread continues by itself, or null if it needs the user. */
  readonly continueAt: string | null;
  readonly switchingOnLimit?: boolean;
  /** Another account had room at the stop: the switch to it waits for the thread's background work. */
  readonly switchAfterWork?: boolean;
  /** A missing setting this app can show for the account that hit the limit. */
  readonly switchSetup: "off" | "unlisted" | null;
  /** Whether the switch is offered: the reset time is known. */
  readonly canContinue: boolean;
  readonly isSaving: boolean;
  readonly onContinueChange: (enabled: boolean) => void;
}

/** The user's other accounts of the same agent that still have room. */
export interface UsageLimitAccountSwitch {
  readonly accounts: ReadonlyArray<{ readonly instanceId: string; readonly label: string }>;
  readonly isSwitching: boolean;
  readonly onSwitch: (instanceId: string) => void;
}

/** Opens the dialog that carries the thread on with another agent. */
export interface UseAnotherAgentAction {
  readonly onOpen: () => void;
}

const USAGE_LIMIT_WINDOW_LABELS: Record<OrchestrationUsageLimitWindow, string> = {
  session: "session limit",
  weekly: "weekly limit",
  other: "usage limit",
};

/** "at 2:20 PM" today, "Thu at 11:00 PM" later in the week. */
export function formatResetMoment(iso: string, nowMs: number): string {
  const when = formatCheckBackTime(iso, nowMs);
  return when.includes(" at ") ? when : `at ${when}`;
}

/** A reset time that stays right as the day turns, ticking only while it shows. */
function ResetMoment({ iso }: { iso: string }) {
  const nowMs = useRelativeTimeTick(60_000);
  return <>{formatResetMoment(iso, nowMs)}</>;
}

/** Cancels an account switch that hasn't happened yet. */
function CancelSwitchButton({
  usageLimit,
  waitForReset,
}: {
  usageLimit: UsageLimitNoticeState;
  /** Whether the thread still continues at the reset afterwards. */
  waitForReset: boolean;
}) {
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={usageLimit.isSaving}
      onClick={() => usageLimit.onContinueChange(waitForReset)}
    >
      Cancel automatic switch
    </Button>
  );
}

export function buildThreadErrorNotice({
  error,
  authReconnect,
  usageReset,
  usageResetLink,
  retry,
  providerLabel,
  agentLabel,
  usageLimit,
  accountSwitch,
  anotherAgent,
  planUpgradeUrl,
  signIn,
  threadRef = null,
  onDismiss,
}: {
  error: string | null;
  /** Set when signing in again would fix the failure; the notice offers the composer's Sign in. */
  authReconnect?: ProviderAuthReconnectPrompt | null;
  usageReset?: UsageResetAction | null;
  usageResetLink?: UsageResetLink | null;
  retry?: TurnRetryAction | null;
  providerLabel?: string;
  /** The agent's own name ("Claude"), whichever of its accounts the thread uses. */
  agentLabel?: string;
  usageLimit?: UsageLimitNoticeState | null;
  accountSwitch?: UsageLimitAccountSwitch | null;
  /** Offered only once a free limit is used up. */
  anotherAgent?: UseAnotherAgentAction | null;
  /** The active provider's subscription page, for plan-gate failures. */
  planUpgradeUrl?: string | null;
  /** Live state of the active instance's sign-in flow. */
  signIn?: ProviderSignInFlowView | undefined;
  threadRef?: ScopedThreadRef | null;
  onDismiss?: () => void;
}): ComposerNotice | null {
  // Keep cancellation reachable even if another warning suppresses informational notices.
  if (usageLimit?.switchingOnLimit) {
    return {
      id: "thread-error-usage-limit",
      severity: "warning",
      lead: "Checking for another account…",
      wrapActions: true,
      actions: <CancelSwitchButton usageLimit={usageLimit} waitForReset={false} />,
    };
  }

  // Cancel is the only action, and the row can't be closed. Closing it or
  // flipping Continue at reset would drop the switch without saying so, and
  // moving accounts by hand would end the work it waits for. The ordinary
  // notice offers all three again after Cancel.
  if (usageLimit?.switchAfterWork) {
    const { continueAt, resetsAt } = usageLimit;
    return {
      id: "thread-error-usage-limit",
      severity: "warning",
      lead: "Switches after background work.",
      detail:
        continueAt !== null ? (
          <>
            Or continues <ResetMoment iso={continueAt} />.
          </>
        ) : resetsAt !== null ? (
          <>
            Limit resets <ResetMoment iso={resetsAt} />.
          </>
        ) : undefined,
      wrapActions: true,
      // A wait for the reset stays on: only the switch is cancelled.
      actions: <CancelSwitchButton usageLimit={usageLimit} waitForReset={continueAt !== null} />,
    };
  }

  if (!error) {
    return null;
  }

  // The provider refused the selected model for this account's plan; a retry
  // is guaranteed to fail, so the one useful action is the upgrade page.
  if (planUpgradeUrl && isProviderPlanGateMessage(error)) {
    return {
      id: "thread-error-plan",
      severity: "warning",
      lead: `${providerLabel?.trim() || "This provider"} plan limit.`,
      detail: (
        <>
          <LinkifiedText text={error} threadRef={threadRef} /> Pick another model, or upgrade your{" "}
          {providerLabel?.trim() || "provider"} plan.
        </>
      ),
      actions: (
        <Button
          size="xs"
          aria-label={`Open the ${providerLabel?.trim() || "provider"} upgrade page`}
          onClick={() => openExternalUrl(planUpgradeUrl)}
        >
          <ExternalLinkIcon className="size-3" />
          Upgrade plan
        </Button>
      ),
      dismissLabel: "Dismiss",
      ...(onDismiss ? { onDismiss } : {}),
    };
  }

  if (authReconnect) {
    return buildProviderSignInNotice({
      id: "thread-error-auth",
      providerLabel: providerLabel?.trim() || "Provider",
      instruction: "Sign in, then retry your message.",
      detailSuffix: (
        <>
          Last error: <LinkifiedText text={error} threadRef={threadRef} />
        </>
      ),
      signIn,
      ...(onDismiss ? { onDismiss } : {}),
    });
  }

  const usageResetAction = usageReset ? (
    <Button
      size="xs"
      disabled={usageReset.isResetting === true}
      onClick={usageReset.onReset}
      aria-label={`Reset ${providerLabel ?? "provider"} usage`}
      tooltip={formatProviderRateLimitResetCreditTooltip(
        usageReset.availableCount,
        providerLabel ?? "provider",
        usageReset.scoped ? { scoped: true } : undefined,
      )}
      tooltipSide="top"
    >
      <RotateCcwIcon className="size-3" />
      {usageReset.isResetting ? "Resetting" : "Reset usage"}
    </Button>
  ) : usageResetLink ? (
    <Button
      size="xs"
      variant="outline"
      onClick={() => openExternalUrl(usageResetLink.url)}
      tooltip="Limit resets are spent on claude.ai and refill Claude here too."
      tooltipSide="top"
    >
      <ExternalLinkIcon className="size-3" />
      {usageResetLink.label}
    </Button>
  ) : null;

  if (usageLimit) {
    return buildUsageLimitNotice({
      error,
      usageLimit,
      accountSwitch: accountSwitch ?? null,
      anotherAgent: usageLimit.free ? (anotherAgent ?? null) : null,
      agentLabel: agentLabel?.trim() || providerLabel?.trim() || "This agent",
      usageResetAction,
      retry: retry ?? null,
      threadRef,
      ...(onDismiss ? { onDismiss } : {}),
    });
  }

  const isOpenElsewhere = error.includes("already has an active writer");
  return {
    id: "thread-error",
    severity: isOpenElsewhere ? "warning" : "error",
    lead: isOpenElsewhere ? "Conversation open elsewhere." : "Turn failed.",
    detail: isOpenElsewhere ? (
      "Close this conversation in the other Codex window, then retry. Your saved messages are still here."
    ) : (
      <LinkifiedText text={error} threadRef={threadRef} />
    ),
    actions: (
      <>
        {retry ? (
          <Button
            size="xs"
            disabled={retry.isRetrying}
            onClick={retry.onRetry}
            aria-label="Retry last message"
          >
            <RefreshCwIcon className={retry.isRetrying ? "size-3 animate-spin" : "size-3"} />
            {retry.isRetrying ? "Retrying" : "Retry"}
          </Button>
        ) : null}
        {usageResetAction}
      </>
    ),
    dismissLabel: "Dismiss error",
    ...(onDismiss ? { onDismiss } : {}),
  };
}

/**
 * A turn the user's plan usage limit stopped. Nothing is broken, so it reads
 * as a warning: when the limit resets, the "Continue at reset" switch, and
 * the user's other accounts of the same agent that still have room. While the
 * thread waits to continue, the row says when and can't be closed: turning
 * the switch off is the way out.
 */
function buildUsageLimitNotice({
  error,
  usageLimit,
  accountSwitch,
  anotherAgent,
  agentLabel,
  usageResetAction,
  retry,
  threadRef,
  onDismiss,
}: {
  error: string;
  usageLimit: UsageLimitNoticeState;
  accountSwitch: UsageLimitAccountSwitch | null;
  anotherAgent: UseAnotherAgentAction | null;
  agentLabel: string;
  usageResetAction: ReactNode;
  retry: TurnRetryAction | null;
  threadRef: ScopedThreadRef | null;
  onDismiss?: () => void;
}): ComposerNotice {
  const limitLabel = USAGE_LIMIT_WINDOW_LABELS[usageLimit.window];
  const waiting = usageLimit.continueAt !== null;
  const showSwitch = usageLimit.canContinue || waiting;
  const accounts = accountSwitch?.accounts ?? [];
  const continueSwitch = showSwitch ? (
    <label className="inline-flex cursor-pointer items-center gap-1.5 pr-1 text-foreground">
      <Switch
        size="sm"
        checked={waiting}
        disabled={usageLimit.isSaving}
        onCheckedChange={(checked) => usageLimit.onContinueChange(Boolean(checked))}
        aria-label="Continue at reset"
      />
      Continue at reset
    </label>
  ) : null;
  const accountAction =
    accountSwitch === null || accounts.length === 0 ? null : accounts.length === 1 ? (
      <Button
        size="xs"
        disabled={accountSwitch.isSwitching}
        onClick={() => accountSwitch.onSwitch(accounts[0]!.instanceId)}
      >
        Use {accounts[0]!.label}
      </Button>
    ) : (
      <Menu>
        <MenuTrigger
          render={<Button size="xs" disabled={accountSwitch.isSwitching} />}
          aria-label="Use another account"
        >
          Use another account
          <ChevronDownIcon className="size-3" />
        </MenuTrigger>
        <MenuPopup align="end">
          {accounts.map((account) => (
            <MenuItem
              key={account.instanceId}
              onClick={() => accountSwitch.onSwitch(account.instanceId)}
            >
              {account.label}
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    );
  const anotherAgentAction = anotherAgent ? (
    <Button size="xs" variant={accountAction ? "outline" : "default"} onClick={anotherAgent.onOpen}>
      Use another agent
    </Button>
  ) : null;
  // With nothing else to do, Retry stays: a reset the user spent elsewhere
  // makes it worth trying now. A free limit never says when it resets, so
  // trying again is the only way to find out.
  const retryAction =
    retry && (usageLimit.free || (!continueSwitch && !accountAction)) ? (
      <Button
        size="xs"
        variant={accountAction || anotherAgentAction ? "outline" : "default"}
        disabled={retry.isRetrying}
        onClick={retry.onRetry}
        aria-label="Retry last message"
      >
        <RefreshCwIcon className={retry.isRetrying ? "size-3 animate-spin" : "size-3"} />
        {retry.isRetrying ? "Retrying" : "Retry"}
      </Button>
    ) : null;
  const resetsAt = usageLimit.resetsAt;
  return {
    id: "thread-error-usage-limit",
    severity: waiting ? "info" : "warning",
    lead:
      usageLimit.continueAt !== null ? (
        <>
          Continues <ResetMoment iso={usageLimit.continueAt} />.
        </>
      ) : usageLimit.free ? (
        // The server's own sentence names the agent that stopped, whichever is picked now.
        error
      ) : (
        `${agentLabel} ${limitLabel}.`
      ),
    detail:
      usageLimit.free && !waiting ? (
        // The row has room for a few words on a phone, and the button says the rest.
        anotherAgent ? (
          "Try again later."
        ) : (
          "Use another agent, or try again later."
        )
      ) : resetsAt === null ? (
        waiting ? undefined : (
          <LinkifiedText text={error} threadRef={threadRef} />
        )
      ) : (
        <>
          {waiting ? `${agentLabel}'s ${limitLabel} resets` : "Resets"}{" "}
          <ResetMoment iso={resetsAt} />.
          {usageLimit.switchSetup ? (
            // The dock truncates a long line. Keep the link reachable on a phone.
            <span className="block whitespace-normal">
              {usageLimit.switchSetup === "off"
                ? "Automatic account switching is off."
                : "This account isn't listed for automatic switching."}{" "}
              <Link
                to="/settings/threads"
                hash={placeArrivalHash("threads.usageSwitchAccounts", 0)}
                hashScrollIntoView={false}
                aria-label="Account switching settings"
                className="rounded-sm text-primary-readable underline underline-offset-2 focus-ring"
              >
                Settings
              </Link>
            </span>
          ) : null}
        </>
      ),
    actions: (
      <>
        {continueSwitch}
        {accountAction}
        {anotherAgentAction}
        {usageResetAction}
        {retryAction}
      </>
    ),
    wrapActions: true,
    dismissLabel: "Dismiss",
    ...(!waiting && onDismiss ? { onDismiss } : {}),
  };
}
