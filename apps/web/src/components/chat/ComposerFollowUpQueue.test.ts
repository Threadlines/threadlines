import { MessageId } from "@threadlines/contracts";
import { ATTACHMENT_ONLY_PROVIDER_PROMPT } from "@threadlines/shared/fileAttachments";
import { describe, expect, it } from "vite-plus/test";

import { appendDrawingContextsToPrompt } from "../../lib/drawingContext";
import { appendPickedElementContextsToPrompt } from "../../lib/pickedElementContext";
import { appendTerminalContextsToPrompt } from "../../lib/terminalContext";
import { appendTranscriptHighlightContextsToPrompt } from "../../lib/transcriptHighlightContext";
import { describeQueuedFollowUp } from "./ComposerFollowUpQueue";

describe("describeQueuedFollowUp", () => {
  it("shows a queued plugin mention without the marketplace link", () => {
    expect(describeQueuedFollowUp({ text: "Check [@github](plugin://github@two)" })).toBe(
      "Check @github",
    );
  });
  it("describes attachment-only messages for both empty and legacy stand-in text", () => {
    expect(
      describeQueuedFollowUp({
        text: "",
        attachments: [{ type: "image", name: "policy.png" }],
      }),
    ).toBe("1 attachment");
    expect(
      describeQueuedFollowUp({
        text: ATTACHMENT_ONLY_PROVIDER_PROMPT,
        attachments: [
          { type: "image", name: "a.png" },
          { type: "file", name: "b.pdf" },
        ],
      }),
    ).toBe("2 attachments");
  });

  it("summarizes context-only messages without leaking raw XML tags", () => {
    const drawingPrompt = appendDrawingContextsToPrompt("", [
      {
        note: null,
        imageDataUrl: "data:image/png;base64,AAAA",
        url: "http://localhost:5733/",
        elements: [],
      },
    ]);
    // Queued drawing carries synthetic drawing-1.png at tail: should not double-count it.
    expect(
      describeQueuedFollowUp({
        text: drawingPrompt,
        attachments: [{ type: "image", name: "drawing-1.png" }],
      }),
    ).toBe("Drawing");
    // Drawing plus a user-attached screenshot names both without losing the screenshot.
    expect(
      describeQueuedFollowUp({
        text: drawingPrompt,
        attachments: [
          { type: "image", name: "photo.png" },
          { type: "image", name: "drawing-1.png" },
        ],
      }),
    ).toBe("Drawing · 1 attachment");
    // Steering drawing carries only user attachments (no synthetic drawing-1.png),
    // so even a user-uploaded file named drawing-1.png is still counted.
    expect(
      describeQueuedFollowUp({
        text: drawingPrompt,
        attachments: [{ type: "image", name: "drawing-1.png" }],
        includesDrawingImages: false,
      }),
    ).toBe("Drawing · 1 attachment");

    const pickedPrompt = appendPickedElementContextsToPrompt("", [
      {
        note: null,
        styleChanges: [],
        tagName: "button",
        role: "button",
        name: "Save",
        selector: "button.save",
        text: "Save",
        width: 80,
        height: 32,
        url: "http://localhost:5733/",
      },
    ]);
    expect(describeQueuedFollowUp({ text: pickedPrompt, attachments: [] })).toBe('button "Save"');

    const terminalPrompt = appendTerminalContextsToPrompt("", [
      {
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 12,
        lineEnd: 15,
        text: "error output",
      },
    ]);
    expect(describeQueuedFollowUp({ text: terminalPrompt, attachments: [] })).toBe(
      "Terminal 1 lines 12-15",
    );

    const highlightPrompt = appendTranscriptHighlightContextsToPrompt("", [
      {
        sourceMessageId: MessageId.make("m1"),
        sourceRole: "assistant",
        selectedText: "quoted part",
        note: "why?",
      },
    ]);
    expect(describeQueuedFollowUp({ text: highlightPrompt, attachments: [] })).toBe(
      "Assistant highlight",
    );
  });

  it("shows the first line of typed text when present alongside contexts", () => {
    const prompt = appendTerminalContextsToPrompt("Check this crash\nsecond line", [
      {
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 2,
        text: "stack trace",
      },
    ]);
    expect(describeQueuedFollowUp({ text: prompt, attachments: [] })).toBe("Check this crash");
  });
});
