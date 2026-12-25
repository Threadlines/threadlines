import "../../index.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { page } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { resetTestPage } from "../../lib/testPage.browser-harness";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { AlertsSettingsPanel } from "./AlertsSettings";

// The Android app build (VITE_NATIVE_SHELL=android), where the native section stands in.
vi.mock("../../native/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../native/platform")>()),
  IS_NATIVE_SHELL: true,
}));

vi.mock("../../native/nativeComponents", () => ({
  NativeAlertsRuntimeSlot: () => null,
  NativeAlertsSettingsSlot: () => <section data-testid="native-alerts-settings" />,
  NativePairingActionsSlot: () => null,
}));

function renderAlertsPage(children: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={queryClient}>
        <AppAtomRegistryProvider>{children}</AppAtomRegistryProvider>
      </QueryClientProvider>
    ),
  });
  const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/" });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(<RouterProvider router={router} />);
}

describe("AlertsSettingsPanel in the Android app", () => {
  afterEach(async () => {
    await resetTestPage();
  });

  it("draws the app's own alerts in place of the browser's push alerts", async () => {
    const screen = await renderAlertsPage(<AlertsSettingsPanel surface="phone" />);
    try {
      await expect.element(page.getByRole("heading", { name: "Alerts", level: 1 })).toBeVisible();
      await expect.element(page.getByTestId("native-alerts-settings")).toBeInTheDocument();
      // The browser's section, and its Play a sound row, stay out of the app.
      await expect
        .element(page.getByRole("heading", { name: "On this device", exact: true }))
        .not.toBeInTheDocument();
      expect(document.querySelector('[data-place="general.alerts"]')).toBeNull();
    } finally {
      await screen.unmount();
    }
  });
});
