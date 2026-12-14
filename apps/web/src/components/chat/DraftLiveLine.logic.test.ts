import { describe, expect, it } from "vite-plus/test";

import {
  COMPOSER_EDGE_INSET,
  computeLiveLineGeometry,
  GUTTER_LEAD,
  type LiveLineRect,
} from "./DraftLiveLine.logic";

const rect = (top: number, left: number, width = 0, height = 0): LiveLineRect => ({
  top,
  left,
  right: left + width,
  width,
  height,
});

// A chat column at (100, 50), its scroll area from y=150, the composer's top
// edge at y=700.
const column = rect(100, 50, 800, 900);
const viewport = rect(150, 50, 800, 550);
const composer = rect(700, 70, 760, 120);

describe("computeLiveLineGeometry", () => {
  it("runs from now to the composer's top edge, near its right end", () => {
    const geometry = computeLiveLineGeometry({
      column,
      composer,
      viewport,
      now: rect(300, 780),
      gutter: null,
    });
    expect(geometry).toEqual({
      kind: "drawn",
      width: 800,
      height: 900,
      clipTop: 50,
      from: { x: 730, y: 200 },
      to: { x: 830 - 50 - COMPOSER_EDGE_INSET, y: 600 },
    });
  });

  it("draws nothing once now is scrolled below the composer's top edge", () => {
    expect(
      computeLiveLineGeometry({ column, composer, viewport, now: rect(760, 780), gutter: null }),
    ).toBeNull();
  });

  it("runs the phone gutter from just above its anchor down to the composer", () => {
    const geometry = computeLiveLineGeometry({
      column,
      composer,
      viewport,
      now: null,
      gutter: rect(400, 70),
    });
    expect(geometry).toMatchObject({ kind: "gutter", x: 20, top: 300 - GUTTER_LEAD, bottom: 600 });
  });

  it("draws no gutter line while its anchor is below the composer, as at the top of a long list", () => {
    expect(
      computeLiveLineGeometry({ column, composer, viewport, now: null, gutter: rect(900, 70) }),
    ).toBeNull();
  });

  it("starts the gutter line at the top of the scroll area when its anchor is above it", () => {
    const geometry = computeLiveLineGeometry({
      column,
      composer,
      viewport,
      now: null,
      gutter: rect(40, 70),
    });
    expect(geometry).toMatchObject({ kind: "gutter", top: 50, clipTop: 50, bottom: 600 });
  });

  it("draws nothing without a composer edge below the scroll area's top", () => {
    expect(
      computeLiveLineGeometry({
        column,
        composer: rect(140, 70, 760, 120),
        viewport,
        now: rect(120, 780),
        gutter: null,
      }),
    ).toBeNull();
  });

  it("hides the live line once an anchor scrolls below the scroll area's bottom above a pinned footer", () => {
    const pinnedViewport = rect(150, 50, 800, 490);
    expect(
      computeLiveLineGeometry({
        column,
        composer,
        viewport: pinnedViewport,
        now: rect(660, 780),
        gutter: null,
      }),
    ).toBeNull();
    expect(
      computeLiveLineGeometry({
        column,
        composer,
        viewport: pinnedViewport,
        now: null,
        gutter: rect(660, 70),
      }),
    ).toBeNull();
  });

  it("connects a visible anchor inside the scroll area down to the composer past a pinned footer", () => {
    const pinnedViewport = rect(150, 50, 800, 490);
    const geometry = computeLiveLineGeometry({
      column,
      composer,
      viewport: pinnedViewport,
      now: null,
      gutter: rect(300, 70),
    });
    expect(geometry).toMatchObject({ kind: "gutter", x: 20, top: 200 - GUTTER_LEAD, bottom: 600 });
  });
});
