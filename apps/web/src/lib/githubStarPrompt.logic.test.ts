import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { SidebarThreadSummary } from "../types";
import {
  detectStarPromptThreadChanges,
  hasBlockingStarPromptAttention,
  remainingStarPromptCooldownMs,
  STAR_PROMPT_COOLDOWN_MS,
  type StarPromptThreadSnapshot,
  type StarPromptThreadState,
  starPromptThreadStateOf,
} from "./githubStarPrompt.logic";

const ENV_ID = EnvironmentId.make("env-1");
const PROJECT_ID = ProjectId.make("proj-1");

const CLAUDE = ProviderDriverKind.make("claudeAgent");

function makeThread(overrides: Partial<SidebarThreadSummary> = {}): SidebarThreadSummary {
  return {
    id: ThreadId.make("thread-1"),
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    title: "Test thread",
    interactionMode: "default",
    session: {
      provider: CLAUDE,
      status: "ready",
      orchestrationStatus: "ready",
      createdAt: "2026-12-07T10:00:00.000Z",
      updatedAt: "2026-12-07T10:05:00.000Z",
    },
    latestTurn: null,
    createdAt: "2026-12-07T10:00:00.000Z",
    updatedAt: "2026-12-07T10:05:00.000Z",
    archivedAt: null,
    pinnedAt: null,
    doneOverride: null,
    lastSeenAt: null,
    branch: null,
    worktreePath: null,
    effectiveCwd: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    cumulativeDiffStat: null,
    parentThreadId: null,
    ...overrides,
  };
}

function snap(entries: ReadonlyArray<[string, StarPromptThreadState]>): StarPromptThreadSnapshot {
  return new Map(entries);
}

