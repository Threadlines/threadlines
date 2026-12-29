import type { AppPlace } from "@threadlines/shared/appPlaces";
import { placeById, placeRoute } from "@threadlines/shared/appPlaces";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

import { controlPlatform } from "../computer/controlPlatform";
import { useDictationStatus } from "../../dictation/dictationStatusStore";
import {
  usePrimaryEnvironmentDescriptor,
  usePrimaryEnvironmentId,
} from "../../environments/primary/context";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime";
import { isElectron } from "../../env";
import { usePrimarySessionAccess } from "../../hooks/useAuthAccess";
import { useComputerServerSettings } from "../../hooks/useComputerServerSettings";
import { useSettings } from "../../hooks/useSettings";
import { pushAlertsSupport, relayLinkOf, usePushAlertsStore } from "../../pushAlerts/pushAlerts";
import { useStore } from "../../store";
import {
  canSetDesktopBackgroundOptions,
  useDesktopBackgroundOptions,
} from "./desktopBackgroundOptions";
import { isRemotelyReachable } from "./connections/serverReach";
import { SUGGESTION_SETTINGS, isSuggestionDriverKind } from "../../lib/promptSuggestions";
import { deriveMaintainedProviderRows, isProviderRowEnabled } from "./providerEnablement";
import { isHostedStaticSettingsSectionPath } from "./settingsPaths";
import { selectSettingsSearchActive, useSettingsSearchStore } from "./settingsSearchStore";

/**
 * Which settings places are on screen here.
 * A page and the settings search ask the same question, so search counts and
 * results never include a row the page doesn't draw.
 */

type SettingsPageSpec = Extract<
  AppPlace,
  { readonly kind: "page"; readonly route: { readonly to: `/settings/${string}` } }
>;
type SettingsSectionSpec = Extract<
  AppPlace,
  { readonly kind: "section"; readonly parent: SettingsPageSpec["id"] }
>;
type SettingsRowSpec = Extract<
  AppPlace,
  { readonly kind: "row"; readonly parent: SettingsSectionSpec["id"] }
>;

export type SettingsPagePlaceId = SettingsPageSpec["id"];
export type SettingsSectionPlaceId = SettingsSectionSpec["id"];
export type SettingsRowPlaceId = SettingsRowSpec["id"];
/** Every place inside Settings: its pages, sections and rows. */
export type SettingsPlaceSearchId =
  | SettingsPagePlaceId
  | SettingsSectionPlaceId
  | SettingsRowPlaceId;

/** "phone" is the hosted phone app, which shows some pages differently. */
export type SettingsSurface = "full" | "phone";

/** Set by the settings layout from how the app was opened. */
export const SettingsSurfaceContext = createContext<SettingsSurface>("full");

export const useSettingsSurface = (): SettingsSurface => useContext(SettingsSurfaceContext);

/** What the rules below read: how Settings is shown, and live facts some rows depend on. */
export interface PlaceSignals {
  readonly phone: boolean;
  readonly desktopApp: boolean;
  readonly keepAwakeForTasks: boolean;
  readonly runInBackground: boolean;
  /** The desktop app can keep them; one that predates them can't. */
  readonly launchScripts: boolean;
  readonly dictationSupported: boolean;
  readonly dictationModelsDownloaded: boolean;
  /** Phone alerts work here and a paired computer can send them. */
  readonly alertsShown: boolean;
  readonly alertKindsShown: boolean;
  readonly owner: boolean;
  readonly outsideAgents: boolean;
  /** Other devices can reach this computer directly (the one-time link needs it). */
  readonly remotelyReachable: boolean;
  /** This computer keeps project briefs and notes. */
  readonly projectContext: boolean;
  /** This computer's server lets agents ask to read other chats (capability `chatReads`). */
  readonly chatReads: boolean;
  /** This computer's server supports configuring a custom worktrees directory. */
  readonly customWorktreesDirectory: boolean;
  /** This computer's server supports opt-in automatic cleanup of safe unused worktrees. */
  readonly worktreeStorage?: boolean;
  readonly automaticWorktreeCleanup: boolean;
  /** This computer's server keeps packages and build files under a size. */
  readonly worktreeBuildFilesLimit?: boolean;
  /** This computer's server supports scoped Agent Git rules. */
  readonly sourceControlAgentGitRules: boolean;
  /** This computer's server supports Jujutsu (jj) VCS repositories and settings. */
  readonly vcsJujutsu: boolean;
  /** This computer's server has devices (capability `devices`). */
  readonly devices: boolean;
  readonly windowsAppInspection?: boolean;
  readonly windowsAppInteraction?: boolean;
  readonly windowsAppLaunch?: boolean;
  readonly windowsForegroundControl?: boolean;
  readonly appApprovalsEnabled?: boolean;
  readonly chromeApprovalsEnabled?: boolean;
  readonly computerControl: ReturnType<typeof controlPlatform>;
  readonly suggestionProviders: ReadonlySet<string>;
}

