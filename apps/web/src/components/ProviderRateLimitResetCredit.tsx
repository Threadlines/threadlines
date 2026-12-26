"use client";

import { useCallback, type ReactNode, useRef, useState } from "react";
import { ClockIcon, ExternalLinkIcon, TimerResetIcon } from "lucide-react";
import {
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderRateLimitResetCredit,
  type ServerProviderRateLimitResetCredits,
  type ServerProviderRateLimitResetCreditOutcome,
} from "@threadlines/contracts";
import { usageScopeHoldsModel } from "@threadlines/shared/usageLimits";

import { readEnvironmentApi } from "../environmentApi";
import { isAppBackendEnvironment } from "../environments/providerComputer";
import { ensureLocalApi } from "../localApi";
import { openExternalUrl } from "../lib/externalLinks";
import {
  providerRateLimitResetCreditExpirationUrgency,
  type ProviderExternalResetsLink,
} from "../lib/providerUsage";
import { cn, randomUUID } from "../lib/utils";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Spinner } from "./ui/spinner";
import { failureNotice, toastManager } from "./ui/toast";

export type ProviderRateLimitResetCreditRequest = {
  readonly instanceId: ProviderInstanceId;
  /** Environment running the provider instance; omit or pass null for the app backend. */
  readonly environmentId?: EnvironmentId | null | undefined;
  /** Account id shown when the dialog opened, so a sign-in switch cannot spend another account's credit. */
  readonly accountId?: string | null | undefined;
  /** When opened from a model-specific limit notice, only credits covering this model are enabled. */
  readonly modelName?: string | null | undefined;
  /** Provider name for the dialog and toasts, e.g. "Codex" or "Claude". */
  readonly providerLabel: string;
  readonly resetCredits: ServerProviderRateLimitResetCredits;
};

type PendingProviderRateLimitResetCreditRequest = ProviderRateLimitResetCreditRequest & {
  readonly openedAtMs: number;
};

type ProviderRateLimitResetCreditToast = {
  readonly type: "success" | "info" | "warning";
  readonly title: string;
  readonly description?: string;
};

function unknownErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Reset credits are provider-managed: the server only reports them for
 * instances whose driver can also spend them, so any provider with credits
 * left can offer the action.
 */
export function canRequestProviderRateLimitResetCredit(
  provider: Pick<ServerProvider, "driver"> | null | undefined,
  availableCount: number | null | undefined,
): boolean {
  return (
    provider !== null &&
    provider !== undefined &&
    Number.isInteger(availableCount) &&
    (availableCount ?? 0) > 0
  );
}

/**
 * Whether a provider has any reset credits worth inspecting in the dialog,
 * including threshold-locked banked resets that are not claimable yet.
 */
export function canViewProviderRateLimitResetCredits(
  provider: Pick<ServerProvider, "driver"> | null | undefined,
  resetCredits: ServerProviderRateLimitResetCredits | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (provider === null || provider === undefined || !resetCredits) return false;
  if (canRequestProviderRateLimitResetCredit(provider, resetCredits.availableCount)) return true;
  return (resetCredits.credits ?? []).some((credit) => {
    if (credit.status !== "available" && credit.status !== "unknown") return false;
    if (
      credit.expiresAt !== undefined &&
      normalizeResetCreditTimestampMs(credit.expiresAt) <= nowMs
    ) {
      return false;
    }
    return (credit.remainingCount ?? 1) > 0;
  });
}

export function doesProviderRateLimitResetCreditCoverModel(
  credit: ServerProviderRateLimitResetCredit,
  modelName: string | null | undefined,
): boolean {
  if (!modelName || credit.scopeModels === undefined) return true;
  return usageScopeHoldsModel(
    {
      name: credit.title ?? "",
      models: credit.scopeModels,
      excludes: credit.scopeExcludes,
    },
    modelName,
  );
}

/**
 * Whether at least one claimable, unexpired reset credit covers `modelName`
 * (or applies plan-wide without model scoping).
 */
export function hasClaimableResetCreditForModel(
  resetCredits: ServerProviderRateLimitResetCredits | null | undefined,
  modelName: string | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (
    !resetCredits ||
    !Number.isInteger(resetCredits.availableCount) ||
    resetCredits.availableCount <= 0
  ) {
    return false;
  }
  const credits = resetCredits.credits ?? [];
  const usableDetailedUnits = credits.reduce(
    (sum, credit) =>
      canUseProviderRateLimitResetCredit(credit, nowMs) ? sum + (credit.remainingCount ?? 1) : sum,
    0,
  );
  if (resetCredits.availableCount > usableDetailedUnits) return true;
  return credits.some(
    (credit) =>
      canUseProviderRateLimitResetCredit(credit, nowMs) &&
      doesProviderRateLimitResetCreditCoverModel(credit, modelName),
  );
}

