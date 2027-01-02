/** A linked computer must see the same earlier result and visit as the local inbox. */
import { MessageId, TurnId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { remoteThreadFilingOf } from "./threadFiling.ts";

const earlier = "2026-07-27T08:00:00.000Z";
const check = "2026-07-28T08:00:00.000Z";
const retained = {
  messageId: MessageId.make("message-check"),
  turnId: TurnId.make("turn-check"),
  previousTurnId: TurnId.make("turn-earlier"),
  previousStartedAt: earlier,
  previousUserMessageAt: earlier,
  previousCompletedAt: earlier,
  previousActivityAt: earlier,
  previousFailedAt: null,
  quiet: true,
};
const shell = {
  scheduledAttention: retained,
  latestTurn: {
    turnId: retained.turnId,
    state: "completed",
    requestedAt: check,
    startedAt: check,
    completedAt: check,
    assistantMessageId: null,
  },
  latestUserMessageAt: check,
  createdAt: earlier,
  updatedAt: check,
  lastSeenAt: null,
  pinnedAt: null,
  doneOverride: null,
  handedBackAt: null,
  handedBackTurnId: null,
  queuedFollowUps: [],
  session: null,
} satisfies Parameters<typeof remoteThreadFilingOf>[0];

describe("remote filing after a quiet check", () => {
  it.each([
    ["unread", null, true],
    ["read before the check", earlier, false],
    ["read while checking", check, false],
  ] as const)("keeps the original last activity and result when %s", (_, lastSeenAt, unseen) => {
    const filing = remoteThreadFilingOf({ ...shell, lastSeenAt });

    expect(filing).toMatchObject({ lastActivityAt: earlier, unseen, seenAt: lastSeenAt });
  });

  it("does not count the check as a handoff of an earlier unread result", () => {
    const filing = remoteThreadFilingOf({
      ...shell,
      handedBackTurnId: retained.turnId,
      handedBackAt: check,
    });

    expect(filing).toMatchObject({ handedBackAt: null, unseen: true });
  });

  it("keeps a failed start visible even without an earlier completion", () => {
    const filing = remoteThreadFilingOf({
      ...shell,
      scheduledAttention: { ...retained, previousCompletedAt: null, previousFailedAt: earlier },
    });

    expect(filing.unseen).toBe(true);
  });
});
