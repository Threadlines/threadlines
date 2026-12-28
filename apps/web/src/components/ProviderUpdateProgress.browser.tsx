import "../index.css";

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type LocalApi,
  type ServerConfig,
  type ServerProvider,
} from "@threadlines/contracts";
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { __resetLocalApiForTests } from "../localApi";
import {
  endProviderUpdateRun,
  resetProviderUpdateRunStoreForTests,
  stopProviderUpdateBlockersAndUpdate,
  useProviderUpdateRunStore,
} from "../providerUpdateRunStore";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../rpc/atomRegistry";
import { setServerConfigSnapshot } from "../rpc/serverState";
import { useSecondAgentDialogStore } from "./chat/secondAgentDialogStore";
import { ProviderUpdateProgress } from "./ProviderUpdateProgress";
import { ToastProvider, toastManager } from "./ui/toast";
import { resetTestPage } from "../lib/testPage.browser-harness";

function serverConfig(updateState: ServerProvider["updateState"], version = "1.0.0"): ServerConfig {
  const codex: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-23T10:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "current",
      currentVersion: version,
      latestVersion: "1.1.0",
      message: null,
      checkedAt: "2026-10-23T10:00:00.000Z",
      updateCommand: "npm install -g @openai/codex@latest",
      canUpdate: true,
      installCommand: null,
      canInstall: false,
    },
    ...(updateState ? { updateState } : {}),
  };
  return {
    environment: {
      environmentId: EnvironmentId.make("environment-local"),
      label: "Local environment",
      platform: { os: "darwin" as const, arch: "arm64" as const },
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
    providers: [codex],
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

const running = {
  status: "running" as const,
  startedAt: "2026-10-23T10:01:00.000Z",
  finishedAt: null,
  message: null,
  output: null,
};

async function mountProgress() {
  const rootRoute = createRootRoute({
    component: () => (
      <ToastProvider>
        <ProviderUpdateProgress />
        <Outlet />
      </ToastProvider>
    ),
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <div>conversation</div>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(
    <AppAtomRegistryProvider>
      <RouterProvider router={router} />
    </AppAtomRegistryProvider>,
  );
}

/**
 * The titles of the notices on screen. A closed one stays in the page for the
 * half second it takes to fade out, and longer on a busy machine: it stops
 * counting the moment it starts leaving, so no check here waits on that fade.
 */
const noticeTitles = () =>
  Array.from(document.querySelectorAll("[data-slot='toast-title']"))
    .filter((title) => title.closest("[data-ending-style]") === null)
    .map((title) => title.textContent);

function claudeProvider(
  updateState: ServerProvider["updateState"],
  version = "2.1.183",
  latestVersion = "2.1.185",
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-23T10:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: version === latestVersion ? "current" : "behind_latest",
      currentVersion: version,
      latestVersion,
      message: version === latestVersion ? null : "Update available.",
      checkedAt: "2026-10-23T10:00:00.000Z",
      updateCommand: "claude update",
      canUpdate: version !== latestVersion,
      installCommand: null,
      canInstall: false,
    },
    ...(updateState ? { updateState } : {}),
  };
}

function serverConfigWithProviders(providers: ReadonlyArray<ServerProvider>): ServerConfig {
  return {
    ...serverConfig(undefined),
    providers: [...providers],
  };
}

const CLAUDE_LOCK_FAILURE_MESSAGE =
  "Claude is still running (2 processes found), so Windows cannot replace its executable. Stop Claude processes, close other Claude windows, or end terminal Claude sessions and try again.";

describe("ProviderUpdateProgress", () => {
  afterEach(async () => {
    toastManager.close();
    endProviderUpdateRun();
    resetProviderUpdateRunStoreForTests();
    delete window.nativeApi;
    await __resetLocalApiForTests();
    resetAppAtomRegistryForTests();
    await resetTestPage();
  });

  it("reports an update however it started, and ends it in the same notice", async () => {
    setServerConfigSnapshot(serverConfig(running));
    const mounted = await mountProgress();

    try {
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Updating Codex"]));
      const notice = document.querySelector("[data-slot='toast-title']")!.closest("[data-type]");

      setServerConfigSnapshot(
        serverConfig(
          { ...running, status: "succeeded", finishedAt: "2026-10-23T10:02:00.000Z" },
          "1.1.0",
        ),
      );
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Codex updated to v1.1.0"]));
      expect(document.querySelector("[data-slot='toast-title']")!.closest("[data-type]")).toBe(
        notice,
      );
    } finally {
      await mounted.unmount();
    }
  });

  it("leaves an install to the second-agent dialog until it closes", async () => {
    useSecondAgentDialogStore.setState({ isOnScreen: true });
    setServerConfigSnapshot(serverConfig(running));
    const mounted = await mountProgress();

    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(noticeTitles()).toEqual([]);
      useSecondAgentDialogStore.setState({ isOnScreen: false });
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Updating Codex"]));
    } finally {
      useSecondAgentDialogStore.setState({ isOnScreen: false });
      await mounted.unmount();
    }
  });

  it("leaves failed installs to the setup rows, and puts away a notice once a retry worked", async () => {
    const missing = (name: "codex" | "claudeAgent", state: ServerProvider["updateState"]) => ({
      ...claudeProvider(state),
      instanceId: ProviderInstanceId.make(name),
      driver: ProviderDriverKind.make(name),
      installed: false,
      version: null,
    });
    const failed = {
      ...running,
      status: "failed" as const,
      finishedAt: "2026-10-23T10:02:00.000Z",
      message: "Couldn't reach the download site.",
    };
    useSecondAgentDialogStore.setState({ isOnScreen: true });
    setServerConfigSnapshot(
      serverConfigWithProviders([missing("codex", running), missing("claudeAgent", running)]),
    );
    const mounted = await mountProgress();

    try {
      setServerConfigSnapshot(
        serverConfigWithProviders([missing("codex", failed), missing("claudeAgent", failed)]),
      );
      await vi.waitFor(() => expect(useProviderUpdateRunStore.getState().run).toBeNull());
      expect(noticeTitles()).toEqual([]);

      // With no rows on screen, the same failure is a notice of its own.
      useSecondAgentDialogStore.setState({ isOnScreen: false });
      setServerConfigSnapshot(
        serverConfigWithProviders([missing("codex", running), missing("claudeAgent", running)]),
      );
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Installing Codex and Claude"]));
      setServerConfigSnapshot(
        serverConfigWithProviders([missing("codex", failed), missing("claudeAgent", failed)]),
      );
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Couldn't install 2 agents"]));

      const codexInstalled = serverConfig({ ...failed, status: "succeeded" }).providers[0]!;
      setServerConfigSnapshot(
        serverConfigWithProviders([codexInstalled, missing("claudeAgent", failed)]),
      );
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Couldn't install Claude"]));
      setServerConfigSnapshot(
        serverConfigWithProviders([codexInstalled, claudeProvider(undefined, "2.1.185")]),
      );
      await vi.waitFor(() => expect(noticeTitles()).toEqual([]));
    } finally {
      useSecondAgentDialogStore.setState({ isOnScreen: false });
      await mounted.unmount();
    }
  });

  it("brings a failure back after its notice was closed mid-run", async () => {
    setServerConfigSnapshot(serverConfig(running));
    const mounted = await mountProgress();

    try {
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Updating Codex"]));
      document.querySelector<HTMLButtonElement>("[data-slot='toast-close']")!.click();
      await vi.waitFor(() => expect(noticeTitles()).toEqual([]));

      setServerConfigSnapshot(
        serverConfig({
          ...running,
          status: "failed",
          finishedAt: "2026-10-23T10:02:00.000Z",
          message: "npm ERR! EACCES: permission denied",
        }),
      );
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Couldn't update Codex"]));
      expect(document.body.textContent).toContain("npm ERR! EACCES: permission denied");
      expect(document.querySelector("[data-slot='toast-action']")?.textContent).toBe("Settings");
    } finally {
      await mounted.unmount();
    }
  });

  it("stops blocking Claude processes and retries the update in the same toast", async () => {
    let finishStop!: (
      result: Awaited<ReturnType<LocalApi["server"]["resolveProviderUpdateBlockers"]>>,
    ) => void;
    const resolveProviderUpdateBlockers = vi
      .fn<LocalApi["server"]["resolveProviderUpdateBlockers"]>()
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            finishStop = resolve;
          }),
      );
    const updateProvider = vi
      .fn<LocalApi["server"]["updateProvider"]>()
      .mockResolvedValue({ providers: [claudeProvider(running)] });
    window.nativeApi = {
      server: { resolveProviderUpdateBlockers, updateProvider },
    } as unknown as LocalApi;

    setServerConfigSnapshot(serverConfigWithProviders([claudeProvider(running)]));
    const mounted = await mountProgress();

    try {
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Updating Claude"]));
      const notice = document.querySelector("[data-slot='toast-title']")!.closest("[data-type]");

      setServerConfigSnapshot(
        serverConfigWithProviders([
          claudeProvider({
            ...running,
            status: "failed",
            finishedAt: "2026-10-23T10:02:00.000Z",
            message: CLAUDE_LOCK_FAILURE_MESSAGE,
          }),
        ]),
      );

      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Couldn't update Claude"]));
      expect(document.body.textContent).toContain(
        "2 Claude processes are running in the background, so Windows can't replace claude.exe.",
      );
      const stopButton = document.querySelector<HTMLButtonElement>("[data-slot='toast-action']")!;
      expect(stopButton.textContent).toBe("Stop and update");
      expect(document.body.textContent).toContain("Settings");

      stopButton.click();

      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Stopping Claude"]));
      expect(document.querySelector("[data-slot='toast-title']")!.closest("[data-type]")).toBe(
        notice,
      );
      expect(document.querySelector("[data-slot='toast-action']")).toBeNull();
      expect(resolveProviderUpdateBlockers).toHaveBeenCalledWith({
        provider: ProviderDriverKind.make("claudeAgent"),
        instanceId: ProviderInstanceId.make("claudeAgent"),
      });
      expect(updateProvider).not.toHaveBeenCalled();

      finishStop({
        providers: [claudeProvider(undefined)],
        stoppedProcessCount: 2,
        remainingProcessCount: 0,
        message: "Stopped 2 processes running Claude. Run the update again.",
      });

      await vi.waitFor(() =>
        expect(updateProvider).toHaveBeenCalledWith({
          provider: ProviderDriverKind.make("claudeAgent"),
          instanceId: ProviderInstanceId.make("claudeAgent"),
        }),
      );
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Updating Claude"]));
      expect(document.querySelector("[data-slot='toast-title']")!.closest("[data-type]")).toBe(
        notice,
      );

      setServerConfigSnapshot(
        serverConfigWithProviders([
          claudeProvider(
            {
              status: "succeeded",
              startedAt: "2026-10-23T10:03:00.000Z",
              finishedAt: "2026-10-23T10:04:00.000Z",
              message: "Provider updated.",
              output: null,
            },
            "2.1.185",
            "2.1.185",
          ),
        ]),
      );

      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Claude updated to v2.1.185"]));
      expect(document.querySelector("[data-slot='toast-title']")!.closest("[data-type]")).toBe(
        notice,
      );
    } finally {
      await mounted.unmount();
    }
  });

  it("keeps the retry button in the toast without updating when Claude processes remain", async () => {
    const remainingMessage =
      "Claude still has 1 process running. Close remaining Claude sessions and try again.";
    const resolveProviderUpdateBlockers = vi
      .fn<LocalApi["server"]["resolveProviderUpdateBlockers"]>()
      .mockResolvedValue({
        providers: [
          claudeProvider({
            status: "failed",
            startedAt: "2026-10-23T10:03:00.000Z",
            finishedAt: "2026-10-23T10:03:01.000Z",
            message: remainingMessage,
            output: null,
          }),
        ],
        stoppedProcessCount: 1,
        remainingProcessCount: 1,
        message: remainingMessage,
      });
    const updateProvider = vi.fn<LocalApi["server"]["updateProvider"]>();
    window.nativeApi = {
      server: { resolveProviderUpdateBlockers, updateProvider },
    } as unknown as LocalApi;

    setServerConfigSnapshot(serverConfigWithProviders([claudeProvider(running)]));
    const mounted = await mountProgress();

    try {
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Updating Claude"]));
      setServerConfigSnapshot(
        serverConfigWithProviders([
          claudeProvider({
            ...running,
            status: "failed",
            finishedAt: "2026-10-23T10:02:00.000Z",
            message: CLAUDE_LOCK_FAILURE_MESSAGE,
          }),
        ]),
      );
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Couldn't update Claude"]));

      document.querySelector<HTMLButtonElement>("[data-slot='toast-action']")!.click();

      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Couldn't stop Claude"]));
      expect(document.body.textContent).toContain(remainingMessage);
      expect(document.querySelector("[data-slot='toast-action']")?.textContent).toBe(
        "Stop and update",
      );
      expect(updateProvider).not.toHaveBeenCalled();
    } finally {
      await mounted.unmount();
    }
  });

  it("names Claude on the stop-and-update button in a multi-agent update toast", async () => {
    const resolveProviderUpdateBlockers = vi
      .fn<LocalApi["server"]["resolveProviderUpdateBlockers"]>()
      .mockResolvedValue({
        providers: [claudeProvider(undefined)],
        stoppedProcessCount: 2,
        remainingProcessCount: 0,
        message: "Stopped 2 processes running Claude. Run the update again.",
      });
    const updateProvider = vi
      .fn<LocalApi["server"]["updateProvider"]>()
      .mockResolvedValue({ providers: [claudeProvider(running)] });
    window.nativeApi = {
      server: { resolveProviderUpdateBlockers, updateProvider },
    } as unknown as LocalApi;

    const codexRunning = serverConfig(running).providers[0]!;
    setServerConfigSnapshot(serverConfigWithProviders([codexRunning, claudeProvider(running)]));
    const mounted = await mountProgress();

    try {
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Updating Codex and Claude"]));
      const codexDone = serverConfig(
        { ...running, status: "succeeded", finishedAt: "2026-10-23T10:02:00.000Z" },
        "1.1.0",
      ).providers[0]!;
      setServerConfigSnapshot(
        serverConfigWithProviders([
          codexDone,
          claudeProvider({
            ...running,
            status: "failed",
            finishedAt: "2026-10-23T10:02:00.000Z",
            message: CLAUDE_LOCK_FAILURE_MESSAGE,
          }),
        ]),
      );

      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Couldn't update Claude"]));
      const action = document.querySelector<HTMLButtonElement>("[data-slot='toast-action']")!;
      expect(action.textContent).toBe("Stop Claude and update");

      action.click();
      await vi.waitFor(() =>
        expect(updateProvider).toHaveBeenCalledWith({
          provider: ProviderDriverKind.make("claudeAgent"),
          instanceId: ProviderInstanceId.make("claudeAgent"),
        }),
      );
    } finally {
      await mounted.unmount();
    }
  });

  it("retires a stale recovery toast and blocks stopping once Claude is up to date", async () => {
    const resolveProviderUpdateBlockers =
      vi.fn<LocalApi["server"]["resolveProviderUpdateBlockers"]>();
    const updateProvider = vi.fn<LocalApi["server"]["updateProvider"]>();
    window.nativeApi = {
      server: { resolveProviderUpdateBlockers, updateProvider },
    } as unknown as LocalApi;

    const failedClaude = claudeProvider({
      ...running,
      status: "failed",
      finishedAt: "2026-10-23T10:02:00.000Z",
      message: CLAUDE_LOCK_FAILURE_MESSAGE,
    });
    setServerConfigSnapshot(serverConfigWithProviders([claudeProvider(running)]));
    const mounted = await mountProgress();

    try {
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Updating Claude"]));
      setServerConfigSnapshot(serverConfigWithProviders([failedClaude]));
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Couldn't update Claude"]));

      // Claude was updated externally (even if the server still carries the old failed updateState):
      // the stale recovery toast closes automatically.
      setServerConfigSnapshot(
        serverConfigWithProviders([claudeProvider(failedClaude.updateState, "2.1.185", "2.1.185")]),
      );
      await vi.waitFor(() => expect(noticeTitles()).toEqual([]));

      // Even if triggered directly with the stale candidate, live processes are never stopped.
      const onStale = vi.fn();
      await stopProviderUpdateBlockersAndUpdate(failedClaude, { onStale });
      expect(onStale).toHaveBeenCalledTimes(1);
      expect(resolveProviderUpdateBlockers).not.toHaveBeenCalled();
      expect(updateProvider).not.toHaveBeenCalled();
    } finally {
      await mounted.unmount();
    }
  });

  it("closes Claude's stopping toast when joining an already-running Codex update", async () => {
    let finishStop!: (
      result: Awaited<ReturnType<LocalApi["server"]["resolveProviderUpdateBlockers"]>>,
    ) => void;
    const resolveProviderUpdateBlockers = vi
      .fn<LocalApi["server"]["resolveProviderUpdateBlockers"]>()
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            finishStop = resolve;
          }),
      );
    const updateProvider = vi
      .fn<LocalApi["server"]["updateProvider"]>()
      .mockResolvedValue({ providers: [claudeProvider(running)] });
    window.nativeApi = {
      server: { resolveProviderUpdateBlockers, updateProvider },
    } as unknown as LocalApi;

    const codexIdle = serverConfig(undefined).providers[0]!;
    setServerConfigSnapshot(serverConfigWithProviders([codexIdle, claudeProvider(running)]));
    const mounted = await mountProgress();

    try {
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Updating Claude"]));
      setServerConfigSnapshot(
        serverConfigWithProviders([
          codexIdle,
          claudeProvider({
            ...running,
            status: "failed",
            finishedAt: "2026-10-23T10:02:00.000Z",
            message: CLAUDE_LOCK_FAILURE_MESSAGE,
          }),
        ]),
      );
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Couldn't update Claude"]));

      document.querySelector<HTMLButtonElement>("[data-slot='toast-action']")!.click();
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Stopping Claude"]));

      // Codex starts updating while Claude is still stopping processes.
      const codexRunning = serverConfig(running).providers[0]!;
      setServerConfigSnapshot(
        serverConfigWithProviders([
          codexRunning,
          claudeProvider({
            ...running,
            status: "failed",
            finishedAt: "2026-10-23T10:02:00.000Z",
            message: CLAUDE_LOCK_FAILURE_MESSAGE,
          }),
        ]),
      );
      await vi.waitFor(() =>
        expect(noticeTitles().toSorted()).toEqual(["Stopping Claude", "Updating Codex"]),
      );

      // Claude finishes stopping and joins the active Codex run; its separate
      // "Stopping Claude" toast closes instead of spinning forever.
      finishStop({
        providers: [codexRunning, claudeProvider(undefined)],
        stoppedProcessCount: 1,
        remainingProcessCount: 0,
        message: "Stopped 1 process running Claude. Run the update again.",
      });

      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Updating Codex and Claude"]));
    } finally {
      await mounted.unmount();
    }
  });

  it("keeps Claude's recovery toast when only another failed agent is retried", async () => {
    const codexRunning = serverConfig(running).providers[0]!;
    setServerConfigSnapshot(serverConfigWithProviders([codexRunning, claudeProvider(running)]));
    const mounted = await mountProgress();

    try {
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Updating Codex and Claude"]));
      const codexFailed = serverConfig({
        ...running,
        status: "failed",
        finishedAt: "2026-10-23T10:02:00.000Z",
        message: "npm ERR! EACCES",
      }).providers[0]!;
      const claudeLocked = claudeProvider({
        ...running,
        status: "failed",
        finishedAt: "2026-10-23T10:02:00.000Z",
        message: CLAUDE_LOCK_FAILURE_MESSAGE,
      });
      setServerConfigSnapshot(serverConfigWithProviders([codexFailed, claudeLocked]));
      await vi.waitFor(() => expect(noticeTitles()).toEqual(["Couldn't update 2 agents"]));

      // Retrying Codex alone starts a new Codex update without dismissing Claude's recovery toast.
      const codexRetry = serverConfig({
        status: "running",
        startedAt: "2026-10-23T10:03:00.000Z",
        finishedAt: null,
        message: null,
        output: null,
      }).providers[0]!;
      setServerConfigSnapshot(serverConfigWithProviders([codexRetry, claudeLocked]));
      await vi.waitFor(() =>
        expect(noticeTitles().toSorted()).toEqual(["Couldn't update 2 agents", "Updating Codex"]),
      );
    } finally {
      await mounted.unmount();
    }
  });
});
