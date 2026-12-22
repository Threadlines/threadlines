import type { EnvironmentApi, EnvironmentId, MessageId } from "@threadlines/contracts";
import { page } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../../environmentApi";
import {
  removeSavedEnvironment,
  useSavedEnvironmentRuntimeStore,
} from "../../../environments/runtime";
import {
  createSnapshotForTargetUser,
  FLEET_REMOTE_ENVIRONMENT_ID as STUDIO,
  LOCAL_ENVIRONMENT_ID,
  mountChatView,
  PHONE_VIEWPORT,
  registerChatViewSuiteHooks,
  saveFleetComputers,
  waitForServerConfigToApply,
  waitForURL,
  WIDE_FOOTER_VIEWPORT,
  withPrimaryCapabilities,
} from "../../ChatView.browser-harness";
import { forgetComputerStorage } from "./storageStore";
import { testSnapshot } from "./storageTestFixtures";
import { __setStorageClientForTests, type StorageClient } from "./useComputerStorage";

vi.mock("../../../lib/gitStatusState", () => ({
  getGitStatusSnapshot: () => ({ data: null, error: null, cause: null, isPending: false }),
  GIT_STATUS_STALE_MESSAGE: "Source control status isn't updating.",
  useGitStatus: () => ({ data: null, error: null, cause: null, isPending: false }),
  useGitStatuses: () => new Map(),
  rebuildGitStatusSubscription: () => undefined,
  refreshGitStatus: () => Promise.resolve(null),
  refreshLocalGitStatus: () => Promise.resolve(null),
  resetGitStatusStateForTests: () => undefined,
}));

function fakeStorage(id: EnvironmentId) {
  const client = {
    readSpace: vi.fn(async () => testSnapshot().space),
    subscribe: vi.fn((_input: unknown, listener: (snapshot: unknown) => void) => {
      listener(testSnapshot());
      return () => undefined;
    }),
    scan: vi.fn(async () => undefined),
  };
  __setStorageClientForTests(id, client as unknown as StorageClient);
  return client;
}

/** The app with this computer and a connected Studio PC, both able to measure storage. */
async function mountFleet(viewport: typeof WIDE_FOOTER_VIEWPORT, initialPath: string) {
  const mounted = await mountChatView({
    viewport,
    initialPath,
    snapshot: createSnapshotForTargetUser({
      targetMessageId: "msg-user-storage" as MessageId,
      targetText: "storage",
    }),
    configureFixture: (fixture) => withPrimaryCapabilities(fixture, { storageReport: true }),
  });
  await waitForServerConfigToApply();
  await saveFleetComputers([
    { environmentId: STUDIO, label: "Studio PC", os: "windows", state: "connected" },
  ]);
  __setEnvironmentApiOverrideForTests(STUDIO, {} as EnvironmentApi);
  // The override above isn't watched, so nudge the store for the screens to see it.
  useSavedEnvironmentRuntimeStore.getState().patch(STUDIO, {});
  return mounted;
}

describe("Storage in the app", () => {
  registerChatViewSuiteHooks();
  afterEach(() => {
    __setStorageClientForTests(STUDIO, null);
    __setStorageClientForTests(LOCAL_ENVIRONMENT_ID, null);
    __resetEnvironmentApiOverridesForTests();
    forgetComputerStorage(STUDIO);
    forgetComputerStorage(LOCAL_ENVIRONMENT_ID);
  });

  it("goes from the list to a computer and its Storage page, and forgets a removed computer", async () => {
    const local = fakeStorage(LOCAL_ENVIRONMENT_ID);
    const studio = fakeStorage(STUDIO);
    const mounted = await mountFleet(WIDE_FOOTER_VIEWPORT, "/fleet");
    try {
      const row = page.getByTestId(`fleet-list-computer-${STUDIO}`);
      await expect.element(row).toMatchTextContent("212 GB free");
      await expect
        .element(page.getByTestId(`fleet-list-computer-${LOCAL_ENVIRONMENT_ID}`))
        .toMatchTextContent("212 GB free");
      // The list reads free space and nothing more.
      for (const client of [local, studio]) {
        expect(client.subscribe).not.toHaveBeenCalled();
        expect(client.scan).not.toHaveBeenCalled();
      }

      await row.click();
      await page.getByRole("button", { name: "Review storage on Studio PC" }).click();
      await waitForURL(
        mounted.router,
        (path) => path === `/fleet/${STUDIO}/storage`,
        "The Storage page should open.",
      );
      await expect.element(page.getByRole("heading", { name: "Storage", level: 1 })).toBeVisible();
      await expect.element(row).toHaveAttribute("aria-current", "page");

      await page
        .getByRole("navigation", { name: "Breadcrumb" })
        .getByRole("button", { name: "Studio PC" })
        .click();
      await waitForURL(
        mounted.router,
        (path) => path === `/fleet/${STUDIO}`,
        "Back should open the computer's page.",
      );

      const saved = () => localStorage.getItem(`fleet-storage:${STUDIO}`);
      expect(saved()).not.toBeNull();
      await removeSavedEnvironment(STUDIO);
      expect(saved()).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("fits a phone", async () => {
    fakeStorage(STUDIO);
    const mounted = await mountFleet(PHONE_VIEWPORT, `/fleet/${STUDIO}/storage`);
    try {
      const view = page.getByTestId("fleet-storage-view");
      await expect.element(page.getByTestId("storage-clear")).toBeVisible();
      await page.getByRole("button", { name: "What's in Other download caches" }).click();
      await page.getByRole("button", { name: /^3 Android emulators/ }).click();
      await expect.element(page.getByText("Test tablet")).toBeVisible();
      for (const element of view.element().querySelectorAll("button, p, li")) {
        const { left, right } = element.getBoundingClientRect();
        expect(left, element.textContent ?? "").toBeGreaterThanOrEqual(0);
        expect(right, element.textContent ?? "").toBeLessThanOrEqual(PHONE_VIEWPORT.width);
      }
    } finally {
      await mounted.cleanup();
    }
  });
});
