import "../../index.css";

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type EnvironmentApi,
  type ExecutionEnvironmentDescriptor,
  type ServerConfig,
} from "@threadlines/contracts";
import * as Option from "effect/Option";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useLocation,
} from "@tanstack/react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { useSyncExternalStore } from "react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import {
  resetPrimaryEnvironmentDescriptorForTests,
  writePrimaryEnvironmentDescriptor,
} from "../../environments/primary";
import { resetSourceControlDiscoveryStateForTests } from "../../lib/sourceControlDiscoveryState";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../../rpc/atomRegistry";
import { clearServerConfig, setServerConfigSnapshot } from "../../rpc/serverState";
import { FleetSourceControlGroup } from "./FleetSourceControlGroup";

const PRIMARY_ENV = EnvironmentId.make("env-mac");
const LINKED_ENV = EnvironmentId.make("env-win");

const runtimeHarness = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let version = 0;
  const emit = () => {
    version += 1;
    for (const listener of listeners) {
      listener();
    }
  };
  const harness = {
    registryById: {} as Record<string, unknown>,
    runtimeById: {} as Record<string, unknown>,
    connections: new Map<string, unknown>(),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getVersion: () => version,
    patchRuntime: (environmentId: string, patch: Record<string, unknown>) => {
      const existing = (harness.runtimeById[environmentId] as
        | Record<string, unknown>
        | undefined) ?? {
        connectionState: "disconnected",
        authState: "unknown",
        lastError: null,
        lastErrorAt: null,
        role: null,
        descriptor: null,
        serverConfig: null,
        serverConfigStale: false,
        serverConfigStreamVersion: 0,
        connectedAt: null,
        disconnectedAt: null,
        route: null,
        waitingToReconnect: false,
        disconnectedByUser: false,
        replacedByAnotherWindow: false,
      };
      harness.runtimeById = {
        ...harness.runtimeById,
        [environmentId]: { ...existing, ...patch },
      };
      emit();
    },
    setRegistry: (environmentId: string, record: Record<string, unknown>) => {
      harness.registryById = {
        ...harness.registryById,
        [environmentId]: record,
      };
      emit();
    },
    reset: () => {
      harness.registryById = {};
      harness.runtimeById = {};
      harness.connections.clear();
      emit();
    },
  };
  return harness;
});

vi.mock("../../environments/runtime", () => ({
  readBackendEnvironmentConnection: () => null,
  readEnvironmentConnection: (environmentId: string) =>
    runtimeHarness.connections.get(environmentId) ?? null,
  readEnvironmentDescriptor: (environmentId: string) => {
    const runtime = runtimeHarness.runtimeById[environmentId] as
      | { descriptor?: unknown; serverConfig?: { environment?: unknown } | null }
      | undefined;
    return runtime?.descriptor ?? runtime?.serverConfig?.environment ?? null;
  },
  subscribeEnvironmentConnections: () => () => {},
  useSavedEnvironmentRegistryStore: Object.assign(
    (selector: (state: { byId: Record<string, unknown> }) => unknown) => {
      useSyncExternalStore(
        runtimeHarness.subscribe,
        runtimeHarness.getVersion,
        runtimeHarness.getVersion,
      );
      return selector({ byId: runtimeHarness.registryById });
    },
    { getState: () => ({ byId: runtimeHarness.registryById }) },
  ),
  useSavedEnvironmentRuntimeStore: Object.assign(
    (selector: (state: { byId: Record<string, unknown> }) => unknown) => {
      useSyncExternalStore(
        runtimeHarness.subscribe,
        runtimeHarness.getVersion,
        runtimeHarness.getVersion,
      );
      return selector({ byId: runtimeHarness.runtimeById });
    },
    {
      getState: () => ({
        byId: runtimeHarness.runtimeById,
        patch: (environmentId: string, patch: Record<string, unknown>) =>
          runtimeHarness.patchRuntime(environmentId, patch),
      }),
    },
  ),
}));

function makeDescriptor(
  environmentId: EnvironmentId,
  label: string,
): ExecutionEnvironmentDescriptor {
  return {
    environmentId,
    label,
    platform: { os: "windows", arch: "x64" },
    serverVersion: "0.0.0-test",
    capabilities: {
      repositoryIdentity: true,
      sourceControlHostAuth: true,
      sourceControlProjectOverrides: true,
    },
  };
}

