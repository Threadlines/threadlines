import { describe, expect, it } from "vite-plus/test";

import { ProviderDriverKind, ProviderInstanceId, TurnId } from "@threadlines/contracts";

import type { SubagentProgressItem } from "../../session-logic";
import type { ThreadBackgroundRunItem } from "./threadActivity";
import type { OrchestrationWorkflowRun } from "@threadlines/contracts";
import {
  buildAgentBranches,
  buildAgentsOverview,
  buildEarlierAgentBranches,
  buildAgentsPanelView,
  findAgentsPanelSubagent,
  formatLiveAgentStatusRows,
  formatSubagentReceiptOutcome,
  formatSubagentReceiptSummary,
  resolveSubagentProvider,
  selectSubagentsForTurns,
  selectTurnAgents,
  summarizeLiveAgents,
  summarizeTurnAgents,
} from "./agentsPanel.logic";

const TURN_ONE = TurnId.make("turn-1");
const TURN_TWO = TurnId.make("turn-2");

function buildSubagent(overrides: Partial<SubagentProgressItem> = {}): SubagentProgressItem {
  return {
    id: "agent-1",
    agentThreadId: "agent-thread-1",
    transcriptAgentId: null,
    turnId: TURN_ONE,
    label: "Explore subagent",
    role: null,
    objective: "Sweep the router for panel wiring",
    status: "running",
    statusLabel: "Running",
    model: null,
    reasoningEffort: null,
    liveBody: null,
    telemetry: null,
    createdAt: "2026-08-11T10:00:00.000Z",
    updatedAt: "2026-08-11T10:00:00.000Z",
    ...overrides,
  };
}

function buildRun(overrides: Partial<ThreadBackgroundRunItem> = {}): ThreadBackgroundRunItem {
  return {
    id: "run-1",
    source: "detected",
    label: "Dev server",
    detail: "node - vite dev",
    cwd: "C:\\repo",
    statusLabel: "Running",
    urls: [],
    terminalId: null,
    pid: 4321,
    port: 5173,
    elapsed: "2m",
    canStop: true,
    ...overrides,
  };
}

describe("buildAgentBranches", () => {
  it("puts the branches that need attention first and keeps each group oldest-first", () => {
    const branches = buildAgentBranches({
      subagents: [
        buildSubagent({
          id: "done",
          status: "completed",
          statusLabel: "Done",
          createdAt: "2026-08-11T10:00:00.000Z",
        }),
        buildSubagent({
          id: "running-late",
          status: "running",
          createdAt: "2026-08-11T10:05:00.000Z",
        }),
        buildSubagent({
          id: "failed",
          status: "failed",
          statusLabel: "Failed",
          createdAt: "2026-08-11T10:01:00.000Z",
        }),
        buildSubagent({
          id: "stopped",
          status: "interrupted",
          statusLabel: "Stopped",
          createdAt: "2026-08-11T10:01:30.000Z",
        }),
        buildSubagent({
          id: "running-early",
          status: "running",
          createdAt: "2026-08-11T10:02:00.000Z",
        }),
        buildSubagent({
          id: "waiting",
          status: "waiting",
          statusLabel: "Needs approval",
          createdAt: "2026-08-11T10:03:00.000Z",
        }),
      ],
    });

    expect(branches.map((branch) => branch.key)).toEqual([
      "subagent:running-early",
      "subagent:running-late",
      "subagent:waiting",
      "subagent:failed",
      "subagent:stopped",
      "subagent:done",
    ]);
  });

  it("lends a live agent the stop handle of the run it was promoted from", () => {
    const run = buildRun({ id: "provider:task-codex-exec", source: "provider" });
    const branches = buildAgentBranches({
      subagents: [
        buildSubagent({ id: "live", spawnCallId: "tool-codex-exec" }),
        buildSubagent({
          id: "settled",
          status: "completed",
          statusLabel: "Done",
          spawnCallId: "tool-codex-exec-done",
        }),
        buildSubagent({ id: "native", spawnCallId: "tool-native" }),
      ],
      subagentRuns: new Map([
        ["tool-codex-exec", run],
        // A settled agent's process is already gone, so its row never offers
        // a stop even when a run is still listed against it.
        ["tool-codex-exec-done", buildRun({ id: "provider:task-done", source: "provider" })],
      ]),
    });

    const stoppable = Object.fromEntries(
      branches.map((branch) => [
        branch.key,
        branch.kind === "subagent" ? (branch.stoppableRun?.id ?? null) : null,
      ]),
    );
    expect(stoppable).toEqual({
      "subagent:live": "provider:task-codex-exec",
      "subagent:native": null,
      "subagent:settled": null,
    });
  });

  it("treats a started agent as running and an interrupted one as stopped", () => {
    const branches = buildAgentBranches({
      subagents: [
        buildSubagent({ id: "starting", status: "starting" }),
        buildSubagent({ id: "interrupted", status: "interrupted" }),
      ],
    });

    expect(branches.map((branch) => `${branch.key}:${branch.status}`)).toEqual([
      "subagent:starting:running",
      "subagent:interrupted:stopped",
    ]);
  });

  it("shows the live step for a running agent and drops it once the agent finishes", () => {
    const [running, finished] = buildAgentBranches({
      subagents: [
        buildSubagent({
          id: "running",
          telemetry: {
            step: "Running the test suite",
            totalTokens: 1_200,
            toolUses: 4,
            durationMs: null,
            additions: null,
            deletions: null,
          },
        }),
        buildSubagent({
          id: "finished",
          status: "completed",
          statusLabel: "Done",
          liveBody: "Wrapped up",
          telemetry: {
            step: "Summarizing",
            totalTokens: 900,
            toolUses: 2,
            durationMs: 42_000,
            additions: null,
            deletions: null,
          },
        }),
      ],
    });

    expect(running?.output).toBe("Running the test suite");
    expect(running?.task).toBe("Sweep the router for panel wiring");
    expect(finished?.output).toBeNull();
  });

  it("falls back to the agent's streamed prose when the provider reports no step", () => {
    const [branch] = buildAgentBranches({
      subagents: [buildSubagent({ liveBody: "  Reading   the   route  \n  files " })],
    });

    expect(branch?.output).toBe("Reading the route files");
  });

  it("never draws background command runs: the activity chip is their surface", () => {
    const branches = buildAgentBranches({
      subagents: [buildSubagent({ id: "agent", status: "running" })],
    });

    expect(branches.map((branch) => branch.key)).toEqual(["subagent:agent"]);
    expect(branches.every((branch) => branch.kind === "subagent")).toBe(true);
  });
});

