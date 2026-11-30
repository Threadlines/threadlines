import { describe, expect, it } from "vite-plus/test";

import type { OrchestrationWorkflowRun, WorkflowAgent } from "@threadlines/contracts";

import {
  WORKFLOW_PANEL_FAN_LIMIT,
  summarizeWorkflowRun,
  workflowAgentSubline,
  workflowFoldedAgents,
  workflowRunStatusLine,
  workflowRunEndNote,
  workflowRunsAsShown,
  workflowAgentNowText,
  workflowLargeNote,
  workflowPhaseGroups,
  workflowPhaseMeta,
  workflowTimelineLayout,
} from "./workflowRunView";

const START_MS = Date.parse("2026-10-15T10:00:00.000Z");

function agent(overrides: Partial<WorkflowAgent> & Pick<WorkflowAgent, "index">): WorkflowAgent {
  return { label: `agent-${overrides.index}`, state: "queued", ...overrides };
}

function run(overrides: Partial<OrchestrationWorkflowRun> = {}): OrchestrationWorkflowRun {
  return {
    taskId: "task-1",
    runId: "wf_1",
    turnId: null,
    toolCallId: null,
    owner: { participantId: null },
    name: "review-changes",
    description: null,
    status: "running",
    statusReason: null,
    hiddenScript: false,
    startedAt: new Date(START_MS).toISOString(),
    endedAt: null,
    totalTokens: 0,
    totalToolCalls: 0,
    transcriptDir: null,
    scriptPath: null,
    summary: null,
    phases: [],
    agents: [],
    updatedAt: new Date(START_MS).toISOString(),
    ...overrides,
  };
}

describe("workflowPhaseGroups", () => {
  it("groups agents by phase in phase order and reads each phase's state", () => {
    const groups = workflowPhaseGroups(
      run({
        phases: [
          { index: 0, title: "Review" },
          { index: 1, title: "phase 2" },
          { index: 2, title: "Report" },
        ],
        agents: [
          agent({ index: 0, phaseIndex: 0, state: "done", startedAt: START_MS, durationMs: 4_000 }),
          agent({ index: 1, phaseIndex: 0, state: "failed", startedAt: START_MS }),
          agent({ index: 2, phaseIndex: 1, state: "running", startedAt: START_MS + 5_000 }),
          agent({ index: 3, phaseIndex: 1, state: "queued" }),
          // Tagged with a phase the run never reported.
          agent({ index: 4, phaseIndex: 9, state: "done" }),
        ],
      }),
      START_MS + 10_000,
    );

    expect(groups.map((group) => [group.title, group.state, group.agents.length])).toEqual([
      ["Review", "done", 2],
      ["Step 2", "live", 2],
      ["Report", "waiting", 0],
      ["Agents", "done", 1],
    ]);
    expect(workflowPhaseMeta(groups[1]!)).toBe("0 of 2 done");
    expect(workflowPhaseMeta(groups[2]!)).toBe("Not started");
  });

  it("stops calling a phase live once the run has ended", () => {
    const [group] = workflowPhaseGroups(
      run({
        status: "stopped",
        phases: [{ index: 0, title: "Review" }],
        agents: [agent({ index: 0, phaseIndex: 0, state: "running", startedAt: START_MS })],
      }),
      START_MS + 1_000,
    );
    // Nothing in it ran to the end: not a check mark.
    expect(group?.state).toBe("skipped");
  });
});

describe("workflowRunsAsShown", () => {
  it("shows a lost run's agents that were still going as cut off, and leaves the rest alone", () => {
    const live = run({ taskId: "task-live", agents: [agent({ index: 0, state: "running" })] });
    const lost = run({
      taskId: "task-lost",
      status: "lost",
      endedAt: new Date(START_MS + 60_000).toISOString(),
      agents: [agent({ index: 0, state: "running", startedAt: START_MS })],
    });
    expect(workflowRunsAsShown([live])).toEqual([live]);
    const runs = [live, lost];
    const shown = workflowRunsAsShown(runs);
    expect(shown[0]).toBe(live);
    expect(shown[1]?.agents[0]).toMatchObject({ state: "skipped", durationMs: 60_000 });
    // The same list gives the same result, so rows keep their identity.
    expect(workflowRunsAsShown(runs)).toBe(shown);
  });
});

