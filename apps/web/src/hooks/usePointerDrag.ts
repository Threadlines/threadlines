import { useCallback, useEffect, useRef } from "react";

import { DRAG_THRESHOLD_PX, dragAutoScrollStep } from "./usePointerDragReorder";

/** Where the pointer is, in the window. */
export interface PointerDragPoint {
  readonly x: number;
  readonly y: number;
}

export interface PointerDragInput<Item> {
  /** The press became a drag; false for one that can't. */
  readonly onStart: (item: Item, point: PointerDragPoint) => boolean;
  /** The pointer moved, or the list scrolled under it. */
  readonly onMove: (point: PointerDragPoint) => void;
  readonly onDrop: () => void;
  readonly onCancel: () => void;
  /** The scroller to carry along when the pointer nears its top or bottom. */
  readonly scrollContainer: () => HTMLElement | null;
}

/**
 * A pointer drag whose caller decides what it means: the press, the travel that
 * makes it a drag, the scroller at its edges, Escape, and the click that must
 * not follow. Nothing moves by itself, unlike usePointerDragReorder, whose
 * window-level listeners and click handling this shares.
 */
export function usePointerDrag<Item>(input: PointerDragInput<Item>): {
  beginDrag: (item: Item, event: React.PointerEvent) => void;
  suppressDragClick: (event: React.MouseEvent) => void;
} {
  const inputRef = useRef(input);
  inputRef.current = input;
  const suppressClickRef = useRef(false);

  const machineRef = useRef<{
    begin: (item: Item, event: React.PointerEvent) => void;
    cancel: () => void;
  } | null>(null);
  if (machineRef.current === null) {
    let pending: { item: Item; start: PointerDragPoint } | null = null;
    let dragging = false;
    let point: PointerDragPoint = { x: 0, y: 0 };
    let scroller: HTMLElement | null = null;
    let frame: number | null = null;

    const detach = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("keydown", onKeyDown, true);
      scroller?.removeEventListener("scroll", onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      pending = null;
    };
    // The click after a drag's pointerup dispatches synchronously; the flag
    // outlives exactly that and nothing else.
    const dropSuppressionAfterClick = () => {
      setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    };
    const cancel = () => {
      detach();
      if (!dragging) return;
      dragging = false;
      // The press this drag came from may still be down: its click is still to come.
      if (suppressClickRef.current) {
        window.addEventListener("pointerup", dropSuppressionAfterClick, { once: true });
      }
      inputRef.current.onCancel();
    };

    function onScroll() {
      if (dragging) inputRef.current.onMove(point);
    }

    function autoScroll() {
      frame = null;
      if (scroller === null || !dragging) return;
      const box = scroller.getBoundingClientRect();
      const step = dragAutoScrollStep(point.y, box.top, box.bottom);
      if (step === 0) return;
      const before = scroller.scrollTop;
      scroller.scrollTop += step;
      if (scroller.scrollTop !== before) frame = requestAnimationFrame(autoScroll);
    }

    function onPointerMove(event: PointerEvent) {
      point = { x: event.clientX, y: event.clientY };
      if (!dragging) {
        if (
          pending === null ||
          Math.hypot(point.x - pending.start.x, point.y - pending.start.y) < DRAG_THRESHOLD_PX
        ) {
          return;
        }
        const { item } = pending;
        pending = null;
        if (!inputRef.current.onStart(item, point)) {
          detach();
          return;
        }
        dragging = true;
        suppressClickRef.current = true;
        scroller = inputRef.current.scrollContainer();
        scroller?.addEventListener("scroll", onScroll, { passive: true });
        window.addEventListener("keydown", onKeyDown, true);
      }
      inputRef.current.onMove(point);
      if (scroller !== null && frame === null) frame = requestAnimationFrame(autoScroll);
    }

    function onPointerUp() {
      detach();
      if (!dragging) return;
      dragging = false;
      dropSuppressionAfterClick();
      inputRef.current.onDrop();
    }

    function onPointerCancel() {
      dropSuppressionAfterClick();
      cancel();
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }

    machineRef.current = {
      begin: (item, event) => {
        if (event.button !== 0 || dragging) return;
        pending = { item, start: { x: event.clientX, y: event.clientY } };
        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerup", onPointerUp);
        window.addEventListener("pointercancel", onPointerCancel);
      },
      cancel,
    };
  }
  const machine = machineRef.current;

  useEffect(() => () => machine.cancel(), [machine]);

  const beginDrag = useCallback(
    (item: Item, event: React.PointerEvent) => machine.begin(item, event),
    [machine],
  );
  const suppressDragClick = useCallback((event: React.MouseEvent) => {
    if (!suppressClickRef.current) return;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  return { beginDrag, suppressDragClick };
}
