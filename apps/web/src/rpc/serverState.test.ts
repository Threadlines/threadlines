import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerLifecycleStreamEvent,
  type ServerProvider,
} from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { getServerConfig, resetServerStateForTests, startServerStateSync } from "./serverState";
import {
  readPullRequestRecord,
  receivePullRequestRecord,
  clearPullRequestRecordsForEnvironment,
} from "../environments/pullRequests/pullRequestRecordsStore";
import { subscribeSourceControlAuthChanges } from "../lib/sourceControlAuthEvents";

function registerListener<T>(listeners: Set<(event: T) => void>, listener: (event: T) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function createDeferredPromise<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });

  return { promise, resolve };
}

const lifecycleListeners = new Set<(event: ServerLifecycleStreamEvent) => void>();
const configListeners = new Set<(event: ServerConfigStreamEvent) => void>();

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

const serverApi = {
  getConfig: vi.fn<() => Promise<ServerConfig>>(),
  subscribeConfig: vi.fn((listener: (event: ServerConfigStreamEvent) => void) =>
    registerListener(configListeners, listener),
  ),
  subscribeLifecycle: vi.fn((listener: (event: ServerLifecycleStreamEvent) => void) =>
    registerListener(lifecycleListeners, listener),
  ),
};

function emitServerConfigEvent(event: ServerConfigStreamEvent) {
  for (const listener of configListeners) {
    listener(event);
  }
}

async function waitFor(assertion: () => void, timeoutMs = 1_000): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() - startedAt >= timeoutMs) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  lifecycleListeners.clear();
  configListeners.clear();
  resetServerStateForTests();
});

afterEach(() => {
  resetServerStateForTests();
});

describe("serverState", () => {
  it("keeps the streamed snapshot when it arrives before the fallback fetch resolves", async () => {
    const deferred = createDeferredPromise<ServerConfig>();
    serverApi.getConfig.mockReturnValueOnce(deferred.promise);
    const stop = startServerStateSync(serverApi);

    const streamedConfig: ServerConfig = {
      ...baseServerConfig,
      cwd: "/tmp/from-stream",
    };

    emitServerConfigEvent({
      version: 1,
      type: "snapshot",
      config: streamedConfig,
    });

    await waitFor(() => {
      expect(getServerConfig()).toEqual(streamedConfig);
    });

    deferred.resolve(baseServerConfig);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(getServerConfig()).toEqual(streamedConfig);
    stop();
  });

  it("evicts cached pull request records and notifies auth subscribers when sourceControlAuthRevision changes", async () => {
    serverApi.getConfig.mockResolvedValueOnce({
      ...baseServerConfig,
      sourceControlAuthRevision: 0,
    });
    const authChanges: Array<readonly [EnvironmentId | null, string]> = [];
    const unsubscribeAuth = subscribeSourceControlAuthChanges((envId, origin) => {
      authChanges.push([envId, origin]);
    });
    const stop = startServerStateSync(serverApi);

    await waitFor(() => {
      expect(getServerConfig()?.sourceControlAuthRevision).toBe(0);
    });

    receivePullRequestRecord(baseEnvironment.environmentId, {
      provider: "github",
      host: "github.com",
      repository: "acme/private",
      number: 7,
      sequence: 1,
      observedAt: "2026-08-31T10:00:00.000Z",
      title: "Private PR from previous account",
      url: "https://github.com/acme/private/pull/7",
      headBranch: "secret-branch",
      state: "open",
    });
    expect(
      readPullRequestRecord(baseEnvironment.environmentId, {
        url: "https://github.com/acme/private/pull/7",
        host: "github.com",
        repository: "acme/private",
        number: 7,
      }),
    ).toBeDefined();
    // Initial snapshot with revision 0 must not trigger spurious eviction.
    expect(authChanges).toEqual([]);

    // Another tab or device changed host auth on the server, bumping the revision.
    emitServerConfigEvent({
      version: 1,
      type: "snapshot",
      config: {
        ...baseServerConfig,
        sourceControlAuthRevision: 1,
      },
    });

    expect(
      readPullRequestRecord(baseEnvironment.environmentId, {
        url: "https://github.com/acme/private/pull/7",
        host: "github.com",
        repository: "acme/private",
        number: 7,
      }),
    ).toBeUndefined();
    expect(authChanges).toEqual([[baseEnvironment.environmentId, "server"]]);

    clearPullRequestRecordsForEnvironment(baseEnvironment.environmentId);
    unsubscribeAuth();
    stop();
  });
});
