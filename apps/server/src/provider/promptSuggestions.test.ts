import {
  ATTACHMENT_ONLY_PROVIDER_PROMPT,
  LEGACY_IMAGE_ONLY_PROVIDER_PROMPT,
} from "@threadlines/shared/fileAttachments";
import { describe, expect, it } from "vite-plus/test";

import {
  inspectPromptSuggestion,
  isAttachmentBootstrapPromptEcho,
  repeatsAttachmentPrompt,
  sanitizePromptSuggestion,
} from "./promptSuggestions.ts";

describe("isAttachmentBootstrapPromptEcho", () => {
  it("rejects current and legacy attachment-only bootstrap prompts, even truncated or prefixed", () => {
    expect(isAttachmentBootstrapPromptEcho(ATTACHMENT_ONLY_PROVIDER_PROMPT)).toBe(true);
    expect(isAttachmentBootstrapPromptEcho(LEGACY_IMAGE_ONLY_PROVIDER_PROMPT)).toBe(true);
    expect(
      isAttachmentBootstrapPromptEcho("[User attached one or more files without additional text.]"),
    ).toBe(true);
    expect(isAttachmentBootstrapPromptEcho("[User attached one or more files")).toBe(true);
    expect(
      isAttachmentBootstrapPromptEcho("Ultrathink: [User attached one or more images without"),
    ).toBe(true);
    expect(
      isAttachmentBootstrapPromptEcho("User attached one or more images without additional text."),
    ).toBe(true);
    expect(isAttachmentBootstrapPromptEcho(`Ultrathink: ${ATTACHMENT_ONLY_PROVIDER_PROMPT}`)).toBe(
      true,
    );
    expect(isAttachmentBootstrapPromptEcho(`Ultrathink:\n${ATTACHMENT_ONLY_PROVIDER_PROMPT}`)).toBe(
      true,
    );
    expect(
      isAttachmentBootstrapPromptEcho(
        '"[User attached one or more files without additional text.]"',
      ),
    ).toBe(true);
    expect(
      isAttachmentBootstrapPromptEcho(
        '[Attached file "notes.pdf" (application/pdf, 12 KB) is staged at: /tmp/notes.pdf]',
      ),
    ).toBe(true);
    expect(
      isAttachmentBootstrapPromptEcho(
        '[Attached picture "shot.png" (image/png, 40 KB) is staged at: /tmp/shot.png]',
      ),
    ).toBe(true);
  });

  it("allows normal follow-up suggestions", () => {
    expect(isAttachmentBootstrapPromptEcho("Run the tests.")).toBe(false);
    expect(isAttachmentBootstrapPromptEcho("Attach the screenshot to the PR.")).toBe(false);
    expect(isAttachmentBootstrapPromptEcho("")).toBe(false);
  });
});

describe("repeatsAttachmentPrompt", () => {
  const imageAttachment = {
    type: "image",
    id: "att-1",
    name: "screenshot.png",
    mimeType: "image/png",
    sizeBytes: 128,
  };

  it("rejects bootstrap placeholders even after a text-only turn", () => {
    const turnMessages = [{ text: "Thanks, now fix the bug.", attachments: [] }];
    expect(repeatsAttachmentPrompt(turnMessages, ATTACHMENT_ONLY_PROVIDER_PROMPT)).toBe(true);
    expect(
      repeatsAttachmentPrompt(turnMessages, `Ultrathink:\n${ATTACHMENT_ONLY_PROVIDER_PROMPT}`),
    ).toBe(true);
    expect(
      repeatsAttachmentPrompt(
        turnMessages,
        "[User attached one or more files without additional text.]",
      ),
    ).toBe(true);
    expect(repeatsAttachmentPrompt(turnMessages, "Run the tests.")).toBe(false);
  });

  it("rejects exact repeats of a user prompt from a turn that carried attachments", () => {
    const turnMessages = [
      {
        text: "Fix this layout bug",
        attachments: [imageAttachment],
      },
    ];
    expect(repeatsAttachmentPrompt(turnMessages, "Fix this layout bug")).toBe(true);
    expect(repeatsAttachmentPrompt(turnMessages, "  fix this layout bug  ")).toBe(true);
    expect(repeatsAttachmentPrompt(turnMessages, "Ultrathink: Fix this layout bug")).toBe(true);
    expect(repeatsAttachmentPrompt(turnMessages, '"Fix this layout bug"')).toBe(true);
    expect(repeatsAttachmentPrompt(turnMessages, "Run the layout tests")).toBe(false);
  });

  it("rejects echoes of the typed prompt before trailing drawing, highlight, or file selection blocks", () => {
    const withDrawing = [
      {
        text: "Align this button\n\n<drawing>\nurl: http://localhost:3000\nThe attached image is a screenshot of this page with the user's drawing on top.\n</drawing>",
        attachments: [imageAttachment],
      },
    ];
    expect(repeatsAttachmentPrompt(withDrawing, "Align this button")).toBe(true);
    expect(repeatsAttachmentPrompt(withDrawing, "Check mobile width too")).toBe(false);

    const withHighlightAndFileSelection = [
      {
        text: "Fix this\n\n`src/app.ts:10-14`\n```ts\nconst x = 1;\n```\n\n<highlight_contexts>\n- assistant message msg-1\n</highlight_contexts>",
        attachments: [imageAttachment],
      },
    ];
    expect(repeatsAttachmentPrompt(withHighlightAndFileSelection, "Fix this")).toBe(true);

    const withWholeFileMention = [
      {
        text: "Explain this diff\n\n@docs/Release Notes.md\n",
        attachments: [imageAttachment],
      },
    ];
    expect(repeatsAttachmentPrompt(withWholeFileMention, "Explain this diff")).toBe(true);
  });

  it("rejects repeated quoted prompts and steered text on a turn that carried attachments", () => {
    expect(
      repeatsAttachmentPrompt(
        [{ text: '"Fix this"', attachments: [imageAttachment] }],
        '"Fix this"',
      ),
    ).toBe(true);

    expect(
      repeatsAttachmentPrompt(
        [
          { text: "", attachments: [imageAttachment] },
          { text: "Check mobile too", attachments: [] },
        ],
        "Check mobile too",
      ),
    ).toBe(true);
  });

  it("does not reject repeated text on a text-only turn", () => {
    const turnMessages = [{ text: "Run the tests", attachments: [] }];
    expect(repeatsAttachmentPrompt(turnMessages, "Run the tests")).toBe(false);
  });
});

