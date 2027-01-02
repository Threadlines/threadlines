import { MessageId, ProviderDriverKind, TurnId, VerificationRunId } from "@threadlines/contracts";
import {
  attentionAfterVerification,
  sidebarVerificationStatusOf,
  visibleFailedCheckId,
} from "@threadlines/shared/threadVerification";
import { describe, expect, it } from "vite-plus/test";
import type { SidebarThreadSummary } from "../types";

import {
  type AlertSound,
  type AlertSoundCue,
  type AlertSoundPhase,
  type AlertSoundSnapshot,
  type AlertSoundThread,
  ATTENTION_HOLD_MS,
  alertSoundChanges,
  alertSoundThreadOf,
  DONE_HOLD_MS,
  dueAlertSound,
  queueAlertSoundCues,
  takeDueAlertSoundCues,
} from "./alertSound";

const thread = (
  phase: AlertSoundPhase,
  overrides: Partial<AlertSoundThread> = {},
): AlertSoundThread => ({ phase, turnId: "turn-1", filed: false, snapshot: 1, ...overrides });

const snapshot = (threads: Record<string, AlertSoundThread>): AlertSoundSnapshot =>
  new Map(Object.entries(threads));

const cue = (sound: AlertSound, overrides: Partial<AlertSoundCue> = {}): AlertSoundCue => ({
  sound,
  turnId: "turn-1",
  snapshot: 1,
  ...overrides,
});

const nobodyWatching = () => false;

