import "../../index.css";

import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import type { ContextWindowSnapshot } from "../../lib/contextWindow";
import type { ProviderAccountUsagePresentation } from "../../lib/providerUsage";
import { ContextWindowMeter } from "./ContextWindowMeter";

const TEST_CONTEXT_WINDOW: ContextWindowSnapshot = {
  usedTokens: 50_000,
  totalProcessedTokens: 80_000,
  maxTokens: 200_000,
  remainingTokens: 150_000,
  usedPercentage: 25,
  remainingPercentage: 75,
  inputTokens: null,
  cachedInputTokens: null,
  outputTokens: null,
  reasoningOutputTokens: null,
  lastUsedTokens: null,
  lastInputTokens: null,
  lastCachedInputTokens: null,
  lastOutputTokens: null,
  lastReasoningOutputTokens: null,
  toolUses: null,
  durationMs: null,
  compactsAutomatically: false,
  contextCategories: null,
  threadUsage: null,
  updatedAt: "2026-06-19T12:00:00.000Z",
};

function contextSegmentNames(): ReadonlyArray<string> {
  return Array.from(document.querySelectorAll("[data-context-segment]")).map(
    (segment) => segment.getAttribute("data-context-segment") ?? "",
  );
}

const TEST_ACCOUNT_USAGE: ProviderAccountUsagePresentation = {
  label: "Codex usage",
  reachedLimit: false,
  resetCredits: {
    availableCount: 2,
    label: "2 resets available",
    shortLabel: "2 available",
    detail: "next expires in 22h",
    expirationUrgency: "critical",
  },
  windows: [
    {
      key: "primary",
      label: "5h",
      detail: "2% used - resets in 4h 32m",
      usedPercent: 2,
      remainingPercent: 98,
      reachedLimit: false,
      warning: false,
    },
    {
      key: "secondary",
      label: "Weekly",
      detail: "36% used - resets in 6d",
      usedPercent: 36,
      remainingPercent: 64,
      reachedLimit: false,
      warning: false,
    },
  ],
  tokenUsage: {
    label: "Token history",
    checkedAt: "2026-06-18T00:00:00.000Z",
    scope: "account",
    completeLifetimeHistory: false,
    summary: [{ key: "lifetimeTokens", label: "Lifetime tokens", value: "6.35B" }],
    buckets: [
      {
        startDate: "2026-06-18",
        label: "Jun 18",
        tokens: 279_500_000,
        tokenLabel: "279.5m",
        intensityPercent: 100,
      },
    ],
  },
};

