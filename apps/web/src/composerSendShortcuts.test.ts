import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { enterSends } from "./composerSendShortcuts";

const enter = {
  shiftKey: false,
  metaKey: false,
  ctrlKey: false,
  isComposing: false,
  keyCode: 13,
};

describe("enterSends", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    { device: "iPhone", userAgent: "iPhone; CPU iPhone OS 27_2", maxTouchPoints: 5, sends: false },
    { device: "Android", userAgent: "Linux; Android 17", maxTouchPoints: 5, sends: false },
    // An iPad's Safari calls itself a Mac.
    { device: "iPad", userAgent: "Macintosh; Mac OS X", maxTouchPoints: 5, sends: true },
    { device: "Mac", userAgent: "Macintosh; Mac OS X", maxTouchPoints: 0, sends: true },
  ])(
    "on $device: Enter alone sends is $sends, and Cmd+Enter sends",
    ({ userAgent, maxTouchPoints, sends }) => {
      vi.stubGlobal("navigator", { userAgent, maxTouchPoints });
      expect(enterSends(enter)).toBe(sends);
      expect(enterSends({ ...enter, metaKey: true })).toBe(true);
      expect(enterSends({ ...enter, shiftKey: true })).toBe(false);
    },
  );
});
