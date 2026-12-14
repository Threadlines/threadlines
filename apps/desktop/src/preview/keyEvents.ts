/**
 * A key, as CDP wants to hear about it.
 *
 * `Input.dispatchKeyEvent` will not infer any of this: send it `key: "a"` alone
 * and the page sees a keydown but no character, because insertion comes from
 * `text` and shortcut handlers read `code` and `windowsVirtualKeyCode`. Getting
 * one of the three wrong produces a key press that half works, which is worse
 * to debug than one that does not work at all.
 *
 * Out here rather than inline because it is pure and entirely table-driven --
 * the sort of thing that is wrong in one entry and right in twenty, which a
 * test catches and reading does not.
 */
export type PreviewKeyModifier = "Alt" | "Control" | "Meta" | "Shift";

export interface CdpKeyDefinition {
  readonly key: string;
  readonly code: string;
  readonly windowsVirtualKeyCode: number;
  readonly text?: string;
}

const NAMED_KEYS: Readonly<Record<string, CdpKeyDefinition>> = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  Insert: { key: "Insert", code: "Insert", windowsVirtualKeyCode: 45 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  F1: { key: "F1", code: "F1", windowsVirtualKeyCode: 112 },
  F2: { key: "F2", code: "F2", windowsVirtualKeyCode: 113 },
  F3: { key: "F3", code: "F3", windowsVirtualKeyCode: 114 },
  F4: { key: "F4", code: "F4", windowsVirtualKeyCode: 115 },
  F5: { key: "F5", code: "F5", windowsVirtualKeyCode: 116 },
  F6: { key: "F6", code: "F6", windowsVirtualKeyCode: 117 },
  F7: { key: "F7", code: "F7", windowsVirtualKeyCode: 118 },
  F8: { key: "F8", code: "F8", windowsVirtualKeyCode: 119 },
  F9: { key: "F9", code: "F9", windowsVirtualKeyCode: 120 },
  F10: { key: "F10", code: "F10", windowsVirtualKeyCode: 121 },
  F11: { key: "F11", code: "F11", windowsVirtualKeyCode: 122 },
  F12: { key: "F12", code: "F12", windowsVirtualKeyCode: 123 },
};

const PUNCTUATION_KEYS: Readonly<Record<string, readonly [code: string, virtualKeyCode: number]>> =
  {
    ";": ["Semicolon", 186],
    ":": ["Semicolon", 186],
    "=": ["Equal", 187],
    "+": ["Equal", 187],
    ",": ["Comma", 188],
    "<": ["Comma", 188],
    "-": ["Minus", 189],
    _: ["Minus", 189],
    ".": ["Period", 190],
    ">": ["Period", 190],
    "/": ["Slash", 191],
    "?": ["Slash", 191],
    "`": ["Backquote", 192],
    "~": ["Backquote", 192],
    "[": ["BracketLeft", 219],
    "{": ["BracketLeft", 219],
    "\\": ["Backslash", 220],
    "|": ["Backslash", 220],
    "]": ["BracketRight", 221],
    "}": ["BracketRight", 221],
    "'": ["Quote", 222],
    '"': ["Quote", 222],
  };

const SHIFTED_DIGITS: Readonly<Record<string, string>> = {
  "!": "1",
  "@": "2",
  "#": "3",
  $: "4",
  "%": "5",
  "^": "6",
  "&": "7",
  "*": "8",
  "(": "9",
  ")": "0",
};

export function toCdpModifierBitmask(modifiers: ReadonlyArray<PreviewKeyModifier> = []): number {
  let bitmask = 0;
  for (const modifier of modifiers) {
    bitmask |= modifier === "Alt" ? 1 : modifier === "Control" ? 2 : modifier === "Meta" ? 4 : 8;
  }
  return bitmask;
}

export function toCdpKeyDefinition(key: string): CdpKeyDefinition {
  const named = NAMED_KEYS[key];
  if (named !== undefined) {
    return named;
  }

  if (key.length !== 1) {
    return { key, code: key, windowsVirtualKeyCode: 0 };
  }

  if (/^[a-z]$/i.test(key)) {
    const upper = key.toUpperCase();
    return {
      key,
      code: `Key${upper}`,
      windowsVirtualKeyCode: upper.charCodeAt(0),
      text: key,
    };
  }

  const digit = SHIFTED_DIGITS[key] ?? key;
  if (/^[0-9]$/.test(digit)) {
    return {
      key,
      code: `Digit${digit}`,
      windowsVirtualKeyCode: digit.charCodeAt(0),
      text: key,
    };
  }

  if (key === " ") {
    return { key, code: "Space", windowsVirtualKeyCode: 32, text: key };
  }

  const punctuation = PUNCTUATION_KEYS[key];
  if (punctuation !== undefined) {
    return {
      key,
      code: punctuation[0],
      windowsVirtualKeyCode: punctuation[1],
      text: key,
    };
  }

  return { key, code: "", windowsVirtualKeyCode: key.charCodeAt(0), text: key };
}

// Match the US physical keys used by toCdpKeyDefinition.
const SHIFTED_KEYS = new Map(
  Array.from("`1234567890-=[]\\;',./", (key, index) => [key, '~!@#$%^&*()_+{}|:"<>?'[index]!]),
);

// CDP skips the macOS menu that normally supplies these editing commands.
// Keep clipboard access out of synthetic key presses.
function macEditingCommand(code: string, modifiers: number) {
  if (modifiers === toCdpModifierBitmask(["Meta"])) {
    if (code === "KeyA") return "selectAll";
    if (code === "KeyZ") return "undo";
  }
  if (code === "KeyZ" && modifiers === toCdpModifierBitmask(["Meta", "Shift"])) return "redo";
  return undefined;
}

export function cdpKeyPress(
  key: string,
  modifiers: ReadonlyArray<PreviewKeyModifier> = [],
  platform: NodeJS.Platform = process.platform,
) {
  const shifted = modifiers.includes("Shift")
    ? (SHIFTED_KEYS.get(key) ?? (/^[a-z]$/.test(key) ? key.toUpperCase() : key))
    : key;
  const { text, ...definition } = toCdpKeyDefinition(shifted);
  const fields = { ...definition, modifiers: toCdpModifierBitmask(modifiers) };
  const shortcut = modifiers.some((modifier) => modifier !== "Shift");
  const command =
    platform === "darwin" ? macEditingCommand(definition.code, fields.modifiers) : undefined;
  return {
    down: {
      type: "keyDown",
      ...fields,
      ...(shortcut || text === undefined ? {} : { text }),
      ...(command === undefined ? {} : { commands: [command] }),
    },
    up: { type: "keyUp", ...fields },
  };
}
