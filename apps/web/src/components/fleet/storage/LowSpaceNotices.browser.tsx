import "../../../index.css";

import { EnvironmentId, type StorageLowSpace } from "@threadlines/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import {
  resetPrimaryEnvironmentDescriptorForTests,
  writePrimaryEnvironmentDescriptor,
} from "../../../environments/primary";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../../../rpc/atomRegistry";
import { ToastProvider } from "../../ui/toast";
import { LowSpaceNotices, receiveLowSpace } from "./LowSpaceNotices";
import { forgetComputerStorage, useStorageStore } from "./storageStore";
import { testSnapshot } from "./storageTestFixtures";
import { __setStorageClientForTests, type StorageClient } from "./useComputerStorage";

const HOME_PC = EnvironmentId.make("environment-low-space");
const markLowSpaceSeen = vi.fn<StorageClient["markLowSpaceSeen"]>(() => Promise.resolve());

const low = (id: string, name: string, gigabytes: number): StorageLowSpace => ({
  id,
  level: gigabytes < 5 ? "full" : "low",
  drive: { id: name, name, totalBytes: 2e12, freeBytes: gigabytes * 1e9, main: name === "C:" },
});

async function mount() {
  const rootRoute = createRootRoute({
    component: () => (
      <AppAtomRegistryProvider>
        <ToastProvider>
          <LowSpaceNotices />
        </ToastProvider>
      </AppAtomRegistryProvider>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({ getParentRoute: () => rootRoute, path: "/" }),
      createRoute({ getParentRoute: () => rootRoute, path: "/fleet/$environmentId/storage" }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await render(<RouterProvider router={router} />);
  // The router draws its first route a moment after render returns.
  await new Promise((resolve) => setTimeout(resolve, 50));
  return router;
}

describe("LowSpaceNotices", () => {
  beforeEach(() => {
    localStorage.clear();
    markLowSpaceSeen.mockClear();
    __setStorageClientForTests(HOME_PC, { markLowSpaceSeen } as unknown as StorageClient);
    writePrimaryEnvironmentDescriptor({
      environmentId: HOME_PC,
      label: "Home PC",
      platform: { os: "windows", arch: "x64" },
      serverVersion: "0.8.0",
      capabilities: { repositoryIdentity: true, lowSpaceWarnings: true },
    });
  });

  afterEach(() => {
    receiveLowSpace(HOME_PC, []);
    forgetComputerStorage(HOME_PC);
    __setStorageClientForTests(HOME_PC, null);
    resetAppAtomRegistryForTests();
    resetPrimaryEnvironmentDescriptorForTests();
  });

  it("stays while the space changes, goes when there is room, and closing it says so", async () => {
    await mount();
    receiveLowSpace(HOME_PC, [low("warning-1", "C:", 18)]);
    await expect.element(page.getByText("Home PC is low on space")).toBeVisible();
    receiveLowSpace(HOME_PC, [low("warning-1", "C:", 12)]);
    await expect.element(page.getByText("12 GB free on C:.")).toBeVisible();
    receiveLowSpace(HOME_PC, []);
    await expect.element(page.getByText("Home PC is low on space")).not.toBeInTheDocument();
    expect(markLowSpaceSeen).not.toHaveBeenCalled();

    receiveLowSpace(HOME_PC, [low("warning-2", "C:", 18), low("warning-3", "D:", 1.8)]);
    await expect.element(page.getByText("Home PC is almost out of space")).toBeVisible();
    await expect.element(page.getByText(/^1\.8 GB free on D:, 18 GB free on C:\./u)).toBeVisible();
    await page.getByRole("button", { name: "Dismiss notification" }).click();
    expect(markLowSpaceSeen).toHaveBeenCalledExactlyOnceWith({ ids: ["warning-2", "warning-3"] });
  });

  it("Review opens the Storage page and counts as seen", async () => {
    const router = await mount();
    receiveLowSpace(HOME_PC, [low("warning-1", "C:", 18)]);
    await page.getByRole("button", { name: "Review" }).click();
    await expect.element(page.getByText("Home PC is low on space")).not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`/fleet/${HOME_PC}/storage`);
    expect(markLowSpaceSeen).toHaveBeenCalledWith({ ids: ["warning-1"] });
  });

  it("an open Storage page with an older reading doesn't hide a new warning", async () => {
    const router = await mount();
    const warning = low("warning-1", "C:", 18);
    await router.navigate({ to: `/fleet/${HOME_PC}/storage` });
    const { put } = useStorageStore.getState();
    put(HOME_PC, testSnapshot({ report: null }));
    receiveLowSpace(HOME_PC, [warning]);
    await expect.element(page.getByText("Home PC is low on space")).toBeVisible();
    expect(markLowSpaceSeen).not.toHaveBeenCalled();

    // Once the page shows it too, the notice has nothing to add.
    put(
      HOME_PC,
      testSnapshot({
        report: null,
        space: { drives: [{ ...warning.drive, low: "low" }], readAt: new Date().toISOString() },
      }),
    );
    await expect.element(page.getByText("Home PC is low on space")).not.toBeInTheDocument();
    expect(markLowSpaceSeen).toHaveBeenCalledExactlyOnceWith({ ids: ["warning-1"] });
  });
});