describe("buildAgentsPanelView", () => {
  const historyOf = (item: SubagentProgressItem, resultBody: string | null = null) => ({
    item,
    resultBody,
  });

  it("keeps finished agents listed after the live items empty", () => {
    const view = buildAgentsPanelView({
      subagents: [],
      history: [
        historyOf(
          buildSubagent({
            id: "done",
            agentThreadId: "agent-done",
            status: "completed",
            statusLabel: "Completed",
            model: "claude-opus-5",
            reasoningEffort: "high",
            telemetry: {
              step: null,
              totalTokens: 24_000,
              toolUses: null,
              durationMs: null,
              additions: null,
              deletions: null,
            },
            updatedAt: "2026-08-11T10:00:00.000Z",
          }),
          "- The route never mounted the panel.\nMore detail below.",
        ),
      ],
      nowMs: Date.parse("2026-08-11T10:12:00.000Z"),
    });

    expect(view.hasAny).toBe(true);
    expect(view.current).toEqual([]);
    expect(view.earlier.map((branch) => branch.status)).toEqual(["completed"]);
    // A finished agent spends its one prose line on what it reported back; the
    // objective it was given stays on the branch for the row's tooltip.
    expect(view.earlier[0]?.output).toBe("The route never mounted the panel.");
    expect(view.earlier[0]?.task).toBe("Sweep the router for panel wiring");
    // What ran, in the meta; when it ran, on the row's own right edge.
    expect(view.earlier[0]?.meta).toEqual(["claude-opus-5", "high", "24k tokens"]);
    expect(view.earlier[0]?.timeAt).toBe("2026-08-11T10:00:00.000Z");
  });

  it("holds only agents: a thread with nothing but commands running is empty", () => {
    const view = buildAgentsPanelView({
      subagents: [],
    });
    expect(view.current).toEqual([]);
    expect(view.hasAny).toBe(false);
  });

  it("still names the model and effort for a child with no token totals", () => {
    // Codex reports no per-child usage, so a Codex history row has to read as
    // model, effort and age rather than dropping to just an age.
    const view = buildAgentsPanelView({
      subagents: [],
      history: [
        historyOf(
          buildSubagent({
            id: "codex-child",
            agentThreadId: "codex-child",
            status: "completed",
            statusLabel: "Completed",
            model: "gpt-5.6-sol",
            reasoningEffort: "high",
            telemetry: null,
            updatedAt: "2026-08-11T10:06:00.000Z",
          }),
          "50 .tsx files directly in apps/web/src/components.",
        ),
      ],
      nowMs: Date.parse("2026-08-11T10:12:00.000Z"),
    });

    expect(view.earlier[0]?.meta).toEqual(["gpt-5.6-sol", "high"]);
    expect(view.earlier[0]?.timeAt).toBe("2026-08-11T10:06:00.000Z");
  });

  it("names the model and effort on a running agent too, ahead of its clock", () => {
    // A live row's meta line had the width for all three and was spending it on
    // the clock alone, which is also the one part that changes every second --
    // hence identity first, so the line does not reflow as it ticks.
    const view = buildAgentsPanelView({
      subagents: [
        buildSubagent({
          id: "live-child",
          agentThreadId: "live-child",
          status: "running",
          statusLabel: "Running",
          model: "gpt-5.6-sol",
          reasoningEffort: "high",
          telemetry: null,
          createdAt: "2026-08-11T10:11:24.000Z",
        }),
      ],
      nowMs: Date.parse("2026-08-11T10:12:00.000Z"),
    });

    expect(view.current[0]?.meta).toEqual(["gpt-5.6-sol", "high", "36s"]);
  });

  it("marks a live agent the provider runs in the background, after its identity", () => {
    const build = (isBackgrounded: boolean, status: SubagentProgressItem["status"]) =>
      buildSubagent({
        id: `bg-${String(isBackgrounded)}-${status}`,
        agentThreadId: `bg-${String(isBackgrounded)}-${status}`,
        status,
        statusLabel: status === "running" ? "Running" : "Done",
        model: "claude-opus-5",
        reasoningEffort: null,
        telemetry: null,
        isBackgrounded,
        createdAt: "2026-08-11T10:11:24.000Z",
        updatedAt: "2026-08-11T10:11:54.000Z",
      });
    const view = buildAgentsPanelView({
      subagents: [build(true, "running"), build(false, "running"), build(true, "completed")],
      nowMs: Date.parse("2026-08-11T10:12:00.000Z"),
    });

    // A finished row is a receipt; how it was launched no longer matters there.
    expect(view.current.map((branch) => branch.meta)).toEqual([
      ["claude-opus-5", "background", "36s"],
      ["claude-opus-5", "36s"],
      ["claude-opus-5"],
    ]);
  });

  it("closes the meta line with what the agent wrote, live and in history", () => {
    const telemetry = {
      step: null,
      totalTokens: 24_000,
      toolUses: null,
      durationMs: null,
      additions: 401,
      deletions: 1,
    };
    const view = buildAgentsPanelView({
      subagents: [
        buildSubagent({
          id: "live-writer",
          agentThreadId: "live-writer",
          status: "running",
          statusLabel: "Running",
          model: "gpt-5.6-sol",
          reasoningEffort: "high",
          telemetry,
          createdAt: "2026-08-11T10:11:24.000Z",
        }),
      ],
      history: [
        {
          item: buildSubagent({
            id: "done-writer",
            agentThreadId: "done-writer",
            status: "completed",
            statusLabel: "Done",
            model: "claude-opus-5",
            reasoningEffort: "high",
            telemetry,
            updatedAt: "2026-08-11T10:05:00.000Z",
          }),
          resultBody: null,
        },
      ],
      nowMs: Date.parse("2026-08-11T10:12:00.000Z"),
    });

    expect(view.current[0]?.meta.at(-1)).toBe("+401 −1");
    expect(view.earlier[0]?.meta).toEqual(["claude-opus-5", "high", "24k tokens", "+401 −1"]);
  });

  it("orders the history newest first", () => {
    const view = buildAgentsPanelView({
      subagents: [],
      history: [
        historyOf(
          buildSubagent({
            id: "older",
            agentThreadId: "agent-older",
            status: "completed",
            updatedAt: "2026-08-11T08:00:00.000Z",
          }),
        ),
        historyOf(
          buildSubagent({
            id: "newer",
            agentThreadId: "agent-newer",
            status: "completed",
            updatedAt: "2026-08-11T09:30:00.000Z",
          }),
        ),
      ],
    });

    expect(view.earlier.map((branch) => branch.item.id)).toEqual(["newer", "older"]);
  });

  it("lets the live record win over its own history counterpart", () => {
    const view = buildAgentsPanelView({
      subagents: [buildSubagent({ id: "agent", agentThreadId: "agent-thread", status: "running" })],
      history: [
        historyOf(
          buildSubagent({ id: "agent", agentThreadId: "agent-thread", status: "completed" }),
        ),
      ],
    });

    expect(view.current.map((branch) => branch.status)).toEqual(["running"]);
    expect(view.earlier).toEqual([]);
  });

  it("renders a failed history record as a failure rather than a quiet completion", () => {
    const view = buildAgentsPanelView({
      subagents: [],
      history: [
        historyOf(
          buildSubagent({
            id: "boom",
            agentThreadId: "agent-boom",
            status: "failed",
            statusLabel: "Failed",
          }),
        ),
      ],
    });

    expect(view.earlier[0]?.status).toBe("failed");
  });

  it("reports nothing at all only for a thread that has never run an agent", () => {
    expect(buildAgentsPanelView({ subagents: [] }).hasAny).toBe(false);
  });
});