describe("sanitizePromptSuggestion", () => {
  it("drops attachment bootstrap echoes alongside invalid suggestions", () => {
    expect(sanitizePromptSuggestion(ATTACHMENT_ONLY_PROVIDER_PROMPT)).toBeUndefined();
    expect(
      sanitizePromptSuggestion("[User attached one or more files without additional text.]"),
    ).toBeUndefined();
    expect(
      sanitizePromptSuggestion(
        "Ultrathink: [User attached one or more files without additional text.]",
      ),
    ).toBeUndefined();
    expect(sanitizePromptSuggestion("Add regression tests.")).toBe("Add regression tests.");
  });

  it("drops filler, assistant voice, multiple sentences, formatting, chat prefixes, and over-12-word outputs", () => {
    expect(sanitizePromptSuggestion("Thanks!")).toBeUndefined();
    expect(sanitizePromptSuggestion("looks good.")).toBeUndefined();
    expect(sanitizePromptSuggestion("Would you like me to commit this?")).toBeUndefined();
    expect(sanitizePromptSuggestion("I’ll run the tests")).toBeUndefined();
    expect(sanitizePromptSuggestion("Let me run the tests")).toBeUndefined();
    expect(sanitizePromptSuggestion("User: run the tests")).toBeUndefined();
    expect(sanitizePromptSuggestion("Fix issue 42. Then commit.")).toBeUndefined();
    expect(sanitizePromptSuggestion("**Run the tests**")).toBeUndefined();
    expect(sanitizePromptSuggestion("- run the tests")).toBeUndefined();
    expect(sanitizePromptSuggestion("...")).toBeUndefined();
    expect(sanitizePromptSuggestion("word ".repeat(13))).toBeUndefined();
    expect(sanitizePromptSuggestion("Fix the overflow in ThreadHeader.tsx")).toBe(
      "Fix the overflow in ThreadHeader.tsx",
    );
    expect(sanitizePromptSuggestion("Update v2.1 config and rerun tests")).toBe(
      "Update v2.1 config and rerun tests",
    );
  });

  it("reports the specific filter rule when inspecting rejected suggestions", () => {
    expect(inspectPromptSuggestion("   ")).toEqual({ accepted: false, reason: "empty" });
    expect(inspectPromptSuggestion("...")).toEqual({ accepted: false, reason: "no-text" });
    expect(inspectPromptSuggestion("Line 1\nLine 2")).toEqual({
      accepted: false,
      reason: "multiline",
    });
    expect(inspectPromptSuggestion("nothing")).toEqual({
      accepted: false,
      reason: "no-suggestion",
    });
    expect(inspectPromptSuggestion("Thanks!")).toEqual({
      accepted: false,
      reason: "evaluative-filler",
    });
    expect(inspectPromptSuggestion("Let me run the tests")).toEqual({
      accepted: false,
      reason: "assistant-voice",
    });
    expect(inspectPromptSuggestion("User: run tests")).toEqual({
      accepted: false,
      reason: "chat-label",
    });
    expect(inspectPromptSuggestion("Fix bug. Then commit.")).toEqual({
      accepted: false,
      reason: "multiple-sentences",
    });
    expect(inspectPromptSuggestion("**Run tests**")).toEqual({
      accepted: false,
      reason: "markdown-or-tag",
    });
    expect(inspectPromptSuggestion(ATTACHMENT_ONLY_PROVIDER_PROMPT)).toEqual({
      accepted: false,
      reason: "attachment-echo",
    });
    expect(inspectPromptSuggestion("a".repeat(121))).toEqual({
      accepted: false,
      reason: "too-long",
    });
    expect(inspectPromptSuggestion("word ".repeat(13))).toEqual({
      accepted: false,
      reason: "too-many-words",
    });
    expect(inspectPromptSuggestion('"Commit and open a PR"')).toEqual({
      accepted: true,
      suggestion: "Commit and open a PR",
    });
  });
});
