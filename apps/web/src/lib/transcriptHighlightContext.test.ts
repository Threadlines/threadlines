import { describe, expect, it } from "vite-plus/test";
import { AgentPageId, MessageId } from "@threadlines/contracts";

import {
  appendTranscriptHighlightContextsToPrompt,
  extractTrailingTranscriptHighlightContexts,
} from "./transcriptHighlightContext";

describe("transcriptHighlightContext", () => {
  it("appends and extracts highlighted transcript context", () => {
    const prompt = appendTranscriptHighlightContextsToPrompt("Here is my answer", [
      {
        sourceMessageId: MessageId.make("assistant-1"),
        sourceRole: "assistant",
        selectedText: "Can you clarify this?\nAnd this line?",
        note: "This should be treated as my answer.",
      },
      {
        sourceMessageId: AgentPageId.make("page-1"),
        sourceRole: "page",
        selectedText: "edwards-est-vigilant-gsa-ct2.html",
        note: "This one failed.",
      },
    ]);

    expect(prompt).toContain("<highlight_contexts>");
    // The page by the id show_page gave the agent.
    expect(prompt).toContain("\n- page page-1\n");

    const extracted = extractTrailingTranscriptHighlightContexts(prompt);
    expect(extracted.promptText).toBe("Here is my answer");
    expect(extracted.contexts).toEqual([
      {
        sourceRole: "assistant",
        sourceMessageId: "assistant-1",
        selectedText: "Can you clarify this?\nAnd this line?",
        note: "This should be treated as my answer.",
      },
      {
        sourceRole: "page",
        sourceMessageId: "page-1",
        selectedText: "edwards-est-vigilant-gsa-ct2.html",
        note: "This one failed.",
      },
    ]);
  });
});
