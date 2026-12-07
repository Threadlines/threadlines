import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type EnvironmentApi,
  type ExecutionEnvironmentDescriptor,
  type ServerConfig,
  type ServerSettings,
} from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../environmentApi";
import { writePrimaryEnvironmentDescriptor } from "../environments/primary";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime";
import { clearServerConfig, getServerConfig, setServerConfigSnapshot } from "../rpc/serverState";
import { useStore } from "../store";
import {
  __resetComputerServerSettingsWriteStateForTests,
  updateComputerServerSettingsAndPersist,
} from "./useComputerServerSettings";

const PRIMARY_ENV = EnvironmentId.make("env-primary");
const LINKED_ENV = EnvironmentId.make("env-linked");

function makeDescriptor(
  environmentId: EnvironmentId,
  label: string,
): ExecutionEnvironmentDescriptor {
  return {
    environmentId,
    label,
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.0.0-test",
    capabilities: {
      repositoryIdentity: true,
      sourceControlHostAuth: true,
      sourceControlProjectOverrides: true,
      customWorktreesDirectory: true,
    },
  };
}

function makeServerConfig(
  environmentId: EnvironmentId,
  label: string,
  settings: Partial<ServerSettings> = {},
): ServerConfig {
  return {
    environment: makeDescriptor(environmentId, label),
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "tl_session",
    },
    cwd: "/repo",
    keybindingsConfigPath: "/tmp/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/tmp/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      ...settings,
    },
  };
}

