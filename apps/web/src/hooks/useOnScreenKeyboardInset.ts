import { type CSSProperties, useCallback, useSyncExternalStore } from "react";

import {
  isOnScreenKeyboardOpen,
  readVisualViewportInset,
  type VisualViewportEdge,
  watchOnScreenKeyboard,
} from "~/lib/onScreenKeyboard";

function getServerSnapshot(): number {
  return 0;
}

function subscribeToNothing(): () => void {
  return () => {};
}

function useVisualViewportInset(edge: VisualViewportEdge, enabled: boolean): number {
  const subscribe = enabled ? watchOnScreenKeyboard : subscribeToNothing;

  const getSnapshot = useCallback(() => {
    if (!enabled || typeof window === "undefined") return 0;
    return readVisualViewportInset(edge);
  }, [edge, enabled]);

  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/**
 * Whether an on-screen keyboard is over the page. True only on browsers where
 * the keyboard overlays the page instead of resizing it (iOS Safari); with
 * `interactive-widget=resizes-content` honored (Android Chrome) the layout
 * viewport shrinks and this stays false. Pass `enabled: false` to skip the
 * viewport listeners while the caller's overlay is closed.
 */
export function useOnScreenKeyboardOpen(enabled: boolean): boolean {
  return useSyncExternalStore(
    enabled ? watchOnScreenKeyboard : subscribeToNothing,
    () => enabled && isOnScreenKeyboardOpen(),
    () => false,
  );
}

/**
 * The part of the layout viewport an on-screen keyboard leaves visible, as
 * CSS variables for an overlay pinned to the whole window (`inset-0`) to pad
 * itself by: `--keyboard-inset-bottom` is what the keyboard covers, and
 * `--keyboard-inset-top` is how far iOS Safari scrolled the page up to show a
 * focused field above it. Both are 0px without a keyboard and while
 * pinch-zoomed.
 */
export function useOnScreenKeyboardInsetVars(enabled: boolean): CSSProperties {
  const top = useVisualViewportInset("top", enabled);
  const bottom = useVisualViewportInset("bottom", enabled);
  return {
    "--keyboard-inset-top": `${top}px`,
    "--keyboard-inset-bottom": `${bottom}px`,
  } as CSSProperties;
}
