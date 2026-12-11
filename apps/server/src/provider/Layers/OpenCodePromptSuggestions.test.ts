import type { ServerProviderAccountUsage } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isOpenCodeSuggestionUsageNearLimit,
  isOpenCodeSuggestionIncluded,
  OPENCODE_SUGGESTION_PROMPT,
  openCodeSuggestionFromGenerate,
} from "./OpenCodePromptSuggestions.ts";

describe("OpenCodePromptSuggestions", () => {
  it("instructs OpenCode not to invoke tools", () => {
    expect(OPENCODE_SUGGESTION_PROMPT).toContain("Do not use any tools.");
  });

  it("limits automatic sampling to free Zen models and confirmed Go models", () => {
    const usage: ServerProviderAccountUsage = {
      source: "grok-billing",
      checkedAt: "2026-12-09T11:59:00Z",
      limits: [{ limitId: "opencode", planType: "Go" }],
    };
    expect(isOpenCodeSuggestionIncluded("opencode-go/example", undefined, usage)).toBe(true);
    expect(isOpenCodeSuggestionIncluded("opencode-go/example", undefined, undefined)).toBe(false);
    expect(isOpenCodeSuggestionIncluded("opencode/example", "Free", undefined)).toBe(true);
    expect(isOpenCodeSuggestionIncluded("opencode/example", undefined, usage)).toBe(false);
    expect(isOpenCodeSuggestionIncluded("anthropic/example", "Free", usage)).toBe(false);
    expect(isOpenCodeSuggestionIncluded(undefined, undefined, usage)).toBe(false);
  });

  it("sanitizes generated prompt suggestions", () => {
    expect(openCodeSuggestionFromGenerate('  "Run the tests now"  ')).toBe("Run the tests now");
    expect(openCodeSuggestionFromGenerate("none")).toBeUndefined();
    expect(openCodeSuggestionFromGenerate("Line 1\nLine 2")).toBeUndefined();
    expect(openCodeSuggestionFromGenerate("")).toBeUndefined();
  });

  it("pauses when OpenCode Go rolling, weekly, or monthly windows are exhausted", () => {
    const nowMs = Date.parse("2026-12-09T12:00:00Z");
    const futureReset = Math.floor(Date.parse("2026-12-09T16:00:00Z") / 1000);
    const pastReset = Math.floor(Date.parse("2026-12-09T10:00:00Z") / 1000);

    expect(isOpenCodeSuggestionUsageNearLimit(undefined, "opencode/gpt-5", nowMs)).toBe(false);

    const rollingSpent: ServerProviderAccountUsage = {
      source: "grok-billing",
      checkedAt: "2026-12-09T11:59:00Z",
      limits: [
        {
          limitId: "opencode",
          limitName: "OpenCode Go",
          primary: {
            usedPercent: 100,
            remainingPercent: 0,
            resetsAt: futureReset,
            windowDurationMins: 300,
          },
        },
      ],
    };
    expect(isOpenCodeSuggestionUsageNearLimit(rollingSpent, "opencode/gpt-5", nowMs)).toBe(true);

    const monthlySpent: ServerProviderAccountUsage = {
      source: "grok-billing",
      checkedAt: "2026-12-09T11:59:00Z",
      limits: [
        {
          limitId: "opencode",
          limitName: "OpenCode Go",
          primary: {
            usedPercent: 40,
            remainingPercent: 60,
            resetsAt: futureReset,
            windowDurationMins: 300,
          },
          scoped: [
            {
              scopeLabel: "Monthly",
              usedPercent: 100,
              remainingPercent: 0,
              resetsAt: futureReset,
              windowDurationMins: 43_200,
            },
          ],
        },
      ],
    };
    expect(isOpenCodeSuggestionUsageNearLimit(monthlySpent, "opencode/gpt-5", nowMs)).toBe(true);

    const monthlyExpired: ServerProviderAccountUsage = {
      ...monthlySpent,
      limits: [
        {
          ...monthlySpent.limits[0]!,
          scoped: [
            {
              ...monthlySpent.limits[0]!.scoped![0]!,
              resetsAt: pastReset,
            },
          ],
        },
      ],
    };
    expect(isOpenCodeSuggestionUsageNearLimit(monthlyExpired, "opencode/gpt-5", nowMs)).toBe(false);
  });

  it("pauses on exhausted workspace-wide and matching model-scoped budgets", () => {
    const nowMs = Date.parse("2026-12-09T12:00:00Z");
    const futureReset = Math.floor(Date.parse("2026-12-10T00:00:00Z") / 1000);
    const pastReset = Math.floor(Date.parse("2026-12-09T00:00:00Z") / 1000);

    const workspaceBudgetSpent: ServerProviderAccountUsage = {
      source: "grok-billing",
      checkedAt: "2026-12-09T11:59:00Z",
      limits: [
        {
          limitId: "opencode",
          limitName: "OpenCode",
          individualLimit: {
            limit: "$50.00",
            used: "$50.00",
            remainingPercent: 0,
            resetsAt: futureReset,
          },
        },
      ],
    };
    expect(isOpenCodeSuggestionUsageNearLimit(workspaceBudgetSpent, "Claude Sonnet 4", nowMs)).toBe(
      true,
    );
    expect(
      isOpenCodeSuggestionUsageNearLimit(
        {
          ...workspaceBudgetSpent,
          limits: [
            {
              ...workspaceBudgetSpent.limits[0]!,
              individualLimit: {
                ...workspaceBudgetSpent.limits[0]!.individualLimit!,
                resetsAt: pastReset,
              },
            },
          ],
        },
        "Claude Sonnet 4",
        nowMs,
      ),
    ).toBe(false);

    const modelBudgetSpent: ServerProviderAccountUsage = {
      source: "grok-billing",
      checkedAt: "2026-12-09T11:59:00Z",
      limits: [
        {
          limitId: "opencode",
          limitName: "OpenCode",
          scoped: [
            {
              scopeLabel: "Claude Sonnet 4",
              scopeModels: ["Claude Sonnet 4"],
              usedPercent: 100,
              remainingPercent: 0,
              resetsAt: futureReset,
              windowDurationMins: 43_200,
            },
          ],
        },
      ],
    };
    expect(isOpenCodeSuggestionUsageNearLimit(modelBudgetSpent, "Claude Sonnet 4", nowMs)).toBe(
      true,
    );
    expect(isOpenCodeSuggestionUsageNearLimit(modelBudgetSpent, "GPT-5", nowMs)).toBe(false);
    // Unknown model fails safe when a model-scoped budget is spent.
    expect(isOpenCodeSuggestionUsageNearLimit(modelBudgetSpent, undefined, nowMs)).toBe(true);
  });
});
