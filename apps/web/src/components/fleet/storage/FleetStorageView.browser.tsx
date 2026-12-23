import "../../../index.css";

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type ServerConfig,
  StorageError,
  type StorageRunInput,
  type StorageSnapshot,
} from "@threadlines/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useLocation,
} from "@tanstack/react-router";
import { useSyncExternalStore } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../../environmentApi";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../../../rpc/atomRegistry";
import { TransportRequestTimeoutError } from "../../../rpc/transportError";
import { SidebarProvider } from "../../ui/sidebar";
import { ComputerFreeSpace } from "./ComputerFreeSpace";
import { FleetStorageGroup } from "./FleetStorageGroup";
import { FleetStorageView } from "./FleetStorageView";
import { forgetComputerStorage } from "./storageStore";
import {
  TEST_DRIVE,
  TEST_PICTURE_MOVE,
  TEST_RECENT_ITEM,
  TEST_SAFE_ITEMS,
  TEST_SECOND_DRIVE,
  testItem,
  testJob,
  testReport,
  testSnapshot,
} from "./storageTestFixtures";

const STUDIO = EnvironmentId.make("env-studio");
const LAPTOP = EnvironmentId.make("env-laptop");
const LABELS: Record<string, string> = { [STUDIO]: "Studio PC", [LAPTOP]: "Laptop" };

const harness = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let version = 0;
  const state = {
    registryById: {} as Record<string, unknown>,
    runtimeById: {} as Record<string, unknown>,
    connections: new Map<string, unknown>(),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getVersion: () => version,
    emit: () => {
      version += 1;
      for (const listener of listeners) listener();
    },
  };
  return state;
});

function mockStore(read: () => Record<string, unknown>) {
  return Object.assign(
    (selector: (state: { byId: Record<string, unknown> }) => unknown) => {
      useSyncExternalStore(harness.subscribe, harness.getVersion, harness.getVersion);
      return selector({ byId: read() });
    },
    {
      getState: () => ({
        byId: read(),
        patch: (id: string, patch: Record<string, unknown>) => {
          harness.runtimeById = {
            ...harness.runtimeById,
            [id]: { ...(harness.runtimeById[id] as object), ...patch },
          };
          harness.emit();
        },
      }),
    },
  );
}

vi.mock("../../../environments/runtime", () => ({
  readBackendEnvironmentConnection: () => null,
  readEnvironmentConnection: (id: string) => harness.connections.get(id) ?? null,
  readEnvironmentDescriptor: () => null,
  subscribeEnvironmentConnections: (listener: () => void) => harness.subscribe(listener),
  useSavedEnvironmentRegistryStore: mockStore(() => harness.registryById),
  useSavedEnvironmentRuntimeStore: mockStore(() => harness.runtimeById),
}));

vi.mock("../FleetLayout", () => ({
  useFleetData: () => ({
    directory: Object.keys(harness.registryById).map((id) => ({
      key: id,
      kind: "saved",
      environmentId: id,
      label: LABELS[id],
      displayLabel: LABELS[id],
    })),
  }),
}));

function makeConfig(
  id: EnvironmentId,
  capable: boolean,
  settings: Partial<typeof DEFAULT_SERVER_SETTINGS>,
  capabilities: Partial<ExecutionEnvironmentDescriptor["capabilities"]>,
): ServerConfig {
  const environment: ExecutionEnvironmentDescriptor = {
    environmentId: id,
    label: LABELS[id]!,
    platform: { os: "windows", arch: "x64" },
    serverVersion: "0.0.0-test",
    capabilities: {
      repositoryIdentity: true,
      ...(capable ? { storageReport: true } : {}),
      ...capabilities,
    },
  };
  return {
    environment,
    settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
    providers: [],
  } as unknown as ServerConfig;
}

