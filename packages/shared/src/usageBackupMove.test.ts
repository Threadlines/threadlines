import { MessageId, ProviderInstanceId, TurnId, type ModelSelection } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { withRefusedMove } from "./usageBackupMove.ts";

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