describe("findAgentsPanelSubagent", () => {
  it("resolves an agent that exists only in the thread's history", () => {
    const view = buildAgentsPanelView({
      subagents: [],
      history: [
        {
          item: buildSubagent({ id: "old", agentThreadId: "agent-old", status: "completed" }),
          resultBody: null,
        },
      ],
    });

    expect(findAgentsPanelSubagent(view, "agent-old")?.id).toBe("old");
    expect(findAgentsPanelSubagent(view, "agent-missing")).toBeNull();
    expect(findAgentsPanelSubagent(view, null)).toBeNull();
  });
});

describe("formatLiveAgentStatusRows", () => {
  it("keeps every visible live agent in stable start-time order", () => {
    const roster = formatLiveAgentStatusRows([
      buildSubagent({
        id: "first",
        agentThreadId: "agent-first",
        nickname: "Router sweep",
        status: "running",
        telemetry: {
          step: "Reading the router",
          totalTokens: null,
          toolUses: null,
          durationMs: null,
          additions: null,
          deletions: null,
        },
        createdAt: "2026-08-11T10:00:00.000Z",
        updatedAt: "2026-08-11T10:00:40.000Z",
      }),
      buildSubagent({
        id: "second",
        agentThreadId: "agent-second",
        nickname: "Agent panel tests",
        status: "running",
        telemetry: {
          step: "reading AgentsPanel.browser.tsx",
          totalTokens: null,
          toolUses: null,
          durationMs: null,
          additions: null,
          deletions: null,
        },
        createdAt: "2026-08-11T10:00:30.000Z",
        updatedAt: "2026-08-11T10:00:30.000Z",
      }),
    ]);

    expect(roster).toEqual({
      rows: [
        {
          id: "first",
          key: "first",
          agentThreadId: "agent-first",
          name: "Router sweep",
          step: "Reading the router",
          status: "running",
          startedAt: "2026-08-11T10:00:00.000Z",
          provider: null,
        },
        {
          id: "second",
          key: "second",
          agentThreadId: "agent-second",
          name: "Agent panel tests",
          step: "reading AgentsPanel.browser.tsx",
          status: "running",
          startedAt: "2026-08-11T10:00:30.000Z",
          provider: null,
        },
      ],
      hiddenCount: 0,
    });
  });

  it("tells agents of one kind apart by their task, keeping a name the provider gave", () => {
    const generalPurpose = (objective: string | null, nickname?: string) =>
      buildSubagent({
        id: `agent-${objective ?? nickname}`,
        label: "general-purpose",
        role: "general-purpose",
        objective,
        ...(nickname ? { nickname } : {}),
      });
    const roster = formatLiveAgentStatusRows(
      [
        generalPurpose("Research Effect 4 stable upgrade"),
        generalPurpose("Research build/test toolchain upgrades", "Pauli"),
        generalPurpose("audit_auth_flow"),
        // A whole prompt lends its first sentence.
        generalPurpose("Read the composer.\nCount every listener it registers."),
        generalPurpose(null),
        // A kind that names the job beats the opening of its prompt.
        { ...generalPurpose("Analyze the update.\nCompare versions."), role: "SDK Update Analyst" },
      ],
      8,
    );

    expect(roster.rows.map((row) => row.name)).toEqual([
      "Research Effect 4 stable upgrade",
      "Pauli",
      "Audit auth flow",
      "Read the composer",
      "General purpose",
      "SDK Update Analyst",
    ]);

    // The Agents tab calls the same agent the same thing, running or finished.
    const item = generalPurpose("Research Effect 4 stable upgrade");
    const live = buildAgentsPanelView({ subagents: [item] });
    const finished = buildAgentsPanelView({ subagents: [], history: [{ item, resultBody: null }] });
    expect(live.current[0]?.name).toBe("Research Effect 4 stable upgrade");
    expect(finished.earlier[0]?.name).toBe("Research Effect 4 stable upgrade");
  });

  it("words a reported step the way the conversation words steps", () => {
    const withStep = (step: string) =>
      buildSubagent({
        telemetry: {
          step,
          totalTokens: null,
          toolUses: null,
          durationMs: null,
          additions: null,
          deletions: null,
        },
      });
    const roster = formatLiveAgentStatusRows([
      withStep("Editing src\\game\\hq\\paint\\workVan.ts"),
      withStep("Running Check the van tests"),
    ]);

    expect(roster.rows.map((row) => row.step)).toEqual([
      "Editing workVan.ts",
      "Checking the van tests",
    ]);
  });

  it("falls back to the agent's own newest prose when there is no reported step", () => {
    const roster = formatLiveAgentStatusRows([
      buildSubagent({ status: "running", liveBody: "  Walking the\n  route files  " }),
    ]);

    expect(roster.rows[0]?.step).toBe("Walking the");
  });

  it("caps the roster and reports hidden live agents", () => {
    const roster = formatLiveAgentStatusRows(
      [
        buildSubagent({ id: "one" }),
        buildSubagent({ id: "two" }),
        buildSubagent({ id: "three" }),
        buildSubagent({ id: "four" }),
        buildSubagent({ id: "done", status: "completed" }),
      ],
      3,
    );

    expect(roster.rows.map((row) => row.id)).toEqual(["one", "two", "three"]);
    expect(roster.hiddenCount).toBe(1);
  });

  it("falls back to a useful state label, leaves a silent waiting agent's step empty, and omits settled agents", () => {
    expect(
      formatLiveAgentStatusRows([
        buildSubagent({
          status: "completed",
          telemetry: {
            step: "Reading the router",
            totalTokens: null,
            toolUses: null,
            durationMs: null,
            additions: null,
            deletions: null,
          },
        }),
      ]),
    ).toEqual({ rows: [], hiddenCount: 0 });
    expect(
      formatLiveAgentStatusRows([
        buildSubagent({ status: "running", statusLabel: "Running" }),
        buildSubagent({ id: "waiting", status: "waiting", statusLabel: "Waiting" }),
      ]).rows.map((row) => row.step),
    ).toEqual(["Running", null]);
  });

  it("keys a line by its spawn call, so it stays the same line when the agent's id arrives", () => {
    const pending = buildSubagent({
      id: "pending:call-solo",
      agentThreadId: null,
      spawnCallId: "call-solo",
    });
    const named = buildSubagent({
      id: "agent-solo",
      agentThreadId: "agent-solo",
      spawnCallId: "call-solo",
    });
    const before = formatLiveAgentStatusRows([pending]).rows[0];
    const after = formatLiveAgentStatusRows([named]).rows[0];

    expect(after?.key).toBe(before?.key);
    // The click still opens the agent by its own id.
    expect(after?.agentThreadId).toBe("agent-solo");
  });

  it("keeps two agents from one spawn call apart", () => {
    const roster = formatLiveAgentStatusRows([
      buildSubagent({ id: "agent-a", agentThreadId: "agent-a", spawnCallId: "call-pair" }),
      buildSubagent({ id: "agent-b", agentThreadId: "agent-b", spawnCallId: "call-pair" }),
      buildSubagent({ id: "agent-c", agentThreadId: "agent-c" }),
    ]);

    expect(roster.rows.map((row) => row.key)).toEqual(["agent-a", "agent-b", "agent-c"]);
  });

  it("carries who runs each agent for its face", () => {
    const roster = formatLiveAgentStatusRows([
      buildSubagent({
        sessionProvider: ProviderDriverKind.make("claudeAgent"),
        sessionProviderInstanceId: ProviderInstanceId.make("claude-work"),
      }),
    ]);

    expect(roster.rows[0]?.provider).toEqual({
      driverKind: "claudeAgent",
      instanceId: "claude-work",
    });
  });
});

