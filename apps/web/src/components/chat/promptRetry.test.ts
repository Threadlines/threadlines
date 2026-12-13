import {
  CommandId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
  ThreadParticipantId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";
import { TransportRequestLostError } from "../../rpc/transportError";
import { preparePromptRetry } from "./promptRetry";

const reply = MessageId.make("original");
const turn = (id: string) => ({
  type: "thread.turn.start" as const,
  commandId: CommandId.make(id),
  threadId: ThreadId.make("local"),
  message: {
    messageId: MessageId.make(id),
    text: "Show my plan",
    role: "user" as const,
    attachments: [],
  },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "auto" as const,
  interactionMode: "default" as const,
  promptReply: {
    messageId: reply,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "auto" as const,
    interactionMode: "default" as const,
  },
  createdAt: "2026-12-13T09:00:00Z",
});

describe("prompt receipts", () => {
  it("retries only the same reply, target, shortcut and settings until acknowledged", async () => {
    const original = turn("old");
    const next = turn("new");
    const attempt = preparePromptRetry("first", reply, original);
    await expect(
      attempt.dispatch(async () => {
        throw new TransportRequestLostError();
      }),
    ).rejects.toThrow();

    expect(preparePromptRetry("other", reply, next).command).toBe(next);
    expect(preparePromptRetry("first", MessageId.make("later"), next).command).toBe(next);
    for (const different of [
      { ...next, message: { ...next.message, text: "What's left?" } },
      { ...next, participantId: ThreadParticipantId.make("second") },
      { ...next, modelSelection: { ...next.modelSelection, model: "new-model" } },
      { ...next, runtimeMode: "approval-required" as const },
      { ...next, promptReply: { ...next.promptReply, runtimeMode: "approval-required" as const } },
      { ...next, promptReply: { ...next.promptReply, interactionMode: "plan" as const } },
      {
        ...next,
        promptReply: {
          ...next.promptReply,
          modelSelection: { ...next.modelSelection, model: "changed-on-phone" },
        },
      },
      { ...next, interactionMode: "plan" as const },
    ]) {
      expect(preparePromptRetry("first", reply, different).command).toBe(different);
    }

    const retry = preparePromptRetry("first", reply, next);
    expect(retry.command).toBe(original);
    await retry.dispatch(async (delivered) => expect(delivered).toBe(original));
    expect(preparePromptRetry("first", reply, next).command).toBe(next);
  });
});
