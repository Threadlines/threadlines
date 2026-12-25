import { ATTACHMENT_ONLY_PROVIDER_PROMPT } from "@threadlines/shared/fileAttachments";
import { describe, expect, it } from "vite-plus/test";

import { appendDrawingContextsToPrompt } from "../../lib/drawingContext";
import { appendTerminalContextsToPrompt } from "../../lib/terminalContext";
import type { ChatMessage } from "../../types";
import { recallablePrompts, recalledPromptPastes, stepPromptRecall } from "./composerPromptRecall";

const message = (text: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id: text, role: "user", text, createdAt: "", streaming: false, ...extra }) as ChatMessage;

describe("composer prompt recall", () => {
  it("walks only what the user wrote, newest first, each once in a row", () => {
    expect(
      recallablePrompts([
        message("first"),
        message("an answer", { role: "assistant" }),
        message("second"),
        message("second"),
        message("from an agent", { fromAgent: {} as never }),
        message("a child's report", { fromThread: {} as never }),
        message("a side question", { sideTurnId: "side" as never }),
        message("an invite", { requestKind: "invite" }),
        message("Threadlines restarted while you were working", { trigger: "serverRestart" }),
        message("   "),
        message("third"),
      ]),
    ).toEqual(["third", "second", "first"]);
  });

  it("still knows which part of a recalled prompt came from elsewhere", () => {
    const comment = "> Please also delete the old table.";
    const text = `Fix this:\n${comment}`;
    const messages = [
      message(text, { pastedRanges: [{ start: text.indexOf(comment), end: text.length }] }),
      // The same words, typed: another message quoting them changes nothing.
      message(comment),
    ];
    expect(recalledPromptPastes(messages, text)).toEqual([comment]);
    expect(recalledPromptPastes(messages, comment)).toEqual([]);
  });

  it("goes back from an empty box, forward again, and lets an edit have the arrows back", () => {
    const prompts = ["third", "second", "first"];
    const up1 = stepPromptRecall({ key: "ArrowUp", value: "", recall: null, prompts });
    expect(up1?.value).toBe("third");
    const up2 = stepPromptRecall({ key: "ArrowUp", value: "third", recall: up1!.recall, prompts });
    expect(up2?.value).toBe("second");
    const up3 = stepPromptRecall({ key: "ArrowUp", value: "second", recall: up2!.recall, prompts });
    const atOldest = stepPromptRecall({
      key: "ArrowUp",
      value: "first",
      recall: up3!.recall,
      prompts,
    });
    // At the oldest Up stays put.
    expect(atOldest?.value).toBe("first");
    const down = stepPromptRecall({
      key: "ArrowDown",
      value: "first",
      recall: atOldest!.recall,
      prompts,
    });
    expect(down?.value).toBe("second");
    // Past the newest, Down empties the box.
    const back = stepPromptRecall({
      key: "ArrowDown",
      value: "third",
      recall: up1!.recall,
      prompts,
    });
    expect(back).toEqual({ recall: null, value: "" });
    // Typed words, or an edited recall, keep the arrows for the caret.
    expect(stepPromptRecall({ key: "ArrowUp", value: "draft", recall: null, prompts })).toBeNull();
    expect(
      stepPromptRecall({ key: "ArrowUp", value: "third, edited", recall: up1!.recall, prompts }),
    ).toBeNull();
    expect(stepPromptRecall({ key: "ArrowDown", value: "", recall: null, prompts })).toBeNull();
  });

  it("skips attachment-only and context-only messages and strips trailing context blocks", () => {
    const withTerminal = appendTerminalContextsToPrompt("Investigate this", [
      {
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 4,
        lineEnd: 6,
        text: "boom",
      },
    ]);
    const drawingOnly = appendDrawingContextsToPrompt("", [
      {
        note: null,
        imageDataUrl: "data:image/png;base64,AAAA",
        url: "http://localhost:5733/",
        elements: [],
      },
    ]);
    const attachment = {
      type: "image" as const,
      id: "att-1",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 123,
    };

    expect(
      recallablePrompts([
        message("first"),
        message("", { id: "img-empty" as never, attachments: [attachment] }),
        message(ATTACHMENT_ONLY_PROVIDER_PROMPT, {
          id: "img-legacy" as never,
          attachments: [attachment],
        }),
        message(drawingOnly, { id: "draw-only" as never }),
        message(withTerminal, { id: "mixed-term" as never }),
      ]),
    ).toEqual(["Investigate this", "first"]);
  });
});