describe("alert sound", () => {
  const earlier = "2026-07-28T11:00:00.000Z";
  const visit = "2026-07-28T11:02:00.000Z";
  const scheduledAttention = {
    messageId: MessageId.make("message-check"),
    turnId: TurnId.make("turn-check"),
    previousTurnId: TurnId.make("turn-1"),
    previousStartedAt: earlier,
    previousUserMessageAt: earlier,
    previousCompletedAt: earlier,
    previousActivityAt: earlier,
    previousFailedAt: null,
    quiet: true,
  };
  const checked = {
    scheduledAttention,
    latestTurn: {
      turnId: scheduledAttention.turnId,
      state: "completed",
      startedAt: visit,
      completedAt: "2026-07-28T11:05:00.000Z",
    },
    session: null,
  } as SidebarThreadSummary;
  const running = {
    ...checked,
    scheduledAttention: { ...scheduledAttention, quiet: false },
    session: { status: "running" } as never,
    latestTurn: { ...checked.latestTurn!, state: "running", completedAt: null },
  } satisfies SidebarThreadSummary;

  const capturing = {
    ...running,
    session: {
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      orchestrationStatus: "ready",
      createdAt: earlier,
      updatedAt: visit,
    },
  } satisfies SidebarThreadSummary;
  const firstCheck = {
    ...capturing,
    scheduledAttention: {
      ...capturing.scheduledAttention,
      previousTurnId: null,
      previousCompletedAt: null,
      previousStartedAt: null,
    },
  };

  it.each([
    ["an earlier reply", capturing],
    ["a completed message awaiting capture", { ...capturing, latestTurn: checked.latestTurn }],
    ["no session in the update", { ...capturing, session: null }],
    ["no earlier result", firstCheck],
    [
      "another check-back scheduled",
      {
        ...firstCheck,
        latestTurn: checked.latestTurn,
        checkBacks: [
          {
            id: "wake-1",
            participantId: null,
            scheduledFor: "2026-07-28T12:00:00.000Z",
            exact: true,
            recurring: false,
            durable: false,
          },
        ],
      },
    ],
    [
      "an earlier failure",
      {
        ...capturing,
        scheduledAttention: { ...capturing.scheduledAttention, previousFailedAt: earlier },
      },
    ],
  ] as const)("cues a finding after an interim update with %s", (_, pending) => {
    const interim = snapshot({ a: alertSoundThreadOf(pending, false, 1, undefined) });
    const finding = { ...pending, latestTurn: checked.latestTurn, scheduledAttention: undefined };
    const after = snapshot({ a: alertSoundThreadOf(finding, false, 1, undefined) });

    const changes = alertSoundChanges(interim, after);

    expect(changes.get("a")).toEqual(cue("done", { turnId: scheduledAttention.turnId }));
  });

  it("cues the finding even if the previous turn's late failure already sounded", () => {
    const late = { ...capturing, verificationStatus: "failed" } as const;
    const interim = snapshot({ a: alertSoundThreadOf(late, false, 1, undefined) });
    const finding = { ...checked, scheduledAttention: undefined };
    const after = snapshot({ a: alertSoundThreadOf(finding, false, 1, undefined) });

    const changes = alertSoundChanges(interim, after);

    expect(changes.get("a")).toEqual(cue("done", { turnId: scheduledAttention.turnId }));
  });

  // Only some open requests outrank the working status in the sidebar.
  const requests = [
    ["blocking question", { hasPendingUserInput: true, hasBlockingUserInput: true }],
    ["approval", { pendingScheduleApproval: true }],
    ["blocked goal", { goalStatus: "blocked" }],
    ["budget limit", { goalStatus: "budgetLimited" }],
    ["stopped goal", { goalEndedByLimit: true }],
    ["question", { hasPendingUserInput: true, hasBlockingUserInput: false }],
    ["plan", { interactionMode: "plan", hasActionableProposedPlan: true }],
  ] as const;

  const prior = {
    ...checked,
    latestTurn: {
      ...checked.latestTurn!,
      turnId: scheduledAttention.previousTurnId,
      startedAt: earlier,
      completedAt: earlier,
    },
    scheduledAttention: undefined,
  };

  it.each(requests)("preserves an unread %s cue while the check is working", (_, request) => {
    const previous = alertSoundThreadOf({ ...prior, ...request }, false, 1, undefined);
    const active = alertSoundThreadOf({ ...running, ...request }, false, 1, undefined, previous);
    const held = new Map([["a", cue("attention")]]);

    const sound = dueAlertSound(held, snapshot({ a: active }), nobodyWatching);

    expect(sound).toBe("attention");
  });

  it.each(requests)("does not repeat a %s when the check settles", (_, request) => {
    const previous = alertSoundThreadOf({ ...prior, ...request }, false, 1, visit);
    const active = alertSoundThreadOf({ ...running, ...request }, false, 1, visit, previous);
    const settled = { ...capturing, latestTurn: checked.latestTurn };
    const result = alertSoundThreadOf({ ...settled, ...request }, false, 1, visit, active);

    const changes = alertSoundChanges(snapshot({ a: active }), snapshot({ a: result }));

    expect(changes.size).toBe(0);
  });

  it("does not repeat a blocked goal if the ready update and quiet result arrive together", () => {
    const goal = { goalStatus: "blocked" } as const;
    const previous = alertSoundThreadOf({ ...prior, ...goal }, false, 1, visit);
    const active = alertSoundThreadOf({ ...running, ...goal }, false, 1, visit, previous);
    const result = alertSoundThreadOf({ ...checked, ...goal }, false, 1, visit, active);

    const changes = alertSoundChanges(snapshot({ a: active }), snapshot({ a: result }));

    expect(changes.size).toBe(0);
  });

  it.each(["quiet", "finding"] as const)(
    "does not reveal an old goal behind a failed verification at dispatch before a %s result",
    (outcome) => {
      const goal = { goalStatus: "blocked" } as const;
      const failure = { ...goal, verificationStatus: "failed" } as const;
      const retained = { ...running.scheduledAttention, retainedFailedCheckId: "old" };
      const previous = alertSoundThreadOf({ ...prior, ...failure }, false, 1, visit);
      const pending = {
        ...prior,
        ...failure,
        scheduledAttention: { ...retained, turnId: null },
      };
      const dispatch = alertSoundThreadOf(pending, false, 1, visit, previous);
      const active = alertSoundThreadOf(
        { ...running, ...failure, scheduledAttention: retained },
        false,
        1,
        visit,
        dispatch,
      );
      const end =
        outcome === "quiet"
          ? { ...checked, ...failure, scheduledAttention: { ...retained, quiet: true } }
          : { ...checked, ...goal, scheduledAttention: undefined };
      const result = alertSoundThreadOf(end, false, 1, visit, active);

      const early = alertSoundChanges(snapshot({ a: previous }), snapshot({ a: dispatch }));
      const started = alertSoundChanges(snapshot({ a: dispatch }), snapshot({ a: active }));
      const latest = snapshot({ a: result });
      const captured = alertSoundChanges(snapshot({ a: active }), latest);

      expect(previous.phase).toBe("failed");
      expect(dispatch.turnId).toBeNull();
      expect(early.size).toBe(0);
      expect(started.size).toBe(0);
      expect(dueAlertSound(captured, latest, nobodyWatching)).toBe(
        outcome === "quiet" ? null : "attention",
      );
    },
  );

  it("announces a newly blocked goal only when verification and work stop", () => {
    const goal = { goalStatus: "blocked" } as const;
    const verifying = { ...goal, verificationStatus: "running" } as const;
    const previous = alertSoundThreadOf({ ...prior, ...verifying }, false, 1, visit);
    const active = alertSoundThreadOf({ ...running, ...verifying }, false, 1, visit, previous);
    const result = alertSoundThreadOf({ ...checked, ...goal }, false, 1, visit, active);

    const started = alertSoundChanges(snapshot({ a: previous }), snapshot({ a: active }));
    const latest = snapshot({ a: result });
    const settled = alertSoundChanges(snapshot({ a: active }), latest);

    expect(started.size).toBe(0);
    expect(dueAlertSound(settled, latest, nobodyWatching)).toBe("attention");
  });

  it("keeps a cue when an approval covers a newly blocked goal after a quiet check", () => {
    const goal = { ...checked, goalStatus: "blocked" } as const;
    const settled = alertSoundThreadOf(checked, false, 1, visit);
    const blocked = alertSoundThreadOf(goal, false, 1, visit, settled);
    const approval = alertSoundThreadOf(
      { ...goal, hasPendingApprovals: true },
      false,
      1,
      visit,
      blocked,
    );
    const first = alertSoundChanges(snapshot({ a: settled }), snapshot({ a: blocked }));
    const latest = snapshot({ a: approval });
    const second = alertSoundChanges(snapshot({ a: blocked }), latest);
    const queue = queueAlertSoundCues(queueAlertSoundCues(new Map(), first, 0), second, 100);
    const { due } = takeDueAlertSoundCues(queue, ATTENTION_HOLD_MS, latest);

    expect(dueAlertSound(due, latest, nobodyWatching)).toBe("attention");
  });

  it("still cues a new approval that takes over from an earlier blocked goal", () => {
    const goal = { goalStatus: "blocked" } as const;
    const previous = alertSoundThreadOf({ ...prior, ...goal }, false, 1, visit);
    const active = alertSoundThreadOf({ ...running, ...goal }, false, 1, visit, previous);
    const next = alertSoundThreadOf(
      { ...running, ...goal, hasPendingApprovals: true },
      false,
      1,
      visit,
      active,
    );

    const changes = alertSoundChanges(snapshot({ a: active }), snapshot({ a: next }));

    expect(changes.get("a")?.sound).toBe("attention");
  });

  it("announces a new nonblocking question once work stops", () => {
    const question = { hasPendingUserInput: true, hasBlockingUserInput: false };
    const active = alertSoundThreadOf(
      { ...running, ...question },
      false,
      1,
      undefined,
      thread("working"),
    );
    const ready = alertSoundThreadOf({ ...capturing, ...question }, false, 1, undefined, active);

    const changes = alertSoundChanges(snapshot({ a: active }), snapshot({ a: ready }));

    expect(changes.get("a")?.sound).toBe("attention");
  });

  const blocked = { goalStatus: "blocked" } as const;
  const blockedBefore = alertSoundThreadOf({ ...prior, ...blocked }, false, 1, visit);

  it.each(requests)("cues the finding when an earlier %s stays open", (_, request) => {
    const previous = alertSoundThreadOf({ ...prior, ...request }, false, 1, visit);
    const active = alertSoundThreadOf({ ...running, ...request }, false, 1, visit, previous);
    const finding = { ...checked, ...request, scheduledAttention: undefined };
    const result = alertSoundThreadOf(finding, false, 1, visit, active);
    const latest = snapshot({ a: result });

    const changes = alertSoundChanges(snapshot({ a: active }), latest);

    expect(dueAlertSound(changes, latest, nobodyWatching)).toBe("attention");
    expect(alertSoundChanges(latest, latest).size).toBe(0);
  });

  it.each(requests)("cues a finding behind a %s after reconnecting mid-check", (_, request) => {
    const active = alertSoundThreadOf({ ...running, ...request }, false, 2, visit, blockedBefore);
    const finding = { ...checked, ...request, scheduledAttention: undefined };
    const result = alertSoundThreadOf(finding, false, 2, visit, active);
    const latest = snapshot({ a: result });

    const changes = alertSoundChanges(snapshot({ a: active }), latest);

    expect(dueAlertSound(changes, latest, nobodyWatching)).toBe("attention");
  });

  it("does not repeat an earlier blocking question when a temporary approval closes", () => {
    const question = { hasPendingUserInput: true, hasBlockingUserInput: true };
    const previous = alertSoundThreadOf({ ...prior, ...question }, false, 1, visit);
    const pending = { ...running, ...question, hasPendingApprovals: true };
    const during = alertSoundThreadOf(pending, false, 1, visit, previous);
    const result = alertSoundThreadOf({ ...capturing, ...question }, false, 1, visit, during);

    const changes = alertSoundChanges(snapshot({ a: during }), snapshot({ a: result }));

    expect(changes.size).toBe(0);
  });

  it.each([
    ["question", { hasPendingUserInput: true, hasBlockingUserInput: false }],
    ["goal", { goalStatus: "blocked" }],
    ["plan", { interactionMode: "plan", hasActionableProposedPlan: true }],
    ["approval", { hasPendingApprovals: true }],
  ] as const)("only announces a new %s once across repeated readings and capture", (_, request) => {
    const previous = alertSoundThreadOf(prior, false, 1, visit);
    const active = alertSoundThreadOf(running, false, 1, visit, previous);
    const ready = { ...capturing, latestTurn: checked.latestTurn, ...request };
    const first = alertSoundThreadOf(ready, false, 1, visit, active);
    const again = alertSoundThreadOf(ready, false, 1, visit, first);
    const finding = { ...checked, ...request, scheduledAttention: undefined };
    const result = alertSoundThreadOf(finding, false, 1, visit, again);

    const cueAtReady = alertSoundChanges(snapshot({ a: active }), snapshot({ a: first }));
    const reread = alertSoundChanges(snapshot({ a: first }), snapshot({ a: again }));
    const settled = alertSoundChanges(snapshot({ a: again }), snapshot({ a: result }));

    expect(cueAtReady.get("a")?.sound).toBe("attention");
    expect(reread.size).toBe(0);
    expect(settled.size).toBe(0);
  });

  it("does not announce a new question twice when an approval briefly covers it", () => {
    const active = alertSoundThreadOf(running, false, 1, visit);
    const question = { ...capturing, hasPendingUserInput: true, hasBlockingUserInput: false };
    const first = alertSoundThreadOf(question, false, 1, visit, active);
    const approval = { ...question, hasPendingApprovals: true };
    const during = alertSoundThreadOf(approval, false, 1, visit, first);
    const restored = alertSoundThreadOf(question, false, 1, visit, during);
    const finished = { ...question, latestTurn: checked.latestTurn, scheduledAttention: undefined };
    const result = alertSoundThreadOf(finished, false, 1, visit, restored);

    const sounds = [active, first, during, restored, result].flatMap((current, i, all) =>
      i
        ? [...alertSoundChanges(snapshot({ a: all[i - 1]! }), snapshot({ a: current })).values()]
        : [],
    );

    expect(sounds.map((change) => change.request)).toEqual(["Awaiting Input", "Pending Approval"]);
  });

  it("keeps an unsounded question eligible when a temporary approval closes during the hold", () => {
    const active = alertSoundThreadOf(running, false, 1, visit);
    const question = { ...capturing, hasPendingUserInput: true, hasBlockingUserInput: false };
    const first = alertSoundThreadOf(question, false, 1, visit, active);
    const approval = { ...question, hasPendingApprovals: true };
    const during = alertSoundThreadOf(approval, false, 1, visit, first);
    const restored = alertSoundThreadOf(question, false, 1, visit, during);
    const ask = alertSoundChanges(snapshot({ a: active }), snapshot({ a: first }));
    const confirm = alertSoundChanges(snapshot({ a: first }), snapshot({ a: during }));
    const held = queueAlertSoundCues(new Map(), ask, 200);
    const combined = queueAlertSoundCues(held, confirm, 300);
    const { due, waiting } = takeDueAlertSoundCues(combined, 200 + ATTENTION_HOLD_MS);

    expect(dueAlertSound(due, snapshot({ a: restored }), nobodyWatching)).toBe("attention");
    expect(dueAlertSound(due, snapshot({ a: during }), nobodyWatching)).toBe("attention");
    expect(dueAlertSound(due, snapshot({ a: active }), nobodyWatching)).toBeNull();
    expect(dueAlertSound(due, snapshot({ a: restored }), () => true)).toBeNull();
    expect(waiting.size).toBe(0);
  });

  it.each([
    ["new turn", { turnId: "other" }],
    ["reconnect", { snapshot: 2 }],
  ] as const)("does not merge held requests across a %s", (_, newer) => {
    const ask = cue("attention", { request: "Awaiting Input" });
    const approve = cue("attention", { request: "Pending Approval", ...newer });
    const held = queueAlertSoundCues(new Map(), new Map([["a", ask]]), 0);
    const combined = queueAlertSoundCues(held, new Map([["a", approve]]), 10);
    const restored = thread("needs-you", { request: "Awaiting Input", ...newer });
    const { due } = takeDueAlertSoundCues(combined, 10 + ATTENTION_HOLD_MS);

    expect(dueAlertSound(due, snapshot({ a: restored }), nobodyWatching)).toBeNull();
  });

  it.each([false, true])(
    "keeps a goal silent under a dismissed question, reconnect %s",
    (reconnect) => {
      const both = { ...blocked, hasPendingUserInput: true, hasBlockingUserInput: false };
      const previous = alertSoundThreadOf({ ...prior, ...both }, false, 1, visit);
      const count = reconnect ? 2 : 1;
      const active = alertSoundThreadOf({ ...running, ...both }, false, count, visit, previous);
      const dismissed = alertSoundThreadOf({ ...running, ...blocked }, false, count, visit, active);
      const ready = alertSoundThreadOf(
        { ...capturing, ...blocked },
        false,
        count,
        visit,
        dismissed,
      );
      const quiet = alertSoundThreadOf({ ...checked, ...blocked }, false, count, visit, ready);

      const sounds = [active, dismissed, ready, quiet].flatMap((current, i, all) =>
        i ? [...alertSoundChanges(snapshot({ a: all[i - 1]! }), snapshot({ a: current }))] : [],
      );

      expect(sounds).toEqual([]);
    },
  );

  it("alerts once when a session fails behind an earlier question", () => {
    const open = { hasPendingUserInput: true, hasBlockingUserInput: false };
    const previous = alertSoundThreadOf({ ...prior, ...open }, false, 1, visit);
    const active = alertSoundThreadOf({ ...running, ...open }, false, 1, visit, previous);
    const failure = {
      ...capturing,
      ...open,
      session: { ...capturing.session, status: "error", orchestrationStatus: "error" },
      scheduledAttention: undefined,
    } as const;
    const failed = alertSoundThreadOf(failure, false, 1, visit, active);
    const end = { ...failure, latestTurn: { ...checked.latestTurn!, state: "error" } } as const;
    const settled = alertSoundThreadOf(end, false, 1, visit, failed);

    const cues = alertSoundChanges(snapshot({ a: active }), snapshot({ a: failed }));
    const later = alertSoundChanges(snapshot({ a: failed }), snapshot({ a: settled }));

    expect(dueAlertSound(cues, snapshot({ a: settled }), nobodyWatching)).toBe("attention");
    expect(later.size).toBe(0);
  });

  it.each([undefined, blockedBefore])(
    "keeps a goal quiet when first seen mid-check",
    (previous) => {
      const active = alertSoundThreadOf({ ...running, ...blocked }, false, 2, visit, previous);
      const result = alertSoundThreadOf({ ...checked, ...blocked }, false, 2, visit, active);

      const changes = alertSoundChanges(snapshot({ a: active }), snapshot({ a: result }));

      expect(changes.size).toBe(0);
    },
  );

  it("alerts when a question starts blocking during a check", () => {
    const open = { hasPendingUserInput: true, hasBlockingUserInput: false };
    const previous = alertSoundThreadOf({ ...prior, ...open }, false, 1, visit);
    const active = alertSoundThreadOf({ ...running, ...open }, false, 1, visit, previous);
    const blocking = { ...running, ...open, hasBlockingUserInput: true };
    const next = alertSoundThreadOf(blocking, false, 1, visit, active);

    const changes = alertSoundChanges(snapshot({ a: active }), snapshot({ a: next }));

    expect(changes.get("a")?.sound).toBe("attention");
  });

  const approvalDuring = alertSoundThreadOf(
    { ...running, ...blocked, hasPendingApprovals: true },
    false,
    1,
    visit,
    blockedBefore,
  );
  const restored = alertSoundThreadOf(
    { ...capturing, ...blocked },
    false,
    1,
    visit,
    approvalDuring,
  );

  it("announces an approval in the first scheduled update", () => {
    const changes = alertSoundChanges(
      snapshot({ a: blockedBefore }),
      snapshot({ a: approvalDuring }),
    );

    expect(changes.get("a")?.sound).toBe("attention");
  });

  it("does not replay the old goal after the approval closes", () => {
    const changes = alertSoundChanges(snapshot({ a: approvalDuring }), snapshot({ a: restored }));

    expect(changes.size).toBe(0);
  });

  it("drops the approval cue when only the earlier blocked goal remains", () => {
    const cues = alertSoundChanges(snapshot({ a: blockedBefore }), snapshot({ a: approvalDuring }));
    const held = queueAlertSoundCues(new Map(), cues, 0);
    const { due } = takeDueAlertSoundCues(held, ATTENTION_HOLD_MS);

    const sound = dueAlertSound(due, snapshot({ a: restored }), nobodyWatching);

    expect(due.get("a")?.sound).toBe("attention");
    expect(sound).toBeNull();
  });

  const plan = { interactionMode: "plan", hasActionableProposedPlan: true } as const;
  it.each([
    ["still unread", blocked, undefined, "attention"],
    ["already seen", blocked, visit, null],
    ["only an earlier plan remains", plan, undefined, null],
  ] as const)("rechecks a queued goal after an approval when %s", (_, left, seen, expected) => {
    const initialNeeds = { ...blocked, ...left };
    const goal = alertSoundThreadOf({ ...prior, ...initialNeeds }, false, 1, undefined);
    const active = alertSoundThreadOf({ ...running, ...initialNeeds }, false, 1, undefined, goal);
    const open = { ...running, ...initialNeeds, hasPendingApprovals: true };
    const pending = alertSoundThreadOf(open, false, 1, undefined, active);
    const closed = alertSoundThreadOf({ ...running, ...left }, false, 1, seen, pending);
    const initial = alertSoundChanges(snapshot({ a: thread("working") }), snapshot({ a: goal }));
    const ask = alertSoundChanges(snapshot({ a: active }), snapshot({ a: pending }));
    const queued = queueAlertSoundCues(queueAlertSoundCues(new Map(), initial, 0), ask, 100);
    const latest = snapshot({ a: closed });

    const { due, waiting } = takeDueAlertSoundCues(queued, ATTENTION_HOLD_MS, latest);

    expect(dueAlertSound(due, latest, nobodyWatching)).toBe(expected);
    expect(waiting.size).toBe(0);
  });

  it("does not let a withdrawn approval swallow the finding that replaced it", () => {
    const cues = alertSoundChanges(snapshot({ a: blockedBefore }), snapshot({ a: approvalDuring }));
    const held = queueAlertSoundCues(new Map(), cues, 0);
    const finding = alertSoundThreadOf(
      { ...checked, scheduledAttention: undefined },
      false,
      1,
      visit,
    );
    const latest = snapshot({ a: finding });
    const done = alertSoundChanges(snapshot({ a: approvalDuring }), latest);
    const queued = queueAlertSoundCues(held, done, 10);
    const { due } = takeDueAlertSoundCues(queued, DONE_HOLD_MS + 10);

    const sound = dueAlertSound(due, latest, nobodyWatching);

    expect(sound).toBe("done");
  });

  it("stays silent when a ready update is followed by a quiet result", () => {
    const interim = snapshot({ a: alertSoundThreadOf(capturing, false, 1, undefined) });
    const after = snapshot({ a: alertSoundThreadOf(checked, false, 1, undefined) });

    const changes = alertSoundChanges(interim, after);

    expect(changes.size).toBe(0);
  });

  it.each([
    ["an earlier reply", checked],
    [
      "a retained verification failure",
      {
        ...checked,
        scheduledAttention: { ...scheduledAttention, retainedFailedCheckId: "old" },
        verificationStatus: "failed",
      },
    ],
    [
      "an earlier failure",
      {
        ...checked,
        scheduledAttention: { ...scheduledAttention, previousFailedAt: earlier },
      },
    ],
  ] as const)("does not replay %s as a quiet check ends", (_, result) => {
    const before = snapshot({ a: alertSoundThreadOf(running, false, 1, undefined) });
    const after = snapshot({ a: alertSoundThreadOf(result, false, 1, undefined) });

    expect(alertSoundChanges(before, after).size).toBe(0);
  });

  it("still signals a new verification failure after a quiet check", () => {
    const failed = { ...checked, verificationStatus: "failed" } as const;
    const before = snapshot({ a: alertSoundThreadOf(running, false, 1, undefined) });
    const after = snapshot({ a: alertSoundThreadOf(failed, false, 1, undefined) });
    expect(alertSoundChanges(before, after).get("a")?.sound).toBe("done");
  });

  it("sounds once when a check fails while the previous turn's failure is still on hold", () => {
    const active = alertSoundThreadOf(running, false, 1, visit);
    const previousFailed = {
      ...capturing,
      scheduledAttention: {
        ...capturing.scheduledAttention,
        previousCompletedAt: "2026-07-28T11:04:00.000Z",
      },
      verificationStatus: "failed",
    } as const;
    const priorFailure = alertSoundThreadOf(previousFailed, false, 1, visit, active);
    const first = snapshot({ a: priorFailure });
    const held = queueAlertSoundCues(
      new Map(),
      alertSoundChanges(snapshot({ a: active }), first),
      0,
    );
    expect(held.get("a")?.turnId).toBe(scheduledAttention.previousTurnId);

    const error = {
      ...capturing,
      scheduledAttention: undefined,
      session: { ...capturing.session, status: "error", orchestrationStatus: "error" },
    } as const;
    const failed = alertSoundThreadOf(error, false, 1, visit, priorFailure);
    const second = snapshot({ a: failed });
    const queued = queueAlertSoundCues(held, alertSoundChanges(first, second), 500);
    const end = { ...error, latestTurn: { ...checked.latestTurn!, state: "error" } } as const;
    const settled = snapshot({ a: alertSoundThreadOf(end, false, 1, visit, failed) });
    const { due, waiting } = takeDueAlertSoundCues(queued, DONE_HOLD_MS, settled);
    expect(dueAlertSound(due, settled, nobodyWatching)).toBe("done");
    expect(waiting.size).toBe(0);
    expect(alertSoundChanges(second, settled).size).toBe(0);
  });

  it("keeps a new failure audible through the first check after a read reply", () => {
    const verifying = alertSoundThreadOf(
      { ...prior, verificationStatus: "running" },
      false,
      1,
      visit,
    );
    const failed = alertSoundThreadOf(
      { ...prior, verificationStatus: "failed" },
      false,
      1,
      visit,
      verifying,
    );
    const cues = alertSoundChanges(snapshot({ a: verifying }), snapshot({ a: failed }));
    const held = queueAlertSoundCues(new Map(), cues, 0);
    const checking = {
      ...running,
      scheduledAttention: { ...running.scheduledAttention, retainedFailedCheckId: "failure" },
      verificationStatus: "failed",
    } as const;
    const busy = alertSoundThreadOf(checking, false, 1, visit, failed);
    const quiet = alertSoundThreadOf(
      {
        ...checked,
        scheduledAttention: { ...checking.scheduledAttention, quiet: true },
        verificationStatus: "failed",
      },
      false,
      1,
      visit,
      busy,
    );
    const read = alertSoundThreadOf(checking, false, 1, "2026-07-28T11:06:00.000Z", busy);
    const { due } = takeDueAlertSoundCues(held, DONE_HOLD_MS);
    expect(dueAlertSound(due, snapshot({ a: busy }), nobodyWatching)).toBe("done");
    expect(dueAlertSound(due, snapshot({ a: quiet }), nobodyWatching)).toBe("done");
    expect(dueAlertSound(due, snapshot({ a: read }), nobodyWatching)).toBeNull();
    expect(dueAlertSound(due, snapshot({ a: busy }), () => true)).toBeNull();
    expect(alertSoundChanges(snapshot({ a: busy }), snapshot({ a: quiet })).size).toBe(0);
  });

  it("keeps an unread late verification failure audible when another check starts", () => {
    // The user saw the original reply. Its verification outlasted a quiet check.
    const { turnId, previousTurnId } = scheduledAttention;
    const run = {
      runId: VerificationRunId.make("verify-original"),
      turnId: previousTurnId,
      rootTurnId: previousTurnId,
      scriptId: "verify",
      scriptName: "Verify",
      command: "pnpm test",
      trigger: "auto",
      status: "failed",
      attempt: 0,
      maxRetries: 0,
      startedAt: visit,
      finishedAt: "2026-07-28T11:06:00.000Z",
    } as const;
    const verification = { paused: false, runs: [run] };
    const verifying = { ...checked, verificationStatus: "running" } as const;
    const before = alertSoundThreadOf(verifying, false, 1, visit);
    const failed = {
      ...checked,
      scheduledAttention: attentionAfterVerification(scheduledAttention, verification)!,
      verificationStatus: sidebarVerificationStatusOf(verification, turnId, previousTurnId),
    };
    const failure = alertSoundThreadOf(failed, false, 1, visit, before);
    const cues = alertSoundChanges(snapshot({ a: before }), snapshot({ a: failure }));
    const queued = queueAlertSoundCues(new Map(), cues, 0);

    // The next check retains the original failure while its sound is still on hold.
    const nextId = TurnId.make("next-check");
    const next = {
      ...running,
      latestTurn: {
        ...running.latestTurn,
        turnId: nextId,
        startedAt: "2026-07-28T11:06:00.500Z",
      },
      scheduledAttention: {
        ...failed.scheduledAttention,
        messageId: MessageId.make("message-next"),
        turnId: nextId,
        quiet: false,
        retainedFailedCheckId: visibleFailedCheckId(verification, turnId, previousTurnId),
      },
      verificationStatus: sidebarVerificationStatusOf(verification, nextId, previousTurnId),
    };
    const latest = snapshot({ a: alertSoundThreadOf(next, false, 1, visit, failure) });
    const { due } = takeDueAlertSoundCues(queued, DONE_HOLD_MS, latest);

    expect(dueAlertSound(due, snapshot({ a: failure }), nobodyWatching)).toBe("done");
    expect(dueAlertSound(due, latest, nobodyWatching)).toBe("done");
    const settled = {
      ...checked,
      latestTurn: {
        ...next.latestTurn,
        state: "completed" as const,
        completedAt: "2026-07-28T11:06:01.000Z",
      },
      verificationStatus: next.verificationStatus,
      scheduledAttention: { ...next.scheduledAttention, quiet: true },
    };
    const quiet = snapshot({ a: alertSoundThreadOf(settled, false, 1, visit) });
    expect(dueAlertSound(due, quiet, nobodyWatching)).toBe("done");
    expect(alertSoundChanges(latest, quiet).size).toBe(0);
    const read = alertSoundThreadOf(next, false, 1, run.finishedAt, failure);
    expect(dueAlertSound(due, snapshot({ a: read }), nobodyWatching)).toBeNull();
  });

  it.each([
    ["while checking", running, 1, undefined, "done"],
    ["during capture", capturing, 1, undefined, "done"],
    ["after a quiet result", checked, 1, undefined, "done"],
    ["after a visit", checked, 1, visit, null],
    ["after reconnect", checked, 2, undefined, null],
    ["while waiting on a child", { ...running, awaitedChildThreadCount: 1 }, 1, undefined, null],
    ["with another scheduled check", { ...running, queuedFollowUpCount: 1 }, 1, undefined, "done"],
    ["with queued user work", { ...running, hasQueuedUserFollowUp: true }, 1, undefined, null],
  ] as const)("rechecks the earlier queued cue %s", (_, current, count, seen, expected) => {
    const latest = snapshot({ a: alertSoundThreadOf(current, false, count, seen) });
    const due = new Map([["a", cue("done")]]);

    expect(dueAlertSound(due, latest, nobodyWatching)).toBe(expected);
  });

  const approval = { ...running, hasPendingApprovals: true };

  // A check starts while the previous turn's completion is still waiting to sound.
  const unread = alertSoundThreadOf(prior, false, 1, undefined);
  const checking = alertSoundThreadOf(running, false, 1, undefined, unread);
  const approving = alertSoundThreadOf(approval, false, 1, undefined, checking);
  const completion = alertSoundChanges(snapshot({ a: thread("working") }), snapshot({ a: unread }));
  const approvalCue = alertSoundChanges(snapshot({ a: checking }), snapshot({ a: approving }));
  const queuedDone = queueAlertSoundCues(new Map(), completion, 0);
  const withApproval = queueAlertSoundCues(queuedDone, approvalCue, 100);

  it.each([
    ["during the check", running],
    ["after a quiet result", checked],
  ] as const)("keeps the completion deadline when an approval closes %s", (_, current) => {
    const latest = snapshot({ a: alertSoundThreadOf(current, false, 1, undefined, approving) });

    const early = takeDueAlertSoundCues(withApproval, 100 + ATTENTION_HOLD_MS, latest);
    const { due, waiting } = takeDueAlertSoundCues(early.waiting, DONE_HOLD_MS, latest);

    expect(early.due.size).toBe(0);
    expect(early.nextAt).toBe(DONE_HOLD_MS);
    expect(dueAlertSound(due, latest, nobodyWatching)).toBe("done");
    expect(waiting.size).toBe(0);
  });

  it("plays the completion on time if a brief approval arrives after a quiet result", () => {
    const quiet = alertSoundThreadOf(checked, false, 1, undefined, checking);
    const open = { ...checked, hasPendingApprovals: true };
    const pending = alertSoundThreadOf(open, false, 1, undefined, quiet);
    const ask = alertSoundChanges(snapshot({ a: quiet }), snapshot({ a: pending }));
    const late = queueAlertSoundCues(queuedDone, ask, DONE_HOLD_MS - 10);
    const latest = snapshot({ a: alertSoundThreadOf(checked, false, 1, undefined, pending) });

    const { due, waiting } = takeDueAlertSoundCues(late, DONE_HOLD_MS, latest);

    expect(dueAlertSound(due, latest, nobodyWatching)).toBe("done");
    expect(waiting.size).toBe(0);
  });

  it("keeps only the approval when it is still open at its deadline", () => {
    const latest = snapshot({ a: approving });

    const { due, waiting } = takeDueAlertSoundCues(withApproval, 100 + ATTENTION_HOLD_MS, latest);

    expect(dueAlertSound(due, latest, nobodyWatching)).toBe("attention");
    expect(waiting.size).toBe(0);
  });

  it("drops a restored completion if the user reads it before its deadline", () => {
    const dismissed = snapshot({ a: alertSoundThreadOf(running, false, 1, undefined, approving) });
    const { waiting } = takeDueAlertSoundCues(withApproval, 100 + ATTENTION_HOLD_MS, dismissed);
    const seen = snapshot({ a: alertSoundThreadOf(checked, false, 1, visit) });

    const { due } = takeDueAlertSoundCues(waiting, DONE_HOLD_MS, seen);

    expect(dueAlertSound(due, seen, nobodyWatching)).toBeNull();
  });

  it.each([
    ["still waiting during a check", approval, undefined, "attention"],
    [
      "still waiting after a quiet check",
      { ...checked, hasPendingUserInput: true },
      undefined,
      "attention",
    ],
    ["already seen", approval, visit, null],
    ["already answered", running, undefined, null],
    ["superseded by another turn", { ...approval, scheduledAttention: undefined }, undefined, null],
  ] as const)("rechecks an earlier attention cue when %s", (_, current, seen, expected) => {
    const latest = snapshot({ a: alertSoundThreadOf(current, false, 1, seen) });
    const due = new Map([["a", cue("attention")]]);

    expect(dueAlertSound(due, latest, nobodyWatching)).toBe(expected);
  });

  it("does not queue a second attention sound when a check starts with an open approval", () => {
    const before = snapshot({ a: thread("needs-you") });
    const after = snapshot({ a: alertSoundThreadOf(approval, false, 1, undefined) });

    expect(alertSoundChanges(before, after).size).toBe(0);
  });

  it("does not turn a held completion into an attention sound for an approval", () => {
    const latest = snapshot({ a: alertSoundThreadOf(approval, false, 1, undefined) });

    expect(dueAlertSound(new Map([["a", cue("done")]]), latest, nobodyWatching)).toBeNull();
  });

  it("plays only for changes seen happen, needing the user over finishing", () => {
    const before = snapshot({
      a: thread("working"),
      b: thread("working"),
      c: thread("finished"),
      d: thread("working"),
    });
    const after = snapshot({
      a: thread("finished"),
      b: thread("needs-you"),
      c: thread("finished"),
      // Its computer reconnected: what changed meanwhile is a fresh start.
      d: thread("finished", { snapshot: 2 }),
      // New to this app: remembered, not announced.
      e: thread("needs-you"),
    });

    // The first reading after the app opens plays nothing.
    expect(alertSoundChanges(null, after).size).toBe(0);

    const changes = alertSoundChanges(before, after);
    expect(changes).toEqual(
      new Map([
        ["a", cue("done")],
        ["b", cue("attention")],
      ]),
    );
    expect(dueAlertSound(changes, after, nobodyWatching)).toBe("attention");
    expect(dueAlertSound(new Map([["a", cue("done")]]), after, nobodyWatching)).toBe("done");
  });

  it("stays quiet for a thread on screen, filed away, back at work, or reconnected", () => {
    const before = snapshot({ a: thread("working"), b: thread("working") });
    const after = snapshot({ a: thread("finished"), b: thread("finished", { filed: true }) });
    const changes = alertSoundChanges(before, after);
    // A child whose answer went back to its parent wraps up: no sound.
    expect(changes).toEqual(new Map([["a", cue("done")]]));

    expect(dueAlertSound(changes, after, (threadKey) => threadKey === "a")).toBeNull();
    // Work handed straight on before the sound was due.
    expect(dueAlertSound(changes, snapshot({ a: thread("working") }), nobodyWatching)).toBeNull();
    // A reconnect's snapshot shows a later turn finished: the old cue is stale.
    expect(
      dueAlertSound(
        changes,
        snapshot({ a: thread("finished", { turnId: "turn-2", snapshot: 2 }) }),
        nobodyWatching,
      ),
    ).toBeNull();
  });

  it("reads a newer finished turn as news, but not a plan that cleared on the same turn", () => {
    expect(
      alertSoundChanges(
        snapshot({ a: thread("needs-you"), b: thread("needs-you") }),
        snapshot({ a: thread("finished", { turnId: "turn-2" }), b: thread("finished") }),
      ),
    ).toEqual(new Map([["a", cue("done", { turnId: "turn-2" })]]));
  });

  it("holds a finished turn for an attention cue that comes in during its wait", () => {
    let queued = queueAlertSoundCues(new Map(), new Map([["a", cue("done")]]), 0);
    queued = queueAlertSoundCues(queued, new Map([["b", cue("attention")]]), 1_400);
    const attentionAt = 1_400 + ATTENTION_HOLD_MS;
    expect(attentionAt).toBeGreaterThan(DONE_HOLD_MS);

    const early = takeDueAlertSoundCues(queued, DONE_HOLD_MS);
    expect(early.due.size).toBe(0);
    expect(early.nextAt).toBe(attentionAt);

    const { due, waiting } = takeDueAlertSoundCues(early.waiting, attentionAt);
    expect([...due.keys()]).toEqual(["a", "b"]);
    expect(waiting.size).toBe(0);
  });
});
