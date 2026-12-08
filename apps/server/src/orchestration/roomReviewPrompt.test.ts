import { describe, expect, it } from "vite-plus/test";

import { buildIndependentReviewPrompt } from "./roomReviewPrompt.ts";

const sampleBasis = {
  basis: {
    kind: "uncommitted" as const,
    files: 2,
    truncated: false,
    capturedAt: "2026-12-08T17:00:00.000Z",
  },
  diff: "diff --git a/foo.ts b/foo.ts\n+export const x = 1;",
};

describe("buildIndependentReviewPrompt", () => {
  it("names the wait window and audience for blocking reviews without overstating minutes", () => {
    const prompt = buildIndependentReviewPrompt("Check edge cases.", sampleBasis, {
      callerWait: { kind: "waiting", remainingSeconds: 1_490 },
    });
    expect(prompt).toContain("waits up to 24 minutes for your review before moving on");
    expect(prompt).toContain("your reply goes to that agent and the room");
    expect(prompt).toContain("The request:\nCheck edge cases.");
  });

  it("formats short provider deadlines in seconds", () => {
    const prompt = buildIndependentReviewPrompt("Check edge cases.", sampleBasis, {
      callerWait: { kind: "waiting", remainingSeconds: 48 },
    });
    expect(prompt).toContain("waits up to 48 seconds for your review before moving on");
  });

  it("describes async delivery without a blocking deadline for invites or detached reviews", () => {
    const prompt = buildIndependentReviewPrompt("Check edge cases.", sampleBasis, {
      callerWait: { kind: "async" },
    });
    expect(prompt).toContain("arrives as a message to the asking agent when you finish");
    expect(prompt).not.toContain("waits up to");
  });

  it("keeps the base preamble clean when no callerWait is supplied", () => {
    const prompt = buildIndependentReviewPrompt("Check edge cases.", undefined);
    expect(prompt).toContain("No changes were captured for this review");
    expect(prompt).not.toContain("waits up to");
    expect(prompt).not.toContain("arrives as a message");
  });
});
