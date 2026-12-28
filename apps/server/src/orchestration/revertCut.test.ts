import { MessageId, TurnId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveRevertCut } from "./revertCut.ts";

const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
let sequence = 0;
const message = (id: string, role: "user" | "assistant", turnId: string | null = null) => {
  sequence += 1;
  return {
    id: MessageId.make(id),
    role,
    turnId: turnId === null ? null : TurnId.make(turnId),
    createdAt: at(0),
    eventSequence: sequence,
  };
};
const turn = (
  id: string,
  pendingMessageId: string | null,
  checkpointTurnCount: number | null,
  requestedAt = at(0),
) => ({
  turnId: TurnId.make(id),
  pendingMessageId: pendingMessageId === null ? null : MessageId.make(pendingMessageId),
  checkpointTurnCount,
  requestedAt,
});

describe("resolveRevertCut", () => {
  it("finds nothing to undo once every later checkpoint is gone", () => {
    expect(
      resolveRevertCut({
        turns: [turn("t1", "u1", null)],
        messages: [message("u1", "user"), message("a1", "assistant", "t1")],
        turnCount: 0,
      }),
    ).toBeNull();
  });

  it("keeps earlier turns by what they wrote, also when the clock went back since", () => {
    const messages = [
      message("u1", "user"),
      message("a1", "assistant", "t1"),
      message("u2", "user"),
      message("a2", "assistant", "t2"),
      message("u3", "user"),
      message("a3", "assistant", "t3"),
    ];
    // t3's snapshot failed: it goes too, and the agent has to forget it.
    expect(
      resolveRevertCut({
        turns: [
          turn("t1", "u1", null, at(30)),
          turn("t2", "u2", 1, at(5)),
          turn("t3", "u3", null, at(5)),
        ],
        messages,
        turnCount: 0,
      }),
    ).toEqual({
      fromMessageId: "u2",
      earlierTurnIds: ["t1"],
      keptMessageIds: [],
      removedMessageIds: [],
      undoneTurnCount: 2,
    });
  });

  it("takes an earlier try of the same message along with its Retry", () => {
    expect(
      resolveRevertCut({
        turns: [turn("t1", "u1", null), turn("t2", "u2", null), turn("t2-retry", "u2", 1)],
        messages: [
          message("u1", "user"),
          message("a1", "assistant", "t1"),
          message("u2", "user"),
          message("a2", "assistant", "t2"),
          message("a2-retry", "assistant", "t2-retry"),
        ],
        turnCount: 0,
      }),
    ).toMatchObject({ fromMessageId: "u2", earlierTurnIds: ["t1"], undoneTurnCount: 2 });
  });

  it("goes by which turn ran, for messages that waited in the queue", () => {
    // Written as u1, report, u2, u3; run as u1, u3, u2, report. Undoing u2.
    expect(
      resolveRevertCut({
        turns: [
          turn("t1", "u1", 1),
          turn("t3", "u3", 2),
          turn("t2", "u2", 3),
          turn("t4", "report", 4),
        ],
        messages: [
          message("u1", "user"),
          message("report", "user"),
          message("u2", "user"),
          message("u3", "user"),
          message("a1", "assistant", "t1"),
          message("a3", "assistant", "t3"),
          message("a2", "assistant", "t2"),
          message("a-report", "assistant", "t4"),
        ],
        turnCount: 2,
      }),
    ).toEqual({
      fromMessageId: "u2",
      earlierTurnIds: [],
      keptMessageIds: ["u3"],
      removedMessageIds: ["report"],
      undoneTurnCount: 2,
    });
  });
});
