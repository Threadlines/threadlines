import "../index.css";

import { EnvironmentId, type ServerStall } from "@threadlines/contracts";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { receiveServerStall, useComputerStallsStore } from "../environments/stalls/computerStalls";
import { resetTestPage } from "../lib/testPage.browser-harness";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { ComputerStallNotices } from "./ComputerStallNotices";
import { ToastProvider } from "./ui/toast";

const computer = EnvironmentId.make("environment-work-desktop");
const stall = (id: string, durationMs: number): ServerStall => ({
  id,
  durationMs,
  agoMs: 0,
  cause: "unknown",
});

/** The titles of the notices on screen, without the ones already fading out. */
const noticeTitles = () =>
  Array.from(document.querySelectorAll("[data-slot='toast-title']"))
    .filter((title) => title.closest("[data-ending-style]") === null)
    .map((title) => title.textContent);

beforeEach(() => {
  sessionStorage.clear();
  useComputerStallsStore.setState({ byEnvironmentId: {} });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await resetTestPage();
});

it("keeps one notice per computer, and closes it unread once the freeze is old", async () => {
  // The user is in another app, so the notice's own countdown stands still.
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <ToastProvider>
          <ComputerStallNotices />
        </ToastProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await render(
    <AppAtomRegistryProvider>
      <RouterProvider router={router} />
    </AppAtomRegistryProvider>,
  );

  receiveServerStall(computer, stall("run-1", 5_000));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(noticeTitles()).toEqual([
    expect.stringMatching(/^Threadlines on A computer stopped answering for 5s at \d/),
  ]);

  receiveServerStall(computer, stall("run-2", 8_000));
  await vi.advanceTimersByTimeAsync(9 * 60_000);
  // The first freeze is old by now. The second one isn't.
  expect(noticeTitles()).toEqual([expect.stringContaining("stopped answering for 8s at ")]);

  await vi.advanceTimersByTimeAsync(61_000);
  expect(noticeTitles()).toEqual([]);
});
