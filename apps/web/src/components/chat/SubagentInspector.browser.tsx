import "../../index.css";

import { EnvironmentId, ThreadId } from "@threadlines/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page, userEvent } from "vite-plus/test/browser";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { resetTestPage } from "../../lib/testPage.browser-harness";
import { SubagentInspector } from "./SubagentInspector";

const client = vi.hoisted(() => ({
  readSubagentTranscriptPage: vi.fn(),
  sendSubagentInput: vi.fn(),
}));

vi.mock("./subagentTranscriptClient", () => client);

const NOW = "2026-12-30T10:00:00.000Z";

describe("SubagentInspector", () => {
  beforeEach(async () => {
    await resetTestPage();
    client.readSubagentTranscriptPage.mockReset().mockResolvedValue({
      entries: [],
      truncated: false,
      offset: 0,
      totalEntries: 0,
      agent: { directInput: "available" },
    });
    client.sendSubagentInput.mockReset().mockResolvedValue({});
  });

  it("keeps a message in its box while Enter picks a word in an input method", async () => {
    await render(
      <QueryClientProvider client={new QueryClient()}>
        <SubagentInspector
          environmentId={EnvironmentId.make("environment-local")}
          threadId={ThreadId.make("thread-inspector")}
          item={{
            id: "agent-1",
            agentThreadId: "agent-1",
            transcriptAgentId: "agent-1",
            turnId: null,
            label: "Agent",
            role: null,
            objective: null,
            status: "running",
            statusLabel: "Running",
            model: null,
            reasoningEffort: null,
            liveBody: null,
            telemetry: null,
            createdAt: NOW,
            updatedAt: NOW,
          }}
          details={{ goal: null, context: null, title: null }}
          canSendInput
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );
    const box = page.getByRole("textbox", { name: "Message this agent" });
    await box.fill("にほん");
    // Chrome reports the composition; Safari ends it first and leaves only the key code.
    for (const isComposing of [true, false]) {
      box.element().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          keyCode: 229,
          isComposing,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
    expect(client.sendSubagentInput).not.toHaveBeenCalled();

    await userEvent.keyboard("{Enter}");
    expect(client.sendSubagentInput).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ agentId: "agent-1", text: "にほん" }),
    );
  });
});
