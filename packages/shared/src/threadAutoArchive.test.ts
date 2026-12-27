import { describe, expect, it } from "vite-plus/test";

import {
  getAutoArchiveThreadInactiveSince,
  isAutoArchiveProtectedThread,
  selectAutoArchiveCandidates,
  type AutoArchiveThreadFields,
} from "./threadAutoArchive.ts";

const NOW_MS = Date.parse("2026-06-18T12:00:00.000Z");

function daysAgo(days: number): string {
  return new Date(NOW_MS - days * 24 * 60 * 60 * 1_000).toISOString();
}

function thread(
  id: string,
  overrides: Partial<Omit<AutoArchiveThreadFields, "id">> = {},
): AutoArchiveThreadFields & { readonly id: string } {
  return {
    createdAt: daysAgo(45),
    updatedAt: daysAgo(45),
    latestUserMessageAt: daysAgo(45),
    archivedAt: null,
    pinnedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    latestTurn: null,
    session: null,
    ...overrides,
    id,
  };
}

describe("thread auto-archive rules", () => {
  it("keeps a pending account switch even with no reset scheduled", () => {
    const waiting = thread("switch", {
      session: { status: "error", lastErrorUsageLimit: { pendingSwitch: "only" } },
    });
    expect(
      selectAutoArchiveCandidates({ threads: [waiting], inactiveDays: 1, nowMs: NOW_MS }),
    ).toEqual([]);
  });

  it("returns no candidates when inactive auto-archive is off", () => {
    expect(
      selectAutoArchiveCandidates({
        threads: [thread("inactive")],
        inactiveDays: 0,
        nowMs: NOW_MS,
      }),
    ).toEqual([]);
  });

  it("includes the cutoff boundary and preserves equal-timestamp input order", () => {
    const candidates = selectAutoArchiveCandidates({
      threads: [
        thread("boundary-first", { updatedAt: daysAgo(30) }),
        thread("recent", {
          updatedAt: new Date(NOW_MS - 30 * 24 * 60 * 60 * 1_000 + 1).toISOString(),
        }),
        thread("boundary-second", { updatedAt: daysAgo(30) }),
      ],
      inactiveDays: 30,
      nowMs: NOW_MS,
    });

    expect(candidates.map(({ id }) => id)).toEqual(["boundary-first", "boundary-second"]);
  });

  it.each([
    ["archived", { archivedAt: daysAgo(1) }],
    ["pinned", { pinnedAt: daysAgo(1) }],
    ["pending approval", { hasPendingApprovals: true }],
    ["pending user input", { hasPendingUserInput: true }],
    ["actionable proposed plan", { hasActionableProposedPlan: true }],
    ["running latest turn", { latestTurn: { state: "running" } }],
    ["running session", { session: { status: "running" } }],
    [
      "running orchestration session",
      { session: { status: "ready", orchestrationStatus: "running" } },
    ],
    ["active session turn", { session: { status: "ready", activeTurnId: "turn-active" } }],
    ["pending background task", { session: { status: "ready", pendingBackgroundTaskCount: 1 } }],
    [
      "command another room agent left running",
      { session: { status: "ready", otherAgentsLeftRunningTasks: [{ kind: "command" }] } },
    ],
  ] satisfies ReadonlyArray<readonly [string, Partial<AutoArchiveThreadFields>]>)(
    "protects a thread with %s",
    (_label, overrides) => {
      expect(isAutoArchiveProtectedThread(thread("protected", overrides))).toBe(true);
    },
  );

  it("uses updatedAt, then latest user message, then creation time for inactivity", () => {
    expect(
      getAutoArchiveThreadInactiveSince(
        thread("updated", {
          createdAt: daysAgo(90),
          latestUserMessageAt: daysAgo(60),
          updatedAt: daysAgo(10),
        }),
      ),
    ).toBe(daysAgo(10));
    expect(
      getAutoArchiveThreadInactiveSince(
        thread("messaged", {
          createdAt: daysAgo(90),
          latestUserMessageAt: daysAgo(60),
          updatedAt: undefined,
        }),
      ),
    ).toBe(daysAgo(60));
    expect(
      getAutoArchiveThreadInactiveSince(
        thread("created", {
          createdAt: daysAgo(90),
          latestUserMessageAt: null,
          updatedAt: undefined,
        }),
      ),
    ).toBe(daysAgo(90));
  });

  it("honors the exclusion callback", () => {
    const candidates = selectAutoArchiveCandidates({
      threads: [thread("excluded"), thread("included")],
      inactiveDays: 30,
      nowMs: NOW_MS,
      isExcluded: ({ id }) => id === "excluded",
    });

    expect(candidates.map(({ id }) => id)).toEqual(["included"]);
  });

  it("keeps a thread whose agent will check back in a session archiving would stop", () => {
    const checkBack = (overrides: { durable?: boolean; recurring?: boolean; dueMs?: number }) => ({
      durable: overrides.durable ?? false,
      recurring: overrides.recurring ?? false,
      exact: true,
      scheduledFor: new Date(overrides.dueMs ?? NOW_MS + 60 * 60 * 1_000).toISOString(),
    });
    const candidates = selectAutoArchiveCandidates({
      threads: [
        thread("checks-back", { checkBacks: [checkBack({})] }),
        // Saved to disk, it outlives the session.
        thread("saved", { checkBacks: [checkBack({ durable: true })] }),
        // Its runtime ended unreported: long past its time.
        thread("stale", { checkBacks: [checkBack({ dueMs: NOW_MS - 24 * 60 * 60 * 1_000 })] }),
        // Claude drops a repeating one after 7 days; this thread was idle 45.
        thread("stale-repeating", { checkBacks: [checkBack({ recurring: true })] }),
      ],
      inactiveDays: 30,
      nowMs: NOW_MS,
    });

    expect(candidates.map(({ id }) => id).toSorted()).toEqual([
      "saved",
      "stale",
      "stale-repeating",
    ]);
  });

  it.each([
    ["pending settings change", { pendingSettingsChange: true }],
    ["pending secret request", { pendingSecretRequest: true }],
    ["pending schedule approval", { pendingScheduleApproval: true }],
    ["live side turns", { sideTurns: [{ sideTurnId: "side-1" }] }],
    ["legacy live side turn", { sideTurn: { sideTurnId: "side-1" } }],
    ["queued follow-ups", { queuedFollowUps: [{ messageId: "msg-1" }] }],
    ["queued follow-up count", { queuedFollowUpCount: 1 }],
    ["in-flight move", { move: { movedAway: undefined } }],
    ["pending move", { pendingMove: { requestId: "move-1" } }],
    ["moving status", { moveStatus: "moving" }],
    ["active goal status", { goalStatus: "active" }],
  ] satisfies ReadonlyArray<readonly [string, Partial<AutoArchiveThreadFields>]>)(
    "protects a thread with %s",
    (_label, overrides) => {
      expect(isAutoArchiveProtectedThread(thread("protected", overrides), NOW_MS)).toBe(true);
    },
  );

  it("does not protect a thread whose move already completed", () => {
    expect(
      isAutoArchiveProtectedThread(
        thread("moved", {
          move: { movedAway: { threadId: "remote-1", movedAt: daysAgo(40) } },
          moveStatus: "moved",
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("expedites settled attached wrapped child threads after 1 day while respecting guards", () => {
    const activeParent = thread("parent-active", {
      createdAt: daysAgo(5),
      updatedAt: daysAgo(0.1),
      latestUserMessageAt: daysAgo(0.1),
    });
    const awaitingParent = thread("parent-awaiting", {
      createdAt: daysAgo(5),
      updatedAt: daysAgo(0.1),
      latestUserMessageAt: daysAgo(0.1),
      awaitedChildThreadCount: 1,
      localChildStarts: [{ childThreadId: "child-setting-up" }],
    });

    const candidates = selectAutoArchiveCandidates({
      threads: [
        activeParent,
        awaitingParent,
        // Eligible: attached, wrapped 2 days ago, settled.
        thread("child-wrapped-ready", {
          parentThreadId: activeParent.id,
          attachedToParent: true,
          createdAt: daysAgo(3),
          updatedAt: daysAgo(2),
          latestUserMessageAt: daysAgo(2),
          doneOverride: { state: "done", at: daysAgo(2) },
        }),
        // Eligible even when parent awaits another child, because this child handed back its latest turn.
        thread("child-handed-back-sibling", {
          parentThreadId: awaitingParent.id,
          attachedToParent: true,
          createdAt: daysAgo(3),
          updatedAt: daysAgo(2),
          latestUserMessageAt: daysAgo(2),
          handedBackTurnId: "turn-1",
          latestTurn: { state: "completed", turnId: "turn-1", completedAt: daysAgo(2) },
          doneOverride: { state: "done", at: daysAgo(2) },
        }),
        // Too fresh since wrap: updated 5 days ago, but only wrapped 12 hours ago.
        thread("child-wrapped-recently", {
          parentThreadId: activeParent.id,
          attachedToParent: true,
          createdAt: daysAgo(5),
          updatedAt: daysAgo(5),
          latestUserMessageAt: daysAgo(5),
          doneOverride: { state: "done", at: daysAgo(0.5) },
        }),
        // Detached child keeps the full 30-day window.
        thread("child-detached", {
          parentThreadId: activeParent.id,
          attachedToParent: false,
          createdAt: daysAgo(3),
          updatedAt: daysAgo(2),
          latestUserMessageAt: daysAgo(2),
          doneOverride: { state: "done", at: daysAgo(2) },
        }),
        // Activity after wrap invalidates the stale doneOverride.
        thread("child-active-after-wrap", {
          parentThreadId: activeParent.id,
          attachedToParent: true,
          createdAt: daysAgo(5),
          updatedAt: daysAgo(2),
          latestUserMessageAt: daysAgo(2),
          doneOverride: { state: "done", at: daysAgo(3) },
        }),
        // Reopened explicitly.
        thread("child-reopened", {
          parentThreadId: activeParent.id,
          attachedToParent: true,
          createdAt: daysAgo(5),
          updatedAt: daysAgo(2),
          latestUserMessageAt: daysAgo(2),
          doneOverride: { state: "active", at: daysAgo(2) },
        }),
        // Parent still awaiting an un-handed-back child.
        thread("child-awaiting-parent", {
          parentThreadId: awaitingParent.id,
          attachedToParent: true,
          createdAt: daysAgo(3),
          updatedAt: daysAgo(2),
          latestUserMessageAt: daysAgo(2),
          doneOverride: { state: "done", at: daysAgo(2) },
        }),
        // Parent still setting this child up.
        thread("child-setting-up", {
          parentThreadId: awaitingParent.id,
          attachedToParent: true,
          createdAt: daysAgo(45),
          updatedAt: daysAgo(45),
          latestUserMessageAt: daysAgo(45),
          doneOverride: { state: "done", at: daysAgo(45) },
        }),
      ],
      inactiveDays: 30,
      nowMs: NOW_MS,
    });

    expect(candidates.map(({ id }) => id)).toEqual([
      "child-wrapped-ready",
      "child-handed-back-sibling",
    ]);

    // Still archives nothing when auto-archive is disabled.
    expect(
      selectAutoArchiveCandidates({
        threads: [
          activeParent,
          thread("child-wrapped-disabled", {
            parentThreadId: activeParent.id,
            attachedToParent: true,
            createdAt: daysAgo(3),
            updatedAt: daysAgo(2),
            latestUserMessageAt: daysAgo(2),
            doneOverride: { state: "done", at: daysAgo(2) },
          }),
        ],
        inactiveDays: 0,
        nowMs: NOW_MS,
      }),
    ).toEqual([]);
  });
});
