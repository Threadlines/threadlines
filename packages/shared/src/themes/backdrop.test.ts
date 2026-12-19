import { describe, expect, it } from "vite-plus/test";

import {
  BACKDROP_FRAME_CONTENT_SECURITY_POLICY,
  BACKDROP_FRAME_SANDBOX,
  buildBackdropFrameDocument,
} from "./backdropFrame.ts";
import { backdropTintMath } from "./backdropTint.ts";
import { colorBox, minimumGlassTint, relativeLuminance } from "./color.ts";
import { opaqueGlassCovers } from "./glassFloors.ts";

/** A seeded generator, so a failure names inputs that reproduce. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/**
 * A function's source evaluated where nothing it imported exists: what the
 * frame document does with it. A closed function survives this.
 */
const fromSource = <T>(fn: (...args: never[]) => unknown) =>
  // Evaluating the inlined source is the point.
  new Function(`"use strict"; return (${fn.toString()});`)() as T;

describe("backdrop tint math", () => {
  it("matches color.ts minimumGlassTint, inlined from source", () => {
    const math = fromSource<typeof backdropTintMath>(backdropTintMath)();
    const next = random(7);
    for (let round = 0; round < 400; round++) {
      const pick = () => ({ r: next(), g: next(), b: next() });
      const box = colorBox([pick(), pick(), pick()]);
      const tint = pick();
      const texts = Array.from({ length: 1 + Math.floor(next() * 6) }, () => ({
        color: pick(),
        ratio: next() > 0.8 ? 3 : 4.5,
      }));
      const floor = next() > 0.3 ? next() : 0;
      const expected = minimumGlassTint({ tint, box, texts, floor });
      const actual = math.minimumTint(
        tint,
        {
          minR: box.min.r,
          minG: box.min.g,
          minB: box.min.b,
          maxR: box.max.r,
          maxG: box.max.g,
          maxB: box.max.b,
        },
        texts.map((text) => ({ luminance: relativeLuminance(text.color), ratio: text.ratio })),
        floor,
      );
      expect(actual).toBe(expected);
    }
  });
});

describe("opaqueGlassCovers", () => {
  // Inlined into the frame from source, so tested from source.
  const covers = fromSource<typeof opaqueGlassCovers>(opaqueGlassCovers);
  const viewport = { width: 1000, height: 600 };
  const box = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });
  const hard = (rect: ReturnType<typeof box>, tint = 1, radii?: number[]) => ({
    edge: "hard" as const,
    rect,
    core: rect,
    tint,
    radii,
  });
  const soft = (core: ReturnType<typeof box>, rect = core, tint = 1) => ({
    edge: "soft" as const,
    rect,
    core,
    tint,
  });

  it("is covered when opaque zones tile the window, whatever lies on top of them", () => {
    const tiled = [
      hard(box(-1, -1, 1002, 42)),
      hard(box(-1, 39, 302, 562)),
      soft(box(300, 40, 700, 560)),
    ];
    expect(covers(tiled, viewport)).toBe(true);
    expect(covers([...tiled, hard(box(400, 500, 300, 80), 0.4, [20, 20, 20, 20])], viewport)).toBe(
      true,
    );
  });

  it("isn't covered where art still shows: none, a gap, a feather, rounded corners, any clear zone", () => {
    const list = hard(box(-1, -1, 302, 602));
    expect(covers([], viewport)).toBe(false);
    // Beside the reading column in a wide window.
    expect(covers([list, soft(box(400, 0, 500, 600))], viewport)).toBe(false);
    // The column's feather fills the gap, but lets the art through.
    expect(covers([list, soft(box(330, 0, 640, 600), box(300, 0, 700, 600))], viewport)).toBe(
      false,
    );
    expect(covers([hard(box(0, 0, 1000, 600), 1, [12, 0, 0, 0])], viewport)).toBe(false);
    expect(covers([list, soft(box(300, 0, 700, 600), undefined, 0.99)], viewport)).toBe(false);
  });
});

describe("backdrop frame document", () => {
  it("carries the content policy and the runtime, and no theme content", () => {
    const html = buildBackdropFrameDocument();
    expect(BACKDROP_FRAME_SANDBOX).toBe("allow-scripts");
    expect(html).toContain(
      `<meta http-equiv="Content-Security-Policy" content="${BACKDROP_FRAME_CONTENT_SECURITY_POLICY}">`,
    );
    expect(BACKDROP_FRAME_CONTENT_SECURITY_POLICY).toMatch(/^default-src 'none';/);
    // One script element, in any case and with any attributes: the runtime's.
    expect(html.match(/<script\b/gi)).toHaveLength(1);
    expect(html).toContain("RTCPeerConnection");
    expect(html).toContain('"testHooks":false');
    expect(buildBackdropFrameDocument({ testHooks: true })).toContain('"testHooks":true');
  });
});
