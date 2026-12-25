import {
  type ClientSettings,
  type ClientSettingsPatch,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  type DesktopBridge,
  EnvironmentId,
  type VcsStatusResult,
  type OrchestrationShellStreamItem,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
  type TerminalEvent,
  ThreadId,
} from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ContextMenuItem } from "@threadlines/contracts";

const showContextMenuFallbackMock =
  vi.fn<
    <T extends string>(
      items: readonly ContextMenuItem<T>[],
      position?: { x: number; y: number },
    ) => Promise<T | null>
  >();

function registerListener<T>(listeners: Set<(event: T) => void>, listener: (event: T) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const terminalEventListeners = new Set<(event: TerminalEvent) => void>();
const shellStreamListeners = new Set<(event: OrchestrationShellStreamItem) => void>();
const gitStatusListeners = new Set<(event: VcsStatusResult) => void>();

const rpcClientMock = {
  dispose: vi.fn(),
  computer: {
    getState: vi.fn(),
    subscribeState: vi.fn(() => () => undefined),
    respondApproval: vi.fn(),
    refreshApprovalTabs: vi.fn(),
    pauseGrant: vi.fn(),
    stopGrant: vi.fn(),
    stopAll: vi.fn(),
    updateAppList: vi.fn(),
    disconnectChrome: vi.fn(),
  },
  device: {
    list: vi.fn(),
    updateTool: vi.fn(),
    open: vi.fn(),
    close: vi.fn(),
    shutdown: vi.fn(),
    detail: vi.fn(),
    action: vi.fn(),
    subscribeState: vi.fn(() => () => undefined),
    channelOpen: vi.fn(() => () => undefined),
    channelSend: vi.fn(),
    channelCredit: vi.fn(),
  },
  terminal: {
    open: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    clear: vi.fn(),
    restart: vi.fn(),
    close: vi.fn(),
    onEvent: vi.fn((listener: (event: TerminalEvent) => void) =>
      registerListener(terminalEventListeners, listener),
    ),
  },
  realtime: {
    appendAudio: vi.fn(),
    subscribeAudio: vi.fn(
      (_input: unknown, _listener: unknown, _options?: unknown) => () => undefined,
    ),
  },
  dictation: {
    subscribeStatus: vi.fn((_listener: unknown, _options?: unknown) => () => undefined),
    downloadModel: vi.fn(),
    cancelDownload: vi.fn(),
    removeModel: vi.fn(),
    warmUp: vi.fn(),
    transcribe: vi.fn(),
  },
  projects: {
    searchEntries: vi.fn(),
    writeFile: vi.fn(),
  },
  attachments: {
    read: vi.fn(),
  },
  visualizations: {
    read: vi.fn(),
  },
  pages: {
    read: vi.fn(),
  },
  commandRuns: {
    start: vi.fn(),
    sendOutput: vi.fn(),
  },
  filesystem: {
    browse: vi.fn(),
  },
  usage: {
    summary: vi.fn(),
  },
  sourceControl: {
    lookupRepository: vi.fn(),
    listRepositories: vi.fn(),
    cloneRepository: vi.fn(),
    publishRepository: vi.fn(),
  },
  shell: {
    openInEditor: vi.fn(),
  },
  vcs: {
    pull: vi.fn(),
    refreshLocalStatus: vi.fn(),
    refreshRemoteStatus: vi.fn(),
    refreshStatus: vi.fn(),
    onStatus: vi.fn((input: { cwd: string }, listener: (event: VcsStatusResult) => void) =>
      registerListener(gitStatusListeners, listener),
    ),
    listRefs: vi.fn(),
    commitGraph: vi.fn(),
    workingTreeDiff: vi.fn(),
    discardChanges: vi.fn(),
    stageChanges: vi.fn(),
    unstageChanges: vi.fn(),
    createWorktree: vi.fn(),
    removeWorktree: vi.fn(),
    createRef: vi.fn(),
    createTag: vi.fn(),
    deleteBranch: vi.fn(),
    switchRef: vi.fn(),
    mergeRef: vi.fn(),
    init: vi.fn(),
  },
  git: {
    runStackedAction: vi.fn(),
    generateCommitMessage: vi.fn(),
    resolvePullRequest: vi.fn(),
    preparePullRequestThread: vi.fn(),
  },
  pullRequests: {
    list: vi.fn(),
    detail: vi.fn(),
    activity: vi.fn(),
    diff: vi.fn(),
    comment: vi.fn(),
  },
  issues: {
    list: vi.fn(),
    detail: vi.fn(),
    comments: vi.fn(),
    candidates: vi.fn(),
    create: vi.fn(),
    comment: vi.fn(),
    update: vi.fn(),
    updateComment: vi.fn(),
    setState: vi.fn(),
    setReaction: vi.fn(),
    subscribeSeen: vi.fn(() => () => {}),
    updateSeen: vi.fn(),
    jiraStatus: vi.fn(),
    jiraSaveCredentials: vi.fn(),
    jiraClearCredentials: vi.fn(),
  },
  ci: {
    repositories: vi.fn(),
    runs: vi.fn(),
    run: vi.fn(),
    jobLog: vi.fn(),
    workflows: vi.fn(),
    dispatch: vi.fn(),
    runAction: vi.fn(),
    subscribeAlerts: vi.fn(() => () => {}),
    updateAlerts: vi.fn(),
  },
  server: {
    getConfig: vi.fn(),
    refreshProviders: vi.fn(),
    consumeProviderRateLimitResetCredit: vi.fn(),
    updateProvider: vi.fn(),
    resolveProviderUpdateBlockers: vi.fn(),
    upsertKeybinding: vi.fn(),
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
    discoverSourceControl: vi.fn(),
    updateSourceControlTool: vi.fn(),
    subscribeConfig: vi.fn(),
    subscribeLifecycle: vi.fn(),
    subscribeAuthAccess: vi.fn(),
  },
  orchestration: {
    dispatchCommand: vi.fn(),
    getTurnDiff: vi.fn(),
    getFullThreadDiff: vi.fn(),
    subscribeShell: vi.fn((listener: (event: OrchestrationShellStreamItem) => void) =>
      registerListener(shellStreamListeners, listener),
    ),
    subscribeThread: vi.fn(() => () => undefined),
  },
};

vi.mock("./environments/runtime", () => ({
  readBackendEnvironmentConnection: () => ({
    kind: "primary" as const,
    knownEnvironment: {
      id: "environment-local",
      label: "Primary",
      source: "manual" as const,
      target: {
        httpBaseUrl: "http://localhost:3000",
        wsBaseUrl: "ws://localhost:3000",
      },
      environmentId: EnvironmentId.make("environment-local"),
    },
    client: rpcClientMock,
    environmentId: EnvironmentId.make("environment-local"),
    ensureBootstrapped: async () => undefined,
    reconnect: async () => undefined,
    dispose: async () => undefined,
  }),
  resetEnvironmentServiceForTests: vi.fn(),
  resetSavedEnvironmentRegistryStoreForTests: vi.fn(),
  resetSavedEnvironmentRuntimeStoreForTests: vi.fn(),
}));

vi.mock("./contextMenuFallback", () => ({
  showContextMenuFallback: showContextMenuFallbackMock,
}));

function getWindowForTest(): Window & typeof globalThis & { desktopBridge?: unknown } {
  const testGlobal = globalThis as typeof globalThis & {
    window?: Window & typeof globalThis & { desktopBridge?: unknown };
  };
  if (!testGlobal.window) {
    testGlobal.window = {} as Window & typeof globalThis & { desktopBridge?: unknown };
  }
  return testGlobal.window;
}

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

function makeDesktopBridge(overrides: Partial<DesktopBridge> = {}): DesktopBridge {
  const bridge: DesktopBridge = {
    getAppBranding: () => null,
    getLocalEnvironmentBootstrap: () => null,
    getClientSettings: async () => null,
    updateClientSettings: async (patch) => ({ ...DEFAULT_CLIENT_SETTINGS, ...patch }),
    onClientSettingsChanged: () => () => undefined,
    getSavedEnvironmentRegistry: async () => [],
    setSavedEnvironmentRegistry: async () => undefined,
    getSavedEnvironmentSecret: async () => null,
    setSavedEnvironmentSecret: async () => true,
    removeSavedEnvironmentSecret: async () => undefined,
    discoverSshHosts: async () => [],
    ensureSshEnvironment: async () => {
      throw new Error("ensureSshEnvironment not implemented in test");
    },
    resumeSshEnvironment: async () => ({ status: "unreachable", message: "Not reachable" }),
    disconnectSshEnvironment: async () => undefined,
    fetchSshEnvironmentDescriptor: async () => {
      throw new Error("fetchSshEnvironmentDescriptor not implemented in test");
    },
    bootstrapSshBearerSession: async () => {
      throw new Error("bootstrapSshBearerSession not implemented in test");
    },
    fetchSshSessionState: async () => {
      throw new Error("fetchSshSessionState not implemented in test");
    },
    issueSshWebSocketToken: async () => {
      throw new Error("issueSshWebSocketToken not implemented in test");
    },
    onSshPasswordPrompt: () => () => undefined,
    resolveSshPasswordPrompt: async () => undefined,
    getServerExposureState: async () => ({
      mode: "local-only",
      endpointUrl: null,
      advertisedHost: null,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    }),
    setServerExposureMode: async () => ({
      mode: "local-only",
      endpointUrl: null,
      advertisedHost: null,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    }),
    setTailscaleServeEnabled: async (input) => ({
      mode: "local-only",
      endpointUrl: null,
      advertisedHost: null,
      tailscaleServeEnabled: input.enabled,
      tailscaleServePort: input.port ?? 443,
    }),
    getAdvertisedEndpoints: async () => [],
    getRetiredPhoneLinkNotice: async () => false,
    dismissRetiredPhoneLinkNotice: async () => undefined,
    pickFolder: async () => null,
    confirm: async () => true,
    setTheme: async () => undefined,
    showContextMenu: async () => null,
    openExternal: async () => true,
    onMenuAction: () => () => undefined,
    getUpdateState: async () => {
      throw new Error("getUpdateState not implemented in test");
    },
    setUpdateChannel: async () => {
      throw new Error("setUpdateChannel not implemented in test");
    },
    checkForUpdate: async () => {
      throw new Error("checkForUpdate not implemented in test");
    },
    downloadUpdate: async () => {
      throw new Error("downloadUpdate not implemented in test");
    },
    installUpdate: async () => {
      throw new Error("installUpdate not implemented in test");
    },
    onUpdateState: () => () => undefined,
  };
  return Object.assign(bridge, overrides);
}

const defaultProviders: ReadonlyArray<ServerProvider> = [
  {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "0.116.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  },
];

const baseEnvironment = {
  environmentId: EnvironmentId.make("environment-local"),
  label: "Local environment",
  platform: {
    os: "darwin" as const,
    arch: "arm64" as const,
  },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
  },
};

const baseServerConfig: ServerConfig = {
  environment: baseEnvironment,
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-session-token"],
    sessionCookieName: "threadlines_session",
  },
  cwd: "/tmp/workspace",
  keybindingsConfigPath: "/tmp/workspace/.config/keybindings.json",
  keybindings: [],
  issues: [],
  providers: defaultProviders,
  availableEditors: ["cursor"],
  observability: {
    logsDirectoryPath: "/tmp/workspace/.config/logs",
    localTracingEnabled: true,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
};

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  showContextMenuFallbackMock.mockReset();
  terminalEventListeners.clear();
  shellStreamListeners.clear();
  gitStatusListeners.clear();
  const testWindow = getWindowForTest();
  Reflect.deleteProperty(testWindow, "desktopBridge");
  Object.defineProperty(testWindow, "localStorage", {
    configurable: true,
    value: createLocalStorageStub(),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("wsApi", () => {
  it("forwards server config fetches directly to the RPC client", async () => {
    rpcClientMock.server.getConfig.mockResolvedValue(baseServerConfig);
    const { createLocalApi } = await import("./localApi");

    const api = createLocalApi(rpcClientMock as never);

    await expect(api.server.getConfig()).resolves.toEqual(baseServerConfig);
    expect(rpcClientMock.server.getConfig).toHaveBeenCalledWith();
    expect(rpcClientMock.server.subscribeConfig).not.toHaveBeenCalled();
    expect(rpcClientMock.server.subscribeLifecycle).not.toHaveBeenCalled();
  });

  it("forwards realtime audio stream completion handling", async () => {
    const { createEnvironmentApi } = await import("./environmentApi");
    const api = createEnvironmentApi(rpcClientMock as never);
    const onAudio = vi.fn();
    const onComplete = vi.fn();

    (api.realtime.subscribeAudio as unknown as typeof rpcClientMock.realtime.subscribeAudio)(
      { threadId: ThreadId.make("thread-1") },
      onAudio,
      { onComplete },
    );

    expect(rpcClientMock.realtime.subscribeAudio).toHaveBeenCalledWith(
      { threadId: ThreadId.make("thread-1") },
      onAudio,
      { onComplete },
    );
  });

  it("forwards shell stream subscription options to the RPC client", async () => {
    const { createEnvironmentApi } = await import("./environmentApi");

    const api = createEnvironmentApi(rpcClientMock as never);
    const onShellEvent = vi.fn();
    const onResubscribe = vi.fn();

    api.orchestration.subscribeShell(onShellEvent, { onResubscribe });

    expect(rpcClientMock.orchestration.subscribeShell).toHaveBeenCalledWith(onShellEvent, {
      onResubscribe,
    });
  });

  it("forwards provider refreshes directly to the RPC client", async () => {
    const nextProviders: ReadonlyArray<ServerProvider> = [
      {
        ...defaultProviders[0]!,
        checkedAt: "2026-01-03T00:00:00.000Z",
      },
    ];
    rpcClientMock.server.refreshProviders.mockResolvedValue({ providers: nextProviders });
    const { createLocalApi } = await import("./localApi");

    const api = createLocalApi(rpcClientMock as never);

    await expect(api.server.refreshProviders()).resolves.toEqual({ providers: nextProviders });
    expect(rpcClientMock.server.refreshProviders).toHaveBeenCalledWith();
  });

  it("forwards targeted provider refreshes directly to the RPC client", async () => {
    const nextProviders: ReadonlyArray<ServerProvider> = [
      {
        ...defaultProviders[0]!,
        checkedAt: "2026-01-03T00:00:00.000Z",
      },
    ];
    const instanceId = ProviderInstanceId.make("codex");
    rpcClientMock.server.refreshProviders.mockResolvedValue({ providers: nextProviders });
    const { createLocalApi } = await import("./localApi");

    const api = createLocalApi(rpcClientMock as never);

    await expect(api.server.refreshProviders({ instanceId })).resolves.toEqual({
      providers: nextProviders,
    });
    expect(rpcClientMock.server.refreshProviders).toHaveBeenCalledWith({ instanceId });
  });

  it("forwards context menu metadata to the desktop bridge", async () => {
    const showContextMenu = vi.fn().mockResolvedValue("delete");
    getWindowForTest().desktopBridge = makeDesktopBridge({ showContextMenu });

    const { createLocalApi } = await import("./localApi");
    const api = createLocalApi(rpcClientMock as never);
    const items = [{ id: "delete", label: "Delete" }] as const;

    await expect(api.contextMenu.show(items)).resolves.toBe("delete");
    expect(showContextMenu).toHaveBeenCalledWith(items, undefined);
  });

  it("forwards folder picker options to the desktop bridge", async () => {
    const pickFolder = vi.fn().mockResolvedValue("/tmp/project");
    getWindowForTest().desktopBridge = makeDesktopBridge({ pickFolder });

    const { createLocalApi } = await import("./localApi");
    const api = createLocalApi(rpcClientMock as never);

    await expect(api.dialogs.pickFolder({ initialPath: "/tmp/workspace" })).resolves.toBe(
      "/tmp/project",
    );
    expect(pickFolder).toHaveBeenCalledWith({ initialPath: "/tmp/workspace" });
  });

  it("falls back to the browser context menu helper when the desktop bridge is missing", async () => {
    showContextMenuFallbackMock.mockResolvedValue("rename");
    const { createLocalApi } = await import("./localApi");

    const api = createLocalApi(rpcClientMock as never);
    const items = [{ id: "rename", label: "Rename" }] as const;

    await expect(api.contextMenu.show(items, { x: 4, y: 5 })).resolves.toBe("rename");
    expect(showContextMenuFallbackMock).toHaveBeenCalledWith(items, { x: 4, y: 5 });
  });

  it("reads and writes persistence through the desktop bridge when available", async () => {
    const clientSettings = {
      agentBrowserApprovedDomains: {},
      agentBrowserSitePolicy: "ask" as const,
      agentBrowserProjectSitePolicy: {},
      agentBrowserTrustedCertificates: {},
      browserNewTabSize: null,
      browserSearchEngine: "google" as const,
      browserSignIns: "shared" as const,
      autoOpenAgentsPanel: false,
      alertSound: false,
      chatChangedFilesDefaultExpanded: false,
      foldProgressNotes: true,
      composerContinueNumberedLists: false,
      confirmThreadArchive: true,
      confirmThreadDelete: false,
      wrapUpThreadsOnPullRequestSettled: true,
      wrapUpChildThreadsOnFinish: true,
      wrapUpIdleThreads: true,
      dismissedProviderUpdateNotificationKeys: [],
      dictationHoldToRecord: true,
      dictationMicrophoneDeviceId: null,
      diffChangesOnly: false,
      diffIgnoreWhitespace: true,
      diffRenderMode: "stacked" as const,
      diffWordWrap: true,
      fileViewerWordWrap: false,
      terminalFontSize: 12,
      terminalScreenReaderMode: false,
      followUpDelivery: "steer" as const,
      favorites: [],
      openLinksIn: "browser-panel" as const,
      providerModelPreferences: {},
      suppressCrossProviderSwitchWarning: false,
      sidebarGrouping: "none" as const,
      generalChatsPlacement: "page" as const,
      enableYourTurnSidebar: false,
      inboxSort: "recent" as const,
      inboxCustomOrder: [],
      inboxGroupOrder: [],
      inboxCustomGroupOrder: [],
      sidebarProjectGroupingMode: "repository_path" as const,
      sidebarProjectGroupingOverrides: {
        "environment-local:/tmp/project": "separate" as const,
      },
      sidebarProjectSortOrder: "manual" as const,
      sidebarThreadPreviewCount: 6,
      sourceControlPanelDefaultOpen: false,
      themeArtInThreads: "some" as const,
      themeMotion: "live" as const,
      themeSameEverywhere: true,
      timestampFormat: "24-hour" as const,
      githubStarPromptStatus: "pending" as const,
      githubStarPromptLastDay: null,
      githubStarProgress: { turnKeys: [] },
    };
    const getClientSettings = vi.fn().mockResolvedValue({
      ...clientSettings,
    });
    const updateClientSettings = vi.fn().mockResolvedValue(clientSettings);
    const getSavedEnvironmentRegistry = vi.fn().mockResolvedValue([]);
    const setSavedEnvironmentRegistry = vi.fn().mockResolvedValue(undefined);
    const getSavedEnvironmentSecret = vi.fn().mockResolvedValue("bearer-token");
    const setSavedEnvironmentSecret = vi.fn().mockResolvedValue(true);
    const removeSavedEnvironmentSecret = vi.fn().mockResolvedValue(undefined);
    getWindowForTest().desktopBridge = makeDesktopBridge({
      getClientSettings,
      updateClientSettings,
      getSavedEnvironmentRegistry,
      setSavedEnvironmentRegistry,
      getSavedEnvironmentSecret,
      setSavedEnvironmentSecret,
      removeSavedEnvironmentSecret,
    });

    const { createLocalApi } = await import("./localApi");
    const api = createLocalApi(rpcClientMock as never);

    await api.persistence.getClientSettings();
    await expect(api.persistence.updateClientSettings(clientSettings)).resolves.toBe(
      clientSettings,
    );
    await api.persistence.getSavedEnvironmentRegistry();
    await api.persistence.setSavedEnvironmentRegistry([]);
    await api.persistence.getSavedEnvironmentSecret(EnvironmentId.make("environment-local"));
    await api.persistence.setSavedEnvironmentSecret(
      EnvironmentId.make("environment-local"),
      "bearer-token",
    );
    await api.persistence.removeSavedEnvironmentSecret(EnvironmentId.make("environment-local"));

    expect(getClientSettings).toHaveBeenCalledWith();
    expect(updateClientSettings).toHaveBeenCalledWith(clientSettings);
    expect(getSavedEnvironmentRegistry).toHaveBeenCalledWith();
    expect(setSavedEnvironmentRegistry).toHaveBeenCalledWith([]);
    expect(getSavedEnvironmentSecret).toHaveBeenCalledWith("environment-local");
    expect(setSavedEnvironmentSecret).toHaveBeenCalledWith("environment-local", "bearer-token");
    expect(removeSavedEnvironmentSecret).toHaveBeenCalledWith("environment-local");
  });

  /** A bridge whose saves wait for the test to answer them, against one shared store. */
  function makeAnsweredSaves() {
    const saves: Array<ClientSettingsPatch> = [];
    const answers: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    let stored: ClientSettings = DEFAULT_CLIENT_SETTINGS;
    let announce: (settings: ClientSettings) => void = () => undefined;
    const bridge = makeDesktopBridge({
      updateClientSettings: (patch) =>
        new Promise<ClientSettings>((resolve, reject) => {
          saves.push(patch);
          answers.push({
            resolve: () => {
              stored = { ...stored, ...patch };
              resolve(stored);
            },
            reject,
          });
        }),
      onClientSettingsChanged: (listener) => {
        announce = listener;
        return () => undefined;
      },
    });
    return {
      bridge,
      saves,
      answers,
      changeFromAnotherWindow: (patch: ClientSettingsPatch) => {
        stored = { ...stored, ...patch };
        announce(stored);
      },
    };
  }

  const until = async (done: () => boolean) => {
    for (let tries = 0; tries < 100 && !done(); tries += 1) await Promise.resolve();
  };

  it("saves device settings in order, and a failed save's put-back stays out of the next save", async () => {
    const { bridge, saves, answers } = makeAnsweredSaves();
    getWindowForTest().desktopBridge = bridge;
    const { getClientSettings, updateClientSettingsAndPersist } =
      await import("./hooks/useSettings");

    const first = updateClientSettingsAndPersist({ timestampFormat: "24-hour" });
    await until(() => saves.length === 1);
    expect(saves[0]).toEqual({ timestampFormat: "24-hour" });
    const second = updateClientSettingsAndPersist({ diffWordWrap: false });
    await until(() => saves.length === 2);
    // The second save waits for the first, whatever order they'd finish in.
    expect(saves).toHaveLength(1);

    answers[0]!.reject(new Error("disk full"));
    await expect(first).rejects.toThrow("disk full");
    await until(() => saves.length === 2);
    // It saves what's owed: the failed change was put back, its own is kept.
    expect(saves[1]).toEqual({ diffWordWrap: false });
    expect(getClientSettings().timestampFormat).toBe("locale");
    answers[1]!.resolve();
    await expect(second).resolves.toBeUndefined();

    // Two writes of the same value: the first failing doesn't undo the second.
    const third = updateClientSettingsAndPersist({ timestampFormat: "12-hour" });
    await until(() => saves.length === 3);
    const fourth = updateClientSettingsAndPersist({ timestampFormat: "12-hour" });
    answers[2]!.reject(new Error("disk full"));
    await expect(third).rejects.toThrow("disk full");
    await until(() => saves.length === 4);
    expect(saves[3]).toEqual({ timestampFormat: "12-hour" });
    answers[3]!.resolve();
    await expect(fourth).resolves.toBeUndefined();
  });

  it("keeps a failed plain write owed, so the next save still carries it", async () => {
    const { bridge, saves, answers } = makeAnsweredSaves();
    getWindowForTest().desktopBridge = bridge;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { getClientSettings, updateClientSettingsAndPersist, updateSettings } =
      await import("./hooks/useSettings");
    await updateClientSettingsAndPersist({});

    updateSettings({ diffWordWrap: false });
    await until(() => saves.length === 1);
    answers[0]!.reject(new Error("disk full"));
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalled());
    expect(getClientSettings().diffWordWrap).toBe(false);

    const next = updateClientSettingsAndPersist({ timestampFormat: "24-hour" });
    await until(() => saves.length === 2);
    expect(saves[1]).toEqual({ diffWordWrap: false, timestampFormat: "24-hour" });
    answers[1]!.resolve();
    await expect(next).resolves.toBeUndefined();
  });

  it("keeps a newer choice made in Settings over a device write and its failure", async () => {
    const { bridge, saves, answers } = makeAnsweredSaves();
    getWindowForTest().desktopBridge = bridge;
    const { getClientSettings, updateClientSettingsAndPersist, updateSettings } =
      await import("./hooks/useSettings");

    // The agent's change waits behind a save in flight; a choice made after it stands.
    updateSettings({ diffWordWrap: false });
    await until(() => saves.length === 1);
    const queued = updateClientSettingsAndPersist({ timestampFormat: "24-hour" });
    await vi.waitFor(() => expect(getClientSettings().timestampFormat).toBe("24-hour"));
    updateSettings({ timestampFormat: "12-hour" });
    answers[0]!.resolve();
    await until(() => saves.length === 2);
    expect(saves[1]).toEqual({ timestampFormat: "12-hour" });
    answers[1]!.resolve();
    await expect(queued).resolves.toBeUndefined();
    // That save held the choice too, so the one behind it has nothing to send.
    await vi.waitFor(() => expect(saves).toHaveLength(2));

    // The same value written by hand while a device write's save fails: it stays.
    const failing = updateClientSettingsAndPersist({ timestampFormat: "24-hour" });
    await until(() => saves.length === 3);
    updateSettings({ timestampFormat: "24-hour" });
    answers[2]!.reject(new Error("disk full"));
    await expect(failing).rejects.toThrow("disk full");
    await until(() => saves.length === 4);
    expect(saves[3]).toEqual({ timestampFormat: "24-hour" });
    answers[3]!.resolve();
  });

  it("puts overlapping failed device writes back to where they started", async () => {
    const { bridge, saves, answers } = makeAnsweredSaves();
    getWindowForTest().desktopBridge = bridge;
    const { getClientSettings, updateClientSettingsAndPersist, updateSettings } =
      await import("./hooks/useSettings");
    const first = updateClientSettingsAndPersist({ timestampFormat: "24-hour" });
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    const second = updateClientSettingsAndPersist({ timestampFormat: "12-hour" });
    answers[0]!.reject(new Error("disk full"));
    await expect(first).rejects.toThrow("disk full");
    await vi.waitFor(() => expect(saves).toHaveLength(2));
    answers[1]!.reject(new Error("disk full"));
    await expect(second).rejects.toThrow("disk full");
    expect(getClientSettings().timestampFormat).toBe("locale");

    // Once loaded, a write made right after an agent's write follows it.
    const third = updateClientSettingsAndPersist({ timestampFormat: "24-hour" });
    updateSettings({ timestampFormat: "12-hour" });
    expect(getClientSettings().timestampFormat).toBe("12-hour");
    await vi.waitFor(() => expect(saves).toHaveLength(3));
    expect(saves[2]).toEqual({ timestampFormat: "12-hour" });
    answers[2]!.resolve();
    await third;
  });

  it("follows another window's change but keeps its own unsaved setting", async () => {
    const { bridge, saves, answers, changeFromAnotherWindow } = makeAnsweredSaves();
    getWindowForTest().desktopBridge = bridge;
    const { getClientSettings, updateClientSettingsAndPersist } =
      await import("./hooks/useSettings");
    await updateClientSettingsAndPersist({});

    const unchanged = getClientSettings();
    changeFromAnotherWindow({});
    // Nothing changed for this window, so nothing here re-renders.
    expect(getClientSettings()).toBe(unchanged);

    const own = updateClientSettingsAndPersist({ timestampFormat: "24-hour" });
    await until(() => saves.length === 1);
    changeFromAnotherWindow({ timestampFormat: "12-hour", diffWordWrap: false });
    expect(getClientSettings()).toMatchObject({
      timestampFormat: "24-hour",
      diffWordWrap: false,
    });

    // Its save names only its own setting, and once stored the setting follows again.
    expect(saves[0]).toEqual({ timestampFormat: "24-hour" });
    answers[0]!.resolve();
    await own;
    changeFromAnotherWindow({ timestampFormat: "12-hour" });
    expect(getClientSettings().timestampFormat).toBe("12-hour");

    // A failed write goes back to what the other window last stored.
    const failing = updateClientSettingsAndPersist({ timestampFormat: "24-hour" });
    await until(() => saves.length === 2);
    answers[1]!.reject(new Error("disk full"));
    await expect(failing).rejects.toThrow("disk full");
    expect(getClientSettings().timestampFormat).toBe("12-hour");
  });

  it("doesn't let hydration undo a write made while settings were loading", async () => {
    const { bridge, saves, answers } = makeAnsweredSaves();
    let answerRead: (settings: ClientSettings) => void = () => undefined;
    bridge.getClientSettings = () =>
      new Promise((resolve) => {
        answerRead = resolve;
      });
    getWindowForTest().desktopBridge = bridge;
    const { getClientSettings, updateClientSettingsAndPersist, updateSettings } =
      await import("./hooks/useSettings");

    const loaded = updateClientSettingsAndPersist({});
    updateSettings({ diffWordWrap: false });
    await until(() => saves.length === 1);
    // Only the write goes to storage, not the defaults this window still holds.
    expect(saves[0]).toEqual({ diffWordWrap: false });

    answerRead({ ...DEFAULT_CLIENT_SETTINGS, timestampFormat: "12-hour", diffWordWrap: true });
    await until(() => getClientSettings().timestampFormat === "12-hour");
    expect(getClientSettings()).toMatchObject({
      timestampFormat: "12-hour",
      diffWordWrap: false,
    });
    answers[0]!.resolve();
    await loaded;
  });

  it("reads and writes under the browser's cross-tab lock, so another tab's save survives", async () => {
    const { readBrowserClientSettings, updateBrowserClientSettings } =
      await import("./clientPersistenceStorage");
    let release = () => {};
    const otherTabDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal("navigator", {
      locks: {
        request: async (_name: string, run: () => unknown) => {
          await otherTabDone;
          return run();
        },
      },
    });
    const mine = updateBrowserClientSettings({ timestampFormat: "24-hour" });
    // Another tab holds the lock and saves its own setting meanwhile.
    vi.stubGlobal("navigator", {});
    await updateBrowserClientSettings({ diffWordWrap: false });
    release();
    await expect(mine).resolves.toMatchObject({ timestampFormat: "24-hour", diffWordWrap: false });
    expect(readBrowserClientSettings()).toMatchObject({
      timestampFormat: "24-hour",
      diffWordWrap: false,
    });
    vi.unstubAllGlobals();
  });

  it("lets a write made right after a device write stand, even before settings load", async () => {
    let finishLoading: (settings: null) => void = () => {};
    const patches: Array<Record<string, unknown>> = [];
    getWindowForTest().desktopBridge = makeDesktopBridge({
      getClientSettings: () =>
        new Promise((resolve) => {
          finishLoading = resolve;
        }),
      updateClientSettings: async (patch) => {
        patches.push({ ...patch });
        return { ...DEFAULT_CLIENT_SETTINGS, ...patch };
      },
    });
    const { getClientSettings, updateClientSettingsAndPersist, updateSettings } =
      await import("./hooks/useSettings");
    const write = updateClientSettingsAndPersist({ timestampFormat: "24-hour" });
    updateSettings({ timestampFormat: "12-hour" });
    expect(getClientSettings().timestampFormat).toBe("12-hour");
    finishLoading(null);
    await write;
    expect(getClientSettings().timestampFormat).toBe("12-hour");
    expect(patches.at(-1)).toMatchObject({ timestampFormat: "12-hour" });
  });

  it("keeps two browser tabs' changes apart, and a tab follows the other's change", async () => {
    const listeners = new Map<string, (event: unknown) => void>();
    const testWindow = getWindowForTest() as unknown as {
      addEventListener: (type: string, listener: (event: unknown) => void) => void;
      removeEventListener: () => void;
    };
    testWindow.addEventListener = (type, listener) => listeners.set(type, listener);
    testWindow.removeEventListener = () => undefined;
    vi.stubGlobal("document", {
      visibilityState: "visible",
      addEventListener: (type: string, listener: (event: unknown) => void) =>
        listeners.set(type, listener),
      removeEventListener: () => undefined,
    });
    const { CLIENT_SETTINGS_STORAGE_KEY } = await import("./clientPersistenceStorage");
    const { getClientSettings, updateClientSettingsAndPersist } =
      await import("./hooks/useSettings");
    await updateClientSettingsAndPersist({});

    // Tab B stores its change. This tab's copy is stale until it hears about it...
    const stored = () =>
      JSON.parse(
        window.localStorage.getItem(CLIENT_SETTINGS_STORAGE_KEY) ?? "{}",
      ) as ClientSettings;
    window.localStorage.setItem(
      CLIENT_SETTINGS_STORAGE_KEY,
      JSON.stringify({ ...stored(), diffWordWrap: false }),
    );
    expect(getClientSettings().diffWordWrap).toBe(true);

    // ...and its own save doesn't overwrite B's change from that stale copy.
    await updateClientSettingsAndPersist({ timestampFormat: "24-hour" });
    expect(stored()).toMatchObject({ diffWordWrap: false, timestampFormat: "24-hour" });

    listeners.get("storage")?.({ key: "threadlines:unrelated" });
    expect(getClientSettings().diffWordWrap).toBe(true);
    listeners.get("storage")?.({ key: CLIENT_SETTINGS_STORAGE_KEY });
    expect(getClientSettings().diffWordWrap).toBe(false);

    // A tab that missed the event, frozen on a phone, looks again when it's back in view.
    window.localStorage.setItem(
      CLIENT_SETTINGS_STORAGE_KEY,
      JSON.stringify({ ...stored(), diffWordWrap: true }),
    );
    listeners.get("visibilitychange")?.({});
    expect(getClientSettings().diffWordWrap).toBe(true);
    vi.unstubAllGlobals();
  });

  it("falls back to browser storage for persistence when the desktop bridge is missing", async () => {
    const { createLocalApi } = await import("./localApi");
    const api = createLocalApi(rpcClientMock as never);
    const clientSettings = {
      agentBrowserApprovedDomains: {},
      agentBrowserSitePolicy: "ask" as const,
      agentBrowserProjectSitePolicy: {},
      agentBrowserTrustedCertificates: {},
      browserNewTabSize: null,
      browserSearchEngine: "google" as const,
      browserSignIns: "shared" as const,
      autoOpenAgentsPanel: false,
      alertSound: false,
      chatChangedFilesDefaultExpanded: false,
      foldProgressNotes: true,
      composerContinueNumberedLists: false,
      confirmThreadArchive: true,
      confirmThreadDelete: false,
      wrapUpThreadsOnPullRequestSettled: true,
      wrapUpChildThreadsOnFinish: true,
      wrapUpIdleThreads: true,
      dismissedProviderUpdateNotificationKeys: [],
      dictationHoldToRecord: true,
      dictationMicrophoneDeviceId: null,
      diffChangesOnly: false,
      diffIgnoreWhitespace: true,
      diffRenderMode: "stacked" as const,
      diffWordWrap: true,
      fileViewerWordWrap: false,
      terminalFontSize: 12,
      terminalScreenReaderMode: false,
      followUpDelivery: "steer" as const,
      favorites: [],
      openLinksIn: "browser-panel" as const,
      providerModelPreferences: {},
      suppressCrossProviderSwitchWarning: false,
      sidebarGrouping: "none" as const,
      generalChatsPlacement: "page" as const,
      enableYourTurnSidebar: false,
      inboxSort: "recent" as const,
      inboxCustomOrder: [],
      inboxGroupOrder: [],
      inboxCustomGroupOrder: [],
      sidebarProjectGroupingMode: "repository_path" as const,
      sidebarProjectGroupingOverrides: {
        "environment-local:/tmp/project": "separate" as const,
      },
      sidebarProjectSortOrder: "manual" as const,
      sidebarThreadPreviewCount: 6,
      sourceControlPanelDefaultOpen: false,
      themeArtInThreads: "some" as const,
      themeMotion: "live" as const,
      themeSameEverywhere: true,
      timestampFormat: "24-hour" as const,
      githubStarPromptStatus: "pending" as const,
      githubStarPromptLastDay: null,
      githubStarProgress: { turnKeys: [] },
    };

    await expect(api.persistence.updateClientSettings(clientSettings)).resolves.toEqual(
      clientSettings,
    );
    await api.persistence.setSavedEnvironmentRegistry([
      {
        environmentId: EnvironmentId.make("environment-local"),
        label: "Primary",
        httpBaseUrl: "http://localhost:3000",
        wsBaseUrl: "ws://localhost:3000",
        createdAt: "2026-04-09T00:00:00.000Z",
        lastConnectedAt: null,
      },
    ]);
    await api.persistence.setSavedEnvironmentSecret(
      EnvironmentId.make("environment-local"),
      "bearer-token",
    );

    await expect(api.persistence.getClientSettings()).resolves.toEqual(clientSettings);
    await expect(api.persistence.getSavedEnvironmentRegistry()).resolves.toEqual([
      {
        environmentId: EnvironmentId.make("environment-local"),
        label: "Primary",
        httpBaseUrl: "http://localhost:3000",
        wsBaseUrl: "ws://localhost:3000",
        createdAt: "2026-04-09T00:00:00.000Z",
        lastConnectedAt: null,
      },
    ]);
    await expect(
      api.persistence.getSavedEnvironmentSecret(EnvironmentId.make("environment-local")),
    ).resolves.toBe("bearer-token");

    await api.persistence.removeSavedEnvironmentSecret(EnvironmentId.make("environment-local"));

    await expect(
      api.persistence.getSavedEnvironmentSecret(EnvironmentId.make("environment-local")),
    ).resolves.toBeNull();
  });
});
