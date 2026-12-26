import { describe, expect, it } from "vite-plus/test";

import { directConnectionAdvice } from "./directConnection";

describe("directConnectionAdvice", () => {
  const phone = {
    label: "Studio",
    httpsPage: true,
    access: "prompt",
    hasLocalRoute: true,
    atDailyLimit: false,
  } as const;

  // What differs from a phone that can still be asked, and what the advice names.
  it.each([
    [{}, "Connect to it directly"],
    [{ access: "denied" }, "browser's site settings"],
    [{ access: "denied", hasLocalRoute: false }, "browser's site settings"],
    [{ access: "granted" }, "whenever it's awake and on this network"],
    [{}, "Chrome will mark Threadlines as not secure while you use this"],
    [{ access: "granted" }, "Chrome marks Threadlines as not secure"],
    [{ atDailyLimit: true }, "Anywhere else, set up Tailscale HTTPS on Studio."],
    [{ hasLocalRoute: false }, "turn on Same network on Studio"],
    [{ access: "unsupported" }, "Tailscale HTTPS"],
    [{ access: "unsupported", httpsPage: false }, "Turn on Same network on Studio"],
  ] as const)("with %o, says %s", (change, words) => {
    expect(directConnectionAdvice({ ...phone, ...change })).toContain(words);
  });
});
