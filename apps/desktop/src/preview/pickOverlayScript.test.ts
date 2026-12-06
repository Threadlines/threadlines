import { describe, expect, it } from "vite-plus/test";

import { buildDrawOverlayScript, DRAW_OVERLAY_TEARDOWN_SCRIPT } from "./drawOverlayScript.ts";
import { buildPickOverlayScript, PICK_OVERLAY_TEARDOWN_SCRIPT } from "./pickOverlayScript.ts";
import { buildRevealElementScript, REVEAL_TEARDOWN_SCRIPT } from "./revealElementScript.ts";

/**
 * The overlay is a string that only ever runs inside the guest page, where a
 * syntax error is invisible: Runtime.evaluate reports it to nobody, the overlay
 * never appears, and picking looks like a dead button. That has happened once
 * already -- an escape sequence collapsed inside the template literal and left
 * an unbalanced group. Parsing it here is what makes that loud.
 */
describe("buildPickOverlayScript", () => {
  const modes = ["element", "region"] as const;
  const schemes = ["light", "dark"] as const;

  for (const mode of modes) {
    for (const scheme of schemes) {
      it(`parses as JavaScript for ${mode} picking in ${scheme} mode`, () => {
        const script = buildPickOverlayScript(scheme, mode, "tok-123");
        expect(() => new Function(script)).not.toThrow();
        expect(script).not.toContain(".innerHTML");
        expect(script).toContain('"tok-123"');
      });
    }
  }

  it("parses the teardown script", () => {
    expect(() => new Function(PICK_OVERLAY_TEARDOWN_SCRIPT)).not.toThrow();
  });

  it("parses the drawing overlay in all modes without using innerHTML or exposing tokens to DOM methods", () => {
    for (const mode of ["draw", "erase", "idle"] as const) {
      const fresh = buildDrawOverlayScript(mode, "draw-tok");
      const reused = buildDrawOverlayScript(mode, "draw-tok", { reuseExisting: true });
      for (const script of [fresh, reused]) {
        expect(() => new Function(script)).not.toThrow();
        expect(script).not.toContain(".innerHTML");
        expect(script).not.toContain("__threadlinesSetToken");
        expect(script).toContain("input.maxLength = MAX_NOTE_LENGTH");
      }
      expect(fresh).toContain("const REUSE_EXISTING = false");
      expect(reused).toContain("const REUSE_EXISTING = true");
    }
    expect(() => new Function(DRAW_OVERLAY_TEARDOWN_SCRIPT)).not.toThrow();
    expect(DRAW_OVERLAY_TEARDOWN_SCRIPT).toContain("__threadlinesDrawnElements");
  });

  it("parses the reveal script without using innerHTML and walks container paths", () => {
    const script = buildRevealElementScript("#save-btn", [
      { kind: "frame", selector: "iframe#demo" },
      { kind: "shadow", selector: "my-card" },
    ]);
    expect(() => new Function(script)).not.toThrow();
    expect(script).not.toContain(".innerHTML");
    expect(script).toContain("iframe#demo");
    expect(script).toContain("my-card");
    expect(() => new Function(REVEAL_TEARDOWN_SCRIPT)).not.toThrow();
  });

  it("expands shorthand inline styles, pierces shadow roots and iframes, enforces note/element caps, and uses data-prop", () => {
    const script = buildPickOverlayScript("dark", "element", "tok");
    expect(script).toContain("control.dataset.prop");
    expect(script).not.toContain("control.parentElement.querySelector");
    expect(script).toContain("SHORTHAND_LONGHANDS");
    expect(script).toContain("padding-left");
    expect(script).toContain("border-left-color");
    expect(script).toContain("border-top-left-radius");
    expect(script).toContain("input.maxLength = MAX_NOTE_LENGTH");
    expect(script).toContain("chosen.length < MAX_PICK");
    expect(script).toContain("deepElementFromPoint");
    expect(script).toContain("attachDocument");
    expect(script).toContain("topViewportRect");
  });

  it("arms the pointer handlers each mode needs and no others", () => {
    const region = buildPickOverlayScript("dark", "region");
    const element = buildPickOverlayScript("dark", "element");

    // The drag handlers and the hover handler are mutually exclusive: leaving
    // hover armed during a region drag would repaint the highlight from under
    // the rectangle on every frame.
    expect(region).toContain("const REGION_MODE = true");
    expect(element).toContain("const REGION_MODE = false");
  });
});
