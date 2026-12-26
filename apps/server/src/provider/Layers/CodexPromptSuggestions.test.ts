import { describe, expect, it } from "vite-plus/test";

import { isCodexSubscription } from "./CodexPromptSuggestions.ts";

describe("isCodexSubscription", () => {
  it("requires a known personal plan and a direct ChatGPT login for automatic sampling", () => {
    const auth = { status: "authenticated", type: "chatgpt" } as const;
    const usage = (planType: string) => ({
      source: "codex-rate-limits" as const,
      checkedAt: "2026-12-09T11:59:00Z",
      primaryLimitId: "codex",
      limits: [{ limitId: "codex", planType }],
    });
    expect(isCodexSubscription(auth, usage("pro"))).toBe(true);
    expect(isCodexSubscription(auth, undefined)).toBe(false);
    for (const plan of [
      "self_serve_business_usage_based",
      "enterprise_cbp_usage_based",
      "unknown",
    ]) {
      expect(isCodexSubscription(auth, usage(plan))).toBe(false);
    }
    expect(isCodexSubscription({ ...auth, type: "apiKey" }, usage("pro"))).toBe(false);
    expect(isCodexSubscription({ status: "unknown" }, usage("pro"))).toBe(false);
    expect(
      isCodexSubscription(
        { ...auth, modelProvider: { id: "other", name: "Gateway" } },
        usage("pro"),
      ),
    ).toBe(false);
  });
});
