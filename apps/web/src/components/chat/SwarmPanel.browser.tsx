import "../../index.css";

import { EnvironmentId, ThreadId, type SwarmSnapshot } from "@threadlines/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { resetAgentsPanelSourceForTests, selectAgentsPanelSwarm } from "../../agentsPanelStore";
import { resetTestPage } from "../../lib/testPage.browser-harness";
import { AgentsPanel } from "./AgentsPanel";

const readSwarmStateMock = vi.hoisted(() => vi.fn());
const readSwarmMemberTranscriptMock = vi.hoisted(() => vi.fn());

vi.mock("./swarmClient", () => ({
  readSwarmState: readSwarmStateMock,
  readSwarmMemberTranscriptPage: readSwarmMemberTranscriptMock,
}));

const ENV_A = EnvironmentId.make("environment-a");
const ENV_B = EnvironmentId.make("environment-b");
const THREAD_ID = ThreadId.make("thread-swarm");

function buildSwarm(overrides: Partial<SwarmSnapshot> = {}): SwarmSnapshot {
  return {
    swarmId: "thread-swarm::coord-1",
    sessionLive: true,
    title: "Release verification",
    coordinatorId: "m_coord",
    coordinatorName: "coordinator",
    headSeq: 4,
    members: [
      {
        id: "m_coord",
        name: "coordinator",
        conversationId: "coord-1",
        role: "coordinator",
        isCoordinator: true,
        isRoleWorker: false,
        state: "working",
        unreadCount: 0,
        postCount: 1,
        latestActivity: "Coordinating release verification",
        canOpenTranscript: false,
      },
      {
        id: "m_parser",
        name: "parser",
        conversationId: "conv-parser",
        role: "worker",
        isCoordinator: false,
        isRoleWorker: false,
        state: "working",
        model: "gemini-4-neon",
        workspace: "worktree",
        unreadCount: 1,
        postCount: 2,
        latestActivity: "Running parser edge-case suite",
        canOpenTranscript: true,
      },
      {
        id: "m_reviewer",
        name: "reviewer",
        conversationId: "conv-reviewer",
        role: "worker",
        isCoordinator: false,
        isRoleWorker: false,
        state: "waiting",
        model: "gpt-6.2-astra",
        wakeMode: "mentions",
        unreadCount: 0,
        postCount: 1,
        latestActivity: "[done] Auth diff looks clean.",
        canOpenTranscript: true,
      },
      {
        id: "m_narrator",
        name: "narrator",
        conversationId: "conv-narrator",
        role: "narrator",
        isCoordinator: false,
        isRoleWorker: true,
        state: "waiting",
        unreadCount: 0,
        postCount: 0,
        canOpenTranscript: true,
      },
    ],
    membersTruncated: false,
    totalRosterEntries: 4,
    channels: [
      { id: "main", label: "main" },
      { id: "c_review", label: "review" },
    ],
    posts: [
      {
        seq: 1,
        agentId: "m_coord",
        agent: "coordinator",
        channelId: "main",
        channel: "main",
        text: "Briefing @parser and @reviewer on release verification.",
        kind: "brief",
        mentions: [
          { id: "m_parser", label: "parser" },
          { id: "m_reviewer", label: "reviewer" },
        ],
        mentionsAll: false,
      },
      {
        seq: 2,
        agentId: "m_parser",
        agent: "parser",
        channelId: "main",
        channel: "main",
        text: "Investigating parser stream truncation.",
        mentions: [],
        mentionsAll: false,
      },
      {
        seq: 3,
        agentId: "m_reviewer",
        agent: "reviewer",
        channelId: "c_review",
        channel: "review",
        text: "@coordinator [done] Auth diff looks clean.",
        mentions: [{ id: "m_coord", label: "coordinator" }],
        mentionsAll: false,
      },
      {
        seq: 4,
        agentId: "m_parser",
        agent: "parser",
        channelId: "main",
        channel: "main",
        text: "Running parser edge-case suite now.",
        mentions: [],
        mentionsAll: false,
      },
    ],
    postsTruncated: false,
    overview: {
      asOfSeq: 4,
      headline: "Verifying parser and auth before release",
      phase: { label: "Verification", index: 2, total: 3 },
      attention: [
        {
          id: "att-1",
          kind: "review",
          severity: "high",
          title: "Check auth diff sign-off",
          why: "Reviewer finished on #review",
          refs: [
            { kind: "seq", seq: 3 },
            { kind: "member", memberId: "m_parser", memberLabel: "parser" },
          ],
        },
      ],
      workstreams: [
        {
          id: "ws-1",
          title: "Parser stability",
          owners: [{ id: "m_parser", label: "parser" }],
          state: "active",
          note: "Edge-case suite running",
          refs: [{ kind: "seq", seq: 2 }],
        },
      ],
      milestones: [{ id: "ms-1", text: "Auth review complete", refs: [{ kind: "seq", seq: 3 }] }],
      risks: [],
      stale: false,
    },
    activeWorkerCount: 1,
    totalWorkerCount: 2,
    ...overrides,
  };
}

