import { setServerConfigSnapshot } from "../rpc/serverState";
import { scopeThreadRef } from "@threadlines/client-runtime";
import {
  AuthSessionId,
  EMPTY_CHILD_REQUEST_STATE,
  EnvironmentId,
  FleetUpdateError,
  type FleetUpdateRequest,
  type FleetUpdateStatus,
  type ServerProviderUpdateInput,
  type ServerProviderUpdatedPayload,
  type InboundComputerLink,
  MessageId,
  ProjectId,
  type ServerProvider,
  type ThreadId,
  TurnId,
  WS_METHODS,
} from "@threadlines/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  DraftId,
  markPromotedDraftThreadByRef,
  useComposerDraftStore,
} from "../composerDraftStore";
import { __setEnvironmentApiOverrideForTests } from "../environmentApi";
import {
  __setComputerLinksClientForTests,
  useComputerLinksStore,
} from "../environments/links/computerLinks";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime";
import { updateSettings } from "../hooks/useSettings";
import { useStore } from "../store";
import { type NormalizedWsRpcRequestBody } from "../../test/wsRpcHarness";

import {
  PROJECT_ID,
  THREAD_ID,
  LOCAL_ENVIRONMENT_ID,
  NOW_ISO,
  fixture,
  rpcHarness,
  DEFAULT_VIEWPORT,
  PHONE_VIEWPORT,
  WIDE_FOOTER_VIEWPORT,
  createMockEnvironmentApi,
  createSnapshotForTargetUser,
  addThreadToSnapshot,
  setSidebarThreadWork,
  waitForThreadDetailLoaded,
  injectRemoteEnvironmentProjects,
  injectRemoteEnvironmentThreads,
  FLEET_REMOTE_ENVIRONMENT_ID,
  FLEET_OFFLINE_ENVIRONMENT_ID,
  saveFleetComputers,
  setPrimarySessionRole,
  setPrimaryLinksSnapshot,
  withComputerLinksFixture,
  withPrimaryCapabilities,
  fleetLinksSnapshot,
  fleetOutboundLink,
  fleetPendingRequest,
  fleetInvite,
  fakeComputerLinksClient,
  waitForURL,
  waitForServerConfigToApply,
  mountChatView,
  registerChatViewSuiteHooks,
} from "./ChatView.browser-harness";

vi.mock("../lib/gitStatusState", () => ({
  // Read synchronously by the draft seeder to skip a checkout already known
  // to be missing; these suites never exercise a deleted checkout.
  getGitStatusSnapshot: () => ({ data: null, error: null, cause: null, isPending: false }),
  GIT_STATUS_STALE_MESSAGE: "Source control status isn't updating.",
  useGitStatus: () => ({ data: null, error: null, cause: null, isPending: false }),
  useGitStatuses: () => new Map(),
  rebuildGitStatusSubscription: () => undefined,
  refreshGitStatus: () => Promise.resolve(null),
  refreshLocalGitStatus: () => Promise.resolve(null),
  resetGitStatusStateForTests: () => undefined,
}));

/**
 * `from`'s link to the computer whose snapshot holds it, pinned to `from` as
 * the app's own links are (null: it hasn't said who it is).
 */
function fleetInboundLink(
  from: EnvironmentId | null,
  label: string,
  overrides: Partial<InboundComputerLink> = {},
): InboundComputerLink {
  return {
    deviceId: `device-${from ?? label}`,
    environmentId: from,
    environmentPinned: from !== null,
    label,
    platform: null,
    sessionId: AuthSessionId.make(`session-${from ?? label}`),
    access: "ask",
    maxRuntimeMode: "auto",
    createdAt: NOW_ISO,
    lastUsedAt: null,
    ...overrides,
  };
}

function availableCodex(): ServerProvider {
  return {
    ...fixture.serverConfig.providers[0]!,
    enabled: true,
    installed: true,
    version: "0.177.0",
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "0.177.0",
      latestVersion: "0.178.0",
      checkedAt: new Date().toISOString(),
      message: null,
      updateCommand: "npm install -g @openai/codex@latest",
      canUpdate: true,
      canInstall: false,
      installCommand: null,
    },
  };
}

function desktopStatus(): FleetUpdateStatus {
  return {
    desktop: {
      currentVersion: "0.8.1",
      channel: "latest",
      version: "0.8.2",
      offerId: "offer",
      stage: "available",
      percent: null,
      downloadedAt: null,
      error: null,
    },
    allowed: true,
    blockers: [],
    lastRestart: null,
  };
}

