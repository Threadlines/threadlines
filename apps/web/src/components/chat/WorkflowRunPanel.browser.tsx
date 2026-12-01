import "../../index.css";

import type { OrchestrationWorkflowRun, WorkflowAgent } from "@threadlines/contracts";
import { EnvironmentId, ThreadId } from "@threadlines/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page } from "vite-plus/test/browser";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import {
  selectAgentsPanelWorkflow,
  useAgentsPanelStore,
  useSelectedWorkflow,
  type WorkflowRunSelection,
} from "../../agentsPanelStore";
import { resetTestPage } from "../../lib/testPage.browser-harness";
import { WorkflowRunPanel } from "./WorkflowRunPanel";

const transcriptPageMock = vi.hoisted(() => vi.fn());

vi.mock("./workflowRunClient", () => ({
  readWorkflowAgentTranscriptPage: transcriptPageMock,
  readWorkflowRunFile: vi.fn(async () => ({ content: "", truncated: false })),
  saveWorkflowCommand: vi.fn(async () => ({
    name: "review-changes",
    path: ".claude/commands/review-changes.md",
    outcome: "would-save",
  })),
}));
vi.mock("./subagentTranscriptClient", () => ({
  readSubagentTranscriptPage: vi.fn(),
  sendSubagentInput: vi.fn(),
}));

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const THREAD_ID = ThreadId.make("thread-workflow");
const STARTED_AT = Date.now() - 90_000;

function agent(overrides: Partial<WorkflowAgent> & Pick<WorkflowAgent, "index">): WorkflowAgent {
  return { label: `review:${overrides.index}`, state: "queued", ...overrides };
}

