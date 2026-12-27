/**
 * OpenCode's suggestion of the user's next message (the gray text in the
 * composer, taken with Tab), made by Threadlines via OpenCode's
 * `session.generate` endpoint: one tool-free completion over the live
 * session's cached prompt prefix without mutating conversation history.
 *
 * @module provider/Layers/OpenCodePromptSuggestions
 */
import type { ServerProviderAccountUsage } from "@threadlines/contracts";
import {
  isAccountUsageNearLimit,
  isModelUsageNearLimit,
  usageResetTimeMs,
} from "@threadlines/shared/usageLimits";

import { isFreeOpenCodeModel } from "../opencode/OpenCodeClient.ts";
import {
  PROMPT_SUGGESTION_INSTRUCTIONS,
  PROMPT_SUGGESTION_USAGE_CEILING_PERCENT,
  sanitizePromptSuggestion,
} from "../promptSuggestions.ts";

/**
 * What `session.generate` is asked. OpenCode passes the session's tool
 * definitions to preserve prompt-cache reuse, so explicitly tell the model not
 * to invoke tools.
 */
export const OPENCODE_SUGGESTION_PROMPT = `${PROMPT_SUGGESTION_INSTRUCTIONS}

Do not use any tools.`;

/** Wall-clock limit for one background `session.generate` suggestion request. */
export const OPENCODE_SUGGESTION_TIMEOUT_MS = 15_000;

/** No suggestions once a relevant OpenCode Go or budget limit is spent (100% used). */
export const OPENCODE_SUGGESTION_USAGE_CEILING_PERCENT = PROMPT_SUGGESTION_USAGE_CEILING_PERCENT;

export const openCodeSuggestionFromGenerate = sanitizePromptSuggestion;

/**
 * Whether OpenCode's usage reading says the account or `modelName`'s budget is
 * at or above `percent` (default 100%). Covers OpenCode Go rolling/weekly
 * windows (`primary`/`secondary`), Go monthly (`scoped` without `scopeModels`),
 * workspace-wide spend budgets (`individualLimit`), and matching per-model
 * budgets (`scoped` with `scopeModels`).
 */
export function isOpenCodeSuggestionUsageNearLimit(
  accountUsage: ServerProviderAccountUsage | undefined,
  modelName: string | undefined,
  nowMs: number,
  percent: number = OPENCODE_SUGGESTION_USAGE_CEILING_PERCENT,
): boolean {
  if (modelName !== undefined) {
    if (isModelUsageNearLimit(accountUsage, modelName, nowMs, percent)) return true;
  } else if (isAccountUsageNearLimit(accountUsage, nowMs, percent)) {
    return true;
  }
  if (accountUsage === undefined) return false;
  for (const limit of accountUsage.limits) {
    const spend = limit.individualLimit;
    if (spend !== undefined && spend.remainingPercent <= 100 - percent) {
      const resetsAtMs = usageResetTimeMs(spend.resetsAt);
      if (resetsAtMs === undefined || resetsAtMs > nowMs) return true;
    }
    for (const window of limit.scoped ?? []) {
      if (window.usedPercent < percent && window.remainingPercent > 100 - percent) continue;
      const resetsAtMs = usageResetTimeMs(window.resetsAt);
      if (resetsAtMs !== undefined && resetsAtMs <= nowMs) continue;
      if (
        modelName === undefined ||
        window.scopeModels === undefined ||
        window.scopeModels.length === 0
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Go limits on an account do not cover requests routed to other providers. */
export function isOpenCodeSuggestionIncluded(
  slug: string | undefined,
  promoLabel: string | undefined,
  usage: ServerProviderAccountUsage | undefined,
): boolean {
  if (isFreeOpenCodeModel({ slug, promoLabel })) return true;
  return (
    slug?.startsWith("opencode-go/") === true &&
    usage?.limits.some((limit) => limit.limitId === "opencode" && limit.planType === "Go") === true
  );
}
