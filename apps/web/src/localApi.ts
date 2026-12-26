import type { ContextMenuItem, LocalApi } from "@threadlines/contracts";

import { resetGitStatusStateForTests } from "./lib/gitStatusState";
import { resetSourceControlDiscoveryStateForTests } from "./lib/sourceControlDiscoveryState";
import { resetRequestLatencyStateForTests } from "./rpc/requestLatencyState";
import { resetServerStateForTests } from "./rpc/serverState";
import { resetWsConnectionStateForTests } from "./rpc/wsConnectionState";
import {
  readBackendEnvironmentConnection,
  resetEnvironmentServiceForTests,
  resetSavedEnvironmentRegistryStoreForTests,
  resetSavedEnvironmentRuntimeStoreForTests,
} from "./environments/runtime";
import { type WsRpcClient } from "./rpc/wsRpcClient";
import {
  readBrowserClientSettings,
  readBrowserSavedEnvironmentRegistry,
  readBrowserSavedEnvironmentSecret,
  removeBrowserSavedEnvironmentSecretLocked,
  subscribeBrowserClientSettings,
  updateBrowserClientSettings,
  writeBrowserSavedEnvironmentRegistry,
  writeBrowserSavedEnvironmentSecretLocked,
} from "./clientPersistenceStorage";

let cachedApi: LocalApi | undefined;

/** The menu a browser gets. The desktop app has the system's own and never loads it. */
const loadContextMenu = () => import("./contextMenuFallback");

/** Fetches it ahead of the first right click or long press; never rejects. */
export async function preloadContextMenu(): Promise<void> {
  if (!window.desktopBridge) await loadContextMenu().catch(() => undefined);
}

function unavailableLocalBackendError(): Error {
  return new Error("Local backend API is unavailable before a backend is paired.");
}

