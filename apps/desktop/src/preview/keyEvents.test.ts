import { describe, expect, it } from "vite-plus/test";

import { cdpKeyPress, toCdpKeyDefinition, toCdpModifierBitmask } from "./keyEvents.ts";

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

describe("browser key presses", () => {
  it.each([
    ["a", "A", "KeyA"],
    ["1", "!", "Digit1"],
    ["/", "?", "Slash"],
    ["?", "?", "Slash"],
    ["Enter", "\r", "Enter"],
    ["Space", " ", "Space"],
  ])("types Shift+%s on key down only", (key, text, code) => {
    const { down, up } = cdpKeyPress(key, ["Shift"]);
    expect(down).toMatchObject({ type: "keyDown", code, text, modifiers: 8 });
    expect(up).toEqual({ ...down, type: "keyUp", text: undefined });
    expect(up).not.toHaveProperty("text");
  });

  it("sends the native select-all command only for Command+A on Mac", () => {
    const mac = cdpKeyPress("a", ["Meta"], "darwin");
    expect(mac.down.commands).toEqual(["selectAll"]);
    expect(mac.up).not.toHaveProperty("commands");
    expect(mac.down).not.toHaveProperty("text");
    expect(cdpKeyPress("a", ["Meta", "Shift"], "darwin").down).not.toHaveProperty("commands");
    const windows = cdpKeyPress("a", ["Control"], "win32");
    expect(windows.down).toEqual({
      type: "keyDown",
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      modifiers: 2,
    });
  });

  it("supplies undo and redo only for the corresponding Mac shortcuts", () => {
    expect(cdpKeyPress("z", ["Meta"], "darwin").down.commands).toEqual(["undo"]);
    expect(cdpKeyPress("z", ["Shift", "Meta"], "darwin").down.commands).toEqual(["redo"]);
    expect(cdpKeyPress("z", ["Meta", "Alt"], "darwin").down).not.toHaveProperty("commands");
    expect(cdpKeyPress("z", ["Control"], "win32").down).not.toHaveProperty("commands");
    expect(cdpKeyPress("v", ["Meta"], "darwin").down).not.toHaveProperty("commands");
  });

  it("keeps shortcut modifiers and omits printable text", () => {
    const { down } = cdpKeyPress("k", ["Control", "Shift"]);
    expect(down).toMatchObject({ key: "K", code: "KeyK", modifiers: 10 });
    expect(down).not.toHaveProperty("text");
    expect(cdpKeyPress("k", ["Alt"]).down).not.toHaveProperty("text");
    expect(cdpKeyPress("k").down.text).toBe("k");
  });
});
