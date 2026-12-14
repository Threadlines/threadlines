/**
 * Where the live line from now to the composer is drawn, in the chat column's
 * own coordinates. Kept apart from the DOM so the geometry can be tested.
 */

export interface LiveLineRect {
  readonly top: number;
  readonly left: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
}

export type LiveLineGeometry =
  | {
      readonly kind: "drawn";
      readonly width: number;
      readonly height: number;
      /** The top of the visible scroll area: nothing is drawn above it. */
      readonly clipTop: number;
      readonly from: { readonly x: number; readonly y: number };
      readonly to: { readonly x: number; readonly y: number };
    }
  | {
      readonly kind: "gutter";
      readonly width: number;
      readonly height: number;
      readonly clipTop: number;
      readonly x: number;
      readonly top: number;
      readonly bottom: number;
    };

/** How far in from the composer's right edge the line meets it. */
export const COMPOSER_EDGE_INSET = 18;
/** How far above the first row the gutter line fades in. */
export const GUTTER_LEAD = 28;
/** The least run worth drawing between the anchor and the composer. */
const MIN_RUN = 4;

/**
 * The line leaves from the map's anchor (now, or the top of the phone gutter)
 * and ends on the composer's top edge. The map scrolls under a composer that
 * stays put, so the anchor can be scrolled out of sight: above the scroll area
 * the line is cut at its top, and below the composer's top edge there is no
 * line at all, since it would have to run up into the composer, or through it.
 */
export function computeLiveLineGeometry(input: {
  readonly column: LiveLineRect;
  readonly composer: LiveLineRect;
  readonly viewport: LiveLineRect | null;
  readonly now: LiveLineRect | null;
  readonly gutter: LiveLineRect | null;
}): LiveLineGeometry | null {
  const { column, composer } = input;
  const composerTop = composer.top - column.top;
  const clipTop = Math.max(0, input.viewport ? input.viewport.top - column.top : 0);
  const viewportBottom = input.viewport
    ? Math.min(composerTop, input.viewport.top + input.viewport.height - column.top)
    : composerTop;
  if (composerTop - clipTop < MIN_RUN) return null;
  if (input.now) {
    const from = { x: input.now.left - column.left, y: input.now.top - column.top };
    if (from.y > viewportBottom || composerTop - from.y < MIN_RUN) return null;
    return {
      kind: "drawn",
      width: column.width,
      height: column.height,
      clipTop,
      from,
      to: { x: composer.right - column.left - COMPOSER_EDGE_INSET, y: composerTop },
    };
  }
  if (input.gutter) {
    const anchorY = input.gutter.top - column.top;
    if (anchorY > viewportBottom || composerTop - anchorY < MIN_RUN) return null;
    return {
      kind: "gutter",
      width: column.width,
      height: column.height,
      clipTop,
      x: input.gutter.left - column.left,
      // Fades in at the top of the scroll area when the anchor is above it.
      top: Math.max(anchorY - GUTTER_LEAD, clipTop),
      bottom: composerTop,
    };
  }
  return null;
}
