import { ProviderInstanceId, TurnId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  MANAGED_GOAL_CANCELLED_MARKER,
  MANAGED_GOAL_COMPLETE_MARKER,
  MANAGED_GOAL_MAX_ROUNDS,
  type ManagedGoalState,
  appendManagedGoalReplyTail,
  evaluateManagedGoalTurn,
  formatManagedGoalContinuePrompt,
  formatManagedGoalElapsed,
  formatManagedGoalStartPrompt,
  withoutTrailingGoalMarker,
} from "./ManagedThreadGoals.ts";

const makeState = (overrides: Partial<ManagedGoalState> = {}): ManagedGoalState => ({
  revision: 1,
  providerInstanceId: ProviderInstanceId.make("opencode"),
  supportsTokenBudget: true,
  snapshot: {
    objective: "Make the test suite pass",
    status: "active",
    tokenBudget: 100_000,
    tokensUsed: 10_000,
    timeUsedSeconds: 30,
    checks: 1,
    createdAt: "2026-10-18T00:00:00.000Z",
    updatedAt: "2026-10-18T00:00:30.000Z",
  },
  roundsSinceResume: 1,
  activeSinceMs: 1_000_000,
  boundTurnId: TurnId.make("turn-1"),
  awaitingTurnStart: false,
  pendingPromptKind: null,
  replyTail: "",
  turnLastTokensSum: 5_000,
  turnPeakUsedTokens: 0,
  baselineContextTokens: null,
  ...overrides,
});

