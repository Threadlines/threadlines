import { describe, expect, it } from "vite-plus/test";

import {
  appendDrawingContextsToPrompt,
  extractTrailingDrawingContexts,
  formatDrawingSource,
  pictureDrawingUrl,
  type DrawingContext,
} from "./drawingContext";
import type { PickedElementContext } from "./pickedElementContext";

const element = (role: string, name: string, selector: string): PickedElementContext => ({
  note: null,
  styleChanges: [],
  tagName: "section",
  role,
  name,
  selector,
  text: null,
  width: 200,
  height: 100,
  url: "http://localhost:3000/",
});

const drawing = (overrides: Partial<DrawingContext> = {}): DrawingContext => ({
  note: "this is misaligned",
  imageDataUrl: "data:image/png;base64,AAAA",
  url: "http://localhost:3000/",
  elements: [],
  ...overrides,
});

describe("extractTrailingDrawingContexts", () => {
  it("reads the appended blocks back without the screenshot sentence leaking in", () => {
    const prompt = appendDrawingContextsToPrompt("fix this", [
      drawing({
        note: "make it like this\nbut gold",
        elements: [element("region", "Alpha", "#alpha")],
      }),
      drawing({ note: null }),
    ]);

    expect(extractTrailingDrawingContexts(prompt)).toEqual({
      promptText: "fix this",
      contexts: [
        {
          note: "make it like this\nbut gold",
          url: "http://localhost:3000/",
          circled: ['region "Alpha" (#alpha)'],
        },
        { note: null, url: "http://localhost:3000/", circled: [] },
      ],
    });
  });

  it("names the picture a drawing was made on and reads it back", () => {
    const url = pictureDrawingUrl("/Users/me/Desktop/shots/my home\npage.png");
    const prompt = appendDrawingContextsToPrompt("tighten this", [
      drawing({ url, note: "too much space", elements: [] }),
    ]);

    expect(prompt).toContain("picture: /Users/me/Desktop/shots/my home page.png");
    expect(prompt).toContain("copy of this picture with the user's drawing on top");
    expect(extractTrailingDrawingContexts(prompt)).toEqual({
      promptText: "tighten this",
      contexts: [{ note: "too much space", url, circled: [] }],
    });
    expect(formatDrawingSource(url)).toBe("/Users/me/Desktop/shots/my home page.png");
  });

  it("leaves a prompt without blocks untouched", () => {
    expect(extractTrailingDrawingContexts("plain question")).toEqual({
      promptText: "plain question",
      contexts: [],
    });
  });
});
