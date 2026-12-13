import { describe, expect, it } from "vite-plus/test";

import { SIGN_IN_PAGE_BRAND, signInPageStyle } from "./signInPage.ts";

describe("signInPage", () => {
  // The pages run under `default-src 'none'` with a nonced style: anything
  // that loads (an image, a font, an import) would be blocked and break the look.
  it("loads nothing from its stylesheet or mark", () => {
    const style = signInPageStyle({ wait: ['body[data-state="waiting"]'] });
    for (const text of [style, SIGN_IN_PAGE_BRAND]) {
      expect(text).not.toMatch(/url\(|@import|@font-face|image-set\(|style="|<script|<img/u);
    }
  });

  // `font: 600 15px/1 inherit` is invalid CSS shorthand and gets dropped by browsers.
  it("sets button typography with valid declarations", () => {
    const style = signInPageStyle();
    expect(style).not.toMatch(/font:[^;}]*\binherit\b/u);
    expect(style).toContain("button{");
    expect(style).toContain("font-size:15px;font-weight:600;line-height:1");
  });
});
