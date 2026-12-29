import { QueryClient } from "@tanstack/react-query";
import { EnvironmentId } from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "../../lib/storage";

const mockCreateEnvironmentConnection = vi.fn();
const mockCreateWsRpcClient = vi.fn();
const mockFetchRemoteSessionState = vi.fn();
const mockFetchRemoteEnvironmentDescriptor = vi.fn();
const mockIsRemoteEnvironmentUnreachableError = vi.fn();
const mockIsRemoteEnvironmentAuthHttpError = vi.fn();
const mockWaitForSavedEnvironmentRegistryHydration = vi.fn();
const mockListSavedEnvironmentRecords = vi.fn();
const mockSavedEnvironmentRegistrySubscribe = vi.fn();
const mockReadSavedEnvironmentBearerToken = vi.fn();
const mockWriteSavedEnvironmentBearerToken = vi.fn();
const mockBootstrapRemoteBearerSession = vi.fn();
const mockGetSavedEnvironmentRecord = vi.fn();

const mockResolveRemoteWebSocketConnectionUrl = vi.fn();
const mockRemoveSavedEnvironmentBearerToken = vi.fn();

interface CapturedTransport {
  readonly url: () => Promise<string>;
  readonly handlers: {
    readonly getRetryDelayMs: (normalMs: number) => number;
    readonly onAttempt: () => void;
    readonly onOpen: () => void;
    readonly onError: (message: string) => void;
    readonly onRetryScheduled: (delayMs: number) => void;
    readonly onClose?: (
      event: { readonly code: number; readonly reason: string },
      context: { readonly intentional: boolean },
    ) => void;
  };
}
const transports: CapturedTransport[] = [];

function MockWsTransport(url: CapturedTransport["url"], handlers: CapturedTransport["handlers"]) {
  transports.push({ url, handlers });
}

const savedEnvironmentRuntimeById: Record<string, Record<string, unknown>> = {};
/** The computers whose saved record says the user disconnected them. */
const disconnectedByUser = new Set<string>();
const withUserDisconnect = <T extends { readonly environmentId: string } | null>(record: T): T =>
  record && disconnectedByUser.has(record.environmentId)
    ? { ...record, disconnectedByUser: true }
    : record;
const mockRemoveEnvironmentState = vi.fn();
const mockSyncServerShellSnapshot = vi.fn();
let activeEnvironmentId: EnvironmentId | null = null;

vi.mock("../primary", () => ({
  getPrimaryKnownEnvironment: vi.fn(() => ({
    id: "env-1",
    label: "Primary environment",
    source: "window-origin",
    target: {
      httpBaseUrl: "http://127.0.0.1:3000/",
      wsBaseUrl: "ws://127.0.0.1:3000/",
    },
    environmentId: EnvironmentId.make("env-1"),
  })),
  readPrimaryEnvironmentDescriptor: vi.fn(() => null),
}));

vi.mock("../remote/api", () => ({
  bootstrapRemoteBearerSession: mockBootstrapRemoteBearerSession,
  fetchRemoteEnvironmentDescriptor: mockFetchRemoteEnvironmentDescriptor,
  fetchRemoteSessionState: mockFetchRemoteSessionState,
  isRemoteEnvironmentAuthHttpError: mockIsRemoteEnvironmentAuthHttpError,
  isRemoteEnvironmentUnreachableError: mockIsRemoteEnvironmentUnreachableError,
  resolveRemoteWebSocketConnectionUrl: mockResolveRemoteWebSocketConnectionUrl,
}));

vi.mock("./catalog", () => ({
  getSavedEnvironmentRecord: (environmentId: EnvironmentId) =>
    withUserDisconnect(mockGetSavedEnvironmentRecord(environmentId)),
  hasSavedEnvironmentRegistryHydrated: vi.fn(() => true),
  keepUserDisconnect: <T>(record: T) => record,
  listSavedEnvironmentRecords: () => mockListSavedEnvironmentRecords().map(withUserDisconnect),
  persistSavedEnvironmentDirectRoutes: vi.fn(async () => false),
  persistSavedEnvironmentRecord: vi.fn(),
  readSavedEnvironmentBearerToken: mockReadSavedEnvironmentBearerToken,
  removeSavedEnvironmentBearerToken: mockRemoveSavedEnvironmentBearerToken,
  useSavedEnvironmentRegistryStore: {
    subscribe: mockSavedEnvironmentRegistrySubscribe,
    getState: () => ({
      upsert: vi.fn(),
      remove: vi.fn(),
      markConnected: vi.fn(),
      rename: vi.fn(),
      setDisconnectedByUser: (environmentId: EnvironmentId, disconnected: boolean) => {
        if (disconnected) disconnectedByUser.add(environmentId);
        else disconnectedByUser.delete(environmentId);
      },
    }),
  },
  useSavedEnvironmentRuntimeStore: {
    getState: () => ({
      byId: savedEnvironmentRuntimeById,
      ensure: vi.fn(),
      patch: (environmentId: EnvironmentId, patch: Record<string, unknown>) => {
        savedEnvironmentRuntimeById[environmentId] = {
          ...savedEnvironmentRuntimeById[environmentId],
          ...patch,
        };
      },
      clear: vi.fn(),
    }),
  },
  waitForSavedEnvironmentRegistryHydration: mockWaitForSavedEnvironmentRegistryHydration,
  writeSavedEnvironmentBearerToken: mockWriteSavedEnvironmentBearerToken,
}));

vi.mock("./connection", () => ({
  createEnvironmentConnection: mockCreateEnvironmentConnection,
}));

vi.mock("../../rpc/wsRpcClient", () => ({
  createWsRpcClient: mockCreateWsRpcClient,
}));

vi.mock("../../rpc/wsTransport", () => ({
  WsTransport: MockWsTransport,
}));

vi.mock("~/composerDraftStore", () => ({
  markPromotedDraftThreadByRef: vi.fn(),
  markPromotedDraftThreadsByRef: vi.fn(),
  useComposerDraftStore: {
    getState: () => ({
      draftsByThreadKey: {},
      getDraftThreadByRef: vi.fn(() => null),
      listDraftThreadKeys: vi.fn(() => []),
      clearDraftThread: vi.fn(),
    }),
  },
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: vi.fn(() => ({
    persistence: {
      setSavedEnvironmentRegistry: vi.fn(async () => undefined),
    },
  })),
}));

vi.mock("~/lib/terminalStateCleanup", () => ({
  collectActiveTerminalThreadIds: vi.fn(() => []),
}));

vi.mock("~/orchestrationEventEffects", () => ({
  deriveOrchestrationBatchEffects: vi.fn(() => ({
    promotedThreadRefs: [],
    invalidatedProviderState: false,
  })),
}));

vi.mock("~/lib/projectReactQuery", () => ({
  projectQueryKeys: {
    all: ["projects"],
  },
}));

vi.mock("~/lib/providerReactQuery", () => ({
  providerQueryKeys: {
    all: ["providers"],
  },
}));

vi.mock("~/store", () => ({
  useStore: {
    getState: () => ({
      get activeEnvironmentId() {
        return activeEnvironmentId;
      },
      environmentStateById: {},
      removeEnvironmentState: mockRemoveEnvironmentState,
      syncServerShellSnapshot: mockSyncServerShellSnapshot,
      syncServerThreadDetail: vi.fn(),
      removeServerThreadDetail: vi.fn(),
      applyServerShellEvent: vi.fn(),
    }),
  },
  deferStoreNotifications: (write: () => void) => write(),
  selectProjectsAcrossEnvironments: vi.fn(() => []),
  selectSidebarThreadSummaryByRef: vi.fn(() => null),
  selectThreadByRef: vi.fn(() => null),
  selectThreadShellByRef: vi.fn(() => null),
  selectThreadShellsAcrossEnvironments: vi.fn(() => []),
  selectThreadsAcrossEnvironments: vi.fn(() => []),
}));

vi.mock("~/terminalStateStore", () => ({
  useTerminalStateStore: {
    getState: () => ({
      applyTerminalEvent: vi.fn(),
      removeTerminalState: vi.fn(),
      clearTerminalSelection: vi.fn(),
      terminalStateByThreadKey: {},
      removeOrphanedTerminalStates: vi.fn(),
    }),
  },
}));

vi.mock("~/uiStateStore", () => ({
  useUiStateStore: {
    getState: () => ({
      clearThreadUi: vi.fn(),
      syncThread: vi.fn(),
      syncProjects: vi.fn(),
      syncThreads: vi.fn(),
      seenThreadOverlays: {},
      doneThreadOverlays: {},
      syncPromotedDraftThreadRefs: vi.fn(),
    }),
  },
}));

const savedRecord = {
  environmentId: EnvironmentId.make("env-saved"),
  label: "Remote environment",
  httpBaseUrl: "https://remote.example.test/",
  wsBaseUrl: "wss://remote.example.test/",
};

const relayRecord = {
  ...savedRecord,
  wsBaseUrl: "wss://relay.example.test/v2/hosts/host-1/connect",
  relay: {
    version: 2 as const,
    relayOrigin: "https://relay.example.test",
    hostId: "host-1",
    deviceId: "device-1",
    hostPublicKey: "pk-1",
  },
};

/** What a request to a computer that is asleep fails with. */
const UNREACHABLE = new Error("Failed to fetch remote auth endpoint (Failed to fetch).");
/** What a computer that no longer accepts the saved sign-in answers. */
const REFUSED = Object.assign(new Error("Unauthorized"), { status: 401 });

const configSnapshot = {
  environment: {
    environmentId: savedRecord.environmentId,
    label: "Remote environment",
  },
};

function createClient() {
  return {
    isHeartbeatFresh: () => true,
    dispose: vi.fn(async () => undefined),
    reconnect: vi.fn(async () => undefined),
    server: {
      getConfig: vi.fn(async () => configSnapshot),
      subscribeConfig: vi.fn(() => () => undefined),
      subscribeLifecycle: vi.fn(() => () => undefined),
      subscribeAuthAccess: vi.fn(() => () => undefined),
      refreshProviders: vi.fn(async () => undefined),
      upsertKeybinding: vi.fn(async () => undefined),
      getSettings: vi.fn(async () => undefined),
      updateSettings: vi.fn(async () => undefined),
    },
    orchestration: {
      subscribeShell: vi.fn(() => () => undefined),
      subscribeThread: vi.fn(() => () => undefined),
      dispatchCommand: vi.fn(async () => undefined),
      getTurnDiff: vi.fn(async () => undefined),
      getFullThreadDiff: vi.fn(async () => undefined),
    },
    terminal: {
      open: vi.fn(async () => undefined),
      write: vi.fn(async () => undefined),
      resize: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
      restart: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      onEvent: vi.fn(() => () => undefined),
    },
    projects: {
      searchEntries: vi.fn(async () => []),
      writeFile: vi.fn(async () => undefined),
    },
    shell: {
      openInEditor: vi.fn(async () => undefined),
    },
    git: {
      pull: vi.fn(async () => undefined),
      refreshStatus: vi.fn(async () => undefined),
      onStatus: vi.fn(() => () => undefined),
      runStackedAction: vi.fn(async () => ({})),
      generateCommitMessage: vi.fn(async () => ({ subject: "test", body: "", message: "test" })),
      listBranches: vi.fn(async () => []),
      createWorktree: vi.fn(async () => undefined),
      removeWorktree: vi.fn(async () => undefined),
      createBranch: vi.fn(async () => undefined),
      checkout: vi.fn(async () => undefined),
      init: vi.fn(async () => undefined),
      resolvePullRequest: vi.fn(async () => undefined),
      preparePullRequestThread: vi.fn(async () => undefined),
    },
    relay: {
      directRoutes: vi.fn(async () => ({ routes: [] })),
    },
  };
}

