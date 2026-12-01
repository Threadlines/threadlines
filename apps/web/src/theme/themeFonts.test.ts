import { describe, expect, it } from "vite-plus/test";

import { themeFontFaceCss } from "./themeFontFaces";
import { embeddedFontFamily, themeFontFamily } from "./themeFonts";

const font = { family: "Inter", source: "google" as const, weight: 400, data: "d09GMgABAAAAAA" };

describe("theme font names", () => {
  it("names a font by its own bytes, so themes that differ only in color share one face", () => {
    const first = themeFontFamily({ ui: font }, "ui", "a".repeat(64));
    expect(themeFontFamily({ ui: font }, "ui", "b".repeat(64))).toBe(first);
    expect(themeFontFamily({ ui: { ...font, weight: 700 } }, "ui", "a".repeat(64))).not.toBe(first);
    expect(
      themeFontFamily(
        { ui: { ...font, faces: [{ weight: 700, data: "d09GMgACAAAAAA" }] } },
        "ui",
        "a".repeat(64),
      ),
    ).not.toBe(first);
    expect(themeFontFamily({ mono: font }, "mono", "a".repeat(64))).not.toBe(first);
  });

  it("emits @font-face rules for both primary and extra static faces under one family", () => {
    const multi = {
      ...font,
      faces: [{ weight: 700, data: "d09GMgACAAAAAA" }],
    };
    const family = embeddedFontFamily("a".repeat(64), "ui", multi);
    const css = themeFontFaceCss({ ui: multi }, "a".repeat(64));
    expect(css).toContain(`font-family:"${family}"`);
    expect(css).toContain("base64,d09GMgABAAAAAA");
    expect(css).toContain("font-weight:400;");
    expect(css).toContain("base64,d09GMgACAAAAAA");
    expect(css).toContain("font-weight:700;");
  });
});
