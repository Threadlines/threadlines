import type {
  ChromeBrowserId,
  ChromeBrowserProbeEntry,
  ComputerControlStatus,
  ComputerPermissionStatus,
  ConnectedChromeBrowser,
  DesktopComputerPrivacyPane,
  EnvironmentId,
  ServerSettingsPatch,
} from "@threadlines/contracts";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import { isElectron } from "../../env";
import { isPrimaryEnvironmentOnThisComputer } from "../../environments/primary";
import { useComputerServerSettings } from "../../hooks/useComputerServerSettings";
import { useSettings } from "../../hooks/useSettings";
import { applySettingsUpdated, getServerConfig } from "../../rpc/serverState";
import { cn } from "../../lib/utils";
import {
  computerErrorText,
  disconnectChromeControl,
  refreshComputerState,
  updateComputerAppList,
  useComputerControlState,
  useComputerControlSupported,
} from "../computer/computerState";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { copyWithNotice } from "../ui/copyWithNotice";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  SETTINGS_GROUP_ROW_CLASS,
  SettingsGroup,
  SettingsPageContainer,
  SettingsPageHeader,
  SettingsRow,
  SettingsSearchRowContext,
  SettingsSection,
} from "./settingsLayout";
import { useComputerSettingsDescriptor, useSettingsPlaceShown } from "./settingsPlaceAvailability";

/** A macOS bundle identifier, as Settings takes one to block. */
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/u;

/** The page every browser's remote debugging switch lives on, in its own scheme. */
const REMOTE_DEBUGGING_PAGE: Record<ChromeBrowserId, string> = {
  chrome: "chrome://inspect/#remote-debugging",
  "chrome-beta": "chrome://inspect/#remote-debugging",
  "chrome-canary": "chrome://inspect/#remote-debugging",
  brave: "brave://inspect/#remote-debugging",
  edge: "edge://inspect/#remote-debugging",
  custom: "chrome://inspect/#remote-debugging",
};

const NOTE_CLASS = "px-3.5 py-2.5 text-[12.5px] leading-[18px] text-muted-foreground";
const SETUP_PROBE_POLL_INTERVAL_MS = 2_500;

function isPendingPermission(status: ComputerPermissionStatus): boolean {
  return status === "not_granted" || status === "unavailable";
}

function needsSetupRefresh(state: ComputerControlStatus | null, mac: boolean): boolean {
  if (state === null || !state.desktopBridgeAvailable) return false;
  const macPending =
    mac &&
    state.enableComputerUse &&
    (isPendingPermission(state.accessibility) || isPendingPermission(state.screenRecording));
  const installedBrowsers = state.chromeBrowsers.filter(
    (browser) => browser.status !== "not_installed",
  );
  const chromePending =
    state.enableChromeControl &&
    (state.chromeBrowsers.length === 0 ||
      (installedBrowsers.length > 0 &&
        !installedBrowsers.some((browser) => browser.status === "ready")));
  return macPending || chromePending;
}

/** What this app can do for the Mac itself: open its privacy panes, and relaunch. */
function useLocalMacActions() {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const local = isElectron && isPrimaryEnvironmentOnThisComputer();
  return {
    openPrivacy:
      local && bridge?.openComputerPrivacySettings !== undefined
        ? (pane: DesktopComputerPrivacyPane) => bridge.openComputerPrivacySettings!(pane)
        : null,
    relaunch: local && bridge?.relaunchApp !== undefined ? () => bridge.relaunchApp!() : null,
  };
}

function useTargetComputerControl() {
  const descriptor = useComputerSettingsDescriptor();
  const environmentId = descriptor?.environmentId ?? null;
  const server = useComputerServerSettings(environmentId);
  const supported = useComputerControlSupported(environmentId);
  const state = useComputerControlState(environmentId, supported);
  const trusted = state?.trustedClient === true && server.isConfigReady;
  const linkedName = server.isPrimaryBackend ? null : descriptor?.label;
  return { environmentId, state, trusted, server, linkedName, supported };
}

export function ComputerSettingsPanel() {
  const computer = useComputerSettingsDescriptor();
  return <ComputerSettingsPage key={computer?.environmentId} />;
}

