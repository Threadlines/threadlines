import "../index.css";

import type { EnvironmentId } from "@threadlines/contracts";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { page } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
  type SavedEnvironmentRecord,
} from "../environments/runtime";
import { resetTestPage } from "../lib/testPage.browser-harness";
import { useStore } from "../store";
import { SavedEnvironmentConnectionOverlay } from "./SavedEnvironmentConnectionOverlay";

const LAPTOP = "environment-laptop" as EnvironmentId;
const DESKTOP = "environment-desktop" as EnvironmentId;

const record = (
  environmentId: EnvironmentId,
  label: string,
  disconnectedByUser: boolean,
): SavedEnvironmentRecord => ({
  environmentId,
  label,
  httpBaseUrl: "http://127.0.0.1:9/",
  wsBaseUrl: "ws://127.0.0.1:9/",
  createdAt: "2026-12-01T00:00:00.000Z",
  lastConnectedAt: null,
  ...(disconnectedByUser ? { disconnectedByUser: true } : {}),
});

function renderOverlay() {
  const rootRoute = createRootRoute({ component: SavedEnvironmentConnectionOverlay });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({ getParentRoute: () => rootRoute, path: "/" }),
      createRoute({ getParentRoute: () => rootRoute, path: "/$environmentId/$threadId" }),
    ]),
    history: createMemoryHistory({ initialEntries: [`/${LAPTOP}/thread-1`] }),
  });
  render(<RouterProvider router={router} />);
  return router;
}

describe("SavedEnvironmentConnectionOverlay", () => {
  afterEach(async () => {
    await resetTestPage();
    useSavedEnvironmentRegistryStore.setState({ byId: {} });
    useSavedEnvironmentRuntimeStore.setState({ byId: {} });
    useStore.setState({ activeEnvironmentId: null });
  });

  it("offers the computers the user disconnected while the one on screen is offline", async () => {
    await page.viewport(390, 844);
    useSavedEnvironmentRegistryStore.setState({
      byId: {
        [LAPTOP]: record(LAPTOP, "Laptop", false),
        [DESKTOP]: record(DESKTOP, "Desktop", true),
      },
    });
    useStore.setState({ activeEnvironmentId: LAPTOP });
    const router = renderOverlay();

    await page.getByRole("button", { name: "Connect Desktop" }).click();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(useStore.getState().activeEnvironmentId).toBe(DESKTOP);
    expect(
      useSavedEnvironmentRegistryStore.getState().byId[DESKTOP]?.disconnectedByUser,
    ).toBeUndefined();
    await expect
      .element(page.getByRole("button", { name: "Connect Desktop" }))
      .not.toBeInTheDocument();
  });
});
