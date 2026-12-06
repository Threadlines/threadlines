import { scopeThreadRef, scopedThreadKey } from "@threadlines/client-runtime";
import { EnvironmentId, type PreviewRemoteCommandInput, ThreadId } from "@threadlines/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

const mockPreviewRemoteRef = {
  current: null as {
    status: (input: { threadId: ThreadId }) => Promise<{ connected: boolean }>;
    command: (input: PreviewRemoteCommandInput) => Promise<unknown>;
  } | null,
};

vi.mock("../../environmentApi", () => ({
  readEnvironmentApi: () =>
    mockPreviewRemoteRef.current === null
      ? undefined
      : { previewRemote: mockPreviewRemoteRef.current },
}));

import { BrowserRemoteView } from "./BrowserRemoteView";

const ENVIRONMENT = EnvironmentId.make("env-remote");
const THREAD = scopeThreadRef(ENVIRONMENT, ThreadId.make("thread-remote"));
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe("BrowserRemoteView", () => {
  afterEach(() => {
    mockPreviewRemoteRef.current = null;
    vi.restoreAllMocks();
  });

  it("shows a disconnected notice when no desktop browser host is available", async () => {
    mockPreviewRemoteRef.current = {
      status: vi.fn(async () => ({ connected: false })),
      command: vi.fn(),
    };

    const screen = await render(
      <BrowserRemoteView
        threadRef={THREAD}
        flexGrow={1}
        expanded={false}
        onToggleExpanded={() => {}}
        onClose={() => {}}
      />,
    );
    try {
      await vi.waitFor(() =>
        expect(
          document.querySelector('[data-testid="browser-remote-disconnected"]'),
        ).not.toBeNull(),
      );
    } finally {
      screen.unmount();
    }
  });

  it("renders live tabs and viewport, maps taps to page clicks, opens diagnostics, and attaches screenshots", async () => {
    const commands: PreviewRemoteCommandInput[] = [];
    const onScreenshot = vi.fn(() => true);

    mockPreviewRemoteRef.current = {
      status: vi.fn(async () => ({ connected: true })),
      command: vi.fn(async (input: PreviewRemoteCommandInput) => {
        commands.push(input);
        switch (input.command._tag) {
          case "tabs":
            return {
              tabs: [
                {
                  id: "tab-r1",
                  title: "Dashboard",
                  url: "http://localhost:3000/dashboard",
                  active: true,
                  agent: false,
                },
              ],
              panelOpen: true,
            };
          case "screenshot":
            return {
              data: TINY_PNG_BASE64,
              mimeType: "image/png",
              width: 800,
              height: 600,
            };
          case "console":
            return {
              tabId: "tab-r1",
              total: 1,
              entries: [{ level: "error", text: "Remote page error", at: "2026-12-06T14:00:00Z" }],
            };
          case "network":
            return {
              tabId: "tab-r1",
              capturingBodies: false,
              total: 1,
              requests: [
                {
                  requestId: "req-1",
                  method: "GET",
                  url: "http://localhost:3000/api/me",
                  resourceType: "Fetch",
                  status: 500,
                  statusText: "Internal Server Error",
                  mimeType: "application/json",
                  durationMs: 40,
                  encodedBytes: 120,
                  errorText: null,
                  at: "2026-12-06T14:00:00Z",
                  bodyAvailable: false,
                },
              ],
            };
          default:
            return { ok: true };
        }
      }),
    };

    const screen = await render(
      <BrowserRemoteView
        threadRef={THREAD}
        flexGrow={1}
        expanded={false}
        onToggleExpanded={() => {}}
        onClose={() => {}}
        onScreenshot={onScreenshot}
      />,
    );
    try {
      const img = await vi.waitFor(() => {
        const el = document.querySelector<HTMLImageElement>(
          '[data-testid="browser-remote-viewport-image"]',
        );
        expect(el).not.toBeNull();
        return el!;
      });

      // Pause polling so command assertions stay deterministic.
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-remote-live-toggle"]')!
        .click();

      // Attach screenshot straight to composer.
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-remote-screenshot"]')!
        .click();
      expect(onScreenshot).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "localhost-3000.png",
          dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`,
        }),
        scopedThreadKey(THREAD),
      );

      // Tap viewport image and verify coordinate-mapped click command.
      vi.spyOn(img, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 50, 400, 300));
      img.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 300, clientY: 200 }));
      await vi.waitFor(() =>
        expect(commands).toContainEqual({
          threadId: THREAD.threadId,
          command: { _tag: "click", tabId: "tab-r1", x: 400, y: 300 },
        }),
      );

      // Open diagnostics drawer and check remote console error.
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-remote-diagnostics-toggle"]')!
        .click();
      await vi.waitFor(() =>
        expect(
          document.querySelector('[data-testid="browser-remote-diagnostics"]')?.textContent,
        ).toContain("Remote page error"),
      );
    } finally {
      screen.unmount();
    }
  });

  it("clears stale screenshots on tab switch and selects newly opened remote tabs", async () => {
    let tabList = [
      {
        id: "tab-a",
        title: "Tab A",
        url: "http://localhost:3000/a",
        active: true,
        agent: false,
      },
      {
        id: "tab-b",
        title: "Tab B",
        url: "http://localhost:3000/b",
        active: false,
        agent: false,
      },
    ];
    const tabBGate: { release: (() => void) | null } = { release: null };

    mockPreviewRemoteRef.current = {
      status: vi.fn(async () => ({ connected: true })),
      command: vi.fn(async (input: PreviewRemoteCommandInput) => {
        switch (input.command._tag) {
          case "tabs":
            return { tabs: tabList, panelOpen: true };
          case "openTab":
            tabList = [
              ...tabList.map((t) => ({ ...t, active: false })),
              { id: "tab-c", title: "", url: "", active: true, agent: false },
            ];
            return { tabId: "tab-c" };
          case "screenshot":
            if (input.command.tabId === "tab-b") {
              await new Promise<void>((resolve) => {
                tabBGate.release = resolve;
              });
            }
            return {
              data: TINY_PNG_BASE64,
              mimeType: "image/png",
              width: 800,
              height: 600,
            };
          default:
            return { ok: true };
        }
      }),
    };

    const screen = await render(
      <BrowserRemoteView
        threadRef={THREAD}
        flexGrow={1}
        expanded={false}
        onToggleExpanded={() => {}}
        onClose={() => {}}
      />,
    );
    try {
      await vi.waitFor(() =>
        expect(
          document.querySelector('[data-testid="browser-remote-viewport-image"]'),
        ).not.toBeNull(),
      );
      // Pause auto-refresh, then switch to Tab B whose screenshot is still loading.
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-remote-live-toggle"]')!
        .click();
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-remote-tab-tab-b"] button')!
        .click();
      // Tab A's screenshot must disappear immediately so Tab B cannot be clicked with Tab A's pixels.
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="browser-remote-viewport-image"]')).toBeNull(),
      );
      tabBGate.release?.();
      await vi.waitFor(() =>
        expect(
          document.querySelector('[data-testid="browser-remote-viewport-image"]'),
        ).not.toBeNull(),
      );

      // Opening a new tab switches selection to the new active tab.
      document.querySelector<HTMLButtonElement>('[data-testid="browser-remote-new-tab"]')!.click();
      await vi.waitFor(() =>
        expect(
          document.querySelector('[data-testid="browser-remote-tab-tab-c"]')?.className,
        ).toContain("bg-background"),
      );
    } finally {
      screen.unmount();
    }
  });
});