function ComputerSettingsPage() {
  const shown = useSettingsPlaceShown();
  const mac = shown("computer.mac");
  const { environmentId, state, trusted, linkedName, server, supported } =
    useTargetComputerControl();
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const refreshInFlightRef = useRef(false);

  const runBackgroundRefresh = useCallback(() => {
    if (!supported || environmentId === null || refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    refreshComputerState(environmentId)
      .catch(() => undefined)
      .finally(() => {
        refreshInFlightRef.current = false;
      });
  }, [environmentId, supported]);

  // Check permissions and Chrome readiness on open and whenever the window regains
  // focus, so granting access in System Settings or Chrome updates without leaving this page.
  useEffect(() => {
    if (!supported || environmentId === null) return;
    runBackgroundRefresh();

    const onFocus = () => {
      runBackgroundRefresh();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        runBackgroundRefresh();
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [environmentId, runBackgroundRefresh, supported]);

  // Lightly poll while an enabled capability is still waiting on setup (for example,
  // when System Settings or Chrome sits side by side without a focus change).
  const pollingForSetup = supported && environmentId !== null && needsSetupRefresh(state, mac);
  useEffect(() => {
    if (!pollingForSetup) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        runBackgroundRefresh();
      }
    }, SETUP_PROBE_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [pollingForSetup, runBackgroundRefresh]);

  const checkAgain = () => {
    if (environmentId === null) return;
    setChecking(true);
    setCheckError(null);
    refreshComputerState(environmentId)
      .catch((cause: unknown) => setCheckError(computerErrorText(cause)))
      .finally(() => setChecking(false));
  };

  if (!shown("settings.computer")) {
    return (
      <SettingsPageContainer>
        <SettingsPageHeader section="/settings/computer" />
        <SettingsGroup>
          <p className={NOTE_CLASS}>
            Chrome control needs an up-to-date Threadlines desktop app on Windows or macOS.
          </p>
        </SettingsGroup>
      </SettingsPageContainer>
    );
  }

  return (
    <SettingsPageContainer>
      <SettingsPageHeader
        section="/settings/computer"
        actions={
          <Button
            size="xs"
            variant="ghost"
            disabled={checking || environmentId === null}
            onClick={checkAgain}
          >
            {checking ? <Spinner className="size-3.5" /> : null}
            Check again
          </Button>
        }
      />
      {linkedName ? (
        <p className="break-words px-1 text-sm font-medium">
          {server.isConfigReady ? "Changing settings on " : "Waiting for "}
          <bdi>{linkedName}</bdi>
        </p>
      ) : null}
      {state?.trustedClient === false ? <UntrustedClientNotice /> : null}
      {state !== null && !state.desktopBridgeAvailable ? (
        <SettingsGroup data-testid="computer-settings-no-bridge">
          <p className={NOTE_CLASS}>
            {state.helperDetail ??
              "Agent control needs the Threadlines desktop app running on this computer."}
          </p>
        </SettingsGroup>
      ) : null}
      {checkError !== null ? (
        <p className="px-1 text-[12.5px] text-destructive-foreground" role="alert">
          {checkError}
        </p>
      ) : null}
      {shown("computer.windows") ? (
        <SettingsSection place="computer.windows">
          <InspectWindowsRow />
          {shown("computer.enableWindowsLaunch") ? <WindowsLaunchRow /> : null}
          {shown("computer.enableWindowsInteraction") ? <InteractWindowsRow /> : null}
          {shown("computer.enableWindowsForeground") ? <WindowsForegroundRow /> : null}
          {shown("computer.windowsApprovals") ? <WindowsApprovalsRow /> : null}
          <WindowsAllowedApps />
          <WindowsBlockedApps />
        </SettingsSection>
      ) : null}
      {mac ? (
        <SettingsSection place="computer.mac">
          <ControlMacAppsRow />
          {shown("computer.macApprovals") ? <MacApprovalsRow /> : null}
          {state !== null && state.enableComputerUse && state.desktopBridgeAvailable ? (
            <>
              <PermissionRow
                title="Accessibility"
                purpose="Lets agents read and press the controls of apps you approve."
                status={state.accessibility}
                pane="accessibility"
              />
              <PermissionRow
                title="Screen Recording"
                purpose="Lets agents take pictures of the one window they work in."
                status={state.screenRecording}
                pane="screen_recording"
              />
            </>
          ) : null}
        </SettingsSection>
      ) : null}
      <SettingsSection
        place="computer.chrome"
        description={
          mac
            ? undefined
            : "Stop control in chat or from the Threadlines tray menu. If available, Ctrl+Shift+Period stops all access."
        }
      >
        <ControlRealChromeRow />
        {shown("computer.chromeApprovals") ? <ChromeApprovalsRow /> : null}
        {state !== null && state.enableChromeControl && state.desktopBridgeAvailable ? (
          <ChromeBrowserRows
            mac={mac}
            environmentId={environmentId}
            browsers={state.chromeBrowsers}
            connected={state.connectedChromeBrowsers ?? []}
          />
        ) : null}
      </SettingsSection>
      {mac ? <AppPermissionsSection environmentId={environmentId} trusted={trusted} /> : null}
    </SettingsPageContainer>
  );
}

/** A local browser tab can view these settings. */
function UntrustedClientNotice() {
  return (
    <SettingsGroup data-testid="computer-settings-untrusted">
      <p className={NOTE_CLASS}>
        <span className="font-medium text-foreground">
          You can't change these from a browser tab.
        </span>{" "}
        Open the Threadlines desktop app or use a paired phone or tablet. A browser tab on this
        computer could be under agent control.
      </p>
    </SettingsGroup>
  );
}

/** Saves a Computer & Chrome setting, and says why when the computer refuses. */
function useComputerSetting() {
  const { environmentId, trusted, state, server, linkedName } = useTargetComputerControl();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const write = (patch: ServerSettingsPatch) => {
    if (!environmentId || !trusted || pending) return;
    setPending(true);
    setError(null);
    // Keep the saved permission visible until the selected computer accepts the change.
    server
      .updateSettingsAndPersist(patch, { optimistic: false })
      .then(() => refreshComputerState(environmentId))
      .catch((cause: unknown) => setError(computerErrorText(cause)))
      .finally(() => setPending(false));
  };
  const search = useContext(SettingsSearchRowContext);
  const target =
    search && linkedName ? (
      <span className="break-words text-xs text-muted-foreground">
        On <bdi>{linkedName}</bdi>
      </span>
    ) : null;
  return { trusted, state, settings: server.settings, target, error, pending, write };
}

function SettingError({ error }: { readonly error: string | null }) {
  return error === null ? null : (
    <span className="text-destructive-foreground" role="alert">
      {error}
    </span>
  );
}

export function InspectWindowsRow() {
  const { settings, trusted, state, target, error, pending, write } = useComputerSetting();
  const { enableWindowsAppInspection: on, enableWindowsAppInteraction: interaction } = settings;
  return (
    <SettingsRow
      place="computer.enableWindows"
      status={
        error ? (
          <SettingError error={error} />
        ) : (
          <span className="text-xs text-muted-foreground">
            {!state
              ? "Checking helper"
              : state.windowsHelperReady
                ? "Helper ready"
                : "Helper unavailable. Check again or restart Threadlines without administrator privileges."}
          </span>
        )
      }
      control={
        <>
          <Switch
            aria-label="Inspect Windows apps"
            checked={on}
            disabled={!trusted || pending || (!on && !state?.windowsHelperReady)}
            onCheckedChange={(checked) =>
              write({
                enableWindowsAppInspection: Boolean(checked),
                ...(!checked && interaction ? { enableWindowsAppInteraction: false } : {}),
                ...(!checked && settings.enableWindowsAppLaunch
                  ? { enableWindowsAppLaunch: false }
                  : {}),
                ...(!checked && settings.enableWindowsForegroundControl
                  ? { enableWindowsForegroundControl: false }
                  : {}),
              })
            }
          />
          {target}
        </>
      }
    />
  );
}

export function InteractWindowsRow() {
  const { settings, trusted, state, target, error, pending, write } = useComputerSetting();
  const { enableWindowsAppInspection: inspection, enableWindowsAppInteraction: on } = settings;
  const hint = !inspection
    ? "Turn on Inspect Windows apps first."
    : state && !state.windowsInteractionReady
      ? "Interaction is unavailable. Select Check again to retry."
      : null;
  return (
    <SettingsRow
      place="computer.enableWindowsInteraction"
      status={
        error ? (
          <SettingError error={error} />
        ) : hint ? (
          <span className="text-xs text-muted-foreground">{hint}</span>
        ) : null
      }
      control={
        <>
          <Switch
            aria-label="Interact with Windows apps"
            checked={on}
            disabled={
              !trusted || pending || (!on && (!inspection || !state?.windowsInteractionReady))
            }
            onCheckedChange={(checked) =>
              write({
                enableWindowsAppInteraction: Boolean(checked),
                ...(!checked && settings.enableWindowsForegroundControl
                  ? { enableWindowsForegroundControl: false }
                  : {}),
              })
            }
          />
          {target}
        </>
      }
    />
  );
}

export function WindowsLaunchRow() {
  const { settings, trusted, state, target, error, pending, write } = useComputerSetting();
  const on = settings.enableWindowsAppLaunch;
  const hint = !settings.enableWindowsAppInspection
    ? "Turn on inspection to launch apps."
    : !state
      ? "Checking helper"
      : !state.windowsLaunchReady
        ? "App launching is unavailable. Select Check again to retry."
        : null;
  return (
    <SettingsRow
      place="computer.enableWindowsLaunch"
      status={
        error ? (
          <SettingError error={error} />
        ) : hint ? (
          <span className="text-xs text-muted-foreground">{hint}</span>
        ) : null
      }
      control={
        <>
          <Switch
            aria-label="Launch Windows apps"
            checked={on}
            disabled={!trusted || pending || (!on && hint !== null)}
            onCheckedChange={(checked) => write({ enableWindowsAppLaunch: Boolean(checked) })}
          />
          {target}
        </>
      }
    />
  );
}

export function WindowsForegroundRow() {
  const { settings, trusted, state, target, error, pending, write } = useComputerSetting();
  const on = settings.enableWindowsForegroundControl;
  const hint =
    !settings.enableWindowsAppInspection || !settings.enableWindowsAppInteraction
      ? "Turn on inspection and interaction first."
      : !state
        ? "Checking helper"
        : !state.windowsForegroundReady
          ? "Mouse and keyboard control is unavailable. Select Check again to retry."
          : null;
  return (
    <SettingsRow
      place="computer.enableWindowsForeground"
      status={
        error ? (
          <SettingError error={error} />
        ) : hint ? (
          <span className="text-xs text-muted-foreground">{hint}</span>
        ) : null
      }
      control={
        <>
          <Switch
            aria-label="Use mouse and keyboard in Windows apps"
            checked={on}
            disabled={!trusted || pending || (!on && hint !== null)}
            onCheckedChange={(checked) =>
              write({ enableWindowsForegroundControl: Boolean(checked) })
            }
          />
          {target}
        </>
      }
    />
  );
}

const WINDOWS_ACCESS_LABELS = {
  snapshot: "Inspect and capture",
  interact: "Background interaction",
  foreground: "Mouse and keyboard",
};

function WindowsAllowedApps() {
  const { settings, trusted, error, pending, write } = useComputerSetting();
  const apps = settings.windowsAllowedApps;
  if (!apps?.length) return null;
  return (
    <div className="space-y-2 px-4 py-3 text-sm">
      <p className="font-medium">Always allowed apps</p>
      {apps.map((app) => (
        <div key={app.bundleId} className="flex items-center justify-between gap-3 py-1">
          <div className="min-w-0 wrap-anywhere">
            <p>
              <bdi>{app.appName}</bdi>
            </p>
            <p className="text-xs text-muted-foreground">
              Verified publisher · <bdi>{app.publisher}</bdi>
            </p>
            <p className="text-xs text-muted-foreground">{WINDOWS_ACCESS_LABELS[app.access]}</p>
          </div>
          <Button
            size="xs"
            variant="destructive-outline"
            aria-label={`Remove ${app.appName}`}
            disabled={!trusted || pending}
            onClick={() => write({ removeWindowsAllowedApp: app.bundleId })}
          >
            Remove
          </Button>
        </div>
      ))}
      {error ? <SettingError error={error} /> : null}
    </div>
  );
}

function WindowsBlockedApps() {
  const { settings, trusted, error, pending, write } = useComputerSetting();
  const { windowsBlockedApps: apps } = settings;
  if (!apps.length) return null;
  return (
    <div className="px-4 py-3 text-sm">
      <p className="font-medium">Blocked apps</p>
      {apps.map((app) => (
        <div key={app.bundleId} className="flex items-center justify-between gap-3 py-1">
          <span className="min-w-0 truncate">{app.appName}</span>
          <Button
            size="xs"
            variant="outline"
            disabled={!trusted || pending}
            onClick={() =>
              write({ windowsBlockedApps: apps.filter((a) => a.bundleId !== app.bundleId) })
            }
          >
            Unblock
          </Button>
        </div>
      ))}
      {error ? <SettingError error={error} /> : null}
    </div>
  );
}

function ApprovalRow({
  place,
}: {
  readonly place:
    | "computer.windowsApprovals"
    | "computer.macApprovals"
    | "computer.chromeApprovals";
}) {
  const { settings, trusted, target, error, pending, write } = useComputerSetting();
  const chrome = place === "computer.chromeApprovals";
  const key = chrome ? "chromeApprovalMode" : "computerAppApprovalMode";
  const ask = chrome ? "Ask per tab" : "Ask per app";
  return (
    <SettingsRow
      place={place}
      status={error === null ? undefined : <SettingError error={error} />}
      control={
        <>
          <Select
            value={settings[key]}
            disabled={!trusted || pending}
            onValueChange={(value) => {
              if (value === "ask" || value === "always") write({ [key]: value });
            }}
          >
            <SelectTrigger
              className="w-full sm:w-44"
              aria-label={chrome ? "Chrome approvals" : "App approvals"}
            >
              <SelectValue>{settings[key] === "always" ? "Always allow" : ask}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="ask">{ask}</SelectItem>
              <SelectItem value="always">Always allow</SelectItem>
            </SelectPopup>
          </Select>
          {target}
        </>
      }
    />
  );
}

export function WindowsApprovalsRow() {
  return <ApprovalRow place="computer.windowsApprovals" />;
}

export function MacApprovalsRow() {
  return <ApprovalRow place="computer.macApprovals" />;
}

export function ChromeApprovalsRow() {
  return <ApprovalRow place="computer.chromeApprovals" />;
}

export function ControlMacAppsRow() {
  const { settings, trusted, error, pending, write } = useComputerSetting();
  const { enableComputerUse: on } = settings;
  return (
    <SettingsRow
      place="computer.enableMac"
      status={error === null ? undefined : <SettingError error={error} />}
      control={
        <Switch
          checked={on}
          disabled={!trusted || pending}
          onCheckedChange={(checked) => write({ enableComputerUse: Boolean(checked) })}
          aria-label="Control Mac apps"
        />
      }
    />
  );
}

export function ControlRealChromeRow() {
  const { settings, trusted, target, error, pending, write } = useComputerSetting();
  const { enableChromeControl: on } = settings;
  return (
    <SettingsRow
      place="computer.enableChrome"
      status={error === null ? undefined : <SettingError error={error} />}
      control={
        <>
          <Switch
            checked={on}
            disabled={!trusted || pending}
            onCheckedChange={(checked) => write({ enableChromeControl: Boolean(checked) })}
            aria-label="Control real Chrome"
          />
          {target}
        </>
      }
    />
  );
}

const PERMISSION_BADGE: Record<
  ComputerPermissionStatus,
  { readonly label: string; readonly variant: "success" | "warning" | "outline" }
> = {
  ready: { label: "Ready", variant: "success" },
  not_granted: { label: "Not granted", variant: "warning" },
  relaunch_required: { label: "Relaunch required", variant: "warning" },
  restricted: { label: "Restricted", variant: "outline" },
  unavailable: { label: "Unavailable", variant: "outline" },
};

/** One macOS permission: what it is for, whether it works, and the one step that fixes it. */
function PermissionRow({
  title,
  purpose,
  status,
  pane,
}: {
  readonly title: string;
  readonly purpose: string;
  readonly status: ComputerPermissionStatus;
  readonly pane: DesktopComputerPrivacyPane;
}) {
  const { openPrivacy, relaunch } = useLocalMacActions();
  const badge = PERMISSION_BADGE[status];
  let next: ReactNode = null;
  let control: ReactNode = null;
  switch (status) {
    case "not_granted":
      next = openPrivacy
        ? `Turn on Threadlines in System Settings › Privacy & Security › ${title}.`
        : `On the Mac, turn on Threadlines in System Settings › Privacy & Security › ${title}.`;
      control = openPrivacy ? (
        <Button size="xs" variant="outline" onClick={() => void openPrivacy(pane)}>
          Open System Settings
        </Button>
      ) : null;
      break;
    case "relaunch_required":
      next = relaunch
        ? "macOS turns it on after Threadlines restarts."
        : "macOS turns it on after Threadlines restarts on the Mac.";
      control = relaunch ? (
        <Button size="xs" variant="outline" onClick={() => void relaunch()}>
          Quit and reopen
        </Button>
      ) : null;
      break;
    case "restricted":
      next = "Your organization's Mac settings don't allow it.";
      break;
    case "unavailable":
      next = "The Threadlines desktop app on this Mac checks it.";
      break;
    case "ready":
      break;
  }
  return (
    <SettingsRow
      title={title}
      description={purpose}
      data-computer-permission={pane}
      data-status={status}
      status={
        next !== null || (import.meta.env.DEV && status !== "ready") ? (
          <span className="space-y-0.5">
            {next !== null ? <span className="block">{next}</span> : null}
            {import.meta.env.DEV && status !== "ready" ? (
              <span className="block">In local development, macOS lists the app as Electron.</span>
            ) : null}
          </span>
        ) : undefined
      }
      control={
        <>
          <Badge variant={badge.variant} size="default">
            {badge.label}
          </Badge>
          {control}
        </>
      }
    />
  );
}

const CHROME_BADGE: Record<
  ChromeBrowserProbeEntry["status"],
  { readonly label: string; readonly variant: "success" | "warning" | "outline" }
> = {
  ready: { label: "Ready", variant: "success" },
  toggle_off: { label: "Turn on in browser", variant: "warning" },
  permission_denied: { label: "Needs folder access", variant: "warning" },
  invalid_port_file: { label: "Restart browser", variant: "warning" },
  not_installed: { label: "Not installed", variant: "outline" },
};

/** Each browser Threadlines looked for, and whether an agent could reach it now. */
function ChromeBrowserRows({
  mac,
  environmentId,
  browsers,
  connected,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly mac: boolean;
  readonly browsers: ReadonlyArray<ChromeBrowserProbeEntry>;
  readonly connected: ReadonlyArray<ConnectedChromeBrowser>;
}) {
  const { openPrivacy } = useLocalMacActions();
  const connectedIds = new Set(connected.map((browser) => browser.id));
  // A connection the checks didn't list (a custom browser) still gets its row and Disconnect.
  const unlisted = connected.filter(
    (browser) => !browsers.some((probed) => probed.id === browser.id),
  );
  if (browsers.length === 0 && unlisted.length === 0) {
    return <p className={cn(SETTINGS_GROUP_ROW_CLASS, NOTE_CLASS)}>Looking for browsers…</p>;
  }
  const installed = browsers.filter((browser) => browser.status !== "not_installed");
  const missing = browsers.filter(
    (browser) => browser.status === "not_installed" && !connectedIds.has(browser.id),
  );
  return (
    <>
      {unlisted.map((browser) => (
        <ConnectedBrowserRow key={browser.id} environmentId={environmentId} browser={browser} />
      ))}
      {installed.map((browser) => {
        if (connectedIds.has(browser.id)) {
          return (
            <ConnectedBrowserRow key={browser.id} environmentId={environmentId} browser={browser} />
          );
        }
        const badge = CHROME_BADGE[browser.status];
        const page = REMOTE_DEBUGGING_PAGE[browser.id];
        let description: string;
        let control: ReactNode = null;
        switch (browser.status) {
          case "ready":
            description = `Remote debugging is on. When an agent connects, ${browser.label} asks you to allow remote debugging without naming Threadlines. Click Allow there to connect.`;
            break;
          case "toggle_off":
            description = `Open ${page} in ${browser.label} and turn on remote debugging.`;
            control = (
              <Button
                size="xs"
                variant="outline"
                onClick={() => void copyWithNotice(page, "address")}
              >
                Copy address
              </Button>
            );
            break;
          case "permission_denied":
            if (!mac) {
              description = `Check that your Windows account can read the ${browser.label} profile folder.`;
              break;
            }
            description = openPrivacy
              ? `macOS kept Threadlines from reading ${browser.label}'s folder. Allow it under Files & Folders.`
              : `macOS kept Threadlines from reading ${browser.label}'s folder. Allow it under Files & Folders on the Mac.`;
            control = openPrivacy ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => void openPrivacy("files_and_folders")}
              >
                Open System Settings
              </Button>
            ) : null;
            break;
          default:
            description = `${browser.label} left an old connection file. Quit and reopen ${browser.label}.`;
            break;
        }
        return (
          <SettingsRow
            key={browser.id}
            title={browser.label}
            description={description}
            data-chrome-browser={browser.id}
            data-status={browser.status}
            status={
              browser.detail ? <span className="break-words">{browser.detail}</span> : undefined
            }
            control={
              <>
                <Badge variant={badge.variant} size="default">
                  {badge.label}
                </Badge>
                {control}
              </>
            }
          />
        );
      })}
      {installed.length === 0 && unlisted.length === 0 ? (
        <p className={cn(SETTINGS_GROUP_ROW_CLASS, NOTE_CLASS)}>
          No Chrome, Brave or Edge on this computer.
        </p>
      ) : missing.length > 0 ? (
        <p className={cn(SETTINGS_GROUP_ROW_CLASS, NOTE_CLASS)} data-testid="chrome-not-installed">
          Not installed: {missing.map((browser) => browser.label).join(", ")}
        </p>
      ) : null}
    </>
  );
}

