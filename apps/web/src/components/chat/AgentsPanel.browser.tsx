import "../../index.css";

import { EnvironmentId, ProviderDriverKind, ThreadId } from "@threadlines/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";
import { useState } from "react";

import type {
  SubagentProgressItem,
  ThreadSubagentHistoryEntry,
  WorkLogEntry,
} from "../../session-logic";
import {
  publishAgentsPanelActivitySource,
  resetAgentsPanelSourceForTests,
} from "../../agentsPanelStore";
import { AgentsPanel } from "./AgentsPanel";
import { ChatRightPanel } from "../ChatRightPanel";
import { buildRightPanelLauncherStates } from "./rightPanelLauncherState";
import type { ThreadBackgroundRunItem } from "./threadActivity";
import { deriveSubagentDisplayDetails } from "./threadActivity";
import { SubagentInspector, type SubagentInspectorSibling } from "./SubagentInspector";
import { resetSubagentDraftsForTests } from "./subagentDrafts";
import { nextFrames, readAfterEachPaint } from "../../lib/frameProbe.browser-harness";
import { resetTestPage } from "../../lib/testPage.browser-harness";

const transcriptRpcMock = vi.hoisted(() => vi.fn());
const sendInputRpcMock = vi.hoisted(() => vi.fn());

vi.mock("./subagentTranscriptClient", () => ({
  readSubagentTranscriptPage: transcriptRpcMock,
  sendSubagentInput: sendInputRpcMock,
}));

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const THREAD_ID = ThreadId.make("thread-agents");

// Several lines, so it is what the agent was asked rather than its name.
const ROUTER_PROMPT = "Sweep the router for panel wiring.\nList every route it touches.";

function buildSubagent(overrides: Partial<SubagentProgressItem> = {}): SubagentProgressItem {
  return {
    id: "agent-1",
    agentThreadId: "agent-1",
    transcriptAgentId: "agent-1",
    turnId: null,
    label: "Explore subagent",
    nickname: null,
    role: null,
    objective: null,
    status: "running",
    statusLabel: "Running",
    model: null,
    reasoningEffort: null,
    liveBody: null,
    telemetry: null,
    createdAt: "2026-08-11T10:00:00.000Z",
    updatedAt: "2026-08-11T10:00:30.000Z",
    ...overrides,
  };
}

function buildHistoryEntry(entry: {
  item: SubagentProgressItem;
  resultBody?: string | null;
}): ThreadSubagentHistoryEntry {
  return { item: entry.item, resultBody: entry.resultBody ?? null };
}

// An agent-started run in a managed terminal: the kind the panel lists.
const PROVIDER_RUN: ThreadBackgroundRunItem = {
  id: "provider:default",
  source: "provider",
  providerKind: "command",
  terminalId: "default",
  terminalVisible: false,
  label: "Dev server",
  command: "vp run dev",
  detail: "Terminal 1 - C:\\repo",
  cwd: "C:\\repo",
  statusLabel: "Running",
  urls: [],
  pid: null,
  port: null,
  elapsed: "2m",
  canStop: true,
};

// The user's own shell: present in the thread, absent from this panel.
const TERMINAL_RUN: ThreadBackgroundRunItem = {
  ...PROVIDER_RUN,
  id: "terminal:default",
  source: "terminal",
  providerKind: undefined,
  label: "Terminal 1",
  command: "vp run dev:desktop",
};

function renderPanel(props: Partial<Parameters<typeof AgentsPanel>[0]> = {}) {
  return render(
    <main style={{ boxSizing: "border-box", height: 640, width: 400 }}>
      <AgentsPanel
        environmentId={ENVIRONMENT_ID}
        threadId={THREAD_ID}
        subagents={[]}
        providerLabel="codex"
        onStopBackgroundRun={vi.fn()}
        {...props}
      />
    </main>,
  );
}