describe("summarizeLiveAgents", () => {
  it("counts live subagents only and flags one waiting on the user", () => {
    expect(
      summarizeLiveAgents({
        subagents: [
          buildSubagent({ id: "a", status: "running" }),
          buildSubagent({ id: "b", status: "waiting" }),
          buildSubagent({ id: "c", status: "completed" }),
        ],
      }),
    ).toMatchObject({ count: 2, waitingCount: 1 });
  });

  it("lists agents waiting on the user first, then the longest-running", () => {
    const summary = summarizeLiveAgents({
      subagents: [
        buildSubagent({ id: "newer", createdAt: "2026-08-11T10:05:00.000Z" }),
        buildSubagent({ id: "older", createdAt: "2026-08-11T10:01:00.000Z" }),
        buildSubagent({ id: "blocked", status: "waiting", createdAt: "2026-08-11T10:09:00.000Z" }),
      ],
    });

    expect(summary?.agents.map((agent) => [agent.id, agent.waiting])).toEqual([
      ["blocked", true],
      ["older", false],
      ["newer", false],
    ]);
  });

  it("resolves who runs each agent from what the server recorded", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const summary = summarizeLiveAgents({
      subagents: [
        buildSubagent({ id: "unrecorded" }),
        buildSubagent({
          id: "own",
          sessionProvider: claude,
          sessionProviderInstanceId: ProviderInstanceId.make("claude-work"),
        }),
        // A Codex agent a Claude session launched: no instance of Codex here.
        buildSubagent({
          id: "launched",
          agentProvider: ProviderDriverKind.make("codex"),
          sessionProvider: claude,
          sessionProviderInstanceId: ProviderInstanceId.make("claude-work"),
        }),
      ],
    });

    expect(summary?.agents.map((agent) => [agent.id, agent.provider])).toEqual([
      ["unrecorded", null],
      ["own", { driverKind: "claudeAgent", instanceId: "claude-work" }],
      ["launched", { driverKind: "codex", instanceId: null }],
    ]);

    // A launcher naming its own provider changes nothing: the agent still
    // runs on the session's instance, whose own icon must not be lost.
    expect(
      resolveSubagentProvider({
        agentProvider: claude,
        sessionProvider: claude,
        sessionProviderInstanceId: ProviderInstanceId.make("claude-work"),
      }),
    ).toEqual({ driverKind: "claudeAgent", instanceId: "claude-work" });
  });

  it("says nothing when the thread is idle", () => {
    expect(summarizeLiveAgents({ subagents: [buildSubagent({ status: "completed" })] })).toBeNull();
  });
});

