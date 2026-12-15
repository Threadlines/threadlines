/**
 * Codex's suggestion of the user's next message (the gray text in the
 * composer, taken with Tab), made by Threadlines since Codex makes none of its
 * own: after a turn the user started, one `thread/sample` answer from a hidden
 * copy of the thread (CodexSessionRuntime.sampleThread) reusing its cached
 * context. Shared prompt, sanitizer, and effort selection live in
 * `provider/promptSuggestions.ts`.
 *
 * @module provider/Layers/CodexPromptSuggestions
 */
import type { ServerProviderAuth, ServerProviderAccountUsage } from "@threadlines/contracts";
import {
  PROMPT_SUGGESTION_INSTRUCTIONS,
  PROMPT_SUGGESTION_USAGE_CEILING_PERCENT,
  inspectPromptSuggestion,
  modelReasoningEfforts,
  sanitizePromptSuggestion,
  selectSuggestionEffort,
} from "../promptSuggestions.ts";

/** What the hidden copy is asked. */
export const CODEX_SUGGESTION_PROMPT = PROMPT_SUGGESTION_INSTRUCTIONS;

/** No suggestions once a plan-wide usage window is spent (100% used). */
export const CODEX_SUGGESTION_USAGE_CEILING_PERCENT = PROMPT_SUGGESTION_USAGE_CEILING_PERCENT;

export const codexSuggestionFromSample = sanitizePromptSuggestion;
export const inspectCodexSuggestionFromSample = inspectPromptSuggestion;
export const codexSuggestionEffort = selectSuggestionEffort;
export { modelReasoningEfforts };

// Usage-based workspaces also sign in with ChatGPT. Only assume included
// usage for a known personal plan, even when the login itself is direct.
const INCLUDED_CODEX_PLANS = new Set(["free", "go", "plus", "pro", "prolite", "promax"]);
export function isCodexSubscription(
  auth: ServerProviderAuth,
  usage: ServerProviderAccountUsage | undefined,
): boolean {
  if (auth.status !== "authenticated" || auth.type !== "chatgpt" || auth.modelProvider || !usage)
    return false;
  const primary = usage.primaryLimitId
    ? usage.limits.find((limit) => limit.limitId === usage.primaryLimitId)
    : usage.limits[0];
  return primary?.planType !== undefined && INCLUDED_CODEX_PLANS.has(primary.planType);
}