export function formatProviderRateLimitResetCreditTooltip(
  availableCount: number,
  providerLabel: string,
  options?: { readonly scoped?: boolean },
): string {
  const creditLabel =
    availableCount === 1 ? "your reset credit" : `1 of your ${availableCount} reset credits`;
  if (options?.scoped) {
    return `Use ${creditLabel} to refresh the current ${providerLabel} usage limits.`;
  }
  return `Use ${creditLabel} to refresh the current ${providerLabel} 5h and weekly usage windows.`;
}

function normalizeResetCreditTimestampMs(timestamp: number): number {
  return timestamp < 10_000_000_000 ? timestamp * 1000 : timestamp;
}

const RESET_CREDIT_MINUTE_MS = 60_000;
const RESET_CREDIT_HOUR_MS = 60 * RESET_CREDIT_MINUTE_MS;
const RESET_CREDIT_DAY_MS = 24 * RESET_CREDIT_HOUR_MS;

export function formatProviderRateLimitResetCreditDate(
  timestamp: number,
  locale?: string,
  timeZone?: string,
): string {
  const date = new Date(normalizeResetCreditTimestampMs(timestamp));
  if (!Number.isFinite(date.getTime())) return "Unknown";
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    ...(timeZone ? { timeZone } : {}),
  }).format(date);
}

export function formatProviderRateLimitResetCreditRelativeExpiration(
  timestamp: number,
  nowMs = Date.now(),
  locale?: string,
): string {
  const remainingMs = normalizeResetCreditTimestampMs(timestamp) - nowMs;
  if (remainingMs <= 0) return "expired";

  const [value, unit]: [number, Intl.RelativeTimeFormatUnit] =
    remainingMs < RESET_CREDIT_HOUR_MS
      ? [Math.ceil(remainingMs / RESET_CREDIT_MINUTE_MS), "minute"]
      : remainingMs < RESET_CREDIT_DAY_MS
        ? [Math.ceil(remainingMs / RESET_CREDIT_HOUR_MS), "hour"]
        : [Math.ceil(remainingMs / RESET_CREDIT_DAY_MS), "day"];
  return new Intl.RelativeTimeFormat(locale, { numeric: "always" }).format(value, unit);
}

export function sortProviderRateLimitResetCreditsByExpiration(
  credits: ReadonlyArray<ServerProviderRateLimitResetCredit>,
): ReadonlyArray<ServerProviderRateLimitResetCredit> {
  return [...credits].sort((a, b) => {
    const aExpiresAtMs =
      a.expiresAt === undefined
        ? Number.POSITIVE_INFINITY
        : normalizeResetCreditTimestampMs(a.expiresAt);
    const bExpiresAtMs =
      b.expiresAt === undefined
        ? Number.POSITIVE_INFINITY
        : normalizeResetCreditTimestampMs(b.expiresAt);
    return aExpiresAtMs - bExpiresAtMs;
  });
}

function providerRateLimitResetCreditStatusLabel(
  credit: ServerProviderRateLimitResetCredit,
  nowMs: number,
): string {
  if (
    credit.expiresAt !== undefined &&
    normalizeResetCreditTimestampMs(credit.expiresAt) <= nowMs
  ) {
    return "Expired";
  }

  switch (credit.status) {
    case "available":
      return "Available";
    case "redeeming":
      return "Redeeming";
    case "redeemed":
      return "Redeemed";
    case "unknown":
      return "Unavailable";
  }
}

export function canUseProviderRateLimitResetCredit(
  credit: ServerProviderRateLimitResetCredit,
  nowMs = Date.now(),
): boolean {
  return (
    credit.status === "available" &&
    (credit.expiresAt === undefined || normalizeResetCreditTimestampMs(credit.expiresAt) > nowMs)
  );
}

export function isProviderUsageLimitErrorMessage(message: string | null | undefined): boolean {
  const normalized = message?.trim().toLowerCase();
  if (!normalized) return false;

  return (
    // Claude: "You've hit your session limit · resets 2:20pm (America/New_York)".
    normalized.startsWith("you've hit your") ||
    normalized.startsWith("you've reached your") ||
    normalized.includes("usage limit") ||
    normalized.includes("usagelimitexceeded") ||
    normalized.includes("usage limited") ||
    normalized.includes("rate limit reached") ||
    normalized.includes("rate limit exceeded")
  );
}

