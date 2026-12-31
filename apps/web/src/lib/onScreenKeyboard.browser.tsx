import { afterEach, expect, it, vi } from "vite-plus/test";

import { showOnScreenKeyboard } from "~/hooks/useOnScreenKeyboardInset.browser-harness";

import { installOnScreenKeyboardFlag, ON_SCREEN_KEYBOARD_ATTRIBUTE } from "./onScreenKeyboard";

afterEach(() => {
  vi.restoreAllMocks();
});

it("sees the iPhone keyboard when iOS 27 shrinks the window along with the visible part", () => {
  const uninstall = installOnScreenKeyboardFlag();
  try {
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(window.innerHeight - 300);
    showOnScreenKeyboard({ height: 300, pageScrolledUpBy: 300 });
    expect(document.documentElement.hasAttribute(ON_SCREEN_KEYBOARD_ATTRIBUTE)).toBe(true);

    vi.restoreAllMocks();
    window.visualViewport?.dispatchEvent(new Event("resize"));
    expect(document.documentElement.hasAttribute(ON_SCREEN_KEYBOARD_ATTRIBUTE)).toBe(false);
  } finally {
    uninstall();
  }
});