/**
 * Places a page draws only sometimes. Everything else is always on its page,
 * except where the catalog's `appliesWhen` says desktop app only. Where a
 * page draws a place on a condition, it asks `ShownPlace`, so the two agree.
 */
const SHOWN_WHEN: Partial<Record<SettingsPlaceSearchId, (signals: PlaceSignals) => boolean>> = {
  // The section always shows (Play a sound is on every device); phone alerts only where they work.
  "general.alertsOnThisDevice": (s) => s.alertsShown,
  "general.alertNeedsYou": (s) => s.alertKindsShown,
  "general.alertFinished": (s) => s.alertKindsShown,
  "general.alertFailed": (s) => s.alertKindsShown,
  "general.alertsQuietAtComputer": (s) => s.alertKindsShown,
  // On a phone the panel covers the conversation, so it never opens itself.
  "general.agentsPanel": (s) => !s.phone,
  "threads.agentChatReading": (s) => s.chatReads,
  // A phone's keyboard has no Shift+Enter.
  "general.numberedLists": (s) => !s.phone,
  "sourceControl.panel": (s) => !s.phone,
  "sourceControl.openPanelByDefault": (s) => !s.phone,
  "sourceControl.jjBinaryPath": (s) => s.vcsJujutsu,
  "sourceControl.worktreesDirectory": (s) => s.customWorktreesDirectory,
  "sourceControl.worktreeStorage": (s) => s.worktreeStorage === true,
  "sourceControl.rebuildDependencies": (s) => s.worktreeStorage === true,
  "sourceControl.buildFilesLimit": (s) => s.worktreeBuildFilesLimit === true,
  "sourceControl.autoCleanupWorktrees": (s) => s.automaticWorktreeCleanup,
  "sourceControl.autoCleanupWorktreesDeleteBranch": (s) => s.automaticWorktreeCleanup,
  "sourceControl.agentGitRules": (s) => s.sourceControlAgentGitRules,
  "sourceControl.agentGitCommits": (s) => s.sourceControlAgentGitRules,
  "sourceControl.agentGitPush": (s) => s.sourceControlAgentGitRules,
  "sourceControl.agentGitPullRequests": (s) => s.sourceControlAgentGitRules,
  "sourceControl.agentGitForcePush": (s) => s.sourceControlAgentGitRules,
  "sourceControl.agentGitTrailers": (s) => s.sourceControlAgentGitRules,
  "general.speechModel": (s) => s.dictationSupported,
  "general.holdToRecord": (s) => s.dictationSupported,
  "general.downloadedModels": (s) => s.dictationSupported && s.dictationModelsDownloaded,
  "general.keepAwakeForScheduledTasks": (s) => !s.phone && s.keepAwakeForTasks,
  "general.runInBackground": (s) => !s.phone && s.runInBackground,
  "general.launchScripts": (s) => s.launchScripts,
  "general.clearBrowserData": (s) => !s.phone,
  "general.phoneSettings": (s) => s.phone,
  "settings.keybindings": (s) => !s.phone,
  "connections.thisComputer": (s) => !s.phone,
  "connections.devices": (s) => !s.phone,
  "connections.connectDevice": (s) => !s.phone && s.owner,
  "connections.agents": (s) => !s.phone && s.owner && s.outsideAgents,
  "connections.agentsUsingThis": (s) => !s.phone && s.owner && s.outsideAgents,
  "connections.agentAddress": (s) => !s.phone && s.owner && s.outsideAgents,
  "connections.connectAgent": (s) => !s.phone && s.owner && s.outsideAgents,
  "connections.threadlinesCommand": (s) => !s.phone && s.owner && s.outsideAgents,
  "connections.assistants": (s) => !s.phone && s.owner && s.outsideAgents,
  "connections.assistantsUsingThis": (s) => !s.phone && s.owner && s.outsideAgents,
  "connections.assistantAddress": (s) => !s.phone && s.owner && s.outsideAgents,
  "connections.addAssistant": (s) => !s.phone && s.owner && s.outsideAgents,
  "connections.assistantAlerts": (s) => !s.phone && s.owner && s.outsideAgents,
  "connections.options": (s) => !s.phone && s.owner,
  "connections.sameNetwork": (s) => !s.phone && s.owner,
  "connections.tailscale": (s) => !s.phone && s.owner,
  "connections.oneTimeLink": (s) => !s.phone && s.owner && s.remotelyReachable,
  "instructions.notesMode": (s) => s.projectContext,
  "abilities.projectNotes": (s) => s.projectContext,
  "worktrees.cleanup": (s) => s.automaticWorktreeCleanup,
  // The phone app has no Devices page; a server without devices draws only a note there.
  "settings.devices": (s) => !s.phone && s.devices,
  "devices.simulators": (s) => !s.phone && s.devices,
  "devices.enable": (s) => !s.phone && s.devices,
  "devices.agentAccess": (s) => !s.phone && s.devices,
  "devices.tools": (s) => !s.phone && s.devices,
  // Both desktops offer Chrome. Only Macs offer native app control.
  "settings.computer": (s) => s.computerControl !== null,
  "computer.windowsApprovals": (s) =>
    s.computerControl === "windows" &&
    s.windowsAppInspection === true &&
    s.appApprovalsEnabled === true,
  "computer.macApprovals": (s) => s.computerControl === "darwin" && s.appApprovalsEnabled === true,
  "computer.chromeApprovals": (s) =>
    s.computerControl !== null && s.chromeApprovalsEnabled === true,
  "computer.windows": (s) => s.computerControl === "windows" && s.windowsAppInspection === true,
  "computer.enableWindowsLaunch": (s) =>
    s.computerControl === "windows" &&
    s.windowsAppInspection === true &&
    s.windowsAppLaunch === true,
  "computer.enableWindowsInteraction": (s) =>
    s.computerControl === "windows" &&
    s.windowsAppInspection === true &&
    s.windowsAppInteraction === true,
  "computer.enableWindowsForeground": (s) =>
    s.computerControl === "windows" &&
    s.windowsAppInspection === true &&
    s.windowsAppInteraction === true &&
    s.windowsForegroundControl === true,
  "computer.enableWindows": (s) =>
    s.computerControl === "windows" && s.windowsAppInspection === true,
  "computer.mac": (s) => s.computerControl === "darwin",
  "computer.enableMac": (s) => s.computerControl === "darwin",
  "computer.chrome": (s) => s.computerControl !== null,
  "computer.enableChrome": (s) => s.computerControl !== null,
  "computer.apps": (s) => s.computerControl === "darwin",
  "computer.alwaysAllowed": (s) => s.computerControl === "darwin",
  "computer.blocked": (s) => s.computerControl === "darwin",
  // Providers › Suggestions: only providers the user currently has turned on.
  "providers.suggestions": (s) => s.suggestionProviders.size > 0,
  "providers.claudeSuggestions": (s) => s.suggestionProviders.has("claudeAgent"),
  "providers.codexSuggestions": (s) => s.suggestionProviders.has("codex"),
  "providers.antigravitySuggestions": (s) => s.suggestionProviders.has("antigravity"),
  "providers.piSuggestions": (s) => s.suggestionProviders.has("pi"),
  "providers.museSuggestions": (s) => s.suggestionProviders.has("muse"),
  "providers.fxSuggestions": (s) => s.suggestionProviders.has("fx"),
  "providers.acpRegistrySuggestions": (s) => s.suggestionProviders.has("acpRegistry"),
  "providers.codexMeteredSuggestions": (s) => s.suggestionProviders.has("codex"),
  "providers.opencodeMeteredSuggestions": (s) => s.suggestionProviders.has("opencode"),
  "providers.opencodeSuggestions": (s) => s.suggestionProviders.has("opencode"),
  // Providers › Claude: settings in the Claude card, shown while Claude is on.
  "providers.claude": (s) => s.suggestionProviders.has("claudeAgent"),
  "threads.claudeWorkflowSize": (s) => s.suggestionProviders.has("claudeAgent"),
  "threads.claudeCodeMode": (s) => s.suggestionProviders.has("claudeAgent"),
};

