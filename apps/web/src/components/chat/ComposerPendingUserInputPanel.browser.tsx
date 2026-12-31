import { ApprovalRequestId } from "@threadlines/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";
import { useState } from "react";
import "../../index.css";

import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import { ComposerMcpElicitation } from "./ComposerMcpElicitation";
import type { PendingUserInput } from "../../session-logic";
import { resetTestPage } from "../../lib/testPage.browser-harness";

function makePendingUserInput(): PendingUserInput {
  return {
    requestId: ApprovalRequestId.make("request-1"),
    createdAt: "2026-07-11T10:00:00.000Z",
    questions: [
      {
        id: "question-1",
        header: "Launcher UX",
        question: "Which shape should the launcher control take?",
        options: [
          { label: "Split + pinned default", description: "Fixed icon; primary click fires pin" },
          { label: "Single menu button", description: "One fixed icon that opens the menu" },
        ],
        multiSelect: false,
      },
    ],
  };
}

describe("ComposerPendingUserInputPanel", () => {
  it("validates tool fields and sends typed values only on submit", async () => {
    const onRespond = vi.fn();
    await render(
      <ComposerPendingUserInputPanel
        pendingUserInputs={[
          {
            ...makePendingUserInput(),
            questions: [],
            elicitation: {
              mode: "form",
              serverName: "Exports",
              message: "Choose an export size.",
              fields: [
                {
                  name: "count",
                  title: "Count",
                  type: "integer",
                  required: true,
                  minimum: 1,
                  maximum: 5,
                },
                { name: "enabled", title: "Enabled", type: "boolean", required: true },
              ],
            },
          },
        ]}
        respondingRequestIds={[]}
        answers={{}}
        questionIndex={0}
        isAgentRunning
        onToggleOption={vi.fn()}
        onPrevious={vi.fn()}
        onCustomAnswerChange={vi.fn()}
        onAdvance={vi.fn()}
        onRespond={onRespond}
      />,
    );
    await page.getByRole("button", { name: "Submit", exact: true }).click();
    await expect.element(page.getByRole("alert")).toMatchTextContent("Count is required.");
    expect(onRespond).not.toHaveBeenCalled();
    await page.getByRole("spinbutton", { name: "Count" }).fill("2");
    await page.getByRole("button", { name: "No", exact: true }).click();
    expect(onRespond).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Submit", exact: true }).click();
    expect(onRespond).toHaveBeenCalledWith("request-1", {
      action: "accept",
      content: { count: 2, enabled: false },
    });
  });

  it("marks each selected tool option and keeps independent picks when the layout changes", async () => {
    const onRespond = vi.fn();
    await render(
      <ComposerMcpElicitation
        prompt={{
          mode: "form",
          serverName: "Reports",
          message: "Choose a layout and any extras.",
          fields: [
            {
              name: "layout",
              title: "Layout",
              type: "string",
              required: true,
              defaultValue: "portrait",
              options: [
                { label: "Portrait", value: "portrait" },
                { label: "Landscape", value: "landscape" },
                { label: "No preference", value: "undefined" },
              ],
            },
            {
              name: "extras",
              title: "Extras",
              type: "array",
              required: false,
              options: [
                { label: "Photos", value: "photos" },
                { label: "Costs", value: "costs" },
              ],
            },
          ],
        }}
        disabled={false}
        onRespond={onRespond}
      />,
    );

    const option = (name: string) => page.getByRole("button", { name, exact: true });
    const marked = (name: string, selected: boolean) => {
      const button = option(name).element();
      expect(button.getAttribute("aria-pressed")).toBe(String(selected));
      const mark = button.querySelector('[aria-hidden="true"] svg');
      if (selected) expect(mark).toBeVisible();
      else expect(mark).toBeNull();
    };
    marked("Portrait", true);
    marked("Photos", false);
    await option("Portrait").click();
    marked("Portrait", false);
    marked("No preference", false);
    await option("Portrait").click();
    await option("Photos").click();
    await option("Costs").click();
    await option("Landscape").click();
    marked("Portrait", false);
    marked("Landscape", true);
    marked("Photos", true);
    marked("Costs", true);
    await option("Costs").click();
    marked("Costs", false);
    await option("Submit").click();
    expect(onRespond).toHaveBeenCalledExactlyOnceWith({
      action: "accept",
      content: { layout: "landscape", extras: ["photos"] },
    });
  });

  afterEach(async () => {
    await resetTestPage();
  });

  const renderTypedAnswer = async () => {
    const onAdvance = vi.fn();
    function TypedAnswer() {
      const [customAnswer, setCustomAnswer] = useState("");
      return (
        <ComposerPendingUserInputPanel
          pendingUserInputs={[makePendingUserInput()]}
          respondingRequestIds={[]}
          answers={{ "question-1": { customAnswer } }}
          questionIndex={0}
          isAgentRunning
          onToggleOption={vi.fn()}
          onPrevious={vi.fn()}
          onCustomAnswerChange={(_questionId, value) => setCustomAnswer(value)}
          onAdvance={onAdvance}
        />
      );
    }
    await render(<TypedAnswer />);
    return { onAdvance, answer: page.getByRole("textbox", { name: "Custom answer" }) };
  };

  it("keeps a typed answer open while Enter picks a word in an input method", async () => {
    const { onAdvance, answer } = await renderTypedAnswer();
    await answer.fill("にほん");
    // Safari ends the composition first, so only the key code tells.
    answer
      .element()
      .dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          keyCode: 229,
          bubbles: true,
          cancelable: true,
        }),
      );
    expect(onAdvance).not.toHaveBeenCalled();

    await userEvent.keyboard("{Enter}");
    expect(onAdvance).toHaveBeenCalledOnce();
  });

  it("adds a line to a typed answer on Android Return, and submits on Ctrl+Enter", async ({
    onTestFinished,
  }) => {
    const userAgent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android Mobile");
    onTestFinished(() => userAgent.mockRestore());
    const { onAdvance, answer } = await renderTypedAnswer();
    await answer.fill("First line");
    await userEvent.keyboard("{Enter}Second line");
    await expect.element(answer).toHaveValue("First line\nSecond line");
    expect(onAdvance).not.toHaveBeenCalled();

    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    expect(onAdvance).toHaveBeenCalledOnce();
  });

  it("collapses to a compact summary row and re-expands", async () => {
    const onToggleOption = vi.fn();
    const screen = await render(
      <ComposerPendingUserInputPanel
        pendingUserInputs={[makePendingUserInput()]}
        respondingRequestIds={[]}
        answers={{}}
        questionIndex={0}
        isAgentRunning
        onToggleOption={onToggleOption}
        onPrevious={vi.fn()}
        onCustomAnswerChange={vi.fn()}
        onAdvance={vi.fn()}
      />,
    );

    await expect
      .element(page.getByRole("button", { name: /Split \+ pinned default/ }))
      .toBeVisible();

    await page.getByLabelText("Collapse questions").click();
    await expect.element(page.getByLabelText("Expand questions")).toHaveFocus();

    expect(screen.container.textContent).not.toContain("Split + pinned default");
    await expect
      .element(page.getByText("Which shape should the launcher control take?"))
      .toBeVisible();

    // Number-key shortcuts must not answer hidden options while collapsed.
    await userEvent.keyboard("1");
    expect(onToggleOption).not.toHaveBeenCalled();

    await page.getByLabelText("Expand questions").click();
    await expect.element(page.getByLabelText("Collapse questions")).toHaveFocus();
    await expect
      .element(page.getByRole("button", { name: /Split \+ pinned default/ }))
      .toBeVisible();

    await userEvent.keyboard("1");
    expect(onToggleOption).toHaveBeenCalledWith("question-1", "Split + pinned default");

    await screen.unmount();
  });
});
