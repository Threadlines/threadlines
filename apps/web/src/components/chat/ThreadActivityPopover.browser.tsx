import "../../index.css";

import { page } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import type { ActivePlanStep } from "../../session-logic";
import { Button } from "../ui/button";
import { ThreadActivityPopover, type ThreadTaskProgressState } from "./ThreadActivityPopover";
import { resetTestPage } from "../../lib/testPage.browser-harness";

const TASK_BADGE = {
  label: "1/3",
  ariaLabel: "Tasks, 1 of 3 done, working on step 2",
  tone: "active",
  pulse: true,
} as const;

function step(
  text: string,
  status: ActivePlanStep["status"],
  startedAt: string | null = null,
  completedAt: string | null = null,
): ActivePlanStep {
  return { step: text, status, startedAt, completedAt };
}

function buildTaskProgress(
  steps: ReadonlyArray<ActivePlanStep>,
  overrides: Partial<ThreadTaskProgressState> = {},
): ThreadTaskProgressState {
  return {
    activePlan: {
      createdAt: "2026-06-25T12:00:00.000Z",
      startedAt: "2026-06-25T12:00:00.000Z",
      turnId: null,
      steps: [...steps],
    },
    activeProposedPlan: null,
    badge: TASK_BADGE,
    label: "Tasks",
    live: false,
    currentWork: null,
    ...overrides,
  };
}

const THREE_STEPS = [
  step("Read the code", "completed", "2026-06-25T12:00:00.000Z", "2026-06-25T12:04:00.000Z"),
  step("Build the popover", "inProgress", "2026-06-25T12:04:00.000Z"),
  step("Run validation", "pending"),
];

async function renderOpenPopover(taskProgress: ThreadTaskProgressState) {
  const mounted = await render(
    <main
      style={{
        boxSizing: "border-box",
        display: "flex",
        justifyContent: "flex-end",
        minHeight: 480,
        padding: 24,
        width: 960,
      }}
    >
      <ThreadActivityPopover
        taskProgress={taskProgress}
        backgroundRuns={[]}
        threadRef={null}
        onToggleBackgroundRunTerminal={vi.fn()}
        onStopBackgroundRun={vi.fn()}
      />
    </main>,
  );

  await page.getByRole("button", { name: TASK_BADGE.ariaLabel }).click();
  await expect.element(page.getByRole("region", { name: "Tasks" })).toBeVisible();

  return mounted;
}

