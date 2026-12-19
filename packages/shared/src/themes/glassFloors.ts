/**
 * The Glass slider's math:
 * how much tint each glass surface gets at a Glass level (0 solid, 50 the
 * theme's own, 100 clear), how far the frost has faded, and the contrast text
 * over the art keeps. Pure; the app (apps/web theme/glass.ts) and the
 * marketing site's hero window share it.
 */
import type { ThemeGlass } from "@threadlines/contracts";

import { GLASS_TEXT_RATIO } from "./contrast.ts";

export interface GlassFloors {
  readonly frame: number;
  readonly list: number;
  readonly column: number;
  readonly composer: number;
  /** A page's column (glassPage.ts), as a thread's. */
  readonly page: number;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** A surface's floor at a Glass level: opaque at 0, the theme's at 50, none at 100, linear between. */
export function glassFloorAt(themeFloor: number, level: number): number {
  const theme = clamp01(themeFloor);
  const k = clamp01(level / 100);
  // From the theme's own outward, so the middle is exactly the theme's.
  return k <= 0.5 ? theme + (1 - theme) * (1 - k / 0.5) : theme * (1 - (k - 0.5) / 0.5);
}

/**
 * How far the frost and the readability tint have faded, 0 to 1: none up to
 * three quarters of the way, all of it at Clear, linear between.
 */
export function glassClarity(level: number): number {
  return clamp01((level / 100 - 0.75) / 0.25);
}

/**
 * The contrast text over the art keeps: 4.5:1 up to the theme's own glass,
 * easing to 3:1 by three quarters of the way to Clear. A theme that puts its
 * art first (`readability: "relaxed"`) keeps 3:1 at every level.
 */
export function glassTextRatio(glass: ThemeGlass, level: number): number {
  const { standard, relaxed } = GLASS_TEXT_RATIO;
  if (glass.readability === "relaxed") return relaxed;
  return standard + (relaxed - standard) * clamp01((level / 100 - 0.5) / 0.25);
}

/** The tint floors the frame gets for its zones. The composer is never clearer than the column it sits in. */
export function glassFloors(glass: ThemeGlass, level: number): GlassFloors {
  const column = glassFloorAt(glass.column, level);
  return {
    frame: glassFloorAt(glass.frame, level),
    list: glassFloorAt(glass.list, level),
    column,
    composer: Math.max(glassFloorAt(glass.composer, level), column),
    page: column,
  };
}

interface CoverRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/**
 * Whether opaque glass hides the whole window, so nothing of the art behind
 * it (crisp, frosted or feathered) can show. Solid glass alone doesn't: wide
 * windows leave raw art beside the reading column and between a new thread's
 * patches. Counts only what an opaque zone fills completely: a soft zone's
 * core without its feather, a rounded one without its corner rows.
 *
 * Closed, like the backdrop frame's runtime, which inlines its source.
 */
export function opaqueGlassCovers(
  zones: ReadonlyArray<{
    readonly edge: "hard" | "soft";
    readonly rect: CoverRect;
    readonly core: CoverRect;
    readonly radii?: ReadonlyArray<number> | undefined;
    readonly tint: number;
  }>,
  viewport: { readonly width: number; readonly height: number },
): boolean {
  // What no opaque zone covers yet, as rectangles: left, top, right, bottom.
  let open: Array<readonly [number, number, number, number]> = [
    [0, 0, viewport.width, viewport.height],
  ];
  for (const zone of zones) {
    if (zone.tint < 1) continue;
    const box = zone.edge === "soft" ? zone.core : zone.rect;
    const radii = zone.edge === "soft" ? undefined : zone.radii;
    const left = box.x;
    const right = box.x + box.w;
    const top = box.y + Math.max(radii?.[0] ?? 0, radii?.[1] ?? 0);
    const bottom = box.y + box.h - Math.max(radii?.[2] ?? 0, radii?.[3] ?? 0);
    if (right <= left || bottom <= top) continue;
    const next: typeof open = [];
    for (const part of open) {
      const [x0, y0, x1, y1] = part;
      if (left >= x1 || right <= x0 || top >= y1 || bottom <= y0) {
        next.push(part);
        continue;
      }
      const midTop = Math.max(y0, top);
      const midBottom = Math.min(y1, bottom);
      if (y0 < top) next.push([x0, y0, x1, top]);
      if (bottom < y1) next.push([x0, bottom, x1, y1]);
      if (x0 < left) next.push([x0, midTop, left, midBottom]);
      if (right < x1) next.push([right, midTop, x1, midBottom]);
    }
    open = next;
    if (open.length === 0) return true;
  }
  return open.length === 0;
}
