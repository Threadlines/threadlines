import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { useStore } from "../store";
import { resolveThemeTokens } from "@threadlines/shared/themeTokens";
import { glassFloors } from "./glass";
import {
  selectBackdropActivitySummary,
  useBackdropAttentionState,
  useBackdropConditions,
  useBackdropIdle,
  useBackdropLayout,
} from "./ThemeBackdropLayer";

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

function AttentionHarness({
  initialFocused,
  onSetFocused,
}: {
  readonly initialFocused: boolean;
  readonly onSetFocused: (setFocused: (next: boolean) => void) => void;
}) {
  const [focused, setFocused] = useState(initialFocused);
  onSetFocused(setFocused);
  const attention = useBackdropAttentionState(focused);
  return (
    <span data-testid="attention">
      {attention.idle ? "idle" : attention.hold ? "hold" : "active"}
    </span>
  );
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

  it("holds unfocused backdrops after 1.5 s, pauses at 30 s, and resets cleanly on refocus", async () => {
    vi.useFakeTimers();
    let setFocused: ((next: boolean) => void) | null = null;
    const screen = await render(
      <AttentionHarness
        initialFocused={true}
        onSetFocused={(fn) => {
          setFocused = fn;
        }}
      />,
    );
    try {
      await expect.element(screen.getByTestId("attention")).toHaveTextContent("active");

      // Blur starts the 1.5 s grace window: still active at 1499 ms, held at 1500 ms.
      setFocused!(false);
      await vi.advanceTimersByTimeAsync(1_499);
      await expect.element(screen.getByTestId("attention")).toHaveTextContent("active");
      await vi.advanceTimersByTimeAsync(1);
      await expect.element(screen.getByTestId("attention")).toHaveTextContent("hold");

      // Refocusing during hold resumes immediately and cancels pending timers.
      setFocused!(true);
      await expect.element(screen.getByTestId("attention")).toHaveTextContent("active");

      // A rapid blur -> focus -> blur sequence measures the 1.5 s hold from the second blur.
      setFocused!(false);
      await vi.advanceTimersByTimeAsync(1_000);
      setFocused!(true);
      await vi.advanceTimersByTimeAsync(200);
      setFocused!(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect.element(screen.getByTestId("attention")).toHaveTextContent("active");
      await vi.advanceTimersByTimeAsync(500);
      await expect.element(screen.getByTestId("attention")).toHaveTextContent("hold");

      // Remains held until 30 s from the second blur, then transitions to full idle.
      await vi.advanceTimersByTimeAsync(28_499);
      await expect.element(screen.getByTestId("attention")).toHaveTextContent("hold");
      await vi.advanceTimersByTimeAsync(1);
      await expect.element(screen.getByTestId("attention")).toHaveTextContent("idle");
    } finally {
      await screen.unmount();
    }
  });

  it("keeps an already focused-idle window paused instead of regressing to hold on blur", async () => {
    vi.useFakeTimers();
    let setFocused: ((next: boolean) => void) | null = null;
    const screen = await render(
      <AttentionHarness
        initialFocused={true}
        onSetFocused={(fn) => {
          setFocused = fn;
        }}
      />,
    );
    try {
      await vi.advanceTimersByTimeAsync(135_000);
      await expect.element(screen.getByTestId("attention")).toHaveTextContent("idle");

      setFocused!(false);
      await expect.element(screen.getByTestId("attention")).toHaveTextContent("idle");
      await vi.advanceTimersByTimeAsync(2_000);
      await expect.element(screen.getByTestId("attention")).toHaveTextContent("idle");

      setFocused!(true);
      await expect.element(screen.getByTestId("attention")).toHaveTextContent("active");
    } finally {
      await screen.unmount();
    }
  });
});

const TOKENS = resolveThemeTokens({
  base: "dark",
  colors: {
    background: "#0a1029",
    foreground: "#e7ecff",
    mutedForeground: "#a3aed2",
    accent: "#2fd6b0",
    accentForeground: "#03231c",
  },
});
const GLASS = { frame: 0.3, list: 0.4, column: 0.6, composer: 0.5, blur: 18 };
const FLOORS = {
  solid: glassFloors(GLASS, 0),
  nearlySolid: glassFloors(GLASS, 1),
};

/** The layer's layout and conditions, over a page standing in for the app's. */
function LayoutHarness({ glass }: { readonly glass: keyof typeof FLOORS }) {
  const layout = useBackdropLayout(TOKENS, FLOORS[glass]);
  const conditions = useBackdropConditions({
    motionSetting: "live",
    tooHeavy: false,
    slowdown: 0,
    artShown: layout.artShown,
    artCovered: layout.artCovered,
    phone: false,
  });
  const list = layout.zones.find((zone) => zone.id === "list");
  return (
    <output
      data-testid="layout"
      data-visible={conditions.visible}
      data-hold={conditions.hold === true}
      data-list-width={list?.rect.w}
      data-zones={layout.zones.map((zone) => zone.id).join(" ")}
    />
  );
}

const PAGE = `
  <div data-slot="app-panel" style="position:fixed;inset:0">
    <div data-slot="sidebar">
      <div data-slot="sidebar-inner" style="position:absolute;left:0;top:0;bottom:0;width:200px">
        <div data-row><span data-clock>1s</span></div>
      </div>
    </div>
    <div data-chat-view style="position:absolute;left:200px;top:0;right:0;bottom:0">
      <div data-chat-column style="height:100%">
        <div data-timeline-root style="height:100%;margin:0 auto"><p style="margin:0">Hello</p></div>
      </div>
    </div>
  </div>`;