describe("githubStarPrompt.logic", () => {
  it("ignores initial bootstrap snapshot and reconnect snapshot bumps", () => {
    const completed = makeThread({
      latestTurn: {
        turnId: TurnId.make("turn-1"),
        state: "completed",
        requestedAt: "2026-12-07T10:00:00.000Z",
        startedAt: "2026-12-07T10:00:01.000Z",
        completedAt: "2026-12-07T10:01:00.000Z",
        assistantMessageId: null,
      },
    });
    const first = snap([
      ["k1", starPromptThreadStateOf({ thread: completed, filed: false, snapshot: 1 })],
    ]);
    expect(detectStarPromptThreadChanges(null, first, Date.now()).completedTurns).toEqual([]);

    const reconnected = snap([
      [
        "k1",
        starPromptThreadStateOf({
          thread: makeThread({
            latestTurn: {
              turnId: TurnId.make("turn-2"),
              state: "completed",
              requestedAt: "2026-12-07T10:02:00.000Z",
              startedAt: "2026-12-07T10:02:01.000Z",
              completedAt: "2026-12-07T10:03:00.000Z",
              assistantMessageId: null,
            },
          }),
          filed: false,
          snapshot: 2,
        }),
      ],
    ]);
    expect(detectStarPromptThreadChanges(first, reconnected, Date.now()).completedTurns).toEqual(
      [],
    );
  });

  it("counts a settled turn once even when Waiting clears back to Completed, and counts Plan Ready", () => {
    const running = makeThread({
      session: {
        provider: CLAUDE,
        status: "running",
        orchestrationStatus: "running",
        activeTurnId: TurnId.make("turn-1"),
        createdAt: "2026-12-07T10:00:00.000Z",
        updatedAt: "2026-12-07T10:00:10.000Z",
      },
      latestTurn: {
        turnId: TurnId.make("turn-1"),
        state: "running",
        requestedAt: "2026-12-07T10:00:00.000Z",
        startedAt: "2026-12-07T10:00:01.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
    });
    const waitingOnChild = makeThread({
      awaitedChildThreadCount: 1,
      latestTurn: {
        turnId: TurnId.make("turn-1"),
        state: "completed",
        requestedAt: "2026-12-07T10:00:00.000Z",
        startedAt: "2026-12-07T10:00:01.000Z",
        completedAt: "2026-12-07T12:00:00.000Z",
        assistantMessageId: null,
      },
    });
    const childReturned = makeThread({
      awaitedChildThreadCount: 0,
      latestTurn: waitingOnChild.latestTurn,
    });
    const planReadyTurn = makeThread({
      hasActionableProposedPlan: true,
      latestTurn: {
        turnId: TurnId.make("turn-2"),
        state: "completed",
        requestedAt: "2026-12-08T10:00:00.000Z",
        startedAt: "2026-12-08T10:00:01.000Z",
        completedAt: "2026-12-08T12:00:00.000Z",
        assistantMessageId: null,
      },
    });

    const s0 = snap([
      ["k1", starPromptThreadStateOf({ thread: running, filed: false, snapshot: 1 })],
    ]);
    const s1 = snap([
      ["k1", starPromptThreadStateOf({ thread: waitingOnChild, filed: false, snapshot: 1 })],
    ]);
    const s2 = snap([
      ["k1", starPromptThreadStateOf({ thread: childReturned, filed: false, snapshot: 1 })],
    ]);
    const s3 = snap([
      ["k1", starPromptThreadStateOf({ thread: planReadyTurn, filed: false, snapshot: 1 })],
    ]);

    const firstDone = detectStarPromptThreadChanges(s0, s1, Date.now());
    expect(firstDone.completedTurns).toHaveLength(1);
    expect(firstDone.completedTurns[0]?.turnKey).toBe("env-1:thread-1:turn-1");

    // Child returned on the same settled turnId -> must NOT double-count.
    const afterChild = detectStarPromptThreadChanges(s1, s2, Date.now());
    expect(afterChild.completedTurns).toEqual([]);

    // Plan Ready settled turn -> counts turn-2 cleanly.
    const planDone = detectStarPromptThreadChanges(s2, s3, Date.now());
    expect(planDone.completedTurns).toHaveLength(1);
    expect(planDone.completedTurns[0]?.turnKey).toBe("env-1:thread-1:turn-2");
  });

  it("excludes failed, interrupted, filed, and child turns, and tracks cooldowns", () => {
    const running = makeThread({
      latestTurn: {
        turnId: TurnId.make("turn-1"),
        state: "running",
        requestedAt: "2026-12-07T10:00:00.000Z",
        startedAt: "2026-12-07T10:00:01.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
    });
    const failed = makeThread({
      session: {
        provider: CLAUDE,
        status: "error",
        orchestrationStatus: "error",
        createdAt: "2026-12-07T10:00:00.000Z",
        updatedAt: "2026-12-07T10:01:00.000Z",
      },
      latestTurn: {
        turnId: TurnId.make("turn-1"),
        state: "error",
        requestedAt: "2026-12-07T10:00:00.000Z",
        startedAt: "2026-12-07T10:00:01.000Z",
        completedAt: "2026-12-07T10:01:00.000Z",
        assistantMessageId: null,
      },
    });
    const childCompleted = makeThread({
      id: ThreadId.make("child-1"),
      parentThreadId: ThreadId.make("thread-1"),
      latestTurn: {
        turnId: TurnId.make("turn-child"),
        state: "completed",
        requestedAt: "2026-12-07T10:00:00.000Z",
        startedAt: "2026-12-07T10:00:01.000Z",
        completedAt: "2026-12-07T10:01:00.000Z",
        assistantMessageId: null,
      },
    });

    const prev = snap([
      ["k1", starPromptThreadStateOf({ thread: running, filed: false, snapshot: 1 })],
      [
        "k2",
        starPromptThreadStateOf({
          thread: makeThread({
            id: ThreadId.make("child-1"),
            parentThreadId: ThreadId.make("thread-1"),
          }),
          filed: false,
          snapshot: 1,
        }),
      ],
    ]);
    const next = snap([
      ["k1", starPromptThreadStateOf({ thread: failed, filed: false, snapshot: 1 })],
      ["k2", starPromptThreadStateOf({ thread: childCompleted, filed: false, snapshot: 1 })],
    ]);

    const diff = detectStarPromptThreadChanges(prev, next, Date.now());
    expect(diff.completedTurns).toEqual([]);
    expect(diff.hadNegativeTransition).toBe(true);
    expect(hasBlockingStarPromptAttention(next)).toBe(true);
    expect(remainingStarPromptCooldownMs(1_000, 1_000 + 60_000)).toBe(
      STAR_PROMPT_COOLDOWN_MS - 60_000,
    );
    expect(remainingStarPromptCooldownMs(1_000, 1_000 + STAR_PROMPT_COOLDOWN_MS)).toBe(0);
  });

  it("does not let wrapped or archived failed threads block attention checks", () => {
    const failedThread = makeThread({
      session: {
        provider: CLAUDE,
        status: "error",
        orchestrationStatus: "error",
        createdAt: "2026-12-07T10:00:00.000Z",
        updatedAt: "2026-12-07T10:01:00.000Z",
      },
      latestTurn: {
        turnId: TurnId.make("turn-failed"),
        state: "error",
        requestedAt: "2026-12-07T10:00:00.000Z",
        startedAt: "2026-12-07T10:00:01.000Z",
        completedAt: "2026-12-07T10:01:00.000Z",
        assistantMessageId: null,
      },
    });
    const archivedFailedThread = makeThread({
      id: ThreadId.make("thread-archived"),
      archivedAt: "2026-12-07T10:05:00.000Z",
      session: failedThread.session,
      latestTurn: failedThread.latestTurn,
    });

    const wrappedOnly = snap([
      ["k1", starPromptThreadStateOf({ thread: failedThread, filed: true, snapshot: 1 })],
      ["k2", starPromptThreadStateOf({ thread: archivedFailedThread, filed: false, snapshot: 1 })],
    ]);
    expect(hasBlockingStarPromptAttention(wrappedOnly)).toBe(false);
  });
});