describe("summarizeTurnAgents", () => {
  it("says nothing when the turn spawned no agents", () => {
    expect(summarizeTurnAgents([])).toBeNull();
  });

  it("counts the finished and the waiting alongside the total", () => {
    const summary = summarizeTurnAgents([
      buildSubagent({ id: "a", status: "running" }),
      buildSubagent({ id: "b", status: "running" }),
      buildSubagent({ id: "c", status: "completed" }),
      buildSubagent({ id: "d", status: "waiting" }),
    ]);

    expect(summary?.text).toBe("4 subagents · 2 running · 1 done · 1 needs you");
    expect(summary?.total).toBe(4);
    expect(summary?.parts).toEqual([
      { text: "4 subagents", tone: "default" },
      { text: "2 running", tone: "default" },
      { text: "1 done", tone: "default" },
      { text: "1 needs you", tone: "warning" },
    ]);
  });

  it("keeps a lone agent singular and leaves empty counts out", () => {
    const summary = summarizeTurnAgents([buildSubagent({ id: "only", status: "running" })]);

    expect(summary?.text).toBe("1 subagent");
  });

  it("reports failures separately from stopped agents", () => {
    const summary = summarizeTurnAgents([
      buildSubagent({ id: "a", status: "failed" }),
      buildSubagent({ id: "b", status: "completed" }),
      buildSubagent({ id: "c", status: "interrupted" }),
    ]);

    expect(summary?.text).toBe("3 subagents · 1 done · 1 failed · 1 stopped");
    expect(summary?.parts.map((part) => part.tone)).toEqual([
      "default",
      "default",
      "destructive",
      "default",
    ]);
  });
});