describe("the backdrop's layout", () => {
  const mountPage = () => {
    const page = document.createElement("div");
    page.innerHTML = PAGE;
    document.body.append(page);
    const find = (selector: string) => page.querySelector<HTMLElement>(selector)!;
    return { page, find };
  };
  const layout = () => document.querySelector<HTMLElement>('[data-testid="layout"]')!.dataset;

  it("holds the art while Solid glass hides all of it, and lets it go the moment any shows", async () => {
    const { page, find } = mountPage();
    const screen = await render(<LayoutHarness glass="solid" />);
    try {
      // The messages fill the column: opaque glass from edge to edge.
      await vi.waitFor(() => expect(layout()).toMatchObject({ hold: "true", visible: "true" }));
      // The slider leaves Solid.
      await screen.rerender(<LayoutHarness glass="nearlySolid" />);
      await vi.waitFor(() => expect(layout().hold).toBe("false"));
      await screen.rerender(<LayoutHarness glass="solid" />);
      await vi.waitFor(() => expect(layout().hold).toBe("true"));
      // Still Solid, in a window wide enough to show art beside the messages.
      find("[data-timeline-root]").style.width = "40%";
      await vi.waitFor(() => expect(layout().hold).toBe("false"));
    } finally {
      await screen.unmount();
      page.remove();
    }
  });

  const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const waitForQuiet = async (
    measured: ReturnType<typeof vi.spyOn>,
    { minCalls = 0, quietMs = 500, timeoutMs = 5_000 } = {},
  ) => {
    const deadline = performance.now() + timeoutMs;
    let lastCount = measured.mock.calls.length;
    let quietSince = performance.now();
    while (performance.now() < deadline) {
      await sleep(50);
      await nextFrame();
      const count = measured.mock.calls.length;
      if (count !== lastCount) {
        lastCount = count;
        quietSince = performance.now();
      } else if (count >= minCalls && performance.now() - quietSince >= quietMs) {
        return;
      }
    }
    throw new Error(
      `Backdrop layout did not settle within ${timeoutMs}ms (calls=${measured.mock.calls.length})`,
    );
  };

  it("doesn't measure for what changes inside the thread list, and does when glass can move", async () => {
    const { page, find } = mountPage();
    const inner = find('[data-slot="sidebar-inner"]');
    const measured = vi.spyOn(inner, "getBoundingClientRect");
    const screen = await render(<LayoutHarness glass="solid" />);
    const expectMeasures = async (change: () => void, expected: boolean) => {
      measured.mockClear();
      change();
      if (expected) {
        await vi.waitFor(
          () =>
            expect([change.toString(), measured.mock.calls.length > 0]).toEqual([
              change.toString(),
              true,
            ]),
          { timeout: 2_000 },
        );
        await waitForQuiet(measured);
        return;
      }
      await sleep(450);
      await nextFrame();
      await nextFrame();
      expect([change.toString(), measured.mock.calls.length > 0]).toEqual([
        change.toString(),
        false,
      ]);
    };
    try {
      await waitForQuiet(measured, { minCalls: 2 });
      const clock = find("[data-clock]");
      await expectMeasures(() => (clock.firstChild!.nodeValue = "2s"), false);
      await expectMeasures(() => (clock.textContent = "3s"), false);
      await expectMeasures(() => find("[data-row]").after(document.createElement("div")), false);
      await expectMeasures(() => find("[data-row]").setAttribute("data-state", "open"), false);

      // The list itself: its state, its size, a glass surface inside it, and its removal.
      await expectMeasures(() => inner.setAttribute("data-state", "open"), true);
      await expectMeasures(() => (inner.style.width = "260px"), true);
      await vi.waitFor(() => expect(layout().listWidth).toBe("262"));
      const surface = document.createElement("div");
      surface.innerHTML = '<div data-glass-surface="menu"></div>';
      await expectMeasures(() => inner.append(surface), true);
      await expectMeasures(() => surface.remove(), true);
      await expectMeasures(() => find("[data-chat-column]").append("a notice"), true);
      inner.remove();
      await vi.waitFor(() => expect(layout().zones).not.toContain("list"));
    } finally {
      await screen.unmount();
      page.remove();
    }
  });

  it("follows a new thread's text as it changes in place, but not the list's beside it", async () => {
    const { page, find } = mountPage();
    find("[data-timeline-root]").outerHTML =
      '<div data-draft-stacked style="height:100%"><p>What next?</p></div>';
    const inner = find('[data-slot="sidebar-inner"]');
    const measured = vi.spyOn(inner, "getBoundingClientRect");
    const screen = await render(<LayoutHarness glass="solid" />);
    try {
      await waitForQuiet(measured, { minCalls: 2 });
      measured.mockClear();
      find("[data-clock]").firstChild!.nodeValue = "2s";
      await sleep(450);
      await nextFrame();
      await nextFrame();
      expect(measured).not.toHaveBeenCalled();
      find("[data-draft-stacked] p").firstChild!.nodeValue = "What next, then?";
      await vi.waitFor(() => expect(measured).toHaveBeenCalled(), { timeout: 2_000 });
    } finally {
      await screen.unmount();
      page.remove();
    }
  });
});
