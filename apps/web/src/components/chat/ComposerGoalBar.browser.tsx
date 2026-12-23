import "../../index.css";

import { type OrchestrationThreadGoal, ProviderDriverKind, ThreadId } from "@threadlines/contracts";
import { page } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { goalWaitPauseLabel } from "@threadlines/shared/goalWaitPause";

import { TooltipProvider } from "../ui/tooltip";
import { ComposerGoalBar, type GoalEditorFocusField, threadGoalControls } from "./ComposerGoalBar";

const goal = (overrides: Partial<OrchestrationThreadGoal>): OrchestrationThreadGoal => ({
  threadId: ThreadId.make("thread-goal"),
  objective: "Get the test suite green",
  status: "active",
  tokenBudget: null,
  tokensUsed: 12_000,
  timeUsedSeconds: 300,
  createdAt: "2026-10-18T08:00:00.000Z",
  updatedAt: "2026-10-18T08:05:00.000Z",
  ...overrides,
});

const renderBar = (input: {
  readonly driver: string;
  readonly goal: OrchestrationThreadGoal | null;
  readonly editorOpen?: boolean;
  readonly editorFocusField?: GoalEditorFocusField;
  readonly waitLabel?: string | null;
}) => {
  const controls = threadGoalControls(ProviderDriverKind.make(input.driver));
  if (controls === null) throw new Error(`${input.driver} has no goals`);
  const onSetGoal = vi.fn();
  const onOpenEditor = vi.fn();
  const onClearGoal = vi.fn();
  render(
    <TooltipProvider>
      <ComposerGoalBar
        goal={input.goal}
        waitLabel={input.waitLabel ?? null}
        controls={controls}
        editorOpen={input.editorOpen ?? false}
        {...(input.editorFocusField !== undefined
          ? { editorFocusField: input.editorFocusField }
          : {})}
        isDispatching={false}
        onOpenEditor={onOpenEditor}
        onCloseEditor={() => {}}
        onSetGoal={onSetGoal}
        onClearGoal={onClearGoal}
      />
    </TooltipProvider>,
  );
  return { onSetGoal, onOpenEditor, onClearGoal };
};

describe("ComposerGoalBar", () => {
  it("shows a Claude goal's checks without pause controls or native title attributes", async () => {
    renderBar({
      driver: "claudeAgent",
      goal: goal({ status: "blocked", checks: 2, lastCheck: "Two tests still fail." }),
    });
    await expect.element(page.getByText("2 checks")).toBeVisible();
    await expect.element(page.getByText("Blocked")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Edit goal" }))
      .not.toHaveAttribute("title");
    expect(page.getByRole("button", { name: "Pause goal" }).elements()).toHaveLength(0);
    expect(page.getByText("12k").elements()).toHaveLength(0);
  });

  it("shows a goal its own limit ended as stopped, with Claude's reason and a way to set it again", async () => {
    const stopped = goal({
      status: "complete",
      endedByLimit: true,
      checks: 20,
      lastCheck: "The 20-turn limit ended it. Two tests still fail.",
    });
    const { onOpenEditor } = renderBar({ driver: "claudeAgent", goal: stopped });
    await expect.element(page.getByText("Stopped at its limit")).toBeVisible();
    await expect.element(page.getByText("Two tests still fail.")).toBeVisible();
    expect(document.querySelector("[data-goal-complete]")).toBeNull();
    await page.getByRole("button", { name: "Edit goal" }).click();
    expect(onOpenEditor).toHaveBeenCalledWith("objective");

    const { onSetGoal } = renderBar({ driver: "claudeAgent", goal: stopped, editorOpen: true });
    await page.getByRole("button", { name: "Update goal" }).click();
    expect(onSetGoal).toHaveBeenCalledWith({ objective: stopped.objective, status: "active" });
  });

  it("shows Claude's last evaluator verdict inside the expanded editor and validates clear words", async () => {
    const { onSetGoal } = renderBar({
      driver: "claudeAgent",
      goal: goal({ status: "blocked", checks: 3, lastCheck: "Build failed on missing env var." }),
      editorOpen: true,
    });
    await expect.element(page.getByText("Build failed on missing env var.")).toBeVisible();
    expect(page.getByPlaceholder("Token budget, e.g. 500k").elements()).toHaveLength(0);
    await page.getByRole("textbox").fill("clear");
    await expect.element(page.getByRole("alert")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Update goal" })).toBeDisabled();
    await page.getByRole("textbox").fill("Make the build pass");
    await page.getByRole("button", { name: "Update goal" }).click();
    expect(onSetGoal).toHaveBeenCalledWith({
      objective: "Make the build pass",
      status: "active",
    });
  });

  it("says why Threadlines paused a goal while its thread waits, and still offers Resume", async () => {
    renderBar({
      driver: "codex",
      goal: goal({ status: "paused", waitPause: "paused" }),
      waitLabel: goalWaitPauseLabel({ pendingChildApproval: true, awaitedChildThreadCount: 0 }),
    });
    await expect.element(page.getByText("Paused until you answer")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Resume goal" })).toBeVisible();
    // After Start, the threads it started are what it waits on.
    expect(goalWaitPauseLabel({ awaitedChildThreadCount: 1 })).toBe(
      "Paused while its threads work",
    );
    // Secret or command cards take priority over awaited child threads.
    expect(goalWaitPauseLabel({ pendingSecretRequest: true, awaitedChildThreadCount: 2 })).toBe(
      "Paused until you answer",
    );
    expect(goalWaitPauseLabel({ pendingCommandRequest: true, awaitedChildThreadCount: 2 })).toBe(
      "Paused until you answer",
    );
  });

  it("keeps Codex's tokens, budget, pause, and offers Raise budget when budget-limited", async () => {
    const { onOpenEditor } = renderBar({
      driver: "codex",
      goal: goal({ status: "budgetLimited", tokenBudget: 50_000 }),
    });
    await expect.element(page.getByText("Budget limited")).toBeVisible();
    await expect.element(page.getByText("12k / 50k")).toBeVisible();
    await page.getByRole("button", { name: "Raise budget" }).click();
    expect(onOpenEditor).toHaveBeenCalledWith("budget");
  });

  it("accepts shorthand token budgets like 500k in the editor", async () => {
    const { onSetGoal } = renderBar({ driver: "codex", goal: null, editorOpen: true });
    await page.getByRole("textbox").first().fill("Ship the release");
    await page.getByPlaceholder("Token budget, e.g. 500k").fill("500k");
    await page.getByRole("button", { name: "Set goal" }).click();
    expect(onSetGoal).toHaveBeenCalledWith({
      objective: "Ship the release",
      tokenBudget: 500_000,
    });
  });
});