/**
 * A browser Threadlines holds a connection to: Connected, and Disconnect,
 * which closes it and ends any tab shared through it. Open to any client,
 * like Stop: closing never needs trust.
 */
function ConnectedBrowserRow({
  environmentId,
  browser,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly browser: ConnectedChromeBrowser;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const disconnect = () => {
    if (environmentId === null) return;
    setPending(true);
    setError(null);
    disconnectChromeControl(environmentId, browser.id)
      // The row turns back into the browser's readiness once the computer says it closed.
      .catch((cause: unknown) => setError(computerErrorText(cause)))
      .finally(() => setPending(false));
  };
  return (
    <SettingsRow
      title={browser.label}
      description={`Threadlines stays connected for 15 minutes after a task ends, so ${browser.label} doesn't ask again. Disconnect, Stop all, turning this off, sleep or quitting closes it.`}
      data-chrome-browser={browser.id}
      data-status="connected"
      status={error === null ? undefined : <SettingError error={error} />}
      control={
        <>
          <Badge variant="success" size="default">
            Connected
          </Badge>
          <Button
            size="xs"
            variant="outline"
            disabled={pending || environmentId === null}
            onClick={disconnect}
          >
            {pending ? <Spinner className="size-3.5" /> : null}
            Disconnect
          </Button>
        </>
      }
    />
  );
}

/** Always allowed and blocked apps, by bundle identifier. */
type AppListError =
  | { readonly target: "add_blocked"; readonly message: string }
  | {
      readonly target: "row";
      readonly list: "always_allowed" | "blocked";
      readonly bundleId: string;
      readonly message: string;
    };

function AppPermissionsSection({
  environmentId,
  trusted,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly trusted: boolean;
}) {
  const allowed = useSettings((settings) => settings.computerAlwaysAllowedApps);
  const blocked = useSettings((settings) => settings.computerBlockedApps);
  const [error, setError] = useState<AppListError | null>(null);
  const [pending, setPending] = useState(false);
  const [draft, setDraft] = useState("");
  const [draftError, setDraftError] = useState<string | null>(null);

  const mutateList = (input: {
    readonly list: "always_allowed" | "blocked";
    readonly operation: "add" | "remove";
    readonly bundleId: string;
    readonly onAccepted?: () => void;
  }) => {
    if (environmentId === null) return;
    const settingsBefore = getServerConfig()?.settings;
    setPending(true);
    setError(null);
    updateComputerAppList(environmentId, {
      list: input.list,
      operation: input.operation,
      bundleId: input.bundleId,
    })
      .then((next) => {
        const current = getServerConfig()?.settings;
        // Skip applying the RPC snapshot if a newer server settingsUpdated push
        // already landed while this request was in flight.
        if (current !== undefined && current === settingsBefore) {
          applySettingsUpdated({
            ...current,
            computerAlwaysAllowedApps: next.computerAlwaysAllowedApps,
            computerBlockedApps: next.computerBlockedApps,
          });
        }
        input.onAccepted?.();
      })
      .catch((cause: unknown) => {
        const message = computerErrorText(cause);
        setError(
          input.operation === "add" && input.list === "blocked"
            ? { target: "add_blocked", message }
            : { target: "row", list: input.list, bundleId: input.bundleId, message },
        );
      })
      .finally(() => setPending(false));
  };

  const block = (event: FormEvent) => {
    event.preventDefault();
    const bundleId = draft.trim();
    if (!BUNDLE_ID_PATTERN.test(bundleId)) {
      setDraftError("Enter a bundle ID, like com.example.App.");
      return;
    }
    setDraftError(null);
    mutateList({
      list: "blocked",
      operation: "add",
      bundleId,
      onAccepted: () => setDraft(""),
    });
  };

  const blockedHeaderError = draftError ?? (error?.target === "add_blocked" ? error.message : null);

  return (
    <SettingsSection place="computer.apps" bare>
      <div className="flex flex-col gap-3">
        <SettingsGroup data-testid="computer-always-allowed">
          <SettingsRow place="computer.alwaysAllowed" />
          {allowed.map((bundleId) => (
            <BundleRow
              key={bundleId}
              bundleId={bundleId}
              disabled={!trusted || pending || environmentId === null}
              error={
                error?.target === "row" &&
                error.list === "always_allowed" &&
                error.bundleId === bundleId
                  ? error.message
                  : null
              }
              onRemove={() =>
                mutateList({
                  list: "always_allowed",
                  operation: "remove",
                  bundleId,
                })
              }
            />
          ))}
        </SettingsGroup>
        <SettingsGroup data-testid="computer-blocked">
          <SettingsRow
            place="computer.blocked"
            status={
              blockedHeaderError !== null ? <SettingError error={blockedHeaderError} /> : undefined
            }
            control={
              <form className="flex w-full items-center gap-2 sm:w-auto" onSubmit={block}>
                <Input
                  size="sm"
                  className="sm:w-52"
                  placeholder="com.example.App"
                  aria-label="Bundle ID to block"
                  value={draft}
                  disabled={!trusted}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    if (draftError !== null) setDraftError(null);
                  }}
                />
                <Button
                  size="xs"
                  variant="outline"
                  type="submit"
                  disabled={
                    !trusted || pending || environmentId === null || draft.trim().length === 0
                  }
                >
                  Block
                </Button>
              </form>
            }
          />
          {blocked.map((bundleId) => (
            <BundleRow
              key={bundleId}
              bundleId={bundleId}
              disabled={!trusted || pending || environmentId === null}
              error={
                error?.target === "row" && error.list === "blocked" && error.bundleId === bundleId
                  ? error.message
                  : null
              }
              onRemove={() =>
                mutateList({
                  list: "blocked",
                  operation: "remove",
                  bundleId,
                })
              }
            />
          ))}
          <p className={cn(SETTINGS_GROUP_ROW_CLASS, NOTE_CLASS)}>
            Password managers, Keychain Access, System Settings and Threadlines are always blocked.
            Use Chrome approvals to manage browser tabs.
          </p>
        </SettingsGroup>
      </div>
    </SettingsSection>
  );
}

function BundleRow({
  bundleId,
  disabled,
  error,
  onRemove,
}: {
  readonly bundleId: string;
  readonly disabled: boolean;
  readonly error: string | null;
  readonly onRemove: () => void;
}) {
  return (
    <div
      data-bundle-id={bundleId}
      className={cn(SETTINGS_GROUP_ROW_CLASS, "flex flex-col gap-1 px-3.5 py-2")}
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-foreground">
          {bundleId}
        </span>
        <Button
          size="xs"
          variant="destructive-outline"
          disabled={disabled}
          aria-label={`Remove ${bundleId}`}
          onClick={onRemove}
        >
          Remove
        </Button>
      </div>
      {error !== null ? <SettingError error={error} /> : null}
    </div>
  );
}
