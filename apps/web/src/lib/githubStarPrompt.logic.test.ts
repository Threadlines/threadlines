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
  finishedReplyKeyOf,
  remainingStarPromptCooldownMs,
  STAR_PROMPT_COOLDOWN_MS,
  STAR_PROMPT_PRESENCE_MS,
  type StarPromptThreadSnapshot,
  type StarPromptThreadState,
  starPromptThreadStateOf,
  starPromptWaitMs,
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
    expect(detectStarPromptThreadChanges(null, first).completedTurnKeys).toEqual([]);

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
    expect(detectStarPromptThreadChanges(first, reconnected).completedTurnKeys).toEqual([]);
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

    const firstDone = detectStarPromptThreadChanges(s0, s1);
    expect(firstDone.completedTurnKeys).toEqual(["env-1:thread-1:turn-1"]);

    // Child returned on the same settled turnId -> must NOT double-count.
    const afterChild = detectStarPromptThreadChanges(s1, s2);
    expect(afterChild.completedTurnKeys).toEqual([]);

    // Plan Ready settled turn -> counts turn-2 cleanly.
    const planDone = detectStarPromptThreadChanges(s2, s3);
    expect(planDone.completedTurnKeys).toEqual(["env-1:thread-1:turn-2"]);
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

    const diff = detectStarPromptThreadChanges(prev, next);
    expect(diff.completedTurnKeys).toEqual([]);
    expect(diff.hadNegativeTransition).toBe(true);
    expect(remainingStarPromptCooldownMs(1_000, 1_000 + 60_000)).toBe(
      STAR_PROMPT_COOLDOWN_MS - 60_000,
    );
    expect(remainingStarPromptCooldownMs(1_000, 1_000 + STAR_PROMPT_COOLDOWN_MS)).toBe(0);
  });

  it("does not start a cooldown when a wrapped or archived thread fails", () => {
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

    const before = snap([
      ["k1", starPromptThreadStateOf({ thread: makeThread(), filed: true, snapshot: 1 })],
      [
        "k2",
        starPromptThreadStateOf({
          thread: { ...archivedFailedThread, session: makeThread().session, latestTurn: null },
          filed: false,
          snapshot: 1,
        }),
      ],
    ]);
    const wrappedOnly = snap([
      ["k1", starPromptThreadStateOf({ thread: failedThread, filed: true, snapshot: 1 })],
      ["k2", starPromptThreadStateOf({ thread: archivedFailedThread, filed: false, snapshot: 1 })],
    ]);
    expect(detectStarPromptThreadChanges(before, wrappedOnly).hadNegativeTransition).toBe(false);
  });

  it("reads a finished reply from the open chat alone, whatever other chats need", () => {
    const finishedTurn = {
      turnId: TurnId.make("turn-1"),
      state: "completed" as const,
      requestedAt: "2026-12-07T10:00:00.000Z",
      startedAt: "2026-12-07T10:00:01.000Z",
      completedAt: "2026-12-07T10:01:00.000Z",
      assistantMessageId: null,
    };
    const threads = snap([
      [
        "finished",
        starPromptThreadStateOf({
          thread: makeThread({ latestTurn: finishedTurn }),
          filed: false,
          snapshot: 1,
        }),
      ],
      [
        "asking",
        starPromptThreadStateOf({
          thread: makeThread({ latestTurn: finishedTurn, hasPendingApprovals: true }),
          filed: false,
          snapshot: 1,
        }),
      ],
    ]);
    expect(finishedReplyKeyOf(threads, "finished")).toBe("finished:turn-1");
    expect(finishedReplyKeyOf(threads, "asking")).toBeNull();
    expect(finishedReplyKeyOf(threads, null)).toBeNull();
  });

  it("waits for a pause while someone is there, and gives up once they are gone", () => {
    const moment = {
      nowMs: 100_000,
      lastTouchAtMs: 99_000,
      replyShownAtMs: 50_000,
      cooldownRemainingMs: 0,
      pauseMs: 2_000,
    };
    expect(starPromptWaitMs(moment)).toBe(1_000);
    expect(starPromptWaitMs({ ...moment, nowMs: 101_000 })).toBe(0);
    // A reply that lands while they scroll gets its own pause.
    expect(starPromptWaitMs({ ...moment, replyShownAtMs: 100_000 })).toBe(2_000);
    // Typing, no finished reply, nobody touching the app, or a cooldown that outlasts their visit.
    expect(starPromptWaitMs({ ...moment, lastTouchAtMs: null })).toBeNull();
    expect(starPromptWaitMs({ ...moment, replyShownAtMs: null })).toBeNull();
    expect(starPromptWaitMs({ ...moment, nowMs: 99_000 + STAR_PROMPT_PRESENCE_MS + 1 })).toBeNull();
    expect(starPromptWaitMs({ ...moment, cooldownRemainingMs: 60_000 })).toBeNull();
  });
});