/** One computer's server: what it streams, and every call it gets. */
function connect(
  id: EnvironmentId,
  options: {
    readonly snapshot?: StorageSnapshot;
    readonly capable?: boolean;
    readonly settings?: Partial<typeof DEFAULT_SERVER_SETTINGS>;
    readonly capabilities?: Partial<ExecutionEnvironmentDescriptor["capabilities"]>;
  } = {},
) {
  let current = options.snapshot ?? null;
  const listeners = new Set<(snapshot: StorageSnapshot) => void>();
  const storage = {
    readSpace: vi.fn(async () => testSnapshot().space),
    subscribe: vi.fn((_input: unknown, listener: (snapshot: StorageSnapshot) => void) => {
      listeners.add(listener);
      if (current !== null) listener(current);
      return () => void listeners.delete(listener);
    }),
    scan: vi.fn(async () => undefined),
    cancelScan: vi.fn(async () => undefined),
    run: vi.fn(async (input: StorageRunInput) =>
      testJob(input.items, { requestId: input.requestId }),
    ),
    useDrive: vi.fn(async () => undefined),
    movePictures: vi.fn(async () => undefined),
  };
  const config = makeConfig(
    id,
    options.capable !== false,
    options.settings ?? {},
    options.capabilities ?? {},
  );
  harness.registryById = {
    ...harness.registryById,
    [id]: { environmentId: id, label: LABELS[id] },
  };
  harness.runtimeById = {
    ...harness.runtimeById,
    [id]: {
      connectionState: "connected",
      authState: "authenticated",
      descriptor: config.environment,
      serverConfig: config,
      serverConfigStale: false,
      serverConfigStreamVersion: 1,
    },
  };
  harness.connections.set(id, { environmentId: id, client: { storage } });
  harness.emit();
  return {
    storage,
    push: (next: StorageSnapshot) => {
      current = next;
      for (const listener of listeners) listener(next);
    },
    lastRun: () => storage.run.mock.calls.at(-1)![0],
  };
}

/** The computer is saved, and this app has not reached it since it started. */
function saveOffline(id: EnvironmentId) {
  harness.registryById = {
    ...harness.registryById,
    [id]: { environmentId: id, label: LABELS[id] },
  };
  harness.runtimeById = {
    ...harness.runtimeById,
    [id]: { connectionState: "disconnected", descriptor: null, serverConfig: null },
  };
  harness.connections.delete(id);
  harness.emit();
}

function LocationReadout() {
  const href = useLocation({ select: (location) => location.href });
  return <output data-testid="current-href">{href}</output>;
}

let mounted: Awaited<ReturnType<typeof render>> | null = null;