export function toastForProviderRateLimitResetCreditOutcome(
  outcome: ServerProviderRateLimitResetCreditOutcome,
  providerLabel: string,
): ProviderRateLimitResetCreditToast {
  switch (outcome) {
    case "reset":
      return {
        type: "success",
        title: `${providerLabel} usage reset`,
        description: `Your ${providerLabel} rate-limit windows were refreshed.`,
      };
    case "nothingToReset":
      return {
        type: "info",
        title: "Nothing to reset",
        description: `${providerLabel} did not find an active usage limit to reset.`,
      };
    case "noCredit":
      return {
        type: "warning",
        title: "No reset credit available",
      };
    case "alreadyRedeemed":
      return {
        type: "info",
        title: "Reset already applied",
      };
  }
}

/**
 * Opens the provider's own page for spending a limit reset, for providers
 * that offer other apps no public way to claim one (Claude).
 */
export function ProviderExternalResetsButton(props: {
  readonly link: ProviderExternalResetsLink;
  readonly className?: string;
}) {
  return (
    <Button
      type="button"
      size="xs"
      variant="outline"
      className={cn("gap-1 [&_svg]:size-2.5", props.className)}
      onClick={() => openExternalUrl(props.link.url)}
    >
      <ExternalLinkIcon />
      {props.link.label}
    </Button>
  );
}