describe("SwarmPanel in AgentsPanel", () => {
  beforeEach(() => {
    resetAgentsPanelSourceForTests();
    readSwarmStateMock.mockReset();
    readSwarmMemberTranscriptMock.mockReset();
    readSwarmStateMock.mockResolvedValue({ swarms: [buildSwarm()] });
    readSwarmMemberTranscriptMock.mockResolvedValue({
      entries: [
        { id: "launch", role: "user", text: "Check parser edge cases", toolUses: [] },
        {
          id: "step-1",
          role: "assistant",
          text: "Ran parser tests and found 0 failures.",
          toolUses: [],
        },
      ],
      truncated: false,
      offset: 0,
      totalEntries: 2,
      agent: {
        id: "conv-parser",
        agentType: "@parser",
        model: "gemini-4-neon",
        directInput: "unsupported",
      },
    });
  });

  afterEach(async () => {
    await resetTestPage();
  });

  it("opens a swarm from AgentsPanel, jumps from Overview refs to Board and Roster transcripts, and filters Board", async () => {
    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 400 }}>
        <AgentsPanel
          environmentId={ENV_A}
          threadId={THREAD_ID}
          subagents={[]}
          providerLabel="antigravity"
          onStopBackgroundRun={vi.fn()}
        />
      </main>,
    );

    try {
      // Swarm entry appears in AgentsPanel and suppresses the empty state.
      const swarmButton = page.getByRole("button", { name: /Release verification/ });
      await expect.element(swarmButton).toBeVisible();
      expect(document.querySelector("[data-agents-panel-empty]")).toBeNull();

      // Open the Swarm view.
      await userEvent.click(swarmButton);
      await expect
        .element(page.getByText("Verifying parser and auth before release"))
        .toBeVisible();
      await expect.element(page.getByText("Phase 2 of 3 · Verification")).toBeVisible();
      await expect.element(page.getByText("Parser stability")).toBeVisible();

      // Jump from an Overview `#3` reference straight to the highlighted Board post.
      await userEvent.click(page.getByRole("button", { name: "#3" }).first());
      await expect
        .element(page.getByText("@coordinator [done] Auth diff looks clean."))
        .toBeVisible();
      expect(
        document
          .querySelector('[data-swarm-post-seq="3"]')
          ?.getAttribute("data-swarm-post-highlighted"),
      ).toBe("true");

      // Filter Board by clicking @parser's handle.
      await userEvent.click(page.getByRole("button", { name: "@parser" }).first());
      await expect.element(page.getByText("Investigating parser stream truncation.")).toBeVisible();
      expect(document.querySelector('[data-swarm-post-seq="3"]')).toBeNull();

      // Clear filter and switch to Roster, then open @parser's transcript.
      await userEvent.click(page.getByRole("button", { name: "Clear" }));
      await expect
        .element(page.getByText("@coordinator [done] Auth diff looks clean."))
        .toBeVisible();

      await userEvent.click(page.getByRole("tab", { name: "Roster" }));
      await userEvent.click(page.getByRole("button", { name: /@parser/ }));
      await expect.element(page.getByText("Ran parser tests and found 0 failures.")).toBeVisible();
      expect(readSwarmMemberTranscriptMock).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: ENV_A,
          threadId: THREAD_ID,
          swarmId: "thread-swarm::coord-1",
          memberId: "m_parser",
        }),
      );
    } finally {
      await mounted.unmount();
    }
  });

  it("labels stopped swarms as last recorded and scopes selection by environmentId", async () => {
    readSwarmStateMock.mockResolvedValue({
      swarms: [buildSwarm({ sessionLive: false, activeWorkerCount: 0, overview: undefined })],
    });
    selectAgentsPanelSwarm({
      environmentId: ENV_A,
      threadId: THREAD_ID,
      swarmId: "thread-swarm::coord-1",
      tab: "overview",
      memberId: null,
      boardMemberFilter: null,
      boardChannelFilter: null,
      highlightSeq: null,
    });

    // Rendering the same threadId on a DIFFERENT environmentId must NOT show ENV_A's drill-in.
    const mountedB = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 390 }}>
        <AgentsPanel
          environmentId={ENV_B}
          threadId={THREAD_ID}
          subagents={[]}
          providerLabel="antigravity"
          onStopBackgroundRun={vi.fn()}
        />
      </main>,
    );
    try {
      await expect.element(page.getByText("last recorded")).toBeVisible();
      expect(document.querySelector('[data-agents-panel="swarm"]')).toBeNull();
    } finally {
      await mountedB.unmount();
    }

    // Rendering on ENV_A opens the drilled-in last-recorded swarm cleanly without pulsing live nodes.
    const mountedA = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 390 }}>
        <AgentsPanel
          environmentId={ENV_A}
          threadId={THREAD_ID}
          subagents={[]}
          providerLabel="antigravity"
          onStopBackgroundRun={vi.fn()}
        />
      </main>,
    );
    try {
      await expect.element(page.getByText("Last recorded", { exact: true })).toBeVisible();
      await expect
        .element(
          page.getByText(
            "Session is not running. Showing the last recorded swarm state from disk.",
          ),
        )
        .toBeVisible();
    } finally {
      await mountedA.unmount();
    }
  });

  it("shows a referenced earlier post outside the recent board tail and reports missing seqs", async () => {
    readSwarmStateMock.mockResolvedValue({
      swarms: [
        buildSwarm({
          postsTruncated: true,
          targetPost: {
            seq: 1,
            agentId: "m_coord",
            agent: "coordinator",
            channelId: "main",
            channel: "main",
            text: "Earlier pinned milestone post.",
            mentions: [],
            mentionsAll: false,
          },
          posts: buildSwarm().posts.slice(1),
        }),
      ],
    });
    selectAgentsPanelSwarm({
      environmentId: ENV_A,
      threadId: THREAD_ID,
      swarmId: "thread-swarm::coord-1",
      tab: "board",
      memberId: null,
      boardMemberFilter: null,
      boardChannelFilter: null,
      highlightSeq: 1,
    });

    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 390 }}>
        <AgentsPanel
          environmentId={ENV_A}
          threadId={THREAD_ID}
          subagents={[]}
          providerLabel="antigravity"
          onStopBackgroundRun={vi.fn()}
        />
      </main>,
    );
    try {
      await expect.element(page.getByText("Referenced earlier post")).toBeVisible();
      await expect.element(page.getByText("Earlier pinned milestone post.")).toBeVisible();
      await expect.element(page.getByText("Recent 3 of 3")).toBeVisible();
    } finally {
      await mounted.unmount();
    }
  });

  it("serializes visibilitychange polls without overlap and stops member transcript follow when hidden", async () => {
    let activeRequests = 0;
    let maxConcurrent = 0;
    let resolveFirst!: (value: { swarms: ReadonlyArray<SwarmSnapshot> }) => void;
    const firstPromise = new Promise<{ swarms: ReadonlyArray<SwarmSnapshot> }>((resolve) => {
      resolveFirst = resolve;
    });
    let callCount = 0;
    readSwarmStateMock.mockImplementation(async () => {
      callCount += 1;
      activeRequests += 1;
      maxConcurrent = Math.max(maxConcurrent, activeRequests);
      try {
        if (callCount === 1) {
          return await firstPromise;
        }
        return { swarms: [buildSwarm({ title: "Updated swarm title" })] };
      } finally {
        activeRequests -= 1;
      }
    });

    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 390 }}>
        <AgentsPanel
          environmentId={ENV_A}
          threadId={THREAD_ID}
          subagents={[]}
          providerLabel="antigravity"
          visible
          onStopBackgroundRun={vi.fn()}
        />
      </main>,
    );

    try {
      // Trigger a visibilitychange while the first request is still pending.
      document.dispatchEvent(new Event("visibilitychange"));
      expect(maxConcurrent).toBe(1);
      resolveFirst({ swarms: [buildSwarm({ title: "Initial swarm title" })] });
      await expect.element(page.getByText("Updated swarm title")).toBeVisible();
      expect(maxConcurrent).toBe(1);

      // Drill into a working member's transcript, then hide the panel (`visible={false}`).
      await userEvent.click(page.getByRole("button", { name: /Updated swarm title/ }));
      await userEvent.click(page.getByRole("tab", { name: "Roster" }));
      await userEvent.click(page.getByRole("button", { name: /@parser/ }));
      await expect.element(page.getByText("Ran parser tests and found 0 failures.")).toBeVisible();

      await mounted.rerender(
        <main style={{ boxSizing: "border-box", height: 640, width: 390 }}>
          <AgentsPanel
            environmentId={ENV_A}
            threadId={THREAD_ID}
            subagents={[]}
            providerLabel="antigravity"
            visible={false}
            onStopBackgroundRun={vi.fn()}
          />
        </main>,
      );
      const readsWhenHidden = readSwarmMemberTranscriptMock.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 1_300));
      expect(readSwarmMemberTranscriptMock.mock.calls.length).toBe(readsWhenHidden);
    } finally {
      await mounted.unmount();
    }
  });

  it("discovers a room participant swarm during a turn even when the primary provider is Codex", async () => {
    vi.useFakeTimers();
    let call = 0;
    readSwarmStateMock.mockImplementation(async () => {
      call += 1;
      return call === 1
        ? { swarms: [] }
        : { swarms: [buildSwarm({ title: "Room participant swarm" })] };
    });

    const mounted = await render(
      <main style={{ boxSizing: "border-box", height: 640, width: 390 }}>
        <AgentsPanel
          environmentId={ENV_A}
          threadId={THREAD_ID}
          subagents={[]}
          providerLabel="codex"
          turnInFlight
          visible
          onStopBackgroundRun={vi.fn()}
        />
      </main>,
    );
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(call).toBe(1);
      await vi.advanceTimersByTimeAsync(3_100);
      vi.useRealTimers();
      await expect.element(page.getByText("Room participant swarm")).toBeVisible();
    } finally {
      vi.useRealTimers();
      await mounted.unmount();
    }
  });
});