async function open(path: string) {
  const root = createRootRoute({
    component: () => (
      <SidebarProvider>
        <div className="h-[1200px] w-full">
          <LocationReadout />
          <Outlet />
        </div>
      </SidebarProvider>
    ),
  });
  const computer = createRoute({
    getParentRoute: () => root,
    path: "/fleet/$environmentId",
    component: function Computer() {
      const id = (computer.useParams() as { environmentId: EnvironmentId }).environmentId;
      return (
        <>
          <ComputerFreeSpace environmentId={id} />
          <FleetStorageGroup environmentId={id} label={LABELS[id]!} />
        </>
      );
    },
  });
  const storage = createRoute({
    getParentRoute: () => root,
    path: "/fleet/$environmentId/storage",
    component: function Storage() {
      const { environmentId } = storage.useParams() as { environmentId: string };
      return <FleetStorageView entryKey={environmentId} />;
    },
  });
  const worktrees = createRoute({ getParentRoute: () => root, path: "/settings/worktrees" });
  const router = createRouter({
    routeTree: root.addChildren([computer, storage, worktrees]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  mounted = await render(
    <AppAtomRegistryProvider>
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>
    </AppAtomRegistryProvider>,
  );
  return router;
}

async function closePage() {
  await mounted?.unmount();
  mounted = null;
}

const storagePath = (id: EnvironmentId) => `/fleet/${id}/storage`;
const item = (id: string) => page.getByTestId(`storage-item-${id}`);
const clearButton = () => page.getByTestId("storage-clear");
/** A "Check first" row opens from anywhere on it, to what is inside and its button. */
const openRow = (id: string) => item(id).getByRole("button", { expanded: false }).click();
const scanning = (filesSeen: number) => ({ startedAt: new Date().toISOString(), filesSeen });
const finished = () => new Date().toISOString();

describe("Storage in Fleet", () => {
  beforeEach(() => {
    harness.registryById = {};
    harness.runtimeById = {};
    harness.connections.clear();
    resetAppAtomRegistryForTests();
    for (const id of [STUDIO, LAPTOP]) forgetComputerStorage(id);
  });
  afterEach(async () => {
    await closePage();
    __resetEnvironmentApiOverridesForTests();
  });

  it("shows free space and the way in before the first scan, and starts none", async () => {
    const studio = connect(STUDIO, { snapshot: testSnapshot({ report: null }) });
    await open(`/fleet/${STUDIO}`);
    const section = page.getByTestId("fleet-storage-group");
    await expect.element(section).toMatchTextContent("212 GB free");
    await expect.element(section).toMatchTextContent("Not scanned yet");
    await expect
      .element(page.getByTestId(`fleet-list-free-${STUDIO}`))
      .toMatchTextContent("212 GB free");
    expect(studio.storage.subscribe.mock.calls.map(([input]) => input)).toEqual([{}]);

    await section.getByRole("button", { name: "Review storage on Studio PC" }).click();
    await expect.element(page.getByTestId("current-href")).toHaveTextContent(storagePath(STUDIO));
    // Only the page asks for a scan when the last one is old.
    expect(studio.storage.subscribe.mock.calls.at(-1)![0]).toEqual({ scanIfStale: true });
    expect(studio.storage.scan).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Scan Studio PC" }).click();
    expect(studio.storage.scan).toHaveBeenCalledTimes(1);

    studio.push(testSnapshot({ report: null, scan: scanning(48_200) }));
    await expect.element(page.getByTestId("storage-scan-line")).toMatchTextContent("48,200 files");
    await expect.element(page.getByText("Scanning for the first time...")).toBeVisible();
  });

  it("says how much is safe to clear on the computer's page", async () => {
    connect(STUDIO, { snapshot: testSnapshot() });
    await open(`/fleet/${STUDIO}`);
    await expect
      .element(page.getByTestId("fleet-storage-group"))
      .toMatchTextContent("61.2 GB is safe to clear");
  });

  it("opens a category to its lines, and never shows an unread size as 0", async () => {
    connect(STUDIO, { snapshot: testSnapshot() });
    await open(storagePath(STUDIO));
    await expect
      .element(
        page.getByRole("img", { name: /Space on C:, Worktrees 164\.2 GB, .*212\.0 GB free/ }),
      )
      .toBeVisible();
    const row = page.getByTestId("storage-category-worktrees");
    await expect.element(row.getByText("12 idle", { exact: true })).not.toBeVisible();
    const toggle = row.getByRole("button", { name: "Worktrees 164.2 GB" });
    toggle.element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(row.getByText("Could not read")).toBeVisible();
    await expect.element(row).toMatchTextContent("count only what deleting a worktree frees");

    // A line that counts several opens to the biggest, with why each stays.
    await expect.element(row.getByText("Shop, feat/checkout")).not.toBeVisible();
    await row.getByRole("button", { name: "31 still in use 96.4 GB" }).click();
    await expect
      .element(row.getByText("Used 2d ago. In use by a running program.", { exact: true }))
      .toBeVisible();
    await expect.element(row.getByText("And 29 smaller")).toBeVisible();

    const other = page.getByTestId("storage-category-other");
    await other.getByRole("button").click();
    await expect.element(other.getByText("Not measured")).toBeVisible();
    // Docker is stopped: its row says to start it, with no size and no failure.
    await expect.element(item("docker")).toMatchTextContent("Start it to see");
    await expect.element(item("docker")).not.toMatchTextContent(/Could not read|\d+ [KMG]?B/);
  });

  it("keeps the last report up during a scan, with clearing off and Stop on", async () => {
    const studio = connect(STUDIO, { snapshot: testSnapshot({ scan: scanning(1_204_331) }) });
    await open(storagePath(STUDIO));
    await expect
      .element(page.getByTestId("storage-scan-line"))
      .toMatchTextContent(/Scanning, 1,204,331 files so far\. These sizes are from/);
    await expect.element(item("npm")).toMatchTextContent("9.4 GB");
    await expect.element(clearButton()).toHaveAttribute("aria-disabled", "true");
    await openRow("bin");
    await expect
      .element(item("bin").getByRole("button", { name: "Empty Recycle Bin" }))
      .toHaveAttribute("aria-disabled", "true");
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    expect(studio.storage.cancelScan).toHaveBeenCalledTimes(1);

    studio.push(testSnapshot({ scanError: "The disk went away." }));
    await expect
      .element(page.getByTestId("storage-scan-error"))
      .toMatchTextContent("The last scan didn't finish. The disk went away.");
    await expect.element(page.getByRole("button", { name: "Scan again" })).toBeVisible();
  });

  it("clears the ticked rows, follows each one and says what came free", async () => {
    const studio = connect(STUDIO, { snapshot: testSnapshot() });
    await open(storagePath(STUDIO));
    await expect.element(clearButton()).toHaveTextContent("Clear 61.2 GB");
    await expect
      .element(item("gradle").getByRole("checkbox"))
      .toHaveAttribute("aria-disabled", "true");
    await expect.element(item("gradle")).toMatchTextContent("Gradle is running.");

    // The whole row is the target, by pointer and by keyboard.
    await item("npm").getByText("npm downloads packages again").click();
    await expect.element(clearButton()).toHaveTextContent("Clear 51.8 GB");
    item("build").getByRole("checkbox").element().focus();
    await userEvent.keyboard(" ");
    await expect.element(clearButton()).toHaveTextContent("Clear 3.2 GB");
    await userEvent.keyboard(" ");

    await clearButton().click();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog).toMatchTextContent("Clear 51.8 GB?");
    await expect.element(dialog).toMatchTextContent("On Studio PC. No code");
    await expect.element(dialog).not.toMatchTextContent("npm cache");
    await dialog.getByRole("button", { name: "Clear", exact: true }).click();
    const input = studio.lastRun();
    expect(input).toMatchObject({
      scanId: "scan-1",
      items: [{ itemId: "build" }, { itemId: "downloads" }],
    });
    // The rows wait from the reply on, before the stream says anything.
    await expect.element(clearButton()).toHaveTextContent("Clearing...");
    await expect.element(item("build")).toMatchTextContent("Waiting");
    await expect.element(item("build").getByRole("checkbox")).not.toBeInTheDocument();

    const { requestId } = input;
    const cleared = testReport({
      items: TEST_SAFE_ITEMS.map((safe) =>
        safe.id === "build" ? { ...safe, cleared: { freedBytes: 40e9 } } : safe,
      ),
    });
    studio.push(
      testSnapshot({
        report: cleared,
        job: testJob(
          [
            { itemId: "build", status: "done", freedBytes: 40e9 },
            { itemId: "downloads", status: "running" },
          ],
          { requestId },
        ),
      }),
    );
    await expect.element(item("build")).toMatchTextContent("Freed 40.0 GB");
    await expect.element(item("downloads")).toMatchTextContent("Clearing...");

    // One went, with something left over. The other failed and can be tried again.
    studio.push(
      testSnapshot({
        space: {
          drives: [{ ...TEST_DRIVE, freeBytes: 252e9 }],
          readAt: finished(),
        },
        report: cleared,
        job: testJob(
          [
            {
              itemId: "build",
              status: "done",
              freedBytes: 40e9,
              message: "2 worktrees were in use.",
            },
            { itemId: "downloads", status: "failed", message: "Electron's cache is locked." },
          ],
          { requestId, finishedAt: finished() },
        ),
      }),
    );
    await expect.element(item("build")).toMatchTextContent("2 worktrees were in use.");
    await expect.element(item("downloads")).toMatchTextContent("Electron's cache is locked.");
    await expect.element(item("downloads").getByRole("checkbox")).toBeChecked();
    await expect.element(clearButton()).toHaveTextContent("Clear 3.2 GB");
    await expect.element(page.getByText("252 GB free", { exact: true })).toBeVisible();
  });

  it("asks before a row that needs it, sends the chosen parts, and runs the others at once", async () => {
    const studio = connect(STUDIO, { snapshot: testSnapshot() });
    await open(storagePath(STUDIO));
    const row = item("emulators");
    // What is lost shows from the start. The list and its button wait inside.
    await expect.element(row).toMatchTextContent("erases the apps and data inside it");
    await expect
      .element(row.getByRole("button", { name: "Delete 3 Android emulators" }))
      .not.toBeInTheDocument();
    await openRow("emulators");
    await row.getByRole("checkbox", { name: "Test tablet" }).click();
    await expect.element(row).toMatchTextContent("9.5 GB");
    await row.getByRole("button", { name: "Delete 3 Android emulators" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog).toMatchTextContent("Delete these emulators?");
    await expect.element(dialog).toMatchTextContent("Test phone");
    await expect.element(dialog).not.toMatchTextContent("Test tablet");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(studio.storage.run).not.toHaveBeenCalled();

    await row.getByRole("button", { name: "Delete 3 Android emulators" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
    expect(studio.lastRun().items).toEqual([{ itemId: "emulators", partIds: ["phone", "old"] }]);
    studio.push(testSnapshot());
    // A row with no action has only its size.
    await expect.element(item("legacy")).toMatchTextContent("2.7 GB");
    await expect.element(item("legacy").getByRole("button")).not.toBeInTheDocument();
  });

  it("clears the picked ones of a long list, and leaves out one used today until it is ticked", async () => {
    const studio = connect(STUDIO, {
      snapshot: testSnapshot({ report: testReport({ items: [TEST_RECENT_ITEM] }) }),
    });
    await open(storagePath(STUDIO));
    const row = item("recent");
    await expect.element(row).toMatchTextContent("67.0 GB");
    await openRow("recent");
    const box = (name: string) => row.getByRole("checkbox", { name, exact: true });
    await expect.element(row).toMatchTextContent("11 of 12");
    await expect.element(row).toMatchTextContent("Used 5h ago");
    await expect.element(box("Shop, feat/part-2")).not.toBeChecked();
    await expect.element(box("Shop, feat/part-11")).not.toBeInTheDocument();
    await row.getByRole("button", { name: "Show all 12" }).click();
    await expect.element(box("Shop, feat/part-11")).toBeChecked();

    const all = row.getByRole("checkbox", { name: /^All in/ });
    await all.click();
    await expect.element(row).toMatchTextContent("12 of 12");
    await all.click();
    await expect.element(row).toMatchTextContent("0 of 12");
    const clear = row.getByRole("button", { name: /^Clear Packages/ });
    await expect.element(clear).toBeDisabled();
    await box("Shop, feat/part-2").click();
    await box("Shop, feat/part-12").click();
    await clear.click();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog.getByRole("listitem").nth(1)).toMatchTextContent("part-12");
    await dialog.getByRole("button", { name: "Clear" }).click();
    expect(studio.lastRun().items).toEqual([{ itemId: "recent", partIds: ["tree-2", "tree-12"] }]);
  });

  it("runs a row without a question at once", async () => {
    const studio = connect(STUDIO, { snapshot: testSnapshot() });
    await open(storagePath(STUDIO));
    await item("docker").getByRole("button", { name: "Start Docker" }).click();
    await vi.waitFor(() => expect(studio.lastRun().items).toEqual([{ itemId: "docker" }]));
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    // Something is running now, so nothing else can start.
    await expect.element(clearButton()).toHaveAttribute("aria-disabled", "true");
  });

  it("explains a stale scan and a busy computer", async () => {
    const studio = connect(STUDIO, { snapshot: testSnapshot() });
    await open(storagePath(STUDIO));
    const clear = async () => {
      await clearButton().click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Clear" }).click();
    };
    studio.storage.run.mockRejectedValueOnce(new StorageError({ code: "stale", message: "old" }));
    await clear();
    const stale = page.getByTestId("storage-notice-stale");
    await stale.getByRole("button", { name: "Scan again" }).click();
    expect(studio.storage.scan).toHaveBeenCalledTimes(1);
    await expect.element(stale).not.toBeInTheDocument();

    studio.storage.run.mockRejectedValueOnce(
      new StorageError({ code: "busy", message: "A scan is running." }),
    );
    await clear();
    const busy = page.getByTestId("storage-notice-busy");
    await expect.element(busy).toMatchTextContent("A scan is running.");
    // The other device's clear shows up, and the notice goes with it.
    studio.push(testSnapshot({ job: testJob([{ itemId: "npm", status: "running" }]) }));
    await expect.element(item("npm")).toMatchTextContent("Clearing...");
    await expect.element(busy).not.toBeInTheDocument();
  });

  it("sends an unanswered request again under the same id", async () => {
    const studio = connect(STUDIO, { snapshot: testSnapshot() });
    await open(storagePath(STUDIO));
    studio.storage.run.mockRejectedValueOnce(new TransportRequestTimeoutError("storage.run", 1));
    await item("docker").getByRole("button", { name: "Start Docker" }).click();
    const first = studio.lastRun();
    await page.getByRole("button", { name: "Send again" }).click();
    await vi.waitFor(() => expect(studio.storage.run).toHaveBeenCalledTimes(2));
    expect(studio.lastRun()).toEqual(first);
    await expect.element(page.getByTestId("storage-notice-unsure")).not.toBeInTheDocument();
  });

  it("shows the last report after a reload while the computer is offline, with nothing to press", async () => {
    connect(STUDIO, { snapshot: testSnapshot() });
    await open(storagePath(STUDIO));
    await expect.element(clearButton()).toBeVisible();
    await closePage();

    // A reload keeps only what the browser stored.
    const kept = localStorage.getItem(`fleet-storage:${STUDIO}`)!;
    forgetComputerStorage(STUDIO);
    localStorage.setItem(`fleet-storage:${STUDIO}`, kept);
    saveOffline(STUDIO);
    await open(storagePath(STUDIO));
    await expect
      .element(page.getByTestId("storage-scan-line"))
      .toMatchTextContent(/Offline\. Scanned at/);
    await expect.element(item("npm")).toMatchTextContent("9.4 GB");
    await expect.element(item("bin")).toMatchTextContent("12.3 GB");
    await expect.element(clearButton()).not.toBeInTheDocument();
    await openRow("emulators");
    await expect.element(item("emulators").getByText("Test phone")).toBeVisible();
    await expect.element(item("bin").getByRole("button")).not.toBeInTheDocument();
    expect(page.getByRole("checkbox").elements()).toHaveLength(0);
    for (const name of ["Scan again", "Delete 3 Android emulators", "Start Docker"]) {
      await expect.element(page.getByRole("button", { name })).not.toBeInTheDocument();
    }
    await expect.element(page.getByTestId("storage-automatic")).not.toBeInTheDocument();

    // Back online, the controls return with its first answer.
    connect(STUDIO, { snapshot: testSnapshot() });
    await expect.element(clearButton()).toHaveTextContent("Clear 61.2 GB");
  });

  it("asks to update an older Threadlines, and says nothing in the list", async () => {
    const studio = connect(STUDIO, { capable: false });
    await open(`/fleet/${STUDIO}`);
    await expect
      .element(page.getByTestId("fleet-storage-group"))
      .toMatchTextContent("Update Threadlines on Studio PC");
    await expect.element(page.getByTestId(`fleet-list-free-${STUDIO}`)).not.toBeInTheDocument();
    await closePage();
    await open(storagePath(STUDIO));
    await expect.element(page.getByText("Update Threadlines on Studio PC")).toBeVisible();
    expect(studio.storage.subscribe).not.toHaveBeenCalled();
    expect(studio.storage.readSpace).not.toHaveBeenCalled();
  });

  it("keeps two computers apart", async () => {
    const studio = connect(STUDIO, { snapshot: testSnapshot() });
    const laptop = connect(LAPTOP, {
      snapshot: testSnapshot({
        report: testReport({ scanId: "laptop-1", items: [testItem({ id: "npm" })] }),
      }),
    });
    const router = await open(storagePath(STUDIO));
    await item("npm").getByRole("checkbox").click();
    await expect.element(clearButton()).toHaveTextContent("Clear 51.8 GB");
    await router.navigate({ to: storagePath(LAPTOP) } as never);
    await expect.element(clearButton()).toHaveTextContent("Clear 10.0 GB");
    studio.push(testSnapshot({ job: testJob([{ itemId: "npm", status: "running" }]) }));
    await clearButton().click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Clear" }).click();
    expect(laptop.lastRun().scanId).toBe("laptop-1");
    expect(studio.storage.run).not.toHaveBeenCalled();
  });

  it("shrinks the database after asking, shows how far it is, and says freed only at the end", async () => {
    const studio = connect(STUDIO, { snapshot: testSnapshot({ pictureMove: TEST_PICTURE_MOVE }) });
    await open(storagePath(STUDIO));
    const row = page.getByTestId("storage-check").getByTestId("storage-picture-move");
    await expect.element(row).toMatchTextContent("at least 2.2 GB");
    await row.getByRole("button", { name: "Shrink the Threadlines database" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog).toMatchTextContent("On Studio PC. Threadlines moves pictures");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(studio.storage.movePictures).not.toHaveBeenCalled();
    await row.getByRole("button", { name: "Shrink the Threadlines database" }).click();
    await dialog.getByRole("button", { name: "Shrink" }).click();
    expect(studio.storage.movePictures.mock.calls).toEqual([
      [{ action: "start", requestId: expect.any(String) }],
    ]);

    const { title } = TEST_PICTURE_MOVE;
    studio.push(
      testSnapshot({
        // Under way before the first scan: it still shows.
        report: null,
        pictureMove: {
          phase: "moving",
          title,
          detail: "Moving pictures into files. You can keep working.",
          bytes: 2.2e9,
          progress: { done: 1442, total: 13_559 },
        },
      }),
    );
    const moving = page.getByTestId("storage-picture-move");
    await expect.element(moving).toMatchTextContent("1,442 of 13,559");
    await expect.element(moving).not.toMatchTextContent("GB");
    await moving.getByRole("button", { name: "Stop shrinking the Threadlines database" }).click();
    expect(studio.storage.movePictures).toHaveBeenLastCalledWith({
      action: "stop",
      requestId: expect.any(String),
    });

    // Continuing needs no second question.
    studio.push(
      testSnapshot({
        pictureMove: {
          phase: "stopped",
          title,
          detail: "Stopped before all pictures were moved.",
          bytes: 2.2e9,
          action: { label: "Continue" },
        },
      }),
    );
    await row.getByRole("button", { name: "Continue shrinking the Threadlines database" }).click();
    expect(studio.storage.movePictures).toHaveBeenLastCalledWith({
      action: "start",
      requestId: expect.any(String),
    });
    await expect.element(dialog).not.toBeInTheDocument();

    studio.push(
      testSnapshot({
        pictureMove: {
          phase: "waiting",
          title,
          detail: "To get the space back, stop the Threadlines server and run this command.",
          bytes: 2.2e9,
          command: "npx -y @threadlines/server@1.2.3 compact-db",
        },
      }),
    );
    await expect.element(row).toMatchTextContent("npx -y @threadlines/server@1.2.3 compact-db");
    await expect.element(row.getByRole("button", { name: "Copy the command" })).toBeVisible();
    await expect.element(row).not.toMatchTextContent("Freed");

    studio.push(
      testSnapshot({ pictureMove: { phase: "done", title, detail: "Done.", bytes: 4.6e9 } }),
    );
    await expect.element(row).toMatchTextContent("Freed 4.6 GB");
    await expect.element(row.getByRole("button")).not.toBeInTheDocument();
  });

  it("says why the database can't be shrunk now, and offers no button that would fail", async () => {
    connect(STUDIO, {
      snapshot: testSnapshot({
        pictureMove: { ...TEST_PICTURE_MOVE, blocked: "The drive needs 4.1 GB more free space." },
      }),
    });
    await open(storagePath(STUDIO));
    const row = page.getByTestId("storage-picture-move");
    await expect.element(row).toMatchTextContent("The drive needs 4.1 GB more free space.");
    await expect.element(row.getByRole("button")).toBeDisabled();
  });

  it("offers a bigger drive for new worktrees", async () => {
    const studio = connect(STUDIO, {
      snapshot: testSnapshot({
        space: { drives: [TEST_DRIVE, TEST_SECOND_DRIVE], readAt: finished() },
        driveOffer: {
          driveId: "D:\\",
          driveName: "D:",
          freeBytes: TEST_SECOND_DRIVE.freeBytes,
          directory: "D:\\Threadlines\\worktrees",
        },
      }),
    });
    await open(storagePath(STUDIO));
    await expect
      .element(page.getByTestId("storage-other-drives"))
      .toMatchTextContent("1.64 TB free of 2.00 TB");
    await page.getByRole("button", { name: "Use D:" }).click();
    expect(studio.storage.useDrive).toHaveBeenCalledWith({ driveId: "D:\\" });
    // The server stops offering it; the page still says what happened.
    studio.push(testSnapshot());
    await expect.element(page.getByText("New worktrees go to D:")).toBeVisible();
  });

  it("says when the cleanup switch does nothing, and goes back to the computer", async () => {
    connect(STUDIO, {
      snapshot: testSnapshot(),
      settings: { worktreeStorageMode: "manual", autoCleanupUnusedWorktreesDays: 0 },
    });
    await open(storagePath(STUDIO));
    const cleanup = page.getByTestId("storage-automatic");
    await expect.element(cleanup).toMatchTextContent("Nothing runs automatically on Studio PC");
    await expect.element(cleanup.getByRole("switch")).toBeVisible();
    await page.getByRole("button", { name: "Back to Studio PC" }).click();
    await expect.element(page.getByTestId("current-href")).toHaveTextContent(`/fleet/${STUDIO}`);
    await closePage();

    connect(STUDIO, {
      snapshot: testSnapshot(),
      settings: { worktreeStorageMode: "automatic" },
    });
    await open(storagePath(STUDIO));
    await expect.element(cleanup.getByRole("switch")).toBeVisible();
    await expect.element(cleanup).not.toMatchTextContent("Nothing runs");
    // This one's Threadlines doesn't know the limit.
    await expect.element(page.getByTestId("storage-limit")).not.toBeInTheDocument();
  });

  it("sets a size limit, which runs by itself", async () => {
    const settings = {
      worktreeStorageMode: "manual",
      autoCleanupUnusedWorktreesDays: 0,
      worktreeRebuildDependencies: true,
    } as const;
    let saved = { ...DEFAULT_SERVER_SETTINGS, ...settings };
    const update = vi.fn(async (patch: object) => (saved = { ...saved, ...patch }));
    __setEnvironmentApiOverrideForTests(STUDIO, { settings: { update } } as never);
    const capabilities = { worktreeBuildFilesLimit: true };
    const report = testReport({ worktreeBuildFiles: { bytes: 62.4e9 } });
    connect(STUDIO, { snapshot: testSnapshot({ report }), settings, capabilities });
    await open(storagePath(STUDIO));
    const cleanup = page.getByTestId("storage-automatic");
    await expect.element(cleanup).toMatchTextContent("Nothing runs automatically");
    const limit = page.getByTestId("storage-limit");
    await expect.element(limit).toMatchTextContent("62.4 GB");
    await limit.getByRole("combobox").click();
    await page.getByRole("option", { name: "50 GB" }).click();
    expect(update).toHaveBeenCalledWith({ worktreeBuildFilesLimitGb: 50 });
    await expect.element(cleanup).toMatchTextContent("Only the size limit runs automatically");
    await cleanup.getByRole("switch").click();
    await expect.element(limit).not.toBeInTheDocument();
    await closePage();

    // Sizes there would be too high, and it would clear more than it has to.
    const shared = testReport({ worktreeBuildFiles: { bytes: 62.4e9, upTo: true } });
    const inert = { snapshot: testSnapshot({ report: shared }), capabilities };
    connect(STUDIO, { ...inert, settings });
    await open(storagePath(STUDIO));
    await expect.element(limit).toMatchTextContent("a limit does nothing there");
    await expect.element(limit.getByRole("combobox")).toBeDisabled();
    await closePage();

    connect(STUDIO, { ...inert, settings: { ...settings, worktreeBuildFilesLimitGb: 50 } });
    await open(storagePath(STUDIO));
    await expect.element(limit.getByRole("combobox")).toBeEnabled();
    await expect.element(cleanup).toMatchTextContent("Nothing runs automatically");
  });
});