describe("selectSubagentsForTurns", () => {
  it("keeps only the agents the given turns spawned", () => {
    const selected = selectSubagentsForTurns(
      [
        buildSubagent({ id: "mine", turnId: TURN_ONE }),
        buildSubagent({ id: "other", turnId: TURN_TWO }),
        buildSubagent({ id: "unturned", turnId: null }),
      ],
      new Set([TURN_ONE]),
    );

    expect(selected.map((item) => item.id)).toEqual(["mine"]);
  });

  it("selects nothing when the row carries no turn", () => {
    expect(selectSubagentsForTurns([buildSubagent()], new Set())).toEqual([]);
  });
});

describe("selectTurnAgents", () => {
  /** A cold load: the live turn-agents state is empty because the turn settled
   *  before the page was opened, so the tracker has only the durable history. */
  it("falls back to the thread's agent history when nothing is live", () => {
    const selected = selectTurnAgents({
      live: [],
      history: [
        { item: buildSubagent({ id: "mine", status: "completed" }), resultBody: "done" },
        { item: buildSubagent({ id: "other", turnId: TURN_TWO }), resultBody: null },
      ],
      turnIds: new Set([TURN_ONE]),
    });

    expect(selected.map((item) => item.id)).toEqual(["mine"]);
    expect(summarizeTurnAgents(selected)?.text).toBe("1 subagent · 1 done");
  });

  it("prefers the live record for an agent that is in both", () => {
    const selected = selectTurnAgents({
      live: [buildSubagent({ agentThreadId: "shared", status: "running", statusLabel: "Running" })],
      history: [
        {
          item: buildSubagent({
            id: "stale",
            agentThreadId: "shared",
            status: "completed",
            statusLabel: "Done",
          }),
          resultBody: "stale",
        },
        { item: buildSubagent({ id: "extra", agentThreadId: "extra" }), resultBody: null },
      ],
      turnIds: new Set([TURN_ONE]),
    });

    expect(selected.map((item) => item.status)).toEqual(["running", "running"]);
    expect(selected.map((item) => item.agentThreadId)).toEqual(["shared", "extra"]);
  });

  /** A background agent between turns: its activity group carries no turn, so
   *  the tracker names it through the spawn call id its rows reference. */
  it("selects turnless agents through the spawn-call fallback", () => {
    const selected = selectTurnAgents({
      live: [
        buildSubagent({ id: "toolu_spawn", turnId: null, spawnCallId: "toolu_spawn" }),
        buildSubagent({ id: "unrelated", turnId: TURN_TWO, spawnCallId: "toolu_other" }),
      ],
      history: undefined,
      turnIds: new Set(),
      spawnCallIds: new Set(["toolu_spawn"]),
    });

    expect(selected.map((item) => item.id)).toEqual(["toolu_spawn"]);
  });

  /** A turn-attributed agent stays with its turn's tracker: the turnless tail
   *  group its background stream creates after the response must not grow a
   *  second "Agent working" tracker for the same agent. */
  it("does not re-select a turn-attributed agent through the spawn-call fallback", () => {
    const selected = selectTurnAgents({
      live: [buildSubagent({ id: "toolu_spawn", turnId: TURN_ONE, spawnCallId: "toolu_spawn" })],
      history: undefined,
      turnIds: new Set(),
      spawnCallIds: new Set(["toolu_spawn"]),
    });

    expect(selected).toEqual([]);
  });

  it("does not double-select an agent matched by both turn and spawn id", () => {
    const selected = selectTurnAgents({
      live: [buildSubagent({ id: "toolu_spawn", turnId: TURN_ONE, spawnCallId: "toolu_spawn" })],
      history: undefined,
      turnIds: new Set([TURN_ONE]),
      spawnCallIds: new Set(["toolu_spawn"]),
    });

    expect(selected.map((item) => item.id)).toEqual(["toolu_spawn"]);
  });
});