describe("workflowRunEndNote", () => {
  it("says how a run ended only when Claude's summary adds to its description", () => {
    const description = "Read two files";
    // A stopped run's summary is its description: nothing to add.
    expect(workflowRunEndNote({ status: "stopped", description, summary: description })).toBe(null);
    expect(
      workflowRunEndNote({ status: "failed", description, summary: "Agent look:a timed out" }),
    ).toBe("Agent look:a timed out");
    expect(workflowRunEndNote({ status: "completed", description, summary: "All clean" })).toBe(
      null,
    );
  });
});

describe("summarizeWorkflowRun", () => {
  it("names the current phase and its position", () => {
    const summary = summarizeWorkflowRun(
      run({
        phases: [
          { index: 0, title: "Review" },
          { index: 1, title: "Verify" },
        ],
        agents: [
          agent({ index: 0, phaseIndex: 0, state: "done" }),
          agent({ index: 1, phaseIndex: 1, state: "running" }),
        ],
      }),
    );
    expect(summary).toMatchObject({
      title: "Review changes",
      total: 2,
      done: 1,
      phaseTitle: "Verify",
      phasePosition: { index: 2, of: 2 },
    });
  });
});

describe("workflowAgentNowText", () => {
  it("says why an agent started over when it has no step yet", () => {
    expect(
      workflowAgentNowText(
        agent({ index: 0, state: "running", attempt: 2, retryReason: "throttled" }),
      ),
    ).toBe("Rate limited, trying again");
    expect(workflowAgentNowText(agent({ index: 0, state: "running", attempt: 2 }))).toBe(
      "Stalled, started over",
    );
  });

  it("reads a structured result by its summary", () => {
    expect(
      workflowAgentNowText(
        agent({
          index: 0,
          state: "done",
          resultPreview: '{"verdict":"Bug is real","severity":"high"}',
        }),
      ),
    ).toBe("Bug is real");
  });
});

describe("workflowLargeNote", () => {
  const agents = Array.from({ length: 12 }, (_, index) => agent({ index, state: "queued" }));

  it("warns past the chosen size, and never under ultracode", () => {
    expect(workflowLargeNote({ run: run({ agents }), ultracode: false, sizeGuideline: null })).toBe(
      null,
    );
    expect(
      workflowLargeNote({ run: run({ agents }), ultracode: false, sizeGuideline: "medium" }),
    ).toBe("Large workflow: 12 agents");
    expect(
      workflowLargeNote({ run: run({ agents }), ultracode: true, sizeGuideline: "medium" }),
    ).toBe(null);
  });

  it("projects tokens from the agents finished so far", () => {
    const halfDone = agents.map((entry, index) =>
      index < 6 ? { ...entry, state: "done" as const } : entry,
    );
    expect(
      workflowLargeNote({
        run: run({ agents: halfDone, totalTokens: 900_000 }),
        ultracode: false,
        sizeGuideline: null,
      }),
    ).toBe("Large workflow: 12 agents, about 1.8m tokens at this pace");
  });
});

describe("workflowTimelineLayout", () => {
  it("draws started agents on one axis with their wait, and skips the rest", () => {
    const layout = workflowTimelineLayout(
      run({
        status: "completed",
        endedAt: new Date(START_MS + 100_000).toISOString(),
        agents: [
          agent({ index: 0, state: "done", startedAt: START_MS, durationMs: 50_000 }),
          agent({
            index: 1,
            state: "done",
            queuedAt: START_MS,
            startedAt: START_MS + 50_000,
            durationMs: 50_000,
          }),
          agent({ index: 2, state: "skipped" }),
        ],
      }),
      START_MS + 500_000,
    );

    const bars = layout.groups.flatMap((group) => group.bars);
    expect(bars.map((bar) => [bar.agent.index, bar.left, bar.width, bar.waitLeft])).toEqual([
      [0, 0, 50, null],
      [1, 50, 50, 0],
    ]);
    expect(layout.spanMs).toBe(100_000);
    expect(layout.ticks.map((tick) => tick.label)).toEqual(["0", "30s", "1m", "1m 30s"]);
  });
});

