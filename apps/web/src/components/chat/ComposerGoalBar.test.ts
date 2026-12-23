import { ProviderDriverKind } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  computeLiveGoalElapsedSeconds,
  formatGoalElapsed,
  formatGoalTokensCompact,
  parseGoalTokenBudget,
  threadGoalControls,
  validateGoalObjective,
} from "./ComposerGoalBar";

describe("formatGoalTokensCompact", () => {
  it("keeps small counts verbatim and compacts thousands and millions", () => {
    expect(formatGoalTokensCompact(0)).toBe("0");
    expect(formatGoalTokensCompact(950)).toBe("950");
    expect(formatGoalTokensCompact(1_200)).toBe("1.2k");
    expect(formatGoalTokensCompact(48_500)).toBe("49k");
    expect(formatGoalTokensCompact(1_250_000)).toBe("1.3M");
    expect(formatGoalTokensCompact(12_000_000)).toBe("12M");
  });
});

describe("formatGoalElapsed", () => {
  it("scales seconds through minutes to hours", () => {
    expect(formatGoalElapsed(42)).toBe("42s");
    expect(formatGoalElapsed(90)).toBe("1m");
    expect(formatGoalElapsed(3_600)).toBe("1h 0m");
    expect(formatGoalElapsed(11_520)).toBe("3h 12m");
  });
});

describe("parseGoalTokenBudget", () => {
  it("accepts plain numbers, grouped numbers, and k/M shorthand", () => {
    expect(parseGoalTokenBudget("")).toBeNull();
    expect(parseGoalTokenBudget("   ")).toBeNull();
    expect(parseGoalTokenBudget("50000")).toBe(50_000);
    expect(parseGoalTokenBudget("50,000")).toBe(50_000);
    expect(parseGoalTokenBudget("50_000")).toBe(50_000);
    expect(parseGoalTokenBudget("50k")).toBe(50_000);
    expect(parseGoalTokenBudget("1.5M")).toBe(1_500_000);
    expect(parseGoalTokenBudget("0")).toBeUndefined();
    expect(parseGoalTokenBudget("-50k")).toBeUndefined();
    expect(parseGoalTokenBudget("abc")).toBeUndefined();
  });
});

describe("validateGoalObjective", () => {
  const claudeControls = { pause: false, tokenBudget: false, progress: "checks" as const };
  const codexControls = { pause: true, tokenBudget: true, progress: "tokens" as const };

  it("blocks reserved clear words and over-length objectives for Claude", () => {
    expect(validateGoalObjective("clear", claudeControls)).toContain("clearing the goal");
    expect(validateGoalObjective("STOP", claudeControls)).toContain("clearing the goal");
    expect(validateGoalObjective("a".repeat(4_001), claudeControls)).toContain("4,000");
    // A server that names its Claude Code's limit is taken at its word.
    const longGoals = { ...claudeControls, maxObjectiveChars: 8_000 };
    expect(validateGoalObjective("a".repeat(8_000), longGoals)).toBeNull();
    expect(validateGoalObjective("a".repeat(8_001), longGoals)).toContain("8,000");
    expect(validateGoalObjective("Get tests green", claudeControls)).toBeNull();
    expect(validateGoalObjective("clear", codexControls)).toBeNull();
  });
});

describe("computeLiveGoalElapsedSeconds", () => {
  it("advances elapsed seconds only when active and running", () => {
    const base = {
      timeUsedSeconds: 120,
      updatedAt: "2026-10-18T08:02:00.000Z",
    };
    const nowMs = Date.parse("2026-10-18T08:02:45.000Z");
    expect(computeLiveGoalElapsedSeconds({ ...base, status: "active" }, nowMs, true)).toBe(165);
    expect(computeLiveGoalElapsedSeconds({ ...base, status: "active" }, nowMs, false)).toBe(120);
    expect(computeLiveGoalElapsedSeconds({ ...base, status: "paused" }, nowMs, true)).toBe(120);
    expect(computeLiveGoalElapsedSeconds({ ...base, status: "complete" }, nowMs, true)).toBe(120);
  });
});

describe("threadGoalControls", () => {
  it("prefers server-reported goalCapabilities including explicit null", () => {
    expect(
      threadGoalControls(ProviderDriverKind.make("claudeAgent"), { goalCapabilities: null }),
    ).toBeNull();
    expect(
      threadGoalControls(ProviderDriverKind.make("codex"), {
        goalCapabilities: { pause: true, tokenBudget: true, progress: "tokens" },
      }),
    ).toEqual({ pause: true, tokenBudget: true, progress: "tokens" });
    // Falls back to driverKind for older servers that omit goalCapabilities.
    expect(threadGoalControls(ProviderDriverKind.make("codex"), {})).toEqual({
      pause: true,
      tokenBudget: true,
      progress: "tokens",
    });
  });
});