describe("ManagedThreadGoals", () => {
  it("formats start and continuation prompts with objective, budget, context, and markers", () => {
    const start = formatManagedGoalStartPrompt({
      objective: "Refactor auth",
      tokenBudget: 50_000,
      context: "Lead role context",
    });
    expect(start).toContain("Lead role context");
    expect(start).toContain("Goal: Refactor auth");
    expect(start).toContain("50,000 tokens");
    expect(start).toContain(MANAGED_GOAL_COMPLETE_MARKER);
    expect(start).toContain(MANAGED_GOAL_CANCELLED_MARKER);
    expect(start).toContain("Keep working until the goal is complete or you are blocked");
    expect(start).not.toContain("summarize your progress briefly and stop");
    expect(start).toContain("broken environment");

    const cont = formatManagedGoalContinuePrompt({
      objective: "Refactor auth",
      round: 2,
      maxRounds: MANAGED_GOAL_MAX_ROUNDS,
      tokensUsed: 12_000,
      tokenBudget: 50_000,
      timeUsedSeconds: 245,
    });
    expect(cont).toContain("round 2 of 25, 4m elapsed, 38,000 of 50,000 tokens remaining");
    expect(cont).toContain("Refactor auth");
    expect(cont).toContain("broken environment");
    const subSecondCont = formatManagedGoalContinuePrompt({
      objective: "Refactor auth",
      round: 2,
      maxRounds: MANAGED_GOAL_MAX_ROUNDS,
      tokensUsed: 1_000,
      tokenBudget: null,
      timeUsedSeconds: 0,
    });
    expect(subSecondCont).toContain("round 2 of 25, 0s elapsed");
    expect(formatManagedGoalElapsed(45)).toBe("45s");
    expect(formatManagedGoalElapsed(245)).toBe("4m");
    expect(formatManagedGoalElapsed(4_320)).toBe("1h 12m");
    expect(formatManagedGoalElapsed(3_600)).toBe("1h");
  });

  it("evaluates completion, cancellation, blocked, budget, max-rounds, stop, and failure outcomes", () => {
    const nowMs = 1_045_000;
    const nowIso = "2026-10-18T00:01:15.000Z";

    expect(
      evaluateManagedGoalTurn({
        state: makeState({ replyTail: `All green.\n${MANAGED_GOAL_COMPLETE_MARKER}` }),
        turnState: "completed",
        nowMs,
        nowIso,
      }),
    ).toMatchObject({
      kind: "complete",
      snapshot: { status: "complete", tokensUsed: 15_000, timeUsedSeconds: 75, checks: 2 },
    });

    expect(
      evaluateManagedGoalTurn({
        state: makeState({ replyTail: `Cancelled.\n${MANAGED_GOAL_CANCELLED_MARKER}` }),
        turnState: "completed",
        nowMs,
        nowIso,
      }),
    ).toEqual({ kind: "clear" });

    expect(
      evaluateManagedGoalTurn({
        state: makeState({ replyTail: "Need API key.\n<!-- GOAL_BLOCKED: Missing Stripe key -->" }),
        turnState: "completed",
        nowMs,
        nowIso,
      }),
    ).toMatchObject({
      kind: "block",
      snapshot: { status: "blocked", lastCheck: "Missing Stripe key" },
    });

    expect(
      evaluateManagedGoalTurn({
        state: makeState({ turnLastTokensSum: 95_000 }),
        turnState: "completed",
        nowMs,
        nowIso,
      }),
    ).toMatchObject({
      kind: "budgetLimited",
      snapshot: { status: "budgetLimited", tokensUsed: 105_000 },
    });

    expect(
      evaluateManagedGoalTurn({
        state: makeState({ roundsSinceResume: MANAGED_GOAL_MAX_ROUNDS - 1 }),
        turnState: "completed",
        nowMs,
        nowIso,
      }),
    ).toMatchObject({
      kind: "pause",
      snapshot: {
        status: "paused",
        lastCheck: `Paused after ${MANAGED_GOAL_MAX_ROUNDS} rounds, resume to continue`,
      },
    });

    expect(
      evaluateManagedGoalTurn({
        state: makeState(),
        turnState: "interrupted",
        nowMs,
        nowIso,
      }),
    ).toMatchObject({
      kind: "pause",
      snapshot: { status: "paused", lastCheck: "Paused when stopped", checks: 1 },
    });

    expect(
      evaluateManagedGoalTurn({
        state: makeState(),
        turnState: "failed",
        errorMessage: "Rate limited",
        usageLimit: { resetAt: "2026-10-18T02:00:00.000Z" },
        nowMs,
        nowIso,
      }),
    ).toMatchObject({
      kind: "pause",
      snapshot: { status: "usageLimited", lastCheck: "Rate limited" },
    });

    expect(
      evaluateManagedGoalTurn({
        state: makeState({
          replyTail: `Mentioning ${MANAGED_GOAL_CANCELLED_MARKER} or ${MANAGED_GOAL_COMPLETE_MARKER} inline does not end work.\nStill working on unit tests.`,
        }),
        turnState: "completed",
        nowMs,
        nowIso,
      }),
    ).toMatchObject({
      kind: "continue",
      snapshot: { status: "active", checks: 2, tokensUsed: 15_000 },
    });
  });

  it("tracks positive context-fill deltas without double-counting pre-goal history and bounds reply tails", () => {
    const first = evaluateManagedGoalTurn({
      state: makeState({
        supportsTokenBudget: false,
        snapshot: {
          objective: "Polish UI",
          status: "active",
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          checks: 0,
          createdAt: "2026-10-18T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
        },
        roundsSinceResume: 0,
        turnLastTokensSum: 0,
        turnPeakUsedTokens: 12_000,
        baselineContextTokens: 10_000,
      }),
      turnState: "completed",
      nowMs: 1_010_000,
      nowIso: "2026-10-18T00:00:10.000Z",
    });
    expect(first).toMatchObject({
      kind: "continue",
      snapshot: { tokensUsed: 2_000 },
      nextBaselineContextTokens: 12_000,
    });

    const tail = appendManagedGoalReplyTail("x".repeat(9_000), MANAGED_GOAL_COMPLETE_MARKER);
    expect(tail.length).toBeLessThanOrEqual(8_192);
    expect(tail).toContain(MANAGED_GOAL_COMPLETE_MARKER);
  });

  it("leaves the marker that ends a reply out of its text, and only that one", () => {
    for (const marker of [
      MANAGED_GOAL_COMPLETE_MARKER,
      MANAGED_GOAL_CANCELLED_MARKER,
      "<!-- GOAL_BLOCKED: need a <key> -->",
      "<!-- GOAL_BLOCKED -->",
    ]) {
      expect(withoutTrailingGoalMarker(`All green.\n\n${marker}\n`)).toBe("All green.");
      expect(withoutTrailingGoalMarker(`All green. ${marker}`)).toBe("All green.");
      expect(withoutTrailingGoalMarker(marker)).toBe("");
      for (const text of [
        `Ends with \`${marker}\``,
        `${marker}\nStill working.`,
        "```\n" + marker + "\n```",
      ]) {
        expect(withoutTrailingGoalMarker(text)).toBe(text);
      }
    }
    expect(withoutTrailingGoalMarker("Kept. <!-- a note -->\n")).toBe("Kept. <!-- a note -->\n");
  });
});