export function ProviderRateLimitResetCreditDialog(props: {
  readonly pendingReset: PendingProviderRateLimitResetCreditRequest | null;
  readonly isResetting: boolean;
  readonly resettingCreditId: string | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onUseCredit: (creditId?: string) => void;
}) {
  const resetCredits = props.pendingReset?.resetCredits;
  const providerLabel = props.pendingReset?.providerLabel ?? "Provider";
  const detailedCredits = sortProviderRateLimitResetCreditsByExpiration(
    resetCredits?.credits ?? [],
  );
  const nowMs = props.pendingReset?.openedAtMs ?? 0;
  const availableCount = resetCredits?.availableCount ?? 0;
  const usableDetailedUnits = detailedCredits.reduce(
    (sum, credit) =>
      canUseProviderRateLimitResetCredit(credit, nowMs) ? sum + (credit.remainingCount ?? 1) : sum,
    0,
  );
  const totalBankedUnits = Math.max(
    availableCount,
    detailedCredits.reduce((sum, credit) => {
      if (credit.status !== "available" && credit.status !== "unknown") return sum;
      if (
        credit.expiresAt !== undefined &&
        normalizeResetCreditTimestampMs(credit.expiresAt) <= nowMs
      ) {
        return sum;
      }
      return sum + (credit.remainingCount ?? 1);
    }, 0),
  );
  const lockedBankedUnits = Math.max(0, totalBankedUnits - availableCount);
  const additionalCreditCount = Math.max(0, availableCount - usableDetailedUnits);
  const hasScopedCredits = detailedCredits.some((credit) => credit.scopeModels !== undefined);
  const targetModelName = props.pendingReset?.modelName ?? null;
  const recommendedCreditId = detailedCredits.find(
    (credit) =>
      canUseProviderRateLimitResetCredit(credit, nowMs) &&
      doesProviderRateLimitResetCreditCoverModel(credit, targetModelName),
  )?.id;
  const dialogDescription =
    availableCount === 0 && totalBankedUnits > 0
      ? `${totalBankedUnits === 1 ? "1 banked reset is" : `${totalBankedUnits} banked resets are`} waiting until you use more of your current ${providerLabel} usage.`
      : availableCount > 0 && lockedBankedUnits > 0
        ? `${availableCount === 1 ? "1 reset is" : `${availableCount} resets are`} available, plus ${lockedBankedUnits} banked ${lockedBankedUnits === 1 ? "reset" : "resets"} waiting on usage.`
        : availableCount === 1
          ? `1 reset is available. Choose it to refresh your current ${providerLabel} ${hasScopedCredits ? "usage limits" : "usage windows"}.`
          : `${availableCount} resets are available. Choose one to refresh your current ${providerLabel} ${hasScopedCredits ? "usage limits" : "usage windows"}.`;

  return (
    <Dialog open={props.pendingReset !== null} onOpenChange={props.onOpenChange}>
      <DialogPopup
        className="max-h-[min(86dvh,42rem)] max-w-xl"
        showCloseButton={!props.isResetting}
      >
        <DialogHeader>
          <DialogTitle>{providerLabel} usage resets</DialogTitle>
          <DialogDescription>{dialogDescription}</DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="divide-y divide-border/60 overflow-hidden rounded-xl border bg-background/50">
            {detailedCredits.map((credit) => {
              const coversModel = doesProviderRateLimitResetCreditCoverModel(
                credit,
                targetModelName,
              );
              const canUse = canUseProviderRateLimitResetCredit(credit, nowMs) && coversModel;
              const isThisCreditResetting =
                props.isResetting && props.resettingCreditId === credit.id;
              const statusLabel = !coversModel
                ? "Other models"
                : providerRateLimitResetCreditStatusLabel(credit, nowMs);
              const urgency = providerRateLimitResetCreditExpirationUrgency(
                credit.expiresAt,
                nowMs,
              );
              const expirationDateLabel =
                credit.expiresAt === undefined
                  ? "Does not expire"
                  : `Expires ${formatProviderRateLimitResetCreditDate(credit.expiresAt)}`;
              const remainingCount = credit.remainingCount ?? 1;
              return (
                <section
                  className="flex min-w-0 items-center justify-between gap-4 px-4 py-3"
                  key={credit.id}
                >
                  <div
                    aria-hidden="true"
                    className={cn(
                      "flex size-8 shrink-0 items-center justify-center rounded-lg",
                      !canUse
                        ? "bg-muted text-muted-foreground"
                        : urgency === "critical"
                          ? "bg-destructive/10 text-destructive"
                          : urgency === "soon"
                            ? "bg-warning/12 text-warning"
                            : "bg-primary/10 text-primary",
                    )}
                  >
                    <TimerResetIcon className="size-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <h3
                        className="truncate font-medium text-sm"
                        title={credit.title ?? `Full ${providerLabel} usage reset`}
                      >
                        {credit.title ?? `Full ${providerLabel} usage reset`}
                      </h3>
                      {remainingCount > 1 ? (
                        <Badge size="sm" variant="outline" className="font-mono tabular-nums">
                          ×{remainingCount}
                        </Badge>
                      ) : null}
                      {credit.expiresAt === undefined ? null : (
                        <Badge
                          size="sm"
                          variant={
                            urgency === "expired" || urgency === "critical"
                              ? "error"
                              : urgency === "soon"
                                ? "warning"
                                : "outline"
                          }
                        >
                          <ClockIcon />
                          {urgency === "expired"
                            ? "Expired"
                            : formatProviderRateLimitResetCreditRelativeExpiration(
                                credit.expiresAt,
                                nowMs,
                              )}
                        </Badge>
                      )}
                    </div>
                    <p className="mt-0.5 text-muted-foreground text-xs">
                      {expirationDateLabel}
                      {statusLabel === "Available" ? null : ` · ${statusLabel}`}
                    </p>
                    {credit.description ? (
                      <p className="mt-0.5 text-muted-foreground text-xs">{credit.description}</p>
                    ) : null}
                  </div>
                  <Button
                    className="shrink-0"
                    type="button"
                    size="sm"
                    variant={credit.id === recommendedCreditId ? "default" : "outline"}
                    disabled={props.isResetting || !canUse}
                    onClick={() => props.onUseCredit(credit.id)}
                  >
                    {isThisCreditResetting ? (
                      <>
                        <Spinner />
                        Using reset
                      </>
                    ) : canUse ? (
                      "Use reset"
                    ) : (
                      statusLabel
                    )}
                  </Button>
                </section>
              );
            })}

            {additionalCreditCount > 0 ? (
              <section className="flex min-w-0 items-center justify-between gap-4 px-4 py-3">
                <div
                  aria-hidden="true"
                  className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
                >
                  <TimerResetIcon className="size-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <h3 className="font-medium text-sm">
                    {additionalCreditCount === 1
                      ? "1 additional reset"
                      : `${additionalCreditCount} additional resets`}
                  </h3>
                  <p className="mt-0.5 text-muted-foreground text-xs">
                    Individual expiration dates are unavailable.
                  </p>
                </div>
                <Button
                  className="shrink-0"
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={props.isResetting}
                  onClick={() => props.onUseCredit()}
                >
                  {props.isResetting && props.resettingCreditId === null ? (
                    <>
                      <Spinner />
                      Using reset
                    </>
                  ) : (
                    "Use next reset"
                  )}
                </Button>
              </section>
            ) : null}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

async function consumeProviderRateLimitResetCreditRpc(
  environmentId: EnvironmentId | null | undefined,
  input: {
    readonly instanceId: ProviderInstanceId;
    readonly idempotencyKey: string;
    readonly creditId?: string;
    readonly accountId?: string;
  },
) {
  if (
    environmentId === undefined ||
    environmentId === null ||
    isAppBackendEnvironment(environmentId)
  ) {
    return ensureLocalApi().server.consumeProviderRateLimitResetCredit(input);
  }
  const api = readEnvironmentApi(environmentId);
  if (!api?.providers) {
    throw new Error("That computer isn't connected right now.");
  }
  return api.providers.consumeRateLimitResetCredit(input);
}

export function useProviderRateLimitResetCredit(): {
  readonly pendingRateLimitResetCredit: ProviderRateLimitResetCreditRequest | null;
  readonly isConsumingRateLimitResetCredit: boolean;
  readonly requestRateLimitResetCredit: (request: ProviderRateLimitResetCreditRequest) => void;
  readonly rateLimitResetCreditDialog: ReactNode;
} {
  const [pendingRateLimitResetCredit, setPendingRateLimitResetCredit] =
    useState<PendingProviderRateLimitResetCreditRequest | null>(null);
  const [isConsumingRateLimitResetCredit, setIsConsumingRateLimitResetCredit] = useState(false);
  const [resettingRateLimitResetCreditId, setResettingRateLimitResetCreditId] = useState<
    string | null
  >(null);
  // Reuse the same idempotency key across retries of a failed/timed-out claim
  // until the outcome is known or the dialog closes.
  const idempotencyKeysRef = useRef(new Map<string, string>());

  const requestRateLimitResetCredit = useCallback(
    (request: ProviderRateLimitResetCreditRequest) => {
      idempotencyKeysRef.current.clear();
      setPendingRateLimitResetCredit({ ...request, openedAtMs: Date.now() });
    },
    [],
  );

  const handleDialogOpenChange = useCallback(
    (open: boolean) => {
      if (!open && !isConsumingRateLimitResetCredit) {
        idempotencyKeysRef.current.clear();
        setPendingRateLimitResetCredit(null);
      }
    },
    [isConsumingRateLimitResetCredit],
  );

  const consumeRateLimitResetCredit = useCallback(
    async (creditId?: string) => {
      const pendingReset = pendingRateLimitResetCredit;
      if (!pendingReset || isConsumingRateLimitResetCredit) return;

      const accountId = pendingReset.resetCredits.accountId ?? pendingReset.accountId;
      const attemptKey = `${pendingReset.openedAtMs}:${creditId ?? "__next__"}`;
      let idempotencyKey = idempotencyKeysRef.current.get(attemptKey);
      if (!idempotencyKey) {
        idempotencyKey = randomUUID();
        idempotencyKeysRef.current.set(attemptKey, idempotencyKey);
      }

      setIsConsumingRateLimitResetCredit(true);
      setResettingRateLimitResetCreditId(creditId ?? null);
      try {
        const result = await consumeProviderRateLimitResetCreditRpc(pendingReset.environmentId, {
          instanceId: pendingReset.instanceId,
          idempotencyKey,
          ...(creditId ? { creditId } : {}),
          ...(accountId ? { accountId } : {}),
        });
        idempotencyKeysRef.current.delete(attemptKey);
        toastManager.add(
          toastForProviderRateLimitResetCreditOutcome(result.outcome, pendingReset.providerLabel),
        );
        setPendingRateLimitResetCredit(null);
      } catch (error: unknown) {
        toastManager.add(
          failureNotice({
            title: "Couldn't reset usage",
            reason: unknownErrorMessage(
              error,
              `${pendingReset.providerLabel} couldn't reset usage right now.`,
            ),
          }),
        );
      } finally {
        setIsConsumingRateLimitResetCredit(false);
        setResettingRateLimitResetCreditId(null);
      }
    },
    [isConsumingRateLimitResetCredit, pendingRateLimitResetCredit],
  );

  return {
    pendingRateLimitResetCredit,
    isConsumingRateLimitResetCredit,
    requestRateLimitResetCredit,
    rateLimitResetCreditDialog: (
      <ProviderRateLimitResetCreditDialog
        pendingReset={pendingRateLimitResetCredit}
        isResetting={isConsumingRateLimitResetCredit}
        resettingCreditId={resettingRateLimitResetCreditId}
        onOpenChange={handleDialogOpenChange}
        onUseCredit={consumeRateLimitResetCredit}
      />
    ),
  };
}
