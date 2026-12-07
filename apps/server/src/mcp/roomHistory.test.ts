import { MessageId, type OrchestrationMessage } from "@threadlines/contracts";
import { ATTACHMENT_ONLY_PROVIDER_PROMPT } from "@threadlines/shared/fileAttachments";
import { describe, expect, it } from "vite-plus/test";

import { roomHistoryPage } from "./roomHistory.ts";

describe("roomHistoryPage", () => {
  it("strips legacy attachment-only bootstrap prompts while keeping attachment metadata", () => {
    const messages: OrchestrationMessage[] = [
      {
        id: MessageId.make("m1"),
        role: "user",
        text: ATTACHMENT_ONLY_PROVIDER_PROMPT,
        attachments: [
          {
            type: "image",
            id: "att-1",
            name: "policy.png",
            mimeType: "image/png",
            sizeBytes: 1200,
          },
        ],
        turnId: null,
        streaming: false,
        createdAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:00:00.000Z",
        eventSequence: 1,
      },
    ];

    const page = roomHistoryPage({ messages, entries: [] });
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0]?.text).toBe("");
    expect(page.messages[0]?.attachments).toEqual([
      {
        type: "image",
        name: "policy.png",
        mimeType: "image/png",
        sizeBytes: 1200,
      },
    ]);

    const filtered = roomHistoryPage({ messages, entries: [], query: "additional text" });
    expect(filtered.messages).toEqual([]);
  });
});