describe("formatSubagentReceiptOutcome", () => {
  it("says how the run ended, so a failed or stopped agent never reads as finished", () => {
    expect(formatSubagentReceiptOutcome({ status: "completed" })).toEqual({
      status: "completed",
      label: "Finished",
    });
    expect(formatSubagentReceiptOutcome({ status: "failed" })).toEqual({
      status: "failed",
      label: "Failed",
    });
    expect(formatSubagentReceiptOutcome({ status: "interrupted" })).toEqual({
      status: "stopped",
      label: "Stopped",
    });
  });

  it("claims no outcome for a report whose agent was sent back to work", () => {
    // The record now says "running"; how the earlier run ended is not on it.
    expect(formatSubagentReceiptOutcome({ status: "running" })).toEqual({
      status: null,
      label: "Reported back",
    });
  });
});

describe("formatSubagentReceiptSummary", () => {
  it("strips leading markdown syntax from the opening line", () => {
    expect(formatSubagentReceiptSummary("## **Findings**\n\nMore detail")).toBe("Findings");
    expect(formatSubagentReceiptSummary("- Checked `router.ts`")).toBe("Checked router.ts");
  });

  it("skips leading truncation markers from tail-trimmed history rows", () => {
    expect(
      formatSubagentReceiptSummary("[Earlier output truncated]\n\n## Azure PR research\nMore"),
    ).toBe("Azure PR research");
    expect(
      formatSubagentReceiptSummary("[earlier subagent output truncated]\n\nAll checks passed."),
    ).toBe("All checks passed.");
    expect(formatSubagentReceiptSummary("[Earlier output truncated]")).toBeNull();
    expect(formatSubagentReceiptSummary("[Output truncated]")).toBeNull();
  });

  it("keeps the opening summary when a report ends with a truncation marker", () => {
    expect(
      formatSubagentReceiptSummary("## GitLab PR Automation\n\nDetails\n\n[Output truncated]"),
    ).toBe("GitLab PR Automation");
  });
});

