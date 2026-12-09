import { useEffect, useMemo, useState } from "react";

import { createWindowDragPress, type WindowDragPressHandlers } from "../lib/windowDragPress";

export interface UseWindowDragPressOptions {
  /** Set false when the control is hidden or sits outside a window drag region. */
  readonly enabled?: boolean;
  /** Runs when a press crosses DRAG_START_PX and starts moving the window. */
  readonly onDragStart?: () => void;
  /** Runs when an active drag stops (release, cancel, lost capture, or unmount). */
  readonly onDragEnd?: () => void;
}

/**
 * Press-and-drag on a header control moves the desktop window (see
 * windowDragPress). Spread the result on the button or link. Null outside the
 * desktop app, where the desktop app can't move its window (Linux under
 * Wayland), when `enabled` is false, or on a desktop build without the bridge
 * calls: the control then behaves exactly as it always did.
 *
 * Cancels any drag still in flight if the control unmounts or `enabled` turns
 * false mid-drag.
 */
export function useWindowDragPress(
  options?: UseWindowDragPressOptions,
): WindowDragPressHandlers | null {
  return useWindowDragPressInternal(options);
}

/**
 * Pairs controlled open state for a Base UI `<Menu>` with `useWindowDragPress`.
 * Base UI's `MenuTrigger` opens on mousedown, which window-drag press suppresses
 * while capturing a pointer press, so a captured non-drag click toggles the menu
 * here while keyboard activation and uncaptured presses (touch, Wayland, web)
 * keep Base UI's own trigger handling without double-toggling.
 */
export function useWindowDragMenu(options?: { readonly enabled?: boolean }): {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly triggerProps: WindowDragPressHandlers | null;
} {
  const [open, setOpen] = useState(false);
  const triggerProps = useWindowDragPressInternal({
    enabled: options?.enabled,
    onDragStart: () => setOpen(false),
    onCapturedClick: () => setOpen((current) => !current),
  });
  return { open, onOpenChange: setOpen, triggerProps };
}

function useWindowDragPressInternal(options?: {
  readonly enabled?: boolean | undefined;
  readonly onDragStart?: (() => void) | undefined;
  readonly onDragEnd?: (() => void) | undefined;
  readonly onCapturedClick?: (() => void) | undefined;
}): WindowDragPressHandlers | null {
  const enabled = options?.enabled ?? true;
  const onDragStart = options?.onDragStart;
  const onDragEnd = options?.onDragEnd;
  const onCapturedClick = options?.onCapturedClick;

  const controller = useMemo(() => {
    if (!enabled) return null;
    const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
    const setDragging = bridge?.setWindowDragging;
    if (!setDragging || bridge?.canMoveWindow?.() !== true) return null;
    return createWindowDragPress(setDragging);
  }, [enabled]);

  useEffect(() => {
    controller?.setOptions({ onDragStart, onDragEnd, onCapturedClick });
  }, [controller, onDragStart, onDragEnd, onCapturedClick]);

  useEffect(() => {
    if (!controller) return;
    return () => {
      controller.cancel();
    };
  }, [controller]);

  return controller?.handlers ?? null;
}