describe("updateComputerServerSettingsAndPersist", () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    vi.stubGlobal("window", {
      nativeApi: {
        persistence: {
          setSavedEnvironmentRegistry: vi.fn(async () => undefined),
        },
        server: {
          updateSettings: vi.fn(async (patch: Partial<ServerSettings>) => ({
            ...DEFAULT_SERVER_SETTINGS,
            ...patch,
          })),
        },
      },
    });
    writePrimaryEnvironmentDescriptor(makeDescriptor(PRIMARY_ENV, "Primary Mac"));
    setServerConfigSnapshot(
      makeServerConfig(PRIMARY_ENV, "Primary Mac", { sourceControlBranchPrefix: "mac/" }),
    );
    useSavedEnvironmentRegistryStore.getState().reset();
    useSavedEnvironmentRuntimeStore.getState().reset();
    useStore.setState({ environmentStateById: {}, activeEnvironmentId: PRIMARY_ENV });
    __resetEnvironmentApiOverridesForTests();
    __resetComputerServerSettingsWriteStateForTests();
  });

  afterEach(() => {
    __resetEnvironmentApiOverridesForTests();
    __resetComputerServerSettingsWriteStateForTests();
    useSavedEnvironmentRegistryStore.getState().reset();
    useSavedEnvironmentRuntimeStore.getState().reset();
    clearServerConfig();
    if (originalWindow === undefined) {
      vi.unstubAllGlobals();
    } else {
      vi.stubGlobal("window", originalWindow);
    }
  });

  it("supports non-optimistic writes on primary so rejected paths never stick in client state", async () => {
    const updatePrimary = vi.fn(async () => {
      throw new Error("Directory is not writable");
    });
    (
      window as unknown as { nativeApi: { server: { updateSettings: unknown } } }
    ).nativeApi.server.updateSettings = updatePrimary;

    await expect(
      updateComputerServerSettingsAndPersist(
        PRIMARY_ENV,
        { worktreesDirectory: "/readonly/worktrees" },
        { optimistic: false },
      ),
    ).rejects.toThrow("Directory is not writable");

    expect(updatePrimary).toHaveBeenCalledWith({ worktreesDirectory: "/readonly/worktrees" });
    expect(getServerConfig()?.settings.worktreesDirectory).toBe("");
  });

  it("writes to a linked computer's EnvironmentApi without modifying primary settings", async () => {
    const sharedProjectId = ProjectId.make("project-shared");
    setServerConfigSnapshot(
      makeServerConfig(PRIMARY_ENV, "Primary Mac", {
        sourceControlProjectOverrides: {
          [sharedProjectId]: { branchPrefix: "mac-override/" },
        },
      }),
    );
    useSavedEnvironmentRuntimeStore.getState().patch(LINKED_ENV, {
      connectionState: "connected",
      descriptor: makeDescriptor(LINKED_ENV, "Linux Box"),
      serverConfig: makeServerConfig(LINKED_ENV, "Linux Box", {
        sourceControlBranchPrefix: "linux/",
        sourceControlProjectOverrides: {
          [sharedProjectId]: { branchPrefix: "linux-override/" },
        },
      }),
      serverConfigStale: false,
      serverConfigStreamVersion: 1,
    });

    const updateLinked = vi.fn(async () => ({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlBranchPrefix: "linux/",
      sourceControlProjectOverrides: {},
    }));
    __setEnvironmentApiOverrideForTests(LINKED_ENV, {
      settings: { update: updateLinked },
    } as unknown as EnvironmentApi);

    await updateComputerServerSettingsAndPersist(LINKED_ENV, {
      sourceControlProjectOverrides: { [sharedProjectId]: null },
    });

    expect(updateLinked).toHaveBeenCalledWith({
      sourceControlProjectOverrides: { [sharedProjectId]: null },
    });
    expect(
      useSavedEnvironmentRuntimeStore.getState().byId[LINKED_ENV]?.serverConfig?.settings
        .sourceControlProjectOverrides,
    ).toEqual({});
    // Primary computer's override for the same ProjectId stays untouched.
    expect(getServerConfig()?.settings.sourceControlProjectOverrides).toEqual({
      [sharedProjectId]: { branchPrefix: "mac-override/" },
    });
  });

  it("refuses writes to a linked computer while serverConfigStale is true on reconnect", async () => {
    useSavedEnvironmentRuntimeStore.getState().patch(LINKED_ENV, {
      connectionState: "connected",
      descriptor: makeDescriptor(LINKED_ENV, "Linux Box"),
      serverConfig: makeServerConfig(LINKED_ENV, "Linux Box", {
        sourceControlBranchPrefix: "old/",
      }),
      serverConfigStale: true,
      serverConfigStreamVersion: 1,
    });

    const updateLinked = vi.fn(async () => DEFAULT_SERVER_SETTINGS);
    __setEnvironmentApiOverrideForTests(LINKED_ENV, {
      settings: { update: updateLinked },
    } as unknown as EnvironmentApi);

    await expect(
      updateComputerServerSettingsAndPersist(LINKED_ENV, {
        sourceControlBranchPrefix: "new/",
      }),
    ).rejects.toThrow("Computer settings are not ready yet.");
    expect(updateLinked).not.toHaveBeenCalled();
  });

  it("does not let a slow RPC reply overwrite a newer config stream update", async () => {
    useSavedEnvironmentRuntimeStore.getState().patch(LINKED_ENV, {
      connectionState: "connected",
      descriptor: makeDescriptor(LINKED_ENV, "Linux Box"),
      serverConfig: makeServerConfig(LINKED_ENV, "Linux Box", {
        sourceControlBranchPrefix: "initial/",
      }),
      serverConfigStale: false,
      serverConfigStreamVersion: 2,
    });

    let resolveRpc!: (value: ServerSettings) => void;
    const updateLinked = vi.fn(
      () =>
        new Promise<ServerSettings>((resolve) => {
          resolveRpc = resolve;
        }),
    );
    __setEnvironmentApiOverrideForTests(LINKED_ENV, {
      settings: { update: updateLinked },
    } as unknown as EnvironmentApi);

    const pendingWrite = updateComputerServerSettingsAndPersist(LINKED_ENV, {
      sourceControlBranchPrefix: "mine/",
    });

    // Another client's edit arrives on the ordered config stream while our RPC is in flight.
    const current = useSavedEnvironmentRuntimeStore.getState().byId[LINKED_ENV]!;
    useSavedEnvironmentRuntimeStore.getState().patch(LINKED_ENV, {
      serverConfig: {
        ...current.serverConfig!,
        settings: {
          ...current.serverConfig!.settings,
          sourceControlBranchPrefix: "other-client/",
        },
      },
      serverConfigStreamVersion: 3,
    });

    resolveRpc({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlBranchPrefix: "mine/",
    });
    await pendingWrite;

    expect(
      useSavedEnvironmentRuntimeStore.getState().byId[LINKED_ENV]?.serverConfig?.settings
        .sourceControlBranchPrefix,
    ).toBe("other-client/");
  });

  it("restores pre-optimistic linked settings when an optimistic RPC fails and no newer stream arrived", async () => {
    useSavedEnvironmentRuntimeStore.getState().patch(LINKED_ENV, {
      connectionState: "connected",
      descriptor: makeDescriptor(LINKED_ENV, "Linux Box"),
      serverConfig: makeServerConfig(LINKED_ENV, "Linux Box", {
        sourceControlBranchPrefix: "before/",
      }),
      serverConfigStale: false,
      serverConfigStreamVersion: 1,
    });

    __setEnvironmentApiOverrideForTests(LINKED_ENV, {
      settings: {
        update: vi.fn(async () => {
          throw new Error("RPC failed");
        }),
      },
    } as unknown as EnvironmentApi);

    await expect(
      updateComputerServerSettingsAndPersist(LINKED_ENV, {
        sourceControlBranchPrefix: "after/",
      }),
    ).rejects.toThrow("RPC failed");

    expect(
      useSavedEnvironmentRuntimeStore.getState().byId[LINKED_ENV]?.serverConfig?.settings
        .sourceControlBranchPrefix,
    ).toBe("before/");
  });
});
