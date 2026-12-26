import { type CSSProperties, useLayoutEffect, useState } from "react";

/** A loading outline waits this long before it shows (index.css, `.loading-reveal`). */
const HOLD_MS = 120;
/** While the app itself opens it waits until this long after the page was asked for. */
const APP_OPEN_HOLD_MS = 1_000;

let mounted = 0;
let revealAt = 0;

function readRevealDelay(): number {
  const now = performance.now();
  // One that takes another's place renders while that one is still mounted.
  if (mounted === 0) {
    revealAt = Math.max(now + HOLD_MS, APP_OPEN_HOLD_MS);
  }
  return Math.round(revealAt - now);
}

/**
 * The timing for a `.loading-reveal` outline. Opening the app passes from one
 * outline to the next (the page's code, its thread, its messages): each carries
 * on where the last one was, so the outline shows once and then holds still.
 */
export function useLoadingReveal(): CSSProperties {
  const [delay] = useState(readRevealDelay);
  useLayoutEffect(() => {
    mounted += 1;
    return () => {
      mounted -= 1;
    };
  }, []);
  return { animationDelay: `${delay}ms` };
}
