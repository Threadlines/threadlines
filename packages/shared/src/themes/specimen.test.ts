import { THEME_FILE_FORMAT, type ThemeManifest } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildThemeSpecimenDocument } from "./specimen.ts";

const theme: ThemeManifest = {
  format: THEME_FILE_FORMAT,
  name: "Night",
  base: "dark",
  colors: {
    background: "#0a1029",
    foreground: "#e7ecff",
    mutedForeground: "#a3aed2",
    accent: "#2fd6b0",
    accentForeground: "#03231c",
  },
  glass: { frame: 0.6, list: 0.7, column: 0.85, composer: 0.85, blur: 16 },
};

// Script elements in any case and with any attributes.
const scripts = (document: string) => document.match(/<script\b/gi)?.length ?? 0;

describe("buildThemeSpecimenDocument", () => {
  it("keeps what a theme file says from becoming markup, styles or script", () => {
    const document = buildThemeSpecimenDocument({
      manifest: {
        ...theme,
        name: "</title><script>alert(1)</script>",
        fonts: { ui: { family: 'Inter"; } body { color: red', source: "system" } },
        backdrop: {
          mode: "grid",
          maxFps: 24,
          script: "</script><script>alert(2)</script>",
          still: 'data:image/png;base64,AAAA");} body{background:red',
        },
      },
      layout: "thread",
      width: 1440,
      height: 900,
    });
    expect(document).not.toContain("<script>alert");
    expect(document).not.toContain("color: red");
    expect(document).not.toContain("background:red");
    // Only the specimen's own bridge script.
    expect(scripts(document)).toBe(1);
  });
});
