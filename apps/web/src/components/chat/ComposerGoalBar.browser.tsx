import { ProviderDriverKind } from "@threadlines/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";
import "../../index.css";

import { resetTestPage } from "../../lib/testPage.browser-harness";
import { ComposerGoalBar, threadGoalControls } from "./ComposerGoalBar";

describe("ComposerGoalBar", () => {
  afterEach(async () => {
    await resetTestPage();
  });

  it("adds a line to the goal on Android Return, and sets it on Ctrl+Enter", async ({
    onTestFinished,
  }) => {
    const userAgent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android Mobile");
    onTestFinished(() => userAgent.mockRestore());
    const onSetGoal = vi.fn();
    await render(
      <ComposerGoalBar
        goal={null}
        controls={threadGoalControls(ProviderDriverKind.make("claudeAgent"))!}
        editorOpen
        isDispatching={false}
        onOpenEditor={vi.fn()}
        onCloseEditor={vi.fn()}
        onSetGoal={onSetGoal}
        onClearGoal={vi.fn()}
      />,
    );
    const objective = page.getByPlaceholder(/Objective for the agent/);
    await objective.fill("Get the tests green");
    await userEvent.keyboard("{Enter}Then open a PR");
    await expect.element(objective).toHaveValue("Get the tests green\nThen open a PR");
    expect(onSetGoal).not.toHaveBeenCalled();

    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    expect(onSetGoal).toHaveBeenCalledExactlyOnceWith({
      objective: "Get the tests green\nThen open a PR",
    });
  });
});
