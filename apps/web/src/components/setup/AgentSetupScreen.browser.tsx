import "../../index.css";

import {
  GENERAL_CHATS_PROJECT_ID,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type GitHubAuthState,
  type LocalApi,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
} from "@threadlines/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  useSearch,
} from "@tanstack/react-router";
import * as Option from "effect/Option";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import {
  resetPrimaryEnvironmentDescriptorForTests,
  writePrimaryEnvironmentDescriptor,
} from "../../environments/primary";
import { resetSourceControlDiscoveryStateForTests } from "../../lib/sourceControlDiscoveryState";
import { __resetLocalApiForTests } from "../../localApi";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../../rpc/atomRegistry";
import { resetServerStateForTests, setServerConfigSnapshot } from "../../rpc/serverState";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStore } from "../../store";
import { ToastProvider } from "../ui/toast";
import { parseSetupStep } from "./agentSetup.logic";
import { AddProjectDialog } from "../addProject/AddProjectDialog";
import { useAddProjectStore } from "../addProject/addProjectStore";
import { useFirstRunSetupDismissalStore } from "./firstRunGate";
import { AgentSetupScreen } from "./AgentSetupScreen";
import { SETUP_PROGRESS_STORAGE_KEY, useSetupProgressStore } from "./setupProgress";
import { resetTestPage } from "../../lib/testPage.browser-harness";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");