describe("ChatView (full app): Fleet and computer links", () => {
  registerChatViewSuiteHooks();

  it("keeps saved chats visible and shows the computer's connection in the inbox", async () => {
    const environmentId = FLEET_REMOTE_ENVIRONMENT_ID;
    const remoteThreadId = "thread-offline" as ThreadId;
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-offline" as MessageId,
        targetText: "offline",
      }),
    });

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        { environmentId, label: "Windows PC", os: "windows", state: "disconnected" },
      ]);
      injectRemoteEnvironmentThreads(environmentId, [
        { id: remoteThreadId, title: "Sign the installer" },
      ]);
      const row = page.getByTestId(`thread-row-${remoteThreadId}`);
      await expect.element(row).toBeVisible();
      await expect.element(row.getByLabelText("Windows PC · Offline")).toBeVisible();
      updateSettings({ sidebarGrouping: "computer" });
      const header = page.getByTestId(`inbox-group-computer:${environmentId}`);
      await expect.element(page.getByTestId(`thread-row-${remoteThreadId}`)).toBeVisible();
      await expect.element(header).toBeVisible();
      await expect.element(header).toMatchTextContent("Offline");
      setSidebarThreadWork(environmentId, remoteThreadId, "needs-you");
      await expect.element(header).toMatchTextContent("1 needs you");
      const runtime = useSavedEnvironmentRuntimeStore.getState();
      runtime.patch(environmentId, { connectionState: "connecting" });
      await expect.element(header).toMatchTextContent("Reconnecting");
      runtime.patch(environmentId, { connectionState: "connected" });
      await expect.element(header).not.toMatchTextContent("Reconnecting");
      await expect.element(row.getByLabelText("Windows PC", { exact: true })).toBeVisible();

      // Opening a saved chat wakes the computer. This fixture has no saved
      // credential, so a real attempt will ask for a new code.
      runtime.patch(environmentId, { connectionState: "disconnected", retriesPaused: true });
      await row.click();
      await vi.waitFor(() => {
        expect(useSavedEnvironmentRuntimeStore.getState().byId[environmentId]).toMatchObject({
          retriesPaused: false,
          authState: "requires-auth",
        });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("takes a computer's threads out of the app when the user disconnects it, until it's connected", async () => {
    const environmentId = FLEET_REMOTE_ENVIRONMENT_ID;
    const workingId = "thread-windows-working" as ThreadId;
    const quietId = "thread-windows-quiet" as ThreadId;
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-disconnect" as MessageId,
        targetText: "disconnect",
      }),
    });
    const record = () => useSavedEnvironmentRegistryStore.getState().byId[environmentId];

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        { environmentId, label: "Windows PC", os: "windows", state: "connected" },
      ]);
      injectRemoteEnvironmentThreads(environmentId, [
        { id: workingId, title: "Sign the installer" },
        { id: quietId, title: "Tidy the notes" },
      ]);
      setSidebarThreadWork(environmentId, workingId, "working");
      updateSettings({ sidebarGrouping: "computer" });
      const header = page.getByTestId(`inbox-group-computer:${environmentId}`);
      await expect.element(header).toMatchTextContent("1 working");

      // Its line's own menu, from the button beside the fold chevron. This
      // device has nothing to disconnect, so its line has no button.
      expect(
        document.querySelector(`[data-testid="inbox-menu-computer:${LOCAL_ENVIRONMENT_ID}"]`),
      ).toBeNull();
      await page.getByTestId(`inbox-menu-computer:${environmentId}`).click();
      await page.getByRole("button", { name: "Disconnect", exact: true }).click();
      await expect.element(header).not.toBeInTheDocument();
      await expect.element(page.getByTestId(`thread-row-${workingId}`)).not.toBeInTheDocument();
      await expect.element(page.getByTestId(`thread-row-${quietId}`)).not.toBeInTheDocument();
      // This device keeps its line: the list isn't regrouped.
      await expect
        .element(page.getByTestId(`inbox-group-computer:${LOCAL_ENVIRONMENT_ID}`))
        .toBeVisible();
      expect(record()?.disconnectedByUser).toBe(true);
      await expect
        .element(page.getByText("Disconnected from Windows PC", { exact: true }))
        .toBeVisible();
      await expect
        .element(page.getByText("1 thread keeps working there.", { exact: true }))
        .toBeVisible();

      // Fleet says so and offers it back.
      await mounted.router.navigate({ to: "/fleet" });
      const fleetRow = page.getByTestId(`fleet-list-computer-${environmentId}`);
      await expect.element(fleetRow).toMatchTextContent("Disconnected");
      await expect.element(page.getByTestId(`fleet-list-connect-${environmentId}`)).toBeVisible();

      // So does one of its threads, opened from a link.
      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: quietId },
      });
      const pane = page.getByRole("main");
      await expect.element(pane).toMatchTextContent("Disconnected from Windows PC");
      await expect.element(pane.getByRole("button", { name: "Connect" })).toBeVisible();

      // And the list's view options. This fixture has no saved credential, so
      // connecting asks for a new code, but the user's Disconnect is over.
      await page.getByTestId("inbox-view-trigger").click();
      await page.getByTestId(`inbox-connect-${environmentId}`).click();
      await vi.waitFor(() => expect(record()?.disconnectedByUser).toBeUndefined());
      await expect.element(pane).toMatchTextContent("Not connected to Windows PC");
      await expect
        .element(page.getByText("Disconnected from Windows PC", { exact: true }))
        .not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps a disconnected computer's threads out from under the ones that started them", async () => {
    const environmentId = FLEET_REMOTE_ENVIRONMENT_ID;
    const childId = "thread-windows-child" as ThreadId;
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-child" as MessageId,
      targetText: "child",
    });
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                childRequests: {
                  ...EMPTY_CHILD_REQUEST_STATE,
                  remoteChildren: [
                    {
                      environmentId,
                      label: "Windows PC",
                      threadId: childId,
                      handle: "Codex",
                      title: "Check the Windows build",
                      attachmentEpoch: 0,
                      cachedStatus: "working",
                      updatedAt: NOW_ISO,
                    },
                  ],
                },
              }
            : thread,
        ),
      },
    });

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        { environmentId, label: "Windows PC", os: "windows", state: "connecting" },
      ]);
      updateSettings({ sidebarGrouping: "computer" });
      const header = page.getByTestId(`inbox-group-computer:${LOCAL_ENVIRONMENT_ID}`);
      // Its threads haven't loaded yet, so the parent speaks for its child.
      await expect.element(header).toMatchTextContent("1 working");

      useSavedEnvironmentRegistryStore.getState().setDisconnectedByUser(environmentId, true);
      await expect.element(header).toBeVisible();
      await expect.element(header).not.toMatchTextContent("working");
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps a computer that dropped off, dimmed and out of the working counts", async () => {
    const environmentId = FLEET_REMOTE_ENVIRONMENT_ID;
    const threadId = "thread-windows-lost" as ThreadId;
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-dropped" as MessageId,
        targetText: "dropped",
      }),
    });

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        { environmentId, label: "Windows PC", os: "windows", state: "connected" },
      ]);
      injectRemoteEnvironmentThreads(environmentId, [
        { id: threadId, title: "Sign the installer" },
      ]);
      setSidebarThreadWork(environmentId, threadId, "working");
      updateSettings({ sidebarGrouping: "computer" });
      const header = page.getByTestId(`inbox-group-computer:${environmentId}`);
      await expect.element(header).toMatchTextContent("1 working");

      const runtime = useSavedEnvironmentRuntimeStore.getState();
      runtime.patch(environmentId, { connectionState: "disconnected" });
      const row = page.getByTestId(`thread-row-${threadId}`);
      // After a moment's grace, so a blip doesn't flicker the list.
      await vi.waitFor(() => expect(row.element().closest("[data-out-of-reach]")).not.toBeNull(), {
        timeout: 9_000,
        interval: 50,
      });
      await expect.element(header).toMatchTextContent("Offline");
      await expect.element(header).not.toMatchTextContent("working");
      await expect.element(row).toBeVisible();

      runtime.patch(environmentId, { connectionState: "connected" });
      await expect.element(header).toMatchTextContent("1 working");
      expect(row.element().closest("[data-out-of-reach]")).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("lets the owner review device access without exposing the current session or peer links", async () => {
    setPrimarySessionRole("owner");
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-fleet-devices" as MessageId,
        targetText: "fleet",
      }),
      initialPath: `/fleet/${LOCAL_ENVIRONMENT_ID}`,
    });
    try {
      await vi.waitFor(() =>
        expect(rpcHarness.requests.some((r) => r._tag === WS_METHODS.subscribeAuthAccess)).toBe(
          true,
        ),
      );
      const session = {
        sessionId: AuthSessionId.make("iphone"),
        role: "client",
        subject: "one-time-token",
        current: false,
        connected: true,
        client: { deviceType: "mobile", label: "Kitchen phone" },
        issuedAt: NOW_ISO,
        expiresAt: NOW_ISO,
        lastConnectedAt: NOW_ISO,
        method: "bearer-session-token",
      };
      rpcHarness.emitStreamValue(WS_METHODS.subscribeAuthAccess, {
        version: 1,
        revision: 1,
        type: "snapshot",
        payload: {
          pairingLinks: [],
          clientSessions: [
            session,
            {
              ...session,
              sessionId: AuthSessionId.make("owner"),
              role: "owner",
              current: true,
              client: { label: "Own window", deviceType: "desktop" },
            },
            {
              ...session,
              sessionId: AuthSessionId.make("peer"),
              role: "peer",
              client: { label: "Linked host", deviceType: "desktop" },
            },
          ],
        },
      });
      await expect.element(page.getByText("Kitchen phone", { exact: true })).toBeVisible();
      const api = createMockEnvironmentApi({ browse: vi.fn(), dispatchCommand: vi.fn() });
      let allowed = false;
      let forceAllowed = false;
      const fleetUpdate = vi.fn(async ({ command }: FleetUpdateRequest) => {
        if (command.action === "access" && command.allowed !== undefined) {
          allowed = command.allowed;
          forceAllowed = allowed ? command.forceAllowed === true : false;
        }
        return {
          ...desktopStatus(),
          grants: allowed ? [session.sessionId] : [],
          forceGrants: forceAllowed ? [session.sessionId] : [],
        };
      });
      __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, { ...api, fleetUpdate });
      setServerConfigSnapshot({ ...fixture.serverConfig, fleetUpdateProtocol: 1 });
      const grant = page.getByRole("switch", {
        name: "Allow Kitchen phone to update Threadlines on Local environment",
      });
      await expect.element(grant).not.toBeChecked();
      await grant.click();
      await expect
        .element(page.getByText(/including while threads or terminals are active/i))
        .toBeVisible();
      await page.getByRole("button", { name: "Allow updates", exact: true }).click();
      await expect.element(grant).toBeChecked();
      expect(fleetUpdate).toHaveBeenCalledWith({
        environmentId: LOCAL_ENVIRONMENT_ID,
        command: {
          action: "access",
          sessionId: session.sessionId,
          allowed: true,
          forceAllowed: true,
        },
      });
      await expect
        .element(
          page.getByRole("switch", {
            name: "Allow Kitchen phone to force restart Threadlines on Local environment",
          }),
        )
        .not.toBeInTheDocument();
      await grant.click();
      await expect.element(grant).not.toBeChecked();
      await page.getByRole("button", { name: "Remove access", exact: true }).click();
      await expect
        .element(page.getByText("Remove Kitchen phone's access to Local environment?"))
        .toBeVisible();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect.element(page.getByText("Kitchen phone", { exact: true })).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens terminals and starts a draft on the computer whose project was selected", async () => {
    const environmentId = FLEET_REMOTE_ENVIRONMENT_ID;
    const label = "Windows PC";
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-fleet-work" as MessageId,
        targetText: "fleet",
      }),
      initialPath: `/fleet/${environmentId}`,
    });
    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([{ environmentId, label, os: "windows", state: "connected" }]);
      __setEnvironmentApiOverrideForTests(
        environmentId,
        createMockEnvironmentApi({ browse: vi.fn(), dispatchCommand: vi.fn() }),
      );
      useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
        serverConfigStale: false,
        serverConfig: {
          ...fixture.serverConfig,
          environment: { ...fixture.serverConfig.environment, environmentId, label },
        },
      });
      injectRemoteEnvironmentProjects(environmentId, [
        { id: PROJECT_ID, name: "Storefront", cwd: "C:/code/storefront", repositoryIdentity: null },
        {
          id: ProjectId.make("docs-10"),
          name: "Docs 10",
          cwd: "C:/code/docs10",
          repositoryIdentity: null,
        },
        {
          id: ProjectId.make("docs-2"),
          name: "docs 2",
          cwd: "C:/code/docs2",
          repositoryIdentity: null,
        },
      ]);
      const work = page.getByTestId("fleet-working-now");
      await work.getByRole("button", { name: "Open terminals" }).click();
      await expect
        .element(
          page.getByRole("button", { name: "Project for new terminals: Storefront on Windows PC" }),
        )
        .toBeVisible();
      await mounted.router.navigate({ to: "/fleet/$environmentId", params: { environmentId } });
      await work.getByRole("button", { name: "New thread" }).click();
      const choices = page.getByRole("menuitem");
      for (const [index, name] of ["docs 2", "Docs 10", "Storefront", "Add project..."].entries()) {
        await expect.element(choices.nth(index)).toMatchTextContent(name);
      }
      await page.getByRole("menuitem", { name: "Storefront" }).click();
      await waitForURL(
        mounted.router,
        (path) => path.startsWith("/draft/"),
        "A new thread should open.",
      );
      const draft = DraftId.make(mounted.router.state.location.pathname.split("/").at(-1)!);
      expect(useComposerDraftStore.getState().getDraftSession(draft)).toMatchObject({
        environmentId,
        projectId: PROJECT_ID,
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("reviews idle computers and honors selections across Fleet", async () => {
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "fleet-batch" as MessageId,
        targetText: "fleet",
      }),
      initialPath: "/fleet",
    });
    try {
      await waitForServerConfigToApply();
      const computers = [
        {
          environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
          label: "Windows PC",
          os: "windows",
          state: "connected",
        },
        {
          environmentId: FLEET_OFFLINE_ENVIRONMENT_ID,
          label: "Mac mini",
          os: "darwin",
          state: "connected",
        },
      ] as const;
      await saveFleetComputers(computers);
      const sent: FleetUpdateRequest[] = [];
      for (const { environmentId, label } of computers) {
        const api = createMockEnvironmentApi({ browse: vi.fn(), dispatchCommand: vi.fn() });
        const config = {
          ...fixture.serverConfig,
          providers: [],
          fleetUpdateProtocol: 1 as const,
          fleetBatchUpdates: true,
          environment: {
            ...fixture.serverConfig.environment,
            environmentId,
            label,
            serverVersion: "0.8.1",
          },
        };
        let status: FleetUpdateStatus = { ...desktopStatus(), reviewId: label };
        __setEnvironmentApiOverrideForTests(environmentId, {
          ...api,
          fleetUpdate: async (request) => {
            const { command } = request;
            if (command.action === "download") {
              sent.push(request);
              status = { ...status, desktop: { ...status.desktop!, stage: "downloaded" } };
            }
            if (command.action === "restart") {
              sent.push(request);
              status = {
                ...status,
                desktop: {
                  ...status.desktop!,
                  stage: "current",
                  currentVersion: command.version,
                  version: null,
                  offerId: null,
                },
                lastRestart: {
                  requestId: command.requestId,
                  version: command.version,
                  outcome: "verified",
                },
              };
            }
            return status;
          },
        });
        useSavedEnvironmentRuntimeStore
          .getState()
          .patch(environmentId, { serverConfig: config, serverConfigStale: false });
      }
      const summary = page.getByTestId("fleet-updates");
      await summary.getByRole("button", { name: "Updates on 2 computers" }).click();
      await expect.element(summary).toMatchTextContent("Mac mini");
      await summary.getByRole("button", { name: "Review batch" }).click();
      const dialog = page.getByTestId("fleet-batch-review");
      await expect.element(dialog).toMatchTextContent("Windows PC");
      expect(sent).toEqual([]);
      await dialog.getByRole("checkbox", { name: "Mac mini" }).click();
      await expect.element(dialog).toMatchTextContent("restart on Windows PC");
      await dialog.getByRole("button", { name: "Update and restart" }).click();
      const results = page.getByTestId("fleet-batch-progress");
      await expect.element(results).toMatchTextContent("Updated");
      await expect.element(results).not.toMatchTextContent("Mac mini");
      expect(
        sent.map(({ environmentId, reviewId, command }) => [
          environmentId,
          reviewId,
          command.action,
        ]),
      ).toEqual([
        [FLEET_REMOTE_ENVIRONMENT_ID, "Windows PC", "download"],
        [FLEET_REMOTE_ENVIRONMENT_ID, "Windows PC", "restart"],
      ]);
      await results.getByRole("button", { name: "Dismiss" }).click();
      await expect.element(results).not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });
  it("retries only a failed agent after a phone user deselects the app", async () => {
    const environmentId = FLEET_REMOTE_ENVIRONMENT_ID;
    const label = "Windows PC";
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "batch-retry" as MessageId,
        targetText: "fleet",
      }),
      initialPath: "/fleet",
    });
    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([{ environmentId, label, os: "windows", state: "connected" }]);
      const api = createMockEnvironmentApi({ browse: vi.fn(), dispatchCommand: vi.fn() });
      const actions: string[] = [];
      const status = { ...desktopStatus(), reviewId: "connection" };
      __setEnvironmentApiOverrideForTests(environmentId, {
        ...api,
        fleetUpdate: async ({ command }) => {
          if (command.action === "inspect" || command.action === "status") return status;
          actions.push(command.action);
          if (actions.length === 1)
            throw new FleetUpdateError({ message: "The installer is locked." });
          return { ...status, agentVersion: "0.178.0" };
        },
      });
      useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
        serverConfig: {
          ...fixture.serverConfig,
          providers: [availableCodex()],
          fleetUpdateProtocol: 1,
          fleetBatchUpdates: true,
          environment: { ...fixture.serverConfig.environment, environmentId, label },
        },
        serverConfigStale: false,
      });
      await page.getByRole("button", { name: "Review batch" }).click();
      const dialog = page.getByTestId("fleet-batch-review");
      await dialog.getByRole("checkbox", { name: "Threadlines on Windows PC" }).click();
      await expect.element(dialog).toMatchTextContent("0.177.0 to 0.178.0");
      await dialog.getByRole("button", { name: "Update agents" }).click();
      const results = page.getByTestId("fleet-batch-progress");
      await expect.element(results).toMatchTextContent("The installer is locked.");
      const key = `fleet-batch:${LOCAL_ENVIRONMENT_ID}`;
      const stored = localStorage.getItem(key);
      expect(stored).toContain("failed");
      expect(stored).not.toContain("installer");
      expect(stored).not.toContain("npm install");
      await results.getByRole("button", { name: "Retry" }).click();
      await expect.element(dialog).toMatchTextContent("0.177.0 to 0.178.0");
      await expect.element(dialog).not.toMatchTextContent("Restart required");
      await dialog.getByRole("button", { name: "Update agents" }).click();
      await expect.element(results).toMatchTextContent("Updated");
      expect(actions).toEqual(["agent", "agent"]);
      await results.getByRole("button", { name: "Dismiss" }).click();
      expect(localStorage.getItem(key)).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("recovers results after a desktop relaunch without resending queued updates", async () => {
    const environmentId = LOCAL_ENVIRONMENT_ID;
    const key = `fleet-batch:${environmentId}`;
    const row = {
      id: environmentId,
      label: "Local environment",
      name: "Threadlines",
      key: "app",
      version: "0.8.2",
      current: "0.8.1",
    };
    localStorage.setItem(
      key,
      JSON.stringify([
        { ...row, phase: "restarting", requestId: "install" },
        { ...row, phase: "queued", id: FLEET_REMOTE_ENVIRONMENT_ID, label: "Windows PC" },
      ]),
    );
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "batch-relaunch" as MessageId,
        targetText: "fleet",
      }),
      initialPath: "/fleet",
    });
    try {
      await waitForServerConfigToApply();
      const results = page.getByTestId("fleet-batch-progress");
      await expect.element(results).toMatchTextContent("Couldn't confirm the update");
      await expect.element(results).toMatchTextContent("Skipped");
      const api = createMockEnvironmentApi({ browse: vi.fn(), dispatchCommand: vi.fn() });
      const requests: FleetUpdateRequest[] = [];
      __setEnvironmentApiOverrideForTests(environmentId, {
        ...api,
        fleetUpdate: async (request) => {
          requests.push(request);
          return {
            ...desktopStatus(),
            desktop: {
              ...desktopStatus().desktop!,
              stage: "current",
              currentVersion: "0.8.2",
              version: null,
              offerId: null,
            },
            lastRestart: { outcome: "verified", requestId: "install", version: "0.8.2" },
          };
        },
      });
      setServerConfigSnapshot({
        ...fixture.serverConfig,
        fleetUpdateProtocol: 1,
        fleetBatchUpdates: true,
      });
      await expect.element(results).toMatchTextContent("Updated");
      await expect.element(results).toMatchTextContent("Skipped");
      expect(requests.map((request) => request.command.action)).toEqual(["status"]);
      await results.getByRole("button", { name: "Dismiss" }).click();
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([WIDE_FOOTER_VIEWPORT, PHONE_VIEWPORT])(
    "schedules one release, cancels it and schedules an agent on $name",
    async (viewport) => {
      const environmentId = FLEET_REMOTE_ENVIRONMENT_ID;
      const mounted = await mountChatView({
        viewport,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "idle-app" as MessageId,
          targetText: "fleet",
        }),
        initialPath: `/fleet/${environmentId}`,
      });
      try {
        await waitForServerConfigToApply();
        const label = "Windows PC";
        await saveFleetComputers([{ environmentId, label, os: "windows", state: "connected" }]);
        const api = createMockEnvironmentApi({ browse: vi.fn(), dispatchCommand: vi.fn() });
        let status = desktopStatus();
        const requests: FleetUpdateRequest[] = [];
        const fleetUpdate = async (request: FleetUpdateRequest) => {
          const { command } = request;
          if (command.action !== "status") requests.push(request);
          if (command.action === "schedule") {
            status = {
              ...status,
              idleUpdate: {
                requestId: "idle",
                phase: "waiting",
                waitingFor: "a terminal command",
                canCancel: true,
                target: command.target,
                expiresAt: Date.now() + command.hours * 3_600_000,
              },
            };
          }
          if (command.action === "cancelIdle") status = desktopStatus();
          return status;
        };
        __setEnvironmentApiOverrideForTests(environmentId, { ...api, fleetUpdate });
        const codex = availableCodex();
        const config = {
          ...fixture.serverConfig,
          providers: [
            { ...codex, versionAdvisory: { ...codex.versionAdvisory!, canUpdateWhenIdle: true } },
          ],
          fleetIdleUpdates: true,
          fleetUpdateProtocol: 1 as const,
          environment: {
            ...fixture.serverConfig.environment,
            environmentId,
            label,
            serverVersion: "0.8.1",
          },
        };
        useSavedEnvironmentRuntimeStore
          .getState()
          .patch(environmentId, { serverConfig: config, serverConfigStale: false });
        const software = page.getByTestId("fleet-software");
        const schedule = page.getByRole("button", { name: "Update Threadlines when idle" });
        await software.getByRole("button", { name: "Download", exact: true }).click();
        await expect.element(schedule).toBeVisible();
        await schedule.click();
        const dialog = page.getByTestId("idle-update-review");
        await expect.element(dialog).toMatchTextContent("Windows PC");
        await expect.element(dialog).toMatchTextContent("Threadlines 0.8.2");
        expect(requests).toEqual([]);
        await dialog.getByRole("button", { name: "4 hours" }).click();
        await dialog.getByRole("button", { name: "Schedule update and restart" }).click();
        const row = page.getByTestId("idle-update");
        await expect.element(row).toMatchTextContent("Threadlines 0.8.2 when idle");
        await expect.element(row).toMatchTextContent("Waiting for a terminal command");
        await expect.element(schedule).not.toBeInTheDocument();
        expect(requests).toEqual([
          {
            environmentId,
            command: {
              action: "schedule",
              target: { kind: "app", currentVersion: "0.8.1", offerId: "offer", version: "0.8.2" },
              hours: 4,
            },
          },
        ]);
        await row.getByRole("button", { name: "Cancel update" }).click();
        await expect.element(row).not.toBeInTheDocument();
        expect(requests[1]).toEqual({
          environmentId,
          command: { action: "cancelIdle", requestId: "idle" },
        });
        await software.getByRole("button", { name: "Update", exact: true }).click();
        await page.getByRole("button", { name: "Update Codex when idle" }).click();
        await dialog.getByRole("button", { name: "Schedule update", exact: true }).click();
        await expect.element(row).toMatchTextContent("Codex 0.178.0 when idle");
        expect(requests[2]).toEqual({
          environmentId,
          command: {
            action: "schedule",
            hours: 1,
            target: {
              kind: "agent",
              provider: codex.driver,
              instanceId: codex.instanceId,
              currentVersion: "0.177.0",
              version: "0.178.0",
            },
          },
        });
        expect(requests).toHaveLength(3);
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("offers a fresh download on a phone when the computer lost its installer", async () => {
    const environmentId = FLEET_REMOTE_ENVIRONMENT_ID;
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "fleet-missing-installer" as MessageId,
        targetText: "fleet",
      }),
      initialPath: `/fleet/${environmentId}`,
    });
    try {
      await waitForServerConfigToApply();
      const label = "Windows PC";
      await saveFleetComputers([{ environmentId, label, os: "windows", state: "connected" }]);
      const status = desktopStatus();
      const api = createMockEnvironmentApi({ browse: vi.fn(), dispatchCommand: vi.fn() });
      __setEnvironmentApiOverrideForTests(environmentId, {
        ...api,
        fleetUpdate: async () => ({
          ...status,
          desktop: { ...status.desktop!, error: "install" },
          lastRestart: { requestId: "missing", version: "0.8.2", outcome: "unconfirmed" },
        }),
      });
      useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
        serverConfigStale: false,
        serverConfig: {
          ...fixture.serverConfig,
          fleetUpdateProtocol: 1,
          environment: {
            ...fixture.serverConfig.environment,
            environmentId,
            label,
            serverVersion: "0.8.1",
          },
        },
      });
      const app = page.getByTestId("fleet-desktop");
      await expect
        .element(app)
        .toMatchTextContent("The installer for 0.8.2 is missing. Download it again.");
      await expect.element(app).not.toMatchTextContent("Couldn't confirm");
      await app.getByRole("button", { name: "Download", exact: true }).click();
      await expect
        .element(page.getByText("Download Threadlines 0.8.2 on Windows PC?"))
        .toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("downloads on the selected desktop and waits for a fresh version after an explicit restart", async () => {
    const environmentId = FLEET_REMOTE_ENVIRONMENT_ID;
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "fleet-app" as MessageId,
        targetText: "fleet",
      }),
      initialPath: `/fleet/${environmentId}`,
    });
    try {
      await waitForServerConfigToApply();
      const label = "Windows PC";
      await saveFleetComputers([{ environmentId, label, os: "windows", state: "connected" }]);
      const api = createMockEnvironmentApi({ browse: vi.fn(), dispatchCommand: vi.fn() });
      let status = desktopStatus();
      const updateProvider = vi.fn(async () => {
        expect(status.desktop?.stage).toBe("downloaded");
        throw new Error("The agent installer is locked.");
      });
      const fleetUpdate = vi.fn(async ({ command }: FleetUpdateRequest) => {
        if (command.action === "download")
          status = {
            ...status,
            desktop: { ...status.desktop!, stage: "downloaded", offerId: "staged" },
          };
        if (command.action === "restart")
          status = {
            ...status,
            desktop: { ...status.desktop!, stage: "restarting" },
            lastRestart: {
              requestId: command.requestId,
              version: command.version,
              outcome: "restarting",
            },
          };
        return status;
      });
      __setEnvironmentApiOverrideForTests(environmentId, {
        ...api,
        fleetUpdate,
        providers: { ...api.providers!, updateProvider },
      });
      const codex = availableCodex();
      const config = {
        ...fixture.serverConfig,
        providers: [codex],
        fleetUpdateProtocol: 1 as const,
        environment: {
          ...fixture.serverConfig.environment,
          environmentId,
          label,
          serverVersion: "0.8.1",
        },
      };
      const runtime = useSavedEnvironmentRuntimeStore.getState();
      runtime.patch(environmentId, { serverConfig: config, serverConfigStale: false });
      const app = page.getByTestId("fleet-desktop");
      await expect.element(app).toMatchTextContent("0.8.2 available");
      await app.getByRole("button", { name: "Download", exact: true }).click();
      await expect
        .element(page.getByText("Download Threadlines 0.8.2 on Windows PC?"))
        .toBeVisible();
      await expect.element(page.getByRole("checkbox")).not.toBeChecked();
      await page.getByRole("checkbox").click();
      await page.getByRole("button", { name: "Download and update agents" }).click();
      await expect.element(page.getByText("The agent installer is locked.")).toBeVisible();
      expect(updateProvider).toHaveBeenCalledTimes(1);
      const review = app.getByRole("button", { name: "Restart to update" });
      await expect.element(review).toBeVisible();
      expect(fleetUpdate).toHaveBeenCalledWith({
        environmentId,
        command: { action: "download", offerId: "offer", version: "0.8.2" },
      });
      await review.click();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      const restarts = () =>
        fleetUpdate.mock.calls.filter(([request]) => request.command.action === "restart");
      expect(restarts()).toHaveLength(0);
      await review.click();
      await page.getByRole("button", { name: "Restart now" }).click();
      await expect.element(app).toMatchTextContent("Waiting for Windows PC");
      expect(restarts()).toHaveLength(1);
      expect(restarts()[0]?.[0]).toMatchObject({
        environmentId,
        command: { action: "restart", offerId: "staged", version: "0.8.2" },
      });
      runtime.patch(environmentId, { connectionState: "disconnected", serverConfigStale: true });
      await expect
        .element(page.getByTestId("fleet-software"))
        .toMatchTextContent("Waiting for Windows PC");
      status = {
        ...status,
        desktop: {
          ...status.desktop!,
          stage: "current",
          currentVersion: "0.8.2",
          version: null,
          offerId: null,
        },
        lastRestart: { ...status.lastRestart!, outcome: "verified" },
      };
      runtime.patch(environmentId, { connectionState: "connected" });
      await expect.element(app).not.toBeInTheDocument();
      runtime.patch(environmentId, {
        serverConfigStale: false,
        serverConfig: { ...config, environment: { ...config.environment, serverVersion: "0.8.2" } },
      });
      await expect.element(app).toMatchTextContent("Updated to 0.8.2.");
      expect(updateProvider).toHaveBeenCalledTimes(1);
      expect(restarts()).toHaveLength(1);
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([WIDE_FOOTER_VIEWPORT, PHONE_VIEWPORT])(
    "offers Restart anyway on a busy computer on $name",
    async (viewport) => {
      const environmentId = FLEET_REMOTE_ENVIRONMENT_ID;
      const label = "Mac mini";
      const mounted = await mountChatView({
        viewport,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "fleet-force-single" as MessageId,
          targetText: "fleet",
        }),
        initialPath: `/fleet/${environmentId}`,
      });
      try {
        await waitForServerConfigToApply();
        await saveFleetComputers([{ environmentId, label, os: "darwin", state: "connected" }]);
        const api = createMockEnvironmentApi({ browse: vi.fn(), dispatchCommand: vi.fn() });
        const sent: FleetUpdateRequest[] = [];
        let status: FleetUpdateStatus = {
          ...desktopStatus(),
          desktop: { ...desktopStatus().desktop!, stage: "downloaded", offerId: "staged" },
          forceAllowed: true,
          continueAfterRestart: true,
          blockers: ["1 active thread (Fix login)"],
          hardBlockers: [],
        };
        __setEnvironmentApiOverrideForTests(environmentId, {
          ...api,
          fleetUpdate: async (request) => {
            if (request.command.action === "restart") {
              sent.push(request);
              status = {
                ...status,
                desktop: { ...status.desktop!, stage: "restarting" },
                lastRestart: {
                  requestId: request.command.requestId,
                  version: request.command.version,
                  outcome: "restarting",
                },
              };
            }
            return status;
          },
        });
        useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
          serverConfigStale: false,
          serverConfig: {
            ...fixture.serverConfig,
            fleetUpdateProtocol: 1,
            fleetIdleUpdates: true,
            environment: {
              ...fixture.serverConfig.environment,
              environmentId,
              label,
              serverVersion: "0.8.1",
            },
          },
        });
        const app = page.getByTestId("fleet-desktop");
        await expect.element(app).toMatchTextContent("1 active thread (Fix login)");
        await expect.element(app).toMatchTextContent("Continue after a restart is on.");
        await expect
          .element(app.getByRole("button", { name: "Update Threadlines when idle" }))
          .toBeVisible();
        const forceButton = app.getByRole("button", { name: "Restart anyway", exact: true });
        await expect.element(forceButton).toBeVisible();
        await forceButton.click();
        await expect
          .element(page.getByText("Restart Threadlines on Mac mini anyway?"))
          .toBeVisible();
        await expect.element(page.getByText(/turns you started will pick back up/i)).toBeVisible();
        await page.getByRole("button", { name: "Restart anyway", exact: true }).click();
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({
          environmentId,
          force: true,
          expectContinueAfterRestart: true,
          command: { action: "restart", offerId: "staged", version: "0.8.2" },
        });
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("hides Restart anyway when hard blockers are present or force permission is missing", async () => {
    const environmentId = FLEET_REMOTE_ENVIRONMENT_ID;
    const label = "Mac mini";
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "fleet-force-blocked" as MessageId,
        targetText: "fleet",
      }),
      initialPath: `/fleet/${environmentId}`,
    });
    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([{ environmentId, label, os: "darwin", state: "connected" }]);
      const api = createMockEnvironmentApi({ browse: vi.fn(), dispatchCommand: vi.fn() });
      let status: FleetUpdateStatus = {
        ...desktopStatus(),
        desktop: { ...desktopStatus().desktop!, stage: "downloaded", offerId: "staged" },
        forceAllowed: true,
        continueAfterRestart: true,
        blockers: ["1 active thread (Fix login)", "unfinished transfers (Build)"],
        hardBlockers: ["unfinished transfers (Build)"],
      };
      __setEnvironmentApiOverrideForTests(environmentId, {
        ...api,
        fleetUpdate: async () => status,
      });
      useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
        serverConfigStale: false,
        serverConfig: {
          ...fixture.serverConfig,
          fleetUpdateProtocol: 1,
          environment: {
            ...fixture.serverConfig.environment,
            environmentId,
            label,
            serverVersion: "0.8.1",
          },
        },
      });
      const app = page.getByTestId("fleet-desktop");
      await expect.element(app).toMatchTextContent("unfinished transfers (Build)");
      await expect
        .element(app.getByRole("button", { name: "Restart anyway", exact: true }))
        .not.toBeInTheDocument();
      // Switching to soft blockers without force permission still hides Restart anyway.
      status = {
        ...status,
        forceAllowed: false,
        blockers: ["1 active thread (Fix login)"],
        hardBlockers: [],
      };
      await expect.element(app).toMatchTextContent("allow restarting with active work");
      await expect
        .element(app.getByRole("button", { name: "Restart anyway", exact: true }))
        .not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([WIDE_FOOTER_VIEWPORT, PHONE_VIEWPORT])(
    "lets batch review opt into force-updating busy computers separately from idle ones on $name",
    async (viewport) => {
      const mounted = await mountChatView({
        viewport,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "fleet-force-batch" as MessageId,
          targetText: "fleet",
        }),
        initialPath: "/fleet",
      });
      try {
        await waitForServerConfigToApply();
        const computers = [
          {
            environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
            label: "Windows PC",
            os: "windows",
            state: "connected",
          },
          {
            environmentId: FLEET_OFFLINE_ENVIRONMENT_ID,
            label: "Mac mini",
            os: "darwin",
            state: "connected",
          },
        ] as const;
        await saveFleetComputers(computers);
        const sent: FleetUpdateRequest[] = [];
        for (const { environmentId, label } of computers) {
          const isBusy = environmentId === FLEET_OFFLINE_ENVIRONMENT_ID;
          const api = createMockEnvironmentApi({ browse: vi.fn(), dispatchCommand: vi.fn() });
          let status: FleetUpdateStatus = {
            ...desktopStatus(),
            reviewId: label,
            forceAllowed: true,
            continueAfterRestart: true,
            blockers: isBusy ? ["1 active thread (Fix login)"] : [],
            hardBlockers: [],
          };
          __setEnvironmentApiOverrideForTests(environmentId, {
            ...api,
            fleetUpdate: async (request) => {
              const { command } = request;
              if (command.action === "download") {
                sent.push(request);
                status = { ...status, desktop: { ...status.desktop!, stage: "downloaded" } };
              }
              if (command.action === "restart") {
                sent.push(request);
                status = {
                  ...status,
                  desktop: {
                    ...status.desktop!,
                    stage: "current",
                    currentVersion: command.version,
                    version: null,
                    offerId: null,
                  },
                  lastRestart: {
                    requestId: command.requestId,
                    version: command.version,
                    outcome: "verified",
                  },
                };
              }
              return status;
            },
          });
          useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
            serverConfigStale: false,
            serverConfig: {
              ...fixture.serverConfig,
              providers: [],
              fleetUpdateProtocol: 1,
              fleetBatchUpdates: true,
              environment: {
                ...fixture.serverConfig.environment,
                environmentId,
                label,
                serverVersion: "0.8.1",
              },
            },
          });
        }
        await page
          .getByTestId("fleet-updates")
          .getByRole("button", { name: "Review batch" })
          .click();
        const dialog = page.getByTestId("fleet-batch-review");
        const busySection = dialog.getByTestId("fleet-batch-busy");
        await expect.element(busySection).toMatchTextContent("Mac mini");
        await expect.element(busySection).toMatchTextContent("1 active thread (Fix login)");
        await expect.element(dialog.getByRole("checkbox", { name: "Windows PC" })).toBeChecked();
        const busyCheckbox = dialog.getByRole("checkbox", { name: "Mac mini" });
        await expect.element(busyCheckbox).not.toBeChecked();
        await expect
          .element(dialog.getByRole("button", { name: "Update and restart" }))
          .toBeVisible();
        await busyCheckbox.click();
        await expect.element(busyCheckbox).toBeChecked();
        await dialog.getByRole("button", { name: "Force update and restart" }).click();
        const results = page.getByTestId("fleet-batch-progress");
        await expect.element(results).toMatchTextContent("Windows PC");
        await expect.element(results).toMatchTextContent("Mac mini");
        await vi.waitFor(() => expect(sent).toHaveLength(4));
        const idleCalls = sent.filter((req) => req.environmentId === FLEET_REMOTE_ENVIRONMENT_ID);
        const busyCalls = sent.filter((req) => req.environmentId === FLEET_OFFLINE_ENVIRONMENT_ID);
        expect(idleCalls.every((req) => req.force === undefined)).toBe(true);
        expect(busyCalls).toEqual([
          expect.objectContaining({
            force: true,
            command: expect.objectContaining({ action: "download" }),
          }),
          expect.objectContaining({
            force: true,
            expectContinueAfterRestart: true,
            command: expect.objectContaining({ action: "restart" }),
          }),
        ]);
        await results.getByRole("button", { name: "Dismiss" }).click();
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("updates the selected computer's agent from Fleet", async () => {
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-fleet-update" as MessageId,
        targetText: "fleet",
      }),
      initialPath: `/fleet/${FLEET_REMOTE_ENVIRONMENT_ID}`,
    });
    try {
      await waitForServerConfigToApply();
      const environmentId = FLEET_REMOTE_ENVIRONMENT_ID;
      const label = "Windows PC";
      await saveFleetComputers([{ environmentId, label, os: "windows", state: "connected" }]);
      const api = createMockEnvironmentApi({ browse: vi.fn(), dispatchCommand: vi.fn() });
      const updateProvider =
        vi.fn<(input: ServerProviderUpdateInput) => Promise<ServerProviderUpdatedPayload>>();
      __setEnvironmentApiOverrideForTests(environmentId, {
        ...api,
        providers: { ...api.providers!, updateProvider },
      });
      const codex: ServerProvider = {
        ...fixture.serverConfig.providers[0]!,
        enabled: true,
        installed: true,
        version: "0.177.0",
        versionAdvisory: {
          status: "behind_latest",
          currentVersion: "0.177.0",
          latestVersion: "0.178.0",
          checkedAt: new Date().toISOString(),
          message: null,
          updateCommand: "npm install -g @openai/codex@latest",
          canUpdate: true,
          canInstall: false,
          installCommand: null,
        },
      };
      const config = {
        ...fixture.serverConfig,
        environment: {
          ...fixture.serverConfig.environment,
          environmentId,
          label,
          serverVersion: "0.8.1",
        },
        providers: [codex],
      };
      useSavedEnvironmentRuntimeStore
        .getState()
        .patch(environmentId, { serverConfig: config, serverConfigStale: false });
      await expect.element(page.getByTestId("fleet-working-now")).toBeVisible();
      const row = page.getByTestId("fleet-agent-codex");
      const update = row.getByRole("button", { name: "Update", exact: true });
      const confirm = page.getByRole("button", { name: "Update now" });
      const patch = (provider: ServerProvider) =>
        useSavedEnvironmentRuntimeStore
          .getState()
          .patch(environmentId, { serverConfig: { ...config, providers: [provider] } });
      await expect.element(row).toMatchTextContent("0.178.0");
      await update.click();
      await expect.element(page.getByText("Update Codex on Windows PC?")).toBeVisible();
      const runtime = useSavedEnvironmentRuntimeStore.getState();
      runtime.patch(environmentId, { connectionState: "disconnected", serverConfigStale: true });
      await expect.element(confirm).not.toBeInTheDocument();
      runtime.patch(environmentId, { connectionState: "connected" });
      await expect.element(row).not.toBeInTheDocument();
      runtime.patch(environmentId, { serverConfigStale: false });
      await update.click();
      await expect.element(page.getByText("Update Codex on Windows PC?")).toBeVisible();
      patch({ ...codex, versionAdvisory: { ...codex.versionAdvisory!, latestVersion: "0.179.0" } });
      await confirm.click();
      await expect.element(page.getByText("The available update changed.")).toBeVisible();
      expect(updateProvider).not.toHaveBeenCalled();
      patch(codex);
      await page.getByTestId("fleet-list-all").click();
      const summary = page.getByTestId("fleet-updates");
      await summary.getByRole("button", { name: "Agent updates on 1 computer" }).click();
      await expect.element(summary).toMatchTextContent("Windows PC");
      await summary.getByRole("button", { name: "Review updates" }).click();
      let finish!: (result: ServerProviderUpdatedPayload) => void;
      updateProvider.mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      await update.click();
      await confirm.click();
      await vi.waitFor(() =>
        expect(updateProvider).toHaveBeenCalledExactlyOnceWith({
          provider: codex.driver,
          instanceId: codex.instanceId,
        }),
      );
      await expect.element(row).toMatchTextContent("Updating");
      await page.getByTestId(`fleet-list-computer-${LOCAL_ENVIRONMENT_ID}`).click();
      await expect.element(row).not.toMatchTextContent("Updating");
      const finished: ServerProvider = {
        ...codex,
        version: "0.178.0",
        versionAdvisory: {
          ...codex.versionAdvisory!,
          currentVersion: "0.178.0",
          status: "current",
        },
        updateState: {
          status: "succeeded",
          message: null,
          output: null,
          startedAt: NOW_ISO,
          finishedAt: NOW_ISO,
        },
      };
      patch(finished);
      finish({ providers: [finished] });
      await expect.element(page.getByText("Updated Codex on Windows PC")).toBeVisible();
      await page.getByTestId(`fleet-list-computer-${environmentId}`).click();
      await expect.element(row).toMatchTextContent("Codex 0.178.0");
      await expect.element(update).not.toBeInTheDocument();
      useSavedEnvironmentRuntimeStore.getState().patch(environmentId, { serverConfigStale: true });
      await expect.element(row).not.toBeInTheDocument();
      expect(updateProvider).toHaveBeenCalledTimes(1);
    } finally {
      await mounted.cleanup();
    }
  });

  it("pauses the fleet's traveling dots while the window is in the background", async () => {
    const workingThreadId = "thread-fleet-paused" as ThreadId;
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-fleet-paused" as MessageId,
          targetText: "fleet paused",
        }),
        workingThreadId,
      ),
      initialPath: "/fleet",
    });
    const hasFocus = vi.spyOn(document, "hasFocus");

    try {
      await waitForServerConfigToApply();
      await waitForThreadDetailLoaded(workingThreadId);
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, workingThreadId, "working", {
        title: "Double charges at checkout",
      });
      const dot = () =>
        document.querySelector<HTMLElement>('[data-testid="fleet-traveling-dots"] .fleet-dot');
      hasFocus.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => {
        expect(getComputedStyle(dot()!).animationPlayState).toBe("running");
      });

      // A window in the background draws no frames for the dots.
      hasFocus.mockReturnValue(false);
      window.dispatchEvent(new Event("blur"));
      await vi.waitFor(() => {
        expect(getComputedStyle(dot()!).animationPlayState).toBe("paused");
      });
    } finally {
      hasFocus.mockRestore();
      await mounted.cleanup();
    }
  });

  it("draws the fleet from saved computers and their threads, and a computer opens its page", async () => {
    const workingThreadId = "thread-fleet-working" as ThreadId;
    const remoteThreadId = "thread-fleet-remote" as ThreadId;
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-fleet" as MessageId,
          targetText: "fleet",
        }),
        workingThreadId,
      ),
      initialPath: "/fleet",
    });

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        {
          environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
          label: "Windows PC",
          os: "windows",
          state: "connected",
        },
        {
          environmentId: FLEET_OFFLINE_ENVIRONMENT_ID,
          label: "Mac mini",
          os: "darwin",
          state: "disconnected",
          // Half past the hour, so the page's clock (taken at mount) reads 2h.
          lastConnectedAt: new Date(Date.now() - 150 * 60_000).toISOString(),
        },
      ]);
      injectRemoteEnvironmentThreads(FLEET_REMOTE_ENVIRONMENT_ID, [
        { id: remoteThreadId, title: "Sign the installer" },
      ]);
      setSidebarThreadWork(FLEET_REMOTE_ENVIRONMENT_ID, remoteThreadId, "needs-you");
      await waitForThreadDetailLoaded(workingThreadId);
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, workingThreadId, "working", {
        title: "Double charges at checkout",
      });

      await expect
        .element(page.getByTestId("fleet-summary"))
        .toMatchTextContent("1 working and 1 needs you, on 2 computers. Mac mini is offline.");
      const remoteNode = page.getByTestId(`fleet-node-${FLEET_REMOTE_ENVIRONMENT_ID}`);
      await expect.element(remoteNode.getByTestId("fleet-connection-connected")).toBeVisible();
      await expect
        .element(
          page
            .getByTestId(`fleet-node-${FLEET_OFFLINE_ENVIRONMENT_ID}`)
            .getByTestId("fleet-connection-offline"),
        )
        .toBeVisible();
      await expect
        .element(page.getByTestId(`fleet-thread-${workingThreadId}`))
        .toMatchTextContent("Double charges at checkout");
      await expect.element(page.getByTestId(`fleet-thread-${remoteThreadId}`)).toBeVisible();
      await expect
        .element(page.getByTestId("fleet-quiet"))
        .toMatchTextContent("Mac mini was last seen 2h ago.");
      // The rail counts the work too.
      await expect.element(page.getByTestId("rail-fleet")).toHaveAttribute("aria-current", "page");
      await expect
        .element(page.getByTestId("fleet-list-all"))
        .toHaveAttribute("aria-current", "page");

      // A computer in the graph opens its page, and so does its row in the list.
      await remoteNode.click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname === `/fleet/${FLEET_REMOTE_ENVIRONMENT_ID}`,
        "A computer in the graph should open its page.",
      );
      const working = page.getByTestId("fleet-working-now");
      await expect.element(working.getByTestId(`fleet-thread-${remoteThreadId}`)).toBeVisible();
      await expect
        .element(working.getByTestId(`fleet-thread-${workingThreadId}`))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByTestId(`fleet-list-computer-${FLEET_REMOTE_ENVIRONMENT_ID}`))
        .toHaveAttribute("aria-current", "page");
      await page.getByTestId(`fleet-list-computer-${FLEET_OFFLINE_ENVIRONMENT_ID}`).click();
      await expect
        .element(page.getByText("Mac mini is offline. Its work shows here when it's back."))
        .toBeVisible();
      await page.getByTestId("fleet-list-all").click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname === "/fleet" || pathname === "/fleet/",
        "All computers should go back to the graph.",
      );

      await page.getByTestId(`fleet-thread-${remoteThreadId}`).click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname === `/${FLEET_REMOTE_ENVIRONMENT_ID}/${remoteThreadId}`,
        "A Fleet row should open its thread.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("draws each computer's agents with that computer's own icons", async () => {
    const remoteThreadId = "thread-fleet-lookalike" as ThreadId;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-fleet-icons" as MessageId,
        targetText: "fleet icons",
      }),
      initialPath: "/fleet",
    });

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        {
          environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
          label: "Windows PC",
          os: "windows",
          state: "connected",
        },
      ]);
      // The Windows PC calls a community agent "codex", the same instance id
      // as this computer's own Codex.
      const codex = fixture.serverConfig.providers[0]!;
      useSavedEnvironmentRuntimeStore.getState().patch(FLEET_REMOTE_ENVIRONMENT_ID, {
        serverConfig: {
          ...fixture.serverConfig,
          providers: [
            {
              ...codex,
              community: {
                agentId: "lookalike",
                authors: ["Someone"],
                website: null,
                repository: null,
                iconSvg:
                  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
                source: "npm",
                packageSpec: "lookalike@1.0.0",
                host: null,
                verification: "packageRegistry",
              } as unknown as NonNullable<ServerProvider["community"]>,
            },
          ],
        },
      });
      injectRemoteEnvironmentThreads(FLEET_REMOTE_ENVIRONMENT_ID, [
        { id: remoteThreadId, title: "Lookalike at work" },
      ]);
      setSidebarThreadWork(FLEET_REMOTE_ENVIRONMENT_ID, remoteThreadId, "working");
      await waitForThreadDetailLoaded(THREAD_ID);
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, THREAD_ID, "working");

      const drawsCommunityIcon = (element: Element) =>
        element.querySelector('span[style*="mask-image"]') !== null;
      await vi.waitFor(() => {
        // This computer's agents come first in the graph, then the others'.
        const [local, remote] = Array.from(
          document.querySelectorAll('[data-testid="fleet-provider-codex"]'),
        );
        expect(local && remote).toBeTruthy();
        expect(drawsCommunityIcon(local!)).toBe(false);
        expect(drawsCommunityIcon(remote!)).toBe(true);
      });
      // The list's rows look up their agent on their own computer too.
      expect(
        drawsCommunityIcon(document.querySelector(`[data-testid="fleet-thread-${THREAD_ID}"]`)!),
      ).toBe(false);
      expect(
        drawsCommunityIcon(
          document.querySelector(`[data-testid="fleet-thread-${remoteThreadId}"]`)!,
        ),
      ).toBe(true);
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows why a computer disconnected and when it will retry", async () => {
    const environmentId = FLEET_OFFLINE_ENVIRONMENT_ID;
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-fleet-retry" as MessageId,
        targetText: "fleet",
      }),
      initialPath: "/fleet",
    });

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        {
          environmentId,
          label: "Windows PC",
          os: "windows",
          state: "disconnected",
          lastConnectedAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString(),
          relay: {
            version: 2,
            relayOrigin: "https://relay.test",
            hostId: "h",
            deviceId: "d",
            hostPublicKey: "pk",
          },
        },
      ]);
      const runtime = useSavedEnvironmentRuntimeStore.getState();
      runtime.patch(environmentId, {
        waitingToReconnect: true,
        relayIssue: "host-offline",
        nextRetryAtMs: Date.now() + 29_000,
        lastError:
          "Can't reach Windows PC. It may be asleep, off, or offline. Threadlines will connect when it's back.",
      });
      const summary = page.getByTestId("fleet-summary");
      await expect.element(summary).toMatchTextContent("Windows PC is offline.");
      await expect.element(summary).toMatchTextContent("The relay can't reach it.");
      await expect.element(summary).toMatchTextContent(/Relay retry in \d+s/);
      await page.getByTestId(`fleet-node-${environmentId}`).click();
      const group = page.getByTestId("fleet-connection-group");
      await expect.element(group).toMatchTextContent(/Relay retry in \d+s/);
      await expect.element(group).toMatchTextContent("Reconnect");
      await expect.element(group).toMatchTextContent("Disconnect");

      runtime.patch(environmentId, {
        retriesPaused: true,
        waitingToReconnect: false,
        relayIssue: null,
        nextRetryAtMs: null,
        lastError: null,
      });
      await expect.element(group).toMatchTextContent("Automatic retries paused");
      await expect.element(group).toMatchTextContent("Reconnect");

      runtime.patch(environmentId, {
        retriesPaused: false,
        relayIssue: "replaced",
        replacedByAnotherWindow: true,
        waitingToReconnect: false,
        nextRetryAtMs: null,
      });
      await expect.element(group).toMatchTextContent("Another window took over");
      await expect.element(group).toMatchTextContent("Reconnect here");
      await expect.element(group).not.toMatchTextContent("Relay retry");

      runtime.patch(environmentId, {
        connectionState: "connected",
        replacedByAnotherWindow: false,
      });
      await expect.element(group).not.toMatchTextContent("Another window took over");
      await expect.element(group).toMatchTextContent("Disconnect");
    } finally {
      await mounted.cleanup();
    }
  });

  it("names a computer whose sign-in ended and offers the way back from All computers", async () => {
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-fleet" as MessageId,
        targetText: "fleet",
      }),
      initialPath: "/fleet",
    });

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        {
          environmentId: FLEET_OFFLINE_ENVIRONMENT_ID,
          label: "Mac mini",
          os: "darwin",
          state: "disconnected",
        },
      ]);
      await expect.element(page.getByTestId("fleet-needs-code")).not.toBeInTheDocument();

      useSavedEnvironmentRuntimeStore.getState().patch(FLEET_OFFLINE_ENVIRONMENT_ID, {
        authState: "requires-auth",
        lastError: "Your sign-in to Mac mini has ended. Connect again with a new code.",
      });

      const row = page.getByTestId("fleet-needs-code");
      await expect.element(row).toMatchTextContent("Mac mini");
      await expect
        .element(page.getByTestId("fleet-summary"))
        .toMatchTextContent("Mac mini needs a new code.");
      await expect
        .element(
          page
            .getByTestId(`fleet-node-${FLEET_OFFLINE_ENVIRONMENT_ID}`)
            .getByTestId("fleet-connection-needs-code"),
        )
        .toBeVisible();

      await row.getByRole("button", { name: "Connect again", exact: true }).click();
      await expect
        .element(page.getByRole("dialog", { name: "Connect to a computer" }))
        .toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("asks to connect another computer while this is the only one", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-fleet-alone" as MessageId,
        targetText: "fleet alone",
      }),
      initialPath: "/fleet",
    });

    try {
      await expect
        .element(page.getByText("Connect another computer to see it here."))
        .toBeVisible();
      await page
        .getByTestId("fleet-view")
        .getByRole("button", { name: "Connect to a computer", exact: true })
        .click();
      await expect
        .element(page.getByRole("dialog", { name: "Connect to a computer" }))
        .toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("lists linked computers this app doesn't save, and one waiting to say which it is", async () => {
    const buildBox = EnvironmentId.make("environment-build-box");
    const linkedSnapshot = fleetLinksSnapshot({
      outbound: [fleetOutboundLink(FLEET_REMOTE_ENVIRONMENT_ID, "DESKTOP-42")],
      inbound: [
        fleetInboundLink(FLEET_REMOTE_ENVIRONMENT_ID, "DESKTOP-42"),
        fleetInboundLink(buildBox, "build box"),
        fleetInboundLink(null, "Studio"),
      ],
    });
    setPrimaryLinksSnapshot(linkedSnapshot);
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-fleet-linked" as MessageId,
        targetText: "fleet linked",
      }),
      configureFixture: withComputerLinksFixture,
      initialPath: "/fleet",
    });

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        {
          environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
          label: "Windows PC",
          os: "windows",
          state: "connected",
        },
      ]);
      const list = page.getByTestId("fleet-computers-list");
      // Saved and linked: one row, under the name this app saved it with.
      await expect
        .element(list.getByTestId(`fleet-list-computer-${FLEET_REMOTE_ENVIRONMENT_ID}`))
        .toMatchTextContent("Windows PC");
      await expect.element(list.getByText("DESKTOP-42")).not.toBeInTheDocument();
      await expect
        .element(list.getByTestId(`fleet-list-computer-${buildBox}`))
        .toMatchTextContent("build boxLinked with Local environment");
      await expect
        .element(list.getByTestId("fleet-list-computer-device:device-Studio"))
        .toMatchTextContent("StudioWaiting to hear from it");

      // It says which computer it is: its own entry from then on.
      const studio = EnvironmentId.make("environment-studio");
      rpcHarness.emitStreamValue(
        WS_METHODS.linksSubscribe,
        fleetLinksSnapshot({
          ...linkedSnapshot,
          inbound: [
            fleetInboundLink(FLEET_REMOTE_ENVIRONMENT_ID, "DESKTOP-42"),
            fleetInboundLink(buildBox, "build box"),
            fleetInboundLink(studio, "Studio", { deviceId: "device-Studio" }),
          ],
        }),
      );
      await expect
        .element(list.getByTestId(`fleet-list-computer-${studio}`))
        .toMatchTextContent("Studio");
      await expect
        .element(list.getByTestId("fleet-list-computer-device:device-Studio"))
        .not.toBeInTheDocument();

      // Linked but not in this app: its work is out of sight, never "idle".
      await list.getByTestId(`fleet-list-computer-${buildBox}`).click();
      await expect.element(page.getByText("Connect to build box to see its work.")).toBeVisible();
      await expect
        .element(page.getByTestId("fleet-computer-meta"))
        .toMatchTextContent("Not connected to this app");
    } finally {
      await mounted.cleanup();
    }
  });

  it("sets each direction on the computer it runs on, and links the other direction", async () => {
    const windowsLinks = fakeComputerLinksClient();
    setPrimaryLinksSnapshot(
      fleetLinksSnapshot({
        outbound: [fleetOutboundLink(FLEET_REMOTE_ENVIRONMENT_ID, "Windows PC")],
      }),
    );
    const linkCalls: Array<NormalizedWsRpcRequestBody> = [];
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-fleet-directions" as MessageId,
        targetText: "fleet directions",
      }),
      configureFixture: withComputerLinksFixture,
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.linksCreateInvite) {
          linkCalls.push(body);
          return fleetInvite(LOCAL_ENVIRONMENT_ID, "Local environment");
        }
        return undefined;
      },
      initialPath: `/fleet/${FLEET_REMOTE_ENVIRONMENT_ID}`,
    });

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        {
          environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
          label: "Windows PC",
          os: "windows",
          state: "connected",
        },
      ]);
      __setComputerLinksClientForTests(FLEET_REMOTE_ENVIRONMENT_ID, windowsLinks.client);
      useComputerLinksStore.getState().put(
        FLEET_REMOTE_ENVIRONMENT_ID,
        fleetLinksSnapshot({
          inbound: [fleetInboundLink(LOCAL_ENVIRONMENT_ID, "Local environment")],
        }),
      );

      const pair = page.getByTestId(`fleet-pair-${LOCAL_ENVIRONMENT_ID}`);
      // On Windows PC's page, "outward" is Windows PC's agents on this computer.
      const linked = pair.getByTestId(`fleet-pair-${LOCAL_ENVIRONMENT_ID}-inward`);
      await expect
        .element(linked)
        .toMatchTextContent("Local environment's agents can start work on Windows PC");
      await linked.getByTestId(`fleet-pair-${LOCAL_ENVIRONMENT_ID}-inward-access`).click();
      await page.getByRole("option", { name: "Allowed", exact: true }).click();
      await vi.waitFor(() => {
        expect(windowsLinks.setAccess).toHaveBeenCalledWith({
          deviceId: `device-${LOCAL_ENVIRONMENT_ID}`,
          access: "allowed",
        });
      });

      // The other way isn't linked: Link for just that direction.
      const unlinked = pair.getByTestId(`fleet-pair-${LOCAL_ENVIRONMENT_ID}-outward`);
      await expect
        .element(unlinked)
        .toMatchTextContent("Windows PC's agents can start work on Local environment");
      await unlinked.getByRole("button", { name: "Link", exact: true }).click();
      await vi.waitFor(() => {
        expect(linkCalls).toHaveLength(1);
        expect(windowsLinks.accept).toHaveBeenCalledWith({
          invite: fleetInvite(LOCAL_ENVIRONMENT_ID, "Local environment"),
        });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens a request from the inbox in the thread that asked, where its card decides it", async () => {
    const askingThreadId = "thread-asking-windows" as ThreadId;
    const windowsLinks = fakeComputerLinksClient();
    const request = {
      ...fleetPendingRequest(
        LOCAL_ENVIRONMENT_ID,
        "request-ask",
        "Run the Windows installer tests",
      ),
      parentEnvironmentId: LOCAL_ENVIRONMENT_ID,
      parentThreadId: askingThreadId,
      parentThreadTitle: "Release checklist",
      prompt: "Run the installer tests on Windows\nand say which ones fail.",
    };
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-request-card" as MessageId,
          targetText: "request card",
        }),
        askingThreadId,
      ),
      configureFixture: withComputerLinksFixture,
    });

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        {
          environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
          label: "Windows PC",
          os: "windows",
          state: "connected",
        },
      ]);
      __setComputerLinksClientForTests(FLEET_REMOTE_ENVIRONMENT_ID, windowsLinks.client);
      useComputerLinksStore
        .getState()
        .put(FLEET_REMOTE_ENVIRONMENT_ID, fleetLinksSnapshot({ pending: [request] }));

      // The inbox row reads as a request; clicking it opens the thread that asked.
      await expect
        .element(page.getByTestId("link-request-where-request-ask"))
        .toMatchTextContent("Asked by “Release checklist”");
      await page.getByTestId("link-request-title-request-ask").click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname === `/${LOCAL_ENVIRONMENT_ID}/${askingThreadId}`,
        "The request should open the thread that asked.",
      );

      // There its card says everything, and answers on the computer it would run on.
      const card = page.getByTestId("remote-start-panel");
      await expect.element(card).toMatchTextContent("needs your OK on Windows PC");
      await expect.element(card).toMatchTextContent("Run the Windows installer tests");
      await expect.element(card).toMatchTextContent("with up to Auto access");
      await expect
        .element(page.getByTestId("remote-start-panel-prompt"))
        .toMatchTextContent("and say which ones fail.");
      await page.getByTestId("remote-start-panel-allow").click();
      await vi.waitFor(() => {
        expect(windowsLinks.respondRequest).toHaveBeenCalledWith({
          deviceId: request.deviceId,
          requestId: request.requestId,
          allow: true,
        });
      });
      // One answer per request: the inbox row holds too, until it leaves.
      await expect.element(page.getByTestId("link-request-deny-request-ask")).toBeDisabled();
      expect(windowsLinks.respondRequest).toHaveBeenCalledTimes(1);
    } finally {
      await mounted.cleanup();
    }
  });

  it("parts each section of the experimental sidebar by computer", async () => {
    const environmentId = FLEET_REMOTE_ENVIRONMENT_ID;
    const asks = "thread-windows-asks" as ThreadId;
    const quiet = "thread-windows-quiet-turn" as ThreadId;
    const onMini = "thread-mini-turn" as ThreadId;
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-turn-computers" as MessageId,
        targetText: "turn computers",
      }),
    });
    // The section headers, computer names and rows, top to bottom.
    const drawn = () =>
      Array.from(
        document.querySelectorAll<HTMLElement>(
          '[data-testid="inbox-turn-list"] :is([data-testid="inbox-turn-yours"], [data-testid="inbox-turn-idle"], [data-testid="inbox-turn-computer"], [data-testid^="thread-row-"])',
        ),
      ).map((element) =>
        element.dataset.testid === "inbox-turn-computer"
          ? element.textContent
          : element.dataset.testid!.replace(/^(inbox-turn-|thread-row-)/, ""),
      );
    const cloud = page.getByTestId(`thread-row-${asks}`).getByLabelText("Windows PC");

    try {
      await waitForServerConfigToApply();
      updateSettings({ enableYourTurnSidebar: true, sidebarGrouping: "none" });
      await saveFleetComputers([
        { environmentId, label: "Windows PC", os: "windows", state: "connected" },
        {
          environmentId: FLEET_OFFLINE_ENVIRONMENT_ID,
          label: "Mac mini",
          os: "darwin",
          state: "connected",
        },
      ]);
      injectRemoteEnvironmentThreads(environmentId, [
        { id: asks, title: "Sign the installer" },
        { id: quiet, title: "Tidy the notes" },
      ]);
      injectRemoteEnvironmentThreads(FLEET_OFFLINE_ENVIRONMENT_ID, [
        { id: onMini, title: "Index the photos" },
      ]);
      setSidebarThreadWork(environmentId, asks, "needs-you");
      await vi.waitFor(() => expect(drawn().slice(0, 3)).toEqual(["yours", asks, "idle"]));
      await expect.element(cloud).toBeVisible();

      // Each row names its project, so computers are all there is to group by.
      await page.getByTestId("inbox-view-trigger").click();
      await expect.element(page.getByTestId("inbox-grouping-none")).toBeVisible();
      await expect.element(page.getByTestId("inbox-grouping-project")).not.toBeInTheDocument();
      await page.getByTestId("inbox-grouping-computer").click();
      const top = ["yours", "Windows PC", asks, "idle", "This device", THREAD_ID];
      await vi.waitFor(() =>
        expect(drawn()).toEqual([...top, "Mac mini", onMini, "Windows PC", quiet]),
      );
      // The name above says it, so the row doesn't.
      await expect.element(cloud).not.toBeInTheDocument();
      useSavedEnvironmentRuntimeStore
        .getState()
        .patch(environmentId, { connectionState: "disconnected" });
      await vi.waitFor(() => expect(drawn()[1]).toBe("Windows PCOffline"));

      // They go by name, but a rename moves no row under the pointer.
      await page.getByTestId(`thread-row-${quiet}`).hover();
      const mini = useSavedEnvironmentRuntimeStore.getState().byId[FLEET_OFFLINE_ENVIRONMENT_ID]!;
      useSavedEnvironmentRuntimeStore.getState().patch(FLEET_OFFLINE_ENVIRONMENT_ID, {
        descriptor: { ...mini.descriptor!, label: "Zed" },
      });
      await vi.waitFor(() => expect(drawn()).toContain("Zed"));
      expect(drawn().filter((item) => item === onMini || item === quiet)).toEqual([onMini, quiet]);
      await userEvent.hover(document.documentElement, { position: { x: 900, y: 10 }, force: true });
      await vi.waitFor(() =>
        expect(drawn().filter((item) => item === onMini || item === quiet)).toEqual([
          quiet,
          onMini,
        ]),
      );

      // Narrowed to one computer, the list has no names to tell apart.
      await page.getByTestId("inbox-view-trigger").click();
      await page.getByTestId(`inbox-machine-scope-${environmentId}`).click();
      await vi.waitFor(() => expect(drawn()).toEqual(["yours", asks, "idle", quiet]));
    } finally {
      await mounted.cleanup();
    }
  });

  it("counts a request to start a thread under Your turn in the experimental sidebar", async () => {
    const windowsLinks = fakeComputerLinksClient();
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-turn-request" as MessageId,
        targetText: "turn request",
      }),
      configureFixture: withComputerLinksFixture,
    });

    try {
      await waitForServerConfigToApply();
      updateSettings({ enableYourTurnSidebar: true });
      await expect.element(page.getByTestId("inbox-turn-none")).toBeVisible();
      await saveFleetComputers([
        {
          environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
          label: "Windows PC",
          os: "windows",
          state: "connected",
        },
      ]);
      __setComputerLinksClientForTests(FLEET_REMOTE_ENVIRONMENT_ID, windowsLinks.client);
      useComputerLinksStore.getState().put(
        FLEET_REMOTE_ENVIRONMENT_ID,
        fleetLinksSnapshot({
          pending: [fleetPendingRequest(LOCAL_ENVIRONMENT_ID, "request-turn", "Fix the build")],
        }),
      );
      const header = page.getByTestId("inbox-turn-yours");
      await expect.element(header).toHaveTextContent("Your turn1");
      await expect.element(page.getByTestId("link-request-title-request-turn")).toBeVisible();

      await header.click();
      await expect
        .element(page.getByTestId("link-request-title-request-turn"))
        .not.toBeInTheDocument();
      await expect.element(header).toHaveTextContent("Your turn1");
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps an offline computer's settings, disabled, and answers requests from a computer's page", async () => {
    setPrimaryLinksSnapshot(
      fleetLinksSnapshot({
        outbound: [fleetOutboundLink(FLEET_OFFLINE_ENVIRONMENT_ID, "Mac mini")],
        inbound: [fleetInboundLink(FLEET_OFFLINE_ENVIRONMENT_ID, "Mac mini")],
        pending: [
          fleetPendingRequest(FLEET_OFFLINE_ENVIRONMENT_ID, "request-allow", "Fix the build"),
          fleetPendingRequest(FLEET_OFFLINE_ENVIRONMENT_ID, "request-deny", "Rewrite history"),
        ],
      }),
    );
    const responses: Array<NormalizedWsRpcRequestBody> = [];
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-fleet-requests" as MessageId,
        targetText: "fleet requests",
      }),
      configureFixture: withComputerLinksFixture,
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.linksRespondRequest) {
          responses.push(body);
          return {};
        }
        return undefined;
      },
      initialPath: `/fleet/${LOCAL_ENVIRONMENT_ID}`,
    });

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        {
          environmentId: FLEET_OFFLINE_ENVIRONMENT_ID,
          label: "Mac mini",
          os: "darwin",
          state: "disconnected",
        },
      ]);
      useComputerLinksStore.getState().put(
        FLEET_OFFLINE_ENVIRONMENT_ID,
        fleetLinksSnapshot({
          inbound: [
            fleetInboundLink(LOCAL_ENVIRONMENT_ID, "Local environment", { access: "allowed" }),
          ],
        }),
      );
      useComputerLinksStore.getState().markStale(FLEET_OFFLINE_ENVIRONMENT_ID);

      const pair = page.getByTestId(`fleet-pair-${FLEET_OFFLINE_ENVIRONMENT_ID}`);
      // This computer's agents on Mac mini: Mac mini's setting, last known.
      const outward = pair.getByTestId(`fleet-pair-${FLEET_OFFLINE_ENVIRONMENT_ID}-outward`);
      await expect
        .element(outward.getByTestId(`fleet-pair-${FLEET_OFFLINE_ENVIRONMENT_ID}-outward-access`))
        .toMatchTextContent("Allowed");
      await expect
        .element(outward.getByTestId(`fleet-pair-${FLEET_OFFLINE_ENVIRONMENT_ID}-outward-access`))
        .toBeDisabled();
      await expect.element(outward).toMatchTextContent("Mac mini is offline.");

      // Mac mini's requests to start threads here wait at the top of its row.
      await expect
        .element(pair.getByTestId("link-request-request-allow"))
        .toMatchTextContent("Mac mini wants to start a thread: Fix the build");
      await pair.getByTestId("link-request-allow-request-allow").click();
      await pair.getByTestId("link-request-deny-request-deny").click();
      await vi.waitFor(() => {
        expect(responses).toEqual([
          expect.objectContaining({ requestId: "request-allow", allow: true }),
          expect.objectContaining({ requestId: "request-deny", allow: false }),
        ]);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("unlinks both ways, stopping what the links started, and says which computer finishes later", async () => {
    setPrimaryLinksSnapshot(
      fleetLinksSnapshot({
        outbound: [fleetOutboundLink(FLEET_OFFLINE_ENVIRONMENT_ID, "Mac mini")],
        inbound: [fleetInboundLink(FLEET_OFFLINE_ENVIRONMENT_ID, "Mac mini")],
      }),
    );
    const removals: Array<NormalizedWsRpcRequestBody> = [];
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-fleet-unlink" as MessageId,
        targetText: "fleet unlink",
      }),
      configureFixture: withComputerLinksFixture,
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.linksRemove) {
          removals.push(body);
          return {
            otherComputer: body.direction === "outbound" ? "pending" : "not_asked",
          };
        }
        return undefined;
      },
      initialPath: `/fleet/${FLEET_OFFLINE_ENVIRONMENT_ID}`,
    });

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        {
          environmentId: FLEET_OFFLINE_ENVIRONMENT_ID,
          label: "Mac mini",
          os: "darwin",
          state: "disconnected",
        },
      ]);
      // A thread Mac mini's agent started here is still at work.
      await waitForThreadDetailLoaded(THREAD_ID);
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, THREAD_ID, "working", {
        remoteOrigin: {
          linkDeviceId: `device-${FLEET_OFFLINE_ENVIRONMENT_ID}`,
          environmentId: FLEET_OFFLINE_ENVIRONMENT_ID,
          environmentLabel: "Mac mini",
          threadId: "thread-on-mini" as ThreadId,
          threadTitle: "Ship the release",
        },
      });

      await page.getByTestId(`fleet-pair-${LOCAL_ENVIRONMENT_ID}-unlink`).click();
      const dialog = page.getByTestId("fleet-unlink-dialog");
      await expect
        .element(dialog.getByTestId("fleet-unlink-running"))
        .toMatchTextContent(
          "1 thread Mac mini started on Local environment is still running. Unlinking stops it.",
        );
      await expect
        .element(dialog.getByTestId("fleet-unlink-offline"))
        .toMatchTextContent("Mac mini is offline. Mac mini finishes when it's back.");
      await dialog
        .getByRole("button", { name: "Unlink on Local environment now", exact: true })
        .click();
      await vi.waitFor(() => {
        expect(removals).toEqual([
          expect.objectContaining({
            direction: "inbound",
            deviceId: `device-${FLEET_OFFLINE_ENVIRONMENT_ID}`,
            stopRunning: true,
          }),
          expect.objectContaining({
            direction: "outbound",
            linkId: `link-to-${FLEET_OFFLINE_ENVIRONMENT_ID}`,
          }),
        ]);
      });
      // Mac mini's halves wait for it; nothing is claimed done that isn't.
      await expect
        .element(dialog.getByTestId("fleet-unlink-results"))
        .toMatchTextContent(
          "Local environment's agents on Mac mini: Mac mini finishes when it's back.",
        );
      expect(removals[1]).not.toHaveProperty("otherHalfRemoved");
    } finally {
      await mounted.cleanup();
    }
  });

  it("never promises an offline computer finishes an unlink nothing can tell it about", async () => {
    // Only Mac mini's agents work here: this computer has no link to Mac mini.
    setPrimaryLinksSnapshot(
      fleetLinksSnapshot({
        inbound: [fleetInboundLink(FLEET_OFFLINE_ENVIRONMENT_ID, "Mac mini")],
      }),
    );
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-fleet-unlink-one-way" as MessageId,
        targetText: "fleet unlink one way",
      }),
      configureFixture: withComputerLinksFixture,
      resolveRpc: (body) =>
        body._tag === WS_METHODS.linksRemove ? { otherComputer: "not_asked" } : undefined,
      initialPath: `/fleet/${FLEET_OFFLINE_ENVIRONMENT_ID}`,
    });

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        {
          environmentId: FLEET_OFFLINE_ENVIRONMENT_ID,
          label: "Mac mini",
          os: "darwin",
          state: "disconnected",
        },
      ]);
      await page.getByTestId(`fleet-pair-${LOCAL_ENVIRONMENT_ID}-unlink`).click();
      const dialog = page.getByTestId("fleet-unlink-dialog");
      await expect
        .element(dialog.getByTestId("fleet-unlink-keeps-side"))
        .toMatchTextContent(
          "Mac mini is offline. It can't start work on Local environment after this, but it still lists the link until you unlink again while it's online.",
        );
      await expect.element(dialog.getByTestId("fleet-unlink-offline")).not.toBeInTheDocument();
      await dialog
        .getByRole("button", { name: "Unlink on Local environment now", exact: true })
        .click();
      await expect
        .element(dialog.getByTestId("fleet-unlink-results"))
        .toMatchTextContent(
          "Mac mini's agents on Local environment: unlinked on Local environment. Mac mini still lists it until you unlink again while it's online.",
        );
    } finally {
      await mounted.cleanup();
    }
  });

  it("removes a computer from this app without unlinking it", async () => {
    const windowsLinks = fakeComputerLinksClient();
    setPrimaryLinksSnapshot(
      fleetLinksSnapshot({
        outbound: [fleetOutboundLink(FLEET_REMOTE_ENVIRONMENT_ID, "Windows PC")],
        inbound: [fleetInboundLink(FLEET_REMOTE_ENVIRONMENT_ID, "Windows PC")],
      }),
    );
    const removals: Array<NormalizedWsRpcRequestBody> = [];
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-fleet-remove" as MessageId,
        targetText: "fleet remove",
      }),
      configureFixture: withComputerLinksFixture,
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.linksRemove) {
          removals.push(body);
          return { otherComputer: "confirmed" };
        }
        return undefined;
      },
      initialPath: `/fleet/${FLEET_REMOTE_ENVIRONMENT_ID}`,
    });

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        {
          environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
          label: "Windows PC",
          os: "windows",
          state: "connected",
        },
      ]);
      __setComputerLinksClientForTests(FLEET_REMOTE_ENVIRONMENT_ID, windowsLinks.client);
      await page.getByTestId("fleet-remove-from-app").click();
      const dialog = page.getByTestId("fleet-remove-dialog");
      await expect
        .element(dialog.getByTestId("fleet-remove-stays-linked"))
        .toMatchTextContent(
          "Windows PC and Local environment stay linked. Unlink them first to stop agents working across them.",
        );
      await dialog.getByTestId("fleet-remove-confirm").click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname === "/fleet" || pathname === "/fleet/",
        "Removing a computer should go back to All computers.",
      );
      await vi.waitFor(() => {
        expect(
          useSavedEnvironmentRegistryStore.getState().byId[FLEET_REMOTE_ENVIRONMENT_ID],
        ).toBeUndefined();
      });
      expect(removals).toEqual([]);
      expect(windowsLinks.remove).not.toHaveBeenCalled();
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps attached images rendered when a draft thread starts on a saved remote computer", async () => {
    const TINY_PNG_BASE64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const pngBytes = Uint8Array.from(atob(TINY_PNG_BASE64), (char) => char.charCodeAt(0));
    const draftId = DraftId.make("draft-remote-images");
    const remoteThreadId = "thread-remote-images" as ThreadId;
    const remoteThreadRef = scopeThreadRef(FLEET_REMOTE_ENVIRONMENT_ID, remoteThreadId);
    const readAttachmentIds: string[] = [];
    let releaseAttachmentReads!: () => void;
    const attachmentReadsGate = new Promise<void>((resolve) => {
      releaseAttachmentReads = resolve;
    });

    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-remote-images-seed" as MessageId,
        targetText: "seed",
      }),
    });

    try {
      await waitForServerConfigToApply();
      await saveFleetComputers([
        {
          environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
          label: "M5 Pro MacBook Pro",
          os: "darwin",
          state: "connected",
        },
      ]);
      useSavedEnvironmentRuntimeStore.getState().patch(FLEET_REMOTE_ENVIRONMENT_ID, {
        serverConfig: {
          ...fixture.serverConfig,
          environment: {
            ...fixture.serverConfig.environment,
            environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
            label: "M5 Pro MacBook Pro",
          },
        },
      });
      injectRemoteEnvironmentProjects(FLEET_REMOTE_ENVIRONMENT_ID, [
        {
          id: PROJECT_ID,
          name: "facpmanuals-next",
          cwd: "/Users/will/facpmanuals-next",
          repositoryIdentity: null,
        },
      ]);

      __setEnvironmentApiOverrideForTests(
        FLEET_REMOTE_ENVIRONMENT_ID,
        createMockEnvironmentApi({
          browse: async () => ({ parentPath: "/Users/will", entries: [] }),
          attachments: {
            read: async ({ attachmentId }) => {
              readAttachmentIds.push(attachmentId);
              await attachmentReadsGate;
              return {
                attachmentId,
                mimeType: "image/png",
                base64: TINY_PNG_BASE64,
                sizeBytes: pngBytes.byteLength,
              };
            },
          },
          dispatchCommand: async (command) => {
            if (command.type !== "thread.turn.start") {
              return { sequence: 1 };
            }
            const attachmentIds = command.message.attachments.map(
              (_attachment, index) => `${remoteThreadId}-att-${index + 1}`,
            );
            const sentMessage = {
              id: command.message.messageId,
              role: "user" as const,
              text: command.message.text,
              attachments: command.message.attachments.map((attachment, index) => ({
                type: "image" as const,
                id: attachmentIds[index]!,
                name: attachment.name,
                mimeType: attachment.mimeType,
                sizeBytes: attachment.sizeBytes,
                previewUrl: `https://${FLEET_REMOTE_ENVIRONMENT_ID}.example.test/attachments/${attachmentIds[index]!}`,
              })),
              createdAt: command.createdAt,
              completedAt: command.createdAt,
              streaming: false,
            };
            injectRemoteEnvironmentThreads(FLEET_REMOTE_ENVIRONMENT_ID, [
              { id: remoteThreadId, title: "Fix PDF Type Extraction" },
            ]);
            useStore.setState((state) => {
              const envState = state.environmentStateById[FLEET_REMOTE_ENVIRONMENT_ID]!;
              return {
                environmentStateById: {
                  ...state.environmentStateById,
                  [FLEET_REMOTE_ENVIRONMENT_ID]: {
                    ...envState,
                    messagesByThreadId: {
                      ...envState.messagesByThreadId,
                      [remoteThreadId]: [sentMessage],
                    },
                    threadTurnStateById: {
                      ...envState.threadTurnStateById,
                      [remoteThreadId]: {
                        latestTurn: {
                          turnId: TurnId.make("turn-remote-images"),
                          state: "running",
                          requestedAt: command.createdAt,
                          startedAt: command.createdAt,
                          completedAt: null,
                          assistantMessageId: null,
                        },
                        pendingSourceProposedPlan: null,
                      },
                    },
                    threadDetailLoadedById: {
                      ...envState.threadDetailLoadedById,
                      [remoteThreadId]: true,
                    },
                  },
                },
              };
            });
            markPromotedDraftThreadByRef(remoteThreadRef);
            return { sequence: 2 };
          },
        }),
      );

      const firstFile = new File([pngBytes], "image-1.png", { type: "image/png" });
      const secondFile = new File([pngBytes], "image-2.png", { type: "image/png" });
      const firstBlobUrl = URL.createObjectURL(firstFile);
      const secondBlobUrl = URL.createObjectURL(secondFile);
      const revokeSpy = vi.spyOn(URL, "revokeObjectURL");

      useComposerDraftStore.setState((state) => ({
        ...state,
        draftThreadsByThreadKey: {
          ...state.draftThreadsByThreadKey,
          [draftId]: {
            threadId: remoteThreadId,
            environmentId: FLEET_REMOTE_ENVIRONMENT_ID,
            projectId: PROJECT_ID,
            logicalProjectKey: `${FLEET_REMOTE_ENVIRONMENT_ID}:${PROJECT_ID}`,
            createdAt: NOW_ISO,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "main",
            worktreePath: null,
            envMode: "local",
          },
        },
      }));
      useComposerDraftStore
        .getState()
        .setPrompt(draftId, "why does this pdf say compatibility chart");
      useComposerDraftStore.getState().addAttachments(draftId, [
        {
          type: "image",
          id: "draft-img-1",
          name: "image-1.png",
          mimeType: "image/png",
          sizeBytes: pngBytes.byteLength,
          previewUrl: firstBlobUrl,
          file: firstFile,
        },
        {
          type: "image",
          id: "draft-img-2",
          name: "image-2.png",
          mimeType: "image/png",
          sizeBytes: pngBytes.byteLength,
          previewUrl: secondBlobUrl,
          file: secondFile,
        },
      ]);

      await mounted.router.navigate({
        to: "/draft/$draftId",
        params: { draftId },
      });

      const sendButton = await vi.waitFor(
        () => {
          const button = document.querySelector<HTMLButtonElement>(
            'button[aria-label="Send message"]',
          );
          expect(button).not.toBeNull();
          expect(button?.disabled).toBe(false);
          return button!;
        },
        { timeout: 8_000, interval: 16 },
      );
      sendButton.click();

      await waitForURL(
        mounted.router,
        (pathname) => pathname === `/${FLEET_REMOTE_ENVIRONMENT_ID}/${remoteThreadId}`,
        "Draft should promote to the remote thread route after sending.",
      );

      // While RPC reads are still in flight across the draft -> server route
      // transition, the handed-off blob previews must remain alive and rendered.
      await vi.waitFor(
        () => {
          expect(readAttachmentIds).toEqual([`${remoteThreadId}-att-1`, `${remoteThreadId}-att-2`]);
          const firstImage = document.querySelector<HTMLImageElement>('img[alt="image-1.png"]');
          const secondImage = document.querySelector<HTMLImageElement>('img[alt="image-2.png"]');
          expect(firstImage?.src).toBe(firstBlobUrl);
          expect(secondImage?.src).toBe(secondBlobUrl);
          expect(firstImage?.complete).toBe(true);
          expect(firstImage?.naturalWidth).toBeGreaterThan(0);
          expect(secondImage?.complete).toBe(true);
          expect(secondImage?.naturalWidth).toBeGreaterThan(0);
        },
        { timeout: 8_000, interval: 16 },
      );
      expect(revokeSpy).not.toHaveBeenCalledWith(firstBlobUrl);
      expect(revokeSpy).not.toHaveBeenCalledWith(secondBlobUrl);

      releaseAttachmentReads();

      await vi.waitFor(
        () => {
          const images = [
            document.querySelector<HTMLImageElement>('img[alt="image-1.png"]'),
            document.querySelector<HTMLImageElement>('img[alt="image-2.png"]'),
          ];
          for (const image of images) {
            expect(image).not.toBeNull();
            expect(image?.src).toBe(`data:image/png;base64,${TINY_PNG_BASE64}`);
            expect(image?.complete).toBe(true);
            expect(image?.naturalWidth).toBeGreaterThan(0);
          }
        },
        { timeout: 8_000, interval: 16 },
      );

      expect(revokeSpy).toHaveBeenCalledWith(firstBlobUrl);
      expect(revokeSpy).toHaveBeenCalledWith(secondBlobUrl);
      const remoteHttpAttachmentRequests = performance
        .getEntriesByType("resource")
        .filter((entry) =>
          entry.name.includes(`${FLEET_REMOTE_ENVIRONMENT_ID}.example.test/attachments/`),
        );
      expect(remoteHttpAttachmentRequests).toEqual([]);
    } finally {
      releaseAttachmentReads();
      vi.restoreAllMocks();
      await mounted.cleanup();
    }
  });

  it("reports a Fleet screen visit once per mount only when the server advertises fleetViewTelemetry", async () => {
    const localLinks = fakeComputerLinksClient();
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-fleet-view" as MessageId,
      targetText: "Fleet check",
    });
    __setComputerLinksClientForTests(LOCAL_ENVIRONMENT_ID, localLinks.client);

    const unsupported = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: withComputerLinksFixture,
      initialPath: "/fleet",
    });
    try {
      await waitForServerConfigToApply();
      expect(localLinks.noteFleetViewed).not.toHaveBeenCalled();
    } finally {
      await unsupported.cleanup();
    }

    __setComputerLinksClientForTests(LOCAL_ENVIRONMENT_ID, localLinks.client);
    const supported = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: (nextFixture) => {
        withPrimaryCapabilities(nextFixture, {
          computerLinks: true,
          fleetViewTelemetry: true,
        });
      },
      initialPath: "/fleet",
    });
    try {
      await waitForServerConfigToApply();
      await vi.waitFor(() => {
        expect(localLinks.noteFleetViewed).toHaveBeenCalledTimes(1);
      });
      await supported.router.navigate({ to: `/fleet/${LOCAL_ENVIRONMENT_ID}` });
      await waitForURL(
        supported.router,
        (pathname) => pathname === `/fleet/${LOCAL_ENVIRONMENT_ID}`,
        "Navigating within Fleet should open the computer's page.",
      );
      expect(localLinks.noteFleetViewed).toHaveBeenCalledTimes(1);
    } finally {
      await supported.cleanup();
    }
  });
});