describe("saved environment startup", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.clearAllMocks();

    for (const environmentId of Object.keys(savedEnvironmentRuntimeById)) {
      delete savedEnvironmentRuntimeById[environmentId];
    }
    activeEnvironmentId = null;
    disconnectedByUser.clear();

    transports.length = 0;
    mockResolveRemoteWebSocketConnectionUrl.mockReturnValue("ws://remote.example.test");
    mockRemoveSavedEnvironmentBearerToken.mockResolvedValue(undefined);
    mockFetchRemoteSessionState.mockResolvedValue({
      authenticated: true,
      role: "owner",
    });
    mockFetchRemoteEnvironmentDescriptor.mockResolvedValue(configSnapshot.environment);
    mockIsRemoteEnvironmentUnreachableError.mockImplementation(
      (error: unknown) => error === UNREACHABLE,
    );
    mockIsRemoteEnvironmentAuthHttpError.mockImplementation((error: unknown) => error === REFUSED);
    mockGetSavedEnvironmentRecord.mockImplementation((environmentId: EnvironmentId) =>
      environmentId === savedRecord.environmentId ? savedRecord : null,
    );
    mockListSavedEnvironmentRecords.mockReturnValue([savedRecord]);
    mockSavedEnvironmentRegistrySubscribe.mockReturnValue(() => undefined);
    mockWaitForSavedEnvironmentRegistryHydration.mockResolvedValue(undefined);
    mockReadSavedEnvironmentBearerToken.mockResolvedValue("saved-bearer-token");
    mockCreateWsRpcClient.mockImplementation(() => createClient());
    mockCreateEnvironmentConnection.mockImplementation((input) => {
      if (input.kind === "saved") {
        queueMicrotask(() => {
          input.onConfigEvent?.({ version: 1, type: "snapshot", config: configSnapshot });
        });
      }

      return {
        kind: input.kind,
        environmentId: input.knownEnvironment.environmentId,
        knownEnvironment: input.knownEnvironment,
        client: input.client,
        ensureBootstrapped: vi.fn(async () => undefined),
        reconnect: vi.fn(async () => undefined),
        dispose: vi.fn(async () => undefined),
      };
    });
  });

  afterEach(async () => {
    const { resetEnvironmentServiceForTests } = await import("./service");
    await resetEnvironmentServiceForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("uses the initial config snapshot instead of issuing an extra getConfig call", async () => {
    const { startEnvironmentConnectionService, resetEnvironmentServiceForTests } =
      await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.runAllTimersAsync();

    const savedConnectionCall = mockCreateEnvironmentConnection.mock.calls.find(
      ([input]) => input.kind === "saved",
    );
    expect(savedConnectionCall).toBeDefined();

    const savedClient = savedConnectionCall?.[0]?.client;
    expect(savedClient.server.getConfig).not.toHaveBeenCalled();
    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(1);

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("keeps the stored config current as live provider statuses arrive", async () => {
    const { startEnvironmentConnectionService, resetEnvironmentServiceForTests } =
      await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.runAllTimersAsync();

    const savedConnectionInput = mockCreateEnvironmentConnection.mock.calls.find(
      ([input]) => input.kind === "saved",
    )?.[0];
    const providers = [{ instanceId: "codex", status: "ready" }];
    savedConnectionInput.onConfigEvent({
      version: 1,
      type: "providerStatuses",
      payload: { providers },
    });

    expect(savedEnvironmentRuntimeById[savedRecord.environmentId]?.serverConfig).toEqual({
      ...configSnapshot,
      providers,
    });

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("treats the active environment as the backend when the app has none of its own", async () => {
    const { getPrimaryKnownEnvironment } = await import("../primary");
    const {
      startEnvironmentConnectionService,
      readBackendEnvironmentConnection,
      resetEnvironmentServiceForTests,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.runAllTimersAsync();

    // The hosted app serves no backend of its own; the paired environment the
    // user is looking at answers settings and provider calls instead.
    vi.mocked(getPrimaryKnownEnvironment).mockReturnValue(null);
    activeEnvironmentId = savedRecord.environmentId;

    expect(readBackendEnvironmentConnection()?.environmentId).toBe(savedRecord.environmentId);

    activeEnvironmentId = null;
    expect(readBackendEnvironmentConnection()).toBeNull();

    stop();
    await resetEnvironmentServiceForTests();
  });

  it("coalesces hydration and registry sync so the initial saved connection only starts once", async () => {
    let finishHydration!: () => void;
    let finishTokenRead!: (token: string) => void;

    mockWaitForSavedEnvironmentRegistryHydration.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishHydration = () => resolve();
        }),
    );
    mockReadSavedEnvironmentBearerToken.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          finishTokenRead = resolve;
        }),
    );

    const { startEnvironmentConnectionService, resetEnvironmentServiceForTests } =
      await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    const registryListener = mockSavedEnvironmentRegistrySubscribe.mock.calls[0]?.[0];
    expect(registryListener).toBeTypeOf("function");

    registryListener?.();
    finishHydration();
    await vi.waitFor(() => {
      expect(mockReadSavedEnvironmentBearerToken).toHaveBeenCalledTimes(1);
    });

    finishTokenRead("saved-bearer-token");
    await vi.runAllTimersAsync();

    const savedConnectionCalls = mockCreateEnvironmentConnection.mock.calls.filter(
      ([input]) => input.kind === "saved",
    );
    expect(savedConnectionCalls).toHaveLength(1);
    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(1);

    stop();
    await resetEnvironmentServiceForTests();
  });
  it("keeps checking a computer that was asleep at startup and connects once it answers", async () => {
    mockFetchRemoteSessionState.mockRejectedValueOnce(UNREACHABLE);
    mockFetchRemoteEnvironmentDescriptor.mockRejectedValueOnce(UNREACHABLE);
    const { startEnvironmentConnectionService, readEnvironmentConnection } =
      await import("./service");

    const start = Date.now();
    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(200);
    expect(readEnvironmentConnection(savedRecord.environmentId)).toBeNull();
    expect(savedEnvironmentRuntimeById[savedRecord.environmentId]).toMatchObject({
      connectionState: "disconnected",
      lastError:
        "Can't reach Remote environment. It may be asleep, off, or offline. Threadlines will connect when it's back.",
    });

    expect(savedEnvironmentRuntimeById[savedRecord.environmentId]?.nextRetryAtMs).toBe(
      start + 1_000,
    );
    // Still asleep at the first check.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mockFetchRemoteEnvironmentDescriptor).toHaveBeenCalledTimes(1);
    expect(readEnvironmentConnection(savedRecord.environmentId)).toBeNull();

    expect(savedEnvironmentRuntimeById[savedRecord.environmentId]?.nextRetryAtMs).toBe(
      start + 3_000,
    );
    // Awake at the next one.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(mockFetchRemoteEnvironmentDescriptor).toHaveBeenCalledTimes(2);
    expect(savedEnvironmentRuntimeById[savedRecord.environmentId]?.nextRetryAtMs).toBeNull();
    expect(readEnvironmentConnection(savedRecord.environmentId)).not.toBeNull();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(mockFetchRemoteEnvironmentDescriptor).toHaveBeenCalledTimes(2);
    stop();
  });

  it("slows direct checks after 15 minutes and an hour, then pauses until a chat opens", async () => {
    const { environmentId } = savedRecord;
    mockFetchRemoteSessionState.mockRejectedValueOnce(UNREACHABLE);
    mockFetchRemoteEnvironmentDescriptor.mockRejectedValue(UNREACHABLE);
    const { startEnvironmentConnectionService, wakeSavedEnvironment, readEnvironmentConnection } =
      await import("./service");
    const minute = 60_000;
    const stop = startEnvironmentConnectionService(new QueryClient());
    const state = () => savedEnvironmentRuntimeById[environmentId];

    // Checks land at 1, 3, 7, 15, 31, 61, ... seconds.
    await vi.advanceTimersByTimeAsync(15 * minute + 1_000);
    expect(state()?.nextRetryAtMs).toBe(Date.now() + 5 * minute);
    await vi.advanceTimersByTimeAsync(45 * minute);
    expect(state()?.nextRetryAtMs).toBe(Date.now() + 30 * minute);
    mockFetchRemoteEnvironmentDescriptor.mockClear();
    await vi.advanceTimersByTimeAsync(23 * 60 * minute);
    expect(mockFetchRemoteEnvironmentDescriptor).toHaveBeenCalledTimes(45);
    expect(state()).toMatchObject({
      connectionState: "disconnected",
      retriesPaused: true,
      nextRetryAtMs: null,
      waitingToReconnect: false,
      lastError: null,
    });
    // A different computer connecting also updates the registry.
    mockSavedEnvironmentRegistrySubscribe.mock.calls[0]?.[0]();
    await vi.advanceTimersByTimeAsync(24 * 60 * minute);
    expect(mockFetchRemoteEnvironmentDescriptor).toHaveBeenCalledTimes(45);
    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(1);

    wakeSavedEnvironment(environmentId);
    wakeSavedEnvironment(environmentId);
    await vi.advanceTimersByTimeAsync(200);
    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(2);
    expect(readEnvironmentConnection(environmentId)).not.toBeNull();
    expect(state()?.retriesPaused).toBe(false);
    stop();
  });

  it("wakes a paused computer on network return and respects Disconnect", async () => {
    const { environmentId } = savedRecord;
    const {
      startEnvironmentConnectionService,
      disconnectSavedEnvironmentByUser,
      wakeSavedEnvironment,
    } = await import("./service");
    const network = new EventTarget();
    vi.stubGlobal("window", network);
    vi.stubGlobal("document", new EventTarget());
    mockFetchRemoteSessionState.mockRejectedValueOnce(UNREACHABLE);
    mockFetchRemoteEnvironmentDescriptor.mockRejectedValue(UNREACHABLE);
    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(savedEnvironmentRuntimeById[environmentId]?.retriesPaused).toBe(true);
    network.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(200);
    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(2);
    await disconnectSavedEnvironmentByUser(environmentId);
    network.dispatchEvent(new Event("online"));
    wakeSavedEnvironment(environmentId);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(2);
    stop();
  });

  it("wakes only the computer on screen after a long sleep without an online event", async () => {
    const { startEnvironmentConnectionService } = await import("./service");
    const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("document", page);
    mockFetchRemoteSessionState.mockRejectedValue(UNREACHABLE);
    mockFetchRemoteEnvironmentDescriptor.mockRejectedValue(UNREACHABLE);
    const stop = startEnvironmentConnectionService(new QueryClient(), {
      getForegroundEnvironmentId: () => activeEnvironmentId,
    });
    await vi.advanceTimersByTimeAsync(200);
    const resumeAfter = (ms: number) => {
      page.visibilityState = "hidden";
      page.dispatchEvent(new Event("visibilitychange"));
      vi.setSystemTime(Date.now() + ms);
      page.visibilityState = "visible";
      page.dispatchEvent(new Event("visibilitychange"));
    };
    const day = 24 * 60 * 60_000;
    resumeAfter(day);
    expect(savedEnvironmentRuntimeById[savedRecord.environmentId]?.retriesPaused).toBe(true);
    activeEnvironmentId = savedRecord.environmentId;
    resumeAfter(10_000);
    await vi.advanceTimersByTimeAsync(200);
    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(1);
    resumeAfter(day);
    await vi.advanceTimersByTimeAsync(200);
    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(2);
    expect(savedEnvironmentRuntimeById[savedRecord.environmentId]).toMatchObject({
      retriesPaused: false,
      waitingToReconnect: true,
    });
    stop();
  });

  it("allows a new pairing to replace a paused connection before requesting a socket URL", async () => {
    vi.stubGlobal("window", { location: { origin: "https://app.example.test" } });
    const { environmentId } = savedRecord;
    savedEnvironmentRuntimeById[environmentId] = { retriesPaused: true };
    mockBootstrapRemoteBearerSession.mockResolvedValueOnce({ sessionToken: "new", role: "owner" });
    mockWriteSavedEnvironmentBearerToken.mockResolvedValueOnce(true);
    const { addSavedEnvironment } = await import("./service");
    await addSavedEnvironment({
      label: savedRecord.label,
      host: savedRecord.httpBaseUrl,
      pairingCode: "123456",
    });
    await expect(transports.at(-1)!.url()).resolves.toBe("ws://remote.example.test");
    expect(savedEnvironmentRuntimeById[environmentId]?.retriesPaused).toBe(false);
  });

  it("wakes a retrying SSH socket on network return and a paused one on chat open", async () => {
    const { environmentId } = savedRecord;
    const desktopSsh = { alias: "test", hostname: "remote.example.test", port: 22 };
    const record = { ...savedRecord, desktopSsh };
    mockGetSavedEnvironmentRecord.mockImplementation((id) =>
      id === environmentId ? record : null,
    );
    mockListSavedEnvironmentRecords.mockReturnValue([record]);
    const bridge = {
      ensureSshEnvironment: vi.fn(async () => ({ ...record, target: desktopSsh })),
      resumeSshEnvironment: vi.fn(async () => ({
        status: "ready",
        environment: { ...record, target: desktopSsh, pairingToken: null },
      })),
      fetchSshSessionState: vi.fn(async () => ({ authenticated: true, role: "owner" })),
      disconnectSshEnvironment: vi.fn(),
    };
    const network = Object.assign(new EventTarget(), { desktopBridge: bridge });
    vi.stubGlobal("window", network);
    vi.stubGlobal("document", new EventTarget());
    const { startEnvironmentConnectionService, wakeSavedEnvironment, readEnvironmentConnection } =
      await import("./service");
    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(200);
    const connection = readEnvironmentConnection(environmentId)!;
    const { handlers } = transports.at(-1)!;
    handlers.onError("Offline");
    handlers.getRetryDelayMs(1_000);
    network.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(200);
    expect(connection.reconnect).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(savedEnvironmentRuntimeById[environmentId]?.retriesPaused).toBe(true);
    expect(bridge.disconnectSshEnvironment).not.toHaveBeenCalled();
    wakeSavedEnvironment(environmentId);
    await vi.advanceTimersByTimeAsync(200);
    expect(bridge.fetchSshSessionState).toHaveBeenCalledTimes(2);
    expect(savedEnvironmentRuntimeById[environmentId]?.retriesPaused).toBe(false);
    stop();
  });

  it("slows an existing socket, wakes it on chat open and drops it at the deadline", async () => {
    const { environmentId } = savedRecord;
    const { reconnectSavedEnvironment, wakeSavedEnvironment, readEnvironmentConnection } =
      await import("./service");
    await reconnectSavedEnvironment(environmentId);
    const { handlers } = transports.at(-1)!;
    const connection = readEnvironmentConnection(environmentId)!;
    const retry = () => {
      handlers.onError("Can't reach the computer.");
      const delay = handlers.getRetryDelayMs(1_000);
      handlers.onRetryScheduled(delay);
      return delay;
    };
    expect(retry()).toBe(1_000);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(retry()).toBe(30 * 60_000);
    wakeSavedEnvironment(environmentId);
    expect(connection.reconnect).toHaveBeenCalledOnce();
    expect(retry()).toBe(30 * 60_000);
    handlers.onOpen();
    expect(retry()).toBe(1_000);
    await vi.advanceTimersByTimeAsync(23 * 60 * 60_000);
    expect(connection.dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(connection.dispose).toHaveBeenCalledOnce();
    expect(readEnvironmentConnection(environmentId)).toBeNull();
    expect(savedEnvironmentRuntimeById[environmentId]?.retriesPaused).toBe(true);
  });

  it("listens once through relay retries and wakes on a host notification after the pause", async () => {
    const { environmentId } = relayRecord;
    mockGetSavedEnvironmentRecord.mockReturnValue(relayRecord);
    mockReadSavedEnvironmentBearerToken.mockResolvedValue(
      JSON.stringify({
        v: 2,
        deviceSecret: "test-secret",
        deviceKey: { publicKey: "test-public", privateKey: "test-private" },
      }),
    );
    const watches: TestWatch[] = [];
    class TestWatch extends EventTarget {
      constructor(
        readonly url: URL,
        readonly protocols: string[],
      ) {
        super();
        watches.push(this);
      }
      close = vi.fn();
    }
    vi.stubGlobal("WebSocket", TestWatch);
    const { reconnectSavedEnvironment, wakeSavedEnvironment, disconnectSavedEnvironmentByUser } =
      await import("./service");
    await reconnectSavedEnvironment(environmentId);
    const offline = () =>
      transports
        .at(-1)!
        .handlers.onClose?.({ code: 4006, reason: "Offline" }, { intentional: false });
    offline();
    await vi.advanceTimersByTimeAsync(30_000);
    offline();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    offline();
    expect(savedEnvironmentRuntimeById[environmentId]?.nextRetryAtMs).toBe(
      Date.now() + 30 * 60_000,
    );
    wakeSavedEnvironment(environmentId);
    await vi.advanceTimersByTimeAsync(1);
    expect(transports).toHaveLength(4);
    offline();
    // The laptop sleeps through its next retry.
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(transports).toHaveLength(4);
    expect(savedEnvironmentRuntimeById[environmentId]?.retriesPaused).toBe(true);
    expect(watches).toHaveLength(1);
    expect(watches[0]!.url.href).toBe(
      "wss://relay.example.test/v2/hosts/host-1/devices/device-1/watch-online",
    );
    expect(watches[0]!.protocols).toEqual(["threadlines-relay", "threadlines-token.test-secret"]);
    // Restore a lost listener once even when there are no scheduled retries.
    watches[0]!.dispatchEvent(new Event("open"));
    watches[0]!.dispatchEvent(new Event("close"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(watches).toHaveLength(2);
    expect(transports).toHaveLength(4);
    const restored = watches[1]!;
    restored.dispatchEvent(new Event("open"));
    restored.dispatchEvent(new MessageEvent("message", { data: "host.online" }));
    await vi.advanceTimersByTimeAsync(1);
    expect(transports).toHaveLength(5);
    expect(savedEnvironmentRuntimeById[environmentId]?.retriesPaused).toBe(false);
    // The host's control socket can be alive even when the desktop doesn't
    // answer the handshake. A real return must still wake it later.
    offline();
    await vi.advanceTimersByTimeAsync(1);
    expect(watches).toHaveLength(2);
    expect(restored.close).not.toHaveBeenCalled();
    restored.dispatchEvent(new MessageEvent("message", { data: "host.online" }));
    await vi.advanceTimersByTimeAsync(1);
    expect(transports).toHaveLength(6);
    transports.at(-1)!.handlers.onOpen();
    expect(restored.close).toHaveBeenCalledOnce();
    offline();
    await vi.advanceTimersByTimeAsync(1);
    expect(watches).toHaveLength(3);
    // Losing a working watch doesn't create its own reconnect loop.
    watches[2]!.dispatchEvent(new Event("open"));
    watches[2]!.dispatchEvent(new Event("close"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(watches).toHaveLength(3);
    offline();
    await vi.advanceTimersByTimeAsync(1);
    expect(watches).toHaveLength(4);
    watches[3]!.dispatchEvent(new MessageEvent("message", { data: "watch.replaced" }));
    expect(savedEnvironmentRuntimeById[environmentId]).toMatchObject({
      replacedByAnotherWindow: false,
      waitingToReconnect: true,
    });
    await disconnectSavedEnvironmentByUser(environmentId);
    expect(watches[3]!.close).toHaveBeenCalledOnce();
    watches[3]!.dispatchEvent(new MessageEvent("message", { data: "host.online" }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transports).toHaveLength(7);
  });

  it.each([4001, 4003, 4004, 4005])("does not lift relay hold %i on chat open", async (code) => {
    const { environmentId } = relayRecord;
    mockGetSavedEnvironmentRecord.mockReturnValue(relayRecord);
    const { reconnectSavedEnvironment, wakeSavedEnvironment, wakeRelayEnvironmentIfHostOnline } =
      await import("./service");
    await reconnectSavedEnvironment(environmentId);
    transports.at(-1)!.handlers.onClose?.({ code, reason: "Held" }, { intentional: false });
    wakeSavedEnvironment(environmentId);
    wakeRelayEnvironmentIfHostOnline(environmentId);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transports).toHaveLength(1);
  });

  const PRIVATE_ROUTE = "ws://192.168.1.20:3773/relay/direct/d";
  const TAILSCALE_ROUTE = "wss://studio.example.ts.net/relay/direct/d";
  const localRecord = {
    ...relayRecord,
    relay: { ...relayRecord.relay, directRoutes: [PRIVATE_ROUTE] },
  };

  /** An https page whose user tapped "Connect on this network" and hasn't answered the browser yet. */
  async function openHttpsPage(records: ReadonlyArray<typeof localRecord>, opened = "visible") {
    mockListSavedEnvironmentRecords.mockReturnValue(records);
    mockGetSavedEnvironmentRecord.mockImplementation((environmentId: EnvironmentId) =>
      records.find((record) => record.environmentId === environmentId),
    );
    mockReadSavedEnvironmentBearerToken.mockResolvedValue(
      JSON.stringify({
        v: 2,
        deviceSecret: "test-secret",
        deviceKey: { publicKey: "test-public", privateKey: "test-private" },
      }),
    );
    const access = Object.assign(new EventTarget(), { state: "prompt" });
    vi.stubGlobal("location", { protocol: "https:" });
    vi.stubGlobal("navigator", {
      onLine: true,
      userAgentData: { brands: [{ brand: "Chromium" }] },
      permissions: { query: async () => access },
    });
    vi.stubGlobal("localStorage", createMemoryStorage());
    vi.stubGlobal("window", new EventTarget());
    const browserPage = Object.assign(new EventTarget(), { visibilityState: opened });
    vi.stubGlobal("document", browserPage);
    (await import("../../localNetworkAccess")).chooseLocalNetwork();
    return {
      showAs: (visibilityState: string) => {
        if (browserPage.visibilityState === visibilityState) return;
        browserPage.visibilityState = visibilityState;
        browserPage.dispatchEvent(new Event("visibilitychange"));
      },
      allow: () => {
        access.state = "granted";
        access.dispatchEvent(new Event("change"));
      },
    };
  }

  /** Two computers with these routes: one connected over the relay, one held at its daily limit. */
  async function startOnRelayAndHeld(routes: string[], opened?: string) {
    const held = { ...localRecord, relay: { ...localRecord.relay, directRoutes: routes } };
    const onRelay = { ...held, environmentId: EnvironmentId.make("env-on-relay") };
    const browserPage = await openHttpsPage([onRelay, held], opened);
    // Its server reports the route, which starts the regular checks for one.
    savedEnvironmentRuntimeById[onRelay.environmentId] = { route: "relay" };
    mockCreateWsRpcClient.mockImplementation(() => ({
      ...createClient(),
      relay: { directRoutes: async () => ({ routes }) },
    }));
    const probeDirectRoutes = vi.fn(async (): Promise<string | null> => PRIVATE_ROUTE);
    vi.doMock("../../rpc/secureRelaySocket", async (importActual) => ({
      ...(await importActual<typeof import("../../rpc/secureRelaySocket")>()),
      probeDirectRoutes,
    }));
    const { localNetworkAccessKnown } = await import("../../localNetworkAccess");
    const { startEnvironmentConnectionService, readEnvironmentConnection } =
      await import("./service");
    const stop = startEnvironmentConnectionService(new QueryClient());
    await localNetworkAccessKnown();
    await vi.advanceTimersByTimeAsync(600);
    const { handlers } = transports.at(-1)!;
    handlers.onClose?.({ code: 4004, reason: "Limit." }, { intentional: false });
    Object.assign(savedEnvironmentRuntimeById[onRelay.environmentId]!, {
      connectionState: "connected",
    });
    const connection = readEnvironmentConnection(onRelay.environmentId)!;
    vi.mocked(connection.reconnect).mockClear();
    return {
      browserPage,
      probeDirectRoutes,
      connection,
      heldIssue: () => savedEnvironmentRuntimeById[held.environmentId]?.relayIssue,
      stop: () => {
        stop();
        vi.doUnmock("../../rpc/secureRelaySocket");
      },
    };
  }

  // The browser's own settings can cover the page while the user allows access.
  it.each([
    ["with the page in view", "visible", "visible"],
    ["while the page is hidden", "visible", "hidden"],
    ["on a page that opened hidden", "hidden", "hidden"],
  ])("uses private routes once access is allowed %s", async (_name, opened, seen) => {
    const { browserPage, probeDirectRoutes, connection, heldIssue, stop } =
      await startOnRelayAndHeld([PRIVATE_ROUTE], opened);

    // Not allowed yet: the checks for a direct route leave the private address alone.
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(probeDirectRoutes).not.toHaveBeenCalled();
    expect(heldIssue()).toBe("limit");

    browserPage.showAs(seen);
    browserPage.allow();
    browserPage.showAs("visible");
    await vi.advanceTimersByTimeAsync(600);
    expect(heldIssue()).toBeNull();
    expect(connection.reconnect).toHaveBeenCalledOnce();
    stop();
  });

  it("checks private routes as soon as a check that began before access was allowed ends", async () => {
    const { browserPage, probeDirectRoutes, connection, heldIssue, stop } =
      await startOnRelayAndHeld([TAILSCALE_ROUTE, PRIVATE_ROUTE]);
    const unanswered: Array<(route: null) => void> = [];
    probeDirectRoutes.mockImplementation(() => new Promise((end) => unanswered.push(end)));
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(unanswered).toHaveLength(2);
    probeDirectRoutes.mockResolvedValue(PRIVATE_ROUTE);

    browserPage.allow();
    for (const end of unanswered) end(null);
    await vi.advanceTimersByTimeAsync(600);

    expect(heldIssue()).toBeNull();
    expect(connection.reconnect).toHaveBeenCalledOnce();
    stop();
  });

  // What a first attempt was doing when the user allowed access, and the computer's route.
  it.each<[string, string, (attempt: (typeof transports)[number]["handlers"]) => void]>([
    ["while it dials", PRIVATE_ROUTE, (attempt) => attempt.onAttempt()],
    ["while it dials", TAILSCALE_ROUTE, (attempt) => attempt.onAttempt()],
    ["between its tries", PRIVATE_ROUTE, (attempt) => attempt.onError("Not answered.")],
    ["while it loads over the relay", PRIVATE_ROUTE, (attempt) => attempt.onOpen()],
  ])("starts an attempt over when access is allowed %s, for %s", async (_name, route, reach) => {
    const relay = { ...localRecord.relay, directRoutes: [route] };
    const browserPage = await openHttpsPage([{ ...localRecord, relay }]);
    // The computer never answers, so each attempt stays under way.
    const client = createClient();
    client.server.getConfig.mockReturnValue(new Promise(() => undefined));
    mockCreateWsRpcClient.mockReturnValue(client);
    const createConnection = mockCreateEnvironmentConnection.getMockImplementation()!;
    const attempts: Array<{ dispose: ReturnType<typeof vi.fn> }> = [];
    mockCreateEnvironmentConnection.mockImplementation((input) => {
      const connection = createConnection({ ...input, onConfigEvent: undefined });
      if (input.kind === "saved") attempts.push(connection);
      return connection;
    });
    const { localNetworkAccessKnown } = await import("../../localNetworkAccess");
    const { startEnvironmentConnectionService, readEnvironmentConnection } =
      await import("./service");
    const stop = startEnvironmentConnectionService(new QueryClient());
    await localNetworkAccessKnown();
    await vi.advanceTimersByTimeAsync(600);
    reach(transports.at(-1)!.handlers);
    expect(readEnvironmentConnection(localRecord.environmentId)).toBeNull();
    expect(attempts).toHaveLength(1);

    browserPage.allow();
    await vi.advanceTimersByTimeAsync(600);

    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.dispose).toHaveBeenCalledOnce();
    stop();
  });

  // A live session that lost its socket: what it's doing, the page, and how many minutes it has
  // tried, when the user allows access. After 15 a page's return alone no longer reconnects it.
  it.each([
    ["while it dials again", "connecting", "visible", 0],
    ["while it dials at the user's request", "connecting", "visible", null],
    ["on a hidden page, between its attempts", "disconnected", "hidden", 20],
  ])(
    "reconnects a session once and in place when allowed %s",
    async (_name, state, seen, tried) => {
      const browserPage = await openHttpsPage([localRecord]);
      mockCreateWsRpcClient.mockReturnValue({ ...createClient(), isHeartbeatFresh: () => false });
      const { localNetworkAccessKnown } = await import("../../localNetworkAccess");
      const { startEnvironmentConnectionService, readEnvironmentConnection } =
        await import("./service");
      const stop = startEnvironmentConnectionService(new QueryClient());
      await localNetworkAccessKnown();
      await vi.advanceTimersByTimeAsync(600);
      const connection = readEnvironmentConnection(localRecord.environmentId)!;
      Object.assign(savedEnvironmentRuntimeById[localRecord.environmentId]!, {
        connectionState: state,
        retryStartedAtMs: tried === null ? null : Date.now() - tried * 60_000,
      });

      browserPage.showAs(seen);
      browserPage.allow();
      browserPage.showAs("visible");
      await vi.advanceTimersByTimeAsync(600);

      expect(connection.reconnect).toHaveBeenCalledOnce();
      expect(connection.dispose).not.toHaveBeenCalled();
      stop();
    },
  );

  it("leaves a computer that refuses the saved sign-in for the user", async () => {
    mockFetchRemoteSessionState.mockRejectedValueOnce(REFUSED);
    const { startEnvironmentConnectionService, readEnvironmentConnection } =
      await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mockFetchRemoteEnvironmentDescriptor).not.toHaveBeenCalled();
    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(1);
    expect(readEnvironmentConnection(savedRecord.environmentId)).toBeNull();
    stop();
  });

  it("says the sign-in ended, not a socket error, when a computer refuses it at startup", async () => {
    // What the transport does with a refused sign-in: it reports the refusal,
    // then every request on the dead session fails with this.
    const defect = new Error("RpcClientDefect: Unknown socket error");
    mockResolveRemoteWebSocketConnectionUrl.mockRejectedValue(REFUSED);
    mockCreateWsRpcClient.mockImplementation(() => {
      const client = createClient();
      client.server.getConfig.mockRejectedValue(defect);
      return client;
    });
    mockCreateEnvironmentConnection.mockImplementationOnce((input) => {
      const transport = transports.at(-1)!;
      void transport.url().catch((error: Error) => transport.handlers.onError(error.message));
      return {
        kind: input.kind,
        environmentId: input.knownEnvironment.environmentId,
        knownEnvironment: input.knownEnvironment,
        client: input.client,
        ensureBootstrapped: vi.fn(async () => undefined),
        reconnect: vi.fn(async () => undefined),
        dispose: vi.fn(async () => undefined),
      };
    });
    const { startEnvironmentConnectionService, readEnvironmentConnection } =
      await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(60_000);

    expect(savedEnvironmentRuntimeById[savedRecord.environmentId]).toMatchObject({
      authState: "requires-auth",
      connectionState: "disconnected",
      role: null,
      lastError: "Your sign-in to Remote environment has ended. Connect again with a new code.",
    });
    expect(readEnvironmentConnection(savedRecord.environmentId)).toBeNull();
    // It waits for the user: nothing keeps asking a computer that said no.
    expect(mockFetchRemoteEnvironmentDescriptor).not.toHaveBeenCalled();
    expect(mockResolveRemoteWebSocketConnectionUrl).toHaveBeenCalledTimes(1);
    // A refusal can also mean that computer couldn't check it just then.
    expect(mockRemoveSavedEnvironmentBearerToken).not.toHaveBeenCalled();
    stop();
  });

  it("clears the retry time when a ticket request fails before the socket opens", async () => {
    const { reconnectSavedEnvironment } = await import("./service");
    const { environmentId } = savedRecord;
    await reconnectSavedEnvironment(environmentId);
    const { handlers } = transports.at(-1)!;
    handlers.onRetryScheduled(1_000);
    expect(savedEnvironmentRuntimeById[environmentId]?.nextRetryAtMs).toBe(Date.now() + 1_000);

    await vi.advanceTimersByTimeAsync(1_000);
    handlers.onError("The computer refused the connection.");
    expect(savedEnvironmentRuntimeById[environmentId]).toMatchObject({
      connectionState: "error",
      nextRetryAtMs: null,
    });

    handlers.onRetryScheduled(2_000);
    expect(savedEnvironmentRuntimeById[environmentId]?.nextRetryAtMs).toBe(Date.now() + 2_000);
  });

  it("drops the connection and says why when a sign-in ends while connected", async () => {
    const { startEnvironmentConnectionService, readEnvironmentConnection } =
      await import("./service");
    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readEnvironmentConnection(savedRecord.environmentId)).not.toBeNull();

    // The socket dropped, and asking for a new one is refused.
    mockResolveRemoteWebSocketConnectionUrl.mockRejectedValue(REFUSED);
    const transport = transports.at(-1)!;
    await expect(transport.url()).rejects.toBe(REFUSED);
    transport.handlers.onError("Unauthorized request.");
    await vi.advanceTimersByTimeAsync(5_000);

    expect(readEnvironmentConnection(savedRecord.environmentId)).toBeNull();
    expect(savedEnvironmentRuntimeById[savedRecord.environmentId]).toMatchObject({
      authState: "requires-auth",
      connectionState: "disconnected",
      lastError: "Your sign-in to Remote environment has ended. Connect again with a new code.",
    });
    stop();
  });

  it("ignores a refusal of the old sign-in once the computer was paired again", async () => {
    const { startEnvironmentConnectionService, readEnvironmentConnection } =
      await import("./service");
    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(5_000);

    // The old request is still out when the new pairing lands, over the relay.
    mockResolveRemoteWebSocketConnectionUrl.mockImplementation(async () => {
      mockGetSavedEnvironmentRecord.mockReturnValue({
        ...savedRecord,
        relay: { version: 2, relayOrigin: "https://relay.test", hostId: "h", deviceId: "d" },
      });
      throw REFUSED;
    });
    await expect(transports.at(-1)!.url()).rejects.toBe(REFUSED);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(readEnvironmentConnection(savedRecord.environmentId)).not.toBeNull();
    expect(savedEnvironmentRuntimeById[savedRecord.environmentId]?.authState).not.toBe(
      "requires-auth",
    );
    stop();
  });

  it("does not start checking when the user disconnects while the first attempt is out", async () => {
    let failSessionFetch!: (error: Error) => void;
    mockFetchRemoteSessionState.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failSessionFetch = reject;
        }),
    );
    const { startEnvironmentConnectionService, disconnectSavedEnvironment } =
      await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(200);
    await disconnectSavedEnvironment(savedRecord.environmentId);
    failSessionFetch(UNREACHABLE);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mockFetchRemoteEnvironmentDescriptor).not.toHaveBeenCalled();
    stop();
  });

  it("leaves a computer being checked alone when other saved computers change", async () => {
    mockFetchRemoteSessionState.mockRejectedValueOnce(UNREACHABLE);
    mockFetchRemoteEnvironmentDescriptor.mockRejectedValue(UNREACHABLE);
    const { startEnvironmentConnectionService } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(200);
    const registryListener = mockSavedEnvironmentRegistrySubscribe.mock.calls[0]?.[0];
    registryListener?.();
    await vi.advanceTimersByTimeAsync(200);

    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(1);
    stop();
  });

  it("does not reconnect again when Connect wins the race with a check", async () => {
    mockFetchRemoteSessionState.mockRejectedValueOnce(UNREACHABLE);
    let answerCheck!: () => void;
    mockFetchRemoteEnvironmentDescriptor.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerCheck = () => resolve(configSnapshot.environment);
        }),
    );
    const {
      startEnvironmentConnectionService,
      reconnectSavedEnvironment,
      readEnvironmentConnection,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(1_200);
    expect(mockFetchRemoteEnvironmentDescriptor).toHaveBeenCalledTimes(1);

    await reconnectSavedEnvironment(savedRecord.environmentId);
    answerCheck();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(readEnvironmentConnection(savedRecord.environmentId)?.reconnect).not.toHaveBeenCalled();
    expect(mockFetchRemoteEnvironmentDescriptor).toHaveBeenCalledTimes(1);
    stop();
  });
  it("takes back its promise to reconnect when the user disconnects a computer being checked", async () => {
    mockFetchRemoteSessionState.mockRejectedValueOnce(UNREACHABLE);
    const { startEnvironmentConnectionService, disconnectSavedEnvironment } =
      await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(200);
    await disconnectSavedEnvironment(savedRecord.environmentId);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mockFetchRemoteEnvironmentDescriptor).not.toHaveBeenCalled();
    expect(savedEnvironmentRuntimeById[savedRecord.environmentId]?.lastError).toBeNull();
    expect(savedEnvironmentRuntimeById[savedRecord.environmentId]?.nextRetryAtMs).toBeNull();
    stop();
  });

  it("does not start checking when the user disconnects while a failed attempt cleans up", async () => {
    mockFetchRemoteSessionState.mockRejectedValueOnce(UNREACHABLE);
    let finishCleanup!: () => void;
    const createConnection = mockCreateEnvironmentConnection.getMockImplementation()!;
    let slowedSavedCleanup = false;
    mockCreateEnvironmentConnection.mockImplementation((input) => {
      const connection = createConnection(input);
      if (input.kind !== "saved" || slowedSavedCleanup) return connection;
      slowedSavedCleanup = true;
      return {
        ...connection,
        dispose: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              finishCleanup = resolve;
            }),
        ),
      };
    });
    const { startEnvironmentConnectionService, disconnectSavedEnvironment } =
      await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(200);
    await disconnectSavedEnvironment(savedRecord.environmentId);
    finishCleanup();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mockFetchRemoteEnvironmentDescriptor).not.toHaveBeenCalled();
    stop();
  });

  it("keeps checking after a newer attempt even when an older, disconnected one fails late", async () => {
    let failFirstAttempt!: (error: Error) => void;
    mockFetchRemoteSessionState
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failFirstAttempt = reject;
          }),
      )
      .mockRejectedValueOnce(UNREACHABLE);
    mockFetchRemoteEnvironmentDescriptor.mockRejectedValue(UNREACHABLE);
    const {
      startEnvironmentConnectionService,
      disconnectSavedEnvironment,
      reconnectSavedEnvironment,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(200);
    await disconnectSavedEnvironment(savedRecord.environmentId);
    await reconnectSavedEnvironment(savedRecord.environmentId).catch(() => undefined);
    failFirstAttempt(UNREACHABLE);
    await vi.advanceTimersByTimeAsync(1_200);

    expect(mockFetchRemoteEnvironmentDescriptor).toHaveBeenCalled();
    stop();
  });
  it("leaves a newer connection alone when an older, disconnected attempt fails late", async () => {
    let failFirstAttempt!: (error: Error) => void;
    mockFetchRemoteSessionState.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failFirstAttempt = reject;
        }),
    );
    const {
      startEnvironmentConnectionService,
      disconnectSavedEnvironment,
      reconnectSavedEnvironment,
      readEnvironmentConnection,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(200);
    await disconnectSavedEnvironment(savedRecord.environmentId);
    await reconnectSavedEnvironment(savedRecord.environmentId);
    const connected = readEnvironmentConnection(savedRecord.environmentId);
    failFirstAttempt(UNREACHABLE);
    await vi.advanceTimersByTimeAsync(200);

    expect(readEnvironmentConnection(savedRecord.environmentId)).toBe(connected);
    expect(connected?.dispose).not.toHaveBeenCalled();
    stop();
  });
  it("stays disconnected until the user connects it again", async () => {
    mockFetchRemoteSessionState.mockRejectedValueOnce(UNREACHABLE);
    const {
      startEnvironmentConnectionService,
      disconnectSavedEnvironmentByUser,
      reconnectSavedEnvironment,
      readEnvironmentConnection,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(200);
    expect(savedEnvironmentRuntimeById[savedRecord.environmentId]?.waitingToReconnect).toBe(true);

    await disconnectSavedEnvironmentByUser(savedRecord.environmentId);
    expect(savedEnvironmentRuntimeById[savedRecord.environmentId]?.waitingToReconnect).toBe(false);
    expect(disconnectedByUser.has(savedRecord.environmentId)).toBe(true);
    // Its threads leave the app with it.
    expect(mockRemoveEnvironmentState).toHaveBeenCalledWith(savedRecord.environmentId);
    // Another saved computer connecting, or a rename, does not undo it.
    mockSavedEnvironmentRegistrySubscribe.mock.calls[0]?.[0]?.();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mockFetchRemoteEnvironmentDescriptor).not.toHaveBeenCalled();
    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(1);

    await reconnectSavedEnvironment(savedRecord.environmentId);
    expect(readEnvironmentConnection(savedRecord.environmentId)).not.toBeNull();
    expect(disconnectedByUser.has(savedRecord.environmentId)).toBe(false);
    stop();
  });

  it("leaves a computer disconnected in an earlier launch alone until it's connected", async () => {
    const { environmentId } = savedRecord;
    disconnectedByUser.add(environmentId);
    const {
      startEnvironmentConnectionService,
      reconnectSavedEnvironment,
      readEnvironmentConnection,
      wakeSavedEnvironment,
    } = await import("./service");
    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(60_000);
    wakeSavedEnvironment(environmentId);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mockFetchRemoteSessionState).not.toHaveBeenCalled();
    expect(readEnvironmentConnection(environmentId)).toBeNull();

    await reconnectSavedEnvironment(environmentId);
    expect(readEnvironmentConnection(environmentId)).not.toBeNull();
    stop();
  });

  it("lets go of a computer another tab disconnected", async () => {
    const { environmentId } = savedRecord;
    const { startEnvironmentConnectionService, readEnvironmentConnection } =
      await import("./service");
    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(200);
    const connection = readEnvironmentConnection(environmentId);
    expect(connection).not.toBeNull();

    disconnectedByUser.add(environmentId);
    mockSavedEnvironmentRegistrySubscribe.mock.calls[0]?.[0]?.();
    await vi.advanceTimersByTimeAsync(200);
    expect(connection?.dispose).toHaveBeenCalled();
    expect(readEnvironmentConnection(environmentId)).toBeNull();
    expect(mockRemoveEnvironmentState).toHaveBeenCalledWith(environmentId);
    stop();
  });

  it("stays disconnected when another tab disconnects it while this one is still connecting", async () => {
    const { environmentId } = savedRecord;
    const { startEnvironmentConnectionService, readEnvironmentConnection } =
      await import("./service");
    let answer!: (session: unknown) => void;
    mockFetchRemoteSessionState.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(200);
    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(1);

    disconnectedByUser.add(environmentId);
    mockSavedEnvironmentRegistrySubscribe.mock.calls[0]?.[0]?.();
    answer({ authenticated: true, role: "owner" });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(readEnvironmentConnection(environmentId)).toBeNull();
    expect(disconnectedByUser.has(environmentId)).toBe(true);
    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(1);
    stop();
  });

  it("loads the threads again after a Disconnect partway through connecting", async () => {
    const { environmentId } = savedRecord;
    const { disconnectSavedEnvironmentByUser, reconnectSavedEnvironment } =
      await import("./service");
    const snapshot = {
      snapshotSequence: 7,
      updatedAt: "2026-12-22T00:00:00.000Z",
      projects: [],
      threads: [],
    };
    const sendThreads = (attempt: number) =>
      mockCreateEnvironmentConnection.mock.calls[attempt]?.[0].syncShellSnapshot(
        snapshot,
        environmentId,
      );
    // The thread list arrives before the sign-in check answers.
    mockFetchRemoteSessionState.mockImplementationOnce(() => new Promise(() => undefined));
    const connecting = reconnectSavedEnvironment(environmentId);
    await vi.advanceTimersByTimeAsync(200);
    sendThreads(0);
    expect(mockSyncServerShellSnapshot).toHaveBeenCalledTimes(1);

    await disconnectSavedEnvironmentByUser(environmentId);
    expect(mockRemoveEnvironmentState).toHaveBeenCalledWith(environmentId);
    void connecting;

    // Nothing changed there since, so the same list comes back.
    await reconnectSavedEnvironment(environmentId);
    sendThreads(1);
    expect(mockSyncServerShellSnapshot).toHaveBeenCalledTimes(2);
  });

  describe("over SSH", () => {
    const desktopSsh = { alias: "test", hostname: "remote.example.test", port: 22 };
    const record = { ...savedRecord, desktopSsh };
    const { environmentId } = savedRecord;
    const ensureSshEnvironment = vi.fn();
    const disconnectSshEnvironment = vi.fn(async () => undefined);
    const resumeSshEnvironment = vi.fn();
    const issueSshWebSocketToken = vi.fn();
    const ready = {
      status: "ready",
      environment: { ...record, target: desktopSsh, pairingToken: null },
    };
    const tunnelClosed = new Error("Failed to reach SSH forwarded endpoint.");
    // As Electron hands it over.
    const refused = new Error(
      "Error invoking remote method 'desktop:issue-ssh-websocket-token': DesktopSshRemoteApiError: [ssh_http:401] Unauthorized",
    );
    const state = () => savedEnvironmentRuntimeById[environmentId];

    beforeEach(() => {
      ensureSshEnvironment.mockReset();
      resumeSshEnvironment.mockReset().mockResolvedValue(ready);
      issueSshWebSocketToken.mockReset().mockResolvedValue({ token: "ticket" });
      mockListSavedEnvironmentRecords.mockReturnValue([record]);
      mockGetSavedEnvironmentRecord.mockReturnValue(record);
      ensureSshEnvironment.mockResolvedValue({ ...record, target: desktopSsh });
      const bridge = {
        ensureSshEnvironment,
        disconnectSshEnvironment,
        resumeSshEnvironment,
        issueSshWebSocketToken,
        fetchSshSessionState: vi.fn(async () => ({ authenticated: true, role: "owner" })),
        bootstrapSshBearerSession: vi.fn(async () => ({ sessionToken: "new", role: "owner" })),
      };
      mockWriteSavedEnvironmentBearerToken.mockResolvedValue(true);
      vi.stubGlobal(
        "window",
        Object.assign(new EventTarget(), {
          desktopBridge: bridge,
          location: { origin: "http://127.0.0.1:3000" },
          setTimeout,
          clearTimeout,
        }),
      );
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("opens the tunnel again when it closed, without starting anything there", async () => {
      const { reconnectSavedEnvironment } = await import("./service");
      await reconnectSavedEnvironment(environmentId);
      ensureSshEnvironment.mockClear();
      const { url } = transports.at(-1)!;
      expect(await url()).toContain("wsToken=ticket");
      expect(resumeSshEnvironment).not.toHaveBeenCalled();

      issueSshWebSocketToken.mockRejectedValueOnce(tunnelClosed);
      resumeSshEnvironment.mockResolvedValueOnce({
        ...ready,
        environment: { ...ready.environment, wsBaseUrl: "ws://127.0.0.1:5001/" },
      });
      expect(await url()).toBe("ws://127.0.0.1:5001/?wsToken=ticket");
      expect(resumeSshEnvironment).toHaveBeenCalledTimes(1);
      expect(ensureSshEnvironment).not.toHaveBeenCalled();
    });

    it.each([
      ["unreachable", "Can't reach Remote environment."],
      ["server-stopped", "Threadlines isn't running on Remote environment. Reconnect to start it."],
    ])("keeps trying while the computer is %s", async (status, message) => {
      const { reconnectSavedEnvironment } = await import("./service");
      const { TransportUrlUnavailableError } = await import("../../rpc/transportError");
      await reconnectSavedEnvironment(environmentId);
      issueSshWebSocketToken.mockRejectedValue(tunnelClosed);
      resumeSshEnvironment.mockResolvedValue({ status, message: "ssh said no" });
      const failure = await transports
        .at(-1)!
        .url()
        .catch((error: unknown) => error);
      // The only failure the socket tries again after.
      expect(failure).toBeInstanceOf(TransportUrlUnavailableError);
      expect((failure as Error).message).toContain(message);
      expect(state()?.serverStopped).toBe(status === "server-stopped");
      expect(state()?.authState).not.toBe("requires-auth");
    });

    it("keeps trying while the server answers that it is busy", async () => {
      const { reconnectSavedEnvironment } = await import("./service");
      const { TransportUrlUnavailableError } = await import("../../rpc/transportError");
      await reconnectSavedEnvironment(environmentId);
      issueSshWebSocketToken.mockRejectedValue(new Error("X: [ssh_http:503] Starting"));
      await expect(transports.at(-1)!.url()).rejects.toBeInstanceOf(TransportUrlUnavailableError);
      expect(resumeSshEnvironment).not.toHaveBeenCalled();
    });

    it.each([
      ["the computer refuses the saved sign-in", refused, ready, true],
      ["SSH needs the password", tunnelClosed, { status: "sign-in-needed", message: "no" }, false],
    ])(
      "stops trying when %s, and leaves its threads working",
      async (_name, error, result, drops) => {
        const { reconnectSavedEnvironment, readEnvironmentConnection } = await import("./service");
        await reconnectSavedEnvironment(environmentId);
        issueSshWebSocketToken.mockRejectedValue(error);
        resumeSshEnvironment.mockResolvedValue(result);
        await expect(transports.at(-1)!.url()).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(1);
        expect(state()).toMatchObject({
          authState: "requires-auth",
          connectionState: "disconnected",
          lastError: "Your sign-in to Remote environment has ended. Reconnect to sign in again.",
        });
        expect(readEnvironmentConnection(environmentId)).toBeNull();
        expect(disconnectSshEnvironment).not.toHaveBeenCalled();
        expect(mockRemoveSavedEnvironmentBearerToken).toHaveBeenCalledTimes(drops ? 1 : 0);
      },
    );

    it("checks a computer that was off at launch and connects once it's back", async () => {
      const { startEnvironmentConnectionService, readEnvironmentConnection } =
        await import("./service");
      ensureSshEnvironment.mockRejectedValueOnce(new Error("ssh: connect: timed out"));
      resumeSshEnvironment.mockResolvedValue({ status: "unreachable", message: "timed out" });
      const stop = startEnvironmentConnectionService(new QueryClient());
      await vi.advanceTimersByTimeAsync(200);
      expect(state()).toMatchObject({ connectionState: "disconnected", waitingToReconnect: true });
      expect(state()?.lastError).toContain("Can't reach Remote environment.");
      await vi.advanceTimersByTimeAsync(5_000);
      // Only the first attempt was a full one, which can ask for a password.
      expect(ensureSshEnvironment).toHaveBeenCalledTimes(1);
      expect(readEnvironmentConnection(environmentId)).toBeNull();

      resumeSshEnvironment.mockResolvedValue(ready);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(readEnvironmentConnection(environmentId)).not.toBeNull();
      expect(state()?.waitingToReconnect).toBe(false);
      expect(ensureSshEnvironment).toHaveBeenCalledTimes(1);
      stop();
    });

    it("connects a computer that came back right after the first attempt failed", async () => {
      const { startEnvironmentConnectionService, readEnvironmentConnection } =
        await import("./service");
      ensureSshEnvironment.mockRejectedValueOnce(new Error("timed out"));
      const stop = startEnvironmentConnectionService(new QueryClient());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(readEnvironmentConnection(environmentId)).not.toBeNull();
      expect(ensureSshEnvironment).toHaveBeenCalledTimes(1);
      stop();
    });

    it("keeps checking a computer that came back without Threadlines running", async () => {
      const { startEnvironmentConnectionService, readEnvironmentConnection } =
        await import("./service");
      ensureSshEnvironment.mockRejectedValueOnce(new Error("timed out"));
      resumeSshEnvironment.mockResolvedValue({ status: "server-stopped", message: "stopped" });
      const stop = startEnvironmentConnectionService(new QueryClient());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(state()).toMatchObject({
        serverStopped: true,
        waitingToReconnect: true,
        lastError: "Threadlines isn't running on Remote environment. Reconnect to start it.",
      });
      resumeSshEnvironment.mockResolvedValue(ready);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(readEnvironmentConnection(environmentId)).not.toBeNull();
      expect(ensureSshEnvironment).toHaveBeenCalledTimes(1);
      stop();
    });

    it("doesn't ask for the password again when other saved computers change", async () => {
      const { startEnvironmentConnectionService } = await import("./service");
      ensureSshEnvironment.mockRejectedValue(new Error("SSH authentication cancelled."));
      resumeSshEnvironment.mockResolvedValue({ status: "sign-in-needed", message: "no" });
      const stop = startEnvironmentConnectionService(new QueryClient());
      await vi.advanceTimersByTimeAsync(200);
      expect(state()).toMatchObject({
        authState: "requires-auth",
        lastError: "Your sign-in to Remote environment has ended. Reconnect to sign in again.",
      });
      mockSavedEnvironmentRegistrySubscribe.mock.calls[0]?.[0]();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ensureSshEnvironment).toHaveBeenCalledTimes(1);
      stop();
    });

    it("tries only quietly after the launch attempt when other saved computers change", async () => {
      const { startEnvironmentConnectionService } = await import("./service");
      ensureSshEnvironment.mockRejectedValue(new Error("Remote host is missing node."));
      resumeSshEnvironment.mockResolvedValue({ status: "failed", message: "missing node" });
      const stop = startEnvironmentConnectionService(new QueryClient());
      await vi.advanceTimersByTimeAsync(200);
      mockSavedEnvironmentRegistrySubscribe.mock.calls[0]?.[0]();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ensureSshEnvironment).toHaveBeenCalledTimes(1);
      expect(state()?.connectionState).toBe("error");
      stop();
    });

    it("lets a Reconnect finish when a quiet attempt is refused meanwhile", async () => {
      const { reconnectSavedEnvironment, readEnvironmentConnection } = await import("./service");
      await reconnectSavedEnvironment(environmentId);
      const connection = readEnvironmentConnection(environmentId)!;
      issueSshWebSocketToken.mockRejectedValue(tunnelClosed);
      let refuse!: () => void;
      resumeSshEnvironment.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            refuse = () => resolve({ status: "sign-in-needed", message: "no" });
          }),
      );
      const quiet = transports
        .at(-1)!
        .url()
        .catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1);

      let enterPassword!: () => void;
      ensureSshEnvironment.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            enterPassword = () => resolve({ ...record, target: desktopSsh });
          }),
      );
      const reconnecting = reconnectSavedEnvironment(environmentId);
      await vi.advanceTimersByTimeAsync(1);
      refuse();
      await quiet;
      await vi.advanceTimersByTimeAsync(1);
      expect(connection.dispose).not.toHaveBeenCalled();

      enterPassword();
      await reconnecting;
      expect(connection.reconnect).toHaveBeenCalledTimes(1);
      expect(readEnvironmentConnection(environmentId)).toBe(connection);
      expect(state()?.authState).not.toBe("requires-auth");
    });

    it("ignores a refusal of an older socket once the computer is connected", async () => {
      const { reconnectSavedEnvironment, readEnvironmentConnection } = await import("./service");
      await reconnectSavedEnvironment(environmentId);
      const { url, handlers } = transports.at(-1)!;
      let refuse!: () => void;
      issueSshWebSocketToken.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            refuse = () => reject(refused);
          }),
      );
      const older = url().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1);
      await reconnectSavedEnvironment(environmentId);
      handlers.onOpen();
      refuse();
      await older;
      await vi.advanceTimersByTimeAsync(1);
      expect(readEnvironmentConnection(environmentId)).not.toBeNull();
      expect(state()).toMatchObject({ connectionState: "connected", authState: "authenticated" });
      expect(mockRemoveSavedEnvironmentBearerToken).not.toHaveBeenCalled();
    });

    it("connects a computer that came back after Reconnect joined the failed launch attempt", async () => {
      const {
        startEnvironmentConnectionService,
        reconnectSavedEnvironment,
        readEnvironmentConnection,
      } = await import("./service");
      let fail!: () => void;
      ensureSshEnvironment.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            fail = () => reject(new Error("timed out"));
          }),
      );
      const stop = startEnvironmentConnectionService(new QueryClient());
      await vi.advanceTimersByTimeAsync(1);
      const reconnecting = reconnectSavedEnvironment(environmentId).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1);
      fail();
      await reconnecting;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(readEnvironmentConnection(environmentId)).not.toBeNull();
      expect(ensureSshEnvironment).toHaveBeenCalledTimes(1);
      stop();
    });

    it("takes over from a quiet attempt when the user asks to connect", async () => {
      const {
        startEnvironmentConnectionService,
        reconnectSavedEnvironment,
        readEnvironmentConnection,
      } = await import("./service");
      ensureSshEnvironment.mockRejectedValueOnce(new Error("timed out"));
      const stop = startEnvironmentConnectionService(new QueryClient());
      // Ready for the checks, then stuck once the quiet attempt connects.
      resumeSshEnvironment
        .mockResolvedValueOnce(ready)
        .mockResolvedValueOnce(ready)
        .mockImplementation(() => new Promise(() => undefined));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(resumeSshEnvironment).toHaveBeenCalledTimes(3);
      expect(readEnvironmentConnection(environmentId)).toBeNull();

      await reconnectSavedEnvironment(environmentId);
      expect(ensureSshEnvironment).toHaveBeenCalledTimes(2);
      expect(readEnvironmentConnection(environmentId)).not.toBeNull();
      stop();
    });

    it("signs in again when a connect finds the saved sign-in refused", async () => {
      const { reconnectSavedEnvironment, readEnvironmentConnection } = await import("./service");
      issueSshWebSocketToken.mockRejectedValue(refused);
      ensureSshEnvironment
        .mockResolvedValueOnce({ ...record, target: desktopSsh })
        .mockResolvedValueOnce({ ...record, target: desktopSsh, pairingToken: "pair" })
        .mockResolvedValue({ ...record, target: desktopSsh });
      // The socket's refusal reaches the attempt only as a closed connection.
      mockCreateWsRpcClient.mockImplementationOnce(() => {
        const client = createClient();
        client.server.getConfig.mockImplementation(async () => {
          await transports
            .at(-1)!
            .url()
            .catch(() => undefined);
          throw new Error("The connection closed.");
        });
        return client;
      });
      mockCreateEnvironmentConnection.mockImplementationOnce((input) => ({
        kind: input.kind,
        environmentId,
        knownEnvironment: input.knownEnvironment,
        client: input.client,
        ensureBootstrapped: vi.fn(async () => undefined),
        reconnect: vi.fn(async () => undefined),
        dispose: vi.fn(async () => undefined),
      }));
      const connecting = reconnectSavedEnvironment(environmentId);
      await vi.advanceTimersByTimeAsync(5_000);
      await connecting;
      expect(mockWriteSavedEnvironmentBearerToken).toHaveBeenCalledWith(environmentId, "new");
      expect(readEnvironmentConnection(environmentId)).not.toBeNull();
    });

    it("still pauses after a day when Reconnect followed a refused sign-in", async () => {
      const { startEnvironmentConnectionService, reconnectSavedEnvironment } =
        await import("./service");
      const stop = startEnvironmentConnectionService(new QueryClient());
      await vi.advanceTimersByTimeAsync(200);
      issueSshWebSocketToken.mockRejectedValue(refused);
      await expect(transports.at(-1)!.url()).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(1);
      expect(state()?.authState).toBe("requires-auth");

      ensureSshEnvironment.mockRejectedValue(new Error("timed out"));
      resumeSshEnvironment.mockResolvedValue({ status: "unreachable", message: "timed out" });
      await expect(reconnectSavedEnvironment(environmentId)).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
      expect(state()).toMatchObject({ retriesPaused: true, waitingToReconnect: false });
      resumeSshEnvironment.mockClear();
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(resumeSshEnvironment).not.toHaveBeenCalled();
      stop();
    });

    it("says what went wrong at launch when the computer itself can be reached", async () => {
      const { startEnvironmentConnectionService } = await import("./service");
      ensureSshEnvironment.mockRejectedValue(new Error("Remote host is missing node."));
      resumeSshEnvironment.mockResolvedValue({ status: "failed", message: "exit 1" });
      const stop = startEnvironmentConnectionService(new QueryClient());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ensureSshEnvironment).toHaveBeenCalledTimes(1);
      expect(state()).toMatchObject({
        connectionState: "error",
        lastError: "Remote host is missing node.",
        waitingToReconnect: false,
      });
      stop();
    });

    it("asks for nothing when the network returns, and does the full job on Reconnect", async () => {
      const {
        startEnvironmentConnectionService,
        reconnectSavedEnvironment,
        readEnvironmentConnection,
      } = await import("./service");
      vi.stubGlobal("document", new EventTarget());
      const stop = startEnvironmentConnectionService(new QueryClient());
      await vi.advanceTimersByTimeAsync(200);
      ensureSshEnvironment.mockClear();
      const connection = readEnvironmentConnection(environmentId)!;
      const { handlers } = transports.at(-1)!;
      handlers.onError("Offline");
      handlers.getRetryDelayMs(1_000);
      vi.mocked(connection.reconnect).mockRejectedValueOnce(tunnelClosed);
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(200);
      expect(connection.reconnect).toHaveBeenCalledTimes(1);
      expect(ensureSshEnvironment).not.toHaveBeenCalled();
      // Its socket is still trying, so it stays.
      expect(readEnvironmentConnection(environmentId)).toBe(connection);

      await reconnectSavedEnvironment(environmentId);
      expect(ensureSshEnvironment).toHaveBeenCalledTimes(1);
      stop();
    });

    it("keeps checking after a Reconnect that couldn't reach the computer", async () => {
      const {
        startEnvironmentConnectionService,
        reconnectSavedEnvironment,
        readEnvironmentConnection,
      } = await import("./service");
      const stop = startEnvironmentConnectionService(new QueryClient());
      await vi.advanceTimersByTimeAsync(200);
      ensureSshEnvironment.mockClear().mockRejectedValueOnce(new Error("timed out"));
      resumeSshEnvironment.mockResolvedValue({ status: "unreachable", message: "timed out" });
      await expect(reconnectSavedEnvironment(environmentId)).rejects.toThrow("timed out");
      // Not twice: that would ask for a cancelled password again.
      expect(ensureSshEnvironment).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(state()?.waitingToReconnect).toBe(true);

      resumeSshEnvironment.mockResolvedValue(ready);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(readEnvironmentConnection(environmentId)).not.toBeNull();
      stop();
    });

    it("doesn't open the tunnel again for a computer the user disconnected", async () => {
      const { disconnectSavedEnvironmentByUser, reconnectSavedEnvironment } =
        await import("./service");
      await reconnectSavedEnvironment(environmentId);
      const { url } = transports.at(-1)!;
      await disconnectSavedEnvironmentByUser(environmentId);
      issueSshWebSocketToken.mockRejectedValue(tunnelClosed);
      await expect(url()).rejects.toThrow();
      expect(resumeSshEnvironment).not.toHaveBeenCalled();
      expect(state()?.lastError ?? null).toBeNull();
    });

    it("doesn't start Threadlines there again for an attempt Disconnect overtook", async () => {
      const { disconnectSavedEnvironmentByUser, reconnectSavedEnvironment } =
        await import("./service");
      let readToken!: (token: string) => void;
      mockReadSavedEnvironmentBearerToken.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            readToken = resolve;
          }),
      );
      const connecting = reconnectSavedEnvironment(environmentId);
      await vi.advanceTimersByTimeAsync(1);
      await disconnectSavedEnvironmentByUser(environmentId);
      expect(disconnectSshEnvironment).toHaveBeenCalledTimes(1);

      readToken("saved-bearer-token");
      await connecting;
      expect(ensureSshEnvironment).not.toHaveBeenCalled();
      expect(savedEnvironmentRuntimeById[environmentId]?.connectionState).toBe("disconnected");
    });

    it("records no problem when Disconnect makes the start fail", async () => {
      const { disconnectSavedEnvironmentByUser, reconnectSavedEnvironment } =
        await import("./service");
      let fail!: (error: Error) => void;
      ensureSshEnvironment.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            fail = reject;
          }),
      );
      const connecting = reconnectSavedEnvironment(environmentId);
      await vi.advanceTimersByTimeAsync(1);
      await disconnectSavedEnvironmentByUser(environmentId);
      fail(new Error("SSH connection was cancelled."));
      await connecting;
      expect(savedEnvironmentRuntimeById[environmentId]).toMatchObject({
        connectionState: "disconnected",
      });
      expect(savedEnvironmentRuntimeById[environmentId]?.lastError ?? null).toBeNull();
      // It may have got as far as starting Threadlines there.
      expect(disconnectSshEnvironment).toHaveBeenCalledTimes(2);
    });

    it("keeps the new connection when an older recovery finishes after it", async () => {
      const {
        disconnectSavedEnvironmentByUser,
        reconnectSavedEnvironment,
        requireEnvironmentConnection,
        readEnvironmentConnection,
      } = await import("./service");
      await reconnectSavedEnvironment(environmentId);
      const first = requireEnvironmentConnection(environmentId);
      vi.mocked(first.reconnect).mockRejectedValueOnce(new Error("The tunnel closed."));
      // The first call finds the tunnel; the second issues a new sign-in and is slow.
      let issue!: () => void;
      ensureSshEnvironment
        .mockResolvedValueOnce({ ...record, target: desktopSsh })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              issue = () => resolve({ ...record, target: desktopSsh, pairingToken: "pair" });
            }),
        );
      const recovering = reconnectSavedEnvironment(environmentId);
      await vi.advanceTimersByTimeAsync(1);
      expect(issue).toBeTypeOf("function");

      await disconnectSavedEnvironmentByUser(environmentId);
      await reconnectSavedEnvironment(environmentId);
      const second = requireEnvironmentConnection(environmentId);
      expect(second).not.toBe(first);

      issue();
      await recovering;
      expect(second.dispose).not.toHaveBeenCalled();
      expect(readEnvironmentConnection(environmentId)).toBe(second);
    });

    it("stops it again when Disconnect lands while it is being started", async () => {
      const { disconnectSavedEnvironmentByUser, reconnectSavedEnvironment } =
        await import("./service");
      let started!: () => void;
      ensureSshEnvironment.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            started = () => resolve({ ...record, target: desktopSsh });
          }),
      );
      const connecting = reconnectSavedEnvironment(environmentId);
      await vi.advanceTimersByTimeAsync(1);
      expect(ensureSshEnvironment).toHaveBeenCalledTimes(1);
      await disconnectSavedEnvironmentByUser(environmentId);
      expect(disconnectSshEnvironment).toHaveBeenCalledTimes(1);

      started();
      await connecting;
      expect(disconnectSshEnvironment).toHaveBeenCalledTimes(2);
      expect(mockCreateEnvironmentConnection).not.toHaveBeenCalled();
      expect(savedEnvironmentRuntimeById[environmentId]?.lastError ?? null).toBeNull();
    });
  });

  it("drops the threads at once and connects again only after the old connection closed", async () => {
    const { environmentId } = savedRecord;
    const {
      disconnectSavedEnvironmentByUser,
      reconnectSavedEnvironment,
      requireEnvironmentConnection,
      readEnvironmentConnection,
    } = await import("./service");
    await reconnectSavedEnvironment(environmentId);
    const first = requireEnvironmentConnection(environmentId);
    let finishClosing!: () => void;
    vi.mocked(first.dispose).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishClosing = resolve;
        }),
    );
    const disconnected = disconnectSavedEnvironmentByUser(environmentId);
    // Before anything is awaited.
    expect(mockRemoveEnvironmentState).toHaveBeenCalledWith(environmentId);
    // A second press is the same disconnect.
    expect(disconnectSavedEnvironmentByUser(environmentId)).toBe(disconnected);
    const reconnected = reconnectSavedEnvironment(environmentId);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockFetchRemoteSessionState).toHaveBeenCalledTimes(1);

    finishClosing();
    await disconnected;
    await reconnected;
    expect(readEnvironmentConnection(environmentId)).not.toBeNull();
    expect(readEnvironmentConnection(environmentId)).not.toBe(first);
    expect(disconnectedByUser.has(environmentId)).toBe(false);
  });

  it("waits for the relay computer to answer even when it has a cached config", async () => {
    const { environmentId } = relayRecord;
    mockGetSavedEnvironmentRecord.mockReturnValue(relayRecord);
    savedEnvironmentRuntimeById[environmentId] = {
      connectionState: "disconnected",
      serverConfig: configSnapshot,
    };
    const client = createClient();
    let answer!: (config: typeof configSnapshot) => void;
    client.server.getConfig.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    mockCreateWsRpcClient.mockReturnValueOnce(client);
    // No snapshot has arrived on the new socket.
    const create = mockCreateEnvironmentConnection.getMockImplementation()!;
    mockCreateEnvironmentConnection.mockImplementationOnce((input) =>
      create({ ...input, onConfigEvent: undefined }),
    );
    const { reconnectSavedEnvironment, readEnvironmentConnection } = await import("./service");
    const reconnect = reconnectSavedEnvironment(environmentId);
    await vi.advanceTimersByTimeAsync(500);
    expect(readEnvironmentConnection(environmentId)).toBeNull();
    expect(client.server.getConfig).toHaveBeenCalledOnce();

    const fresh = { environment: { ...configSnapshot.environment, label: "Windows PC" } };
    answer(fresh);
    await reconnect;
    expect(readEnvironmentConnection(environmentId)).not.toBeNull();
    expect(savedEnvironmentRuntimeById[environmentId]?.serverConfig).toEqual(fresh);
  });

  it("reports an offline relay host before the old socket finishes closing", async () => {
    const { environmentId } = relayRecord;
    mockGetSavedEnvironmentRecord.mockReturnValue(relayRecord);
    const { reconnectSavedEnvironment, requireEnvironmentConnection } = await import("./service");
    await reconnectSavedEnvironment(environmentId);
    const connection = requireEnvironmentConnection(environmentId);
    let interrupt!: (error: Error) => void;
    let finishClosing!: () => void;
    vi.mocked(connection.reconnect).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          interrupt = reject;
        }),
    );
    vi.mocked(connection.dispose).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          interrupt(new Error("Disconnected"));
          finishClosing = resolve;
        }),
    );
    const attempt = reconnectSavedEnvironment(environmentId);
    transports
      .at(-1)!
      .handlers.onClose?.({ code: 4006, reason: "Host offline." }, { intentional: false });
    await attempt;
    expect(savedEnvironmentRuntimeById[environmentId]).toMatchObject({
      connectionState: "disconnected",
      lastError: expect.stringContaining("Can't reach"),
    });
    expect(savedEnvironmentRuntimeById[environmentId]).toMatchObject({
      relayIssue: "host-offline",
      nextRetryAtMs: Date.now() + 30_000,
    });
    finishClosing();
    await vi.advanceTimersByTimeAsync(1);
    expect(savedEnvironmentRuntimeById[environmentId]?.waitingToReconnect).toBe(true);
  });

  it("updates the relay retry time after a second failure and clears it on Disconnect", async () => {
    const { environmentId } = relayRecord;
    mockGetSavedEnvironmentRecord.mockReturnValue(relayRecord);
    const { reconnectSavedEnvironment, disconnectSavedEnvironmentByUser } =
      await import("./service");
    await reconnectSavedEnvironment(environmentId);
    const offline = () =>
      transports
        .at(-1)!
        .handlers.onClose?.({ code: 4006, reason: "Host offline." }, { intentional: false });
    offline();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(savedEnvironmentRuntimeById[environmentId]?.nextRetryAtMs).toBeNull();
    expect(transports).toHaveLength(2);
    offline();
    expect(savedEnvironmentRuntimeById[environmentId]?.nextRetryAtMs).toBe(Date.now() + 60_000);
    await disconnectSavedEnvironmentByUser(environmentId);
    expect(disconnectedByUser.has(environmentId)).toBe(true);
    expect(savedEnvironmentRuntimeById[environmentId]).toMatchObject({
      waitingToReconnect: false,
      nextRetryAtMs: null,
      relayIssue: null,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transports).toHaveLength(2);
  });

  it("preserves relay v2 terminal and quota holds against follow-up NO_ROUTE, and wakes offline holds when host is online", async () => {
    mockListSavedEnvironmentRecords.mockReturnValue([relayRecord]);
    mockGetSavedEnvironmentRecord.mockImplementation((environmentId: EnvironmentId) =>
      environmentId === relayRecord.environmentId ? relayRecord : null,
    );

    const {
      startEnvironmentConnectionService,
      wakeRelayEnvironmentIfHostOnline,
      markRelayV2AccessRemoved,
      readEnvironmentConnection,
    } = await import("./service");

    const stop = startEnvironmentConnectionService(new QueryClient());
    await vi.advanceTimersByTimeAsync(600);
    expect(readEnvironmentConnection(relayRecord.environmentId)).not.toBeNull();

    // 4004 DAILY_LIMIT sets a 15-minute quota hold; a subsequent 4103 NO_ROUTE
    // must not downgrade it into an offline hold.
    const transport = transports.at(-1);
    transport?.handlers.onClose?.({ code: 4004, reason: "Daily limit." }, { intentional: false });
    await vi.advanceTimersByTimeAsync(50);
    const limitReason = savedEnvironmentRuntimeById[relayRecord.environmentId]?.lastError;
    expect(String(limitReason)).toContain("allowance");
    expect(savedEnvironmentRuntimeById[relayRecord.environmentId]).toMatchObject({
      relayIssue: "limit",
      nextRetryAtMs: Date.now() - 50 + 900_000,
    });

    transport?.handlers.onClose?.({ code: 4103, reason: "No route." }, { intentional: false });
    await vi.advanceTimersByTimeAsync(50);
    expect(savedEnvironmentRuntimeById[relayRecord.environmentId]?.lastError).toBe(limitReason);

    // 4001 REPLACED sets replacedByAnotherWindow without waitingToReconnect.
    transport?.handlers.onClose?.({ code: 4001, reason: "Replaced." }, { intentional: false });
    await vi.advanceTimersByTimeAsync(50);
    expect(savedEnvironmentRuntimeById[relayRecord.environmentId]).toMatchObject({
      replacedByAnotherWindow: true,
      waitingToReconnect: false,
      nextRetryAtMs: null,
    });

    // 4006 HOST_OFFLINE enters an offline hold; wakeRelayEnvironmentIfHostOnline
    // clears it and reconnects right away without waiting for backoff.
    transport?.handlers.onClose?.({ code: 4006, reason: "Host offline." }, { intentional: false });
    await vi.advanceTimersByTimeAsync(50);
    expect(savedEnvironmentRuntimeById[relayRecord.environmentId]?.waitingToReconnect).toBe(true);
    expect(readEnvironmentConnection(relayRecord.environmentId)).toBeNull();

    wakeRelayEnvironmentIfHostOnline(relayRecord.environmentId);
    await vi.advanceTimersByTimeAsync(600);
    expect(readEnvironmentConnection(relayRecord.environmentId)).not.toBeNull();

    expect(savedEnvironmentRuntimeById[relayRecord.environmentId]?.nextRetryAtMs).toBeNull();
    // markRelayV2AccessRemoved transitions into terminal requires-auth state.
    markRelayV2AccessRemoved(relayRecord.environmentId);
    await vi.advanceTimersByTimeAsync(50);
    expect(savedEnvironmentRuntimeById[relayRecord.environmentId]).toMatchObject({
      authState: "requires-auth",
      waitingToReconnect: false,
    });
    expect(readEnvironmentConnection(relayRecord.environmentId)).toBeNull();

    expect(savedEnvironmentRuntimeById[relayRecord.environmentId]).toMatchObject({
      relayIssue: "access-removed",
      nextRetryAtMs: null,
    });
    // When another tab re-pairs the computer with a new deviceId, the stale
    // revocation hold and requires-auth state lift and this tab reconnects.
    const repairedRecord = {
      ...relayRecord,
      relay: { ...relayRecord.relay, deviceId: "device-2" },
    };
    mockListSavedEnvironmentRecords.mockReturnValue([repairedRecord]);
    mockGetSavedEnvironmentRecord.mockImplementation((environmentId: EnvironmentId) =>
      environmentId === repairedRecord.environmentId ? repairedRecord : null,
    );
    mockSavedEnvironmentRegistrySubscribe.mock.calls[0]?.[0]?.();
    await vi.advanceTimersByTimeAsync(600);
    expect(readEnvironmentConnection(repairedRecord.environmentId)).not.toBeNull();
    expect(savedEnvironmentRuntimeById[repairedRecord.environmentId]?.authState).toBe(
      "authenticated",
    );
    stop();
  });
});
