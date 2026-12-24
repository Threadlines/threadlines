import "../../index.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  DEFAULT_SERVER_SETTINGS,
  type DesktopBridge,
  type DesktopUpdateState,
  type EnvironmentApi,
  EnvironmentId,
  type FleetIdleUpdate,
  type FleetUpdateRequest,
  type FleetUpdateStatus,
  type ServerConfig,
  ThreadId,
} from "@threadlines/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import {
  resetPrimaryEnvironmentDescriptorForTests,
  writePrimaryEnvironmentDescriptor,
} from "../../environments/primary";
import { resolveDesktopUpdateInstallConfirmation } from "../../lib/desktopUpdateInstallConfirmation";
import { resetTestPage } from "../../lib/testPage.browser-harness";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { resetServerStateForTests, setServerConfigSnapshot } from "../../rpc/serverState";
import { type EnvironmentState, useStore } from "../../store";
import { RailUpdateButton } from "../sidebar/RailUpdateButton";
import { toastManager } from "../ui/toast";
import { DesktopUpdateInstallDialog } from "./DesktopUpdateInstallDialog";

const THIS_COMPUTER_ID = EnvironmentId.make("env-this-computer");
const THREAD_ID = ThreadId.make("thread-working");

const downloaded: DesktopUpdateState = {
  enabled: true,
  status: "downloaded",
  channel: "latest",
  currentVersion: "0.8.1",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: "0.8.2",
  downloadedVersion: "0.8.2",
  downloadPercent: 100,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

function setAgentWorking(working: boolean) {
  const status = working ? "running" : "ready";
  useStore.setState({
    activeEnvironmentId: THIS_COMPUTER_ID,
    environmentStateById: {
      [THIS_COMPUTER_ID]: {
        threadIds: [THREAD_ID],
        sidebarThreadSummaryById: {
          [THREAD_ID]: {
            id: THREAD_ID,
            environmentId: THIS_COMPUTER_ID,
            title: "Fix sign-in",
            session: { status, orchestrationStatus: status },
            latestTurn: null,
          },
        },
      } as unknown as EnvironmentState,
    },
  });
}

/** This computer's server with 0.8.2 downloaded, keeping the one idle request like the real one. */
function stubThisComputer({
  idleUpdate = null,
  scheduleAnswer,
}: {
  readonly idleUpdate?: FleetIdleUpdate | null;
  /** Holds the server's answer to the request back until it resolves. */
  readonly scheduleAnswer?: Promise<void>;
} = {}) {
  const environment = {
    environmentId: THIS_COMPUTER_ID,
    label: "Studio Mac",
    platform: { os: "darwin" as const, arch: "arm64" as const },
    serverVersion: "0.8.1",
    capabilities: { repositoryIdentity: true },
  };
  writePrimaryEnvironmentDescriptor(environment);
  setServerConfigSnapshot({
    environment,
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    settings: DEFAULT_SERVER_SETTINGS,
    fleetIdleUpdates: true,
    fleetUpdateProtocol: 1,
  } as unknown as ServerConfig);
  const requests: FleetUpdateRequest["command"][] = [];
  const fleetUpdate = async ({ command }: FleetUpdateRequest): Promise<FleetUpdateStatus> => {
    if (command.action !== "status") requests.push(command);
    if (command.action === "schedule") {
      await scheduleAnswer;
      idleUpdate = {
        requestId: "idle",
        target: command.target,
        expiresAt: Date.now() + command.hours * 3_600_000,
        phase: "waiting",
        waitingFor: "1 active thread (Fix sign-in)",
        canCancel: true,
        ...(command.stopTerminals ? { stopTerminals: true } : {}),
      };
    }
    if (command.action === "cancelIdle") idleUpdate = null;
    return {
      desktop: {
        currentVersion: "0.8.1",
        channel: "latest",
        offerId: "offer",
        version: "0.8.2",
        stage: "downloaded",
        downloadedAt: null,
        percent: 100,
        error: null,
      },
      ...(idleUpdate ? { idleUpdate } : {}),
      allowed: true,
      blockers: [],
      lastRestart: null,
    };
  };
  __setEnvironmentApiOverrideForTests(THIS_COMPUTER_ID, {
    fleetUpdate,
  } as unknown as EnvironmentApi);
  let updateState: (state: DesktopUpdateState) => void = () => {};
  const installUpdate = vi.fn().mockResolvedValue({
    accepted: true,
    completed: false,
    state: downloaded,
  });
  window.desktopBridge = {
    getUpdateState: vi.fn().mockResolvedValue(downloaded),
    onUpdateState: (listener: typeof updateState) => {
      updateState = listener;
      return () => {};
    },
    installUpdate,
    onClientSettingsChanged: () => () => {},
  } as unknown as DesktopBridge;
  return {
    requests,
    installUpdate,
    /** 0.8.3 comes out: it replaces the download, and the server ends the request. */
    releaseNewer: () => {
      if (idleUpdate) idleUpdate = { ...idleUpdate, phase: "changed", canCancel: false };
      updateState({
        ...downloaded,
        status: "available",
        availableVersion: "0.8.3",
        downloadedVersion: null,
      });
    },
  };
}

let mounted: Awaited<ReturnType<typeof render>> | null = null;

async function mountUpdater() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  mounted = await render(
    <QueryClientProvider client={queryClient}>
      <AppAtomRegistryProvider>
        <div style={{ position: "fixed", top: 80, left: 8 }}>
          <RailUpdateButton />
        </div>
        <DesktopUpdateInstallDialog />
      </AppAtomRegistryProvider>
    </QueryClientProvider>,
  );
}

