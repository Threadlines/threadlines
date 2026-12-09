import { describe, expect, it, vi } from "vite-plus/test";

import {
  createWindowDragPress,
  DRAG_START_PX,
  type WindowDragPressOptions,
} from "./windowDragPress";

/** A press on a button: down at (10, 10), moves, up, then the click the browser sends. */
function press(moves: ReadonlyArray<readonly [number, number]>, options?: WindowDragPressOptions) {
  const setDragging = vi.fn(async (_dragging: boolean) => undefined);
  const { handlers, cancel } = createWindowDragPress(setDragging, options);
  const captured = vi.fn();
  const preventDefault = vi.fn();
  const pointer = (x: number, y: number) => ({ pointerId: 1, clientX: x, clientY: y });
  handlers.onPointerDown({
    ...pointer(10, 10),
    button: 0,
    isPrimary: true,
    pointerType: "mouse",
    currentTarget: { setPointerCapture: captured },
    preventDefault,
  });
  for (const [x, y] of moves) handlers.onPointerMove(pointer(x, y));
  const last = moves.at(-1) ?? [10, 10];
  handlers.onPointerUp(pointer(last[0], last[1]));
  handlers.onLostPointerCapture(pointer(last[0], last[1]));
  const click = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
  handlers.onClickCapture(click);
  cancel();
  return {
    setDragging,
    captured,
    preventDefault,
    clickSwallowed: click.stopPropagation.mock.calls.length > 0,
  };
}