describe("workflowTimelineLayout without a recorded duration", () => {
  it("knows when a settled agent started but not how long it ran", () => {
    const layout = workflowTimelineLayout(
      run({
        status: "completed",
        endedAt: new Date(START_MS + 100_000).toISOString(),
        agents: [agent({ index: 0, state: "done", startedAt: START_MS + 20_000 })],
      }),
      START_MS + 500_000,
    );

    const [bar] = layout.groups.flatMap((group) => group.bars);
    expect(bar?.started).toBe(true);
    expect(bar?.left).toBe(20);
    expect(bar?.durationMs).toBeNull();
  });
});

describe("workflowFoldedAgents", () => {
  it("fans out the agents gone wrong first, then retrying, then running, in run order", () => {
    const agents = Array.from({ length: 12 }, (_, index) =>
      agent({
        index,
        state: index === 9 ? "failed" : index >= 2 && index <= 8 ? "running" : "done",
        ...(index === 7 ? { attempt: 2 } : {}),
      }),
    );
    const shown = workflowFoldedAgents(agents).map((entry) => entry.index);
    expect(shown).toHaveLength(WORKFLOW_PANEL_FAN_LIMIT);
    expect(shown).toContain(9);
    expect(shown).toContain(7);
    expect(shown).toEqual([...shown].toSorted((a, b) => a - b));
  });
});

describe("workflowAgentSubline", () => {
  it("says what a row is doing, or when it starts", () => {
    const live = { waitsOn: null, runEnded: false };
    expect(
      workflowAgentSubline(agent({ index: 0, state: "running", lastStep: "Reading ws.ts" }), live),
    ).toEqual({ text: "Reading ws.ts", tone: "live" });
    expect(
      workflowAgentSubline(
        agent({ index: 0, state: "running", attempt: 2, retryReason: "throttled" }),
        live,
      ),
    ).toEqual({ text: "Attempt 2 · rate limited", tone: "warning" });
    expect(
      workflowAgentSubline(agent({ index: 0, state: "failed", error: "Timed out" }), live),
    ).toEqual({ text: "Timed out", tone: "error" });
    expect(workflowAgentSubline(agent({ index: 0, state: "done" }), live)).toBeNull();
    expect(
      workflowAgentSubline(agent({ index: 0 }), { waitsOn: "Review", runEnded: false })?.text,
    ).toBe("Starts when Review finishes");
    expect(
      workflowAgentSubline(agent({ index: 0 }), { waitsOn: "Review", runEnded: true })?.text,
    ).toBe("Did not start");
  });
});

describe("workflowRunStatusLine", () => {
  it("reads the phase and progress while running, and how it ended after", () => {
    const phases = [
      { index: 0, title: "Review" },
      { index: 1, title: "Verify" },
      { index: 2, title: "Report" },
    ];
    // The report's agent is lined up already; the run is still verifying.
    const agents = [
      agent({ index: 0, phaseIndex: 0, state: "done" }),
      agent({ index: 1, phaseIndex: 1, state: "running" }),
      agent({ index: 2, phaseIndex: 2, state: "queued" }),
    ];
    expect(workflowRunStatusLine(run({ phases, agents }))).toEqual({
      word: "Running",
      tone: "running",
      facts: ["phase 2 of 3", "1 of 3 agents done"],
    });
    expect(workflowRunStatusLine(run({ phases, agents, status: "lost" }))).toMatchObject({
      word: "Ended unexpectedly",
      tone: "failed",
    });
  });
});

describe("workflowTimelineLayout waits", () => {
  it("draws the wait of an agent still queued while the run goes on, up to now", () => {
    const layout = workflowTimelineLayout(
      run({
        agents: [
          agent({ index: 0, state: "running", startedAt: START_MS }),
          agent({ index: 1, state: "queued", queuedAt: START_MS + 20_000 }),
        ],
      }),
      START_MS + 40_000,
    );
    const waiting = layout.groups.flatMap((group) => group.bars).find((bar) => !bar.started)!;
    expect(waiting.agent.index).toBe(1);
    expect([waiting.waitLeft, waiting.waitWidth, waiting.left]).toEqual([50, 50, 100]);
  });
});
