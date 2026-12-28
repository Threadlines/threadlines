import { describe, expect, it } from "vite-plus/test";

import {
  retainTurnItemsAfterRevert,
  retainMessagesAfterRevert,
  revertMessages,
} from "./transcriptRevert.ts";

let sequence = 0;
const message = (
  id: string,
  role: "user" | "assistant",
  extra: {
    turnId?: string;
    sideTurnId?: string;
    requestKind?: string;
    requestOutcome?: string;
    fromThread?: { kind: string };
    imported?: boolean;
  } = {},
) => {
  sequence += 1;
  return {
    id,
    role,
    turnId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    eventSequence: sequence,
    ...extra,
  };
};

describe("retainMessagesAfterRevert", () => {
  it("never counts what agents did beside a turn as a turn, and drops it with the turns it followed", () => {
    const messages = [
      message("u1", "user"),
      message("invite-declined", "user", { requestKind: "invite" }),
      message("a1", "assistant", { turnId: "t1" }),
      // A review's reply that Stop took back before it was sent.
      message("reply-stopped", "user", { requestKind: "reply", requestOutcome: "cancelled" }),
      message("u2", "user"),
      // The user's own message, and a thread's report, steered into the running turn.
      message("steer", "user", { turnId: "t2" }),
      message("report-steered", "user", { turnId: "t2", fromThread: { kind: "report" } }),
      message("invite", "user", { requestKind: "invite" }),
      message("review", "user", { requestKind: "review", sideTurnId: "s1" }),
      message("review-answer", "assistant", { sideTurnId: "s1" }),
      message("a2", "assistant", { turnId: "t2" }),
      message("reply", "user", { requestKind: "reply" }),
      message("steer-late", "user", { turnId: "t3" }),
      message("reply-steered", "user", { requestKind: "reply", turnId: "t3" }),
      message("a3", "assistant", { turnId: "t3" }),
      message("invite-late", "user", { requestKind: "invite" }),
    ];
    const kept = retainMessagesAfterRevert({
      messages,
      idOf: (entry) => entry.id,
      retainedTurnIds: new Set(["t1", "t2"]),
      turnCount: 2,
    });
    expect(kept.map((entry) => entry.id)).toEqual([
      "u1",
      "invite-declined",
      "a1",
      "reply-stopped",
      "u2",
      "steer",
      "report-steered",
      "invite",
      "review",
      "review-answer",
      "a2",
    ]);
  });
});

describe("revert of a thread moved here", () => {
  it("keeps what the move brought and counts only this computer's turns", () => {
    const messages = [
      message("moved-u1", "user", { imported: true }),
      message("moved-a1", "assistant", { turnId: "moved-t1", imported: true }),
      message("moved-u2", "user", { imported: true }),
      message("moved-a2", "assistant", { turnId: "moved-t2", imported: true }),
      message("u1", "user"),
      message("a1", "assistant", { turnId: "t1" }),
      message("u2", "user"),
      message("a2", "assistant", { turnId: "t2" }),
    ];
    const kept = (turnCount: number, retainedTurnIds: ReadonlyArray<string>) =>
      retainMessagesAfterRevert({
        messages,
        idOf: (entry) => entry.id,
        retainedTurnIds: new Set(retainedTurnIds),
        turnCount,
      }).map((entry) => entry.id);
    // Back to the moment it arrived: all of its history, none of this computer's.
    expect(kept(0, [])).toEqual(["moved-u1", "moved-a1", "moved-u2", "moved-a2"]);
    // This computer's first turn stays with it, its own prompt included.
    expect(kept(1, ["t1"])).toEqual(["moved-u1", "moved-a1", "moved-u2", "moved-a2", "u1", "a1"]);
  });
});