describe("ContextWindowMeter", () => {
  it("keeps the composer usage popout compact and dismissible", async () => {
    const screen = await render(
      <div>
        <button type="button" style={{ position: "fixed", bottom: 8, left: 8, zIndex: 1000 }}>
          Outside target
        </button>
        <ContextWindowMeter usage={TEST_CONTEXT_WINDOW} accountUsage={TEST_ACCOUNT_USAGE} />
      </div>,
    );

    try {
      await page.getByRole("button", { name: /Context window/ }).click();

      await expect.element(page.getByText("Codex usage")).toBeVisible();
      await expect.element(page.getByText(/2 available/)).toBeVisible();
      await expect.element(page.getByText(/next expires in 22h/)).toBeVisible();
      await expect.element(page.getByText("Token history")).not.toBeInTheDocument();
      await expect.element(page.getByText(/Lifetime tokens/)).not.toBeInTheDocument();

      await page.getByRole("button", { name: "Outside target" }).click();

      await expect.element(page.getByText("Codex usage")).not.toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it("leaves out a usage section that would only hold a token calendar", async () => {
    const { tokenUsage } = TEST_ACCOUNT_USAGE;
    const screen = await render(
      <ContextWindowMeter
        usage={TEST_CONTEXT_WINDOW}
        accountUsage={{
          label: "Claude usage",
          reachedLimit: false,
          windows: [],
          ...(tokenUsage ? { tokenUsage } : {}),
        }}
      />,
    );

    try {
      await page.getByRole("button", { name: /Context window/ }).click();
      await expect.element(page.getByText(/context used/)).toBeVisible();
      await expect.element(page.getByText("Claude usage")).not.toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it("marks the pace on a usage bar and opens the Usage page from its row", async () => {
    const openUsage = vi.fn();
    const screen = await render(
      <ContextWindowMeter
        usage={TEST_CONTEXT_WINDOW}
        accountUsage={{
          ...TEST_ACCOUNT_USAGE,
          windows: TEST_ACCOUNT_USAGE.windows.map((window) =>
            window.key === "secondary"
              ? { ...window, elapsedPercent: 14.3, paceDetail: "14% of the week has passed" }
              : window,
          ),
        }}
        onOpenUsage={openUsage}
      />,
    );

    try {
      await page.getByRole("button", { name: /Context window/ }).click();
      const paceMarks = document.querySelectorAll<HTMLElement>("[data-usage-pace-mark]");
      // Only the window that knows its length gets a mark.
      expect(paceMarks).toHaveLength(1);
      expect(paceMarks[0]?.style.left).toBe("14.3%");

      // Hovering the mark says what it measures.
      await userEvent.hover(paceMarks[0]!);
      await expect.element(page.getByText("14% of the week has passed")).toBeVisible();

      await page
        .getByRole("button", { name: /Weekly 36% used, 14% of the week has passed/ })
        .click();
      expect(openUsage).toHaveBeenCalledTimes(1);
      // The row closes the popover. Checked on the meter's own state: the popup
      // leaves the page only after its fade-out, which needs frames a busy CI
      // tab may not draw for many seconds.
      await expect
        .element(page.getByRole("button", { name: /Context window/ }))
        .toHaveAttribute("aria-expanded", "false");
    } finally {
      await screen.unmount();
    }
  });

  it("offers Sign in from the usage popout only when the provider is signed out", async () => {
    const signIn = vi.fn();
    const meter = (notice: NonNullable<ProviderAccountUsagePresentation["notice"]>) => (
      <ContextWindowMeter
        usage={TEST_CONTEXT_WINDOW}
        accountUsage={{ label: "Claude usage", reachedLimit: false, windows: [], notice }}
        accountUsageSignIn={
          <button type="button" onClick={signIn}>
            Sign in
          </button>
        }
      />
    );
    const screen = await render(
      meter({ signIn: true, text: "Claude is signed out. Sign in to see usage." }),
    );

    try {
      await page.getByRole("button", { name: /Context window/ }).click();
      await expect.element(page.getByText("Claude usage")).toBeVisible();
      await expect
        .element(page.getByText("Claude is signed out. Sign in to see usage."))
        .toBeVisible();
      // Nothing to draw: an empty meter would read as "0% used".
      expect(document.querySelectorAll('[role="meter"]')).toHaveLength(0);
      await page.getByRole("button", { name: "Sign in" }).click();
      expect(signIn).toHaveBeenCalledTimes(1);

      // A check that failed for another reason fixes itself: no sign-in offered.
      await screen.rerender(
        meter({ signIn: false, text: "Couldn't check usage just now. Trying again soon." }),
      );
      await expect.element(page.getByText(/Trying again soon/)).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it("breaks the context window down by category behind a collapsed toggle", async () => {
    const screen = await render(
      <ContextWindowMeter
        usage={{
          ...TEST_CONTEXT_WINDOW,
          inputTokens: 1_300_000,
          cachedInputTokens: 1_200_000,
          // Listed smallest-first to prove the display sorts largest-first.
          contextCategories: [
            { name: "System tools", tokens: 20_000 },
            { name: "Messages", tokens: 30_000 },
          ],
        }}
      />,
    );

    try {
      await page.getByRole("button", { name: /Context window/ }).click();

      await expect.element(page.getByText(/1.2m of 1.3m input tokens/)).toBeVisible();
      expect(contextSegmentNames()).toEqual(["Messages", "System tools"]);
      // Colors follow the category name, not its position in the provider's list.
      expect(
        document
          .querySelector('[data-context-segment="Messages"]')
          ?.classList.contains("bg-primary"),
      ).toBe(true);

      const breakdownToggle = page.getByRole("button", { name: "Show context breakdown" });
      await expect.element(page.getByText("System tools")).not.toBeInTheDocument();

      await breakdownToggle.click();

      await expect.element(page.getByText("Messages")).toBeVisible();
      await expect.element(page.getByText("System tools")).toBeVisible();
      await expect.element(page.getByText("Free space")).toBeVisible();

      await breakdownToggle.click();
      await expect.element(page.getByText("Free space")).not.toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it("shows a single used segment when the provider reports no categories", async () => {
    const screen = await render(
      <ContextWindowMeter
        usage={{
          ...TEST_CONTEXT_WINDOW,
          inputTokens: 11_833,
          cachedInputTokens: 3456,
        }}
      />,
    );

    try {
      await page.getByRole("button", { name: /Context window/ }).click();

      expect(contextSegmentNames()).toEqual(["Used"]);
      await expect
        .element(page.getByRole("button", { name: "Show context breakdown" }))
        .not.toBeInTheDocument();
      await expect.element(page.getByText(/29.2% ⋅ 3.4k of 11.8k input tokens/)).toBeVisible();
    } finally {
      await screen.unmount();
    }
  });

  it("keeps manual compaction enabled at low context usage", async () => {
    const onCompactContext = vi.fn();
    const usedPercentage = (44_272 / 258_400) * 100;
    const screen = await render(
      <ContextWindowMeter
        usage={{
          ...TEST_CONTEXT_WINDOW,
          usedTokens: 44_272,
          maxTokens: 258_400,
          remainingTokens: 214_128,
          usedPercentage,
          remainingPercentage: 100 - usedPercentage,
          compactsAutomatically: true,
        }}
        onCompactContext={onCompactContext}
        contextCompactDisabled={false}
      />,
    );

    try {
      await page.getByRole("button", { name: /Context window/ }).click();

      const compactButton = page.getByRole("button", { name: "Compact now" });
      await expect.element(compactButton).toBeVisible();
      await expect.element(compactButton).not.toBeDisabled();

      await compactButton.click();
      expect(onCompactContext).toHaveBeenCalledTimes(1);
    } finally {
      await screen.unmount();
    }
  });

  it("shows Codex per-thread usage estimates behind a collapsed toggle and omits bars on unlimited caps", async () => {
    const screen = await render(
      <ContextWindowMeter
        usage={{
          ...TEST_CONTEXT_WINDOW,
          threadUsage: {
            estimatedUsageCreditsMicros: 2_500_000,
            estimatedUsageUsdMicros: 45_000,
            groups: [
              {
                model: "gpt-6.2-sol",
                reasoningEffort: "high",
                estimatedUsageCreditsMicros: 2_000_000,
                totalTokens: 60_000,
              },
              {
                model: "gpt-6.1-sol",
                reasoningEffort: "medium",
                estimatedUsageCreditsMicros: 500_000,
                totalTokens: 20_000,
              },
            ],
          },
        }}
        accountUsage={{
          label: "Codex usage",
          reachedLimit: false,
          spendControl: {
            label: "Monthly",
            detail: "$12.50 used - no cap - resets in 12d",
            usedPercent: 0,
            remainingPercent: 100,
            reachedLimit: false,
            warning: false,
            unlimited: true,
          },
          windows: [
            {
              key: "primary",
              label: "5h",
              detail: "24% used - resets in 3h",
              usedPercent: 24,
              remainingPercent: 76,
              reachedLimit: false,
              warning: false,
            },
          ],
          extraUsage: {
            label: "Extra usage",
            detail: "$18.50 used - no cap",
            usedPercent: 0,
            remainingPercent: 100,
            reachedLimit: false,
            warning: false,
            unlimited: true,
          },
        }}
      />,
    );

    try {
      await page.getByRole("button", { name: /Context window/ }).click();

      await expect.element(page.getByText("Thread usage")).toBeVisible();
      await expect.element(page.getByText("2.5 credits ⋅ ~$0.045")).toBeVisible();
      await expect.element(page.getByText("gpt-6.2-sol (high)")).not.toBeInTheDocument();

      // Unlimited monthly + extra usage rows render without a percentage progress bar; only 5h gets a meter.
      await expect.element(page.getByText("$12.50 used - no cap - resets in 12d")).toBeVisible();
      await expect.element(page.getByText("$18.50 used - no cap")).toBeVisible();
      expect(page.getByRole("meter").elements()).toHaveLength(1);

      await page.getByRole("button", { name: "Show thread usage breakdown" }).click();
      await expect.element(page.getByText("gpt-6.2-sol (high)")).toBeVisible();
      await expect.element(page.getByText("gpt-6.1-sol (medium)")).toBeVisible();
    } finally {
      await screen.unmount();
    }
  });
});