function createBrowserLocalApi(resolveRpcClient?: () => WsRpcClient | null): LocalApi {
  // Resolved per call, not captured: the hosted app's backend is whichever
  // computer is currently paired, and that can change while the app is open.
  const withClient = async <A>(run: (client: WsRpcClient) => Promise<A>): Promise<A> => {
    const client = resolveRpcClient?.() ?? null;
    if (!client) {
      throw unavailableLocalBackendError();
    }
    return run(client);
  };
  const withServer = <A>(run: (server: WsRpcClient["server"]) => Promise<A>): Promise<A> =>
    withClient((client) => run(client.server));

  return {
    dialogs: {
      pickFolder: async (options) => {
        if (!window.desktopBridge) return null;
        return window.desktopBridge.pickFolder(options);
      },
      confirm: async (message) => {
        if (window.desktopBridge) {
          return window.desktopBridge.confirm(message);
        }
        return window.confirm(message);
      },
    },
    shell: {
      openInEditor: (target, editor, workspaceRoot) =>
        withClient((client) =>
          client.shell.openInEditor({
            cwd: target,
            editor,
            // Some callers have no project and hold an empty folder, which
            // the server would reject as a whole request.
            ...(workspaceRoot?.trim() ? { workspaceRoot } : {}),
          }),
        ),
      openExternal: async (url) => {
        if (window.desktopBridge) {
          const opened = await window.desktopBridge.openExternal(url);
          if (!opened) {
            throw new Error("Unable to open link.");
          }
          return;
        }

        window.open(url, "_blank", "noopener,noreferrer");
      },
    },
    contextMenu: {
      show: async <T extends string>(
        items: readonly ContextMenuItem<T>[],
        position?: { x: number; y: number },
      ): Promise<T | null> => {
        if (window.desktopBridge) {
          return window.desktopBridge.showContextMenu(items, position) as Promise<T | null>;
        }
        const { showContextMenuFallback } = await loadContextMenu();
        return showContextMenuFallback(items, position);
      },
    },
    persistence: {
      getClientSettings: async () => {
        if (window.desktopBridge) {
          return window.desktopBridge.getClientSettings();
        }
        return readBrowserClientSettings();
      },
      updateClientSettings: async (patch) => {
        if (window.desktopBridge) {
          return window.desktopBridge.updateClientSettings(patch);
        }
        return updateBrowserClientSettings(patch);
      },
      subscribeClientSettings: (listener) =>
        window.desktopBridge
          ? window.desktopBridge.onClientSettingsChanged(listener)
          : subscribeBrowserClientSettings(listener),
      getSavedEnvironmentRegistry: async () => {
        if (window.desktopBridge) {
          return window.desktopBridge.getSavedEnvironmentRegistry();
        }
        return readBrowserSavedEnvironmentRegistry();
      },
      setSavedEnvironmentRegistry: async (records) => {
        if (window.desktopBridge) {
          return window.desktopBridge.setSavedEnvironmentRegistry(records);
        }
        writeBrowserSavedEnvironmentRegistry(records);
      },
      getSavedEnvironmentSecret: async (environmentId) => {
        if (window.desktopBridge) {
          return window.desktopBridge.getSavedEnvironmentSecret(environmentId);
        }
        return readBrowserSavedEnvironmentSecret(environmentId);
      },
      setSavedEnvironmentSecret: async (environmentId, secret) => {
        if (window.desktopBridge) {
          return window.desktopBridge.setSavedEnvironmentSecret(environmentId, secret);
        }
        return writeBrowserSavedEnvironmentSecretLocked(environmentId, secret);
      },
      removeSavedEnvironmentSecret: async (environmentId) => {
        if (window.desktopBridge) {
          return window.desktopBridge.removeSavedEnvironmentSecret(environmentId);
        }
        await removeBrowserSavedEnvironmentSecretLocked(environmentId);
      },
    },
    server: {
      getConfig: () => withServer((server) => server.getConfig()),
      refreshProviders: (input) =>
        withServer((server) =>
          input ? server.refreshProviders(input) : server.refreshProviders(),
        ),
      consumeProviderRateLimitResetCredit: (input) =>
        withServer((server) => server.consumeProviderRateLimitResetCredit(input)),
      setProviderDataSharing: (input) =>
        withServer((server) => server.setProviderDataSharing(input)),
      updateProvider: (input) => withServer((server) => server.updateProvider(input)),
      addProviderAccount: (input) => withServer((server) => server.addProviderAccount(input)),
      removeProviderAccount: (input) => withServer((server) => server.removeProviderAccount(input)),
      listAcpRegistryAgents: (input) => withServer((server) => server.listAcpRegistryAgents(input)),
      addAcpRegistryAgent: (input) => withServer((server) => server.addAcpRegistryAgent(input)),
      removeAcpRegistryAgent: (input) =>
        withServer((server) => server.removeAcpRegistryAgent(input)),
      resolveProviderUpdateBlockers: (input) =>
        withServer((server) => server.resolveProviderUpdateBlockers(input)),
      upsertKeybinding: (input) => withServer((server) => server.upsertKeybinding(input)),
      removeKeybinding: (input) => withServer((server) => server.removeKeybinding(input)),
      getSettings: () => withServer((server) => server.getSettings()),
      updateSettings: (patch) => withServer((server) => server.updateSettings(patch)),
      discoverSourceControl: () => withServer((server) => server.discoverSourceControl()),
      updateSourceControlTool: (input) =>
        withServer((server) => server.updateSourceControlTool(input)),
      getSourceControlSetup: () => withServer((server) => server.getSourceControlSetup()),
      startGitHubAuth: (input) => withServer((server) => server.startGitHubAuth(input)),
      cancelGitHubAuth: (input) => withServer((server) => server.cancelGitHubAuth(input)),
      switchGitHubAccount: (input) => withServer((server) => server.switchGitHubAccount(input)),
      startAzureDevOpsAuth: () => withServer((server) => server.startAzureDevOpsAuth()),
      cancelAzureDevOpsAuth: () => withServer((server) => server.cancelAzureDevOpsAuth()),
      signInAzureDevOpsPat: (input) => withServer((server) => server.signInAzureDevOpsPat(input)),
      signOutAzureDevOps: (input) => withServer((server) => server.signOutAzureDevOps(input)),
      signInSourceControlToken: (input) =>
        withServer((server) => server.signInSourceControlToken(input)),
      signOutSourceControlHost: (input) =>
        withServer((server) => server.signOutSourceControlHost(input)),
      saveBitbucketCredentials: (input) =>
        withServer((server) => server.saveBitbucketCredentials(input)),
      clearBitbucketCredentials: () => withServer((server) => server.clearBitbucketCredentials()),
      getReportProblemAccount: () => withServer((server) => server.getReportProblemAccount()),
      reportProblem: (input) => withServer((server) => server.reportProblem(input)),
      getRepositoryStarStatus: () => withServer((server) => server.getRepositoryStarStatus()),
      starRepository: (input) => withServer((server) => server.starRepository(input)),
      recordSetupEvent: (input) => withServer((server) => server.recordSetupEvent(input)),
      recordWhatsNewEvent: (input) => withServer((server) => server.recordWhatsNewEvent(input)),
      listRecentAgentFolders: () => withServer((server) => server.listRecentAgentFolders()),
      recordGitHubStarEvent: (input) => withServer((server) => server.recordGitHubStarEvent(input)),
      getTraceDiagnostics: () => withServer((server) => server.getTraceDiagnostics()),
      getProcessDiagnostics: () => withServer((server) => server.getProcessDiagnostics()),
      getProcessResourceHistory: (input) =>
        withServer((server) => server.getProcessResourceHistory(input)),
      getThreadCpuUsage: () => withServer((server) => server.getThreadCpuUsage()),
      signalProcess: (input) => withServer((server) => server.signalProcess(input)),
      resolveBackgroundRuns: (input) => withServer((server) => server.resolveBackgroundRuns(input)),
      stopBackgroundRun: (input) => withServer((server) => server.stopBackgroundRun(input)),
      getProviderExtensions: (input) => withServer((server) => server.getProviderExtensions(input)),
      startProviderExtensionMcpOAuth: (input) =>
        withServer((server) => server.startProviderExtensionMcpOAuth(input)),
      getProviderExtensionOperationStatus: (input) =>
        withServer((server) => server.getProviderExtensionOperationStatus(input)),
      reloadProviderExtensionMcpServers: (input) =>
        withServer((server) => server.reloadProviderExtensionMcpServers(input)),
      saveProviderExtensionMcpServer: (input) =>
        withServer((server) => server.saveProviderExtensionMcpServer(input)),
      removeProviderExtensionMcpServer: (input) =>
        withServer((server) => server.removeProviderExtensionMcpServer(input)),
      setProviderExtensionMcpServerEnabled: (input) =>
        withServer((server) => server.setProviderExtensionMcpServerEnabled(input)),
      setProviderExtensionMcpToolPolicy: (input) =>
        withServer((server) => server.setProviderExtensionMcpToolPolicy(input)),
      setProviderExtensionMcpServerPreload: (input) =>
        withServer((server) => server.setProviderExtensionMcpServerPreload(input)),
      setProviderExtensionSkillEnabled: (input) =>
        withServer((server) => server.setProviderExtensionSkillEnabled(input)),
      createProviderExtensionSkill: (input) =>
        withServer((server) => server.createProviderExtensionSkill(input)),
      deleteProviderExtensionSkill: (input) =>
        withServer((server) => server.deleteProviderExtensionSkill(input)),
      readProviderExtensionSkill: (input) =>
        withServer((server) => server.readProviderExtensionSkill(input)),
      readProviderExtensionPlugin: (input) =>
        withServer((server) => server.readProviderExtensionPlugin(input)),
      installProviderExtensionPlugin: (input) =>
        withServer((server) => server.installProviderExtensionPlugin(input)),
      uninstallProviderExtensionPlugin: (input) =>
        withServer((server) => server.uninstallProviderExtensionPlugin(input)),
      setProviderExtensionPluginEnabled: (input) =>
        withServer((server) => server.setProviderExtensionPluginEnabled(input)),
      updateProviderExtensionPlugin: (input) =>
        withServer((server) => server.updateProviderExtensionPlugin(input)),
      refreshProviderExtensionPluginMarketplaces: (input) =>
        withServer((server) => server.refreshProviderExtensionPluginMarketplaces(input)),
      addProviderExtensionMarketplace: (input) =>
        withServer((server) => server.addProviderExtensionMarketplace(input)),
      removeProviderExtensionMarketplace: (input) =>
        withServer((server) => server.removeProviderExtensionMarketplace(input)),
      callProviderExtensionMcpTool: (input) =>
        withServer((server) => server.callProviderExtensionMcpTool(input)),
      readProviderExtensionMcpResource: (input) =>
        withServer((server) => server.readProviderExtensionMcpResource(input)),
      getProviderInstructionFiles: (input) =>
        withServer((server) => server.getProviderInstructionFiles(input)),
      writeProviderInstructionFile: (input) =>
        withServer((server) => server.writeProviderInstructionFile(input)),
    },
  };
}