describe("buildAgentsOverview", () => {
  function buildWorkflowRun(
    overrides: Partial<OrchestrationWorkflowRun> = {},
  ): OrchestrationWorkflowRun {
    return {
      taskId: "wf-1",
      runId: null,
      turnId: TURN_TWO,
      toolCallId: null,
      owner: "claude",
      name: "audit-settings-copy",
      description: null,
      status: "running",
      statusReason: null,
      hiddenScript: false,
      startedAt: "2026-08-11T10:02:00.000Z",
      endedAt: null,
      totalTokens: 0,
      totalToolCalls: 0,
      transcriptDir: null,
      scriptPath: null,
      summary: null,
      phases: [],
      agents: [],
      updatedAt: "2026-08-11T10:02:00.000Z",
      ...overrides,
    } as OrchestrationWorkflowRun;
  }

  function overviewOf(input: {
    subagents: ReadonlyArray<SubagentProgressItem>;
    history?: Parameters<typeof buildAgentsOverview>[0]["history"];
    workflowRuns?: ReadonlyArray<OrchestrationWorkflowRun>;
  }) {
    const branches = buildAgentBranches({ subagents: input.subagents });
    return buildAgentsOverview({
      branches,
      earlier: buildEarlierAgentBranches({ subagents: input.subagents, history: input.history }),
      history: input.history,
      workflowRuns: input.workflowRuns,
      activeTurnId: TURN_TWO,
    });
  }

  it("lists the turn in start order with each child under the agent that started it", () => {
    const overview = overviewOf({
      subagents: [
        buildSubagent({
          id: "late",
          agentThreadId: "late",
          turnId: TURN_TWO,
          agentPath: "/root/late",
          parentAgentPath: "/root",
          createdAt: "2026-08-11T10:05:00.000Z",
        }),
        buildSubagent({
          id: "child",
          agentThreadId: "child",
          turnId: TURN_TWO,
          agentPath: "/root/early/child",
          parentAgentPath: "/root/early",
          createdAt: "2026-08-11T10:06:00.000Z",
        }),
        buildSubagent({
          id: "early",
          agentThreadId: "early",
          turnId: TURN_TWO,
          status: "waiting",
          agentPath: "/root/early",
          parentAgentPath: "/root",
          createdAt: "2026-08-11T10:01:00.000Z",
        }),
      ],
    });

    expect(overview.turn.map((entry) => [entry.key, entry.lane])).toEqual([
      ["subagent:early", 1],
      ["subagent:child", 2],
      ["subagent:late", 1],
    ]);
    expect(overview.waitingCount).toBe(1);
    expect(overview.runningCount).toBe(2);
  });

  it("hangs a child whose parent is not on record off the trunk, and caps deep lanes", () => {
    const overview = overviewOf({
      subagents: [
        buildSubagent({
          id: "orphan",
          turnId: TURN_TWO,
          agentPath: "/root/a/b",
          parentAgentPath: "/root/a",
        }),
        buildSubagent({
          id: "l1",
          turnId: TURN_TWO,
          agentPath: "/root/x",
          createdAt: "2026-08-11T10:01:00.000Z",
        }),
        buildSubagent({
          id: "l2",
          turnId: TURN_TWO,
          agentPath: "/root/x/y",
          parentAgentPath: "/root/x",
          createdAt: "2026-08-11T10:02:00.000Z",
        }),
        buildSubagent({
          id: "l3",
          turnId: TURN_TWO,
          agentPath: "/root/x/y/z",
          parentAgentPath: "/root/x/y",
          createdAt: "2026-08-11T10:03:00.000Z",
        }),
        buildSubagent({
          id: "l4",
          turnId: TURN_TWO,
          agentPath: "/root/x/y/z/w",
          parentAgentPath: "/root/x/y/z",
          createdAt: "2026-08-11T10:04:00.000Z",
        }),
      ],
    });

    expect(overview.turn.map((entry) => [entry.key, entry.lane])).toEqual([
      ["subagent:orphan", 1],
      ["subagent:l1", 1],
      ["subagent:l2", 2],
      ["subagent:l3", 3],
      ["subagent:l4", 3],
    ]);
  });

  it("lends a finished agent of the turn what it reported back", () => {
    const done = buildSubagent({
      id: "done",
      agentThreadId: "done",
      turnId: TURN_TWO,
      status: "completed",
      statusLabel: "Done",
    });
    const overview = overviewOf({
      subagents: [done],
      history: [{ item: done, resultBody: "Found two places the stream replays." }],
    });

    const [entry] = overview.turn;
    expect(entry?.kind === "agent" ? entry.receipt : null).toBe(
      "Found two places the stream replays.",
    );
    expect(overview.earlier).toEqual([]);
  });

  it("keeps the latest turn's agents on the turn after it settles and only history has them", () => {
    const parent = buildSubagent({
      id: "parent",
      agentThreadId: "parent",
      turnId: TURN_TWO,
      status: "completed",
      statusLabel: "Done",
      agentPath: "/root/parent",
      createdAt: "2026-08-11T10:01:00.000Z",
    });
    const child = buildSubagent({
      id: "child",
      agentThreadId: "child",
      turnId: TURN_TWO,
      status: "completed",
      statusLabel: "Done",
      agentPath: "/root/parent/child",
      parentAgentPath: "/root/parent",
      createdAt: "2026-08-11T10:02:00.000Z",
    });
    const older = buildSubagent({ id: "older", agentThreadId: "older", status: "completed" });
    // Settled: successful agents have left the live roster.
    const overview = overviewOf({
      subagents: [],
      history: [
        { item: parent, resultBody: "Parent report." },
        { item: child, resultBody: "Child report." },
        { item: older, resultBody: null },
      ],
    });

    expect(overview.turn.map((entry) => [entry.key, entry.lane])).toEqual([
      ["history:parent", 1],
      ["history:child", 2],
    ]);
    expect(overview.earlier.map((entry) => entry.key)).toEqual(["history:older"]);
  });

  it("shows what a failed agent reported as its error", () => {
    const failed = buildSubagent({
      id: "failed",
      agentThreadId: "failed",
      turnId: TURN_TWO,
      status: "failed",
      statusLabel: "Error",
    });
    const overview = overviewOf({
      subagents: [failed],
      history: [{ item: failed, resultBody: "Could not open topics.ts." }],
    });

    const [entry] = overview.turn;
    expect(entry?.kind === "agent" ? entry.receipt : null).toBe("Could not open topics.ts.");
  });

  it("keeps this turn's finished workflow on the turn and files older ones under Earlier", () => {
    const overview = overviewOf({
      subagents: [],
      workflowRuns: [
        buildWorkflowRun({
          taskId: "now",
          status: "completed",
          endedAt: "2026-08-11T10:09:00.000Z",
        }),
        buildWorkflowRun({
          taskId: "before",
          turnId: TURN_ONE,
          status: "completed",
          endedAt: "2026-08-10T10:09:00.000Z",
        }),
        buildWorkflowRun({ taskId: "untracked", turnId: null, status: "failed" }),
      ],
    });

    expect(overview.turn.map((entry) => entry.key)).toEqual(["workflow:now"]);
    expect(overview.earlier.map((entry) => entry.key).toSorted()).toEqual([
      "workflow:before",
      "workflow:untracked",
    ]);
    expect(overview.hasAny).toBe(true);
  });
});