describe("retainTurnItemsAfterRevert", () => {
  it("keeps what a kept turn showed and drops what came after the first removed message", () => {
    const messages = [
      message("u1", "user"),
      message("a1", "assistant", { turnId: "t1" }),
      message("u2", "user"),
      message("a2", "assistant", { turnId: "t2" }),
    ];
    // Pages placed by event order: one in each turn, each before its turn's reply.
    const after = (index: number) => messages[index]!.eventSequence + 0.5;
    const at = "2026-01-01T00:00:00.000Z";
    const pages = [
      { id: "page-t1", turnId: "t1", createdAt: at, eventSequence: after(0) },
      { id: "page-t2", turnId: "t2", createdAt: at, eventSequence: after(2) },
      // Turn 1's page that arrived late, behind turn 2's first message.
      { id: "page-t1-late", turnId: "t1", createdAt: at, eventSequence: after(2) + 0.1 },
      // The same for a kept turn that was stopped before it wrote a message.
      { id: "page-t0-late", turnId: "t0", createdAt: at, eventSequence: after(2) + 0.2 },
    ];
    const reverted = revertMessages({
      messages,
      idOf: (entry) => entry.id,
      retainedTurnIds: new Set(["t0", "t1"]),
      turnCount: 1,
    });
    expect(retainTurnItemsAfterRevert(pages, reverted).map((page) => page.id)).toEqual([
      "page-t1",
      "page-t1-late",
      "page-t0-late",
    ]);
  });

  it("keeps the turns before the named message, whatever the count says of them", () => {
    // Turn 1 ran before the folder had Git, so the count of kept checkpoints is 0.
    const messages = [
      message("u1", "user"),
      message("a1", "assistant", { turnId: "t1" }),
      message("invite", "user", { requestKind: "invite" }),
      message("u2", "user"),
      // Turn 1's late words, behind the message that starts turn 2.
      message("a1-late", "assistant", { turnId: "t1" }),
      message("steer", "user", { turnId: "t2" }),
      message("a2", "assistant", { turnId: "t2" }),
    ];
    const reverted = (fromMessageId: string | undefined) =>
      revertMessages({
        messages,
        idOf: (entry) => entry.id,
        retainedTurnIds: new Set(["t1"]),
        turnCount: 0,
        cut: { fromMessageId },
      });
    expect(reverted("u2").messages.map((entry) => entry.id)).toEqual([
      "u1",
      "a1",
      "invite",
      "a1-late",
    ]);
    expect(reverted("u2").cut?.id).toBe("u2");
    // A message that isn't here falls back to the count.
    expect(reverted("gone").messages).toEqual(reverted(undefined).messages);
  });

  it("goes by the turns that ran, not where messages that waited in the queue sit", () => {
    // Written as u1, report, u2, u3; run as u1, u3, u2, report. Undoing u2.
    const messages = [
      message("u1", "user"),
      message("report", "user"),
      message("u2", "user"),
      message("u3", "user"),
      message("a1", "assistant", { turnId: "t1" }),
      message("a3", "assistant", { turnId: "t3" }),
      message("a2", "assistant", { turnId: "t2" }),
      message("a-report", "assistant", { turnId: "t4" }),
    ];
    expect(
      retainMessagesAfterRevert({
        messages,
        idOf: (entry) => entry.id,
        retainedTurnIds: new Set(["t1", "t3"]),
        turnCount: 2,
        cut: { fromMessageId: "u2", keptMessageIds: ["u3"], removedMessageIds: ["report"] },
      }).map((entry) => entry.id),
    ).toEqual(["u1", "u3", "a1", "a3"]);
  });

  it("keeps everything when a revert removes no message", () => {
    const messages = [message("u1", "user"), message("a1", "assistant", { turnId: "t1" })];
    const reverted = revertMessages({
      messages,
      idOf: (entry) => entry.id,
      retainedTurnIds: new Set(["t1"]),
      turnCount: 1,
    });
    const pages = [
      { id: "page", turnId: "t9", createdAt: "2026-01-01T00:00:00.000Z", eventSequence: 99 },
    ];
    expect(retainTurnItemsAfterRevert(pages, reverted)).toBe(pages);
  });
});
