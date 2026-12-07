import { ATTACHMENT_ONLY_PROVIDER_PROMPT } from "@threadlines/shared/fileAttachments";
import { describe, expect, it } from "vite-plus/test";

import { visibleForkSourceMessageText } from "./Normalizer.ts";

describe("visibleForkSourceMessageText", () => {
  it("strips legacy attachment-only stand-in prompts when attachments are present", () => {
    const attachment = {
      type: "image" as const,
      id: "att-1",
      name: "policy.png",
      mimeType: "image/png",
      sizeBytes: 1200,
    };
    expect(
      visibleForkSourceMessageText({
        role: "user",
        text: ATTACHMENT_ONLY_PROVIDER_PROMPT,
        attachments: [attachment],
      }),
    ).toBe("");
    // Without attachments, a verbatim paste stays visible.
    expect(
      visibleForkSourceMessageText({
        role: "user",
        text: ATTACHMENT_ONLY_PROVIDER_PROMPT,
        attachments: [],
      }),
    ).toBe(ATTACHMENT_ONLY_PROVIDER_PROMPT);
  });

  it("strips trailing structured context XML blocks from user messages", () => {
    const text = [
      "Fix the padding",
      "",
      "<terminal_context>",
      "- Terminal 1 line 1:",
      "  1 | boom",
      "</terminal_context>",
      "",
      "<drawing>",
      "url: http://localhost:5733/",
      "The attached image is a screenshot of this page with the user's drawing on top.",
      "</drawing>",
    ].join("\n");

    expect(visibleForkSourceMessageText({ role: "user", text })).toBe("Fix the padding");
    expect(
      visibleForkSourceMessageText({
        role: "user",
        text: "<drawing>\nurl: http://localhost:5733/\n</drawing>",
      }),
    ).toBe("");
    // Assistant messages are never stripped.
    expect(visibleForkSourceMessageText({ role: "assistant", text })).toBe(text);
  });
});