/**
 * Without the settings layout around them (a lone panel in a test), places
 * answer from what is known without asking: rows that depend on live facts
 * still check those themselves.
 */
export const STATIC_SIGNALS: PlaceSignals = {
  phone: false,
  desktopApp: isElectron,
  keepAwakeForTasks: true,
  runInBackground: true,
  launchScripts: true,
  dictationSupported: true,
  dictationModelsDownloaded: true,
  alertsShown: true,
  alertKindsShown: true,
  owner: true,
  outsideAgents: true,
  remotelyReachable: true,
  projectContext: true,
  chatReads: true,
  customWorktreesDirectory: true,
  worktreeStorage: true,
  automaticWorktreeCleanup: true,
  worktreeBuildFilesLimit: true,
  sourceControlAgentGitRules: true,
  vcsJujutsu: true,
  devices: true,
  computerControl: "darwin",
  appApprovalsEnabled: true,
  chromeApprovalsEnabled: true,
  suggestionProviders: new Set(Object.keys(SUGGESTION_SETTINGS)),
};

const PlaceSignalsContext = createContext<PlaceSignals | null>(null);

/**
 * Whether the desktop app's computer is reachable from other devices, read
 * from the desktop app each time a search starts (Connections can change it
 * in between). Unknown, so not offered, until this search's read answers.
 * `search` numbers the host's searches: Settings counts them, the palette
 * uses its opening.
 */
