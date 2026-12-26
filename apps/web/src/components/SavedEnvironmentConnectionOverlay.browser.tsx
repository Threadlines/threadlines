import "../index.css";

import type { EnvironmentId } from "@threadlines/contracts";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { generateStoredKeyPair } from "@threadlines/shared/relaySecure";
import { page } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import {
  writeBrowserSavedEnvironmentRegistry,
  writeBrowserSavedEnvironmentSecret,
} from "../clientPersistenceStorage";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
  type SavedEnvironmentRecord,
} from "../environments/runtime";
import { toPersistedSavedEnvironmentRecord } from "../environments/runtime/catalog";
import { resetTestPage } from "../lib/testPage.browser-harness";
import { localNetworkAccessKnown, useLocalNetworkAccessStore } from "../localNetworkAccess";
import { useStore } from "../store";
import { SavedEnvironmentConnectionOverlay } from "./SavedEnvironmentConnectionOverlay";

const LAPTOP = "environment-laptop" as EnvironmentId;
const DESKTOP = "environment-desktop" as EnvironmentId;
const PRIVATE_ROUTE = "ws://192.168.1.20:3773/relay/direct/device-1";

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
    useLocalNetworkAccessStore.setState({ access: null });
    writeBrowserSavedEnvironmentRegistry([]);
    vi.unstubAllGlobals();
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

  it("dials the private address only on the tap, and shows the attempt until the answer", async () => {
    await page.viewport(390, 844);
    const [host, deviceKey] = await Promise.all([generateStoredKeyPair(), generateStoredKeyPair()]);
    const laptop = {
      ...record(LAPTOP, "Laptop", false),
      relay: {
        version: 2 as const,
        relayOrigin: "https://relay.example.test",
        hostId: "host-1",
        deviceId: "device-1",
        hostPublicKey: host.publicKey,
        directRoutes: [PRIVATE_ROUTE, "ws://203.0.113.5:3773/relay/direct/device-1"],
      },
    };
    writeBrowserSavedEnvironmentRegistry([toPersistedSavedEnvironmentRecord(laptop)]);
    writeBrowserSavedEnvironmentSecret(
      LAPTOP,
      JSON.stringify({ v: 2, deviceSecret: "secret", deviceKey }),
    );
    vi.stubGlobal("fetch", async () =>
      Response.json({ hostOnline: true, revoked: false, limited: true, relayBusy: false }),
    );
    const dialed: Array<{ readonly url: string; readonly socket: EventTarget }> = [];
    vi.stubGlobal(
      "WebSocket",
      class extends EventTarget {
        readonly readyState = 0;
        constructor(url: string) {
          super();
          dialed.push({ url, socket: this });
        }
        close() {}
      },
    );
    useSavedEnvironmentRegistryStore.setState({ byId: { [LAPTOP]: laptop } });
    useStore.setState({ activeEnvironmentId: LAPTOP });
    renderOverlay();
    // This page is http, so the browser itself has no question to ask.
    await localNetworkAccessKnown();
    useLocalNetworkAccessStore.setState({ access: "prompt" });

    const connect = page.getByRole("button", { name: "Connect on this network" });
    await expect.element(connect).toBeEnabled();
    expect(dialed).toEqual([]);
    await connect.click();
    await vi.waitFor(() => expect(dialed.map(({ url }) => url)).toEqual([PRIVATE_ROUTE]));

    const connecting = page.getByRole("button", { name: "Connecting…" });
    await expect.element(connecting).toBeDisabled();
    // Closing the question leaves it unanswered, so the button comes back.
    dialed[0]!.socket.dispatchEvent(new CloseEvent("close", { code: 1006 }));
    await expect.element(connect).toBeEnabled();

    await connect.click();
    await expect.element(connecting).toBeDisabled();
    useLocalNetworkAccessStore.setState({ access: "granted" });
    await expect
      .element(page.getByText("whenever it's awake and on this network", { exact: false }))
      .toBeInTheDocument();
    await expect.element(connecting).not.toBeInTheDocument();
  });
});