describe("createWindowDragPress", () => {
  it("leaves a press that barely moves a click: the menu opens, the window stays", () => {
    const onDragStart = vi.fn();
    const onDragEnd = vi.fn();
    const onCapturedClick = vi.fn();
    const { setDragging, captured, preventDefault, clickSwallowed } = press(
      [
        [12, 11],
        [10 + DRAG_START_PX, 10],
      ],
      { onDragStart, onDragEnd, onCapturedClick },
    );
    expect(captured).toHaveBeenCalledWith(1);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(setDragging).not.toHaveBeenCalled();
    expect(onDragStart).not.toHaveBeenCalled();
    expect(onDragEnd).not.toHaveBeenCalled();
    expect(onCapturedClick).toHaveBeenCalledTimes(1);
    expect(clickSwallowed).toBe(false);
  });

  it("preserves default pointerdown focus on click-activated controls without onCapturedClick", () => {
    const { setDragging, captured, preventDefault, clickSwallowed } = press([[12, 11]]);
    expect(captured).toHaveBeenCalledWith(1);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(setDragging).not.toHaveBeenCalled();
    expect(clickSwallowed).toBe(false);
  });

  it("turns a press that moves further into a window drag, and swallows its click", () => {
    const onDragStart = vi.fn();
    const onDragEnd = vi.fn();
    const onCapturedClick = vi.fn();
    const { setDragging, clickSwallowed } = press(
      [
        [12, 11],
        [20, 14],
        [60, 40],
      ],
      { onDragStart, onDragEnd, onCapturedClick },
    );
    // Started once, stopped once.
    expect(setDragging.mock.calls).toEqual([[true], [false]]);
    expect(onDragStart).toHaveBeenCalledTimes(1);
    expect(onDragEnd).toHaveBeenCalledTimes(1);
    expect(onCapturedClick).not.toHaveBeenCalled();
    expect(clickSwallowed).toBe(true);
  });

  it("stops the window on a cancel, and the next click goes through", () => {
    const setDragging = vi.fn(async (_dragging: boolean) => undefined);
    const { handlers } = createWindowDragPress(setDragging);
    handlers.onPointerDown({
      pointerId: 7,
      clientX: 0,
      clientY: 0,
      button: 0,
      isPrimary: true,
      currentTarget: { setPointerCapture: () => undefined },
      preventDefault: () => undefined,
    });
    handlers.onPointerMove({ pointerId: 7, clientX: 30, clientY: 0 });
    handlers.onPointerCancel({ pointerId: 7, clientX: 30, clientY: 0 });
    expect(setDragging.mock.calls).toEqual([[true], [false]]);
    // A keyboard click afterwards is still a click.
    const click = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
    handlers.onClickCapture(click);
    expect(click.stopPropagation).not.toHaveBeenCalled();
  });

  it("stops an active drag on cancel() without touching idle controls", () => {
    const setDragging = vi.fn(async (_dragging: boolean) => undefined);
    const onDragEnd = vi.fn();
    const { handlers, cancel } = createWindowDragPress(setDragging, { onDragEnd });

    // Canceling while idle does not send a spurious stop.
    cancel();
    expect(setDragging).not.toHaveBeenCalled();
    expect(onDragEnd).not.toHaveBeenCalled();

    handlers.onPointerDown({
      pointerId: 3,
      clientX: 0,
      clientY: 0,
      button: 0,
      isPrimary: true,
      currentTarget: { setPointerCapture: () => undefined },
      preventDefault: () => undefined,
    });
    handlers.onPointerMove({ pointerId: 3, clientX: 25, clientY: 0 });
    expect(setDragging.mock.calls).toEqual([[true]]);

    // Unmounting mid-drag stops the window move.
    cancel();
    expect(setDragging.mock.calls).toEqual([[true], [false]]);
    expect(onDragEnd).toHaveBeenCalledTimes(1);
  });

  it("clears pending click suppression on the next tick when no click follows release", () => {
    vi.useFakeTimers();
    try {
      const setDragging = vi.fn(async (_dragging: boolean) => undefined);
      const { handlers } = createWindowDragPress(setDragging);
      handlers.onPointerDown({
        pointerId: 1,
        clientX: 0,
        clientY: 0,
        button: 0,
        isPrimary: true,
        currentTarget: { setPointerCapture: () => undefined },
        preventDefault: () => undefined,
      });
      handlers.onPointerMove({ pointerId: 1, clientX: 40, clientY: 0 });
      handlers.onPointerUp({ pointerId: 1, clientX: 40, clientY: 0 });

      // No browser click arrived; after the tick a keyboard click must pass through.
      vi.runAllTimers();
      const keyboardClick = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
      handlers.onClickCapture(keyboardClick);
      expect(keyboardClick.stopPropagation).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores non-primary buttons, touch presses, and Ctrl+clicks", () => {
    const setDragging = vi.fn(async (_dragging: boolean) => undefined);
    const { handlers } = createWindowDragPress(setDragging);
    const captured = vi.fn();
    const preventDefault = vi.fn();

    for (const event of [
      { button: 2, isPrimary: true, pointerType: "mouse" },
      { button: 0, isPrimary: true, pointerType: "touch" },
      { button: 0, isPrimary: true, pointerType: "mouse", ctrlKey: true },
    ]) {
      handlers.onPointerDown({
        pointerId: 1,
        clientX: 0,
        clientY: 0,
        ...event,
        currentTarget: { setPointerCapture: captured },
        preventDefault,
      });
      handlers.onPointerMove({ pointerId: 1, clientX: 50, clientY: 50 });
    }
    expect(captured).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
    expect(setDragging).not.toHaveBeenCalled();
  });

  it("bails out cleanly without preventing default when pointer capture fails", () => {
    const setDragging = vi.fn(async (_dragging: boolean) => undefined);
    const onCapturedClick = vi.fn();
    const { handlers } = createWindowDragPress(setDragging, { onCapturedClick });
    const preventDefault = vi.fn();

    handlers.onPointerDown({
      pointerId: 9,
      clientX: 0,
      clientY: 0,
      button: 0,
      isPrimary: true,
      currentTarget: {
        setPointerCapture: () => {
          throw new Error("No active pointer");
        },
      },
      preventDefault,
    });
    handlers.onPointerMove({ pointerId: 9, clientX: 40, clientY: 0 });
    handlers.onPointerUp({ pointerId: 9, clientX: 40, clientY: 0 });
    const click = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
    handlers.onClickCapture(click);

    expect(preventDefault).not.toHaveBeenCalled();
    expect(setDragging).not.toHaveBeenCalled();
    expect(onCapturedClick).not.toHaveBeenCalled();
    expect(click.stopPropagation).not.toHaveBeenCalled();
  });
});
