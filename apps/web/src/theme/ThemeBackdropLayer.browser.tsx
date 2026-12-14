import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { useStore } from "../store";
import { selectBackdropActivitySummary, useBackdropIdle } from "./ThemeBackdropLayer";

function IdleHarness({
  initialFocused,
  onSetFocused,
}: {
  readonly initialFocused: boolean;
  readonly onSetFocused: (setFocused: (next: boolean) => void) => void;
}) {
  const [focused, setFocused] = useState(initialFocused);
  onSetFocused(setFocused);
  const idle = useBackdropIdle(focused);
  return <span data-testid="idle">{idle ? "idle" : "active"}</span>;
}

describe("ThemeBackdropLayer", () => {
  afterEach(() => {
    vi.useRealTimers();
    delete (window as { desktopBridge?: unknown }).desktopBridge;
  });

  it("memoizes backdrop activity summary by sidebar thread list identity", () => {
    const state = useStore.getState();
    const first = selectBackdropActivitySummary(state);
    const second = selectBackdropActivitySummary(state);
    expect(second).toBe(first);
  });

  it("pauses after 30 s unfocused and resumes immediately on focus", async () => {
    vi.useFakeTimers();
    let setFocused: ((next: boolean) => void) | null = null;
    const screen = await render(
      <IdleHarness
        initialFocused={false}
        onSetFocused={(fn) => {
          setFocused = fn;
        }}
      />,
    );
    try {
      await expect.element(screen.getByTestId("idle")).toHaveTextContent("active");
      vi.advanceTimersByTime(29_000);
      await expect.element(screen.getByTestId("idle")).toHaveTextContent("active");

      vi.advanceTimersByTime(2_000);
      await expect.element(screen.getByTestId("idle")).toHaveTextContent("idle");

      setFocused!(true);
      await expect.element(screen.getByTestId("idle")).toHaveTextContent("active");
    } finally {
      await screen.unmount();
    }
  });

  it("pauses a focused window after 2 min without input, wakes on pointermove, and honors desktop webview idle", async () => {
    vi.useFakeTimers();
    let systemIdleMs = 10_000;
    (window as { desktopBridge?: unknown }).desktopBridge = {
      isWindowFocused: () => true,
      getSystemIdleMs: async () => systemIdleMs,
    };

    const screen = await render(<IdleHarness initialFocused={true} onSetFocused={() => {}} />);
    try {
      await expect.element(screen.getByTestId("idle")).toHaveTextContent("active");

      // While desktop system idle stays below 2 min (e.g. typing in a <webview> browser panel),
      // the backdrop stays active even past 2 minutes without host-document events.
      await vi.advanceTimersByTimeAsync(150_000);
      await expect.element(screen.getByTestId("idle")).toHaveTextContent("active");

      // Once system idle also passes 2 min, the backdrop pauses regardless of any running agents.
      systemIdleMs = 180_000;
      await vi.advanceTimersByTimeAsync(150_000);
      await expect.element(screen.getByTestId("idle")).toHaveTextContent("idle");

      // Resuming input inside a desktop <webview> (low system idle, zero host-document events)
      // wakes the paused backdrop on the next idle check without waiting for the 5-minute threshold.
      systemIdleMs = 1_000;
      await vi.advanceTimersByTimeAsync(15_000);
      await expect.element(screen.getByTestId("idle")).toHaveTextContent("active");

      // Pause again and verify a host-document pointermove wakes immediately.
      systemIdleMs = 180_000;
      await vi.advanceTimersByTimeAsync(150_000);
      await expect.element(screen.getByTestId("idle")).toHaveTextContent("idle");

      document.dispatchEvent(new Event("pointermove", { bubbles: true }));
      await expect.element(screen.getByTestId("idle")).toHaveTextContent("active");
    } finally {
      await screen.unmount();
    }
  });

  it("recovers immediately on a quick blur and refocus round trip after focused idle", async () => {
    vi.useFakeTimers();
    let setFocused: ((next: boolean) => void) | null = null;
    const screen = await render(
      <IdleHarness
        initialFocused={true}
        onSetFocused={(fn) => {
          setFocused = fn;
        }}
      />,
    );
    try {
      await expect.element(screen.getByTestId("idle")).toHaveTextContent("active");

      // Let the focused window go idle after 2 minutes.
      await vi.advanceTimersByTimeAsync(135_000);
      await expect.element(screen.getByTestId("idle")).toHaveTextContent("idle");

      // Blurring an already-idle window keeps it paused, and refocusing within 30 s
      // wakes immediately without needing host pointer/keyboard input.
      setFocused!(false);
      await expect.element(screen.getByTestId("idle")).toHaveTextContent("idle");
      await vi.advanceTimersByTimeAsync(5_000);
      await expect.element(screen.getByTestId("idle")).toHaveTextContent("idle");

      setFocused!(true);
      await expect.element(screen.getByTestId("idle")).toHaveTextContent("active");
    } finally {
      await screen.unmount();
    }
  });
});
