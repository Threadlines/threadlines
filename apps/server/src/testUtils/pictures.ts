import { EventId, type OrchestrationThreadActivity } from "@threadlines/contracts";

/** A PNG header of 20 by 10 pixels and enough bytes to be kept as a file; `seed` makes it its own. */
export function testPng(seed: number, size = 16 * 1024): Buffer {
  const bytes = Buffer.alloc(size, seed);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(bytes);
  bytes.write("IHDR", 12, "latin1");
  bytes.writeUInt32BE(20, 16);
  bytes.writeUInt32BE(10, 20);
  return bytes;
}

/** The payload of a tool step that shows these pictures. */
export const screenshotPayload = (...pictures: ReadonlyArray<Uint8Array>) => ({
  toolCallId: "call-1",
  itemType: "mcp_tool_call",
  data: {
    toolName: "browser_screenshot",
    result: {
      content: pictures.map((bytes) => ({
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: Buffer.from(bytes).toString("base64"),
        },
      })),
    },
  },
});

/** The payload of a step that shows a picture Codex generated. */
export const generatedPicturePayload = (bytes: Uint8Array) => ({
  itemType: "image_generation",
  title: "Generated image",
  data: {
    item: {
      id: "item-1",
      type: "imageGeneration",
      result: Buffer.from(bytes).toString("base64"),
    },
  },
});

export const toolStep = (id: string, payload: unknown): OrchestrationThreadActivity => ({
  id: EventId.make(id),
  tone: "tool",
  kind: "tool.completed",
  summary: "Tool",
  payload,
  turnId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
});
