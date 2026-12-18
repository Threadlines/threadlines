import "../../index.css";

import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import type { ContextWindowSnapshot } from "../../lib/contextWindow";
import {
  type ProviderAccountUsagePresentation,
  type ProviderAccountUsageWindowPresentation,
  usageMeterColor,
} from "../../lib/providerUsage";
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

describe("ContextWindowMeter usage rings", () => {
  const usageWindow = (
    key: string,
    label: string,
    usedPercent: number,
    extra: Partial<ProviderAccountUsageWindowPresentation> = {},
  ): ProviderAccountUsageWindowPresentation => ({
    key,
    label,
    detail: usedPercent >= 100 ? "limit reached" : `${usedPercent}% used`,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    reachedLimit: usedPercent >= 100,
    warning: usedPercent >= 75,
    ...extra,
  });
  const modelCap = (key: string, name: string, usedPercent: number) =>
    usageWindow(key, `${name} (weekly)`, usedPercent, {
      shortLabel: name,
      windowDurationMins: 10_080,
      scope: { name, period: "Weekly", resetDetail: "resets in 3d" },
    });
  const claudeMax = (fiveHour: number, weekly: number, opus: number, sonnet: number) => ({
    label: "Claude usage",
    reachedLimit: false,
    windows: [
      usageWindow("primary", "5h", fiveHour, { windowDurationMins: 300 }),
      usageWindow("secondary", "Weekly", weekly, { windowDurationMins: 10_080 }),
      modelCap("scoped-0", "Opus", opus),
      modelCap("scoped-1", "Sonnet", sonnet),
    ],
  });
  const OPUS = ["Claude Opus 5.5", "Opus 5.5", "claude-opus-5-5"];
  const meterButton = () =>
    document.querySelector<HTMLButtonElement>('button[aria-label^="Context window"]');
  const ringKeys = () =>
    Array.from(document.querySelectorAll("[data-usage-ring]")).map((ring) =>
      ring.getAttribute("data-usage-ring"),
    );
  const ringFill = (key: string) =>
    document.querySelector(`[data-usage-ring="${key}"] [data-usage-ring-fill]`);
  const ringRadii = () =>
    Array.from(document.querySelectorAll("[data-usage-ring] > circle:first-child")).map((circle) =>
      Number(circle.getAttribute("r")),
    );

  it("draws one ring per limit for the model, longest window outside, in place of the number", async () => {
    const screen = await render(
      <ContextWindowMeter
        usage={TEST_CONTEXT_WINDOW}
        accountUsage={claudeMax(62, 34, 40, 20)}
        modelNames={OPUS}
        modelLabel="Opus 5.5"
      />,
    );
    try {
      await vi.waitFor(() => expect(ringKeys()).toEqual(["secondary", "primary", "scoped-0"]));
      expect(ringRadii()).toEqual([10.8, 7.55, 4.3]);
      expect(
        document
          .querySelector("[data-usage-ring] > circle:first-child")
          ?.getAttribute("stroke-width"),
      ).toBe("2.1");
      // The rings replace the context number.
      expect(meterButton()?.textContent).toBe("");
      expect(meterButton()?.getAttribute("aria-label")).toBe(
        "Context window 25% used, Weekly 34% used, 5h 62% used, Opus (weekly) 40% used",
      );
      expect(ringFill("secondary")?.getAttribute("stroke")).toBe("var(--color-primary)");
    } finally {
      await screen.unmount();
    }
  });

  it("uses the one- and two-ring sizes and leaves an empty limit as a bare track", async () => {
    const screen = await render(
      <ContextWindowMeter
        usage={TEST_CONTEXT_WINDOW}
        accountUsage={{
          label: "Codex usage",
          reachedLimit: false,
          windows: [usageWindow("primary", "5h", 0, { windowDurationMins: 300 })],
        }}
      />,
    );
    try {
      await vi.waitFor(() => expect(ringRadii()).toEqual([9.75]));
      // A round cap on a zero-length arc would draw a stray dot.
      expect(ringFill("primary")).toBeNull();

      await screen.rerender(
        <ContextWindowMeter
          usage={TEST_CONTEXT_WINDOW}
          accountUsage={{
            label: "Codex usage",
            reachedLimit: false,
            windows: [
              usageWindow("primary", "5h", 30, { windowDurationMins: 300 }),
              usageWindow("secondary", "Weekly", 17, { windowDurationMins: 10_080 }),
            ],
          }}
        />,
      );
      await vi.waitFor(() => expect(ringRadii()).toEqual([10.25, 6.25]));
      expect(ringKeys()).toEqual(["secondary", "primary"]);
    } finally {
      await screen.unmount();
    }
  });

  it("turns only the ring near its limit amber, then red", async () => {
    const meter = (fiveHour: number) => (
      <ContextWindowMeter
        usage={TEST_CONTEXT_WINDOW}
        accountUsage={claudeMax(fiveHour, 34, 40, 20)}
        modelNames={OPUS}
      />
    );
    const screen = await render(meter(75));
    try {
      await vi.waitFor(() =>
        expect(ringFill("primary")?.getAttribute("data-usage-ring-fill")).toBe("warning"),
      );
      expect(ringFill("primary")?.getAttribute("stroke")).toBe(usageMeterColor(75, true));
      expect(ringFill("primary")?.getAttribute("stroke")).toContain("var(--color-destructive) 0%");
      expect(ringFill("secondary")?.getAttribute("data-usage-ring-fill")).toBe("normal");

      await screen.rerender(meter(100));
      await vi.waitFor(() =>
        expect(ringFill("primary")?.getAttribute("stroke")).toContain(
          "var(--color-destructive) 100%",
        ),
      );
      expect(meterButton()?.getAttribute("aria-label")).toContain("5h limit reached");
    } finally {
      await screen.unmount();
    }
  });

  it("puts a dot in the middle once context rounds to 75%", async () => {
    const meter = (usedPercentage: number) => (
      <ContextWindowMeter
        usage={{
          ...TEST_CONTEXT_WINDOW,
          usedPercentage,
          remainingPercentage: 100 - usedPercentage,
        }}
        accountUsage={claudeMax(30, 17, 10, 5)}
        modelNames={OPUS}
      />
    );
    const screen = await render(meter(74.4));
    try {
      await vi.waitFor(() => expect(ringKeys()).toHaveLength(3));
      expect(document.querySelector("[data-context-dot]")).toBeNull();

      await screen.rerender(meter(74.5));
      await vi.waitFor(() => expect(document.querySelector("[data-context-dot]")).not.toBeNull());
      expect(document.querySelector("[data-context-dot]")?.getAttribute("r")).toBe("1.45");
    } finally {
      await screen.unmount();
    }
  });

  it("keeps today's context ring when no limit has a percentage", async () => {
    const screen = await render(
      <ContextWindowMeter
        usage={TEST_CONTEXT_WINDOW}
        accountUsage={{
          label: "Codex usage",
          reachedLimit: false,
          windows: [],
          balances: [
            { key: "credits", label: "Credits", shortLabel: "$4.99 left", detail: "$4.99 left" },
          ],
        }}
      />,
    );
    try {
      await vi.waitFor(() => expect(meterButton()?.textContent).toBe("25"));
      expect(ringKeys()).toEqual([]);
      expect(meterButton()?.getAttribute("aria-label")).toBe("Context window 25% used");
    } finally {
      await screen.unmount();
    }
  });

  it("draws one full red ring for an account that is out with no windows", async () => {
    const screen = await render(
      <ContextWindowMeter
        usage={{ ...TEST_CONTEXT_WINDOW, usedPercentage: 80, remainingPercentage: 20 }}
        accountUsage={{ label: "Codex usage", reachedLimit: true, windows: [] }}
      />,
    );
    try {
      await vi.waitFor(() => expect(ringKeys()).toEqual(["account-limit"]));
      expect(ringFill("account-limit")?.getAttribute("stroke")).toBe(usageMeterColor(100, true));
      expect(ringFill("account-limit")?.getAttribute("stroke-dashoffset")).toBe("0");
      expect(document.querySelector("[data-context-dot]")?.getAttribute("r")).toBe("2.5");
      expect(meterButton()?.getAttribute("aria-label")).toBe(
        "Context window 80% used, limit reached",
      );

      await page.getByRole("button", { name: /^Context window/ }).click();
      await expect.element(page.getByText("Limit reached")).toBeVisible();
      expect(document.querySelector('[data-usage-ring-legend="0"]')).not.toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("keys popover rows to their rings and dims another model's cap", async () => {
    const screen = await render(
      <ContextWindowMeter
        usage={TEST_CONTEXT_WINDOW}
        accountUsage={claudeMax(62, 34, 40, 90)}
        modelNames={OPUS}
        modelLabel="Opus 5.5"
      />,
    );
    try {
      // Sonnet's cap is near its limit but doesn't count for Opus: no ring.
      await vi.waitFor(() => expect(ringKeys()).toEqual(["secondary", "primary", "scoped-0"]));

      await page.getByRole("button", { name: /^Context window/ }).click();
      await expect.element(page.getByText("Not counted for Opus 5.5")).toBeVisible();
      const legends = Array.from(document.querySelectorAll("[data-usage-ring-legend]")).map(
        (legend) => legend.getAttribute("data-usage-ring-legend"),
      );
      // Context header first, then 5h (middle ring), Weekly (outer), Opus (inner).
      expect(legends).toEqual(["context", "1", "0", "2"]);

      const others = document.querySelector("[data-usage-other-models]");
      expect(others?.textContent).toContain("Sonnet (weekly)");
      expect(others?.textContent).not.toContain("Opus (weekly)");
      expect(others?.querySelector("[data-usage-ring-legend]")).toBeNull();
      expect(others?.querySelector('[role="meter"]')?.classList.contains("opacity-50")).toBe(true);
    } finally {
      await screen.unmount();
    }
  });

  it("separates the not-counted subheading from active bars above it", async () => {
    await vi.waitFor(() => {
      expect(
        getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
      ).not.toBe("");
    });
    const screen = await render(
      <ContextWindowMeter
        usage={TEST_CONTEXT_WINDOW}
        accountUsage={claudeMax(62, 34, 40, 90)}
        modelNames={OPUS}
        modelLabel="Opus 5.5"
        onOpenUsage={() => {}}
      />,
    );
    try {
      await page.getByRole("button", { name: /^Context window/ }).click();
      const headingEl = page.getByText("Not counted for Opus 5.5");
      await expect.element(headingEl).toBeVisible();

      const popup = document.querySelector<HTMLElement>('[data-slot="popover-popup"]')!;
      const others = popup.querySelector<HTMLElement>("[data-usage-other-models]")!;
      const activeMeters = Array.from(popup.querySelectorAll<HTMLElement>('[role="meter"]')).filter(
        (meter) => !others.contains(meter),
      );
      const lastActiveMeter = activeMeters.at(-1)!;
      const heading = headingEl.element() as HTMLElement;
      const firstDimmedLabel = others.querySelector<HTMLElement>("button > span")!;

      const gapAbove =
        heading.getBoundingClientRect().top - lastActiveMeter.getBoundingClientRect().bottom;
      const gapBelow =
        firstDimmedLabel.getBoundingClientRect().top - heading.getBoundingClientRect().bottom;
      expect(gapAbove).toBeGreaterThan(gapBelow * 2);
      expect(Number.parseFloat(getComputedStyle(others).borderTopWidth)).toBeGreaterThan(0);

      // Without any active usage content above it, the sub-group draws no divider right under the header.
      await screen.rerender(
        <ContextWindowMeter
          usage={TEST_CONTEXT_WINDOW}
          accountUsage={{
            label: "Claude usage",
            reachedLimit: false,
            windows: [
              usageWindow("scoped-0", "Sonnet (weekly)", 90, {
                shortLabel: "Sonnet",
                windowDurationMins: 10_080,
                scope: { name: "Sonnet", period: "Weekly", resetDetail: "resets in 3d 16h" },
              }),
            ],
          }}
          modelNames={OPUS}
          modelLabel="Opus 5.5"
          onOpenUsage={() => {}}
        />,
      );
      await vi.waitFor(() => {
        const onlyOthers = document.querySelector<HTMLElement>("[data-usage-other-models]");
        expect(onlyOthers).not.toBeNull();
        expect(Number.parseFloat(getComputedStyle(onlyOthers!).borderTopWidth)).toBe(0);
      });
    } finally {
      await screen.unmount();
    }
  });
});

describe("ContextWindowMeter ring pace marks", () => {
  const usageWindow = (
    key: string,
    label: string,
    usedPercent: number,
    elapsedPercent: number | undefined,
    windowDurationMins: number,
    extra: Partial<ProviderAccountUsageWindowPresentation> = {},
  ): ProviderAccountUsageWindowPresentation => ({
    key,
    label,
    detail: usedPercent >= 100 ? "limit reached" : `${usedPercent}% used`,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    reachedLimit: usedPercent >= 100,
    warning: usedPercent >= 75,
    windowDurationMins,
    ...(elapsedPercent !== undefined
      ? { elapsedPercent, paceDetail: `${elapsedPercent}% of the window has passed` }
      : {}),
    ...extra,
  });
  const account = (
    fiveHour: [number, number | undefined],
    weekly: [number, number | undefined],
    opus: [number, number | undefined],
  ): ProviderAccountUsagePresentation => ({
    label: "Claude usage",
    reachedLimit: [fiveHour, weekly, opus].some(([used]) => used >= 100),
    windows: [
      usageWindow("primary", "5h", fiveHour[0], fiveHour[1], 300),
      usageWindow("secondary", "Weekly", weekly[0], weekly[1], 10_080),
      usageWindow("scoped-0", "Opus (weekly)", opus[0], opus[1], 10_080, {
        shortLabel: "Opus",
        scope: { name: "Opus", period: "Weekly", resetDetail: "resets in 3d" },
      }),
    ],
  });
  const OPUS = ["Claude Opus 5.5", "Opus 5.5"];
  const paceKinds = () =>
    Array.from(document.querySelectorAll("[data-usage-ring]")).map((ring) => [
      ring.getAttribute("data-usage-ring"),
      ring.getAttribute("data-usage-ring-pace"),
    ]);
  const ring = (key: string) => document.querySelector(`[data-usage-ring="${key}"]`)!;

  it("ticks every ring with a known pace, 5h and model caps included", async () => {
    const screen = await render(
      <ContextWindowMeter
        usage={TEST_CONTEXT_WINDOW}
        accountUsage={account([30, 58], [24, 47], [16, 33])}
        modelNames={OPUS}
      />,
    );
    try {
      await vi.waitFor(() =>
        expect(paceKinds()).toEqual([
          ["secondary", "tick"],
          ["primary", "tick"],
          ["scoped-0", "tick"],
        ]),
      );
      for (const key of ["secondary", "primary", "scoped-0"]) {
        const group = ring(key);
        expect(group.querySelectorAll("[data-usage-ring-pace-tick]")).toHaveLength(1);
        // Track and fill are both cut where the tick sits.
        for (const circle of group.querySelectorAll("circle")) {
          const mask = circle.getAttribute("mask");
          expect(mask).toMatch(/^url\(#.+\)$/);
          expect(document.getElementById(mask!.slice(5, -1))?.tagName.toLowerCase()).toBe("mask");
        }
      }
      // The ring sizes stay as they were.
      expect(
        Array.from(document.querySelectorAll("[data-usage-ring] > circle:first-child")).map(
          (circle) => circle.getAttribute("r"),
        ),
      ).toEqual(["10.8", "7.55", "4.3"]);
    } finally {
      await screen.unmount();
    }
  });

  it("cuts the fill without painting on it once usage passes pace", async () => {
    const screen = await render(
      <ContextWindowMeter
        usage={TEST_CONTEXT_WINDOW}
        accountUsage={account([70, 40], [62, 30], [55, 25])}
        modelNames={OPUS}
      />,
    );
    try {
      await vi.waitFor(() =>
        expect(paceKinds().map(([, kind]) => kind)).toEqual(["notch", "notch", "notch"]),
      );
      expect(document.querySelectorAll("[data-usage-ring-pace-tick]")).toHaveLength(0);
      expect(
        ring("secondary").querySelector("[data-usage-ring-fill]")?.getAttribute("mask"),
      ).toMatch(/^url\(#/);
    } finally {
      await screen.unmount();
    }
  });

  it("leaves out marks near the fill's end, at the limit, and without a pace", async () => {
    const screen = await render(
      <ContextWindowMeter
        usage={TEST_CONTEXT_WINDOW}
        // 5h reached, Weekly 3 points short of pace, Opus with no known pace.
        accountUsage={account([100, 40], [44, 47], [30, undefined])}
        modelNames={OPUS}
      />,
    );
    try {
      await vi.waitFor(() => expect(paceKinds()).toHaveLength(3));
      expect(paceKinds().map(([, kind]) => kind)).toEqual([null, null, null]);
      expect(document.querySelectorAll("mask")).toHaveLength(0);
      expect(document.querySelectorAll("circle[mask]")).toHaveLength(0);
    } finally {
      await screen.unmount();
    }
  });

  it("gives each meter on the page its own masks", async () => {
    const usage = account([30, 58], [24, 47], [16, 33]);
    const screen = await render(
      <div>
        <ContextWindowMeter usage={TEST_CONTEXT_WINDOW} accountUsage={usage} modelNames={OPUS} />
        <ContextWindowMeter usage={TEST_CONTEXT_WINDOW} accountUsage={usage} modelNames={OPUS} />
      </div>,
    );
    try {
      await vi.waitFor(() => expect(document.querySelectorAll("mask")).toHaveLength(6));
      const ids = Array.from(document.querySelectorAll("mask")).map((mask) => mask.id);
      expect(new Set(ids).size).toBe(6);
      const meters = document.querySelectorAll("[data-usage-rings]");
      expect(meters).toHaveLength(2);
      // Each meter's rings point at masks inside that same meter.
      for (const meter of meters) {
        for (const circle of meter.querySelectorAll("circle[mask]")) {
          const id = circle.getAttribute("mask")!.slice(5, -1);
          expect(meter.querySelector(`mask[id="${id}"]`)).not.toBeNull();
        }
      }
    } finally {
      await screen.unmount();
    }
  });

  it("keeps the popover's ring keys free of pace marks", async () => {
    const screen = await render(
      <ContextWindowMeter
        usage={TEST_CONTEXT_WINDOW}
        accountUsage={account([30, 58], [24, 47], [16, 33])}
        modelNames={OPUS}
      />,
    );
    try {
      await page.getByRole("button", { name: /^Context window/ }).click();
      await vi.waitFor(() =>
        expect(document.querySelectorAll("[data-usage-ring-legend]").length).toBeGreaterThan(0),
      );
      for (const legend of document.querySelectorAll("[data-usage-ring-legend]")) {
        expect(legend.querySelector("mask, line, [mask]")).toBeNull();
      }
    } finally {
      await screen.unmount();
    }
  });
});
