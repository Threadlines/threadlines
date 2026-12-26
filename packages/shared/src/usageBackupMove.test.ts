import { MessageId, ProviderInstanceId, TurnId, type ModelSelection } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { turnSinceSwitch, withRefusedMove } from "./usageBackupMove.ts";

const CLAUDE: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "claude-fable-5",
};
const CODEX: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-6-astra",
};

describe("withRefusedMove", () => {
  const messageId = MessageId.make("moved");
  const turnId = TurnId.make("refused-prompt");
  const toBackup = {
    modelSelection: CODEX,
    automaticSwitchFromModel: CLAUDE,
    nameIndex: 1,
  };
  const moved = { id: messageId, agentModels: { primary: toBackup } };
  const refusal = { messageId, turnId };
  const earlier = TurnId.make("refused-earlier");
  /** The message once the backup refused it in `turns`. */
  const refusedIn = (...turns: TurnId[]) => ({
    id: messageId,
    agentModels: { primary: { ...toBackup, automaticSwitchRefusedTurns: turns } },
  });

  it.each([
    { name: "the first refusal", message: moved, expected: refusedIn(turnId) },
    {
      name: "one after a Retry",
      message: refusedIn(earlier),
      expected: refusedIn(earlier, turnId),
    },
  ])("notes the turn of $name", ({ message, expected }) => {
    expect(withRefusedMove(message, refusal)).toEqual(expected);
  });

  // Each row: the refusal, or the message it names, when nothing changes.
  it.each([
    {
      name: "another message's refusal",
      refused: { ...refusal, messageId: MessageId.make("other") },
    },
    {
      name: "a message that moved nothing",
      message: {
        id: messageId,
        agentModels: { primary: { modelSelection: CODEX, nameIndex: 1 } },
      },
    },
    { name: "a refusal it already holds", message: refusedIn(turnId) },
  ])("leaves $name alone", ({ message = moved, refused = refusal }) => {
    expect(withRefusedMove(message, refused)).toBe(message);
  });
});

describe("turnSinceSwitch", () => {
  const before = { turnId: TurnId.make("before") };
  const refused = { turnId: TurnId.make("refused") };
  const move = {
    automaticSwitchAfterTurn: before.turnId,
    automaticSwitchRefusedTurns: [refused.turnId],
  };

  it.each([
    { name: "no turn yet", latestTurn: null, expected: false },
    // Stop can end a refused turn before the chat records it.
    { name: "the turn the move followed", latestTurn: before, expected: false },
    { name: "a turn whose message was refused", latestTurn: refused, expected: false },
    {
      name: "a turn that took the message",
      latestTurn: { turnId: TurnId.make("took") },
      expected: true,
    },
  ])("says whether the backup has the chat: $name", ({ latestTurn, expected }) => {
    expect(turnSinceSwitch(move, latestTurn)).toBe(expected);
  });
});