function makeServerConfig(
  environmentId: EnvironmentId,
  label: string,
  settings: Partial<typeof DEFAULT_SERVER_SETTINGS> = {},
): ServerConfig {
  return {
    environment: makeDescriptor(environmentId, label),
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "tl_session",
    },
    cwd: "C:/code",
    keybindingsConfigPath: "C:/code/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "C:/code/logs",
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

function LocationReadout() {
  const href = useLocation({ select: (location) => location.href });
  return <output data-testid="current-href">{href}</output>;
}

async function renderFleetSourceControl(environmentId: EnvironmentId, label: string) {
  const rootRoute = createRootRoute({
    component: () => (
      <div>
        <LocationReadout />
        <FleetSourceControlGroup environmentId={environmentId} label={label} />
      </div>
    ),
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
  });
  const sourceControlRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/source-control",
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, sourceControlRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(
    <AppAtomRegistryProvider>
      <RouterProvider router={router} />
    </AppAtomRegistryProvider>,
  );
}

describe("FleetSourceControlGroup", () => {
  let mounted: Awaited<ReturnType<typeof render>> | null = null;

  beforeEach(() => {
    runtimeHarness.reset();
    resetAppAtomRegistryForTests();
    resetSourceControlDiscoveryStateForTests();
    resetPrimaryEnvironmentDescriptorForTests();
    __resetEnvironmentApiOverridesForTests();
    clearServerConfig();
    writePrimaryEnvironmentDescriptor(makeDescriptor(PRIMARY_ENV, "Primary Mac"));
    setServerConfigSnapshot(makeServerConfig(PRIMARY_ENV, "Primary Mac"));
  });

  afterEach(async () => {
    if (mounted) {
      await mounted.unmount();
      mounted = null;
    }
    runtimeHarness.reset();
    resetAppAtomRegistryForTests();
    resetSourceControlDiscoveryStateForTests();
    resetPrimaryEnvironmentDescriptorForTests();
    __resetEnvironmentApiOverridesForTests();
    clearServerConfig();
  });

  it("shows a connected linked computer's Git tools, accounts, and defaults, and links to its Source Control settings", async () => {
    const discoverLinked = vi.fn(async () => ({
      versionControlSystems: [
        {
          kind: "git" as const,
          label: "Git",
          executable: "git",
          implemented: true,
          status: "available" as const,
          version: Option.some("git version 2.49.0.windows.1"),
          installHint: "Install Git.",
          detail: Option.none(),
        },
      ],
      sourceControlProviders: [
        {
          kind: "github" as const,
          label: "GitHub",
          executable: "gh",
          status: "available" as const,
          version: Option.some("2.65.0"),
          installHint: "Install gh.",
          detail: Option.none(),
          auth: {
            status: "authenticated" as const,
            account: Option.some("will"),
            host: Option.some("github.com"),
            detail: Option.none(),
            accounts: [
              {
                host: "github.com",
                account: Option.some("will"),
                status: "authenticated" as const,
                detail: Option.none(),
              },
              {
                host: "git.acme.internal",
                account: Option.some("will-corp"),
                status: "authenticated" as const,
                detail: Option.none(),
              },
            ],
          },
        },
        {
          kind: "gitlab" as const,
          label: "GitLab",
          executable: "glab",
          status: "available" as const,
          version: Option.some("1.50.0"),
          installHint: "Install glab.",
          detail: Option.none(),
          auth: {
            status: "authenticated" as const,
            account: Option.some("will"),
            host: Option.some("gitlab.com"),
            detail: Option.none(),
          },
        },
      ],
    }));

    const projectA = ProjectId.make("project-a");
    runtimeHarness.setRegistry(LINKED_ENV, { environmentId: LINKED_ENV, label: "Windows PC" });
    runtimeHarness.patchRuntime(LINKED_ENV, {
      connectionState: "connected",
      authState: "authenticated",
      descriptor: makeDescriptor(LINKED_ENV, "Windows PC"),
      serverConfig: makeServerConfig(LINKED_ENV, "Windows PC", {
        sourceControlDefaultCommitAction: "commit",
        sourceControlDefaultBranchPushPolicy: "feature_branch",
        sourceControlBranchPrefix: "win/",
        autoCleanupUnusedWorktreesDays: 7,
        sourceControlProjectOverrides: {
          [projectA]: { branchPrefix: "svc/" },
        },
      }),
      serverConfigStale: false,
      serverConfigStreamVersion: 1,
    });
    __setEnvironmentApiOverrideForTests(LINKED_ENV, {
      settings: { update: vi.fn() },
    } as unknown as EnvironmentApi);
    runtimeHarness.connections.set(LINKED_ENV, {
      environmentId: LINKED_ENV,
      client: {
        server: {
          discoverSourceControl: discoverLinked,
        },
      },
    });

    mounted = await renderFleetSourceControl(LINKED_ENV, "Windows PC");

    await expect
      .element(page.getByText("Git 2.49.0.windows.1 · GitHub (2 accounts), GitLab"))
      .toBeVisible();
    await expect
      .element(
        page.getByText(
          'Commit only · Default branch: Always create a feature branch · Prefix "win/" · Clean up worktrees after 7 days · 1 project with overrides',
        ),
      )
      .toBeVisible();

    await page.getByRole("button", { name: "Open Source Control settings" }).click();
    await expect
      .element(page.getByTestId("current-href"))
      .toHaveTextContent(`/settings/source-control?environment=${LINKED_ENV}`);
  });

  it("shows an offline status without probing discovery when a linked computer is disconnected", async () => {
    const discoverLinked = vi.fn(async () => ({
      versionControlSystems: [],
      sourceControlProviders: [],
    }));
    runtimeHarness.setRegistry(LINKED_ENV, { environmentId: LINKED_ENV, label: "Windows PC" });
    runtimeHarness.patchRuntime(LINKED_ENV, {
      connectionState: "disconnected",
      descriptor: makeDescriptor(LINKED_ENV, "Windows PC"),
      serverConfig: makeServerConfig(LINKED_ENV, "Windows PC"),
      serverConfigStale: true,
    });
    runtimeHarness.connections.set(LINKED_ENV, {
      environmentId: LINKED_ENV,
      client: {
        server: {
          discoverSourceControl: discoverLinked,
        },
      },
    });

    mounted = await renderFleetSourceControl(LINKED_ENV, "Windows PC");

    await expect.element(page.getByText("Not connected")).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Connect Windows PC to view its Git tools, hosting accounts, and Source Control defaults.",
        ),
      )
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Open Source Control settings" }))
      .not.toBeInTheDocument();
    expect(discoverLinked).not.toHaveBeenCalled();
  });

  it("reports unknown hosting auth status instead of claiming no accounts are signed in", async () => {
    runtimeHarness.setRegistry(LINKED_ENV, { environmentId: LINKED_ENV, label: "Windows PC" });
    runtimeHarness.patchRuntime(LINKED_ENV, {
      connectionState: "connected",
      authState: "authenticated",
      descriptor: makeDescriptor(LINKED_ENV, "Windows PC"),
      serverConfig: makeServerConfig(LINKED_ENV, "Windows PC"),
      serverConfigStale: false,
      serverConfigStreamVersion: 1,
    });
    __setEnvironmentApiOverrideForTests(LINKED_ENV, {
      settings: { update: vi.fn() },
    } as unknown as EnvironmentApi);
    runtimeHarness.connections.set(LINKED_ENV, {
      environmentId: LINKED_ENV,
      client: {
        server: {
          discoverSourceControl: vi.fn(async () => ({
            versionControlSystems: [
              {
                kind: "git" as const,
                label: "Git",
                executable: "git",
                implemented: true,
                status: "available" as const,
                version: Option.some("git version 2.50.0"),
                installHint: "Install Git.",
                detail: Option.none(),
              },
            ],
            sourceControlProviders: [
              {
                kind: "github" as const,
                label: "GitHub",
                executable: "gh",
                status: "available" as const,
                version: Option.some("2.65.0"),
                installHint: "Install gh.",
                detail: Option.none(),
                auth: {
                  status: "unknown" as const,
                  account: Option.none(),
                  host: Option.none(),
                  detail: Option.some("gh auth status timed out"),
                },
              },
            ],
          })),
        },
      },
    });

    mounted = await renderFleetSourceControl(LINKED_ENV, "Windows PC");

    await expect.element(page.getByText("Git 2.50.0 · Hosting auth status unknown")).toBeVisible();
  });
});