function useDesktopReach(enabled: boolean, search: number): boolean {
  const [answer, setAnswer] = useState<{
    readonly search: number;
    readonly reachable: boolean;
  } | null>(null);
  useEffect(() => {
    const bridge = window.desktopBridge;
    if (!enabled || bridge === undefined) return;
    let cancelled = false;
    void Promise.all([bridge.getServerExposureState(), bridge.getAdvertisedEndpoints()])
      .then(([state, endpoints]) => {
        if (cancelled) return;
        setAnswer({
          search,
          reachable: isRemotelyReachable({
            networkAccessible: state.mode === "network-accessible",
            endpoints,
          }),
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [enabled, search]);
  return enabled && answer?.search === search && answer.reachable;
}

/** What a host of the settings search tells the rules: is a search showing, and which one. */
export interface SettingsSearchHost {
  readonly searchActive: boolean;
  /** Changes for each new search, so facts read per search are read again. */
  readonly searchSession: number;
}

function useEnabledSuggestionProviders() {
  const providers = useSettings((settings) => settings.providers);
  const providerInstances = useSettings((settings) => settings.providerInstances);
  return useMemo(() => {
    const rows = deriveMaintainedProviderRows({ providers, providerInstances });
    const enabled = new Set<string>();
    for (const row of rows) {
      if (isProviderRowEnabled(row) && isSuggestionDriverKind(row.driver)) enabled.add(row.driver);
    }
    return enabled;
  }, [providerInstances, providers]);
}

// Keep search, the panel and its writes on the same PC when a Windows thread is active.
export function useComputerSettingsDescriptor() {
  const primary = usePrimaryEnvironmentDescriptor();
  const active = useStore((state) => state.activeEnvironmentId);
  const linked = useSavedEnvironmentRuntimeStore((state) => {
    if (!active || active === primary?.environmentId) return null;
    const runtime = state.byId[active];
    return runtime?.descriptor ?? runtime?.serverConfig?.environment ?? null;
  });
  return linked?.platform.os === "windows" ? linked : primary;
}

function usePlaceSignals(phone: boolean, host: SettingsSearchHost): PlaceSignals {
  const background = useDesktopBackgroundOptions();
  const dictation = useDictationStatus(usePrimaryEnvironmentId());
  const alertsEnabled = usePushAlertsStore((state) => state.enabled);
  const alertsPermission = usePushAlertsStore((state) => state.permission);
  const alertComputers = useSavedEnvironmentRegistryStore(
    (state) => Object.values(state.byId).filter((record) => relayLinkOf(record) !== null).length,
  );
  const { role, authPolicy } = usePrimarySessionAccess(!phone);
  const desktopReach = useDesktopReach(
    isElectron && !phone && role === "owner" && host.searchActive,
    host.searchSession,
  );
  const primaryDescriptor = usePrimaryEnvironmentDescriptor();
  const activeEnvironmentId = useStore((state) => (phone ? state.activeEnvironmentId : null));
  const activeSavedDescriptor = useSavedEnvironmentRuntimeStore((state) => {
    if (!phone || !activeEnvironmentId) return null;
    const runtime = state.byId[activeEnvironmentId];
    if (
      runtime?.connectionState !== "connected" ||
      runtime.serverConfig === null ||
      runtime.serverConfigStale
    ) {
      return null;
    }
    return runtime.descriptor ?? runtime.serverConfig.environment ?? null;
  });
  const effectiveDescriptor = phone
    ? (primaryDescriptor ?? activeSavedDescriptor)
    : primaryDescriptor;
  const capabilities = effectiveDescriptor?.capabilities;
  const outsideAgents = capabilities?.outsideAgents === true;
  const projectContext = capabilities?.projectContext === true;
  const chatReads = capabilities?.chatReads === true;
  const customWorktreesDirectory = capabilities?.customWorktreesDirectory === true;
  const worktreeStorage = capabilities?.worktreeStorage === true;
  const automaticWorktreeCleanup = capabilities?.automaticWorktreeCleanup === true;
  const worktreeBuildFilesLimit = capabilities?.worktreeBuildFilesLimit === true;
  const sourceControlAgentGitRules = capabilities?.sourceControlAgentGitRules === true;
  const vcsJujutsu = capabilities?.vcsJujutsu === true;
  const devices = capabilities?.devices === true;
  const computer = useComputerSettingsDescriptor();
  const computerControl = controlPlatform(computer);
  const { settings: computerSettings } = useComputerServerSettings(computer?.environmentId ?? null);
  const appApprovalsEnabled =
    computerControl === "windows"
      ? computerSettings.enableWindowsAppInspection
      : computerSettings.enableComputerUse;
  const chromeApprovalsEnabled = computerSettings.enableChromeControl;
  const windowsAppLaunch = computer?.capabilities.windowsAppLaunch === true;
  const windowsForegroundControl = computer?.capabilities.windowsForegroundControl === true;
  const windowsAppInteraction = computer?.capabilities.windowsAppInteraction === true;
  const windowsAppInspection = computer?.capabilities.windowsAppInspection === true;
  const alertsSupport = pushAlertsSupport();
  const alertsShown = alertsSupport !== "unsupported" && alertComputers > 0;
  const canSetBackground = background !== null && canSetDesktopBackgroundOptions();
  const suggestionProviders = useEnabledSuggestionProviders();
  return useMemo(
    () => ({
      phone,
      desktopApp: isElectron,
      keepAwakeForTasks: canSetBackground,
      runInBackground: canSetBackground && background.runInBackgroundSupported,
      launchScripts: window.desktopBridge?.getLaunchScripts !== undefined,
      dictationSupported: dictation?.runtime.supported !== false,
      dictationModelsDownloaded: (dictation?.models ?? []).some((model) => model.state === "ready"),
      alertsShown,
      alertKindsShown:
        alertsShown &&
        alertsSupport === "supported" &&
        alertsEnabled &&
        alertsPermission === "granted",
      owner: role === "owner",
      outsideAgents,
      remotelyReachable: isElectron ? desktopReach : authPolicy === "remote-reachable",
      projectContext,
      chatReads,
      customWorktreesDirectory,
      worktreeStorage,
      automaticWorktreeCleanup,
      worktreeBuildFilesLimit,
      sourceControlAgentGitRules,
      vcsJujutsu,
      devices,
      computerControl,
      appApprovalsEnabled,
      chromeApprovalsEnabled,
      windowsAppInspection,
      windowsAppInteraction,
      windowsAppLaunch,
      windowsForegroundControl,
      suggestionProviders,
    }),
    [
      alertsEnabled,
      alertsPermission,
      alertsShown,
      alertsSupport,
      authPolicy,
      worktreeStorage,
      automaticWorktreeCleanup,
      worktreeBuildFilesLimit,
      background,
      canSetBackground,
      suggestionProviders,
      computerControl,
      appApprovalsEnabled,
      chromeApprovalsEnabled,
      windowsAppInspection,
      windowsAppInteraction,
      windowsAppLaunch,
      windowsForegroundControl,
      customWorktreesDirectory,
      desktopReach,
      devices,
      dictation,
      outsideAgents,
      phone,
      projectContext,
      chatReads,
      role,
      sourceControlAgentGitRules,
      vcsJujutsu,
    ],
  );
}

/** Whether a place is on screen under these facts. */
export function placeShown(signals: PlaceSignals, id: SettingsPlaceSearchId): boolean {
  const place = placeById(id);
  if ("appliesWhen" in place && place.appliesWhen === "desktop" && !signals.desktopApp) {
    return false;
  }
  // The phone app opens only its own pages; anything else would land on General.
  if (signals.phone && !isHostedStaticSettingsSectionPath(placeRoute(id).to)) {
    return false;
  }
  return SHOWN_WHEN[id]?.(signals) ?? true;
}

/**
 * Which settings places exist here, for a host of the settings search:
 * Settings (through SettingsAvailabilityProvider) and the command palette,
 * which asks with the same inputs so it never offers a row Settings hides.
 */
export function useSettingsAvailability(
  surface: SettingsSurface,
  host: SettingsSearchHost,
): { readonly signals: PlaceSignals; readonly shown: (id: SettingsPlaceSearchId) => boolean } {
  const signals = usePlaceSignals(surface === "phone", host);
  const shown = useCallback((id: SettingsPlaceSearchId) => placeShown(signals, id), [signals]);
  return { signals, shown };
}

/** The settings search as Settings hosts it: its own store says what is being searched. */
export function useSettingsStoreSearchHost(): SettingsSearchHost {
  const searchActive = useSettingsSearchStore(selectSettingsSearchActive);
  const searchSession = useSettingsSearchStore((state) => state.searchesStarted);
  return useMemo(() => ({ searchActive, searchSession }), [searchActive, searchSession]);
}

/**
 * How Settings is shown and the live facts its places depend on, gathered
 * once for everything inside (the settings layout mounts it), so a page full
 * of places doesn't ask the server once per row.
 */
export function SettingsAvailabilityProvider({
  surface,
  host,
  children,
}: {
  readonly surface: SettingsSurface;
  readonly host: SettingsSearchHost;
  readonly children: ReactNode;
}) {
  const { signals } = useSettingsAvailability(surface, host);
  return (
    <SettingsSurfaceContext.Provider value={surface}>
      <PlaceSignalsContext.Provider value={signals}>{children}</PlaceSignalsContext.Provider>
    </SettingsSurfaceContext.Provider>
  );
}

/** Answers whether a settings place is on screen here; follows the live facts. */
export function useSettingsPlaceShown(): (id: SettingsPlaceSearchId) => boolean {
  const fromProvider = useContext(PlaceSignalsContext);
  const fallbackProviders = useEnabledSuggestionProviders();
  // The nearest surface wins: a page drawn as the phone's says so itself.
  const phone = useSettingsSurface() === "phone";
  const signals = useMemo(() => {
    const base =
      fromProvider ??
      ({ ...STATIC_SIGNALS, suggestionProviders: fallbackProviders } satisfies PlaceSignals);
    return base.phone === phone ? base : { ...base, phone };
  }, [fallbackProviders, fromProvider, phone]);
  return useCallback((id) => placeShown(signals, id), [signals]);
}

/** Draws its children only where `place` is on screen (see SHOWN_WHEN). */
export function ShownPlace({
  place,
  children,
}: {
  readonly place: SettingsPlaceSearchId;
  readonly children: ReactNode;
}) {
  return useSettingsPlaceShown()(place) ? children : null;
}