function buildRun(overrides: Partial<OrchestrationWorkflowRun> = {}): OrchestrationWorkflowRun {
  return {
    taskId: "task-wf",
    runId: "wf_1",
    turnId: null,
    toolCallId: null,
    owner: { participantId: null },
    name: "review-changes",
    description: "Review every changed file, then verify each finding",
    status: "running",
    statusReason: null,
    hiddenScript: false,
    startedAt: new Date(STARTED_AT).toISOString(),
    endedAt: null,
    totalTokens: 48_000,
    totalToolCalls: 12,
    transcriptDir: null,
    scriptPath: null,
    summary: null,
    phases: [
      { index: 0, title: "Review" },
      { index: 1, title: "Verify" },
      { index: 2, title: "Report" },
    ],
    agents: [
      agent({
        index: 0,
        phaseIndex: 0,
        state: "done",
        agentId: "agent-review",
        startedAt: STARTED_AT,
        durationMs: 30_000,
      }),
      agent({
        index: 1,
        phaseIndex: 1,
        state: "running",
        agentId: "agent-verify",
        startedAt: STARTED_AT + 40_000,
        lastStep: "Reading apps/server/src/ws.ts",
      }),
      agent({ index: 2, phaseIndex: 2, state: "queued" }),
    ],
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

/** The panel as the Agents tab mounts it: its selection lives in the store. */
function Harness({ run }: { readonly run: OrchestrationWorkflowRun }) {
  const selection = useSelectedWorkflow();
  if (!selection) return <p>closed</p>;
  return (
    <WorkflowRunPanel
      environmentId={ENVIRONMENT_ID}
      threadId={THREAD_ID}
      run={run}
      selection={selection}
      cwd={undefined}
      onBack={() => selectAgentsPanelWorkflow(null)}
      onStop={() => {}}
    />
  );
}

async function renderPanel(
  run: OrchestrationWorkflowRun,
  selection: Partial<WorkflowRunSelection>,
) {
  selectAgentsPanelWorkflow({
    taskId: run.taskId,
    tab: "agents",
    agentId: null,
    saving: false,
    ...selection,
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return await render(
    <QueryClientProvider client={queryClient}>
      <div style={{ display: "flex", height: 640, width: 330 }}>
        <Harness run={run} />
      </div>
    </QueryClientProvider>,
  );
}

describe("WorkflowRunPanel", () => {
  beforeEach(async () => {
    await resetTestPage();
    selectAgentsPanelWorkflow(null);
    transcriptPageMock.mockReset();
    transcriptPageMock.mockResolvedValue({
      entries: [],
      truncated: false,
      offset: 0,
      totalEntries: 0,
    });
  });

  it("opens an agent from its row on the timeline, and goes back to all agents", async () => {
    await renderPanel(buildRun(), { tab: "timeline" });
    await expect
      .element(page.getByRole("tab", { name: "Timeline" }))
      .toHaveAttribute("aria-selected", "true");
    // Every started agent has a full-width timeline bar, and every agent has a row.
    await expect
      .poll(() => document.querySelectorAll("[data-workflow-timeline-bar]").length)
      .toBe(2);

    await page.getByRole("button", { name: /review:1/ }).click();

    await expect
      .element(page.getByRole("tab", { name: "Agents" }))
      .toHaveAttribute("aria-selected", "true");
    expect(
      document
        .querySelector("[data-workflow-agent-detail]")
        ?.getAttribute("data-workflow-agent-detail"),
    ).toBe("1");
    await expect
      .poll(() => transcriptPageMock.mock.calls[0]?.[0])
      .toMatchObject({ taskId: "task-wf", agentId: "agent-verify" });

    await page.getByRole("button", { name: "All agents" }).click();
    expect(document.querySelector("[data-workflow-agent-detail]")).toBeNull();
    await expect.element(page.getByRole("button", { name: /review:0/ })).toBeVisible();
  });

  it("draws the timeline once the first agent starts, after opening it before any had", async () => {
    const notYet = buildRun({
      agents: [agent({ index: 0, phaseIndex: 0, state: "queued" })],
    });
    const mounted = await renderPanel(notYet, { tab: "timeline" });
    await expect.element(page.getByText("No agent has started yet.")).toBeVisible();

    await mounted.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <div style={{ display: "flex", height: 640, width: 330 }}>
          <Harness run={buildRun()} />
        </div>
      </QueryClientProvider>,
    );
    await expect
      .poll(() => document.querySelectorAll("[data-workflow-timeline-bar]").length)
      .toBe(2);
  });

  it("keeps an agent with nothing to open yet in the keyboard's reach", async () => {
    await renderPanel(buildRun(), { tab: "timeline" });
    const queued = page.getByRole("button", { name: /review:2/ });
    await expect.element(queued).toHaveAttribute("aria-disabled", "true");
    (queued.element() as HTMLElement).focus();
    expect(document.activeElement).toBe(queued.element());
  });

  it("opens the save dialog when the chat card asked for it, and clears the ask on close", async () => {
    const finished = buildRun({
      status: "completed",
      endedAt: new Date(STARTED_AT + 80_000).toISOString(),
      agents: buildRun().agents.map((entry) => ({
        ...entry,
        state: "done" as const,
        startedAt: entry.startedAt ?? STARTED_AT + 60_000,
        durationMs: 10_000,
      })),
    });
    await renderPanel(finished, { saving: true });
    await expect.element(page.getByRole("dialog", { name: "Save as a command" })).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect
      .element(page.getByRole("dialog", { name: "Save as a command" }))
      .not.toBeInTheDocument();
    expect(useAgentsPanelStore.getState().selectedWorkflow?.saving).toBe(false);
    // Stop is gone once the run ended; Save stays one click away.
    await expect.element(page.getByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Save as command…" })).toBeVisible();
  });

  it("folds a big phase to a progress bar and the agents that need a look, and opens it all on request", async () => {
    const agents = Array.from({ length: 10 }, (_, index) =>
      agent({
        index,
        phaseIndex: 0,
        agentId: `agent-${index}`,
        startedAt: STARTED_AT,
        state: index === 3 ? "failed" : index === 4 ? "running" : "done",
        ...(index === 3 ? { error: "Timed out" } : {}),
        ...(index === 4 ? {} : { durationMs: 20_000 }),
      }),
    );
    await renderPanel(buildRun({ phases: [{ index: 0, title: "Review" }], agents }), {});
    await expect
      .element(page.getByRole("img", { name: "8 of 10 agents done" }).first())
      .toBeVisible();
    const rows = () =>
      [...document.querySelectorAll("[data-workflow-panel-agent]")].map((row) =>
        row.getAttribute("data-workflow-panel-agent"),
      );
    expect(rows()).toEqual(["3", "4"]);
    await expect.element(page.getByText("Timed out")).toBeVisible();

    await page.getByRole("button", { name: "Show all 10 agents" }).click();
    expect(rows()).toHaveLength(10);
    expect(document.querySelector("[data-workflow-phase-progress='true']")).toBeNull();

    await page.getByRole("button", { name: "Show fewer" }).click();
    expect(rows()).toEqual(["3", "4"]);
  });
});