describe("AgentsPanel", () => {
  beforeEach(() => {
    // The drill-in selection is shared module state now, so each case starts
    // from the tree rather than whatever the last one drilled into.
    resetAgentsPanelSourceForTests();
    transcriptRpcMock.mockReset();
    sendInputRpcMock.mockReset();
    transcriptRpcMock.mockResolvedValue({
      entries: [{ role: "assistant", text: "Walked the route files.", toolUses: [] }],
      truncated: false,
      agent: { id: "agent-1", directInput: "available" },
      offset: 0,
      totalEntries: 1,
    });
  });

  afterEach(async () => {
    await resetTestPage();
  });

  it("draws a branch for every state the turn is in", async () => {
    const mounted = await renderPanel({
      subagents: [
        buildSubagent({ id: "running", label: "Router sweep", status: "running" }),
        buildSubagent({
          id: "waiting",
          label: "Migration writer",
          status: "waiting",
          statusLabel: "Needs approval",
        }),
        buildSubagent({
          id: "failed",
          label: "Type checker",
          status: "failed",
          statusLabel: "Failed",
        }),
        buildSubagent({
          id: "stopped",
          label: "Stopped reviewer",
          status: "interrupted",
          statusLabel: "Stopped",
        }),
        buildSubagent({
          id: "done",
          label: "Doc reader",
          status: "completed",
          statusLabel: "Done",
        }),
      ],
    });

    try {
      await expect.element(page.getByText("Router sweep")).toBeVisible();

      const branches = [...document.querySelectorAll("[data-agent-branch='true']")];
      // Waiting agents surface in the top "Needs you" group ahead of the rest
      // of the turn; background command runs never draw a branch here.
      expect(branches.map((branch) => branch.getAttribute("data-agent-branch-status"))).toEqual([
        "waiting",
        "running",
        "failed",
        "stopped",
        "completed",
      ]);
    } finally {
      await mounted.unmount();
    }
  });

  it("shows an interrupted agent as neutrally stopped through its transcript", async () => {
    const mounted = await renderPanel({
      subagents: [
        buildSubagent({
          id: "stopped",
          agentThreadId: "stopped",
          transcriptAgentId: "stopped",
          label: "Production review",
          status: "interrupted",
          statusLabel: "Stopped",
          updatedAt: "2026-08-11T10:04:00.000Z",
        }),
      ],
    });

    try {
      const branch = document.querySelector("[data-agent-branch='true']");
      expect(branch?.getAttribute("data-agent-branch-status")).toBe("stopped");
      // Its status dot is the neutral stopped ring, never the red destructive dot.
      const dot = branch?.querySelector("[data-agent-status-dot]");
      expect(dot?.getAttribute("data-agent-status-dot")).toBe("stopped");
      expect(dot?.className).not.toContain("bg-destructive");

      await page.getByRole("button", { name: "Open Production review transcript" }).click();

      await expect.element(page.getByText("Stopped", { exact: true })).toBeVisible();
      await expect.element(page.getByText("Stopped before completion")).toBeVisible();
      expect(
        document.querySelector("[data-subagent-inspector-status='true']")?.className,
      ).not.toContain("text-destructive");
      expect(document.querySelector("[data-subagent-transcript-terminal='true']")).not.toBeNull();
    } finally {
      await mounted.unmount();
    }
  });

  it("drills into a subagent's transcript and comes back to the tree", async () => {
    const mounted = await renderPanel({
      subagents: [buildSubagent({ label: "Router sweep" })],
    });

    try {
      await page.getByRole("button", { name: "Open Router sweep transcript" }).click();

      await expect.element(page.getByText("Walked the route files.")).toBeVisible();
      expect(document.querySelector("[data-agents-panel='drill-in']")).not.toBeNull();

      await page.getByRole("button", { name: "Back to agents" }).click();

      expect(document.querySelector("[data-agents-panel='tree']")).not.toBeNull();
      await expect
        .element(page.getByRole("button", { name: "Open Router sweep transcript" }))
        .toBeVisible();
    } finally {
      await mounted.unmount();
    }
  });

  it("sends a message straight to a live Codex agent from its transcript", async () => {
    sendInputRpcMock.mockResolvedValue({ turnId: "turn-direct" });
    const mounted = await renderPanel({
      subagents: [buildSubagent({ label: "Router sweep" })],
    });

    try {
      await page.getByRole("button", { name: "Open Router sweep transcript" }).click();
      const box = page.getByRole("textbox", { name: "Message this agent" });
      await expect.element(box).toBeVisible();
      await box.fill("Focus on the router first.");
      await userEvent.keyboard("{Enter}");

      await vi.waitFor(() => {
        expect(sendInputRpcMock).toHaveBeenCalledWith({
          environmentId: ENVIRONMENT_ID,
          threadId: THREAD_ID,
          agentId: "agent-1",
          text: "Focus on the router first.",
        });
      });
      // Sent: the line clears for the next message; the reply lands in the transcript.
      await expect.element(box).toHaveValue("");
    } finally {
      await mounted.unmount();
    }
  });

  it("routes a parent-only Codex agent back through the main conversation", async () => {
    transcriptRpcMock.mockResolvedValue({
      entries: [{ role: "assistant", text: "Still working.", toolUses: [] }],
      truncated: false,
      agent: { id: "agent-1", directInput: "parentOnly" },
      offset: 0,
      totalEntries: 1,
    });
    const onMessageThroughParent = vi.fn();
    const mounted = await renderPanel({
      subagents: [buildSubagent({ label: "Router sweep" })],
      onMessageThroughParent,
    });

    try {
      await page.getByRole("button", { name: "Open Router sweep transcript" }).click();
      await expect
        .element(page.getByText("This agent only accepts messages from its parent."))
        .toBeVisible();
      expect(document.querySelector("[data-subagent-input-composer='true']")).toBeNull();

      await page.getByRole("button", { name: "Message through parent" }).click();
      expect(onMessageThroughParent).toHaveBeenCalledWith("Router sweep");
      expect(sendInputRpcMock).not.toHaveBeenCalled();
    } finally {
      await mounted.unmount();
    }
  });

  it("keeps a direct message in place when sending fails", async () => {
    sendInputRpcMock.mockRejectedValue(new Error("Not sent. This agent is no longer available."));
    const mounted = await renderPanel({
      subagents: [buildSubagent({ label: "Router sweep" })],
    });

    try {
      await page.getByRole("button", { name: "Open Router sweep transcript" }).click();
      const box = page.getByRole("textbox", { name: "Message this agent" });
      await box.fill("Check the route again.");
      await userEvent.keyboard("{Enter}");

      await expect
        .element(page.getByRole("alert"))
        .toMatchTextContent("Not sent. This agent is no longer available.");
      await expect.element(box).toHaveValue("Check the route again.");
    } finally {
      await mounted.unmount();
      // The unsent text is kept as this agent's draft; later cases start clean.
      resetSubagentDraftsForTests();
    }
  });

  it("keeps direct input closed when the provider cannot confirm capability", async () => {
    transcriptRpcMock.mockResolvedValue({
      entries: [{ role: "assistant", text: "Still working.", toolUses: [] }],
      truncated: false,
      agent: { id: "agent-1", directInput: "unknown" },
      offset: 0,
      totalEntries: 1,
    });
    const mounted = await renderPanel({
      subagents: [buildSubagent({ label: "Router sweep" })],
    });

    try {
      await page.getByRole("button", { name: "Open Router sweep transcript" }).click();
      await expect
        .element(page.getByText("Direct message availability could not be confirmed."))
        .toBeVisible();
      expect(document.querySelector("[data-subagent-input-composer='true']")).toBeNull();
    } finally {
      await mounted.unmount();
    }
  });

  it("routes a live Claude agent through its parent, which is the only way to reach it", async () => {
    const onMessageThroughParent = vi.fn();
    const mounted = await renderPanel({
      providerLabel: "claudeAgent",
      subagents: [
        buildSubagent({
          label: "Router sweep",
          sessionProvider: ProviderDriverKind.make("claudeAgent"),
        }),
      ],
      onMessageThroughParent,
    });

    try {
      await page.getByRole("button", { name: "Open Router sweep transcript" }).click();
      await expect.element(page.getByText("Walked the route files.")).toBeVisible();
      expect(document.querySelector("[data-subagent-input-composer='true']")).toBeNull();
      await expect
        .element(page.getByText("Claude agents take messages through the agent that started them."))
        .toBeVisible();

      await page.getByRole("button", { name: "Message through parent" }).click();
      expect(onMessageThroughParent).toHaveBeenCalledWith("Router sweep");
      expect(sendInputRpcMock).not.toHaveBeenCalled();
    } finally {
      await mounted.unmount();
    }
  });

  describe("drill-in", () => {
    /** The panel's inspector wiring, in miniature: siblings to switch
     *  between, keyed by agent so each switch remounts the inspector. */
    function InspectorHarness({
      agents,
      initialId,
      threadProviderKind = "codex",
      onMessageThroughParent,
    }: {
      agents: ReadonlyArray<SubagentProgressItem>;
      initialId: string;
      threadProviderKind?: string;
      onMessageThroughParent?: (agentName: string) => void;
    }) {
      const [selectedId, setSelectedId] = useState(initialId);
      const item = agents.find((agent) => agent.agentThreadId === selectedId) ?? agents[0]!;
      const siblings: SubagentInspectorSibling[] = agents.map((agent) => ({
        agentThreadId: agent.agentThreadId!,
        name: agent.label,
        status: agent.status === "waiting" ? "waiting" : "running",
      }));
      return (
        <main style={{ boxSizing: "border-box", height: 640, width: 330 }}>
          <SubagentInspector
            key={item.id}
            environmentId={ENVIRONMENT_ID}
            threadId={THREAD_ID}
            item={item}
            details={deriveSubagentDisplayDetails(item)}
            dismissVariant="back"
            canSendInput={!threadProviderKind.includes("claude")}
            threadProviderKind={threadProviderKind}
            siblings={siblings}
            onSelectSibling={setSelectedId}
            onMessageThroughParent={onMessageThroughParent}
            onClose={vi.fn()}
          />
        </main>
      );
    }

    function buildAgents(count: number): SubagentProgressItem[] {
      return Array.from({ length: count }, (_, index) =>
        buildSubagent({
          id: `agent-${index + 1}`,
          agentThreadId: `agent-${index + 1}`,
          transcriptAgentId: `agent-${index + 1}`,
          label: `Sweep ${index + 1}`,
        }),
      );
    }

    beforeEach(() => {
      resetSubagentDraftsForTests();
    });

    it("keeps each agent's unsent message across a switch to a sibling and back", async () => {
      const mounted = await render(
        <InspectorHarness agents={buildAgents(2)} initialId="agent-1" />,
      );

      try {
        const box = page.getByRole("textbox", { name: "Message this agent" });
        await expect.element(box).toBeVisible();
        await box.fill("Check the router first.");

        await page.getByRole("button", { name: "Next agent" }).click();
        await expect.element(page.getByRole("heading", { name: "Sweep 2" })).toBeVisible();
        await expect.element(box).toHaveValue("");
        await box.fill("Look at the preview.");

        await page.getByRole("button", { name: "Previous agent" }).click();
        await expect.element(page.getByRole("heading", { name: "Sweep 1" })).toBeVisible();
        await expect.element(box).toHaveValue("Check the router first.");

        // A sent message is gone from the draft as well as the field.
        sendInputRpcMock.mockResolvedValue({ turnId: "turn-direct" });
        await box.click();
        await userEvent.keyboard("{Enter}");
        await expect.element(box).toHaveValue("");
        await page.getByRole("button", { name: "Next agent" }).click();
        await expect.element(box).toHaveValue("Look at the preview.");
        await page.getByRole("button", { name: "Previous agent" }).click();
        await expect.element(box).toHaveValue("");
      } finally {
        await mounted.unmount();
      }
    });

    it("keeps a message typed while an earlier send to the same agent is still going", async () => {
      let deliver: (value: { turnId: string }) => void = () => {};
      sendInputRpcMock.mockImplementation(
        () => new Promise<{ turnId: string }>((resolve) => (deliver = resolve)),
      );
      const mounted = await render(
        <InspectorHarness agents={buildAgents(2)} initialId="agent-1" />,
      );

      try {
        const box = page.getByRole("textbox", { name: "Message this agent" });
        await box.fill("First message.");
        await box.click();
        await userEvent.keyboard("{Enter}");
        await expect.element(box).toBeDisabled();

        // Away and back while it is still on its way: still sending, not sendable twice.
        await page.getByRole("button", { name: "Next agent" }).click();
        await expect.element(page.getByRole("heading", { name: "Sweep 2" })).toBeVisible();
        await page.getByRole("button", { name: "Previous agent" }).click();
        await expect.element(page.getByRole("heading", { name: "Sweep 1" })).toBeVisible();
        await expect.element(box).toBeDisabled();
        expect(sendInputRpcMock).toHaveBeenCalledTimes(1);

        deliver({ turnId: "turn-direct" });
        await expect.element(box).toBeEnabled();
        await expect.element(box).toHaveValue("");
        await box.fill("Second message.");
        await page.getByRole("button", { name: "Next agent" }).click();
        await page.getByRole("button", { name: "Previous agent" }).click();
        await expect.element(box).toHaveValue("Second message.");
      } finally {
        await mounted.unmount();
      }
    });

    it("switches between sibling agents from the named menu and with previous and next", async () => {
      const few = await render(<InspectorHarness agents={buildAgents(3)} initialId="agent-1" />);

      try {
        await expect.element(page.getByText("1 of 3")).toBeVisible();
        await page.getByRole("button", { name: "Switch agent (1 of 3)" }).click();
        await page.getByRole("menuitem", { name: "Sweep 3, running" }).click();
        await expect.element(page.getByRole("heading", { name: "Sweep 3" })).toBeVisible();
        await expect.element(page.getByText("3 of 3")).toBeVisible();
      } finally {
        await few.unmount();
      }

      const many = await render(<InspectorHarness agents={buildAgents(8)} initialId="agent-2" />);
      try {
        await expect.element(page.getByText("2 of 8")).toBeVisible();
        await page.getByRole("button", { name: "Next agent" }).click();
        await expect.element(page.getByRole("heading", { name: "Sweep 3" })).toBeVisible();
        await expect.element(page.getByText("3 of 8")).toBeVisible();
        // From the keyboard, focus stays on Next across the switch, so Enter
        // keeps stepping.
        (page.getByRole("button", { name: "Next agent" }).element() as HTMLElement).focus();
        await userEvent.keyboard("{Enter}");
        await expect.element(page.getByText("4 of 8")).toBeVisible();
        await vi.waitFor(() =>
          expect(document.activeElement?.getAttribute("aria-label")).toBe("Next agent"),
        );
        await userEvent.keyboard("{Enter}");
        await expect.element(page.getByText("5 of 8")).toBeVisible();
        for (const position of [4, 3, 2, 1]) {
          await page.getByRole("button", { name: "Previous agent" }).click();
          await expect.element(page.getByText(`${position} of 8`)).toBeVisible();
        }
        await expect.element(page.getByRole("button", { name: "Previous agent" })).toBeDisabled();
      } finally {
        await many.unmount();
      }

      // At the last sibling, Next disables and focus falls back to Previous, not the menu.
      const pair = await render(<InspectorHarness agents={buildAgents(2)} initialId="agent-1" />);
      try {
        (page.getByRole("button", { name: "Next agent" }).element() as HTMLElement).focus();
        await userEvent.keyboard("{Enter}");
        await expect.element(page.getByText("2 of 2")).toBeVisible();
        await vi.waitFor(() =>
          expect(document.activeElement?.getAttribute("aria-label")).toBe("Previous agent"),
        );
      } finally {
        await pair.unmount();
      }
    });

    it("offers a Claude agent's parent only while the agent is live", async () => {
      const onMessageThroughParent = vi.fn();
      const [waiting] = buildAgents(1).map((agent) => ({
        ...agent,
        status: "waiting" as const,
        statusLabel: "Needs approval",
      }));
      const live = await render(
        <InspectorHarness
          agents={[waiting!]}
          initialId="agent-1"
          threadProviderKind="claudeAgent"
          onMessageThroughParent={onMessageThroughParent}
        />,
      );

      try {
        await expect.element(page.getByText("Needs you", { exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Message through parent" }).click();
        expect(onMessageThroughParent).toHaveBeenCalledWith("Sweep 1");
        expect(document.querySelector("[data-subagent-input-composer='true']")).toBeNull();
      } finally {
        await live.unmount();
      }

      const settled = await render(
        <InspectorHarness
          agents={[{ ...waiting!, status: "completed", statusLabel: "Done" }]}
          initialId="agent-1"
          threadProviderKind="claudeAgent"
          onMessageThroughParent={onMessageThroughParent}
        />,
      );
      try {
        await expect.element(page.getByText("Reported back")).toBeVisible();
        expect(document.querySelector("[data-subagent-input-parent-only='true']")).toBeNull();
      } finally {
        await settled.unmount();
      }
    });
  });

  /** The instruction block above the drilled-in thread, if there is one. */
  function drilledInInstructionText(): string | null {
    return (
      document.querySelector("[data-subagent-transcript-instruction='true']")?.textContent ?? null
    );
  }

  function headerObjectiveText(): string | null {
    return document.querySelector("[data-subagent-inspector-goal='true']")?.textContent ?? null;
  }

  it("stands the objective in as the instruction rather than saying it twice", async () => {
    // The default transcript opens on the agent's own work, with no leading
    // message: the shape a forked Codex child arrives in.
    const mounted = await renderPanel({
      subagents: [buildSubagent({ objective: ROUTER_PROMPT })],
    });

    try {
      await page
        .getByRole("button", { name: "Open Sweep the router for panel wiring transcript" })
        .click();
      await expect.element(page.getByText("Walked the route files.")).toBeVisible();

      // A title that is only the prompt's opening still leaves the prompt to show.
      await expect
        .element(page.getByRole("heading", { name: "Sweep the router for panel wiring" }))
        .toBeVisible();
      expect(drilledInInstructionText()).toContain("List every route it touches.");
      expect(headerObjectiveText()).toBeNull();
    } finally {
      await mounted.unmount();
    }
  });

  it("drops the header objective when a leading message already carries it", async () => {
    // A Claude child: its first stored record is the spawn prompt the row's
    // objective was derived from, so the header would only repeat it.
    transcriptRpcMock.mockResolvedValue({
      entries: [
        {
          role: "user",
          text: `${ROUTER_PROMPT} Report back with a list.`,
          toolUses: [],
        },
        { role: "assistant", text: "Walked the route files.", toolUses: [] },
      ],
      truncated: false,
      offset: 0,
      totalEntries: 2,
    });
    const mounted = await renderPanel({
      subagents: [buildSubagent({ objective: ROUTER_PROMPT })],
    });

    try {
      await page
        .getByRole("button", { name: "Open Sweep the router for panel wiring transcript" })
        .click();
      await expect.element(page.getByText(/Report back with a list/)).toBeVisible();

      expect(drilledInInstructionText()).toContain("Report back with a list");
      expect(headerObjectiveText()).toBeNull();
    } finally {
      await mounted.unmount();
    }
  });

  it("keeps the header objective when the instruction says something else", async () => {
    transcriptRpcMock.mockResolvedValue({
      entries: [
        { role: "user", text: "Continue where the last agent stopped.", toolUses: [] },
        { role: "assistant", text: "Walked the route files.", toolUses: [] },
      ],
      truncated: false,
      offset: 0,
      totalEntries: 2,
    });
    const mounted = await renderPanel({
      subagents: [buildSubagent({ objective: ROUTER_PROMPT })],
    });

    try {
      await page
        .getByRole("button", { name: "Open Sweep the router for panel wiring transcript" })
        .click();
      await expect.element(page.getByText("Continue where the last agent stopped.")).toBeVisible();

      expect(headerObjectiveText()).toContain("Sweep the router for panel wiring");
    } finally {
      await mounted.unmount();
    }
  });

  it("titles an agent with its task, and keeps its kind on the quiet line", async () => {
    const onMessageThroughParent = vi.fn();
    const mounted = await renderPanel({
      providerLabel: "claudeAgent",
      onMessageThroughParent,
      subagents: [
        buildSubagent({
          id: "review",
          agentThreadId: "review",
          role: "general-purpose",
          objective: "Review PR #1660",
          model: "opus",
        }),
        buildSubagent({
          id: "explore",
          agentThreadId: "explore",
          role: "Explore",
          objective: "Find where PR checks are read",
          model: "haiku",
        }),
      ],
    });

    try {
      const review = page.getByRole("button", { name: "Open Review PR #1660 transcript" });
      const explore = page.getByRole("button", {
        name: "Open Find where PR checks are read transcript",
      });
      await expect.element(review).toBeVisible();
      // "General purpose" says nothing, so only the model is left.
      expect(review.element().textContent).toMatch(/Opus$/);
      expect(explore.element().textContent).toMatch(/Haiku · Explore$/);

      await review.click();
      await expect.element(page.getByRole("heading", { name: "Review PR #1660" })).toBeVisible();
      await expect.element(page.getByText("Walked the route files.")).toBeVisible();
      // The title already says the task, so neither place below repeats it.
      expect(drilledInInstructionText()).toBeNull();
      expect(headerObjectiveText()).toBeNull();

      await page.getByRole("button", { name: "Message through parent" }).click();
      expect(onMessageThroughParent).toHaveBeenCalledWith("Review PR #1660");
    } finally {
      await mounted.unmount();
    }
  });

  it("says so only when the thread has never run an agent", async () => {
    const mounted = await renderPanel();

    try {
      await expect.element(page.getByText("No agents on this thread yet")).toBeVisible();
      expect(
        document
          .querySelector("[data-agents-panel-empty='true']")
          ?.getAttribute("data-agents-panel-empty-state"),
      ).toBe("never-ran");
    } finally {
      await mounted.unmount();
    }
  });

  it("claims nothing before the thread's data has loaded", async () => {
    const mounted = await renderPanel({ hydrated: false });

    try {
      await expect.element(page.getByRole("region", { name: "Agents" })).toBeInTheDocument();
      expect(document.body.textContent).not.toContain("No agents on this thread yet");
    } finally {
      await mounted.unmount();
    }
  });

  it("waits on an in-flight turn instead of claiming the thread never ran an agent", async () => {
    // The turn is dispatched but the provider has not been handed off yet, so
    // there is nothing to list and agents may still be spawned.
    const mounted = await renderPanel({
      turnInFlight: true,
      turnStartedAt: new Date(Date.now() - 41_000).toISOString(),
    });

    try {
      await expect.element(page.getByText(/^Waiting on Codex\./u)).toBeVisible();
      expect(document.body.textContent).not.toContain("No agents on this thread yet");
      expect(
        document
          .querySelector("[data-agents-panel-empty='true']")
          ?.getAttribute("data-agents-panel-empty-state"),
      ).toBe("waiting");
      // The turn's clock counts from when the turn started, not from the mount.
      expect(document.querySelector("[data-agents-panel-clock='true']")?.textContent).toMatch(
        /^0:4\d$/u,
      );
    } finally {
      await mounted.unmount();
    }
  });

  it("keeps finished agents listed under Earlier once the live items empty", async () => {
    // The turn has settled, so the live source is empty and only the thread's
    // durable history is left. This is the state the panel used to collapse in.
    const mounted = await renderPanel({
      subagents: [],
      history: [
        buildHistoryEntry({
          item: buildSubagent({
            id: "agent-old",
            agentThreadId: "agent-old",
            transcriptAgentId: "agent-old",
            label: "Router sweep",
            status: "completed",
            statusLabel: "Completed",
            model: "claude-opus-5",
            reasoningEffort: "high",
            updatedAt: "2026-08-11T09:00:00.000Z",
          }),
          resultBody: "- The route never mounted the panel.\nMore detail below.",
        }),
      ],
    });

    try {
      await expect.element(page.getByText("Router sweep")).toBeVisible();
      expect(document.querySelector("[data-agents-panel-empty='true']")).toBeNull();
      expect(document.querySelector("[data-agents-panel-earlier='true']")?.textContent).toBe(
        "Earlier1 agent",
      );
      // Report line sits directly under the name with opening markdown stripped.
      const line = document.querySelector("[data-agent-branch-output='true']")?.textContent ?? "";
      expect(line).toBe("The route never mounted the panel.");
    } finally {
      await mounted.unmount();
    }
  });

  it("groups waiting, active, and earlier agents in quiet groups with full-width rows", async () => {
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 330 }}>
        <AgentsPanel
          environmentId={ENVIRONMENT_ID}
          threadId={THREAD_ID}
          subagents={[
            buildSubagent({
              id: "agent-wait",
              agentThreadId: "agent-wait",
              transcriptAgentId: "agent-wait",
              label: "Check migration timing",
              status: "waiting",
              statusLabel: "Wants to run the backfill on a copy of your data",
              model: "claude-opus-5",
              reasoningEffort: "high",
            }),
            buildSubagent({
              label: "Router sweep",
              model: "gpt-5.6-sol",
              liveBody: "Reading the strip's measurements.",
            }),
          ]}
          history={[
            buildHistoryEntry({
              item: buildSubagent({
                id: "agent-old",
                agentThreadId: "agent-old",
                transcriptAgentId: "agent-old",
                label: "Panel audit",
                status: "completed",
                statusLabel: "Completed",
                model: "gpt-5.6-sol",
                reasoningEffort: "high",
                updatedAt: "2026-08-11T09:00:00.000Z",
              }),
              resultBody: "The strip never sized its tabs.",
            }),
          ]}
          providerLabel="codex"
          turnInFlight
          embedded
          onStopBackgroundRun={vi.fn()}
        />
      </main>,
    );

    try {
      await expect.element(page.getByText("Panel audit")).toBeVisible();
      expect(document.querySelector("[data-agents-panel-needs-you-group='true']")).not.toBeNull();
      expect(document.querySelector("[data-agents-panel-active-group='true']")).not.toBeNull();
      expect(document.querySelector("[data-agents-panel-earlier='true']")).not.toBeNull();
      await expect.element(page.getByRole("button", { name: "Review" })).toBeVisible();

      const panel = document.querySelector("[data-agents-panel='tree']")!.getBoundingClientRect();
      const rows = [...document.querySelectorAll("[data-agent-branch='true']")] as HTMLElement[];
      expect(rows).toHaveLength(3);

      // Every live row puts activity first on its output line instead of behind a model prefix.
      const activeOutput = rows[1]!.querySelector(
        "[data-agent-branch-output='true']",
      ) as HTMLElement;
      expect(activeOutput.textContent).toBe("Reading the strip's measurements.");
      expect(getComputedStyle(activeOutput).fontSize).toBe("12px");

      // The time sits near the right edge of the group.
      const time = rows[2]!.querySelector("[data-agent-row-time='true']") as HTMLElement;
      expect(time.textContent).toMatch(/ago$/u);
      expect(panel.right - time.getBoundingClientRect().right).toBeLessThanOrEqual(28);
    } finally {
      await mounted.unmount();
    }
  });

  it("surfaces a waiting child in Needs you and keeps Stop on a waiting background agent", async () => {
    const onStop = vi.fn();
    const stoppable: ThreadBackgroundRunItem = { ...PROVIDER_RUN, id: "provider:wait-run" };
    const mounted = await renderPanel({
      subagents: [
        buildSubagent({
          id: "parent",
          agentThreadId: "parent",
          agentPath: "/root/parent",
          label: "Parent sweep",
          status: "running",
        }),
        buildSubagent({
          id: "child-wait",
          agentThreadId: "child-wait",
          agentPath: "/root/parent/child-wait",
          parentAgentPath: "/root/parent",
          treeDepth: 1,
          spawnCallId: "call-wait",
          label: "Child check",
          status: "waiting",
          statusLabel: "Needs approval",
        }),
      ],
      subagentRuns: new Map([["call-wait", stoppable]]),
      onStopBackgroundRun: onStop,
      turnInFlight: true,
    });

    try {
      const needsYou = document.querySelector("[data-agents-panel-needs-you-group='true']");
      expect(needsYou?.textContent).toContain("Child check");
      expect(needsYou?.textContent).toContain("under Parent sweep");
      await page.getByRole("button", { name: "Stop Child check" }).click({ force: true });
      expect(onStop).toHaveBeenCalledWith(stoppable);
    } finally {
      await mounted.unmount();
    }
  });

  it("gives a background agent's time to Stop on hover, and keeps Stop reachable by keyboard", async () => {
    const onStop = vi.fn();
    const stoppable: ThreadBackgroundRunItem = { ...PROVIDER_RUN, id: "provider:run-1" };
    const mounted = await renderPanel({
      subagents: [
        buildSubagent({ label: "Router sweep", spawnCallId: "call-1", isBackgrounded: true }),
      ],
      subagentRuns: new Map([["call-1", stoppable]]),
      onStopBackgroundRun: onStop,
    });

    try {
      await expect.element(page.getByText("Router sweep")).toBeVisible();
      const stop = page.getByRole("button", { name: "Stop Router sweep" });
      const time = document.querySelector("[data-agent-row-time='true']") as HTMLElement;
      // The pointer may still rest where the last case left it.
      await userEvent.unhover(page.getByRole("button", { name: "Open Router sweep transcript" }));
      expect(window.matchMedia("(hover: hover)").matches).toBe(true);
      await vi.waitFor(() => expect(getComputedStyle(stop.element()).opacity).toBe("0"));
      expect(getComputedStyle(time).visibility).toBe("visible");

      await page.getByRole("button", { name: "Open Router sweep transcript" }).hover();
      await vi.waitFor(() => {
        expect(getComputedStyle(stop.element()).opacity).toBe("1");
        expect(getComputedStyle(time).visibility).toBe("hidden");
      });
      // In the time's place, not beside it.
      const stopBox = stop.element().getBoundingClientRect();
      const timeBox = time.getBoundingClientRect();
      expect(stopBox.right).toBeGreaterThanOrEqual(timeBox.right - 1);
      expect(stopBox.left).toBeLessThanOrEqual(timeBox.right);

      // Never `display: none`, so Tab still lands on it.
      (stop.element() as HTMLElement).focus();
      expect(document.activeElement).toBe(stop.element());
      await userEvent.keyboard("{Enter}");
      expect(onStop).toHaveBeenCalledWith(stoppable);
    } finally {
      await mounted.unmount();
    }
  });

  it("opens the agent that needs you from the turn line", async () => {
    const mounted = await renderPanel({
      subagents: [
        buildSubagent({ label: "Router sweep" }),
        buildSubagent({
          id: "agent-ask",
          agentThreadId: "agent-ask",
          transcriptAgentId: "agent-ask",
          label: "Migration writer",
          status: "waiting",
          statusLabel: "Needs approval",
        }),
      ],
      turnInFlight: true,
    });

    try {
      await page.getByRole("button", { name: "1 needs you" }).click();
      await vi.waitFor(() => {
        expect(document.querySelector("[data-agents-panel='drill-in']")).not.toBeNull();
      });
      expect(document.querySelector("[data-agents-panel='drill-in']")?.textContent).toContain(
        "Migration writer",
      );
    } finally {
      await mounted.unmount();
    }
  });

  it("folds Earlier to three rows and unfolds cleanly on click", async () => {
    const history = Array.from({ length: 6 }, (_, index) =>
      buildHistoryEntry({
        item: buildSubagent({
          id: `old-${index}`,
          agentThreadId: `old-${index}`,
          transcriptAgentId: `old-${index}`,
          label: `Old sweep ${index}`,
          status: "completed",
          statusLabel: "Completed",
          updatedAt: `2026-08-11T09:0${index}:00.000Z`,
        }),
      }),
    );
    const mounted = await renderPanel({ history });

    try {
      await expect.element(page.getByText("Old sweep 5")).toBeVisible();
      const agentRows = () => document.querySelectorAll("[data-agent-branch='true']").length;
      expect(agentRows()).toBe(3);

      await page.getByRole("button", { name: "Show 3 more" }).click();
      await expect.element(page.getByText("Old sweep 0")).toBeVisible();
      expect(agentRows()).toBe(6);

      await page.getByRole("button", { name: "Show fewer" }).click();
      await vi.waitFor(() => expect(agentRows()).toBe(3));
    } finally {
      await mounted.unmount();
    }
  });

  it("orders the history newest first and drills into a history-only agent", async () => {
    const mounted = await renderPanel({
      subagents: [],
      history: [
        buildHistoryEntry({
          item: buildSubagent({
            id: "agent-older",
            agentThreadId: "agent-older",
            transcriptAgentId: "agent-older",
            label: "Older sweep",
            status: "completed",
            statusLabel: "Completed",
            updatedAt: "2026-08-11T08:00:00.000Z",
          }),
        }),
        buildHistoryEntry({
          item: buildSubagent({
            id: "agent-newer",
            agentThreadId: "agent-newer",
            transcriptAgentId: "agent-newer",
            label: "Newer sweep",
            status: "completed",
            statusLabel: "Completed",
            updatedAt: "2026-08-11T09:30:00.000Z",
          }),
        }),
      ],
    });

    try {
      await expect.element(page.getByText("Newer sweep")).toBeVisible();
      const order = [...document.querySelectorAll("[data-agent-branch='true']")]
        .map((row) => row.textContent ?? "")
        .join("|");
      expect(order.indexOf("Newer sweep")).toBeLessThan(order.indexOf("Older sweep"));

      // A receipt for a long-finished agent has to resolve against the history,
      // which is the only place that agent still exists.
      await page.getByRole("button", { name: "Open Older sweep transcript" }).click();
      await expect.element(page.getByText("Walked the route files.")).toBeVisible();
      expect(document.querySelector("[data-agents-panel='drill-in']")).not.toBeNull();
    } finally {
      await mounted.unmount();
    }
  });

  it("lets a live agent win over its own history record", async () => {
    const mounted = await renderPanel({
      subagents: [buildSubagent({ label: "Router sweep", telemetry: null })],
      history: [
        buildHistoryEntry({
          item: buildSubagent({ label: "Router sweep", status: "completed" }),
          resultBody: "Done.",
        }),
      ],
    });

    try {
      const rows = [...document.querySelectorAll("[data-agent-branch='true']")];
      expect(rows.length).toBe(1);
      expect(rows[0]?.getAttribute("data-agent-branch-status")).toBe("running");
      expect(document.querySelector("[data-agents-panel-earlier='true']")).toBeNull();
    } finally {
      await mounted.unmount();
    }
  });

  it("folds a tool run in the drilled-in transcript into the chat's plain lines", async () => {
    transcriptRpcMock.mockResolvedValue({
      entries: [
        { role: "assistant", text: "Looking for the handler.", toolUses: [] },
        {
          role: "assistant",
          text: "",
          toolUses: [
            { name: "Read", summary: "src/router.ts" },
            { name: "Read", summary: "src/preview.ts" },
            { name: "Read", summary: "src/app.ts" },
            { name: "Edit", summary: "src/router.ts" },
          ],
          at: "2026-08-11T10:00:00.000Z",
        },
        {
          role: "assistant",
          text: "",
          toolUses: [{ name: "Bash", summary: "pnpm test", description: "Run the router tests" }],
          at: "2026-08-11T10:01:10.000Z",
        },
        { role: "assistant", text: "Fixed it.", toolUses: [] },
      ],
      truncated: false,
      offset: 0,
      totalEntries: 4,
    });

    const mounted = await renderPanel({
      subagents: [
        buildSubagent({ label: "Router sweep", status: "completed", statusLabel: "Completed" }),
      ],
    });

    try {
      await page.getByRole("button", { name: "Open Router sweep transcript" }).click();

      // The agent's prose always renders; the machinery between it does not.
      await expect.element(page.getByText("Looking for the handler.")).toBeVisible();
      await expect.element(page.getByText("Fixed it.")).toBeVisible();

      // The agent wrote after the run, so the run reads as one line.
      const fold = page.getByRole("button", {
        name: "Read 3 files · edited 1 file · tests passed",
      });
      await expect.element(fold).toHaveAttribute("aria-expanded", "false");
      expect(document.querySelector("[data-activity-summary='true']")).toBeNull();
      await fold.click();

      // Opened, the looking around folds; the edit and the test run get lines
      // of their own.
      const summary = page.getByRole("button", { name: "Read 3 files", exact: true });
      await expect.element(summary).toHaveAttribute("aria-expanded", "false");
      await expect.element(page.getByText("Edited router.ts")).toBeVisible();
      await expect.element(page.getByText("Tests passed", { exact: true })).toBeVisible();
      expect(document.querySelector("[data-activity-steps='true']")).toBeNull();

      await summary.click();

      await expect.element(summary).toHaveAttribute("aria-expanded", "true");
      await expect.element(page.getByText("Read preview.ts")).toBeVisible();
    } finally {
      await mounted.unmount();
    }
  });

  it("folds even a short tool run into one line that opens on request", async () => {
    transcriptRpcMock.mockResolvedValue({
      entries: [
        { role: "assistant", text: "Checking two things.", toolUses: [] },
        {
          role: "assistant",
          text: "",
          toolUses: [
            { name: "Read", summary: "a.ts" },
            { name: "Grep", summary: "handler in src" },
          ],
        },
      ],
      truncated: false,
      offset: 0,
      totalEntries: 2,
    });

    const mounted = await renderPanel({
      subagents: [
        buildSubagent({ label: "Router sweep", status: "completed", statusLabel: "Completed" }),
      ],
    });

    try {
      await page.getByRole("button", { name: "Open Router sweep transcript" }).click();
      await expect.element(page.getByText("Checking two things.")).toBeVisible();

      // The run is folded, not inlined, and its steps only arrive on request.
      const summary = page.getByRole("button", { name: "Read a.ts and searched once" });
      await expect.element(summary).toBeVisible();
      expect(document.querySelector("[data-activity-steps='true']")).toBeNull();

      await summary.click();
      await expect.element(page.getByText("Searched for handler")).toBeVisible();
    } finally {
      await mounted.unmount();
    }
  });

  it("bridges child activity the provider transcript omits into one plain group", async () => {
    transcriptRpcMock.mockResolvedValue({
      entries: [{ role: "assistant", text: "I am checking the route.", toolUses: [] }],
      truncated: false,
      offset: 0,
      totalEntries: 1,
    });
    const workEntries: WorkLogEntry[] = [
      {
        id: "command-1",
        createdAt: "2026-08-13T20:30:00.000Z",
        completedAt: "2026-08-13T20:30:02.000Z",
        label: "Ran command",
        command: "rg -n handler apps/web",
        rawCommand: "rg -n handler apps/web",
        outputPreview: "apps/web/router.ts:42",
        tone: "tool",
        itemType: "command_execution",
        executionState: "completed",
        sourceAgentThreadId: "agent-1",
        toolCallId: "call-1",
      },
      {
        id: "command-2",
        createdAt: "2026-08-13T20:30:05.000Z",
        label: "Ran command",
        command: "vp run typecheck",
        rawCommand: "vp run typecheck",
        tone: "tool",
        itemType: "command_execution",
        executionState: "running",
        sourceAgentThreadId: "agent-1",
        toolCallId: "call-2",
      },
    ];
    publishAgentsPanelActivitySource({
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("another-thread"),
      workEntries: workEntries.slice(0, 1),
    });
    const mounted = await renderPanel({
      subagents: [buildSubagent({ label: "Router sweep" })],
    });

    try {
      await page.getByRole("button", { name: "Open Router sweep transcript" }).click();
      await expect.element(page.getByText("I am checking the route.")).toBeVisible();
      expect(document.querySelector("[data-subagent-transcript-activity='true']")).toBeNull();

      publishAgentsPanelActivitySource({
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
        workEntries: workEntries.slice(0, 1),
      });

      const summary = page.getByRole("button", { name: "Searched for handler" });
      await expect.element(summary).toBeVisible();

      publishAgentsPanelActivitySource({
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
        workEntries,
      });
      // The running typecheck is left to the live line; only settled steps fold.
      await expect
        .element(page.getByRole("button", { name: "Searched for handler" }))
        .toBeVisible();
      expect(document.body.textContent).not.toContain("Typecheck passed");
      expect(document.querySelector("[data-subagent-transcript-live-step='true']")).not.toBeNull();

      await summary.click();
      await expect.element(page.getByText("apps/web/router.ts:42")).toBeVisible();
    } finally {
      await mounted.unmount();
    }
  });

  it("marks each agent with the provider that runs it, else the thread's", async () => {
    // A Claude thread: one agent with nothing on record, and one it launched as
    // `codex exec`, which Codex runs.
    const mounted = await renderPanel({
      subagents: [
        buildSubagent({ label: "Router sweep" }),
        buildSubagent({
          id: "codex-exec:run-1",
          agentThreadId: "codex-exec:run-1",
          label: "Codex review",
          agentProvider: ProviderDriverKind.make("codex"),
          sessionProvider: ProviderDriverKind.make("claudeAgent"),
        }),
      ],
      providerLabel: "claudeAgent",
    });

    try {
      await expect.element(page.getByText("Codex review")).toBeVisible();

      const markOf = (name: string) =>
        [...document.querySelectorAll("[data-agent-branch='true']")]
          .find((row) => row.textContent?.includes(name))
          ?.querySelector("[data-agent-branch-provider='true'] svg")
          ?.getAttribute("class") ?? "";
      // Claude's mark is its brand orange; Codex's follows the text color.
      expect(markOf("Router sweep")).toContain("fill-[#d97757]");
      expect(markOf("Codex review")).toContain("dark:fill-white");
      expect(markOf("Codex review")).not.toContain("fill-[#d97757]");
    } finally {
      await mounted.unmount();
    }
  });

  it("keeps the sidebar's tab strip above a drilled-in transcript", async () => {
    const onSelectTab = vi.fn();
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 330 }}>
        <ChatRightPanel
          openTabs={["sourceControl", "agents"]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab="agents"
          onSelectTab={onSelectTab}
          onCloseTab={vi.fn()}
        >
          <AgentsPanel
            environmentId={ENVIRONMENT_ID}
            threadId={THREAD_ID}
            subagents={[buildSubagent({ label: "Router sweep" })]}
            providerLabel="codex"
            embedded
            onStopBackgroundRun={vi.fn()}
          />
        </ChatRightPanel>
      </main>,
    );

    try {
      await page.getByRole("button", { name: "Open Router sweep transcript" }).click();
      await expect.element(page.getByText("Walked the route files.")).toBeVisible();
      expect(document.querySelector("[data-agents-panel='drill-in']")).not.toBeNull();

      // The tabs stay reachable from inside the transcript.
      const sourceTab = page.getByRole("tab", { name: "Source" });
      await expect.element(sourceTab).toBeVisible();
      await sourceTab.click();
      expect(onSelectTab).toHaveBeenCalledWith("sourceControl");
    } finally {
      await mounted.unmount();
    }
  });

  it("shows the launcher as flat rows on the panel gutter, and opens one from a row", async () => {
    const onSelectTab = vi.fn();
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 330 }}>
        <ChatRightPanel
          openTabs={[]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab={null}
          onSelectTab={onSelectTab}
          onCloseTab={vi.fn()}
        >
          <div data-testid="never-rendered" />
        </ChatRightPanel>
      </main>,
    );

    try {
      await expect.element(page.getByText("Working tree changes on this branch.")).toBeVisible();
      await expect.element(page.getByText("Subagents and background runs.")).toBeVisible();
      // No tab is open, so no surface is mounted behind the launcher.
      expect(document.querySelector("[data-testid='never-rendered']")).toBeNull();

      const panel = document
        .querySelector("[data-chat-right-panel='true']")!
        .getBoundingClientRect();
      const rows = [
        ...document.querySelectorAll("[data-right-panel-launcher-row]"),
      ] as HTMLElement[];
      expect(rows).toHaveLength(3);
      // "Open a panel" sits on the same gutter the rows do.
      const sectionLabelText = document.querySelector(
        "[data-right-panel-launcher='true'] span.truncate",
      )!;
      const labelLeft = sectionLabelText.getBoundingClientRect().left - panel.left;
      expect(labelLeft).toBeCloseTo(12, 0);

      for (const row of rows) {
        const box = row.getBoundingClientRect();
        // Full-width rows in the left sidebar's rhythm, not a grid of tiles: the
        // row spans the panel and its own height is a row's, not a card's.
        expect(Math.round(box.width)).toBe(Math.round(panel.width));
        expect(box.height).toBeGreaterThanOrEqual(38);
        expect(box.height).toBeLessThanOrEqual(46);
        // Nothing boxed: structure comes from the dividers between rows.
        expect(getComputedStyle(row).borderTopWidth).toBe("0px");
        expect(getComputedStyle(row).borderRadius).toBe("0px");
        // Row content opens on the panel's one gutter, level with the label.
        const icon = row.firstElementChild as HTMLElement;
        expect(icon.getBoundingClientRect().left - panel.left).toBeCloseTo(labelLeft, 0);
        // A description is read, not guessed at: it fits its line whole.
        const description = row.querySelector("span > span:last-child") as HTMLElement;
        expect(description.textContent).toMatch(/\.$/u);
        expect(description.scrollWidth).toBeLessThanOrEqual(description.clientWidth + 1);
      }

      (document.querySelector("[data-right-panel-launcher-row='diff']") as HTMLElement).click();
      expect(onSelectTab).toHaveBeenCalledWith("diff");
    } finally {
      await mounted.unmount();
    }
  });

  it("dims the launcher rows whose surfaces are empty, and opens them anyway", async () => {
    const onSelectTab = vi.fn();
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 330 }}>
        <ChatRightPanel
          openTabs={[]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab={null}
          launcherSurfaceStates={buildRightPanelLauncherStates({
            workingTreeFileCount: 0,
            reviewableTurnCount: 0,
            diffHasExplicitTarget: false,
            agents: { subagents: [], history: [] },
          })}
          onSelectTab={onSelectTab}
          onCloseTab={vi.fn()}
        >
          <div data-testid="never-rendered" />
        </ChatRightPanel>
      </main>,
    );

    try {
      await expect.element(page.getByText("No uncommitted changes.")).toBeVisible();
      await expect.element(page.getByText("No changes to review.")).toBeVisible();
      await expect.element(page.getByText("No agents yet.")).toBeVisible();

      const rows = [
        ...document.querySelectorAll("[data-right-panel-launcher-row]"),
      ] as HTMLElement[];
      const foregroundLabel = getComputedStyle(document.body).color;
      // Source is never dimmed by a clean tree -- branching, committing and
      // opening a pull request are all reasons to go there with nothing
      // changed -- so only the two surfaces that really are empty are.
      const dimmedRows = rows.filter(
        (row) => row.dataset.rightPanelLauncherRow !== "sourceControl",
      );
      expect(dimmedRows).toHaveLength(2);
      expect(
        rows.find((row) => row.dataset.rightPanelLauncherRow === "sourceControl")?.dataset
          .rightPanelLauncherRowEmpty,
      ).toBeUndefined();
      for (const row of dimmedRows) {
        expect(row.dataset.rightPanelLauncherRowEmpty).toBe("true");
        // Dimmed, not disabled: nothing here says the row cannot be used.
        expect(row.hasAttribute("disabled")).toBe(false);
        expect(row.getAttribute("aria-disabled")).toBeNull();
        expect(getComputedStyle(row).pointerEvents).not.toBe("none");
        expect(getComputedStyle(row).textDecorationLine).toBe("none");
        const label = row.querySelector("span > span:first-child") as HTMLElement;
        expect(getComputedStyle(label).color).not.toBe(foregroundLabel);
      }

      // Every dimmed row still opens its surface.
      for (const row of rows) {
        row.click();
      }
      expect(onSelectTab.mock.calls.map((call) => call[0])).toEqual([
        "sourceControl",
        "diff",
        "agents",
      ]);
    } finally {
      await mounted.unmount();
    }
  });

  it("reports the working tree and the thread's agents on the launcher's rows", async () => {
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 330 }}>
        <ChatRightPanel
          openTabs={[]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab={null}
          launcherSurfaceStates={buildRightPanelLauncherStates({
            workingTreeFileCount: 12,
            reviewableTurnCount: 4,
            diffHasExplicitTarget: false,
            agents: {
              subagents: [buildSubagent({ label: "Router sweep" })],
              history: [
                buildHistoryEntry({
                  item: buildSubagent({
                    id: "old",
                    agentThreadId: "agent-old",
                    status: "completed",
                  }),
                }),
              ],
            },
          })}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
        >
          <div data-testid="never-rendered" />
        </ChatRightPanel>
      </main>,
    );

    try {
      // Source and Diff open onto the same working tree, so they report it alike.
      await expect.element(page.getByText("12 files changed.").first()).toBeVisible();
      expect(document.querySelectorAll("[data-right-panel-launcher-row-empty]")).toHaveLength(0);
      await expect.element(page.getByText("1 of 2 agents running.")).toBeVisible();

      for (const row of [
        ...document.querySelectorAll("[data-right-panel-launcher-row]"),
      ] as HTMLElement[]) {
        // A count is read, not guessed at: it fits its line whole at 330px.
        const description = row.querySelector("span > span:last-child") as HTMLElement;
        expect(description.scrollWidth).toBeLessThanOrEqual(description.clientWidth + 1);
      }
    } finally {
      await mounted.unmount();
    }
  });

  it("never dims a Diff tab that is pointed at a file, even on a clean tree", async () => {
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 330 }}>
        <ChatRightPanel
          openTabs={["diff"]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab={null}
          launcherSurfaceStates={buildRightPanelLauncherStates({
            workingTreeFileCount: 0,
            reviewableTurnCount: 0,
            diffHasExplicitTarget: true,
            agents: { subagents: [], history: [] },
          })}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
        >
          <div data-testid="never-rendered" />
        </ChatRightPanel>
      </main>,
    );

    try {
      const diffRow = document.querySelector(
        "[data-right-panel-launcher-row='diff']",
      ) as HTMLElement;
      expect(diffRow.dataset.rightPanelLauncherRowEmpty).toBeUndefined();
      await expect.element(page.getByText("Review this thread's diff.")).toBeVisible();
      // The tree really is clean, and Source reports that without dimming for it.
      expect(
        (document.querySelector("[data-right-panel-launcher-row='sourceControl']") as HTMLElement)
          .dataset.rightPanelLauncherRowEmpty,
      ).toBeUndefined();
    } finally {
      await mounted.unmount();
    }
  });

  it("keeps Diff lit after a commit, when only the working tree went quiet", async () => {
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 330 }}>
        <ChatRightPanel
          openTabs={[]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab={null}
          launcherSurfaceStates={buildRightPanelLauncherStates({
            workingTreeFileCount: 0,
            reviewableTurnCount: 6,
            diffHasExplicitTarget: false,
            agents: { subagents: [], history: [] },
          })}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
        >
          <div data-testid="never-rendered" />
        </ChatRightPanel>
      </main>,
    );

    try {
      const diffRow = document.querySelector(
        "[data-right-panel-launcher-row='diff']",
      ) as HTMLElement;
      expect(diffRow.dataset.rightPanelLauncherRowEmpty).toBeUndefined();
      // The longest line the launcher can produce still fits its row whole.
      const description = diffRow.querySelector("span > span:last-child") as HTMLElement;
      expect(description.textContent).toBe("No uncommitted changes, 6 turns to review.");
      expect(description.scrollWidth).toBeLessThanOrEqual(description.clientWidth + 1);
      // Source reports the quiet tree, and stays lit for the branch and commit
      // controls that are the reason to open it after a commit.
      expect(
        (document.querySelector("[data-right-panel-launcher-row='sourceControl']") as HTMLElement)
          .dataset.rightPanelLauncherRowEmpty,
      ).toBeUndefined();
    } finally {
      await mounted.unmount();
    }
  });

  it("offers every surface in the + menu and marks the ones already open", async () => {
    const onSelectTab = vi.fn();
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 330 }}>
        <ChatRightPanel
          openTabs={["agents"]}
          availableTabs={["sourceControl", "agents"]}
          activeTab="agents"
          onSelectTab={onSelectTab}
          onCloseTab={vi.fn()}
        >
          <div />
        </ChatRightPanel>
      </main>,
    );

    try {
      await page.getByRole("button", { name: "Open panel" }).click();

      const sourceItem = await vi.waitFor(() => {
        const item = document.querySelector("[data-right-panel-menu-tab='sourceControl']");
        if (!item) throw new Error("The + menu never listed Source.");
        return item as HTMLElement;
      });
      // Diff is not a surface this thread has, so it is absent entirely.
      expect(document.querySelector("[data-right-panel-menu-tab='diff']")).toBeNull();
      // An already-open surface stays listed, marked, and focuses its tab.
      expect(
        document
          .querySelector("[data-right-panel-menu-tab='agents']")
          ?.getAttribute("data-right-panel-menu-tab-open"),
      ).toBe("true");
      expect(sourceItem.getAttribute("data-right-panel-menu-tab-open")).toBeNull();

      sourceItem.click();
      expect(onSelectTab).toHaveBeenCalledWith("sourceControl");
    } finally {
      await mounted.unmount();
    }
  });

  it("dims an empty Diff entry in the + menu without disabling it", async () => {
    const onSelectTab = vi.fn();
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 330 }}>
        <ChatRightPanel
          openTabs={["sourceControl"]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab="sourceControl"
          launcherSurfaceStates={buildRightPanelLauncherStates({
            workingTreeFileCount: 0,
            reviewableTurnCount: 0,
            diffHasExplicitTarget: false,
            agents: {
              subagents: [buildSubagent({ label: "Router sweep" })],
              history: [],
            },
          })}
          onSelectTab={onSelectTab}
          onCloseTab={vi.fn()}
        >
          <div />
        </ChatRightPanel>
      </main>,
    );

    try {
      await page.getByRole("button", { name: "Open panel" }).click();

      const diffItem = await vi.waitFor(() => {
        const item = document.querySelector("[data-right-panel-menu-tab='diff']");
        if (!item) throw new Error("The + menu never listed Diff.");
        return item as HTMLElement;
      });
      const agentsItem = document.querySelector(
        "[data-right-panel-menu-tab='agents']",
      ) as HTMLElement;

      expect(diffItem.dataset.rightPanelMenuTabEmpty).toBe("true");
      expect(agentsItem.dataset.rightPanelMenuTabEmpty).toBeUndefined();
      expect(getComputedStyle(diffItem).color).not.toBe(getComputedStyle(agentsItem).color);
      // Empty is only a visual state: opening Diff still reaches its own empty
      // surface, where the fuller explanation belongs.
      expect(diffItem.hasAttribute("disabled")).toBe(false);
      expect(diffItem.getAttribute("aria-disabled")).toBeNull();
      expect(getComputedStyle(diffItem).pointerEvents).not.toBe("none");

      diffItem.click();
      expect(onSelectTab).toHaveBeenCalledWith("diff");
    } finally {
      await mounted.unmount();
    }
  });

  it("labels every tab while they fit, and drops all the labels rather than scrolling", async () => {
    // Both panel widths that matter -- the 330px default and the 272px floor --
    // and each of them twice: as the panel has the row to itself, and with the
    // row padded clear of the Windows controls cluster (~154px), which is the
    // tightest this strip ever gets and the case that used to lose sight of the
    // tab you came from behind a scroll. Which side of the boundary a width falls
    // on is measured, not assumed; the point is that both behaviours hold.
    for (const width of [330, 272]) {
      const mounted = await render(
        <main style={{ boxSizing: "border-box", height: 640, width }}>
          <ChatRightPanel
            openTabs={["sourceControl", "diff", "agents"]}
            availableTabs={["sourceControl", "diff", "agents"]}
            activeTab="agents"
            onSelectTab={vi.fn()}
            onCloseTab={vi.fn()}
          >
            <div />
          </ChatRightPanel>
        </main>,
      );

      try {
        await expect.element(page.getByRole("tab", { name: "Source" })).toBeVisible();
        const strip = document.querySelector("[data-right-panel-strip='true']") as HTMLElement;
        const row = document.querySelector("[data-right-panel-tabs-row='true']") as HTMLElement;
        const viewport = row.querySelector('[data-slot="scroll-area-viewport"]') as HTMLElement;
        const plus = document.querySelector("[data-right-panel-add-tab='true']") as HTMLElement;
        const mode = () => strip.getAttribute("data-right-panel-strip-mode");
        const tabs = () =>
          [...document.querySelectorAll("[data-right-panel-tab]")] as HTMLElement[];
        const expectPlusUsable = () => {
          const box = plus.getBoundingClientRect();
          const usableRight =
            row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight);
          expect(box.right).toBeLessThanOrEqual(usableRight + 0.5);
          const hit = document.elementFromPoint(
            (box.left + box.right) / 2,
            (box.top + box.bottom) / 2,
          );
          expect(plus.contains(hit)).toBe(true);
        };

        // The panel with the row to itself: three whole labels, nothing scrolling,
        // and the + parked directly after the last tab rather than out at the edge.
        // True at the floor as well as the default -- collapsing is not a width
        // threshold, it is whether these particular labels fit.
        expect(mode()).toBe("labels");
        const labelledHeight = strip.getBoundingClientRect().height;
        const labelledWidths = tabs().map((tab) => Math.round(tab.getBoundingClientRect().width));
        expect(
          [...document.querySelectorAll("[data-right-panel-tab] [role='tab']")].map(
            (tab) => tab.textContent,
          ),
        ).toEqual(["Source", "Diff", "Agents"]);
        for (const tab of tabs()) {
          const label = tab.querySelector("[data-right-panel-tab-label]") as HTMLElement;
          expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth + 1);
          expect(getComputedStyle(label).textOverflow).toBe("clip");
        }
        expect(viewport.scrollWidth - viewport.clientWidth).toBe(0);
        expect(
          plus.getBoundingClientRect().left - tabs().at(-1)!.getBoundingClientRect().right,
        ).toBeLessThan(8);
        expectPlusUsable();

        // Now the row the window controls take their cut of. Two labelled tabs
        // already do not fit; the answer is every label, not a scrollbar.
        row.style.paddingRight = "154px";
        await vi.waitFor(() => {
          if (mode() !== "icons") {
            throw new Error("The strip never collapsed its labels.");
          }
        });

        // All of them, not just the inactive ones: one labelled tab beside two
        // glyphs reads as three different kinds of thing.
        expect(document.querySelectorAll("[data-right-panel-tab-label]")).toHaveLength(0);
        expect(document.querySelectorAll("[data-right-panel-tab-icon-only='true']")).toHaveLength(
          3,
        );
        // And nothing is abbreviated on the way: the name is a tooltip, or nowhere.
        expect(
          tabs().map((tab) => tab.querySelector("[role='tab']")!.getAttribute("aria-label")),
        ).toEqual(["Source", "Diff", "Agents"]);
        for (const tab of tabs()) {
          const box = tab.getBoundingClientRect();
          // Square-ish: the glyph and its padding, nothing else.
          expect(box.width).toBeGreaterThanOrEqual(24);
          expect(box.width).toBeLessThanOrEqual(34);
          expect(Math.abs(box.width - box.height)).toBeLessThanOrEqual(6);
          expect(tab.scrollWidth).toBeLessThanOrEqual(tab.clientWidth + 1);
        }
        const iconWidths = tabs().map((tab) => Math.round(tab.getBoundingClientRect().width));
        const total = (widths: ReadonlyArray<number>) =>
          widths.reduce((sum, next) => sum + next, 0);
        expect(total(iconWidths)).toBeLessThan(total(labelledWidths));
        // The + is still the anchored, clickable control it was, and the strip is
        // the same height: collapsing is a width decision, not a layout one.
        expectPlusUsable();
        expect(strip.getBoundingClientRect().height).toBeCloseTo(labelledHeight, 1);

        // Give the room back and the labels come back with it, unchanged.
        row.style.paddingRight = "";
        await vi.waitFor(() => {
          if (mode() !== "labels") {
            throw new Error("The strip never put its labels back.");
          }
        });
        expect(tabs().map((tab) => Math.round(tab.getBoundingClientRect().width))).toEqual(
          labelledWidths,
        );
      } finally {
        await mounted.unmount();
      }
    }
  });

  it("crosses the label boundary once per crossing rather than oscillating on it", async () => {
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 420 }}>
        <ChatRightPanel
          openTabs={["sourceControl", "diff", "agents"]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab="agents"
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
        >
          <div />
        </ChatRightPanel>
      </main>,
    );

    try {
      await expect.element(page.getByRole("tab", { name: "Source" })).toBeVisible();
      const strip = document.querySelector("[data-right-panel-strip='true']") as HTMLElement;
      const row = document.querySelector("[data-right-panel-tabs-row='true']") as HTMLElement;
      const mode = () => strip.getAttribute("data-right-panel-strip-mode");
      // The boundary is computed from the strip's own inputs -- the labelled row
      // it measures against and the width the anchored controls take out of the
      // row -- rather than guessed at, so this test does not encode a font.
      const labelled = (row.querySelector("[data-right-panel-tabs-measure='true']") as HTMLElement)
        .offsetWidth;
      const actions = (row.querySelector("[data-right-panel-strip-actions='true']") as HTMLElement)
        .offsetWidth;
      const paddingLeaving = (available: number) =>
        `${row.clientWidth - parseFloat(getComputedStyle(row).paddingLeft) - actions - available}px`;
      const settle = () => nextFrames(3);

      let flips = 0;
      const observer = new MutationObserver(() => {
        flips += 1;
      });
      observer.observe(strip, { attributeFilter: ["data-right-panel-strip-mode"] });
      try {
        expect(mode()).toBe("labels");

        // Four pixels short: the labels go, once.
        row.style.paddingRight = paddingLeaving(labelled - 4);
        await vi.waitFor(() => {
          if (mode() !== "icons") {
            throw new Error("The strip never collapsed its labels.");
          }
        });
        expect(flips).toBe(1);

        // Four pixels back the other way -- a drag jittering on the boundary.
        // They fit again by the strict measure, and the strip stays put anyway:
        // that gap is the hysteresis, and it is what stops the flicker.
        row.style.paddingRight = paddingLeaving(labelled + 4);
        await settle();
        expect(mode()).toBe("icons");
        expect(flips).toBe(1);

        // Real headroom does bring them back, and once.
        row.style.paddingRight = paddingLeaving(labelled + 20);
        await vi.waitFor(() => {
          if (mode() !== "labels") {
            throw new Error("Real headroom never brought the labels back.");
          }
        });
        await settle();
        expect(flips).toBe(2);
      } finally {
        observer.disconnect();
      }
    } finally {
      await mounted.unmount();
    }
  });

  it("names an icon-only tab with a styled tooltip that arrives with the pointer", async () => {
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 200 }}>
        <ChatRightPanel
          openTabs={["sourceControl", "diff", "agents"]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab="agents"
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
        >
          <div />
        </ChatRightPanel>
      </main>,
    );

    try {
      const strip = await vi.waitFor(() => {
        const found = document.querySelector("[data-right-panel-strip='true']");
        if (found?.getAttribute("data-right-panel-strip-mode") !== "icons") {
          throw new Error("The strip never collapsed to icons at 200px.");
        }
        return found as HTMLElement;
      });
      const tabButton = strip.querySelector(
        "[data-right-panel-tab='diff'] [role='tab']",
      ) as HTMLElement;
      // The app's own tooltip, not the unstyled OS one a `title` would give.
      expect(tabButton.getAttribute("title")).toBeNull();

      await page.getByRole("tab", { name: "Diff" }).hover();
      // No dwell: on a tab with no label, waiting reads as an unnamed control.
      const tooltip = await vi.waitFor(() => {
        const popup = document.querySelector('[data-slot="tooltip-popup"]');
        if (popup === null) {
          throw new Error("Hovering an icon-only tab never named it.");
        }
        return popup as HTMLElement;
      });
      expect(tooltip.textContent).toBe("Diff");
      // The marker the labelled-tab test below looks for.
      expect(strip.querySelector("[data-slot='tooltip-trigger']")).not.toBeNull();
    } finally {
      await mounted.unmount();
    }
  });

  it("leaves a labelled tab's name on the tab rather than in a tooltip", async () => {
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 420 }}>
        <ChatRightPanel
          openTabs={["sourceControl", "diff", "agents"]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab="agents"
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
        >
          <div />
        </ChatRightPanel>
      </main>,
    );

    try {
      await expect.element(page.getByRole("tab", { name: "Source" })).toBeVisible();
      const strip = document.querySelector("[data-right-panel-strip='true']");
      expect(strip?.getAttribute("data-right-panel-strip-mode")).toBe("labels");
      // The label is right there; a tooltip repeating it is noise. Checked on the
      // markup: waiting a few frames after a hover misses a delayed tooltip.
      expect(strip?.querySelector("[data-slot='tooltip-trigger']")).toBeNull();
    } finally {
      await mounted.unmount();
    }
  });

  it("brings the active tab into view when the row is scrolled past it", async () => {
    // Narrow enough that even the collapsed icons do not fit -- scrolling is the
    // last resort now, past dropping every label -- so whichever tab is active is
    // the one the strip has to reach.
    const panel = (activeTab: "sourceControl" | "agents") => (
      <main style={{ boxSizing: "border-box", height: 640, width: 110 }}>
        <ChatRightPanel
          openTabs={["sourceControl", "diff", "agents"]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab={activeTab}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
        >
          <div />
        </ChatRightPanel>
      </main>
    );
    const mounted = await render(panel("agents"));

    try {
      await expect.element(page.getByRole("tab", { name: "Source" })).toBeVisible();
      const viewport = document.querySelector(
        '[data-right-panel-tabs-row="true"] [data-slot="scroll-area-viewport"]',
      ) as HTMLElement;
      const rightEdge = () => viewport.getBoundingClientRect().right + 0.5;
      const leftEdge = () => viewport.getBoundingClientRect().left - 0.5;
      const tabBox = (tab: string) =>
        document.querySelector(`[data-right-panel-tab='${tab}']`)!.getBoundingClientRect();

      // Opening the panel on the last tab has already scrolled the row to it.
      await vi.waitFor(() => {
        if (viewport.scrollLeft <= 0 || tabBox("agents").right > rightEdge()) {
          throw new Error("The strip never scrolled the active tab into view.");
        }
      });

      // Selecting one off the other end brings it back, by the shortest scroll.
      mounted.rerender(panel("sourceControl"));
      await vi.waitFor(() => {
        if (tabBox("sourceControl").left < leftEdge()) {
          throw new Error("The strip never scrolled back to the newly active tab.");
        }
      });
      expect(viewport.scrollLeft).toBe(0);
    } finally {
      await mounted.unmount();
    }
  });

  it("leaves one open tab a tab, not a bar across the strip", async () => {
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 330 }}>
        <ChatRightPanel
          openTabs={["sourceControl"]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab="sourceControl"
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
        >
          <div />
        </ChatRightPanel>
      </main>,
    );

    try {
      await expect.element(page.getByRole("tab", { name: "Source" })).toBeVisible();
      const row = (
        document.querySelector("[data-right-panel-tabs-row='true']") as HTMLElement
      ).getBoundingClientRect();
      const tab = (
        document.querySelector("[data-right-panel-tab='sourceControl']") as HTMLElement
      ).getBoundingClientRect();
      const plus = (
        document.querySelector("[data-right-panel-add-tab='true']") as HTMLElement
      ).getBoundingClientRect();

      expect(tab.width).toBeLessThan(row.width / 2);
      expect(plus.left - tab.right).toBeLessThan(8);
      // The rest of the strip is empty rather than tab.
      expect(row.right - plus.right).toBeGreaterThan(row.width / 3);
    } finally {
      await mounted.unmount();
    }
  });

  it("gives an inactive tab distinct resting and hover surfaces", async () => {
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 330 }}>
        <ChatRightPanel
          openTabs={["sourceControl", "agents"]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab="sourceControl"
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
        >
          <div />
        </ChatRightPanel>
      </main>,
    );

    try {
      await expect.element(page.getByRole("tab", { name: "Agents" })).toBeVisible();
      const panel = document.querySelector("[data-chat-right-panel='true']") as HTMLElement;
      const inactiveTab = document.querySelector("[data-right-panel-tab='agents']") as HTMLElement;
      const panelBackground = getComputedStyle(panel).backgroundColor;
      const restingBackground = getComputedStyle(inactiveTab).backgroundColor;

      expect(restingBackground).not.toBe(panelBackground);

      await page.getByRole("tab", { name: "Agents" }).hover();
      await vi.waitFor(() => {
        if (getComputedStyle(inactiveTab).backgroundColor === restingBackground) {
          throw new Error("The inactive tab never gained its separate hover surface.");
        }
      });
    } finally {
      await mounted.unmount();
    }
  });

  it("parks the + at the strip's left edge while the launcher is showing", async () => {
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 330 }}>
        <ChatRightPanel
          openTabs={[]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab={null}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
        >
          <div />
        </ChatRightPanel>
      </main>,
    );

    try {
      await expect.element(page.getByRole("button", { name: "Open panel" })).toBeVisible();
      const row = (
        document.querySelector("[data-right-panel-tabs-row='true']") as HTMLElement
      ).getBoundingClientRect();
      const plus = (
        document.querySelector("[data-right-panel-add-tab='true']") as HTMLElement
      ).getBoundingClientRect();

      expect(document.querySelectorAll("[data-right-panel-tab]")).toHaveLength(0);
      expect(plus.left - row.left).toBeLessThan(12);
    } finally {
      await mounted.unmount();
    }
  });

  it("shares the titlebar row with the window controls on Windows", async () => {
    // The overlay's env() geometry does not exist in the test browser, so this
    // covers the wiring the wco variant needs: one strip row, of titlebar
    // height, padded clear of the min/max/close cluster, and draggable.
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 330 }}>
        <ChatRightPanel
          openTabs={["agents"]}
          availableTabs={["agents"]}
          activeTab="agents"
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
        >
          <div />
        </ChatRightPanel>
      </main>,
    );

    try {
      const strip = await vi.waitFor(() => {
        const found = document.querySelector("[data-right-panel-strip='true']");
        if (!found) throw new Error("The strip never rendered.");
        return found as HTMLElement;
      });
      const tabsRow = strip.querySelector("[data-right-panel-tabs-row='true']") as HTMLElement;

      // One row, and it is the strip's only one.
      expect(strip.children).toHaveLength(1);
      expect(strip.firstElementChild).toBe(tabsRow);
      expect(strip.className).toContain("drag-region");
      // Titlebar height, and clear of the controls cluster.
      expect(tabsRow.className).toContain("wco:min-h-[env(titlebar-area-height)]");
      expect(tabsRow.className).toContain("wco:pr-[calc(100vw-env(titlebar-area-width)");
    } finally {
      await mounted.unmount();
    }
  });

  it("reveals a tab's ✕ on hover, costing the tab no width beyond its touch reserve", async () => {
    const onCloseTab = vi.fn();
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 420 }}>
        <ChatRightPanel
          openTabs={["sourceControl", "agents"]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab="sourceControl"
          onSelectTab={vi.fn()}
          onCloseTab={onCloseTab}
        >
          <div />
        </ChatRightPanel>
      </main>,
    );

    try {
      await expect.element(page.getByRole("tab", { name: "Source" })).toBeVisible();
      const tab = document.querySelector("[data-right-panel-tab='sourceControl']") as HTMLElement;
      const tabButton = tab.querySelector("[role='tab']") as HTMLElement;
      const glyph = tab.querySelector("[data-right-panel-tab-glyph]") as HTMLElement;
      const label = tab.querySelector("[data-right-panel-tab-label]") as HTMLElement;
      const close = tab.querySelector("[data-right-panel-close-tab]") as HTMLElement;
      const restingWidth = tab.getBoundingClientRect().width;

      // On a hover-capable device, nothing on show for a tab nobody is pointing
      // at. (Touch screens keep the ✕ visible instead -- `can-hover` gates the
      // hide -- but this test browser hovers, so it exercises the reveal.)
      expect(window.matchMedia("(hover: hover)").matches).toBe(true);
      expect(getComputedStyle(close).opacity).toBe("0");

      // Keyboard reaches it the same way the pointer does: focus the tab, then
      // the ✕ is the next stop and shows itself on arrival.
      tabButton.focus();
      await userEvent.keyboard("{Tab}");
      await vi.waitFor(() => {
        if (document.activeElement !== close) {
          throw new Error("Tabbing off the tab never reached its ✕.");
        }
        if (getComputedStyle(close).opacity !== "1") {
          throw new Error("focus-visible never revealed the ✕.");
        }
      });

      await page.getByRole("tab", { name: "Source" }).hover();
      await vi.waitFor(() => {
        if (getComputedStyle(close).opacity !== "1") {
          throw new Error("Hover never revealed the ✕.");
        }
      });

      // The whole point of overlaying it: the tab is the same box revealed as it
      // is at rest, so nothing in the strip's width is spent on it.
      expect(tab.getBoundingClientRect().width).toBeCloseTo(restingWidth, 1);

      const closeBox = close.getBoundingClientRect();
      const tabBox = tab.getBoundingClientRect();
      // On the right edge, and the icon stays exactly where it was -- the ✕ used
      // to take the glyph's slot, which moved the one thing naming the surface.
      expect(closeBox.left).toBeGreaterThan(glyph.getBoundingClientRect().right);
      expect(tabBox.right - closeBox.right).toBeLessThanOrEqual(4);
      expect(getComputedStyle(glyph).opacity).toBe("1");
      // The label slides under it behind a short fade rather than being clipped
      // to an ellipsis or pushed along.
      expect(getComputedStyle(label).maskImage).toContain("gradient");
      expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth + 1);

      await page.getByRole("button", { name: "Close Source" }).click();
      expect(onCloseTab).toHaveBeenCalledWith("sourceControl");
    } finally {
      await mounted.unmount();
    }
  });

  it("closes an icon-only tab from the active tab's ✕, and any of them by middle-click", async () => {
    // With no label to overlay there is nowhere for a per-tab ✕ to go that does
    // not turn a 28px box into two opposite meanings, so an inactive icon offers
    // none: hovering it goes to its surface. The active icon's ✕ takes the whole
    // box -- a real target, not a badge on a corner -- and middle-click closes
    // any of them outright, so no panel width strands a tab open.
    const onCloseTab = vi.fn();
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 200 }}>
        <ChatRightPanel
          openTabs={["sourceControl", "diff", "agents"]}
          availableTabs={["sourceControl", "diff", "agents"]}
          activeTab="sourceControl"
          onSelectTab={vi.fn()}
          onCloseTab={onCloseTab}
        >
          <div />
        </ChatRightPanel>
      </main>,
    );

    try {
      const strip = await vi.waitFor(() => {
        const found = document.querySelector("[data-right-panel-strip='true']");
        if (found?.getAttribute("data-right-panel-strip-mode") !== "icons") {
          throw new Error("The strip never collapsed to icons at 200px.");
        }
        return found as HTMLElement;
      });

      expect(strip.querySelector("[data-right-panel-close-tab='diff']")).toBeNull();
      expect(strip.querySelector("[data-right-panel-close-tab='agents']")).toBeNull();
      const activeTab = strip.querySelector(
        "[data-right-panel-tab='sourceControl']",
      ) as HTMLElement;
      const close = activeTab.querySelector("[data-right-panel-close-tab]") as HTMLElement;
      const closeGlyph = close.querySelector("[data-right-panel-close-glyph]") as HTMLElement;
      const activeBox = activeTab.getBoundingClientRect();
      const closeBox = close.getBoundingClientRect();
      expect(closeBox.width).toBeGreaterThanOrEqual(24);
      expect(closeBox.width).toBeCloseTo(activeBox.width, 0);
      expect(closeBox.height).toBeCloseTo(activeBox.height, 0);

      const restingGlyphBackground = getComputedStyle(closeGlyph).backgroundColor;
      await page.getByRole("button", { name: "Close Source" }).hover();
      await vi.waitFor(() => {
        if (getComputedStyle(close).opacity !== "1") {
          throw new Error("Hovering the active icon tab never revealed its ✕.");
        }
        if (getComputedStyle(closeGlyph).backgroundColor === restingGlyphBackground) {
          throw new Error("The icon-only ✕ never gained its hover fill.");
        }
      });

      await page.getByRole("button", { name: "Close Source" }).click();
      expect(onCloseTab).toHaveBeenCalledWith("sourceControl");

      const diffTab = strip.querySelector("[data-right-panel-tab='diff']") as HTMLElement;
      diffTab.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }));
      expect(onCloseTab).toHaveBeenCalledWith("diff");
    } finally {
      await mounted.unmount();
    }
  });
});
