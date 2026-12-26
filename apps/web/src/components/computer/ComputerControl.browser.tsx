import "../../index.css";

import {
  type ComputerApprovalRequest,
  type ComputerControlStatus,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentApi,
  EnvironmentId,
  type LocalApi,
  type ServerConfig,
  type ServerSettingsPatch,
  ThreadId,
} from "@threadlines/contracts";
import { applyServerSettingsPatch } from "@threadlines/shared/serverSettings";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { writePrimaryEnvironmentDescriptor } from "../../environments/primary/context";
import { useSavedEnvironmentRuntimeStore } from "../../environments/runtime";
import { useStore } from "../../store";
import { resetTestPage } from "../../lib/testPage.browser-harness";
import { __resetLocalApiForTests } from "../../localApi";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../../rpc/atomRegistry";
import {
  applySettingsUpdated,
  getServerConfig,
  resetServerStateForTests,
  setServerConfigSnapshot,
} from "../../rpc/serverState";
import { SettingsAvailabilityProvider } from "../settings/settingsPlaceAvailability";
import { ComputerSettingsPanel } from "../settings/ComputerSettings";
import { ToastProvider } from "../ui/toast";
import { ComputerApprovalCard } from "./ComputerApprovalCard";
import { ComputerLiveControlRows } from "./ComputerLiveControlRows";
import { resetComputerStateForTests, selectThreadComputerControl } from "./computerState";

const MAC = EnvironmentId.make("environment-computer-control");
const THREAD = ThreadId.make("thread-computer-control");

const BASE_STATUS: ComputerControlStatus = {
  desktopBridgeAvailable: true,
  enableComputerUse: true,
  enableChromeControl: true,
  accessibility: "not_granted",
  screenRecording: "relaunch_required",
  chromeBrowsers: [
    { id: "chrome", label: "Google Chrome", status: "toggle_off" },
    { id: "brave", label: "Brave", status: "ready", port: 9222 },
    { id: "edge", label: "Microsoft Edge", status: "not_installed" },
  ],
  activeGrants: [],
  pendingApprovals: [],
  trustedClient: true,
};

const computerApi = {
  getState: vi.fn(async () => status),
  respondApproval: vi.fn(async (input: { requestId: string; decision: string }) => input),
  refreshApprovalTabs: vi.fn(async (input: { requestId: string; allowReconnect?: boolean }) => ({
    requestId: input.requestId,
    tabs: [],
  })),
  pauseGrant: vi.fn(async (input: { grantId: string; paused: boolean }) => input),
  stopGrant: vi.fn(async () => ({ revoked: true })),
  stopAll: vi.fn(async () => ({ revokedCount: 2 })),
  disconnectChrome: vi.fn(async () => ({ disconnectedCount: 1, connectedChromeBrowsers: [] })),
  updateAppList: vi.fn(
    async (input: {
      list: "always_allowed" | "blocked";
      operation: "add" | "remove";
      bundleId: string;
    }): Promise<{ computerAlwaysAllowedApps: string[]; computerBlockedApps: string[] }> => ({
      computerAlwaysAllowedApps:
        input.list === "always_allowed" && input.operation === "remove" ? [] : [],
      computerBlockedApps:
        input.list === "blocked" && input.operation === "add" ? [input.bundleId] : [],
    }),
  ),
};
const updateServerSettings = vi.fn(async (patch: ServerSettingsPatch) =>
  applyServerSettingsPatch(getServerConfig()?.settings ?? DEFAULT_SERVER_SETTINGS, patch),
);

let status: ComputerControlStatus = BASE_STATUS;

function serverConfig(settings: Partial<typeof DEFAULT_SERVER_SETTINGS>): ServerConfig {
  return {
    environment: {
      environmentId: MAC,
      label: "Mac",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true, computerControl: true },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie", "bearer-session-token"],
      sessionCookieName: "threadlines_session",
    },
    cwd: "/repo",
    keybindingsConfigPath: "/repo/.threadlines/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/repo/.threadlines/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
  } as ServerConfig;
}

async function mountInRouter(children: ReactNode) {
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={new QueryClient()}>
        <AppAtomRegistryProvider>
          <ToastProvider>{children}</ToastProvider>
        </AppAtomRegistryProvider>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const screen = await render(<RouterProvider router={router} />);
  // The router draws its first route a moment after render returns.
  await new Promise((resolve) => setTimeout(resolve, 50));
  return screen;
}

