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
import { ComputerLiveControlRows, grantTargetText } from "./ComputerLiveControlRows";
import {
  resetComputerStateForTests,
  selectThreadComputerControl,
  useThreadComputerControl,
} from "./computerState";

const MAC = EnvironmentId.make("environment-computer-control");
const THREAD = ThreadId.make("thread-computer-control");
const OTHER_THREAD = ThreadId.make("thread-computer-other");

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

async function waitForProductionStyles() {
  await vi.waitFor(
    () => {
      expect(
        getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
      ).not.toBe("");
    },
    { timeout: 4_000, interval: 16 },
  );
  await document.fonts.ready;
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
    it("shows inspection only with a Windows helper and unblocks by readable name", async () => {
      const config = serverConfig({
        windowsAllowedApps: allowedApps,
        windowsBlockedApps: [{ bundleId: "win:exe:hash", appName: "Notes" }],
      });
      const environment = {
        ...config.environment,
        platform: { os: "windows", arch: "x64" } as const,
        capabilities: { ...config.environment.capabilities, windowsAppInspection: true },
      };
      writePrimaryEnvironmentDescriptor(environment);
      setServerConfigSnapshot({ ...config, environment });
      status = { ...BASE_STATUS, windowsHelperReady: true, enableWindowsAppInspection: false };
      const screen = await mountInRouter(
        <SettingsAvailabilityProvider
          surface="full"
          host={{ searchActive: false, searchSession: 0 }}
        >
          <ComputerSettingsPanel />
        </SettingsAvailabilityProvider>,
      );
      await expect
        .element(page.getByRole("switch", { name: "Inspect Windows apps" }))
        .toBeEnabled();
      expect(page.getByRole("switch", { name: "Interact with Windows apps" }).query()).toBeNull();
      expect(
        page.getByRole("switch", { name: "Use mouse and keyboard in Windows apps" }).query(),
      ).toBeNull();
      await expect.element(page.getByText("Notes")).toBeVisible();
      expect(document.body.textContent).not.toContain("win:exe:");
      await expect.element(page.getByText("Always allowed apps")).toBeVisible();
      await expect.element(page.getByText("Editor", { exact: true })).toBeVisible();
      await expect.element(page.getByText("Example Inc.")).toBeVisible();
      await expect.element(page.getByText("Mouse and keyboard", { exact: true })).toBeVisible();
      await expect.element(page.getByText("Inspect and capture")).toBeVisible();
      await expect.element(page.getByText("Background interaction")).toBeVisible();
      await page.getByRole("button", { name: "Remove Editor" }).click();
      await vi.waitFor(() =>
        expect(updateServerSettings).toHaveBeenCalledWith({
          removeWindowsAllowedApp: allowedApps[0].bundleId,
        }),
      );
      await expect
        .element(page.getByRole("button", { name: "Remove Editor" }))
        .not.toBeInTheDocument();
      await page.getByRole("button", { name: "Unblock" }).click();
      await vi.waitFor(() =>
        expect(updateServerSettings).toHaveBeenCalledWith({ windowsBlockedApps: [] }),
      );
      await page.getByRole("switch", { name: "Inspect Windows apps" }).click();
      await vi.waitFor(() =>
        expect(updateServerSettings).toHaveBeenCalledWith({ enableWindowsAppInspection: true }),
      );
      await screen.unmount();
    });
    it.each(["full", "phone"] as const)(
      "changes only the linked Windows settings on %s",
      async (surface) => {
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
        if (surface === "phone") writePrimaryEnvironmentDescriptor(null);
        else setServerConfigSnapshot(serverConfig({}));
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
            surface={surface}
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
      },
    );

    it("requires inspection, trust and a ready helper to enable Windows interaction", async () => {
      const config = serverConfig({});
      const environment = {
        ...config.environment,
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
      writePrimaryEnvironmentDescriptor(environment);
      setServerConfigSnapshot({ ...config, environment });
      status = { ...BASE_STATUS, windowsHelperReady: true, windowsInteractionReady: false };
      const screen = await mountInRouter(
        <SettingsAvailabilityProvider
          surface="full"
          host={{ searchActive: false, searchSession: 0 }}
        >
          <ComputerSettingsPanel />
        </SettingsAvailabilityProvider>,
      );
      const inspect = page.getByRole("switch", { name: "Inspect Windows apps" });
      const launch = page.getByRole("switch", { name: "Launch Windows apps" });
      await expect.element(launch).toBeDisabled();
      const interact = page.getByRole("switch", { name: "Interact with Windows apps" });
      const refresh = page.getByRole("button", { name: "Check again" });
      const foreground = page.getByRole("switch", {
        name: "Use mouse and keyboard in Windows apps",
      });
      await expect.element(foreground).toBeDisabled();
      await expect.element(foreground).not.toBeChecked();
      await expect.element(interact).toBeDisabled();
      await expect.element(page.getByText(/Turn on Inspect Windows apps first/)).toBeVisible();
      await inspect.click();
      await expect.element(page.getByText(/Interaction is unavailable/)).toBeVisible();
      await expect.element(interact).toBeDisabled();
      await expect.element(launch).toBeDisabled();
      status = {
        ...status,
        windowsLaunchReady: true,
        windowsInteractionReady: true,
        trustedClient: false,
      };
      await refresh.click();
      await expect.element(inspect).toBeDisabled();
      await expect.element(launch).toBeDisabled();
      await expect.element(interact).toBeDisabled();
      status = { ...status, trustedClient: true };
      await refresh.click();
      await expect.element(interact).toBeEnabled();
      await launch.click();
      await expect.element(launch).toBeChecked();
      expect(updateServerSettings).toHaveBeenLastCalledWith({ enableWindowsAppLaunch: true });
      await expect.element(foreground).toBeDisabled();
      await interact.click();
      await expect.element(interact).toBeChecked();
      expect(updateServerSettings).toHaveBeenLastCalledWith({ enableWindowsAppInteraction: true });
      await expect.element(foreground).toBeDisabled();
      await expect
        .element(page.getByText(/Mouse and keyboard control is unavailable/))
        .toBeVisible();
      status = { ...status, windowsForegroundReady: true, trustedClient: false };
      await refresh.click();
      await expect.element(interact).toBeDisabled();
      await expect.element(foreground).toBeDisabled();
      status = { ...status, trustedClient: true };
      await refresh.click();
      await expect.element(foreground).toBeEnabled();
      await foreground.click();
      await expect.element(foreground).toBeChecked();
      expect(updateServerSettings).toHaveBeenLastCalledWith({
        enableWindowsForegroundControl: true,
      });
      status = { ...status, windowsForegroundReady: false, windowsLaunchReady: false };
      await refresh.click();
      await expect
        .element(page.getByText(/Mouse and keyboard control is unavailable/))
        .toBeVisible();
      await foreground.click();
      await expect.element(foreground).not.toBeChecked();
      expect(updateServerSettings).toHaveBeenLastCalledWith({
        enableWindowsForegroundControl: false,
      });
      status = { ...status, windowsInteractionReady: false, windowsForegroundReady: true };
      await refresh.click();
      await expect.element(page.getByText(/Interaction is unavailable/)).toBeVisible();
      await interact.click();
      await expect.element(interact).not.toBeChecked();
      expect(updateServerSettings).toHaveBeenLastCalledWith({ enableWindowsAppInteraction: false });
      status = { ...status, windowsInteractionReady: true };
      await refresh.click();
      await interact.click();
      await expect.element(interact).toBeChecked();
      await foreground.click();
      await expect.element(foreground).toBeChecked();
      await expect.element(launch).toBeEnabled();
      await inspect.click();
      await expect.element(launch).not.toBeChecked();
      await expect.element(foreground).not.toBeChecked();
      await expect.element(foreground).toBeDisabled();
      await expect.element(interact).not.toBeChecked();
      await expect.element(interact).toBeDisabled();
      expect(updateServerSettings).toHaveBeenLastCalledWith({
        enableWindowsAppInspection: false,
        enableWindowsAppLaunch: false,
        enableWindowsAppInteraction: false,
        enableWindowsForegroundControl: false,
      });
      await screen.unmount();
    });

    it("offers Chrome on Windows without Mac permissions and lets the user stop a shared tab", async () => {
      const config = serverConfig({ enableChromeControl: true });
      const environment = {
        ...config.environment,
        label: "Windows",
        platform: { os: "windows", arch: "x64" } as const,
      };
      writePrimaryEnvironmentDescriptor(environment);
      setServerConfigSnapshot({ ...config, environment });
      status = {
        ...BASE_STATUS,
        enableComputerUse: false,
        chromeBrowsers: [
          { id: "chrome", label: "Google Chrome", status: "toggle_off" },
          { id: "edge", label: "Microsoft Edge", status: "permission_denied" },
        ],
        activeGrants: [
          {
            grantId: "windows-tab",
            kind: "chrome_tab",
            threadId: THREAD,
            participantId: null,
            agentLabel: "Codex",
            targetLabel: "Orders",
            approvedOrigin: "https://shop.example.com",
            status: "active",
            expiresAtMs: Date.now() + 15_000,
          },
        ],
      };
      function WindowsThread() {
        const control = useThreadComputerControl(environment.environmentId, THREAD);
        return (
          control && (
            <ComputerLiveControlRows environmentId={environment.environmentId} control={control} />
          )
        );
      }
      const screen = await mountInRouter(
        <SettingsAvailabilityProvider
          surface="full"
          host={{ searchActive: false, searchSession: 0 }}
        >
          <ComputerSettingsPanel />
          <WindowsThread />
        </SettingsAvailabilityProvider>,
      );
      const toggle = page.getByRole("switch", { name: "Control real Chrome" });
      await expect.element(toggle).toBeEnabled();
      expect(document.querySelector('[data-place="computer.mac"]')).toBeNull();
      expect(document.querySelector('[data-place="computer.apps"]')).toBeNull();
      await expect.element(page.getByText(/Check that your Windows account/)).toBeVisible();
      await expect.element(page.getByText(/chrome:\/\/inspect/)).toBeVisible();
      await page.getByRole("button", { name: "Stop", exact: true }).click();
      await vi.waitFor(() =>
        expect(computerApi.stopGrant).toHaveBeenCalledWith({
          grantId: "windows-tab",
          reason: "USER_STOP",
        }),
      );
      await toggle.click();
      await vi.waitFor(() =>
        expect(updateServerSettings).toHaveBeenCalledWith({ enableChromeControl: false }),
      );
      await expect.element(toggle).toHaveAttribute("aria-checked", "false");
      await toggle.click();
      await vi.waitFor(() =>
        expect(updateServerSettings).toHaveBeenCalledWith({ enableChromeControl: true }),
      );
      await screen.unmount();
    });

    it("shows permission and browser readiness, and saves toggles and app lists", async () => {
      setServerConfigSnapshot(
        serverConfig({
          enableComputerUse: true,
          enableChromeControl: true,
          computerAlwaysAllowedApps: ["com.figma.Desktop"],
          computerBlockedApps: [],
        }),
      );
      const screen = await mountInRouter(<ComputerSettingsPanel />);

      const accessibility = page.getByText("Accessibility", { exact: true });
      await expect.element(accessibility, { timeout: 5_000 }).toBeVisible();
      const accessibilityRow = document.querySelector('[data-computer-permission="accessibility"]');
      expect(accessibilityRow?.getAttribute("data-status")).toBe("not_granted");
      expect(accessibilityRow?.textContent).toContain("Not granted");
      const screenRow = document.querySelector('[data-computer-permission="screen_recording"]');
      expect(screenRow?.textContent).toContain("Relaunch required");
      expect(screenRow?.textContent).toContain("after Threadlines restarts");

      const chromeRow = document.querySelector('[data-chrome-browser="chrome"]');
      expect(chromeRow?.textContent).toContain("Turn on in browser");
      expect(chromeRow?.textContent).toContain("chrome://inspect/#remote-debugging");
      await expect.element(page.getByRole("button", { name: "Copy address" })).toBeVisible();
      const braveRow = document.querySelector('[data-chrome-browser="brave"]');
      expect(braveRow?.textContent).toContain("Ready");
      await expect
        .element(page.getByTestId("chrome-not-installed"))
        .toHaveTextContent("Not installed: Microsoft Edge");

      await page.getByRole("switch", { name: "Control Mac apps" }).click();
      await vi.waitFor(() =>
        expect(updateServerSettings).toHaveBeenCalledWith({ enableComputerUse: false }),
      );

      await page.getByRole("button", { name: "Remove com.figma.Desktop" }).click();
      await vi.waitFor(() =>
        expect(computerApi.updateAppList).toHaveBeenCalledWith({
          list: "always_allowed",
          operation: "remove",
          bundleId: "com.figma.Desktop",
        }),
      );

      await page.getByRole("textbox", { name: "Bundle ID to block" }).fill("not a bundle");
      await page.getByRole("button", { name: "Block" }).click();
      await expect
        .element(page.getByText("Enter a bundle ID, like com.example.App."))
        .toBeVisible();

      await page.getByRole("textbox", { name: "Bundle ID to block" }).fill("com.example.Mail");
      await page.getByRole("button", { name: "Block" }).click();
      await vi.waitFor(() =>
        expect(computerApi.updateAppList).toHaveBeenCalledWith({
          list: "blocked",
          operation: "add",
          bundleId: "com.example.Mail",
        }),
      );
      await expect
        .element(page.getByText(/Password managers, Keychain Access, System Settings/))
        .toBeVisible();
      await screen.unmount();
    });

    it("saves separate app and Chrome approval choices", async () => {
      setServerConfigSnapshot(serverConfig({ enableComputerUse: true, enableChromeControl: true }));
      const screen = await mountInRouter(<ComputerSettingsPanel />);
      const app = page.getByRole("combobox", { name: "App approvals" });
      const chrome = page.getByRole("combobox", { name: "Chrome approvals" });
      await expect.element(app).toHaveTextContent("Ask per app");
      await app.click();
      await page.getByRole("option", { name: "Always allow" }).click();
      await vi.waitFor(() =>
        expect(updateServerSettings).toHaveBeenCalledWith({ computerAppApprovalMode: "always" }),
      );
      await expect.element(chrome).toHaveTextContent("Ask per tab");
      await chrome.click();
      await page.getByRole("option", { name: "Always allow" }).click();
      await vi.waitFor(() =>
        expect(updateServerSettings).toHaveBeenCalledWith({ chromeApprovalMode: "always" }),
      );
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

  describe("Chrome connection", () => {
    it("marks a connected browser and disconnects it from its row", async () => {
      status = { ...BASE_STATUS, connectedChromeBrowsers: [{ id: "brave", label: "Brave" }] };
      setServerConfigSnapshot(serverConfig({ enableComputerUse: true, enableChromeControl: true }));
      const screen = await mountInRouter(<ComputerSettingsPanel />);

      await vi.waitFor(() =>
        expect(
          document.querySelector('[data-chrome-browser="brave"]')?.getAttribute("data-status"),
        ).toBe("connected"),
      );
      const row = document.querySelector('[data-chrome-browser="brave"]')!;
      expect(row.textContent).toContain("Connected");
      expect(row.textContent).toMatch(/15 minutes/u);
      // Browsers without a connection keep their readiness.
      expect(
        document.querySelector('[data-chrome-browser="chrome"]')?.getAttribute("data-status"),
      ).toBe("toggle_off");

      await page.getByRole("button", { name: "Disconnect" }).click();
      await vi.waitFor(() =>
        expect(computerApi.disconnectChrome).toHaveBeenCalledWith({
          browserId: "brave",
          reason: "USER_DISCONNECTED",
        }),
      );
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

    it.each([
      ["Launch and allow in this thread", "launch_thread", true],
      ["Launch only", "launch_only", true],
      ["Deny", "deny", false],
    ] as const)("offers %s for a signed launch", async (label, decision, local) => {
      const path = "C:\\Program Files\\" + "Example".repeat(16) + "\\Notes.exe";
      const screen = await mountInRouter(
        <div style={{ width: 300 }}>
          <ComputerApprovalCard
            environmentId={MAC}
            localDesktopClient={local}
            position={1}
            count={1}
            request={{
              ...foregroundRequest,
              requestId: "open",
              reason: "Read notes",
              launch: {
                computerName: "Office PC",
                source: "package",
                publisher: "Example Inc.",
                resolvedTarget: path,
                includesInteraction: true,
                includesForeground: true,
                overwriteWarning: true,
              },
            }}
          />
        </div>,
      );
      await expect.element(page.getByText("Claude wants to launch Notes")).toBeVisible();
      await expect.element(page.getByText("Read notes")).toBeVisible();
      const card = page.getByTestId("computer-approval-card").element();
      expect(card.querySelectorAll("button")).toHaveLength(local ? 3 : 1);
      expect(card.textContent?.includes(path)).toBe(local);
      expect(card.textContent?.includes("reopen the app")).toBe(local);
      if (local) {
        await expect.element(page.getByText(/replace existing text/)).toBeVisible();
        await expect.element(page.getByText(/Move your mouse/)).toBeVisible();
      } else expect(card.textContent).toContain("Approve on Office PC.");
      await waitForProductionStyles();
      expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
      await page.getByRole("button", { name: label, exact: true }).click();
      await vi.waitFor(() =>
        expect(computerApi.respondApproval).toHaveBeenCalledWith({
          requestId: "open",
          decision,
          ...(local ? { confirmLaunch: true } : {}),
          ...(decision === "launch_thread"
            ? { confirmInteraction: true, confirmForeground: true }
            : {}),
        }),
      );
      await screen.unmount();
    });

    it.each([
      ["Allow once", "allow_once"],
      ["Allow in this thread", "allow_thread"],
      ["Always allow", "always_allow"],
      ["Deny", "deny"],
      ["Block app", "block"],
    ] as const)(
      "answers %s on the local PC for a read that includes foreground access",
      async (label, decision) => {
        const screen = await mountInRouter(
          <div style={{ width: 300 }}>
            <ComputerApprovalCard
              environmentId={MAC}
              request={foregroundRequest}
              localDesktopClient
              position={1}
              count={1}
            />
          </div>,
        );
        await expect
          .element(page.getByText("Claude wants to use your mouse and keyboard in Notes"))
          .toBeVisible();
        await expect.element(page.getByText(/Office PC · Verified publisher/)).toBeVisible();
        await expect.element(page.getByText("Filling a field")).toBeVisible();
        await expect.element(page.getByText(/send real mouse or keyboard input/)).toBeVisible();
        await expect.element(page.getByText(/Move the mouse or press a key/)).toBeVisible();
        await expect.element(page.getByText(/replace existing text/)).toBeVisible();
        expect(page.getByRole("radio").query()).toBeNull();
        await expect
          .element(page.getByText(/read text and controls and take screenshots/))
          .toBeVisible();
        await expect
          .element(page.getByText(/click, type and scroll in the background/))
          .toBeVisible();
        await expect.element(page.getByText(/all windows of this app/)).toBeVisible();
        await expect.element(page.getByText(/the agent can also reopen/)).toBeVisible();
        await waitForProductionStyles();
        const card = page.getByTestId("computer-approval-card").element();
        expect(card.querySelector("bdi")?.textContent).toBe(
          foregroundRequest.windows.candidates[0]!.title,
        );
        expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
        await page.getByRole("button", { name: label, exact: true }).click();
        await vi.waitFor(() =>
          expect(computerApi.respondApproval).toHaveBeenCalledWith({
            requestId: "foreground",
            decision,
            ...(decision === "deny" || decision === "block"
              ? {}
              : {
                  windowId: 7,
                  confirmWindow: true,
                  confirmInteraction: true,
                  confirmForeground: true,
                }),
          }),
        );
        await screen.unmount();
      },
    );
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

    it.each([false, undefined])(
      "directs linked clients to the PC when localDesktopClient is %s",
      async (local) => {
        const screen = await mountInRouter(
          <div style={{ width: 300 }}>
            <ComputerApprovalCard
              environmentId={EnvironmentId.make("office-pc")}
              position={1}
              count={1}
              {...(local === undefined ? {} : { localDesktopClient: local })}
              request={{
                ...foregroundRequest,
                windows: {
                  ...foregroundRequest.windows,
                  publisher: "",
                  actionSummary: "Scrolling",
                  overwriteWarning: false,
                },
              }}
            />
          </div>,
        );
        await expect.element(page.getByText(/Unverified publisher/)).toBeVisible();
        const card = page.getByTestId("computer-approval-card").element();
        expect(card.textContent).toContain("Answer this request on Office PC.");
        expect(card.textContent).toContain("requires approval on that PC");
        expect(card.querySelector("button")).toBeNull();
        await waitForProductionStyles();
        expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
        await screen.unmount();
      },
    );
    it.each([
      ["Allow once", "allow_once"],
      ["Allow in this thread", "allow_thread"],
      ["Deny", "deny"],
      ["Block app", "block"],
    ] as const)("sends %s for only the pinned window on the linked PC", async (label, decision) => {
      const remote = EnvironmentId.make("office-windows");
      const respondApproval = vi.fn().mockResolvedValue({});
      __setEnvironmentApiOverrideForTests(remote, {
        computer: { ...computerApi, respondApproval },
      } as unknown as EnvironmentApi);
      const title = "Draft " + "a".repeat(64);
      const screen = await mountInRouter(
        <div style={{ width: 300 }}>
          <ComputerApprovalCard
            environmentId={remote}
            position={1}
            count={1}
            request={{
              kind: "app",
              requestId: "interact",
              threadId: THREAD,
              participantId: null,
              agentLabel: "Claude",
              bundleId: "win:exe:hash",
              appName: "Notes",
              isBrowser: false,
              allowWholeWindowBrowser: false,
              createdAt: "2026-01-01",
              windows: {
                operation: "interact",
                includesInteraction: true,
                includesForeground: false,
                canAlwaysAllow: false,
                computer: "Office PC",
                publisher: decision === "deny" ? "" : "Example Inc.",
                pid: 123,
                candidates: [{ windowId: 7, title }],
                actionSummary: "Scrolling",
                overwriteWarning: true,
              },
            }}
          />
        </div>,
      );
      await expect.element(page.getByText("Claude wants to interact with Notes")).toBeVisible();
      await expect
        .element(page.getByText(/Office PC/))
        .toHaveTextContent(
          decision === "deny"
            ? "Office PC · Unverified publisher"
            : "Office PC · Verified publisher · Example Inc.",
        );
      await expect.element(page.getByText(title)).toBeVisible();
      await expect.element(page.getByText("Scrolling")).toBeVisible();
      await expect
        .element(page.getByText(/click, type and scroll/))
        .toHaveTextContent("The agent can click, type and scroll in the background.");
      await expect.element(page.getByText(/replace existing text/)).toBeVisible();
      expect(page.getByRole("radio").query()).toBeNull();
      expect(page.getByRole("button", { name: /Always allow/i }).query()).toBeNull();
      await waitForProductionStyles();
      const card = page.getByTestId("computer-approval-card").element();
      expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
      await page.getByRole("button", { name: label, exact: true }).click();
      await vi.waitFor(() =>
        expect(respondApproval).toHaveBeenCalledWith({
          requestId: "interact",
          decision,
          ...(decision.startsWith("allow")
            ? { windowId: 7, confirmWindow: true, confirmInteraction: true }
            : {}),
        }),
      );
      expect(computerApi.respondApproval).not.toHaveBeenCalled();
      await screen.unmount();
    });

    it.each(["snapshot", "screenshot"] as const)(
      "requires a choice for %s and never confirms interaction",
      async (operation) => {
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
                operation,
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
      },
    );

    it.each([
      ["foreground", "Claude can use the mouse and keyboard in Notes"],
      ["interact", "Claude can control Notes in the background"],
      ["snapshot", "Claude can read and capture Notes"],
      ["screenshot", "Claude can capture Notes"],
    ] as const)("stops a linked %s grant on its own computer", async (inspection, label) => {
      const remote = EnvironmentId.make("office-windows");
      const stopGrant = vi.fn().mockResolvedValue({ revoked: true });
      const pauseGrant = vi.fn().mockResolvedValue({});
      __setEnvironmentApiOverrideForTests(remote, {
        computer: { ...computerApi, stopGrant, pauseGrant },
      } as unknown as EnvironmentApi);
      const control = selectThreadComputerControl(
        {
          ...BASE_STATUS,
          activeGrants: [
            {
              grantId: "windows-window",
              kind: "app",
              inspection,
              threadId: THREAD,
              participantId: null,
              agentLabel: "Claude",
              targetLabel: "Notes",
              status: "active",
              expiresAtMs: Date.now() + 15_000,
            },
          ],
        },
        THREAD,
      );
      const size = [window.innerWidth, window.innerHeight] as const;
      if (inspection === "foreground") await page.viewport(300, 720);
      const live = await mountInRouter(
        <ComputerLiveControlRows environmentId={remote} control={control} />,
      );
      await expect.element(page.getByText(label)).toBeVisible();
      if (inspection === "foreground") {
        await waitForProductionStyles();
        const row = page.getByTestId("computer-live-control").element();
        expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
        const lead = page.getByText(label).element();
        expect(lead.scrollWidth).toBeLessThanOrEqual(lead.clientWidth);
      }
      await page.getByRole("button", { name: "Pause" }).click();
      await vi.waitFor(() =>
        expect(pauseGrant).toHaveBeenCalledWith({ grantId: "windows-window", paused: true }),
      );
      await page.getByRole("button", { name: "Stop", exact: true }).click();
      await vi.waitFor(() =>
        expect(stopGrant).toHaveBeenCalledWith({ grantId: "windows-window", reason: "USER_STOP" }),
      );
      expect(computerApi.stopGrant).not.toHaveBeenCalled();
      await live.unmount();
      if (inspection === "foreground") await page.viewport(...size);
    });

    it.each([
      ["foreground", true, true],
      ["foreground", false, false],
      ["foreground", undefined, false],
      ["interact", false, true],
      ["snapshot", false, true],
    ] as const)(
      "checks Resume and Stop for paused %s with local desktop %s",
      async (inspection, local, canResume) => {
        const id = local ? MAC : EnvironmentId.make("office-pc");
        const api = {
          ...computerApi,
          pauseGrant: vi.fn().mockResolvedValue({}),
          stopGrant: vi.fn().mockResolvedValue({}),
        };
        __setEnvironmentApiOverrideForTests(id, { computer: api } as unknown as EnvironmentApi);
        const control = selectThreadComputerControl(
          {
            ...BASE_STATUS,
            ...(local === undefined ? {} : { localDesktopClient: local }),
            activeGrants: [
              {
                grantId: "paused-window",
                kind: "app",
                inspection,
                threadId: THREAD,
                participantId: null,
                agentLabel: "Claude",
                targetLabel: "Notes",
                status: "paused",
                expiresAtMs: Date.now() + 15_000,
              },
            ],
          },
          THREAD,
        );
        const size = [window.innerWidth, window.innerHeight] as const;
        await page.viewport(300, 720);
        const live = await mountInRouter(
          <ComputerLiveControlRows environmentId={id} control={control} />,
        );
        await expect.element(page.getByText("Paused", { exact: true })).toBeVisible();
        const resume = page.getByRole("button", { name: "Resume" });
        if (canResume) {
          await resume.click();
          await vi.waitFor(() =>
            expect(api.pauseGrant).toHaveBeenCalledWith({
              grantId: "paused-window",
              paused: false,
            }),
          );
        } else {
          expect(resume.query()).toBeNull();
          await expect
            .element(page.getByText(/Resume mouse and keyboard access on the Windows PC/))
            .toBeVisible();
        }
        await waitForProductionStyles();
        const row = page.getByTestId("computer-live-control").element();
        expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
        await page.getByRole("button", { name: "Stop", exact: true }).click();
        await vi.waitFor(() =>
          expect(api.stopGrant).toHaveBeenCalledWith({
            grantId: "paused-window",
            reason: "USER_STOP",
          }),
        );
        await live.unmount();
        await page.viewport(...size);
      },
    );
    it("offers every answer for an ordinary app, and sends the one picked", async () => {
      const screen = await mountInRouter(
        <ComputerApprovalCard
          environmentId={MAC}
          position={1}
          count={2}
          request={{
            kind: "app",
            requestId: "req-figma",
            threadId: THREAD,
            participantId: null,
            agentLabel: "Claude",
            bundleId: "com.figma.Desktop",
            appName: "Figma",
            isBrowser: false,
            allowWholeWindowBrowser: false,
            reason: "Export the hero frame",
            createdAt: "2026-12-08T08:00:00.000Z",
          }}
        />,
      );
      await expect
        .element(page.getByTestId("computer-approval-heading"))
        .toHaveTextContent("Claude wants to control Figma");
      await expect.element(page.getByText("Why: Export the hero frame")).toBeVisible();
      await expect.element(page.getByText("1/2")).toBeVisible();
      for (const name of ["Deny", "Always allow", "Allow for this thread", "Allow once"]) {
        await expect.element(page.getByRole("button", { name, exact: true })).toBeVisible();
      }
      await page.getByRole("button", { name: "Allow for this thread" }).click();
      await vi.waitFor(() =>
        expect(computerApi.respondApproval).toHaveBeenCalledWith({
          requestId: "req-figma",
          decision: "allow_thread",
        }),
      );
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

    it("groups tabs by browser when several browsers have them, and skips the filter for a few", async () => {
      const screen = await mountInRouter(
        <ComputerApprovalCard
          environmentId={MAC}
          position={1}
          count={1}
          request={{
            kind: "chrome_tab",
            requestId: "req-browsers",
            threadId: THREAD,
            participantId: null,
            agentLabel: "Claude",
            createdAt: "2026-12-08T08:00:00.000Z",
            tabs: [
              {
                browserId: "chrome",
                browserLabel: "Google Chrome",
                targetId: "target-chrome",
                title: "Orders · Admin",
                origin: "https://admin.example.com",
                sanitizedUrl: "https://admin.example.com/orders",
              },
              {
                browserId: "brave",
                browserLabel: "Brave",
                targetId: "target-brave",
                title: "Orders · Admin",
                origin: "https://admin.example.com",
                sanitizedUrl: "https://admin.example.com/orders",
              },
            ],
          }}
        />,
      );
      await expect
        .element(page.getByTestId("computer-approval-heading"))
        .toHaveTextContent("Claude wants to use a browser tab");
      const list = page.getByTestId("computer-tab-list");
      await vi.waitFor(() =>
        expect(list.element().textContent).toMatch(/Google Chrome.*Orders · Admin.*Brave.*Orders/u),
      );
      expect(page.getByLabelText("Filter tabs").elements()).toHaveLength(0);
      await page.getByRole("radio").nth(1).click();
      await page.getByRole("button", { name: "Share for this thread" }).click();
      await vi.waitFor(() =>
        expect(computerApi.respondApproval).toHaveBeenCalledWith({
          requestId: "req-browsers",
          decision: "allow_thread",
          browserId: "brave",
          targetId: "target-brave",
          expectedOrigin: "https://admin.example.com",
        }),
      );
      await screen.unmount();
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

    it("shows the site an agent wants to open in a new tab, and opens it on the user's answer", async () => {
      const request: ComputerApprovalRequest = {
        kind: "chrome_open_tab",
        requestId: "req-open",
        threadId: THREAD,
        participantId: null,
        agentLabel: "Claude",
        reason: "Read the refund policy",
        createdAt: "2026-12-08T08:00:00.000Z",
        phase: "confirming",
        browserId: "brave",
        browserLabel: "Brave",
        url: "https://dashboard.stripe.com/payments?status=refunded",
        origin: "https://dashboard.stripe.com",
        displayUrl: "https://dashboard.stripe.com/payments?status=refunded",
      };
      const screen = await mountInRouter(
        <ComputerApprovalCard environmentId={MAC} position={1} count={1} request={request} />,
      );
      await expect
        .element(page.getByTestId("computer-approval-heading"))
        .toHaveTextContent("Claude wants to open a tab in Brave");
      const address = page.getByTestId("computer-open-tab-address");
      await vi.waitFor(() =>
        expect(address.element().textContent).toBe("dashboard.stripe.com/payments?status=refunded"),
      );
      await expect
        .element(page.getByText(/loses it if the tab leaves dashboard\.stripe\.com/u))
        .toBeVisible();
      expect(page.getByRole("button", { name: "Always allow" }).elements()).toHaveLength(0);
      await page.getByRole("button", { name: "Open for this thread" }).click();
      await vi.waitFor(() =>
        expect(computerApi.respondApproval).toHaveBeenCalledWith({
          requestId: "req-open",
          decision: "allow_thread",
          browserId: "brave",
          expectedOrigin: "https://dashboard.stripe.com",
        }),
      );
      await screen.unmount();
    });

    it("asks for Allow in the browser before an open-tab request, and Cancel denies it", async () => {
      const screen = await mountInRouter(
        <ComputerApprovalCard
          environmentId={MAC}
          position={1}
          count={1}
          request={{
            kind: "chrome_open_tab",
            requestId: "req-open-connect",
            threadId: THREAD,
            participantId: null,
            agentLabel: "Claude",
            createdAt: "2026-12-08T08:00:00.000Z",
            phase: "connecting",
            connectingBrowserLabel: "Google Chrome",
            browserId: "chrome",
            browserLabel: "Google Chrome",
            url: "http://localhost:8080/",
            origin: "http://localhost:8080",
            displayUrl: "http://localhost:8080",
          }}
        />,
      );
      const card = page.getByTestId("computer-approval-card");
      await expect.element(card).toHaveAttribute("data-phase", "connecting");
      await expect.element(card).toHaveAttribute("data-kind", "chrome_open_tab");
      // A site that isn't https keeps its scheme, so it never reads like the https one.
      await expect
        .element(page.getByTestId("computer-approval-heading"))
        .toHaveTextContent("Claude wants to open http://localhost:8080 in Google Chrome");
      await vi.waitFor(() =>
        expect(card.element().textContent).toMatch(
          /Click Allow in Google Chrome\..*confirm the page here next/u,
        ),
      );
      await page.getByRole("button", { name: "Cancel" }).click();
      await vi.waitFor(() =>
        expect(computerApi.respondApproval).toHaveBeenCalledWith({
          requestId: "req-open-connect",
          decision: "deny",
        }),
      );
      await screen.unmount();
    });

    it("asks whether the agent may follow its tab to another site, and sends Follow or Stop", async () => {
      const redirect: ComputerApprovalRequest = {
        kind: "chrome_redirect",
        requestId: "req-redirect",
        threadId: THREAD,
        participantId: null,
        agentLabel: "Claude",
        browserId: "chrome",
        browserLabel: "Google Chrome",
        fromOrigin: "https://stripe.com",
        toOrigin: "https://docs.stripe.com",
        toDisplayUrl: "https://docs.stripe.com/get-started",
        createdAt: "2026-12-09T08:00:00.000Z",
      };
      const screen = await mountInRouter(
        <ComputerApprovalCard environmentId={MAC} position={1} count={1} request={redirect} />,
      );
      await expect
        .element(page.getByTestId("computer-approval-heading"))
        .toHaveTextContent("Claude's tab in Chrome went to another site");
      await expect.element(page.getByText("stripe.com sent the tab to:")).toBeVisible();
      await vi.waitFor(() =>
        expect(page.getByTestId("computer-redirect-destination").element().textContent).toBe(
          "docs.stripe.com/get-started",
        ),
      );
      for (const name of ["Always allow", "Open once", "Share once"]) {
        expect(page.getByRole("button", { name }).elements()).toHaveLength(0);
      }
      await page.getByRole("button", { name: "Follow" }).click();
      await vi.waitFor(() =>
        expect(computerApi.respondApproval).toHaveBeenCalledWith({
          requestId: "req-redirect",
          decision: "allow_thread",
          browserId: "chrome",
          expectedOrigin: "https://docs.stripe.com",
        }),
      );
      await screen.unmount();
    });

    it("keeps the scheme of a site that isn't https on a redirect, and Stop denies it", async () => {
      const screen = await mountInRouter(
        <ComputerApprovalCard
          environmentId={MAC}
          position={1}
          count={1}
          request={{
            kind: "chrome_redirect",
            requestId: "req-redirect-http",
            threadId: THREAD,
            participantId: null,
            agentLabel: "Claude",
            browserId: "brave",
            browserLabel: "Brave",
            fromOrigin: "https://app.example.com",
            toOrigin: "http://localhost:8080",
            toDisplayUrl: "http://localhost:8080/",
            createdAt: "2026-12-09T08:00:00.000Z",
          }}
        />,
      );
      await expect
        .element(page.getByTestId("computer-approval-heading"))
        .toHaveTextContent("Claude's tab in Brave went to another site");
      // A bare "/" adds nothing, so only the site shows.
      await vi.waitFor(() =>
        expect(page.getByTestId("computer-redirect-destination").element().textContent).toBe(
          "http://localhost:8080",
        ),
      );
      await page.getByRole("button", { name: "Stop" }).click();
      await vi.waitFor(() =>
        expect(computerApi.respondApproval).toHaveBeenCalledWith({
          requestId: "req-redirect-http",
          decision: "deny",
        }),
      );
      await screen.unmount();
    });

    it("asks the user to click Allow in the browser while connecting, then shows the tabs", async () => {
      const connecting: ComputerApprovalRequest = {
        kind: "chrome_tab",
        requestId: "req-connect",
        threadId: THREAD,
        participantId: null,
        agentLabel: "Claude",
        createdAt: "2026-12-08T08:00:00.000Z",
        phase: "connecting",
        connectingBrowserLabel: "Brave",
        tabs: [],
      };
      let showRequest: (next: ComputerApprovalRequest) => void = () => undefined;
      function LiveCard() {
        const [request, setRequest] = useState(connecting);
        showRequest = setRequest;
        return (
          <ComputerApprovalCard environmentId={MAC} position={1} count={1} request={request} />
        );
      }
      const screen = await mountInRouter(<LiveCard />);
      const card = page.getByTestId("computer-approval-card");
      await expect.element(card).toHaveAttribute("data-phase", "connecting");
      await expect
        .element(page.getByTestId("computer-approval-heading"))
        .toHaveTextContent("Claude wants to use a tab in Brave");
      await vi.waitFor(() =>
        expect(card.element().textContent).toMatch(/Click Allow in Brave\..*doesn't name it/u),
      );
      expect(page.getByRole("radio").elements()).toHaveLength(0);

      showRequest({
        ...connecting,
        phase: "selecting",
        tabs: [
          {
            browserId: "brave",
            browserLabel: "Brave",
            targetId: "target-only",
            title: "Orders · Admin",
            origin: "https://admin.example.com",
            sanitizedUrl: "https://admin.example.com/orders",
          },
        ],
      });
      await expect.element(page.getByRole("radio").first()).toBeChecked();
      expect(card.element().getAttribute("data-phase")).toBeNull();
      await expect.element(page.getByRole("button", { name: "Share once" })).toBeEnabled();
      expect(page.getByRole("button", { name: "Cancel" }).elements()).toHaveLength(0);
      await screen.unmount();
    });

    it("cancels a connecting request with a deny", async () => {
      const screen = await mountInRouter(
        <ComputerApprovalCard
          environmentId={MAC}
          position={1}
          count={1}
          request={{
            kind: "chrome_tab",
            requestId: "req-connect-cancel",
            automatic: true,
            threadId: THREAD,
            participantId: null,
            agentLabel: "Claude",
            createdAt: "2026-12-08T08:00:00.000Z",
            phase: "connecting",
            tabs: [],
          }}
        />,
      );
      expect(page.getByTestId("computer-approval-card").element().textContent).toContain(
        "Always allow shares",
      );
      // Without a label from the computer, the card says Chrome.
      await expect
        .element(page.getByTestId("computer-approval-heading"))
        .toHaveTextContent("Claude wants to use a tab in Chrome");
      await page.getByRole("button", { name: "Cancel" }).click();
      await vi.waitFor(() =>
        expect(computerApi.respondApproval).toHaveBeenCalledWith({
          requestId: "req-connect-cancel",
          decision: "deny",
        }),
      );
      await screen.unmount();
    });
  });

  describe("live control rows", () => {
    it("names the browser a tab is in, and keeps Chrome short", () => {
      const tab = {
        grantId: "g",
        kind: "chrome_tab",
        threadId: THREAD,
        participantId: null,
        agentLabel: "Claude",
        targetLabel: "Payments",
        approvedOrigin: "https://dashboard.stripe.com",
        status: "active",
        expiresAtMs: 0,
      } as const;
      expect(grantTargetText(tab)).toBe("dashboard.stripe.com in Chrome");
      expect(grantTargetText({ ...tab, chromeBrowserLabel: "Google Chrome" })).toBe(
        "dashboard.stripe.com in Chrome",
      );
      expect(grantTargetText({ ...tab, chromeBrowserLabel: "Brave" })).toBe(
        "dashboard.stripe.com in Brave",
      );
    });

    it("shows what agents control here and elsewhere, with Pause, Resume, Stop and Stop all", async () => {
      const control = selectThreadComputerControl(
        {
          ...BASE_STATUS,
          activeGrants: [
            {
              grantId: "grant-figma",
              kind: "app",
              threadId: THREAD,
              participantId: null,
              agentLabel: "Claude",
              targetLabel: "Figma",
              bundleId: "com.figma.Desktop",
              status: "active",
              lastMode: "background",
              lastAction: "Clicking Export",
              expiresAtMs: Date.now() + 15_000,
            },
            {
              grantId: "grant-tab",
              kind: "chrome_tab",
              threadId: THREAD,
              participantId: null,
              agentLabel: "Claude",
              targetLabel: "Orders",
              approvedOrigin: "https://admin.example.com",
              chromeTargetId: "target-a",
              status: "paused",
              expiresAtMs: Date.now() + 15_000,
            },
            {
              grantId: "grant-other",
              kind: "app",
              threadId: OTHER_THREAD,
              participantId: null,
              agentLabel: "Codex",
              targetLabel: "Notes",
              status: "active",
              expiresAtMs: Date.now() + 15_000,
            },
          ],
          pendingApprovals: [
            {
              kind: "app",
              requestId: "req-elsewhere",
              threadId: OTHER_THREAD,
              participantId: null,
              agentLabel: "Codex",
              bundleId: "com.apple.Notes",
              appName: "Notes",
              isBrowser: false,
              allowWholeWindowBrowser: false,
              createdAt: "2026-12-08T08:00:00.000Z",
            },
          ],
        },
        THREAD,
      );
      const screen = await mountInRouter(
        <ComputerLiveControlRows environmentId={MAC} control={control} />,
      );

      const figma = page.getByText("Claude controls Figma");
      await expect.element(figma, { timeout: 5_000 }).toBeVisible();
      await expect.element(page.getByText("Background", { exact: true })).toBeVisible();
      await expect
        .element(page.getByTestId("computer-live-control-action"))
        .toHaveTextContent("· Clicking Export");
      await expect
        .element(page.getByText("Claude controls admin.example.com in Chrome"))
        .toBeVisible();
      await vi.waitFor(
        () =>
          expect(page.getByTestId("computer-live-control-elsewhere").element().textContent).toMatch(
            /^Agents in other threads control 1 app or tab/,
          ),
        { timeout: 5_000 },
      );
      await vi.waitFor(
        () =>
          expect(page.getByTestId("computer-live-control-waiting").element().textContent).toMatch(
            /^An agent in another thread is waiting for your OK/,
          ),
        { timeout: 5_000 },
      );

      await page.getByRole("button", { name: "Pause" }).click();
      await vi.waitFor(() =>
        expect(computerApi.pauseGrant).toHaveBeenCalledWith({
          grantId: "grant-figma",
          paused: true,
        }),
      );
      await page.getByRole("button", { name: "Resume" }).click();
      await vi.waitFor(() =>
        expect(computerApi.pauseGrant).toHaveBeenCalledWith({
          grantId: "grant-tab",
          paused: false,
        }),
      );
      await page.getByRole("button", { name: "Stop", exact: true }).first().click();
      await vi.waitFor(() =>
        expect(computerApi.stopGrant).toHaveBeenCalledWith({
          grantId: "grant-figma",
          reason: "USER_STOP",
        }),
      );
      await page.getByRole("button", { name: "Stop all" }).click();
      await vi.waitFor(() => expect(computerApi.stopAll).toHaveBeenCalledTimes(1));
      await screen.unmount();
    });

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