function provider(driver: string, overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-04T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function serverConfig(providers: ReadonlyArray<ServerProvider>): ServerConfig {
  return {
    environment: {
      environmentId: ENVIRONMENT_ID,
      label: "Test Mac",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie", "bearer-session-token"],
      sessionCookieName: "threadlines_session",
    },
    cwd: "/repo/project",
    keybindingsConfigPath: "/repo/project/.threadlines/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [...providers],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/repo/project/.threadlines/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: DEFAULT_SERVER_SETTINGS,
  };
}

/** A computer that has loaded and never been used: a first run. */
function seedFreshComputer() {
  useStore.setState({
    activeEnvironmentId: ENVIRONMENT_ID,
    environmentStateById: {
      [ENVIRONMENT_ID]: {
        projectIds: [],
        projectById: {},
        threadIds: [],
        threadIdsByProjectId: {},
        threadShellById: {},
        threadSessionById: {},
        threadTurnStateById: {},
        messagesByThreadId: {},
        activitiesByThreadId: {},
        proposedPlanIdsByThreadId: {},
        proposedPlanByThreadId: {},
        turnDiffIdsByThreadId: {},
        turnDiffSummaryByThreadId: {},
        agentRequestsByThreadId: {},
        sidebarThreadSummaryById: {},
        bootstrapComplete: true,
      },
    },
  } as never);
}

function SetupRoute() {
  const search = useSearch({ strict: false }) as { step?: unknown };
  return <AgentSetupScreen routeStep={parseSetupStep(search.step)} />;
}

function renderSetup(initialEntry = "/setup") {
  const rootRoute = createRootRoute({
    component: () => (
      <TestProviders>
        <Outlet />
        <AddProjectDialog />
      </TestProviders>
    ),
  });
  const setupRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/setup",
    component: SetupRoute,
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <h1>Home</h1>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([setupRoute, indexRoute]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
  return {
    router,
    mounted: render(<RouterProvider router={router} />),
  };
}

function TestProviders({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  return (
    <QueryClientProvider client={queryClient}>
      <AppAtomRegistryProvider>
        <ToastProvider>{children}</ToastProvider>
      </AppAtomRegistryProvider>
    </QueryClientProvider>
  );
}

describe("AgentSetupScreen", () => {
  let mounted: Awaited<ReturnType<typeof renderSetup>["mounted"]> | null = null;

  beforeEach(async () => {
    localStorage.removeItem(SETUP_PROGRESS_STORAGE_KEY);
    useSetupProgressStore.setState({ byEnvironmentId: {} });
    await __resetLocalApiForTests();
    resetAppAtomRegistryForTests();
    resetServerStateForTests();
    writePrimaryEnvironmentDescriptor(serverConfig([]).environment);
    useFirstRunSetupDismissalStore.setState({ dismissedKeys: new Set() });
    seedFreshComputer();
  });

  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    resetPrimaryEnvironmentDescriptorForTests();
    useStore.setState({ activeEnvironmentId: null, environmentStateById: {} } as never);
    resetServerStateForTests();
    resetSourceControlDiscoveryStateForTests();
    resetAppAtomRegistryForTests();
    await __resetLocalApiForTests();
    Reflect.deleteProperty(window, "nativeApi");
    await resetTestPage();
  });

  it("opens GitHub's page once when its sign-in code arrives", async () => {
    const verificationUrl = "https://github.com/login/device";
    let githubAuth: GitHubAuthState = {
      status: "idle",
      verificationUrl: null,
      userCode: null,
      message: null,
    };
    const openExternal = vi.fn(async () => {});
    window.nativeApi = {
      server: {
        discoverSourceControl: async () => ({
          versionControlSystems: [],
          sourceControlProviders: [
            {
              kind: "github",
              label: "GitHub",
              executable: "gh",
              status: "available",
              version: Option.some("2.108.0"),
              installHint: "Install GitHub CLI.",
              detail: Option.none(),
              auth: {
                status: "unauthenticated",
                account: Option.none(),
                host: Option.none(),
                detail: Option.none(),
              },
            },
          ],
        }),
        getSourceControlSetup: async () => ({ tools: [], githubAuth }),
        // The code comes from a later poll, after the row has made room for it.
        startGitHubAuth: async () => {
          const started = { ...githubAuth, status: "running" as const };
          githubAuth = { ...started, verificationUrl, userCode: "ABCD-1234" };
          return started;
        },
      },
      shell: { openExternal },
    } as unknown as LocalApi;
    setServerConfigSnapshot(serverConfig([]));
    mounted = await renderSetup("/setup?step=folder").mounted;

    await page.getByRole("button", { name: "Sign in to GitHub" }).click();
    await expect.element(page.getByText("ABCD-1234", { exact: true })).toBeVisible();
    await expect.poll(() => openExternal.mock.calls).toEqual([[verificationUrl]]);
  });

  it("enables OpenCode and starts one install when the server offers it", async () => {
    const missing = (driver: string, canInstall = true) =>
      provider(driver, {
        installed: false,
        status: "error",
        auth: { status: "unknown" },
        versionAdvisory: {
          status: "unknown",
          currentVersion: null,
          latestVersion: null,
          updateCommand: null,
          canUpdate: false,
          installCommand: canInstall ? "npm install" : null,
          canInstall,
          checkedAt: null,
          message: null,
        },
      });
    const updateProvider = vi.fn().mockResolvedValue({ providers: [] });
    const updateSettings = vi.fn(async (patch: object) => ({
      ...DEFAULT_SERVER_SETTINGS,
      ...patch,
    }));
    const recordSetupEvent = vi.fn(async () => {});
    window.nativeApi = {
      server: { updateProvider, updateSettings, recordSetupEvent },
    } as unknown as LocalApi;
    const config = serverConfig([missing("codex"), missing("claudeAgent")]);
    writePrimaryEnvironmentDescriptor({
      ...config.environment,
      capabilities: { ...config.environment.capabilities, setupTelemetry: true },
    });
    setServerConfigSnapshot(config);
    mounted = await renderSetup().mounted;
    await expect.element(page.getByRole("button", { name: "Install Codex" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Install Claude Code" })).toBeVisible();
    await page.getByRole("button", { name: "Try free with OpenCode" }).click();
    await expect.element(page.getByText("Connect your agents")).toBeVisible();
    expect(updateProvider).not.toHaveBeenCalled();
    const patch = updateSettings.mock.calls[0]![0];
    expect(patch).toMatchObject({ providerInstances: { opencode: { enabled: true } } });
    const enabled = {
      ...serverConfig([missing("opencode")]),
      settings: { ...DEFAULT_SERVER_SETTINGS, ...patch },
    };
    // The check reports a missing CLI before enrichment supplies the install command.
    setServerConfigSnapshot({ ...enabled, providers: [missing("opencode", false)] });
    await expect.element(page.getByText("Install guide")).toBeVisible();
    expect(updateProvider).not.toHaveBeenCalled();
    setServerConfigSnapshot(enabled);
    await vi.waitFor(() =>
      expect(updateProvider).toHaveBeenCalledWith({
        provider: "opencode",
        instanceId: "opencode",
        action: "install",
      }),
    );
    setServerConfigSnapshot({ ...enabled, providers: [provider("opencode")] });
    await expect.element(page.getByTestId("setup-continue")).toBeEnabled();
    expect(updateProvider).toHaveBeenCalledTimes(1);
    await page.getByTestId("setup-later").click();
    expect(recordSetupEvent.mock.calls).toEqual([
      [
        {
          kind: "step_shown",
          step: "agents",
          isFirstRun: true,
          anyAgentFound: false,
          anyAgentReady: false,
          agentsStillChecking: false,
        },
      ],
      [
        {
          kind: "step_shown",
          step: "connect",
          isFirstRun: true,
          anyAgentFound: false,
          anyAgentReady: false,
          agentsStillChecking: false,
        },
      ],
      [{ kind: "dismissed", step: "connect" }],
    ]);
  });

  it.each([true, false])(
    "starts General chat locally without a folder (first run %s)",
    async (isFirstRun) => {
      if (!isFirstRun)
        useFirstRunSetupDismissalStore.setState({ dismissedKeys: new Set([ENVIRONMENT_ID]) });
      useComposerDraftStore.setState({
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      });
      const recordSetupEvent = vi.fn(async () => {});
      window.nativeApi = { server: { recordSetupEvent } } as unknown as LocalApi;
      const config = serverConfig([provider("codex"), provider("claudeAgent")]);
      writePrimaryEnvironmentDescriptor({
        ...config.environment,
        capabilities: { ...config.environment.capabilities, setupTelemetry: true },
      });
      setServerConfigSnapshot({
        ...config,
        settings: { ...config.settings, defaultThreadEnvMode: "worktree" },
      });
      mounted = await renderSetup().mounted;
      await page.getByTestId("setup-continue").click();
      await expect
        .element(page.getByTestId("setup-start"))
        .toHaveTextContent("Start in General chat");
      await page.getByTestId("setup-start").click();
      expect(
        useComposerDraftStore.getState().getDraftSessionByProjectRef({
          environmentId: ENVIRONMENT_ID,
          projectId: GENERAL_CHATS_PROJECT_ID,
        }),
      ).toMatchObject({ branch: null, worktreePath: null, envMode: "local" });
      expect(recordSetupEvent).toHaveBeenCalledWith({
        kind: "finished",
        isFirstRun,
        destination: "general_chat",
        connectSkipped: true,
      });
    },
  );

  it("picks what is on this computer and turns on exactly the picked agents", async () => {
    const updateSettings = vi.fn().mockResolvedValue(DEFAULT_SERVER_SETTINGS);
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: { updateSettings },
    } as unknown as LocalApi;
    setServerConfigSnapshot(
      serverConfig([
        // Signed in and on: picked.
        provider("codex"),
        // On by default but not installed: left unpicked, and turned off.
        provider("claudeAgent", {
          installed: false,
          status: "error",
          auth: { status: "unknown" },
        }),
        // Off, but the file-only look found it: picked, and turned on.
        provider("cursor", {
          enabled: false,
          installed: false,
          status: "disabled",
          auth: { status: "unknown" },
          detection: { status: "found", path: "/usr/local/bin/cursor-agent" },
        }),
        provider("opencode", {
          enabled: false,
          installed: false,
          status: "disabled",
          auth: { status: "unknown" },
          detection: { status: "notFound" },
        }),
      ]),
    );

    const rendered = renderSetup();
    mounted = await rendered.mounted;

    await expect
      .element(page.getByRole("checkbox", { name: /^Codex: / }))
      .toHaveAttribute("aria-checked", "true");
    await expect
      .element(page.getByRole("checkbox", { name: /^Grok Build: On this Mac/ }))
      .toHaveAttribute("aria-checked", "true");
    await expect
      .element(page.getByRole("checkbox", { name: /^Claude: Not installed/ }))
      .toHaveAttribute("aria-checked", "false");
    await expect
      .element(page.getByRole("checkbox", { name: /^OpenCode: Not installed/ }))
      .toHaveAttribute("aria-checked", "false");

    await page.getByTestId("setup-continue").click();

    await vi.waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(1));
    const patch = updateSettings.mock.calls[0]![0] as {
      providerInstances: Record<string, { enabled?: boolean }>;
    };
    expect(patch.providerInstances.cursor?.enabled).toBe(true);
    expect(patch.providerInstances.claudeAgent?.enabled).toBe(false);
    expect(patch.providerInstances.codex).toBeUndefined();

    // Codex works, so Cursor's check and sign-in don't hold setup up. Connect
    // is one click back, and lists only what was picked.
    await vi.waitFor(() =>
      expect(rendered.router.state.location.search).toEqual({ step: "folder" }),
    );
    await page.getByRole("button", { name: /Connect/ }).click();
    const rows = page.getByTestId("setup-agent-row");
    await expect.element(rows.first()).toHaveAttribute("data-driver-kind", "codex");
    expect(rows.all().map((row) => row.element().getAttribute("data-driver-kind"))).toEqual([
      "codex",
      "cursor",
    ]);
  });

  it("says it is still looking while a slow check runs, then names what it found", async () => {
    const pending = { statusReason: "provider_probe_pending", installed: false } as const;
    setServerConfigSnapshot(serverConfig([provider("codex", pending), provider("claudeAgent")]));
    mounted = await renderSetup().mounted;
    await expect.element(page.getByText(/^Looking for agents/)).toBeVisible();
    // Past the short wait the agents can be picked, but not all have been found.
    await expect
      .element(page.getByText(/^Still looking for agents on Test Mac/), { timeout: 8_000 })
      .toBeVisible();
    await expect.element(page.getByTestId("setup-continue")).toBeEnabled();
    setServerConfigSnapshot(
      serverConfig([
        provider("codex", { installed: false, status: "error", auth: { status: "unknown" } }),
        provider("claudeAgent"),
      ]),
    );
    await expect.element(page.getByText(/We found Claude on Test Mac/)).toBeVisible();
  });

  it("calls only the folder Threadlines was started from its launch folder", async () => {
    const showOnlyProject = (cwd: string) =>
      useStore.setState(
        (state) =>
          ({
            environmentStateById: {
              [ENVIRONMENT_ID]: {
                ...state.environmentStateById[ENVIRONMENT_ID]!,
                projectIds: ["shop"],
                projectById: {
                  shop: {
                    id: "shop",
                    environmentId: ENVIRONMENT_ID,
                    name: "Shop",
                    cwd,
                    scripts: [],
                  },
                },
              },
            },
          }) as never,
      );
    setServerConfigSnapshot(serverConfig([provider("codex")]));
    showOnlyProject("/repo/project");
    mounted = await renderSetup("/setup?step=folder").mounted;
    const row = page.getByTestId("setup-folder-row");
    const launchFolder = row.getByText("You started Threadlines from this folder.");
    await expect.element(launchFolder).toBeVisible();
    showOnlyProject("/repo/shop");
    await expect.element(row.getByText("/repo/shop")).toBeVisible();
    await expect.element(launchFolder).not.toBeInTheDocument();
  });

  it("goes on with the agent that works, and says which one still needs sign-in", async () => {
    setServerConfigSnapshot(
      serverConfig([
        provider("codex", { status: "warning", auth: { status: "unauthenticated" } }),
        provider("claudeAgent"),
      ]),
    );
    const rendered = renderSetup();
    mounted = await rendered.mounted;
    await page.getByTestId("setup-continue").click();

    await expect
      .element(page.getByText("Codex isn't signed in yet. You can sign in later in Settings."))
      .toBeVisible();
    expect(rendered.router.state.location.search).toEqual({ step: "folder" });
    await expect.element(page.getByTestId("setup-start")).toBeEnabled();
  });

  it("offers an install while an agent is still being checked, and picks it if it turns up", async () => {
    const missing = provider("claudeAgent", { installed: false, status: "error" });
    setServerConfigSnapshot(
      serverConfig([
        provider("codex", { installed: false, statusReason: "provider_probe_pending" }),
        missing,
      ]),
    );
    mounted = await renderSetup().mounted;
    // Setup waits five seconds for the checks before it goes on.
    await expect
      .element(page.getByText("Still checking for Codex."), { timeout: 10_000 })
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Try free with OpenCode" }))
      .toBeVisible();

    setServerConfigSnapshot(serverConfig([provider("codex"), missing]));
    await expect
      .element(page.getByRole("checkbox", { name: /^Codex: / }))
      .toHaveAttribute("aria-checked", "true");
  });

  it("keeps an agent that turns up after the user changed their picks", async () => {
    const updateSettings = vi.fn(async (patch: object) => ({
      ...DEFAULT_SERVER_SETTINGS,
      ...patch,
    }));
    window.nativeApi = { server: { updateSettings } } as unknown as LocalApi;
    const claude = provider("claudeAgent");
    setServerConfigSnapshot(
      serverConfig([
        provider("codex", { installed: false, statusReason: "provider_probe_pending" }),
        claude,
      ]),
    );
    const rendered = renderSetup();
    mounted = await rendered.mounted;
    // Setup waits five seconds for the checks before it goes on.
    await expect
      .element(page.getByRole("checkbox", { name: /^Claude: / }), { timeout: 10_000 })
      .toHaveAttribute("aria-checked", "true");
    await page.getByRole("checkbox", { name: /^Grok Build: / }).click();
    setServerConfigSnapshot(serverConfig([provider("codex"), claude]));
    await expect
      .element(page.getByRole("checkbox", { name: /^Codex: / }))
      .toHaveAttribute("aria-checked", "true");
    await expect
      .element(page.getByRole("checkbox", { name: /^Grok Build: / }))
      .toHaveAttribute("aria-checked", "true");

    await page.getByTestId("setup-continue").click();
    await vi.waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(1));
    const patch = updateSettings.mock.calls[0]![0] as {
      providerInstances: Record<string, { enabled?: boolean }>;
    };
    expect(patch.providerInstances.cursor?.enabled).toBe(true);
    expect(patch.providerInstances.codex).toBeUndefined();
  });

  it("goes to Connect for a signed-out agent the user picked by hand", async () => {
    setServerConfigSnapshot(
      serverConfig([
        provider("codex", { status: "warning", auth: { status: "unauthenticated" } }),
        provider("claudeAgent"),
      ]),
    );
    const rendered = renderSetup();
    mounted = await rendered.mounted;
    const codex = page.getByRole("checkbox", { name: /^Codex: / });
    await codex.click();
    await expect.element(codex).toHaveAttribute("aria-checked", "false");
    await codex.click();
    await page.getByTestId("setup-continue").click();
    await vi.waitFor(() =>
      expect(rendered.router.state.location.search).toEqual({ step: "connect" }),
    );
  });

  it("keeps its top bar clear of the window's own buttons", async () => {
    // Setup takes the whole window, outside the sidebar layout, so its bar
    // meets the desktop window's buttons on both sides.
    const root = document.documentElement;
    setServerConfigSnapshot(serverConfig([]));
    // macOS: buttons over the top-left corner. Windows and Linux: buttons on
    // the right, as wide as the system reports (`.wco` computes this).
    root.classList.add("electron", "mac");
    root.style.setProperty("--workspace-controls-right", "150px");
    try {
      const rendered = renderSetup();
      mounted = await rendered.mounted;

      const bar = page.getByTestId("agent-setup").element().querySelector("header")!;
      const wordmark = bar.firstElementChild!.getBoundingClientRect();
      const close = page.getByTestId("setup-later").element().getBoundingClientRect();
      // The three macOS buttons end about 70px in.
      expect(wordmark.left).toBeGreaterThanOrEqual(80);
      expect(close.right).toBeLessThanOrEqual(window.innerWidth - 150);
    } finally {
      root.classList.remove("electron", "mac");
      root.style.removeProperty("--workspace-controls-right");
    }
  });

  it("returns focus to Choose a folder when Add project closes", async () => {
    setServerConfigSnapshot(serverConfig([]));
    const rendered = renderSetup("/setup?step=folder");
    mounted = await rendered.mounted;

    const chooseFolder = page.getByRole("button", { name: "Choose a folder" });
    await chooseFolder.click();
    const dialog = page.getByTestId("add-project-dialog");
    await expect.element(dialog).toBeInTheDocument();
    // Picking for the setup screen: the dialog stays on this computer.
    expect(useAddProjectStore.getState().session?.selection?.environmentId).toBe(ENVIRONMENT_ID);

    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(chooseFolder.element());
    });
  });
});
