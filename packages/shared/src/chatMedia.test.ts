import { describe, expect, it } from "vitest";

import {
  extractMessagePictures,
  dropStoredToolPictures,
  inlineToolPictures,
  readToolImages,
  resolveMessagePicturePath,
  storedToolPictures,
  storeToolPictures,
  toolCallIdentity,
} from "./chatMedia.ts";

describe("extractMessagePictures", () => {
  it("finds every picture form the chat draws, once each, in order", () => {
    const text = [
      "Here is the before: ![before](/tmp/shots/before.png) and the remote ![logo](https://example.com/logo.png).",
      "Saved to `/Users/me/Desktop/after shot.png`, see also [the diff](./out/diff.webp).",
      "The file `docs/hero.png:3` changed; the old one sits at ~/Pictures/old.jpg.",
      "Again: /tmp/shots/before.png",
    ].join("\n\n");
    expect(extractMessagePictures(text)).toEqual([
      { kind: "path", path: "/tmp/shots/before.png" },
      { kind: "remote", url: "https://example.com/logo.png" },
      { kind: "path", path: "/Users/me/Desktop/after shot.png" },
      { kind: "path", path: "./out/diff.webp" },
      { kind: "citation", reference: "docs/hero.png:3" },
      { kind: "path", path: "~/Pictures/old.jpg" },
    ]);
  });

  it("leaves out what the chat shows as text, code or plain links", () => {
    const text = [
      "```bash",
      "cp /tmp/inside-a-fence.png ~/x.png",
      "```",
      "",
      "    /tmp/indented-code.png",
      "",
      "A [web picture link](https://example.com/a.png), a ![data image](data:image/png;base64,AAAA),",
      "a non-picture `/Users/me/notes.txt`, a bare name screenshot.png, a route `/api/a.png`,",
      "a dev server `localhost:5173/a.png`, and api/v1/thing.png in prose.",
    ].join("\n");
    expect(extractMessagePictures(text)).toEqual([]);
  });

  it("follows a reference to a definition in the same block, as the chat renders it", () => {
    // A definition can't break into a paragraph, so these open the block.
    const text = [
      "[pic]: https://example.com/shot.png",
      "[diff]: ./out/diff.webp",
      "Before: ![shot][pic] and [the diff][Diff].",
      "",
      "Elsewhere: ![far][far]",
      "",
      "[far]: /tmp/far-away.png",
      "[unused]: /tmp/never-shown.png",
    ].join("\n");
    expect(extractMessagePictures(text)).toEqual([
      { kind: "remote", url: "https://example.com/shot.png" },
      { kind: "path", path: "./out/diff.webp" },
    ]);
  });

  it("lists a thumbnail link as the picture it links to, as the chat shows it", () => {
    expect(
      extractMessagePictures("[![thumbnail](https://example.com/thumb.png)](/tmp/full.png)"),
    ).toEqual([{ kind: "path", path: "/tmp/full.png" }]);
    // A web link keeps the picture inside it.
    expect(
      extractMessagePictures("[![badge](https://example.com/badge.png)](https://example.com)"),
    ).toEqual([{ kind: "remote", url: "https://example.com/badge.png" }]);
  });

  it("decodes character references in a destination", () => {
    expect(extractMessagePictures("[pic]: /tmp/a&lowbar;b&#46;png\n![pic]")).toEqual([
      { kind: "path", path: "/tmp/a_b.png" },
    ]);
  });

  it("keeps an escaped character inside the path it belongs to", () => {
    expect(extractMessagePictures(String.raw`Saved to /tmp/my\_shot.png.`)).toEqual([
      { kind: "path", path: "/tmp/my_shot.png" },
    ]);
  });

  it("preserves backslashes before punctuation segments in bare Windows paths", () => {
    expect(
      extractMessagePictures(
        String.raw`See C:\Users\me\.threadlines\worktrees\_run\shot.png and C:\.cache\img.webp`,
      ),
    ).toEqual([
      { kind: "path", path: String.raw`C:\Users\me\.threadlines\worktrees\_run\shot.png` },
      { kind: "path", path: String.raw`C:\.cache\img.webp` },
    ]);
  });
});

