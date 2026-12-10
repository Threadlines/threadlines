import type { BackdropZone } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { sameBackdropZones } from "./backdropZones";

function makeZone(overrides: Partial<BackdropZone> = {}): BackdropZone {
  return {
    id: "column",
    edge: "soft",
    shape: "rect",
    rect: { x: 100, y: 40, w: 600, h: 500 },
    core: { x: 148, y: 40, w: 504, h: 500 },
    tint: 0.25,
    tintColor: "#0a1029",
    ...overrides,
  };
}

describe("sameBackdropZones", () => {
  it("treats structurally equal zone lists as equal", () => {
    const first = [
      makeZone(),
      makeZone({ id: "composer", edge: "hard", radii: [12, 12, 12, 12], tint: 0.6 }),
    ];
    const second = [
      makeZone(),
      makeZone({ id: "composer", edge: "hard", radii: [12, 12, 12, 12], tint: 0.6 }),
    ];
    expect(sameBackdropZones(first, second)).toBe(true);
    expect(sameBackdropZones(first, first)).toBe(true);
  });

  it("detects differences in length, geometry, color, tint, or corner radii", () => {
    const base = [makeZone({ radii: [8, 8, 8, 8] })];
    expect(sameBackdropZones(base, [])).toBe(false);
    expect(sameBackdropZones(base, [makeZone({ id: "other", radii: [8, 8, 8, 8] })])).toBe(false);
    expect(
      sameBackdropZones(base, [
        makeZone({ rect: { x: 101, y: 40, w: 600, h: 500 }, radii: [8, 8, 8, 8] }),
      ]),
    ).toBe(false);
    expect(sameBackdropZones(base, [makeZone({ tint: 0.3, radii: [8, 8, 8, 8] })])).toBe(false);
    expect(sameBackdropZones(base, [makeZone({ radii: [8, 8, 8, 4] })])).toBe(false);
    expect(sameBackdropZones(base, [makeZone()])).toBe(false);
  });
});
