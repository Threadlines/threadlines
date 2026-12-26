/**
 * How tall a thread's terminal drawer may be. Apart from the drawer's own
 * code so its loading frame, which shows before that code arrives, takes
 * exactly the same space.
 */
import { DEFAULT_THREAD_TERMINAL_HEIGHT } from "../../types";

export const MIN_DRAWER_HEIGHT = DEFAULT_THREAD_TERMINAL_HEIGHT;
export const MAX_DRAWER_HEIGHT_RATIO = 0.75;
// Below this viewport width (Tailwind `sm`) the drawer floors at a viewport
// fraction instead: the desktop pixel minimum leaves a few terminal rows on a
// phone, and the on-screen keyboard would claim most of those.
const NARROW_VIEWPORT_WIDTH = 640;
const NARROW_MIN_DRAWER_HEIGHT_RATIO = 0.4;

export function maxDrawerHeight(): number {
  if (typeof window === "undefined") return DEFAULT_THREAD_TERMINAL_HEIGHT;
  return Math.max(MIN_DRAWER_HEIGHT, Math.floor(window.innerHeight * MAX_DRAWER_HEIGHT_RATIO));
}

export function minDrawerHeight(): number {
  if (typeof window === "undefined" || window.innerWidth >= NARROW_VIEWPORT_WIDTH) {
    return MIN_DRAWER_HEIGHT;
  }
  return Math.max(
    MIN_DRAWER_HEIGHT,
    Math.floor(window.innerHeight * NARROW_MIN_DRAWER_HEIGHT_RATIO),
  );
}

export function clampDrawerHeight(height: number): number {
  const safeHeight = Number.isFinite(height) ? height : DEFAULT_THREAD_TERMINAL_HEIGHT;
  const maxHeight = maxDrawerHeight();
  return Math.min(Math.max(Math.round(safeHeight), minDrawerHeight()), maxHeight);
}
