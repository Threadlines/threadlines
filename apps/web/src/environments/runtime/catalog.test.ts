import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type LocalApi,
  type PersistedSavedEnvironmentRecord,
} from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  getPreferredSavedEnvironmentRecord,
  getSavedEnvironmentRecord,
  keepUserDisconnect,
  persistSavedEnvironmentDirectRoutes,
  persistSavedEnvironmentRecord,
  resetSavedEnvironmentRegistryStoreForTests,
  resetSavedEnvironmentRuntimeStoreForTests,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
  waitForSavedEnvironmentRegistryHydration,
} from "./catalog";

describe("environment runtime catalog stores", () => {
  beforeEach(async () => {
    vi.stubGlobal("window", {
      nativeApi: {
        persistence: {
          getClientSettings: async () => null,
          updateClientSettings: async (patch) => ({ ...DEFAULT_CLIENT_SETTINGS, ...patch }),
          subscribeClientSettings: () => () => undefined,
          getSavedEnvironmentRegistry: async () => [],
          setSavedEnvironmentRegistry: async () => undefined,
          getSavedEnvironmentSecret: async () => null,
          setSavedEnvironmentSecret: async () => true,
          removeSavedEnvironmentSecret: async () => undefined,
        },
      } satisfies Pick<LocalApi, "persistence">,
    });
    const { __resetLocalApiForTests } = await import("../../localApi");
    await __resetLocalApiForTests();
  });

  afterEach(async () => {
    resetSavedEnvironmentRegistryStoreForTests();
    resetSavedEnvironmentRuntimeStoreForTests();
    const { __resetLocalApiForTests } = await import("../../localApi");
    await __resetLocalApiForTests();
    vi.unstubAllGlobals();
  });

  it("resets the saved environment registry store state", () => {
    const environmentId = EnvironmentId.make("environment-1");

    useSavedEnvironmentRegistryStore.getState().upsert({
      environmentId,
      label: "Remote environment",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
      createdAt: "2026-04-09T00:00:00.000Z",
      lastConnectedAt: null,
    });

    expect(useSavedEnvironmentRegistryStore.getState().byId[environmentId]).toBeDefined();

    resetSavedEnvironmentRegistryStoreForTests();

    expect(useSavedEnvironmentRegistryStore.getState().byId).toEqual({});
  });

  it("resets the saved environment runtime store state", () => {
    const environmentId = EnvironmentId.make("environment-1");

    useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
      connectionState: "connected",
      connectedAt: "2026-04-09T00:00:00.000Z",
    });

    expect(useSavedEnvironmentRuntimeStore.getState().byId[environmentId]).toBeDefined();

    resetSavedEnvironmentRuntimeStoreForTests();

    expect(useSavedEnvironmentRuntimeStore.getState().byId).toEqual({});
  });

  it("does not throw when local api lookup fails during registry persistence", async () => {
    vi.unstubAllGlobals();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { __resetLocalApiForTests } = await import("../../localApi");
    await __resetLocalApiForTests();

    expect(() =>
      useSavedEnvironmentRegistryStore.getState().upsert({
        environmentId: EnvironmentId.make("environment-1"),
        label: "Remote environment",
        httpBaseUrl: "https://remote.example.com/",
        wsBaseUrl: "wss://remote.example.com/",
        createdAt: "2026-04-09T00:00:00.000Z",
        lastConnectedAt: null,
      }),
    ).not.toThrow();

    expect(errorSpy).toHaveBeenCalledWith("[SAVED_ENVIRONMENTS] persist failed", expect.any(Error));
  });

  it("does not let stale hydration overwrite records added while hydration is in flight", async () => {
    let resolveRegistryRead: () => void = () => {
      throw new Error("Registry read resolver was not initialized.");
    };

    vi.stubGlobal("window", {
      nativeApi: {
        persistence: {
          getClientSettings: async () => null,
          updateClientSettings: async (patch) => ({ ...DEFAULT_CLIENT_SETTINGS, ...patch }),
          subscribeClientSettings: () => () => undefined,
          getSavedEnvironmentRegistry: () =>
            new Promise<readonly PersistedSavedEnvironmentRecord[]>((resolve) => {
              resolveRegistryRead = () => resolve([]);
            }),
          setSavedEnvironmentRegistry: async () => undefined,
          getSavedEnvironmentSecret: async () => null,
          setSavedEnvironmentSecret: async () => true,
          removeSavedEnvironmentSecret: async () => undefined,
        },
      } satisfies Pick<LocalApi, "persistence">,
    });

    const { __resetLocalApiForTests } = await import("../../localApi");
    await __resetLocalApiForTests();

    const hydrationPromise = waitForSavedEnvironmentRegistryHydration();

    const environmentId = EnvironmentId.make("environment-1");
    const record = {
      environmentId,
      label: "Remote environment",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
      createdAt: "2026-04-09T00:00:00.000Z",
      lastConnectedAt: null,
    } as const;

    useSavedEnvironmentRegistryStore.getState().upsert(record);

    resolveRegistryRead();
    await hydrationPromise;

    expect(useSavedEnvironmentRegistryStore.getState().byId[environmentId]).toEqual(record);
  });

  // The QR join page skips loading the saved list at startup; saving a new
  // computer there used to write a list holding only that computer.
  it("keeps already saved computers when saving one before the list has loaded", async () => {
    const saved: PersistedSavedEnvironmentRecord = {
      environmentId: EnvironmentId.make("environment-saved"),
      label: "Office Mac",
      httpBaseUrl: "https://office.example.com/",
      wsBaseUrl: "wss://office.example.com/",
      createdAt: "2026-04-09T00:00:00.000Z",
      lastConnectedAt: null,
    };
    const writes: Array<ReadonlyArray<PersistedSavedEnvironmentRecord>> = [];
    vi.stubGlobal("window", {
      nativeApi: {
        persistence: {
          getClientSettings: async () => null,
          updateClientSettings: async (patch) => ({ ...DEFAULT_CLIENT_SETTINGS, ...patch }),
          subscribeClientSettings: () => () => undefined,
          getSavedEnvironmentRegistry: async () => [saved],
          setSavedEnvironmentRegistry: async (records) => {
            writes.push(records);
          },
          getSavedEnvironmentSecret: async () => null,
          setSavedEnvironmentSecret: async () => true,
          removeSavedEnvironmentSecret: async () => undefined,
        },
      } satisfies Pick<LocalApi, "persistence">,
    });
    const { __resetLocalApiForTests } = await import("../../localApi");
    await __resetLocalApiForTests();

    await persistSavedEnvironmentRecord({
      environmentId: EnvironmentId.make("environment-new"),
      label: "Home PC",
      httpBaseUrl: "https://home.example.com/",
      wsBaseUrl: "wss://home.example.com/",
      createdAt: "2026-04-10T00:00:00.000Z",
      lastConnectedAt: null,
    });

    expect(
      writes
        .at(-1)
        ?.map((record) => record.environmentId)
        .toSorted(),
    ).toEqual(["environment-new", "environment-saved"]);
  });

  it("keeps a computer the user disconnected that way until it is connected or paired again", async () => {
    const environmentId = EnvironmentId.make("environment-windows");
    const record: PersistedSavedEnvironmentRecord = {
      environmentId,
      label: "Windows PC",
      httpBaseUrl: "https://windows.example.com/",
      wsBaseUrl: "wss://windows.example.com/",
      createdAt: "2026-04-09T00:00:00.000Z",
      lastConnectedAt: null,
    };
    let saved: ReadonlyArray<PersistedSavedEnvironmentRecord> = [record];
    vi.stubGlobal("window", {
      nativeApi: {
        persistence: {
          getClientSettings: async () => null,
          updateClientSettings: async (patch) => ({ ...DEFAULT_CLIENT_SETTINGS, ...patch }),
          subscribeClientSettings: () => () => undefined,
          getSavedEnvironmentRegistry: async () => saved,
          setSavedEnvironmentRegistry: async (records) => {
            saved = records;
          },
          getSavedEnvironmentSecret: async () => null,
          setSavedEnvironmentSecret: async () => true,
          removeSavedEnvironmentSecret: async () => undefined,
        },
      } satisfies Pick<LocalApi, "persistence">,
    });
    const { __resetLocalApiForTests } = await import("../../localApi");
    await __resetLocalApiForTests();
    const isDisconnected = () =>
      useSavedEnvironmentRegistryStore.getState().byId[environmentId]?.disconnectedByUser === true;

    await waitForSavedEnvironmentRegistryHydration();
    useSavedEnvironmentRegistryStore.getState().setDisconnectedByUser(environmentId, true);
    await vi.waitFor(() => expect(saved[0]?.disconnectedByUser).toBe(true));

    // The next launch reads it back.
    resetSavedEnvironmentRegistryStoreForTests();
    await waitForSavedEnvironmentRegistryHydration();
    expect(isDisconnected()).toBe(true);

    // A refresh that began before the Disconnect lands with an older record.
    await persistSavedEnvironmentRecord({ ...record, label: "Office PC" });
    expect(saved[0]).toMatchObject({ label: "Office PC", disconnectedByUser: true });
    useSavedEnvironmentRegistryStore
      .getState()
      .upsert(keepUserDisconnect(record, getSavedEnvironmentRecord(environmentId)));
    expect(isDisconnected()).toBe(true);

    // Connecting it lifts it, and so does pairing it again.
    useSavedEnvironmentRegistryStore.getState().setDisconnectedByUser(environmentId, false);
    await vi.waitFor(() => expect(saved[0]?.disconnectedByUser).toBeUndefined());
    useSavedEnvironmentRegistryStore.getState().setDisconnectedByUser(environmentId, true);
    useSavedEnvironmentRegistryStore.getState().upsert(record);
    expect(isDisconnected()).toBe(false);
  });

  it("opens the phone app to a computer the user hasn't disconnected", () => {
    const add = (id: string, label: string) =>
      useSavedEnvironmentRegistryStore.getState().upsert({
        environmentId: EnvironmentId.make(id),
        label,
        httpBaseUrl: `https://${id}.example.com/`,
        wsBaseUrl: `wss://${id}.example.com/`,
        createdAt: "2026-04-09T00:00:00.000Z",
        lastConnectedAt: null,
      });
    expect(getPreferredSavedEnvironmentRecord()).toBeNull();
    add("mac", "A Mac");
    add("windows", "B Windows PC");
    const { setDisconnectedByUser } = useSavedEnvironmentRegistryStore.getState();
    setDisconnectedByUser(EnvironmentId.make("mac"), true);
    expect(getPreferredSavedEnvironmentRecord()?.label).toBe("B Windows PC");
    setDisconnectedByUser(EnvironmentId.make("windows"), true);
    expect(getPreferredSavedEnvironmentRecord()?.label).toBe("A Mac");
  });

  it("updates directRoutes only when the pairing deviceId still matches", async () => {
    const environmentId = EnvironmentId.make("environment-relay");
    const store = new Map<string, string>();
    const localStorageStub = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
      key: (index: number) => [...store.keys()][index] ?? null,
      get length() {
        return store.size;
      },
    } as Storage;
    vi.stubGlobal("window", {
      localStorage: localStorageStub,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("localStorage", localStorageStub);

    await persistSavedEnvironmentRecord({
      environmentId,
      label: "Studio Mac",
      httpBaseUrl: "https://relay.example.test/",
      wsBaseUrl: "wss://relay.example.test/v2/hosts/host-1/connect",
      createdAt: "2026-04-10T00:00:00.000Z",
      lastConnectedAt: null,
      relay: {
        version: 2,
        relayOrigin: "https://relay.example.test",
        hostId: "host-1",
        deviceId: "device-2",
        hostPublicKey: "pk-new",
        directRoutes: ["wss://new.example.test/relay/direct/device-2"],
      },
    });

    // A stale route refresh from device-1 must not overwrite device-2's pairing.
    expect(
      await persistSavedEnvironmentDirectRoutes(environmentId, "device-1", [
        "wss://old.example.test/relay/direct/device-1",
      ]),
    ).toBe(false);
    expect(useSavedEnvironmentRegistryStore.getState().byId[environmentId]?.relay).toMatchObject({
      deviceId: "device-2",
      hostPublicKey: "pk-new",
      directRoutes: ["wss://new.example.test/relay/direct/device-2"],
    });

    // Matching device-2 updates only directRoutes.
    expect(
      await persistSavedEnvironmentDirectRoutes(environmentId, "device-2", [
        "wss://updated.example.test/relay/direct/device-2",
      ]),
    ).toBe(true);
    expect(useSavedEnvironmentRegistryStore.getState().byId[environmentId]?.relay).toMatchObject({
      deviceId: "device-2",
      hostPublicKey: "pk-new",
      directRoutes: ["wss://updated.example.test/relay/direct/device-2"],
    });
  });
});
