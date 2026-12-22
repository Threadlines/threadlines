import { EnvironmentId, type PersistedSavedEnvironmentRecord } from "@threadlines/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const testEnvironmentId = EnvironmentId.make("environment-1");

const savedRegistryRecord: PersistedSavedEnvironmentRecord = {
  environmentId: testEnvironmentId,
  label: "Remote environment",
  httpBaseUrl: "https://remote.example.com/",
  wsBaseUrl: "wss://remote.example.com/",
  createdAt: "2026-04-09T00:00:00.000Z",
  lastConnectedAt: null,
  desktopSsh: {
    alias: "devbox",
    hostname: "devbox.example.com",
    username: "julius",
    port: 22,
  },
};

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

function getTestWindow(): Window & typeof globalThis {
  const localStorage = createLocalStorageStub();
  const testWindow = {
    localStorage,
  } as Window & typeof globalThis;
  vi.stubGlobal("window", testWindow);
  vi.stubGlobal("localStorage", localStorage);
  return testWindow;
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("clientPersistenceStorage", () => {
  it("stores browser secrets inline with the saved environment record", async () => {
    const testWindow = getTestWindow();
    const {
      SAVED_ENVIRONMENT_REGISTRY_STORAGE_KEY,
      readBrowserSavedEnvironmentRegistry,
      readBrowserSavedEnvironmentSecret,
      writeBrowserSavedEnvironmentRegistry,
      writeBrowserSavedEnvironmentSecret,
    } = await import("./clientPersistenceStorage");

    writeBrowserSavedEnvironmentRegistry([savedRegistryRecord]);
    expect(writeBrowserSavedEnvironmentSecret(testEnvironmentId, "bearer-token")).toBe(true);
    writeBrowserSavedEnvironmentRegistry([savedRegistryRecord]);

    expect(readBrowserSavedEnvironmentRegistry()).toEqual([savedRegistryRecord]);
    expect(readBrowserSavedEnvironmentSecret(testEnvironmentId)).toBe("bearer-token");
    expect(
      JSON.parse(testWindow.localStorage.getItem(SAVED_ENVIRONMENT_REGISTRY_STORAGE_KEY)!),
    ).toEqual({
      version: 1,
      records: [
        {
          ...savedRegistryRecord,
          bearerToken: "bearer-token",
        },
      ],
    });
  });

  it("remembers a computer the user disconnected, through a new secret too", async () => {
    getTestWindow();
    const {
      readBrowserSavedEnvironmentRegistry,
      writeBrowserSavedEnvironmentRegistry,
      writeBrowserSavedEnvironmentSecret,
    } = await import("./clientPersistenceStorage");
    const disconnected = { ...savedRegistryRecord, disconnectedByUser: true };

    writeBrowserSavedEnvironmentRegistry([disconnected]);
    expect(writeBrowserSavedEnvironmentSecret(testEnvironmentId, "bearer-token")).toBe(true);
    expect(readBrowserSavedEnvironmentRegistry()).toEqual([disconnected]);
  });

  it("preserves relay metadata when browser secrets are written", async () => {
    const testWindow = getTestWindow();
    const relayRecord: PersistedSavedEnvironmentRecord = {
      environmentId: testEnvironmentId,
      label: "Desktop app",
      httpBaseUrl: "https://relay.threadlines.dev/",
      wsBaseUrl: "wss://relay.threadlines.dev/v1/sessions/session-1/connect?role=device&mode=raw",
      createdAt: "2026-04-09T00:00:00.000Z",
      lastConnectedAt: null,
      relay: {
        relayOrigin: "https://relay.threadlines.dev",
        sessionId: "session-1",
      },
    };
    const {
      SAVED_ENVIRONMENT_REGISTRY_STORAGE_KEY,
      readBrowserSavedEnvironmentRegistry,
      writeBrowserSavedEnvironmentRegistry,
      writeBrowserSavedEnvironmentSecret,
    } = await import("./clientPersistenceStorage");

    writeBrowserSavedEnvironmentRegistry([relayRecord]);
    expect(writeBrowserSavedEnvironmentSecret(testEnvironmentId, "device-token")).toBe(true);

    expect(readBrowserSavedEnvironmentRegistry()).toEqual([relayRecord]);
    expect(
      JSON.parse(testWindow.localStorage.getItem(SAVED_ENVIRONMENT_REGISTRY_STORAGE_KEY)!),
    ).toEqual({
      version: 1,
      records: [
        {
          ...relayRecord,
          bearerToken: "device-token",
        },
      ],
    });
  });

  it("merges concurrent browser registry mutations against latest localStorage and notifies on storage events", async () => {
    const listeners = new Map<string, Set<EventListener>>();
    const localStorage = createLocalStorageStub();
    const testWindow = {
      localStorage,
      addEventListener: (type: string, listener: EventListener) => {
        const set = listeners.get(type) ?? new Set<EventListener>();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        listeners.get(type)?.delete(listener);
      },
    } as unknown as Window & typeof globalThis;
    vi.stubGlobal("window", testWindow);
    vi.stubGlobal("localStorage", localStorage);

    const {
      SAVED_ENVIRONMENT_REGISTRY_STORAGE_KEY,
      mutateBrowserSavedEnvironmentRegistry,
      readBrowserSavedEnvironmentRegistry,
      subscribeBrowserSavedEnvironmentRegistry,
    } = await import("./clientPersistenceStorage");

    const secondRecord: PersistedSavedEnvironmentRecord = {
      ...savedRegistryRecord,
      environmentId: EnvironmentId.make("environment-2"),
      label: "Studio Mac",
    };

    // Tab A writes record 1, then Tab B writes record 2 through mutate; neither clobbers the other.
    await mutateBrowserSavedEnvironmentRegistry((records) => [...records, savedRegistryRecord]);
    await mutateBrowserSavedEnvironmentRegistry((records) => [...records, secondRecord]);
    expect(readBrowserSavedEnvironmentRegistry().map((record) => record.environmentId)).toEqual([
      savedRegistryRecord.environmentId,
      secondRecord.environmentId,
    ]);

    const onUpdate = vi.fn();
    const unsubscribe = subscribeBrowserSavedEnvironmentRegistry(onUpdate);
    for (const listener of listeners.get("storage") ?? []) {
      listener({ key: SAVED_ENVIRONMENT_REGISTRY_STORAGE_KEY } as StorageEvent);
    }
    expect(onUpdate).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});