describe("Computer & Chrome", () => {
  beforeEach(async () => {
    resetServerStateForTests();
    resetAppAtomRegistryForTests();
    resetComputerStateForTests();
    status = BASE_STATUS;
    for (const fn of Object.values(computerApi)) fn.mockClear();
    updateServerSettings.mockClear();
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: { updateSettings: updateServerSettings },
    } as unknown as LocalApi;
    await __resetLocalApiForTests();
    writePrimaryEnvironmentDescriptor({
      environmentId: MAC,
      label: "Mac",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true, computerControl: true },
    });
    __setEnvironmentApiOverrideForTests(MAC, {
      dictation: { subscribeStatus: () => () => undefined },
      computer: {
        ...computerApi,
        subscribeState: (listener: (next: ComputerControlStatus) => void) => {
          listener(status);
          return () => undefined;
        },
      },
    } as unknown as EnvironmentApi);
  });

  afterEach(async () => {
    useStore.setState({ activeEnvironmentId: null });
    useSavedEnvironmentRuntimeStore.getState().reset();
    __resetEnvironmentApiOverridesForTests();
    resetComputerStateForTests();
    writePrimaryEnvironmentDescriptor(null);
    Reflect.deleteProperty(window, "nativeApi");
    await __resetLocalApiForTests();
    resetServerStateForTests();
    await resetTestPage();
  });

  describe("Settings page", () => {
    const allowedApps = [
      {
        bundleId: "win:exe:" + "1".repeat(64),
        appName: "Editor",
        publisher: "Example Inc.",
        access: "foreground",
      },
      {
        bundleId: "win:package:Example!Viewer",
        appName: "Viewer",
        publisher: "Viewer Inc.",
        access: "snapshot",
      },
      {
        bundleId: "win:package:Example!Mail",
        appName: "Mail",
        publisher: "Mail Inc.",
        access: "interact",
      },
    ] as const;
    it("changes only the linked Windows settings on full", async () => {
      const remote = EnvironmentId.make("office-pc");
      const config = serverConfig({
        enableWindowsAppInspection: true,
        windowsAllowedApps: allowedApps,
      });
      const descriptor = {
        ...config.environment,
        environmentId: remote,
        label: "Office PC",
        platform: { os: "windows", arch: "x64" } as const,
        capabilities: {
          ...config.environment.capabilities,
          windowsAppInspection: true,
          windowsAppInteraction: true,
          windowsAppLaunch: true,
          windowsForegroundControl: true,
        },
      };
      setServerConfigSnapshot(serverConfig({}));
      useStore.setState({ activeEnvironmentId: remote });
      useSavedEnvironmentRuntimeStore.getState().patch(remote, {
        connectionState: "connected",
        descriptor,
        serverConfig: { ...config, environment: descriptor },
        serverConfigStale: false,
      });
      let saved = config.settings;
      const update = vi.fn(
        async (patch: ServerSettingsPatch) => (saved = applyServerSettingsPatch(saved, patch)),
      );
      const getState = vi.fn(async () => ({
        ...BASE_STATUS,
        windowsHelperReady: true,
        windowsInteractionReady: true,
        windowsLaunchReady: true,
        windowsForegroundReady: true,
      }));
      __setEnvironmentApiOverrideForTests(remote, {
        settings: { update },
        computer: { ...computerApi, getState, subscribeState: () => () => undefined },
      } as unknown as EnvironmentApi);
      const screen = await mountInRouter(
        <SettingsAvailabilityProvider
          surface="full"
          host={{ searchActive: false, searchSession: 0 }}
        >
          <ComputerSettingsPanel />
        </SettingsAvailabilityProvider>,
      );
      await expect.element(page.getByText(/Changing settings on/)).toBeVisible();
      await expect.element(page.getByText("Office PC")).toBeVisible();
      // A new approval on the PC has not reached the linked client yet.
      saved = {
        ...saved,
        windowsAllowedApps: [
          ...allowedApps,
          { ...allowedApps[0], bundleId: "win:package:Example!Draw", appName: "Draw" },
        ],
      };
      await page.getByRole("button", { name: "Remove Editor" }).click();
      await expect.element(page.getByRole("button", { name: "Remove Draw" })).toBeVisible();
      await vi.waitFor(() =>
        expect(update).toHaveBeenCalledWith({ removeWindowsAllowedApp: allowedApps[0].bundleId }),
      );
      await expect
        .element(page.getByRole("button", { name: "Remove Editor" }))
        .not.toBeInTheDocument();
      const launch = page.getByRole("switch", { name: "Launch Windows apps" });
      await launch.click();
      await expect.element(launch).toBeChecked();
      expect(update).toHaveBeenCalledWith({ enableWindowsAppLaunch: true });
      expect(getServerConfig()?.settings.enableWindowsAppLaunch).not.toBe(true);
      const toggle = page.getByRole("switch", { name: "Interact with Windows apps" });
      await expect.element(toggle).toBeEnabled();
      await toggle.click();
      await expect.element(toggle).toBeChecked();
      expect(update).toHaveBeenCalledWith({ enableWindowsAppInteraction: true });
      const foreground = page.getByRole("switch", {
        name: "Use mouse and keyboard in Windows apps",
      });
      await expect.element(foreground).toBeEnabled();
      await foreground.click();
      await expect.element(foreground).toBeChecked();
      expect(update).toHaveBeenLastCalledWith({ enableWindowsForegroundControl: true });
      expect(getServerConfig()?.settings.enableWindowsForegroundControl).not.toBe(true);
      await toggle.click();
      await expect.element(foreground).not.toBeChecked();
      expect(update).toHaveBeenLastCalledWith({
        enableWindowsAppInteraction: false,
        enableWindowsForegroundControl: false,
      });
      expect(updateServerSettings).not.toHaveBeenCalled();
      expect(computerApi.getState).not.toHaveBeenCalled();
      expect(getServerConfig()?.settings.enableWindowsAppInteraction).not.toBe(true);
      await screen.unmount();
    });

    it("tells a browser tab on the Mac it can't change anything, and disables the controls", async () => {
      status = { ...BASE_STATUS, trustedClient: false };
      setServerConfigSnapshot(serverConfig({ enableComputerUse: true, enableChromeControl: true }));
      const screen = await mountInRouter(<ComputerSettingsPanel />);

      await vi.waitFor(
        () =>
          expect(page.getByTestId("computer-settings-untrusted").element().textContent).toMatch(
            /^You can't change these from a browser tab\./,
          ),
        { timeout: 5_000 },
      );
      await expect.element(page.getByRole("combobox", { name: "App approvals" })).toBeDisabled();
      await expect.element(page.getByRole("combobox", { name: "Chrome approvals" })).toBeDisabled();
      await expect.element(page.getByRole("switch", { name: "Control Mac apps" })).toBeDisabled();
      await expect
        .element(page.getByRole("switch", { name: "Control real Chrome" }))
        .toBeDisabled();
      await expect
        .element(page.getByRole("textbox", { name: "Bundle ID to block" }))
        .toBeDisabled();
      await screen.unmount();
    });

    it("refreshes permissions and Chrome readiness automatically when the window regains focus", async () => {
      status = {
        ...BASE_STATUS,
        accessibility: "not_granted",
        screenRecording: "not_granted",
        chromeBrowsers: [{ id: "chrome", label: "Google Chrome", status: "toggle_off" }],
      };
      setServerConfigSnapshot(serverConfig({ enableComputerUse: true, enableChromeControl: true }));
      const screen = await mountInRouter(<ComputerSettingsPanel />);

      await expect
        .element(page.getByText("Accessibility", { exact: true }), { timeout: 5_000 })
        .toBeVisible();
      expect(
        document
          .querySelector('[data-computer-permission="accessibility"]')
          ?.getAttribute("data-status"),
      ).toBe("not_granted");
      expect(
        document.querySelector('[data-chrome-browser="chrome"]')?.getAttribute("data-status"),
      ).toBe("toggle_off");

      // Simulate granting permissions in System Settings and turning on remote debugging in Chrome,
      // then returning focus to Threadlines without switching tabs or clicking Check again.
      status = {
        ...BASE_STATUS,
        accessibility: "ready",
        screenRecording: "ready",
        chromeBrowsers: [{ id: "chrome", label: "Google Chrome", status: "ready", port: 9222 }],
      };
      window.dispatchEvent(new Event("focus"));

      await vi.waitFor(() => {
        expect(
          document
            .querySelector('[data-computer-permission="accessibility"]')
            ?.getAttribute("data-status"),
        ).toBe("ready");
        expect(
          document.querySelector('[data-chrome-browser="chrome"]')?.getAttribute("data-status"),
        ).toBe("ready");
      });
      const chromeRow = document.querySelector('[data-chrome-browser="chrome"]');
      expect(chromeRow?.textContent).toContain("without naming Threadlines");
      await screen.unmount();
    });
  });

  describe("settings writes", () => {
    it("puts a switch back when the computer refuses the change", async () => {
      setServerConfigSnapshot(serverConfig({ enableComputerUse: true, enableChromeControl: true }));
      updateServerSettings.mockRejectedValueOnce(
        new Error("Settings can only change from the app."),
      );
      const screen = await mountInRouter(<ComputerSettingsPanel />);
      const toggle = page.getByRole("switch", { name: "Control Mac apps" });
      await expect.element(toggle, { timeout: 5_000 }).toBeEnabled();
      await toggle.click();
      await expect.element(page.getByText("Settings can only change from the app.")).toBeVisible();
      await expect.element(toggle).toHaveAttribute("aria-checked", "true");
      await screen.unmount();
    });

    it("keeps the controls off until the computer says this client may change them", async () => {
      setServerConfigSnapshot(serverConfig({ enableComputerUse: true }));
      __setEnvironmentApiOverrideForTests(MAC, {
        computer: {
          ...computerApi,
          subscribeState: () => () => undefined,
          getState: () => new Promise(() => undefined),
        },
      } as unknown as EnvironmentApi);
      const screen = await mountInRouter(<ComputerSettingsPanel />);
      await expect
        .element(page.getByRole("switch", { name: "Control Mac apps" }), { timeout: 5_000 })
        .toBeDisabled();
      expect(document.querySelector('[data-testid="computer-settings-untrusted"]')).toBeNull();
      await screen.unmount();
    });

    it("does not roll back a newer streamed list change when a delayed RPC resolves, and puts row errors on the row", async () => {
      let resolveDelayed!: (value: {
        computerAlwaysAllowedApps: string[];
        computerBlockedApps: string[];
      }) => void;
      computerApi.updateAppList.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveDelayed = resolve;
          }),
      );
      setServerConfigSnapshot(
        serverConfig({
          enableComputerUse: true,
          computerAlwaysAllowedApps: ["com.figma.Desktop"],
          computerBlockedApps: ["com.example.Mail"],
        }),
      );
      const screen = await mountInRouter(<ComputerSettingsPanel />);

      const removeFigma = page.getByRole("button", { name: "Remove com.figma.Desktop" });
      await expect.element(removeFigma, { timeout: 5_000 }).toBeEnabled();
      await removeFigma.click();

      // Simulate a newer phone mutation arriving over the settings stream before the RPC returns.
      applySettingsUpdated({
        ...DEFAULT_SERVER_SETTINGS,
        enableComputerUse: true,
        computerAlwaysAllowedApps: [],
        computerBlockedApps: ["com.example.Mail", "com.example.PhoneBlocked"],
      });
      await expect.element(page.getByText("com.example.PhoneBlocked")).toBeVisible();

      // Now resolve the delayed RPC with the older pre-phone list: must NOT clobber PhoneBlocked.
      resolveDelayed({
        computerAlwaysAllowedApps: [],
        computerBlockedApps: ["com.example.Mail"],
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      await expect.element(page.getByText("com.example.PhoneBlocked")).toBeVisible();

      // A failed removal shows directly on that specific bundle row, even if a draft validation error is showing.
      await page.getByRole("textbox", { name: "Bundle ID to block" }).fill("bad");
      await page.getByRole("button", { name: "Block", exact: true }).click();
      await expect
        .element(page.getByText("Enter a bundle ID, like com.example.App."))
        .toBeVisible();

      computerApi.updateAppList.mockRejectedValueOnce(new Error("Could not remove blocked app."));
      await page.getByRole("button", { name: "Remove com.example.Mail" }).click();
      await vi.waitFor(() => {
        const mailRow = document.querySelector('[data-bundle-id="com.example.Mail"]');
        expect(mailRow?.textContent).toContain("Could not remove blocked app.");
      });
      await screen.unmount();
    });
  });

  describe("approval cards", () => {
    const foregroundRequest = {
      kind: "app",
      requestId: "foreground",
      threadId: THREAD,
      participantId: null,
      agentLabel: "Claude",
      bundleId: "win:exe:hash",
      appName: "Notes",
      isBrowser: false,
      allowWholeWindowBrowser: false,
      createdAt: "2026-01-01",
      windows: {
        operation: "snapshot",
        includesInteraction: true,
        includesForeground: true,
        canAlwaysAllow: true,
        computer: "Office PC",
        publisher: "Example Inc.",
        pid: 123,
        candidates: [{ windowId: 7, title: "Draft " + "a".repeat(64) }],
        actionSummary: "Filling a field",
        overwriteWarning: true,
      },
    } satisfies ComputerApprovalRequest;

    it("keeps a legacy foreground request limited to one action", async () => {
      const screen = await mountInRouter(
        <ComputerApprovalCard
          environmentId={MAC}
          localDesktopClient
          position={1}
          count={1}
          request={{
            ...foregroundRequest,
            windows: {
              operation: "foreground",
              computer: "Office PC",
              publisher: "Example Inc.",
              pid: 123,
              candidates: foregroundRequest.windows.candidates,
            },
          }}
        />,
      );
      await expect.element(page.getByRole("button", { name: "Allow once" })).toBeEnabled();
      expect(page.getByRole("button", { name: /thread|Always allow/i }).query()).toBeNull();
      await page.getByRole("button", { name: "Allow once" }).click();
      await vi.waitFor(() =>
        expect(computerApi.respondApproval).toHaveBeenCalledWith({
          requestId: "foreground",
          decision: "allow_once",
          windowId: 7,
          confirmForeground: true,
        }),
      );
      await screen.unmount();
    });

    it("directs linked clients to the PC when localDesktopClient is false", async () => {
      const screen = await mountInRouter(
        <ComputerApprovalCard
          environmentId={EnvironmentId.make("office-pc")}
          position={1}
          count={1}
          localDesktopClient={false}
          request={{
            ...foregroundRequest,
            windows: {
              ...foregroundRequest.windows,
              publisher: "",
              actionSummary: "Scrolling",
              overwriteWarning: false,
            },
          }}
        />,
      );
      await expect.element(page.getByText(/Unverified publisher/)).toBeVisible();
      const card = page.getByTestId("computer-approval-card").element();
      expect(card.textContent).toContain("Answer this request on Office PC.");
      expect(card.textContent).toContain("requires approval on that PC");
      expect(card.querySelector("button")).toBeNull();
      await screen.unmount();
    });

    it("requires a choice for snapshot and never confirms interaction", async () => {
      const remote = EnvironmentId.make("office-windows");
      const respondApproval = vi.fn().mockResolvedValue({});
      __setEnvironmentApiOverrideForTests(remote, {
        computer: { ...computerApi, respondApproval },
      } as unknown as EnvironmentApi);
      const screen = await mountInRouter(
        <ComputerApprovalCard
          environmentId={remote}
          position={1}
          count={1}
          request={{
            kind: "app",
            requestId: "windows",
            threadId: THREAD,
            participantId: null,
            agentLabel: "Claude",
            bundleId: "win:exe:hash",
            appName: "Notes",
            isBrowser: false,
            allowWholeWindowBrowser: false,
            createdAt: "2026-01-01",
            windows: {
              operation: "snapshot",
              includesForeground: false,
              includesInteraction: false,
              canAlwaysAllow: false,
              computer: "Office PC",
              publisher: "Example Inc.",
              pid: 123,
              candidates: [
                { windowId: 7, title: "Private draft" },
                { windowId: 8, title: "Shared notes" },
              ],
            },
          }}
        />,
      );
      await expect.element(page.getByText("Claude wants to inspect Notes")).toBeVisible();
      await expect
        .element(page.getByText(/read text and controls and take screenshots/))
        .toBeVisible();
      expect(page.getByText(/click, type|replace existing text/).query()).toBeNull();
      expect(page.getByRole("button", { name: "Always allow" }).query()).toBeNull();
      await expect.element(page.getByRole("button", { name: "Allow once" })).toBeDisabled();
      await page.getByRole("radio", { name: "Shared notes" }).click();
      await page.getByRole("button", { name: "Allow once" }).click();
      await vi.waitFor(() =>
        expect(respondApproval).toHaveBeenCalledWith({
          requestId: "windows",
          decision: "allow_once",
          windowId: 8,
          confirmWindow: true,
        }),
      );
      expect(computerApi.respondApproval).not.toHaveBeenCalled();
      await screen.unmount();
    });

    it("leaves out Always allow for a browser, and warns that it is the whole window", async () => {
      const screen = await mountInRouter(
        <ComputerApprovalCard
          environmentId={MAC}
          position={1}
          count={1}
          request={{
            kind: "app",
            requestId: "req-safari",
            threadId: THREAD,
            participantId: null,
            agentLabel: "Codex",
            bundleId: "com.apple.Safari",
            appName: "Safari",
            isBrowser: true,
            allowWholeWindowBrowser: true,
            createdAt: "2026-12-08T08:00:00.000Z",
          }}
        />,
      );
      await vi.waitFor(
        () =>
          expect(
            page.getByTestId("computer-approval-browser-warning").element().textContent,
          ).toMatch(/all of Safari: every window and tab/),
        { timeout: 5_000 },
      );
      await expect.element(page.getByRole("button", { name: "Allow once" })).toBeVisible();
      expect(document.body.textContent).not.toContain("Always allow");
      await page.getByRole("button", { name: "Deny" }).click();
      await vi.waitFor(() =>
        expect(computerApi.respondApproval).toHaveBeenCalledWith({
          requestId: "req-safari",
          decision: "deny",
        }),
      );
      await screen.unmount();
    });

    it("picks one Chrome tab, the first by default, and shares the one chosen", async () => {
      const screen = await mountInRouter(
        <ComputerApprovalCard
          environmentId={MAC}
          position={1}
          count={1}
          request={{
            kind: "chrome_tab",
            requestId: "req-tab",
            threadId: THREAD,
            participantId: null,
            agentLabel: "Claude",
            reason: "Check the dashboard",
            createdAt: "2026-12-08T08:00:00.000Z",
            tabs: [
              {
                browserId: "chrome",
                browserLabel: "Google Chrome",
                targetId: "target-a",
                title: "Orders · Admin",
                origin: "https://admin.example.com",
                sanitizedUrl: "https://admin.example.com/orders",
              },
              {
                browserId: "chrome",
                browserLabel: "Google Chrome",
                targetId: "target-b",
                title: "Inbox",
                origin: "https://mail.example.com",
                sanitizedUrl: "https://mail.example.com/",
              },
            ],
          }}
        />,
      );
      await expect
        .element(page.getByTestId("computer-approval-heading"))
        .toHaveTextContent("Claude wants to use a tab in Google Chrome");
      const radios = page.getByRole("radio");
      // Nothing says which tab is in front, so with two the user picks one.
      await expect.element(radios.first()).not.toBeChecked();
      await expect.element(page.getByRole("button", { name: "Share once" })).toBeDisabled();
      await page.getByText("Inbox").click();
      await expect.element(radios.nth(1)).toBeChecked();
      await expect
        .element(page.getByText(/loses it if the tab leaves mail\.example\.com/))
        .toBeVisible();
      await page.getByRole("button", { name: "Share once" }).click();
      await vi.waitFor(() =>
        expect(computerApi.respondApproval).toHaveBeenCalledWith({
          requestId: "req-tab",
          decision: "allow_once",
          browserId: "chrome",
          targetId: "target-b",
          expectedOrigin: "https://mail.example.com",
        }),
      );
      await screen.unmount();
    });

    it("filters a long tab list and shares only a tab the filter shows", async () => {
      const sites = [
        ["Orders · Admin", "https://admin.example.com"],
        ["Inbox (3) - Mail", "https://mail.example.com"],
        ["Pull requests", "https://github.com"],
        ["Q4 planning - Google Docs", "https://docs.google.com"],
        ["Calendar", "https://calendar.google.com"],
        ["Deployments", "https://vercel.com"],
        ["My issues", "https://linear.app"],
        ["Payments", "https://dashboard.stripe.com"],
      ] as const;
      const screen = await mountInRouter(
        <ComputerApprovalCard
          environmentId={MAC}
          position={1}
          count={1}
          request={{
            kind: "chrome_tab",
            requestId: "req-many",
            threadId: THREAD,
            participantId: null,
            agentLabel: "Claude",
            createdAt: "2026-12-08T08:00:00.000Z",
            tabs: sites.map(([title, origin], index) => ({
              browserId: "chrome",
              browserLabel: "Google Chrome",
              targetId: `target-${index}`,
              title,
              origin,
              sanitizedUrl: `${origin}/`,
            })),
          }}
        />,
      );
      const filter = page.getByLabelText("Filter tabs");
      const tabCount = page.getByTestId("computer-tab-count");
      const shareOnce = page.getByRole("button", { name: "Share once" });
      await expect.element(tabCount).toHaveTextContent("8 tabs");
      expect(page.getByRole("radio").elements()).toHaveLength(8);

      // Pick one, then filter it away: it can't be shared until it shows again.
      await page.getByText("Pull requests").click();
      await expect.element(shareOnce).toBeEnabled();
      await filter.fill("google");
      await expect.element(tabCount).toHaveTextContent("2 of 8");
      expect(page.getByRole("radio").elements()).toHaveLength(2);
      await expect.element(shareOnce).toBeDisabled();

      // Arrow down moves from the filter into the list; Enter picks a lone match.
      await userEvent.keyboard("{ArrowDown}");
      expect(document.activeElement?.textContent).toContain("Q4 planning - Google Docs");
      await filter.fill("calendar");
      await filter.click();
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByRole("radio").first()).toBeChecked();

      await filter.fill("nothing like this");
      await expect.element(page.getByText('No tab matches "nothing like this".')).toBeVisible();
      await expect.element(shareOnce).toBeDisabled();
      await page.getByRole("button", { name: "Clear" }).click();
      await expect.element(tabCount).toHaveTextContent("8 tabs");

      await shareOnce.click();
      await vi.waitFor(() =>
        expect(computerApi.respondApproval).toHaveBeenCalledWith({
          requestId: "req-many",
          decision: "allow_once",
          browserId: "chrome",
          targetId: "target-4",
          expectedOrigin: "https://calendar.google.com",
        }),
      );
      await screen.unmount();

      // Two browsers sharing an identical targetId must never silently swap selection when filtered.
      const collisionScreen = await mountInRouter(
        <ComputerApprovalCard
          environmentId={MAC}
          position={1}
          count={1}
          request={{
            kind: "chrome_tab",
            requestId: "req-collision",
            threadId: THREAD,
            participantId: null,
            agentLabel: "Claude",
            createdAt: "2026-12-08T08:00:00.000Z",
            tabs: [
              {
                browserId: "chrome",
                browserLabel: "Google Chrome",
                targetId: "same-id",
                title: "Chrome Docs",
                origin: "https://docs.example.com",
                sanitizedUrl: "https://docs.example.com/",
              },
              {
                browserId: "brave",
                browserLabel: "Brave",
                targetId: "same-id",
                title: "Brave Banking",
                origin: "https://bank.example.com",
                sanitizedUrl: "https://bank.example.com/",
              },
              ...sites.slice(0, 4).map(([title, origin], index) => ({
                browserId: "chrome" as const,
                browserLabel: "Google Chrome",
                targetId: `extra-${index}`,
                title,
                origin,
                sanitizedUrl: `${origin}/`,
              })),
            ],
          }}
        />,
      );
      await page.getByText("Chrome Docs").click();
      const collisionShare = page.getByRole("button", { name: "Share once" });
      await expect.element(collisionShare).toBeEnabled();
      await page.getByLabelText("Filter tabs").fill("Brave Banking");
      await expect.element(collisionShare).toBeDisabled();
      await collisionScreen.unmount();
    });

    it("asks for the tab list again when the user comes back, without reconnecting", async () => {
      const screen = await mountInRouter(
        <ComputerApprovalCard
          environmentId={MAC}
          position={1}
          count={1}
          request={{
            kind: "chrome_tab",
            requestId: "req-focus",
            threadId: THREAD,
            participantId: null,
            agentLabel: "Claude",
            createdAt: "2026-12-08T08:00:00.000Z",
            tabs: [],
          }}
        />,
      );
      await expect.element(page.getByText(/then click Refresh/u)).toBeVisible();
      computerApi.refreshApprovalTabs.mockClear();
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() =>
        expect(computerApi.refreshApprovalTabs).toHaveBeenCalledWith({ requestId: "req-focus" }),
      );
      // Focus and visibility arrive together on the way back: one request, not two.
      expect(computerApi.refreshApprovalTabs).toHaveBeenCalledTimes(1);
      // A quiet refresh that fails shows nothing.
      computerApi.refreshApprovalTabs.mockRejectedValueOnce(new Error("Chrome quit"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(computerApi.refreshApprovalTabs).toHaveBeenCalledTimes(2));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(page.getByRole("alert").elements()).toHaveLength(0);
      await screen.unmount();
    });

    it("refreshes on Refresh, may reconnect, and shows why it failed", async () => {
      const screen = await mountInRouter(
        <ComputerApprovalCard
          environmentId={MAC}
          position={1}
          count={1}
          request={{
            kind: "chrome_tab",
            requestId: "req-refresh",
            threadId: THREAD,
            participantId: null,
            agentLabel: "Claude",
            createdAt: "2026-12-08T08:00:00.000Z",
            tabs: [],
          }}
        />,
      );
      const refresh = page.getByRole("button", { name: "Refresh" });
      computerApi.refreshApprovalTabs.mockRejectedValueOnce(new Error("Chrome isn't running."));
      await refresh.click();
      await expect.element(page.getByRole("alert")).toHaveTextContent("Chrome isn't running.");
      expect(computerApi.refreshApprovalTabs).toHaveBeenLastCalledWith({
        requestId: "req-refresh",
        allowReconnect: true,
      });
      await refresh.click();
      await vi.waitFor(() => expect(page.getByRole("alert").elements()).toHaveLength(0));
      await screen.unmount();
    });

    it("drops a pick when a refresh shows the tab on another site", async () => {
      const orders = {
        browserId: "chrome",
        browserLabel: "Google Chrome",
        targetId: "target-a",
        title: "Orders · Admin",
        origin: "https://admin.example.com",
        sanitizedUrl: "https://admin.example.com/orders",
      } as const;
      const inbox = {
        ...orders,
        targetId: "target-b",
        title: "Inbox",
        origin: "https://mail.example.com",
        sanitizedUrl: "https://mail.example.com/",
      } as const;
      const first: ComputerApprovalRequest = {
        kind: "chrome_tab",
        requestId: "req-moved",
        threadId: THREAD,
        participantId: null,
        agentLabel: "Claude",
        createdAt: "2026-12-08T08:00:00.000Z",
        tabs: [orders, inbox],
      };
      let showRequest: (next: ComputerApprovalRequest) => void = () => undefined;
      function LiveCard() {
        const [request, setRequest] = useState(first);
        showRequest = setRequest;
        return (
          <ComputerApprovalCard environmentId={MAC} position={1} count={1} request={request} />
        );
      }
      const screen = await mountInRouter(<LiveCard />);
      const shareOnce = page.getByRole("button", { name: "Share once" });
      await page.getByText("Orders · Admin").click();
      await expect.element(shareOnce).toBeEnabled();

      // Same tab, same site, new title: the pick stays.
      showRequest({ ...first, tabs: [{ ...orders, title: "Refunds · Admin" }, inbox] });
      await expect.element(page.getByText("Refunds · Admin")).toBeVisible();
      await expect.element(shareOnce).toBeEnabled();

      // The tab went to another site: nothing is picked until the user picks again.
      showRequest({
        ...first,
        tabs: [
          {
            ...orders,
            title: "Sign in",
            origin: "https://login.example.com",
            sanitizedUrl: "https://login.example.com/",
          },
          inbox,
        ],
      });
      await expect.element(page.getByText("Sign in")).toBeVisible();
      await expect.element(shareOnce).toBeDisabled();
      for (const radio of page.getByRole("radio").elements()) {
        expect(radio.getAttribute("aria-checked")).toBe("false");
      }
      // Even if the tab returns to the original site, the cleared pick must not silently come back.
      showRequest({ ...first, tabs: [orders, inbox] });
      await expect.element(page.getByText("Orders · Admin")).toBeVisible();
      await expect.element(shareOnce).toBeDisabled();
      showRequest({
        ...first,
        tabs: [
          {
            ...orders,
            title: "Sign in",
            origin: "https://login.example.com",
            sanitizedUrl: "https://login.example.com/",
          },
          inbox,
        ],
      });
      await page.getByText("Sign in").click();
      await shareOnce.click();
      await vi.waitFor(() =>
        expect(computerApi.respondApproval).toHaveBeenCalledWith({
          requestId: "req-moved",
          decision: "allow_once",
          browserId: "chrome",
          targetId: "target-a",
          expectedOrigin: "https://login.example.com",
        }),
      );
      await screen.unmount();
    });
  });

  describe("live control rows", () => {
    it("hides Resume where the client can't resume, and draws nothing with no control", async () => {
      const paused = selectThreadComputerControl(
        {
          ...BASE_STATUS,
          trustedClient: false,
          activeGrants: [
            {
              grantId: "grant-paused",
              kind: "app",
              threadId: THREAD,
              participantId: null,
              agentLabel: "Claude",
              targetLabel: "Figma",
              status: "paused",
              expiresAtMs: Date.now() + 15_000,
            },
          ],
        },
        THREAD,
      );
      const screen = await mountInRouter(
        <>
          <ComputerLiveControlRows environmentId={MAC} control={paused} />
          <div data-testid="empty-rows">
            <ComputerLiveControlRows
              environmentId={MAC}
              control={selectThreadComputerControl(BASE_STATUS, THREAD)}
            />
          </div>
        </>,
      );
      await expect
        .element(page.getByText("Claude controls Figma"), { timeout: 5_000 })
        .toBeVisible();
      await expect.element(page.getByText("Paused")).toBeVisible();
      expect(document.body.textContent).not.toContain("Resume");
      await expect.element(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
      expect(document.querySelector('[data-testid="empty-rows"]')?.childElementCount).toBe(0);
      await screen.unmount();
    });
  });
});
