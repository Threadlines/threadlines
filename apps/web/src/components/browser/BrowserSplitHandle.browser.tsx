import "../../index.css";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import { BrowserSplitHandle } from "./BrowserSplitHandle";

async function mountHandle() {
  const onChange = vi.fn<(fraction: number) => void>();
  const onClick = vi.fn();
  const screen = await render(
    <div style={{ display: "flex", width: 400, height: 200 }}>
      <div style={{ width: 200 }} />
      <BrowserSplitHandle chatFraction={0.5} onChange={onChange} />
      <button type="button" style={{ marginLeft: 50 }} onClick={onClick}>
        Elsewhere
      </button>
    </div>,
  );
  const centre = (element: Element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  };
  const handle = screen.getByRole("separator").element();
  return {
    screen,
    onChange,
    onClick,
    handle,
    grip: centre(handle),
    target: centre(screen.getByRole("button").element()),
  };
}

type Point = { x: number; y: number };

type MouseType = "mouseMoved" | "mousePressed" | "mouseReleased";

const mouse = (type: MouseType, point: Point, button: "left" | "right" | "none", buttons: number) =>
  cdp().send("Input.dispatchMouseEvent", { ...point, type, button, buttons, clickCount: 1 });

/** The drag's cover over the window goes in the next render, which a click sent at once can beat. */
const dragCoverGone = () =>
  expect.poll(() => document.querySelector(".fixed.inset-0.cursor-col-resize")).toBeNull();

async function click(point: Point) {
  await mouse("mouseMoved", point, "none", 0);
  await mouse("mousePressed", point, "left", 1);
  await mouse("mouseReleased", point, "left", 0);
}

describe("BrowserSplitHandle", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("ends the drag when the release is missed, so clicks work again", async () => {
    const { screen, onClick, grip, target } = await mountHandle();
    await mouse("mouseMoved", grip, "none", 0);
    await mouse("mousePressed", grip, "left", 1);
    // The next thing the page hears is a move with the button already up.
    await mouse("mouseMoved", target, "none", 0);
    await dragCoverGone();
    await click(target);
    await expect.poll(() => onClick.mock.calls.length).toBe(1);
    await screen.unmount();
  });

  it("ends the drag on a move with no button held, even with capture kept", async () => {
    const { screen, onClick, handle, grip, target } = await mountHandle();
    await mouse("mouseMoved", grip, "none", 0);
    await mouse("mousePressed", grip, "left", 1);
    // Chromium drops capture itself here; this stands in for an engine that does not.
    handle.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, pointerId: 1, buttons: 0 }),
    );
    await dragCoverGone();
    await click(target);
    await expect.poll(() => onClick.mock.calls.length).toBe(1);
    await screen.unmount();
  });

  it("does not start a drag from the right button", async () => {
    const { screen, onClick, grip, target } = await mountHandle();
    await mouse("mouseMoved", grip, "none", 0);
    // Its release goes to the context menu, not to the page.
    await mouse("mousePressed", grip, "right", 2);
    await click(target);
    await expect.poll(() => onClick.mock.calls.length).toBe(1);
    await screen.unmount();
  });

  it("still drags by touch", async () => {
    const { screen, onChange, onClick, grip, target } = await mountHandle();
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", touchPoints: Point[]) =>
      cdp().send("Input.dispatchTouchEvent", { type, touchPoints });
    await touch("touchStart", [grip]);
    await touch("touchMove", [{ x: grip.x + 40, y: grip.y }]);
    await touch("touchMove", [{ x: grip.x + 80, y: grip.y }]);
    await touch("touchEnd", []);
    await expect.poll(() => onChange.mock.lastCall?.[0]).toBeGreaterThan(0.65);
    await dragCoverGone();
    await click(target);
    await expect.poll(() => onClick.mock.calls.length).toBe(1);
    await screen.unmount();
  });
});