export function createLocalApi(rpcClient: WsRpcClient): LocalApi {
  return createBrowserLocalApi(() => rpcClient);
}

export function readLocalApi(): LocalApi | undefined {
  if (typeof window === "undefined") return undefined;
  if (cachedApi) return cachedApi;

  if (window.nativeApi) {
    cachedApi = window.nativeApi;
    return cachedApi;
  }

  cachedApi = createBrowserLocalApi(() => readBackendEnvironmentConnection()?.client ?? null);
  return cachedApi;
}

export function ensureLocalApi(): LocalApi {
  const api = readLocalApi();
  if (!api) {
    throw new Error("Local API not found");
  }
  return api;
}

export async function __resetLocalApiForTests() {
  cachedApi = undefined;
  const { __resetClientSettingsPersistenceForTests } = await import("./hooks/useSettings");
  const { resetProviderUpdateRunStoreForTests } = await import("./providerUpdateRunStore");
  __resetClientSettingsPersistenceForTests();
  resetProviderUpdateRunStoreForTests();
  await resetEnvironmentServiceForTests();
  resetGitStatusStateForTests();
  resetSourceControlDiscoveryStateForTests();
  resetRequestLatencyStateForTests();
  resetSavedEnvironmentRegistryStoreForTests();
  resetSavedEnvironmentRuntimeStoreForTests();
  resetServerStateForTests();
  resetWsConnectionStateForTests();
}
