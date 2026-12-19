import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { RelativeTimeLabel } from "./RelativeTimeLabel";
import { ThreadElapsedLabel } from "./sidebar/InboxRows";

const START = Date.parse("2026-05-25T12:00:00.000Z");
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe("time labels on the shared clock", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: START, toFake: ["setTimeout", "clearTimeout", "setInterval", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ticks a list of labels mounted at different moments on one timer per interval", async () => {
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    const intervals = vi.spyOn(globalThis, "setInterval");
    const clockTimers = () =>
      timeouts.mock.calls.filter(([, ms]) => typeof ms === "number" && ms >= 500).length;
    const starts = Array.from({ length: 40 }, (_, index) => ago(index * 1_000));
    const list = (count: number) => (
      <ul>
        {starts.slice(0, count).map((at) => (
          <li key={at}>
            <span data-elapsed="">
              <ThreadElapsedLabel startedAt={at} />
            </span>
            <span data-age="">
              <RelativeTimeLabel at={at} compact />
            </span>
          </li>
        ))}
      </ul>
    );
    const read = (kind: string) =>
      [...document.querySelectorAll(`[data-${kind}]`)].map((node) => node.textContent);

    const screen = await render(list(20));
    try {
      vi.advanceTimersByTime(400);
      // Rows that mount between ticks join the clocks already running.
      await screen.rerender(list(40));
      expect(clockTimers()).toBe(2);
      expect(intervals).not.toHaveBeenCalled();
      expect(read("elapsed").slice(0, 3)).toEqual(["0s", "1s", "2s"]);

      // Every label changes in the same pass.
      const mutated: number[] = [];
      const observer = new MutationObserver((records) => mutated.push(records.length));
      observer.observe(screen.container, { characterData: true, childList: true, subtree: true });
      timeouts.mockClear();
      vi.advanceTimersByTime(600);
      await vi.waitFor(() => expect(read("elapsed")[39]).toBe("40s"), { interval: 1 });
      expect(read("elapsed").slice(0, 3)).toEqual(["1s", "2s", "3s"]);
      expect(mutated).toEqual([40]);
      expect(clockTimers()).toBe(1);
      observer.disconnect();
    } finally {
      await screen.unmount();
    }
    // Nobody reads the clocks now: nothing is left running.
    timeouts.mockClear();
    vi.advanceTimersByTime(180_000);
    expect(clockTimers()).toBe(0);
  });

  it("is right the moment it mounts, however old the shared clock's last tick is", async () => {
    const first = await render(<RelativeTimeLabel at={ago(0)} />);
    vi.advanceTimersByTime(59_000);
    // 5m 30s old now, but 4m 31s at the clock's last tick.
    const second = await render(<RelativeTimeLabel at={ago(330_000)} />);
    try {
      expect(second.container.textContent).toBe("5m ago");
    } finally {
      await second.unmount();
      await first.unmount();
    }
  });
});