describe("ThreadActivityPopover", () => {
  afterEach(async () => {
    await resetTestPage();
  });

  it("matches adjacent compact button height at phone widths", async () => {
    await page.viewport(500, 800);
    const mounted = await render(
      <main className="flex items-center gap-2">
        <ThreadActivityPopover
          taskProgress={buildTaskProgress(THREE_STEPS)}
          backgroundRuns={[]}
          threadRef={null}
          onToggleBackgroundRunTerminal={vi.fn()}
          onStopBackgroundRun={vi.fn()}
        />
        <Button size="xs" variant="outline" aria-label="Adjacent header action">
          +
        </Button>
      </main>,
    );

    try {
      const activityTrigger = page.getByRole("button", { name: TASK_BADGE.ariaLabel }).element();
      const adjacentButton = page.getByRole("button", { name: "Adjacent header action" }).element();

      expect(activityTrigger.getBoundingClientRect().height).toBe(28);
      expect(activityTrigger.getBoundingClientRect().height).toBe(
        adjacentButton.getBoundingClientRect().height,
      );
      // One progress block per step on the button itself.
      expect(
        activityTrigger.querySelectorAll("[data-plan-progress='trigger'] > span"),
      ).toHaveLength(3);
    } finally {
      await mounted.unmount();
      await page.viewport(1_600, 1_300);
    }
  });

  it("spans a phone screen between even margins and follows its button as the window widens", async () => {
    await page.viewport(390, 800);
    const mounted = await render(
      <main className="flex items-center gap-2 px-3">
        <span className="min-w-0 flex-1">Thread title</span>
        <ThreadActivityPopover
          taskProgress={buildTaskProgress(THREE_STEPS)}
          backgroundRuns={[]}
          threadRef={null}
          onToggleBackgroundRunTerminal={vi.fn()}
          onStopBackgroundRun={vi.fn()}
        />
        <span className="size-7 shrink-0" />
        <span className="size-7 shrink-0" />
      </main>,
    );
    const trigger = page.getByRole("button", { name: TASK_BADGE.ariaLabel });
    const popupBox = () =>
      document.querySelector<HTMLElement>("[data-slot='popover-popup']")!.getBoundingClientRect();

    try {
      await trigger.click();
      // On a phone the panel runs the width of the screen, the same distance
      // from both edges, not a narrow card pushed against one side.
      await vi.waitFor(() => {
        const box = popupBox();
        expect(Math.round(box.left)).toBe(12);
        expect(Math.round(window.innerWidth - box.right)).toBe(12);
      });

      // A strip down the screen's right side (an iPhone Duo's status dock):
      // the panel stops the same distance short of it, Stop out from under it.
      const strip = 85;
      document.documentElement.style.setProperty("--safe-area-right", `${strip}px`);
      await vi.waitFor(() => {
        const box = popupBox();
        expect(Math.round(box.left)).toBe(12);
        expect(Math.round(window.innerWidth - strip - box.right)).toBe(12);
      });
      document.documentElement.style.removeProperty("--safe-area-right");

      await page.viewport(1200, 800);
      // Wider, it hangs from its button, and the open panel moves with it.
      await vi.waitFor(() => {
        const box = popupBox();
        expect(Math.abs(box.right - trigger.element().getBoundingClientRect().right)).toBeLessThan(
          2,
        );
        expect(box.width).toBeLessThanOrEqual(480);
      });
    } finally {
      document.documentElement.style.removeProperty("--safe-area-right");
      await mounted.unmount();
      await page.viewport(1_600, 1_300);
    }
  });

  it("shows where each step stands, how long the finished ones took, and what the agent is on", async () => {
    const mounted = await renderOpenPopover(
      buildTaskProgress(THREE_STEPS, {
        live: true,
        currentWork: {
          label: "Reading CommandPalette.tsx",
          icon: "read",
          tone: "neutral",
          running: true,
        },
      }),
    );

    try {
      const rows = [...document.querySelectorAll<HTMLElement>("[data-plan-step-status]")];
      expect(rows.map((row) => row.dataset.planStepStatus)).toEqual([
        "completed",
        "inProgress",
        "pending",
      ]);
      expect(rows[0]?.textContent).toContain("4m");
      // The task in hand reads as happening now, with the step the agent is on.
      expect(rows[1]?.textContent).toContain("Building the popover");
      await expect.element(page.getByText("Reading CommandPalette.tsx")).toBeVisible();
      await expect.element(page.getByText("1 of 3 done")).toBeVisible();
    } finally {
      await mounted.unmount();
    }
  });

  it("folds the finished head of a long plan into one line that opens", async () => {
    const doneSteps = Array.from({ length: 6 }, (_, index) =>
      step(`Finished step ${index + 1}`, "completed"),
    );
    const mounted = await renderOpenPopover(
      buildTaskProgress([
        ...doneSteps,
        step("Current step", "inProgress"),
        step("Last", "pending"),
      ]),
    );

    try {
      const fold = page.getByRole("button", { name: /6 steps done/u });
      await expect.element(fold).toHaveAttribute("aria-expanded", "false");
      expect(document.body.textContent).not.toContain("Finished step 1");

      await fold.click();

      await expect.element(fold).toHaveAttribute("aria-expanded", "true");
      await expect.element(page.getByText("Finished step 1")).toBeVisible();
    } finally {
      await mounted.unmount();
    }
  });

  it("opens task and background-run details from the mixed activity button", async () => {
    const mounted = await render(
      <main style={{ minHeight: 480, padding: 24, width: 960 }}>
        <ThreadActivityPopover
          taskProgress={buildTaskProgress(THREE_STEPS)}
          backgroundRuns={[
            {
              id: "provider:task-1",
              source: "provider",
              providerKind: "task",
              terminalId: null,
              pid: null,
              port: null,
              elapsed: null,
              canStop: true,
              label: "Start web dev server",
              command: "vp run dev",
              detail: "Local Bash task",
              cwd: null,
              statusLabel: "Running",
              urls: ["http://localhost:5173/"],
              outputLine: "ready in 412 ms",
            },
          ]}
          threadRef={null}
          onToggleBackgroundRunTerminal={vi.fn()}
          onStopBackgroundRun={vi.fn()}
        />
      </main>,
    );

    try {
      await page.getByRole("button", { name: "Thread activity" }).click();
      await expect.element(page.getByRole("region", { name: "Tasks" })).toBeVisible();
      await expect
        .element(page.getByRole("region", { name: "Running in the background" }))
        .toBeVisible();
      await expect.element(page.getByText("ready in 412 ms")).toBeVisible();
      await expect.element(page.getByRole("link", { name: /localhost:5173/u })).toBeVisible();
      // Stop shows without hovering the row, on desktop as on phones.
      const stop = page.getByRole("button", { name: "Stop Start web dev server" }).element();
      expect(getComputedStyle(stop).opacity).toBe("1");
    } finally {
      await mounted.unmount();
    }
  });

  it("labels the terminal run button as close when the terminal is already visible", async () => {
    const onToggleBackgroundRunTerminal = vi.fn();
    const mounted = await render(
      <main
        style={{
          boxSizing: "border-box",
          display: "flex",
          justifyContent: "flex-end",
          minHeight: 360,
          padding: 24,
          width: 960,
        }}
      >
        <ThreadActivityPopover
          taskProgress={null}
          backgroundRuns={[
            {
              id: "terminal:default",
              source: "terminal",
              terminalId: "default",
              terminalVisible: true,
              pid: null,
              port: null,
              elapsed: null,
              canStop: true,
              label: 'node -e "let n=0"',
              command: 'node -e "let n=0"',
              detail: "Terminal 1 - C:\\repo",
              cwd: "C:\\repo",
              statusLabel: "Running",
              urls: [],
            },
          ]}
          threadRef={null}
          onToggleBackgroundRunTerminal={onToggleBackgroundRunTerminal}
          onStopBackgroundRun={vi.fn()}
        />
      </main>,
    );

    try {
      await page.getByRole("button", { name: "1 background run" }).click();
      await page.getByRole("button", { name: 'Close node -e "let n=0"' }).click();
      expect(onToggleBackgroundRunTerminal).toHaveBeenCalledWith("default");
    } finally {
      await mounted.unmount();
    }
  });

  it("shows Plan ready with Dismiss and Implement ahead of an older task list, then falls back cleanly after dismissal", async () => {
    const sevenOldSteps = [
      step("Audit old pipeline", "inProgress", "2026-06-20T10:00:00.000Z"),
      ...Array.from({ length: 6 }, (_, index) => step(`Old step ${index + 2}`, "pending")),
    ];
    const readyProposedPlan = {
      id: "plan-newer",
      turnId: null,
      planMarkdown: "# Ship reliable plan consumption\n\n- bind on acceptance",
      implementedAt: null,
      implementationThreadId: null,
      dismissedAt: null,
      createdAt: "2026-06-25T12:00:00.000Z",
      updatedAt: "2026-06-25T12:00:00.000Z",
    };
    const onViewProposedPlan = vi.fn();
    const onImplementProposedPlan = vi.fn();
    const onDismissProposedPlan = vi.fn();

    const mounted = await render(
      <main
        style={{
          boxSizing: "border-box",
          display: "flex",
          justifyContent: "flex-end",
          minHeight: 480,
          padding: 24,
          width: 960,
        }}
      >
        <ThreadActivityPopover
          taskProgress={buildTaskProgress(sevenOldSteps, {
            activeProposedPlan: readyProposedPlan,
            badge: {
              label: "Plan",
              ariaLabel: "Plan ready",
              tone: "ready",
              pulse: true,
            },
            label: "Tasks",
            live: false,
          })}
          backgroundRuns={[]}
          threadRef={null}
          onToggleBackgroundRunTerminal={vi.fn()}
          onStopBackgroundRun={vi.fn()}
          onViewProposedPlan={onViewProposedPlan}
          onImplementProposedPlan={onImplementProposedPlan}
          onDismissProposedPlan={onDismissProposedPlan}
        />
      </main>,
    );

    try {
      const trigger = page.getByRole("button", { name: "Plan ready" });
      await expect.element(trigger).toBeVisible();
      expect(trigger.element().textContent).toContain("Plan");
      expect(trigger.element().querySelector("[data-plan-progress='trigger']")).toBeNull();

      await trigger.click();
      await expect.element(page.getByRole("region", { name: "Plan ready" })).toBeVisible();
      await expect.element(page.getByText("Ship reliable plan consumption")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Implement" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Dismiss" })).toBeVisible();
      expect(document.body.textContent).not.toContain("Audit old pipeline");

      await page.getByRole("button", { name: "Dismiss" }).click();
      expect(onDismissProposedPlan).toHaveBeenCalledTimes(1);

      // Once dismissed, the retained task list falls back honestly without live wording.
      await mounted.rerender(
        <main
          style={{
            boxSizing: "border-box",
            display: "flex",
            justifyContent: "flex-end",
            minHeight: 480,
            padding: 24,
            width: 960,
          }}
        >
          <ThreadActivityPopover
            taskProgress={buildTaskProgress(sevenOldSteps, {
              activeProposedPlan: null,
              badge: {
                label: "0/7",
                ariaLabel: "Tasks, 0 of 7 done",
                tone: "idle",
                pulse: false,
              },
              label: "Tasks",
              live: false,
            })}
            backgroundRuns={[]}
            threadRef={null}
            onToggleBackgroundRunTerminal={vi.fn()}
            onStopBackgroundRun={vi.fn()}
          />
        </main>,
      );

      const tasksTrigger = page.getByRole("button", { name: "Tasks, 0 of 7 done" });
      expect(
        tasksTrigger.element().querySelector("[data-plan-progress='trigger'] .bg-primary-graph"),
      ).toBeNull();
      await tasksTrigger.click();
      await expect.element(page.getByRole("region", { name: "Tasks" })).toBeVisible();
      expect(document.querySelector("[data-plan-progress='panel'] .bg-primary-graph")).toBeNull();
      const firstRow = document.querySelector<HTMLElement>("[data-plan-step-status='inProgress']");
      expect(firstRow?.textContent).toContain("In progress:");
      expect(firstRow?.textContent).toContain("Audit old pipeline");
      expect(firstRow?.textContent).not.toContain("Auditing old pipeline");
    } finally {
      await mounted.unmount();
    }
  });
});