describe("on long runs of one character", () => {
  // Each takes tens of milliseconds; a quadratic one takes tens of seconds at
  // this length, so the bound leaves room for a slow CI machine and nothing else.
  it("stays linear, since the server runs this on any reply", { timeout: 20_000 }, () => {
    const length = 200_000;
    const started = performance.now();
    resolveMessagePicturePath("shot.png", `/repo${"/".repeat(length)}`);
    extractMessagePictures(`See /tmp/shot.png${")".repeat(length)}`);
    extractMessagePictures(`${"$$"}${" ".repeat(length)}x${"$$"}`);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("resolveMessagePicturePath", () => {
  it("resolves the way the chat does, against the thread's folder", () => {
    // Joined as the chat joins it; the disk reads `./` as itself.
    expect(resolveMessagePicturePath("./out/diff.webp", "/repo/wt")).toBe(
      "/repo/wt/./out/diff.webp",
    );
    expect(resolveMessagePicturePath("~/Pictures/old.jpg", "/Users/me/repo")).toBe(
      "/Users/me/Pictures/old.jpg",
    );
    expect(resolveMessagePicturePath("file:///tmp/a%20b.png#L2", "/repo")).toBe("/tmp/a b.png");
    expect(resolveMessagePicturePath("/tmp/notes.txt", "/repo")).toBeNull();
  });
});

describe("tool pictures", () => {
  const pixel =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  it("names the call a screenshot belongs to, wherever the provider put it", () => {
    const payload = {
      toolCallId: "toolu_1",
      data: {
        toolName: "mcp__browser__screenshot",
        result: {
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: pixel } },
          ],
        },
      },
    };
    expect(toolCallIdentity(payload)).toBe("toolu_1");
    expect(readToolImages(payload)).toEqual([
      expect.objectContaining({ previewUrl: `data:image/png;base64,${pixel}` }),
    ]);
    expect(toolCallIdentity({ data: { item: { id: "item-7" } } })).toBe("item-7");
    expect(toolCallIdentity({ data: {} })).toBeNull();
  });

  const ref = {
    type: "stored" as const,
    id: "pic-thread-1-11111111-1111-4111-8111-111111111111",
    media_type: "image/png",
    size: 70,
    width: 1,
    height: 1,
  };
  const block = { type: "image", source: { type: "base64", media_type: "image/png", data: pixel } };
  const text = { type: "text", text: "Saved." };

  it.each([
    ["a tool result", { toolCallId: "t", data: { result: { content: [text, block] } } }],
    ["an item's result", { data: { item: { id: "i", result: { content: [block, text] } } } }],
    [
      "a generated image",
      { data: { item: { id: "i", type: "imageGeneration", result: pixel, status: "completed" } } },
    ],
  ])("swaps the bytes of %s for a file and back", (_name, payload) => {
    const stored = storeToolPictures(payload, (base64) => (base64 === pixel ? ref : null));
    expect(JSON.stringify(stored)).not.toContain(pixel);
    expect(storedToolPictures(stored)).toEqual([ref]);
    const [before] = readToolImages(payload);
    expect(readToolImages(stored)).toEqual([{ id: before!.id, name: before!.name, stored: ref }]);
    // The same step again, to the byte.
    const back = inlineToolPictures(stored, (wanted) => (wanted.id === ref.id ? pixel : null));
    expect(JSON.stringify(back)).toBe(JSON.stringify(payload));
    // A file that is gone leaves the reference.
    expect(inlineToolPictures(stored, () => null)).toBe(stored);
  });

  it("sees a reference that has a text result beside it", () => {
    const payload = {
      data: {
        result: { content: [text] },
        item: { id: "i", type: "imageView", storedResult: ref },
      },
    };
    expect(storedToolPictures(payload)).toEqual([ref]);
    expect(storedToolPictures(dropStoredToolPictures(payload, () => true))).toEqual([]);
    expect(inlineToolPictures(payload, () => pixel)).toEqual({
      data: { result: { content: [text] }, item: { id: "i", type: "imageView", result: pixel } },
    });
  });

  it("leaves bytes the chat doesn't show as a picture", () => {
    const refFor = () => ref;
    const notShown = { data: { item: { id: "i", tool: "hash", result: pixel } } };
    expect(storeToolPictures(notShown, refFor)).toBe(notShown);
    const trimmed = {
      data: {
        result: {
          content: [{ type: "image", source: { ...block.source, data: `...${pixel.slice(20)}` } }],
        },
      },
    };
    expect(storeToolPictures(trimmed, refFor)).toBe(trimmed);
  });
});
