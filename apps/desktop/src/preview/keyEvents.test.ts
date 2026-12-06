import { describe, expect, it } from "vite-plus/test";

import { toCdpKeyDefinition, toCdpModifierBitmask } from "./keyEvents.ts";

describe("preview key events", () => {
  it("combines CDP modifier flags without counting duplicates twice", () => {
    expect(toCdpModifierBitmask(["Alt", "Control", "Meta", "Shift"])).toBe(15);
    expect(toCdpModifierBitmask(["Control", "Control", "Shift"])).toBe(10);
  });

  it.each([
    ["Enter", { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }],
    ["Escape", { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }],
    ["Tab", { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }],
    ["Backspace", { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 }],
    ["Delete", { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 }],
    ["Home", { key: "Home", code: "Home", windowsVirtualKeyCode: 36 }],
    ["End", { key: "End", code: "End", windowsVirtualKeyCode: 35 }],
    ["PageUp", { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 }],
    ["PageDown", { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 }],
    ["Space", { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " }],
    ["F5", { key: "F5", code: "F5", windowsVirtualKeyCode: 116 }],
    ["ArrowLeft", { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 }],
    ["ArrowUp", { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 }],
    ["ArrowRight", { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 }],
    ["ArrowDown", { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 }],
  ])("maps the named %s key to Chromium's keyboard fields", (key, expected) => {
    expect(toCdpKeyDefinition(key)).toEqual(expected);
  });

  it("includes text and physical-key fields for printable characters", () => {
    expect(toCdpKeyDefinition("a")).toEqual({
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      text: "a",
    });
    expect(toCdpKeyDefinition("?")).toEqual({
      key: "?",
      code: "Slash",
      windowsVirtualKeyCode: 191,
      text: "?",
    });
  });
});