const dialog = page.getByRole("alertdialog");
const updateButton = page.getByTestId("rail-update");
const whenAgentsFinish = dialog.getByRole("button", { name: "Restart when agents finish" });

describe("DesktopUpdateInstallDialog", () => {
  afterEach(async () => {
    resolveDesktopUpdateInstallConfirmation(false);
    await mounted?.unmount();
    mounted = null;
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, "desktopBridge");
    useStore.setState({ activeEnvironmentId: null, environmentStateById: {} });
    __resetEnvironmentApiOverridesForTests();
    resetPrimaryEnvironmentDescriptorForTests();
    resetServerStateForTests();
    await resetTestPage();
  });

  it("restarts when agents finish, and can be called off", async () => {
    const computer = stubThisComputer();
    setAgentWorking(true);
    await mountUpdater();

    await updateButton.click();
    // Enter must not stop the agent.
    await expect.element(whenAgentsFinish).toHaveFocus();
    await whenAgentsFinish.click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(computer.requests).toEqual([
      {
        action: "schedule",
        hours: 8,
        stopTerminals: true,
        target: { kind: "app", offerId: "offer", version: "0.8.2", currentVersion: "0.8.1" },
      },
    ]);
    expect(computer.installUpdate).not.toHaveBeenCalled();
    await expect.element(updateButton).toHaveAccessibleName(/Restarts when agents finish/);

    await updateButton.click();
    await expect.element(dialog).toMatchTextContent("Waiting for 1 active thread (Fix sign-in).");
    await dialog.getByRole("button", { name: "Don't restart" }).click();
    await vi.waitFor(() =>
      expect(computer.requests[1]).toEqual({ action: "cancelIdle", requestId: "idle" }),
    );
    await expect.element(updateButton).not.toHaveAccessibleName(/Restarts when agents finish/);
  });

  it("keeps Enter off restarting now while the request is on its way", async () => {
    let answer = () => {};
    const computer = stubThisComputer({
      scheduleAnswer: new Promise((resolve) => {
        answer = resolve;
      }),
    });
    setAgentWorking(true);
    await mountUpdater();
    await updateButton.click();
    await whenAgentsFinish.click();
    await expect.element(dialog).not.toBeInTheDocument();

    await updateButton.click();
    await expect.element(whenAgentsFinish).toBeDisabled();
    await expect.element(dialog.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(computer.installUpdate).not.toHaveBeenCalled();
    answer();
    await expect.element(dialog).toMatchTextContent("Restarting when agents finish");
  });

  it("says a request made from Fleet waits for all work, not only agents", async () => {
    stubThisComputer({
      idleUpdate: {
        requestId: "from-fleet",
        target: { kind: "app", offerId: "offer", version: "0.8.2", currentVersion: "0.8.1" },
        expiresAt: Date.now() + 3_600_000,
        phase: "waiting",
        waitingFor: "1 terminal",
        canCancel: true,
      },
    });
    setAgentWorking(false);
    await mountUpdater();

    await expect.element(updateButton).toHaveAccessibleName(/Restarts when idle/);
    await updateButton.click();
    await expect.element(dialog).toMatchTextContent("Restarting when idle");
  });

  it("offers only a plain restart when no agent is working", async () => {
    const computer = stubThisComputer();
    setAgentWorking(false);
    await mountUpdater();

    await updateButton.click();
    await expect.element(whenAgentsFinish).not.toBeInTheDocument();
    await dialog.getByRole("button", { name: "Restart" }).click();
    await vi.waitFor(() => expect(computer.installUpdate).toHaveBeenCalledTimes(1));
  });

  it("says so when a newer release ends the wait", async () => {
    const computer = stubThisComputer();
    setAgentWorking(true);
    const addToast = vi.spyOn(toastManager, "add");
    await mountUpdater();
    await updateButton.click();
    await whenAgentsFinish.click();
    await expect.element(updateButton).toHaveAccessibleName(/Restarts when agents finish/);

    computer.releaseNewer();
    await vi.waitFor(() =>
      expect(addToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Threadlines didn't restart" }),
      ),
    );
    await expect.element(updateButton).not.toHaveAccessibleName(/Restarts when agents finish/);
  });
});
