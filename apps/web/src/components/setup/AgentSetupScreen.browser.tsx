import "../../index.css";

import { createModelCapabilities } from "@threadlines/shared/model";
import {
  GENERAL_CHATS_PROJECT_ID,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type EnvironmentApi,
  type LocalApi,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerConfig,
  type ServerProvider,
  type ServerSettings,
} from "@threadlines/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
} from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import {
  resetPrimaryEnvironmentDescriptorForTests,
  writePrimaryEnvironmentDescriptor,
} from "../../environments/primary";
import { __resetLocalApiForTests } from "../../localApi";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../../rpc/atomRegistry";
import {
  getServerConfig,
  resetServerStateForTests,
  setServerConfigSnapshot,
} from "../../rpc/serverState";
import { clearComposerContent } from "../../composerDraftContent";
import {
  composerDraftActiveModelSelection,
  DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { watchGitStatus } from "../../lib/gitStatusState";
import { LAST_VISITED_THREAD_ROUTE_STORAGE_KEY } from "../../lastVisitedThreadRoute";
import { lastUsedSelection } from "../../newThreadDefaults";
import { useStore } from "../../store";
import { ToastProvider } from "../ui/toast";
import { AddProjectDialog } from "../addProject/AddProjectDialog";
import {
  buildProviderEnablementPatch,
  deriveMaintainedProviderRows,
} from "../settings/providerEnablement";
import { FirstRunCover } from "./FirstRunCover";
import { useFirstRunSetupDismissalStore } from "./firstRunGate";
import { AgentSetupScreen } from "./AgentSetupScreen";
import { forgetPickedFolders } from "./pickedFolders";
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
    models: [
      {
        slug: `${driver}-model`,
        name: `${driver} model`,
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: [] }),
      },
    ],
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
    component: AgentSetupScreen,
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => (
      <>
        <h1>Home</h1>
        <FirstRunCover />
      </>
    ),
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
    forgetPickedFolders();
    resetPrimaryEnvironmentDescriptorForTests();
    useStore.setState({ activeEnvironmentId: null, environmentStateById: {} } as never);
    useComposerDraftStore.setState({
      stickyModelSelectionByProvider: {},
      stickyActiveProvider: null,
    });
    clearComposerContent(DraftId.make("setup-first-message"));
    resetServerStateForTests();
    __resetEnvironmentApiOverridesForTests();
    resetAppAtomRegistryForTests();
    await __resetLocalApiForTests();
    Reflect.deleteProperty(window, "nativeApi");
    await resetTestPage();
  });

  /** The websocket calls the page makes, answered the way a server would. */
  function stubServer(overrides: Record<string, unknown> = {}) {
    const updateSettings = vi.fn(async (patch: object) => ({
      ...getServerConfig()!.settings,
      ...patch,
    }));
    const recordSetupEvent = vi.fn(async (_event: object) => {});
    window.nativeApi = {
      server: { updateSettings, recordSetupEvent, ...overrides },
    } as unknown as LocalApi;
    return { updateSettings, recordSetupEvent };
  }

  /** What the server says about itself, beside its agents. */
  function setCapabilities(capabilities: Partial<ServerConfig["environment"]["capabilities"]>) {
    const { environment } = serverConfig([]);
    writePrimaryEnvironmentDescriptor({
      ...environment,
      capabilities: { ...environment.capabilities, ...capabilities },
    });
  }

  function showProjects(...projects: ReadonlyArray<{ id: string; name: string; cwd: string }>) {
    useStore.setState(
      (state) =>
        ({
          environmentStateById: {
            [ENVIRONMENT_ID]: {
              ...state.environmentStateById[ENVIRONMENT_ID]!,
              projectIds: projects.map(({ id }) => id),
              projectById: Object.fromEntries(
                projects.map((project) => [
                  project.id,
                  { ...project, environmentId: ENVIRONMENT_ID, scripts: [] },
                ]),
              ),
            },
          },
        }) as never,
    );
  }

  const missing = (driver: string, canInstall = true, installBlocker?: string) =>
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
        ...(installBlocker ? { installBlocker } : {}),
        checkedAt: null,
        message: null,
      },
    });
  /** The settings after a click on an agent's switch, as the Providers page saves it. */
  const switched = (settings: ServerSettings, driver: string, enabled: boolean) => ({
    ...settings,
    ...buildProviderEnablementPatch({
      settings,
      changes: deriveMaintainedProviderRows(settings)
        .filter((row) => row.isDefault && row.driver === driver)
        .map((row) => ({ row, enabled })),
    }),
  });
  const offButFound = (driver: string) =>
    provider(driver, {
      enabled: false,
      installed: false,
      status: "disabled",
      auth: { status: "unknown" },
      detection: { status: "found", path: `/usr/local/bin/${driver}` },
    });
  const modelPicker = () =>
    page.getByRole("group", { name: "Agent" }).getByRole("button", { name: / model/ });
  const pickModelOf = async (driver: string, shown = `${driver} model`) => {
    await modelPicker().click();
    await vi.waitFor(() => {
      const tab = document.querySelector<HTMLElement>(`[data-model-picker-tab="${driver}"]`);
      expect(tab).not.toBeNull();
      tab!.click();
    });
    await page.getByRole("option", { name: `${driver} model` }).click();
    await expect.element(modelPicker()).toHaveTextContent(shown);
  };

  it("starts General chat locally without a project", async () => {
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
    stubServer();
    const config = serverConfig([provider("codex"), provider("claudeAgent")]);
    setServerConfigSnapshot({
      ...config,
      settings: { ...config.settings, defaultThreadEnvMode: "worktree" },
    });
    mounted = await renderSetup().mounted;
    await page.getByRole("button", { name: "Start without a project" }).click();
    await page.getByRole("button", { name: "What can you help me with?" }).click();
    await vi.waitFor(() =>
      expect(
        useComposerDraftStore.getState().getDraftSessionByProjectRef({
          environmentId: ENVIRONMENT_ID,
          projectId: GENERAL_CHATS_PROJECT_ID,
        }),
      ).toMatchObject({ branch: null, worktreePath: null, envMode: "local" }),
    );
  });

  it("turns on what a first run finds, and never what someone turned off", async () => {
    const { updateSettings } = stubServer();
    const codexOff = switched(DEFAULT_SERVER_SETTINGS, "codex", false);
    const found = [offButFound("codex"), missing("claudeAgent"), offButFound("cursor")];
    // Codex is on by default. Someone turned it off before setup was done.
    setServerConfigSnapshot({ ...serverConfig(found), settings: codexOff });
    mounted = await renderSetup().mounted;
    await vi.waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(1));
    expect(updateSettings.mock.calls[0]![0]).toMatchObject({
      providerInstances: { codex: { enabled: false }, cursor: { enabled: true } },
    });

    // The agent setup turned on is turned off by hand. Coming back leaves it off.
    await mounted.unmount();
    setServerConfigSnapshot({
      ...serverConfig(found),
      settings: switched(switched(codexOff, "cursor", true), "cursor", false),
    });
    mounted = await renderSetup().mounted;
    await expect.element(page.getByRole("button", { name: "Turn on Grok Build" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Turn on Codex" })).toBeVisible();
    expect(updateSettings).toHaveBeenCalledTimes(1);
  });

  it("says what a computer needs before an install, and looks again when asked", async () => {
    const blocker = "Needs curl to install. Run sudo apt install curl in a terminal.";
    const updateProvider = vi.fn(async () => {});
    const refreshProviders = vi.fn(async () => ({ providers: [missing("opencode")] }));
    const { updateSettings } = stubServer({ updateProvider, refreshProviders });
    const off = provider("opencode", {
      enabled: false,
      installed: false,
      status: "disabled",
      auth: { status: "unknown" },
      detection: { status: "notFound" },
    });
    setServerConfigSnapshot(serverConfig([off]));
    mounted = await renderSetup().mounted;
    const startFree = page.getByRole("button", { name: "Start free with OpenCode" });
    await startFree.click();
    await expect.element(page.getByText("Starting install…")).toBeVisible();
    await vi.waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(1));

    // The first check of an agent that was off is where the server says what is missing.
    setServerConfigSnapshot({
      ...serverConfig([missing("opencode", false, blocker)]),
      settings: switched(DEFAULT_SERVER_SETTINGS, "opencode", true),
    });
    await expect.element(page.getByText(blocker)).toBeVisible();
    await expect.element(page.getByText("Starting install…")).not.toBeInTheDocument();

    await page.getByRole("button", { name: "Check again for OpenCode" }).click();
    expect(refreshProviders).toHaveBeenCalledWith({ instanceId: "opencode" });
    await expect.element(startFree).toBeVisible();
    expect(updateProvider).not.toHaveBeenCalled();
  });

  it("turns off what is missing at the end, but nothing someone tried to install", async () => {
    setCapabilities({ recentAgentFolders: true });
    const { updateSettings } = stubServer({
      listRecentAgentFolders: async () => ({
        folders: [{ path: "/code/api", agent: "codex", lastUsedAt: new Date().toISOString() }],
      }),
      updateProvider: async () => {
        throw new Error("npm isn't working.");
      },
    });
    let finishProject = () => {};
    const dispatchCommand = vi.fn(
      (_command: { projectId?: string }) =>
        new Promise((resolve) => {
          finishProject = () => resolve({ sequence: 1 });
        }),
    );
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      orchestration: { dispatchCommand },
    } as unknown as EnvironmentApi);
    const settings = switched(DEFAULT_SERVER_SETTINGS, "opencode", true);
    const withAgents = (...agents: ReadonlyArray<ServerProvider>) => ({
      ...serverConfig([provider("opencode"), ...agents]),
      settings,
    });
    setServerConfigSnapshot(withAgents(missing("codex"), missing("claudeAgent")));
    mounted = await renderSetup().mounted;
    await page.getByRole("button", { name: "See all agents" }).click();
    await page.getByRole("button", { name: "Install Codex" }).click();
    await expect.element(page.getByText("Couldn't install Codex")).toBeVisible();

    await page.getByRole("button", { name: "Explain this project" }).click();
    await vi.waitFor(() => expect(dispatchCommand).toHaveBeenCalledTimes(1));
    const { projectId } = dispatchCommand.mock.calls[0]![0];
    showProjects({ id: projectId!, name: "api", cwd: "/code/api" });
    finishProject();
    await vi.waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(1));
    const { providerInstances } = updateSettings.mock.calls[0]![0] as Partial<ServerSettings>;
    expect(providerInstances).toMatchObject({ claudeAgent: { enabled: false } });
    expect(providerInstances).not.toHaveProperty("codex");
  });

  it("makes a project of a folder only when the thread starts, and one however often it is tried", async () => {
    setCapabilities({ recentAgentFolders: true });
    stubServer({
      listRecentAgentFolders: async () => ({
        folders: [
          { path: "/code/api", agent: "codex", lastUsedAt: new Date().toISOString() },
          { path: "/code/site", agent: "claudeAgent", lastUsedAt: new Date().toISOString() },
        ],
      }),
    });
    const dispatchCommand = vi.fn(async (_command: { projectId?: string }) => ({ sequence: 1 }));
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      orchestration: { dispatchCommand },
    } as unknown as EnvironmentApi);
    setServerConfigSnapshot(serverConfig([provider("codex"), provider("claudeAgent")]));
    mounted = await renderSetup().mounted;
    await page.getByRole("radio", { name: /site/ }).click();
    // The agent this folder was used with.
    await expect.element(modelPicker()).toHaveTextContent("claudeAgent model");
    const box = page.getByRole("textbox", { name: "Your first message" });
    await box.fill("Fix the login page");
    expect(dispatchCommand).not.toHaveBeenCalled();

    dispatchCommand.mockRejectedValueOnce(new Error("That folder is gone."));
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Couldn't start the thread")).toBeVisible();
    await expect.element(box).toHaveValue("Fix the login page");

    // Made this time, but the connection drops before the answer.
    dispatchCommand.mockRejectedValueOnce(new Error("The connection closed."));
    await page.getByTestId("start-send").click();
    await vi.waitFor(() => expect(dispatchCommand).toHaveBeenCalledTimes(2));
    const created = dispatchCommand.mock.calls[1]![0];
    expect(created).toMatchObject({ type: "project.create", workspaceRoot: "/code/site" });
    expect(created).not.toHaveProperty("createWorkspaceRootIfMissing", true);
    // The same project, which a server that has it would not make again.
    expect(created.projectId).toBe(dispatchCommand.mock.calls[0]![0].projectId);
    showProjects({ id: created.projectId!, name: "site", cwd: "/code/site" });
    await vi.waitFor(() =>
      expect(
        useComposerDraftStore.getState().getDraftSessionByProjectRef({
          environmentId: ENVIRONMENT_ID,
          projectId: ProjectId.make(created.projectId!),
        }),
      ).not.toBeNull(),
    );
    expect(dispatchCommand).toHaveBeenCalledTimes(2);
  });

  it("still has the folder picked before the app was closed", async () => {
    stubServer();
    const pickFolder = vi.fn(async () => "C:\\code\\blog").mockResolvedValueOnce("C:\\code\\shop");
    Object.assign(window.nativeApi!, { dialogs: { pickFolder } });
    window.desktopBridge = {} as NonNullable<typeof window.desktopBridge>;
    try {
      setServerConfigSnapshot(serverConfig([provider("codex")]));
      mounted = await renderSetup().mounted;
      await page.getByRole("button", { name: "Open a folder" }).click();
      await expect.element(page.getByRole("radio", { name: /shop/ })).toBeChecked();
      await page.getByRole("button", { name: "Open a folder" }).click();
      await expect.element(page.getByRole("radio", { name: /blog/ })).toBeChecked();
      await page.getByRole("radio", { name: /shop/ }).click();

      await mounted.unmount();
      mounted = await renderSetup().mounted;
      await expect.element(page.getByText("What should we work on first?")).toBeVisible();
      await expect.element(page.getByRole("radio", { name: /shop/ })).toBeChecked();
      await expect.element(page.getByRole("radio", { name: /blog/ })).toBeVisible();

      // Left without a thread, it isn't kept for another day.
      await page.getByRole("button", { name: "Set up later" }).click();
      await expect.element(page.getByText("Home")).toBeVisible();
      await mounted.unmount();
      mounted = await renderSetup().mounted;
      await expect.element(page.getByText("Open a project to start")).toBeVisible();
    } finally {
      Reflect.deleteProperty(window, "desktopBridge");
    }
  });

  it("starts a new line in the first message on Android without starting a thread", async ({
    onTestFinished,
  }) => {
    const userAgent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android Mobile");
    onTestFinished(() => userAgent.mockRestore());
    stubServer();
    showProjects({ id: "project-site", name: "site", cwd: "/code/site" });
    setServerConfigSnapshot(serverConfig([provider("codex")]));
    mounted = await renderSetup().mounted;
    const box = page.getByRole("textbox", { name: "Your first message" });
    await box.fill("First line");
    await userEvent.keyboard("{Enter}");
    await expect.element(box).toHaveValue("First line\n");
  });

  it("still has the first message typed before the app was closed, until it is sent", async () => {
    stubServer();
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      orchestration: { dispatchCommand: async () => ({ sequence: 1 }) },
    } as unknown as EnvironmentApi);
    showProjects({ id: "project-site", name: "site", cwd: "/code/site" });
    setServerConfigSnapshot(serverConfig([provider("codex")]));
    mounted = await renderSetup().mounted;
    const box = page.getByRole("textbox", { name: "Your first message" });
    await box.fill("Fix the login page");
    // What the store keeps of every message box over a restart.
    const { partialize } = useComposerDraftStore.persist.getOptions();
    expect(JSON.stringify(partialize!(useComposerDraftStore.getState()))).toContain(
      "Fix the login page",
    );

    await mounted.unmount();
    mounted = await renderSetup().mounted;
    await expect.element(box).toHaveValue("Fix the login page");
    await page.getByTestId("start-send").click();
    await vi.waitFor(() =>
      expect(
        useComposerDraftStore.getState().getDraftSessionByProjectRef({
          environmentId: ENVIRONMENT_ID,
          projectId: ProjectId.make("project-site"),
        }),
      ).not.toBeNull(),
    );
    await vi.waitFor(() =>
      expect(
        useComposerDraftStore.getState().getComposerDraft(DraftId.make("setup-first-message"))
          ?.prompt ?? "",
      ).toBe(""),
    );
  });

  it("suggests what fits an empty project", async () => {
    stubServer();
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      projects: {
        searchEntries: async ({ cwd }: { cwd: string }) => ({
          entries: cwd === "/code/site" ? [{ path: "index.html", kind: "file" }] : [],
          truncated: false,
        }),
      },
    } as unknown as EnvironmentApi);
    showProjects(
      { id: "project-site", name: "site", cwd: "/code/site" },
      { id: "project-new", name: "new-app", cwd: "/code/new-app" },
    );
    setServerConfigSnapshot(serverConfig([provider("codex")]));
    mounted = await renderSetup().mounted;
    const explain = page.getByRole("button", { name: "Explain this project" });

    await page.getByRole("radio", { name: /new-app/ }).click();
    await expect
      .element(page.getByRole("button", { name: "Help me plan a new project" }))
      .toBeVisible();
    await expect.element(explain).not.toBeInTheDocument();
    await page.getByRole("radio", { name: /site/ }).click();
    await expect.element(explain).toBeVisible();
  });

  it("offers to review changes only where there can be some", async () => {
    setCapabilities({ recentAgentFolders: true });
    stubServer({
      listRecentAgentFolders: async () => ({
        folders: [{ path: "/code/api", agent: "codex", lastUsedAt: new Date().toISOString() }],
      }),
    });
    // What Git says of the two projects, as the server would report it.
    const watches = [
      { cwd: "/code/notes", isRepo: false },
      { cwd: "/code/site", isRepo: true },
    ].map(({ cwd, isRepo }) =>
      watchGitStatus({ environmentId: ENVIRONMENT_ID, cwd, localOnly: true }, {
        onStatus: (_input: unknown, onStatus: (status: object) => void) => {
          onStatus({ isRepo });
          return () => {};
        },
      } as never),
    );
    showProjects(
      { id: "project-notes", name: "notes", cwd: "/code/notes" },
      { id: "project-site", name: "site", cwd: "/code/site" },
    );
    setServerConfigSnapshot(serverConfig([provider("codex")]));
    mounted = await renderSetup().mounted;
    const review = page.getByRole("button", { name: "Review recent changes" });

    await page.getByRole("radio", { name: /notes/ }).click();
    await expect.element(page.getByRole("button", { name: "Explain this project" })).toBeVisible();
    await expect.element(review).not.toBeInTheDocument();
    await page.getByRole("radio", { name: /site/ }).click();
    await expect.element(review).toBeVisible();
    // Only known from an agent's history: never read to find out, so still offered.
    await page.getByRole("radio", { name: /api/ }).click();
    await expect.element(review).toBeVisible();
    for (const stop of watches) stop();
  });

  it("keeps the splash screen up until setup is known to come first or not", async () => {
    const setLoaded = (bootstrapComplete: boolean) =>
      useStore.setState(
        (state) =>
          ({
            environmentStateById: {
              [ENVIRONMENT_ID]: {
                ...state.environmentStateById[ENVIRONMENT_ID]!,
                bootstrapComplete,
              },
            },
          }) as never,
      );
    setLoaded(false);
    // Another spec file may have had a thread open in this browser.
    localStorage.removeItem(LAST_VISITED_THREAD_ROUTE_STORAGE_KEY);
    setServerConfigSnapshot(serverConfig([]));
    const { router, mounted: rendering } = renderSetup("/");
    mounted = await rendering;
    const cover = page.getByTestId("first-run-cover");
    await expect.element(cover).toBeVisible();

    // A first run: it stays until setup itself is on screen.
    setLoaded(true);
    await expect.element(cover).toBeVisible();
    await router.navigate({ to: "/setup" });
    await expect.element(cover).not.toBeInTheDocument();

    // Setup finished or skipped here before: the app shows at once.
    useFirstRunSetupDismissalStore.setState({ dismissedKeys: new Set([ENVIRONMENT_ID]) });
    setLoaded(false);
    await router.navigate({ to: "/" });
    await expect.element(page.getByRole("heading", { name: "Home" })).toBeVisible();
    await expect.element(cover).not.toBeInTheDocument();
  });

  it("asks an agent's data question before anything is sent to it", async () => {
    showProjects({ id: "shop", name: "Shop", cwd: "/repo/shop" });
    const muse = (acknowledged: boolean) =>
      serverConfig([
        provider("codex"),
        provider("muse", { dataSharing: { enabled: true, acknowledged } }),
      ]);
    setServerConfigSnapshot(muse(false));
    mounted = await renderSetup().mounted;
    const suggestion = page.getByRole("button", { name: "Explain this project" });
    await expect.element(suggestion).toBeEnabled();
    await pickModelOf("muse");
    await expect.element(suggestion).toBeDisabled();
    await expect.element(page.getByTestId("setup-agent-row")).toBeVisible();
    // Not answering is fine too: another agent can take the message.
    await pickModelOf("codex");
    await expect.element(suggestion).toBeEnabled();
    await pickModelOf("muse");
    setServerConfigSnapshot(muse(true));
    await expect.element(suggestion).toBeEnabled();
    await expect.element(page.getByTestId("setup-agent-row")).not.toBeInTheDocument();
  });

  it("starts the thread with the model and the access picked for it", async () => {
    stubServer();
    showProjects({ id: "shop", name: "Shop", cwd: "/repo/shop" });
    const config = serverConfig([provider("codex"), provider("claudeAgent")]);
    const saved = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claudeAgent-model",
      options: [{ id: "effort", value: "high" }],
    };
    setServerConfigSnapshot({
      ...config,
      settings: { ...config.settings, newThreadModelSelection: saved },
    });
    mounted = await renderSetup().mounted;
    // Away and back: the pick shows its own effort now, not the saved one.
    await pickModelOf("codex");
    await pickModelOf("claudeAgent");
    await page.getByRole("button", { name: /^Access level/ }).click();
    await page.getByRole("menuitemradio", { name: /Supervised/ }).click();
    // Picking hands the cursor back to the message.
    await expect.element(page.getByRole("textbox", { name: "Your first message" })).toHaveFocus();
    await userEvent.keyboard("Fix the login page{Enter}");
    await vi.waitFor(() => {
      const store = useComposerDraftStore.getState();
      const session = store.getDraftSessionByProjectRef({
        environmentId: ENVIRONMENT_ID,
        projectId: ProjectId.make("shop"),
      });
      expect(session?.runtimeMode).toBe("approval-required");
      const draft = store.getComposerDraft(session!.draftId);
      expect(draft?.runtimeMode).toBe("approval-required");
      const picked = { instanceId: "claudeAgent", model: "claudeAgent-model" };
      expect(composerDraftActiveModelSelection(draft)).toEqual(picked);
      // The next thread starts with it too.
      expect(lastUsedSelection()).toEqual(picked);
    });
  });

  it("starts the thread with the reasoning last used with the agent picked for it", async () => {
    stubServer();
    showProjects({ id: "shop", name: "Shop", cwd: "/repo/shop" });
    const lastUsed = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claudeAgent-model",
      options: [{ id: "effort", value: "high" }],
    };
    const { setStickyModelSelection } = useComposerDraftStore.getState();
    setStickyModelSelection(lastUsed);
    setStickyModelSelection({
      instanceId: ProviderInstanceId.make("codex"),
      model: "codex-model",
    });
    const effort = {
      id: "effort",
      label: "Effort",
      type: "select" as const,
      options: [
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
      ],
    };
    const claude = provider("claudeAgent");
    const models = claude.models.map((model) => ({
      ...model,
      capabilities: createModelCapabilities({ optionDescriptors: [effort] }),
    }));
    setServerConfigSnapshot(serverConfig([provider("codex"), { ...claude, models }]));
    mounted = await renderSetup().mounted;
    await pickModelOf("claudeAgent", "claudeAgent model·High");
    await page.getByRole("button", { name: "Explain this project" }).click();
    await vi.waitFor(() => {
      const store = useComposerDraftStore.getState();
      const session = store.getDraftSessionByProjectRef({
        environmentId: ENVIRONMENT_ID,
        projectId: ProjectId.make("shop"),
      });
      const draft = store.getComposerDraft(session!.draftId);
      expect(composerDraftActiveModelSelection(draft)).toEqual(lastUsed);
      // The next thread starts with it too.
      expect(lastUsedSelection()).toEqual(lastUsed);
    });
  });

  it("keeps the reasoning shown when another model of the same agent is picked", async () => {
    stubServer();
    showProjects({ id: "shop", name: "Shop", cwd: "/repo/shop" });
    const instanceId = ProviderInstanceId.make("claudeAgent");
    useComposerDraftStore.getState().setStickyModelSelection({
      instanceId,
      model: "first",
      options: [{ id: "effort", value: "high" }],
    });
    const capabilities = createModelCapabilities({
      optionDescriptors: [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          options: [
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ],
    });
    const models = ["first", "second"].map((slug) => ({
      slug,
      name: `${slug} model`,
      isCustom: false,
      capabilities,
    }));
    const config = serverConfig([provider("claudeAgent", { models })]);
    // The default from Settings names no level, so the model's own is shown.
    setServerConfigSnapshot({
      ...config,
      settings: { ...config.settings, newThreadModelSelection: { instanceId, model: "first" } },
    });
    mounted = await renderSetup().mounted;
    await expect.element(modelPicker()).toHaveTextContent("first model·Medium");
    await modelPicker().click();
    await page.getByRole("option", { name: "second model" }).click();
    await expect.element(modelPicker()).toHaveTextContent("second model·Medium");
  });

  describe("while the project is being made", () => {
    const computer = (newThreadRuntimeMode: RuntimeMode, acknowledged = true) => {
      const config = serverConfig([
        provider("muse", { dataSharing: { enabled: true, acknowledged } }),
      ]);
      return { ...config, settings: { ...config.settings, newThreadRuntimeMode } };
    };

    /** Presses a suggestion for a new folder, changes the computer, then lets the project appear. */
    async function startAcross(change: ServerConfig) {
      setCapabilities({ recentAgentFolders: true });
      stubServer({
        listRecentAgentFolders: async () => ({
          folders: [{ path: "/code/api", agent: "muse", lastUsedAt: new Date().toISOString() }],
        }),
      });
      let finish = () => {};
      const dispatchCommand = vi.fn(
        (_command: { projectId?: string }) =>
          new Promise((resolve) => {
            finish = () => resolve({ sequence: 1 });
          }),
      );
      __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
        orchestration: { dispatchCommand },
      } as unknown as EnvironmentApi);
      setServerConfigSnapshot(computer("approval-required"));
      mounted = await renderSetup().mounted;
      const openFolder = page.getByRole("button", { name: /Open a folder/ });
      await page.getByRole("button", { name: "Explain this project" }).click();
      await vi.waitFor(() => expect(dispatchCommand).toHaveBeenCalledTimes(1));
      await expect.element(openFolder).toBeDisabled();
      setServerConfigSnapshot(change);
      const projectId = dispatchCommand.mock.calls[0]![0].projectId!;
      showProjects({ id: projectId, name: "api", cwd: "/code/api" });
      finish();
      return {
        openFolder,
        thread: () =>
          useComposerDraftStore.getState().getDraftSessionByProjectRef({
            environmentId: ENVIRONMENT_ID,
            projectId: ProjectId.make(projectId),
          }),
      };
    }

    it("sends nothing once the agent has a question to answer first", async () => {
      const { openFolder, thread } = await startAcross(computer("approval-required", false));
      await expect.element(openFolder).toBeEnabled();
      await expect.element(page.getByText(/First confirm "/)).toBeVisible();
      expect(thread()).toBeNull();
    });

    it("keeps the access that was shown, though the computer's default widens", async () => {
      const { thread } = await startAcross(computer("full-access"));
      await vi.waitFor(() => expect(thread()?.runtimeMode).toBe("approval-required"));
    });
  });
});
