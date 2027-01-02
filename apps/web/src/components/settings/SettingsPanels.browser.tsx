import "../../index.css";

import {
  type AcpRegistryCatalog,
  type AcpRegistryCatalogAgent,
  type AssistantAlertTarget,
  AssistantAlertTargetId,
  type AuthAccessStreamEvent,
  type AuthAccessSnapshot,
  AuthSessionId,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type DesktopBridge,
  type DesktopCliCommandResult,
  type DesktopCliCommandStatus,
  type DesktopUpdateChannel,
  type DesktopUpdateState,
  type EnvironmentApi,
  ChatReadGrantId,
  ComputerLinkId,
  type LocalApi,
  OrchestrationShellSnapshot,
  OutsideAgentConnectionId,
  OutsideAgentRequestId,
  type OutsideAgentAssistantSignIn,
  type OutsideAgentAssistantsState,
  type OutsideAgentConnection,
  type OutsideAgentLinkedAsk,
  type OutsideAgentPendingRequest,
  type OutsideAgentReach,
  type OutsideAgentsSnapshot,
  ProjectId,
  ProjectNoteId,
  ProjectNoteSuggestionId,
  type ProjectBrief,
  type ProjectBriefSetInput,
  type ProjectBriefSetResult,
  type ProjectNote,
  type ProjectNoteChange,
  type ProjectNoteChangeResult,
  type ProjectNoteListing,
  type ProjectNoteSuggestion,
  type ProjectContextSnapshot,
  ProviderDriverKind,
  ProviderInstanceId,
  type RelayAccessSnapshot,
  type RelayHostJoinRequest,
  RelayDeviceId,
  RelayHostId,
  RelayInviteId,
  RelayRequestId,
  type ServerConfig,
  type ServerThreadCpuUsageResult,
  type ServerProvider,
  type ServerProviderCommunity,
  type SourceControlDiscoveryResult,
  type SourceControlSetupState,
  ThreadId,
} from "@threadlines/contracts";
import { scopeThreadRef, scopedThreadKey } from "@threadlines/client-runtime";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";
import { flushSync } from "react-dom";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import {
  type AnyRoute,
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  useRouter,
} from "@tanstack/react-router";

import {
  resetPrimaryEnvironmentDescriptorForTests,
  writePrimaryEnvironmentDescriptor,
} from "../../environments/primary";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { useComposerDraftStore } from "../../composerDraftStore";
import { __resetLocalApiForTests } from "../../localApi";
import { useStore } from "../../store";
import { useTerminalStateStore } from "../../terminalStateStore";
import { formatDateAndTime } from "../../timestampFormat";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../../rpc/atomRegistry";
import {
  applySettingsUpdated,
  resetServerStateForTests,
  setServerConfigSnapshot,
} from "../../rpc/serverState";
import {
  recordWsConnectionOpened,
  resetWsConnectionStateForTests,
} from "../../rpc/wsConnectionState";
import { useUiStateStore } from "../../uiStateStore";
import {
  collectSourceControlToolUpdateNotices,
  sourceControlToolUpdateNoticeSetKey,
} from "../SourceControlToolUpdateLaunchNotification.logic";
import {
  __resetComputerLinksForTests,
  __setComputerLinksClientForTests,
  type ComputerLinksClient,
  useComputerLinksStore,
} from "../../environments/links/computerLinks";
import {
  __resetChatReadsForTests,
  __setChatReadsClientForTests,
  type ChatReadsClient,
  receiveChatReads,
} from "../../environments/chatReads/chatReads";
import { DeviceRenameDialogHost } from "../DeviceRenameDialog";
import { closeMoveThreadsDialog, MoveThreadsDialogHost } from "../MoveThreadsDialog";
import { ComputerConnectionGroup } from "../fleet/ComputerConnectionGroup";
import { OutsideAgentsHost } from "../outsideAgents/OutsideAgentsHost";
import { AgentInstructionsSettingsPanel } from "./AgentInstructionsSettings";
import { AlertsSettingsPanel } from "./AlertsSettings";
import { ConnectionsSettings } from "./ConnectionsSettings";
import {
  closeConnectComputerDialog,
  ConnectComputerDialogHost,
  openConnectComputerDialog,
} from "./connections/JoinComputerDialog";
import { ExtensionsSettingsPanel } from "./ExtensionsSettings";
import { ThreadCpuUsageSection } from "./ThreadCpuUsageSection";
import { AppearanceSettingsPanel } from "./AppearanceSettings";
import { GeneralSettingsPanel, ProviderSettingsPanel, useSettingsRestore } from "./SettingsPanels";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { InboxThreadsProvider } from "../../hooks/useInboxThreads";
import { usePlaceArrival } from "../../hooks/usePlaceArrival";
import { useLocalNetworkAccessStore } from "../../localNetworkAccess";
import { SidebarProvider } from "../ui/sidebar";
import { TitleBarSlotContext } from "../sidebar/titleBarSlot";
import { ToastProvider, toastManager } from "../ui/toast";
import { SettingsSearchResultsBody } from "./SettingsSearch";
import { useSettingsSearchActive } from "./SettingsSearchField";
import { SettingsSidebarNav } from "./SettingsSidebarNav";
import { useSettingsSearchStore } from "./settingsSearchStore";
import { placePage } from "@threadlines/shared/appPlaces";
import { GitHubSignInAction } from "./GitHubSignInAction";
import {
  SettingsAvailabilityProvider,
  type SettingsPlaceSearchId,
  type SettingsRowPlaceId,
  useSettingsPlaceShown,
} from "./settingsPlaceAvailability";
import { SETTINGS_ROWS } from "./settingsRowRegistry";
import {
  CommitsSettingsPanel,
  SourceControlSettingsPanel,
  WorktreesSettingsPanel,
} from "./SourceControlSettings";
import { useCodeSettingsScopeStore } from "./codeSettingsScope";
import { AgentAbilitiesPanel, ThreadsSettingsPanel } from "./ThreadsSettings";
import {
  __setProviderAuthClientForTests,
  type ProviderAuthClient,
} from "../../environments/providerComputer";
import {
  refreshSourceControlDiscovery,
  resetSourceControlDiscoveryStateForTests,
  sourceControlSetupManager,
} from "../../lib/sourceControlDiscoveryState";
import { pullRequestQueryKeys } from "../../lib/pullRequestsReactQuery";
import { resetTestPage } from "../../lib/testPage.browser-harness";
import { Route as SettingsLayoutRoute } from "../../routes/settings";
import { Route as SettingsBrowserRoute } from "../../routes/settings/browser";
import { Route as SettingsCommitsRoute } from "../../routes/settings.commits";
import { Route as SettingsGeneralRoute } from "../../routes/settings.general";
import { Route as SettingsIndexRoute } from "../../routes/settings.index";
import { Route as SettingsSourceControlRoute } from "../../routes/settings.source-control";
import { Route as SettingsThreadsRoute } from "../../routes/settings.threads";
import { Route as SettingsWorktreesRoute } from "../../routes/settings.worktrees";
import {
  chooseTheme,
  rememberSystemPair,
  setBackdropStatus,
  useActiveTheme,
  useThemeChoice,
} from "../../theme/themeStore";

/**
 * The app-wide providers these panels are always mounted under. Settings rows
 * read cached data (usage, updates), so a bare render would crash on the
 * missing query client rather than on anything the test is about.
 */
function TestAppProviders({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      <AppAtomRegistryProvider>{children}</AppAtomRegistryProvider>
    </QueryClientProvider>
  );
}

function renderWithTestRouter(children: ReactNode, initialEntry = "/") {
  const rootRoute = createRootRoute({
    component: () => children,
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
  return render(<RouterProvider router={router} />);
}

/** Waits until index.css has applied, for checks that measure the page. */
async function waitForProductionStyles(): Promise<void> {
  await vi.waitFor(
    () => {
      expect(
        getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
      ).not.toBe("");
    },
    { timeout: 4_000, interval: 16 },
  );
}

/**
 * Opens the folded Connection options section from its header row, which is
 * one button named by the section's title.
 */
async function openConnectionOptions() {
  const header = page.getByRole("button", { name: "Connection options", exact: true });
  await expect.element(header).toHaveAttribute("aria-expanded", "false");
  await header.click();
  await expect.element(header).toHaveAttribute("aria-expanded", "true");
}

/**
 * Opens a provider's card and waits until its panel has finished opening. Use
 * it rather than clicking the toggle: the next click belongs inside the card,
 * and a panel that is still opening is a short clipping box whose content
 * slides as it grows. An element in it can hold still for two frames and then
 * move between a pointer's press and its release, which loses the click.
 */
async function openProviderDetails(providerName: string, instanceId?: ProviderInstanceId) {
  // Two rows can share a name (a community agent beside the built-in one it
  // became); the instance id picks one.
  const toggle = instanceId
    ? page.elementLocator(
        await vi.waitUntil(() =>
          document.querySelector<HTMLElement>(
            `[data-provider-instance-id="${instanceId}"] [aria-label="Toggle ${providerName} details"]`,
          ),
        ),
      )
    : page.getByLabelText(`Toggle ${providerName} details`);
  await toggle.click();
  const row = toggle.element().closest('[data-testid="provider-instance-row"]');
  if (!row) throw new Error(`Expected the ${providerName} toggle inside its provider row`);
  await vi.waitFor(
    () => {
      const panel = row.querySelector('[data-slot="collapsible-panel"]');
      // Open means settled: past its zero-height start, with no height
      // transition still running.
      expect(panel?.clientHeight).toBeGreaterThan(0);
      expect(panel?.getAnimations()).toHaveLength(0);
    },
    { timeout: 5_000, interval: 16 },
  );
}

const authAccessHarness = vi.hoisted(() => {
  type Snapshot = AuthAccessSnapshot;
  let snapshot: Snapshot = {
    pairingLinks: [],
    clientSessions: [],
  };
  let revision = 1;
  let deferSnapshot = false;
  const listeners = new Set<(event: AuthAccessStreamEvent) => void>();

  const emitEvent = (event: AuthAccessStreamEvent) => {
    for (const listener of listeners) {
      listener(event);
    }
  };

  return {
    reset() {
      snapshot = {
        pairingLinks: [],
        clientSessions: [],
      };
      revision = 1;
      deferSnapshot = false;
      listeners.clear();
    },
    setSnapshot(next: Snapshot) {
      snapshot = next;
    },
    /** Hold the first snapshot back, the way a slow or reconnecting stream does. */
    deferSnapshot() {
      deferSnapshot = true;
    },
    emitSnapshot() {
      emitEvent({
        version: 1 as const,
        revision,
        type: "snapshot" as const,
        payload: snapshot,
      });
      revision += 1;
    },
    emitEvent,
    emitPairingLinkUpserted(pairingLink: Snapshot["pairingLinks"][number]) {
      emitEvent({
        version: 1,
        revision,
        type: "pairingLinkUpserted",
        payload: pairingLink,
      });
      revision += 1;
    },
    emitPairingLinkRemoved(id: string) {
      emitEvent({
        version: 1,
        revision,
        type: "pairingLinkRemoved",
        payload: { id },
      });
      revision += 1;
    },
    emitClientUpserted(clientSession: Snapshot["clientSessions"][number]) {
      emitEvent({
        version: 1,
        revision,
        type: "clientUpserted",
        payload: clientSession,
      });
      revision += 1;
    },
    emitClientRemoved(sessionId: string) {
      emitEvent({
        version: 1,
        revision,
        type: "clientRemoved",
        payload: {
          sessionId: AuthSessionId.make(sessionId),
        },
      });
      revision += 1;
    },
    subscribe(listener: (event: AuthAccessStreamEvent) => void) {
      listeners.add(listener);
      if (!deferSnapshot) {
        listener({
          version: 1,
          revision: 1,
          type: "snapshot",
          payload: snapshot,
        });
      }
      return () => {
        listeners.delete(listener);
      };
    },
  };
});

const providerAuthHarness = vi.hoisted(() => {
  type AuthEvent = {
    readonly instanceId: string;
    readonly createdAt: string;
  } & (
    | {
        readonly type: "command";
        readonly flow: string;
        readonly command: string;
        readonly flowId?: string;
        readonly requestId?: string;
        readonly surface?: "terminal" | "browser";
        readonly opensPageItself?: boolean;
      }
    | { readonly type: "output"; readonly data: string }
    | {
        readonly type: "status";
        readonly status: string;
        readonly exitCode: number | null;
        readonly detail: string | null;
      }
    | {
        readonly type: "pageRequest";
        readonly flowId: string;
        readonly requestId: string;
        readonly url: string;
        readonly message: string | null;
        readonly code?: string;
        readonly settled: boolean;
      }
    | {
        readonly type: "question";
        readonly flowId: string;
        readonly requestId: string;
        readonly kind: "choice" | "text" | "secret";
        readonly message: string;
        readonly placeholder?: string;
        readonly options?: ReadonlyArray<{
          readonly id: string;
          readonly label: string;
          readonly detail?: string;
          readonly group?: string;
          readonly configured?: boolean;
        }>;
        readonly settled: boolean;
      }
  );

  // Like the real service, events are delivered only to subscribers of the
  // matching instance — every mounted panel subscribes, so a broadcast would
  // render the same output in all of them.
  const listeners = new Set<{
    readonly instanceId: string;
    readonly listener: (event: AuthEvent) => void;
  }>();
  const startCalls: Array<{
    instanceId: string;
    flow: string;
    sessionId?: string;
    workspaceId?: string;
  }> = [];
  /** Whether each start said its client answers questions. */
  const startQuestions: Array<boolean | undefined> = [];
  /** Each start's `requestId`: a command event echoing it is that client's own run. */
  const startRequestIds: Array<string | undefined> = [];
  const respondCalls: Array<{
    instanceId: string;
    flowId: string;
    requestId: string;
    accept: boolean;
    value?: string;
  }> = [];

  return {
    startCalls,
    startQuestions,
    startRequestIds,
    respondCalls,
    reset() {
      listeners.clear();
      startCalls.length = 0;
      startQuestions.length = 0;
      startRequestIds.length = 0;
      respondCalls.length = 0;
    },
    emit(event: AuthEvent) {
      for (const entry of listeners) {
        if (entry.instanceId === event.instanceId) {
          entry.listener(event);
        }
      }
    },
    client: {
      start: (input: {
        instanceId: string;
        flow: string;
        questions?: boolean;
        requestId?: string;
        sessionId?: string;
        workspaceId?: string;
      }) => {
        startCalls.push({
          instanceId: input.instanceId,
          flow: input.flow,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        });
        startQuestions.push(input.questions);
        startRequestIds.push(input.requestId);
        return Promise.resolve();
      },
      write: () => Promise.resolve(),
      resize: () => Promise.resolve(),
      stop: vi.fn(async (_input: { instanceId: string; flowId?: string }) => {}),
      respond: (input: {
        instanceId: string;
        flowId: string;
        requestId: string;
        accept: boolean;
        value?: string;
      }) => {
        respondCalls.push({ ...input });
        return Promise.resolve();
      },
      subscribe: (input: { instanceId: string }, listener: (event: AuthEvent) => void) => {
        const entry = { instanceId: input.instanceId, listener };
        listeners.add(entry);
        return () => {
          listeners.delete(entry);
        };
      },
    },
  };
});

const mockConnectDesktopSshEnvironment = vi.hoisted(() => vi.fn());

/**
 * The saved computers this app uses, and what their connection actions do
 * (Fleet's Connection group, the Connect dialog's other ways).
 */
const savedComputersHarness = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let version = 0;
  const emit = () => {
    version += 1;
    for (const listener of listeners) {
      listener();
    }
  };
  const harness = {
    registryById: {} as Record<string, unknown>,
    runtimeById: {} as Record<string, unknown>,
    /** Computers with no connection at all, so their requests have nowhere to go. */
    unreachable: new Set<string>(),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getVersion: () => version,
    patchRuntime: (environmentId: string, patch: Record<string, unknown>) => {
      const existing = (harness.runtimeById[environmentId] as
        | Record<string, unknown>
        | undefined) ?? {
        connectionState: "disconnected",
        authState: "unknown",
        lastError: null,
        lastErrorAt: null,
        role: null,
        descriptor: null,
        serverConfig: null,
        serverConfigStale: false,
        serverConfigStreamVersion: 0,
        connectedAt: null,
        disconnectedAt: null,
        route: null,
        waitingToReconnect: false,
        replacedByAnotherWindow: false,
      };
      harness.runtimeById = {
        ...harness.runtimeById,
        [environmentId]: { ...existing, ...patch },
      };
      emit();
    },
    setRegistry: (environmentId: string, record: Record<string, unknown>) => {
      harness.registryById = {
        ...harness.registryById,
        [environmentId]: record,
      };
      emit();
    },
    disconnectByUser: vi.fn(async (_environmentId: string) => undefined),
    reconnect: vi.fn(async (_environmentId: string) => undefined),
    cancelPending: vi.fn(async (_environmentId: string) => undefined),
    connectOnThisNetwork: vi.fn(async (_environmentId: string) => undefined),
    addSavedEnvironment: vi.fn(),
    reset: () => {
      harness.registryById = {};
      harness.runtimeById = {};
      harness.unreachable.clear();
      harness.disconnectByUser.mockClear();
      harness.reconnect.mockClear();
      harness.cancelPending.mockClear();
      harness.addSavedEnvironment.mockReset();
      emit();
    },
  };
  return harness;
});

/**
 * Computers that keep project briefs, by environment: readEnvironmentConnection
 * answers with one of these where it is set, so each computer has its own.
 */
const projectContextHarness = vi.hoisted(() => {
  const harness = {
    connections: new Map<string, unknown>(),
    reset: () => harness.connections.clear(),
  };
  return harness;
});

const decodeShellSnapshot = Schema.decodeUnknownSync(OrchestrationShellSnapshot);

const relayAccessHarness = vi.hoisted(() => {
  let snapshot: RelayAccessSnapshot | null = null;
  const listeners = new Set<(snapshot: RelayAccessSnapshot) => void>();
  const client = {
    subscribeAccess: (listener: (snapshot: RelayAccessSnapshot) => void) => {
      listeners.add(listener);
      if (snapshot) listener(snapshot);
      return () => {
        listeners.delete(listener);
      };
    },
    createInvite: vi.fn(),
    cancelInvite: vi.fn(),
    respondToJoinRequest: vi.fn(),
    submitJoin: vi.fn(),
  };
  return {
    client,
    reset() {
      snapshot = null;
      listeners.clear();
      client.createInvite.mockReset();
      client.cancelInvite.mockReset().mockResolvedValue(undefined);
      client.respondToJoinRequest.mockReset();
      client.submitJoin.mockReset();
    },
    emit(next: RelayAccessSnapshot) {
      snapshot = next;
      for (const listener of listeners) {
        listener(next);
      }
    },
  };
});

/** This computer's agents outside Threadlines, as its server would stream and answer them. */
const outsideAgentsHarness = vi.hoisted(() => {
  let snapshot: OutsideAgentsSnapshot | null = null;
  const listeners = new Set<(snapshot: OutsideAgentsSnapshot) => void>();
  const client = {
    subscribe: (listener: (snapshot: OutsideAgentsSnapshot) => void) => {
      listeners.add(listener);
      if (snapshot) listener(snapshot);
      return () => {
        listeners.delete(listener);
      };
    },
    approve: vi.fn(),
    deny: vi.fn(),
    denyAll: vi.fn(),
    resumeRequests: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    reach: vi.fn(),
    reachAsk: vi.fn(),
    reachRemove: vi.fn(),
    assistantCode: vi.fn(),
    assistantCodeCancel: vi.fn(),
    createKey: vi.fn(),
    alertTargetCreate: vi.fn(),
    alertTargetUpdate: vi.fn(),
    alertTargetSetOn: vi.fn(),
    alertTargetRemove: vi.fn(),
    alertTargetTest: vi.fn(),
    alertTargetSecret: vi.fn(),
  };
  return {
    client,
    /** Streams open now. */
    listenerCount: () => listeners.size,
    reset() {
      snapshot = null;
      listeners.clear();
      // No linked computers unless a test says so.
      client.reach.mockReset().mockResolvedValue({ computers: [] });
      for (const call of [
        client.approve,
        client.deny,
        client.denyAll,
        client.resumeRequests,
        client.update,
        client.remove,
        client.reachAsk,
        client.reachRemove,
        client.assistantCode,
        client.assistantCodeCancel,
        client.createKey,
        client.alertTargetCreate,
        client.alertTargetUpdate,
        client.alertTargetSetOn,
        client.alertTargetRemove,
        client.alertTargetTest,
        client.alertTargetSecret,
      ]) {
        call.mockReset().mockResolvedValue(undefined);
      }
    },
    emit(next: OutsideAgentsSnapshot) {
      snapshot = next;
      for (const listener of listeners) {
        listener(next);
      }
    },
  };
});

vi.mock("../../environments/runtime", () => {
  const primaryConnection = {
    kind: "primary" as const,
    knownEnvironment: {
      id: "environment-local",
      label: "Local environment",
      source: "manual" as const,
      environmentId: EnvironmentId.make("environment-local"),
      target: {
        httpBaseUrl: "http://localhost:3000",
        wsBaseUrl: "ws://localhost:3000",
      },
    },
    environmentId: EnvironmentId.make("environment-local"),
    client: {
      server: {
        subscribeAuthAccess: (listener: Parameters<typeof authAccessHarness.subscribe>[0]) =>
          authAccessHarness.subscribe(listener),
      },
      providerAuth: providerAuthHarness.client,
      relay: relayAccessHarness.client,
      outsideAgents: outsideAgentsHarness.client,
    },
    ensureBootstrapped: async () => undefined,
    reconnect: async () => undefined,
    dispose: async () => undefined,
  };

  return {
    environmentRequiresRpcAssetTransport: () => false,
    getEnvironmentHttpBaseUrl: () => "http://localhost:3000",
    getSavedEnvironmentRecord: () => null,
    getSavedEnvironmentRuntimeState: () => null,
    hasSavedEnvironmentRegistryHydrated: () => true,
    listSavedEnvironmentRecords: () => [],
    resetSavedEnvironmentRegistryStoreForTests: () => undefined,
    resetSavedEnvironmentRuntimeStoreForTests: () => undefined,
    // An image that loads, and names the computer and the path it was asked for.
    resolveEnvironmentHttpUrl: (input: {
      environmentId: string;
      pathname: string;
      searchParams?: Record<string, string>;
    }) =>
      `data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>#${input.environmentId}${input.pathname}?${new URLSearchParams(input.searchParams)}`,
    waitForSavedEnvironmentRegistryHydration: async () => undefined,
    addSavedEnvironment: savedComputersHarness.addSavedEnvironment,
    cancelPendingRelayJoin: savedComputersHarness.cancelPending,
    canJoinWithCode: () => true,
    connectDesktopSshEnvironment: mockConnectDesktopSshEnvironment,
    connectOnThisNetwork: savedComputersHarness.connectOnThisNetwork,
    disconnectSavedEnvironment: vi.fn(),
    disconnectSavedEnvironmentByUser: savedComputersHarness.disconnectByUser,
    ensureEnvironmentConnectionBootstrapped: async () => undefined,
    getPrimaryEnvironmentConnection: () => primaryConnection,
    readBackendEnvironmentConnection: () => primaryConnection,
    readEnvironmentConnection: (environmentId: string) =>
      savedComputersHarness.unreachable.has(environmentId)
        ? null
        : (projectContextHarness.connections.get(environmentId) ?? primaryConnection),
    readEnvironmentDescriptor: (environmentId: string) => {
      const runtime = savedComputersHarness.runtimeById[environmentId] as
        | { descriptor?: unknown; serverConfig?: { environment?: unknown } | null }
        | undefined;
      return runtime?.descriptor ?? runtime?.serverConfig?.environment ?? null;
    },
    listEnvironmentConnections: () => [primaryConnection],
    reconnectSavedEnvironment: savedComputersHarness.reconnect,
    removeSavedEnvironment: vi.fn(),
    RelayJoinError: class RelayJoinError extends Error {
      readonly code: string | null;
      constructor(message: string, code: string | null) {
        super(message);
        this.code = code;
      }
    },
    requireEnvironmentConnection: () => primaryConnection,
    resetEnvironmentServiceForTests: () => undefined,
    startCodeJoin: vi.fn(),
    startEnvironmentConnectionService: () => undefined,
    subscribeEnvironmentConnections: () => () => {},
    useRelayJoinStore: Object.assign(
      (selector: (state: { byEnvironmentId: Record<string, never> }) => unknown) =>
        selector({ byEnvironmentId: {} }),
      { getState: () => ({ dismiss: () => undefined }) },
    ),
    useSavedEnvironmentRegistryStore: Object.assign(
      (selector: (state: { byId: Record<string, unknown> }) => unknown) => {
        useSyncExternalStore(
          savedComputersHarness.subscribe,
          savedComputersHarness.getVersion,
          savedComputersHarness.getVersion,
        );
        return selector({ byId: savedComputersHarness.registryById });
      },
      {
        getState: () => ({
          byId: savedComputersHarness.registryById,
        }),
        subscribe: (listener: (state: { byId: Record<string, unknown> }) => void) =>
          savedComputersHarness.subscribe(() =>
            listener({ byId: savedComputersHarness.registryById }),
          ),
      },
    ),
    useSavedEnvironmentRuntimeStore: Object.assign(
      (selector: (state: { byId: Record<string, unknown> }) => unknown) => {
        useSyncExternalStore(
          savedComputersHarness.subscribe,
          savedComputersHarness.getVersion,
          savedComputersHarness.getVersion,
        );
        return selector({ byId: savedComputersHarness.runtimeById });
      },
      {
        getState: () => ({
          byId: savedComputersHarness.runtimeById,
          patch: (environmentId: string, patch: Record<string, unknown>) =>
            savedComputersHarness.patchRuntime(environmentId, patch),
        }),
      },
    ),
  };
});

function createBaseServerConfig(): ServerConfig {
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
    providers: [],
    availableEditors: ["cursor"],
    observability: {
      logsDirectoryPath: "/repo/project/.threadlines/logs",
      localTracingEnabled: true,
      otlpTracesUrl: "http://localhost:4318/v1/traces",
      otlpTracesEnabled: true,
      otlpMetricsEnabled: false,
    },
    settings: DEFAULT_SERVER_SETTINGS,
  };
}

function createOutdatedProvider(
  driver: string,
  updateCommand = "npm install -g openai/codex@latest",
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-05-04T10:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      message: "Update available.",
      checkedAt: "2026-05-04T10:00:00.000Z",
      updateCommand,
      canUpdate: true,
      installCommand: null,
      canInstall: false,
    },
  };
}

function createVerifiedNativeOutdatedClaudeProvider(): ServerProvider {
  const nativeUpdaterCommand =
    "powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand <verified-native-claude-updater>";
  return {
    ...createOutdatedProvider("claudeAgent", nativeUpdaterCommand),
    displayName: "Claude",
    version: "2.1.183",
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "2.1.183",
      latestVersion: "2.1.185",
      message: "Install the update now or review provider settings.",
      checkedAt: "2026-05-04T10:00:00.000Z",
      updateCommand: nativeUpdaterCommand,
      canUpdate: true,
      installCommand: null,
      canInstall: false,
    },
  };
}

function createClaudeUpdateLockFailedProvider(): ServerProvider {
  return {
    ...createVerifiedNativeOutdatedClaudeProvider(),
    updateState: {
      status: "failed",
      startedAt: "2026-05-04T10:01:00.000Z",
      finishedAt: "2026-05-04T10:01:01.000Z",
      message:
        "Claude is still running, so Windows cannot replace its executable. Stop Claude processes, close other Claude windows, or end terminal Claude sessions and try again.",
      output:
        '#< CLIXML\r\n<Objs Version="1.1.0.1"><S S="Error">Move-Item : Cannot create a file when that file already exists.</S></Objs>',
    },
  };
}

function createClaudeProvider(): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: "2.1.175",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-05-04T10:00:00.000Z",
    models: [
      {
        slug: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "claude-haiku-4-5",
        name: "Claude Haiku 4.5",
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

function createClaudeProviderWithTokenHistory(): ServerProvider {
  const checkedAt = new Date().toISOString();
  return {
    ...createClaudeProvider(),
    checkedAt,
    accountUsage: {
      source: "claude-oauth-usage",
      checkedAt,
      limits: [],
      tokenUsage: {
        checkedAt,
        scope: "local",
        // Claude Code keeps 30 days of transcripts; older usage survives only in files
        // written since, so the days before are known only where they show usage.
        coverageStartDate: utcDateKeyAtOffset(-29),
        coverageEndDate: utcDateKeyAtOffset(0),
        completeLifetimeHistory: false,
        dailyBuckets: [
          { startDate: utcDateKeyAtOffset(-40), tokens: 1000 },
          { startDate: utcDateKeyAtOffset(-38), tokens: 3000 },
        ],
        summary: { lifetimeTokens: 4000, peakDailyTokens: 3000 },
      },
    },
  };
}

const CLAUDE_INSTALL_GUIDE_MESSAGE =
  "Claude Agent CLI (`claude`) is not installed or not on PATH. Install Claude Code from https://claude.com/product/claude-code and run `claude` to sign in.";

/**
 * A Claude whose CLI is missing. `canInstall` is what the server sets when it
 * found npm and could run the install itself; without it the card has nothing
 * to offer but the guide.
 */
function createMissingClaudeProvider(options?: {
  readonly canInstall?: boolean;
  readonly updateState?: ServerProvider["updateState"];
}): ServerProvider {
  return {
    ...createClaudeProvider(),
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    message: CLAUDE_INSTALL_GUIDE_MESSAGE,
    models: [],
    versionAdvisory: {
      status: "unknown",
      currentVersion: null,
      latestVersion: null,
      updateCommand: null,
      canUpdate: false,
      installCommand:
        options?.canInstall === true ? "npm install -g @anthropic-ai/claude-code@latest" : null,
      canInstall: options?.canInstall === true,
      checkedAt: null,
      message: null,
    },
    ...(options?.updateState ? { updateState: options.updateState } : {}),
  };
}

function createCodexProviderWithResetCredits(): ServerProvider {
  const nowMs = Date.now();
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "0.144.3",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: new Date(nowMs).toISOString(),
    models: [],
    slashCommands: [],
    skills: [],
    accountUsage: {
      source: "codex-rate-limits",
      checkedAt: new Date(nowMs).toISOString(),
      rateLimitResetCredits: {
        availableCount: 4,
        credits: [
          {
            id: "reset-settings-1",
            resetType: "codexRateLimits",
            status: "available",
            grantedAt: Math.floor(nowMs / 1000),
            expiresAt: Math.floor((nowMs + 86_400_000) / 1000),
            title: "Full reset",
          },
          {
            id: "reset-settings-2",
            resetType: "codexRateLimits",
            status: "available",
            grantedAt: Math.floor(nowMs / 1000),
            expiresAt: Math.floor((nowMs + 4 * 86_400_000) / 1000),
            title: "Full reset",
          },
          {
            id: "reset-settings-3",
            resetType: "codexRateLimits",
            status: "available",
            grantedAt: Math.floor(nowMs / 1000),
            expiresAt: Math.floor((nowMs + 30 * 86_400_000) / 1000),
            title: "Full reset",
          },
        ],
      },
      limits: [],
    },
  };
}

function utcDateKeyAtOffset(dayOffset: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + dayOffset))
    .toISOString()
    .slice(0, 10);
}

function formatTokenActivityTestDate(dateKey: string): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${dateKey}T00:00:00.000Z`));
}

function createCodexProviderWithTokenHistory(): ServerProvider {
  const checkedAt = new Date().toISOString();
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "0.147.0",
    status: "ready",
    auth: { status: "authenticated", type: "chatgpt" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    accountUsage: {
      source: "codex-rate-limits",
      checkedAt,
      limits: [],
      tokenUsage: {
        checkedAt,
        dailyBuckets: [
          { startDate: utcDateKeyAtOffset(-40), tokens: 1_000 },
          { startDate: utcDateKeyAtOffset(-38), tokens: 3_000 },
        ],
        summary: { lifetimeTokens: 4_000 },
      },
    },
  };
}

function makeUtc(value: string) {
  return DateTime.makeUnsafe(value);
}

function makePairingLink(input: {
  readonly id: string;
  readonly credential: string;
  readonly role: "owner" | "client";
  readonly subject: string;
  readonly label?: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}): AuthAccessSnapshot["pairingLinks"][number] {
  return {
    ...input,
    createdAt: makeUtc(input.createdAt),
    expiresAt: makeUtc(input.expiresAt),
  };
}

function makeClientSession(input: {
  readonly sessionId: string;
  readonly subject: string;
  readonly role: "owner" | "client" | "peer";
  readonly method: AuthAccessSnapshot["clientSessions"][number]["method"];
  readonly client?: {
    readonly label?: string;
    readonly ipAddress?: string;
    readonly userAgent?: string;
    readonly deviceType?: "desktop" | "mobile" | "tablet" | "bot" | "unknown";
    readonly os?: string;
    readonly browser?: string;
  };
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly lastConnectedAt?: string | null;
  readonly connected: boolean;
  readonly current: boolean;
}): AuthAccessSnapshot["clientSessions"][number] {
  return {
    ...input,
    client: {
      deviceType: "unknown",
      ...input.client,
    },
    sessionId: AuthSessionId.make(input.sessionId),
    issuedAt: makeUtc(input.issuedAt),
    expiresAt: makeUtc(input.expiresAt),
    lastConnectedAt:
      input.lastConnectedAt === undefined || input.lastConnectedAt === null
        ? null
        : makeUtc(input.lastConnectedAt),
  };
}

function makeRelayInvite() {
  return {
    inviteId: RelayInviteId.make("invite-1"),
    hostId: RelayHostId.make("host-1"),
    relayOrigin: "https://relay.threadlines.dev",
    code: "482913",
    inviteSecret: "invite-secret",
    hostPublicKey: "host-public-key",
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  };
}

function makeRelayJoinRequest(
  state: RelayHostJoinRequest["state"],
  options: { readonly matchNumber?: string } = { matchNumber: "4721" },
): RelayHostJoinRequest {
  return {
    requestId: RelayRequestId.make("request-1"),
    inviteId: RelayInviteId.make("invite-1"),
    deviceId: RelayDeviceId.make("device-1"),
    joiner: { label: "Will's Desktop", platform: "Windows", kind: "computer" },
    ...(options.matchNumber ? { matchNumber: options.matchNumber } : {}),
    autoApprove: false,
    state,
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
  };
}

function makeRelayAccessSnapshot(
  requests: ReadonlyArray<RelayHostJoinRequest> = [],
): RelayAccessSnapshot {
  return {
    status: "online",
    hostLabel: "Local environment",
    invite: null,
    requests,
    usage: null,
  };
}

const createDesktopBridgeStub = (overrides?: {
  readonly discoverSshHosts?: DesktopBridge["discoverSshHosts"];
  readonly serverExposureState?: Awaited<ReturnType<DesktopBridge["getServerExposureState"]>>;
  readonly advertisedEndpoints?: Awaited<ReturnType<DesktopBridge["getAdvertisedEndpoints"]>>;
  readonly setServerExposureMode?: DesktopBridge["setServerExposureMode"];
  readonly getRetiredPhoneLinkNotice?: DesktopBridge["getRetiredPhoneLinkNotice"];
  readonly dismissRetiredPhoneLinkNotice?: DesktopBridge["dismissRetiredPhoneLinkNotice"];
  readonly openExternal?: DesktopBridge["openExternal"];
  readonly setUpdateChannel?: DesktopBridge["setUpdateChannel"];
}): DesktopBridge => {
  const idleUpdateState: DesktopUpdateState = {
    enabled: false,
    status: "idle",
    channel: "latest",
    currentVersion: "0.0.0-test",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };

  return {
    getAppBranding: vi.fn().mockReturnValue(null),
    getLocalEnvironmentBootstrap: () => ({
      label: "Local environment",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
      bootstrapToken: "desktop-bootstrap-token",
    }),
    getClientSettings: vi.fn().mockResolvedValue(null),
    updateClientSettings: vi.fn().mockResolvedValue(DEFAULT_CLIENT_SETTINGS),
    onClientSettingsChanged: () => () => undefined,
    getSavedEnvironmentRegistry: vi.fn().mockResolvedValue([]),
    setSavedEnvironmentRegistry: vi.fn().mockResolvedValue(undefined),
    getSavedEnvironmentSecret: vi.fn().mockResolvedValue(null),
    setSavedEnvironmentSecret: vi.fn().mockResolvedValue(true),
    removeSavedEnvironmentSecret: vi.fn().mockResolvedValue(undefined),
    discoverSshHosts: overrides?.discoverSshHosts ?? vi.fn().mockResolvedValue([]),
    ensureSshEnvironment: vi.fn().mockImplementation(async (target) => ({
      target,
      httpBaseUrl: "http://127.0.0.1:3774/",
      wsBaseUrl: "ws://127.0.0.1:3774/",
      pairingToken: "ssh-pairing-token",
    })),
    resumeSshEnvironment: vi
      .fn()
      .mockResolvedValue({ status: "unreachable", message: "Not reachable in this test" }),
    disconnectSshEnvironment: vi.fn().mockResolvedValue(undefined),
    fetchSshEnvironmentDescriptor: vi.fn().mockResolvedValue({
      environmentId: "environment-ssh",
      label: "SSH environment",
      platform: {
        os: "linux",
        arch: "x64",
      },
      serverVersion: "0.0.0-test",
      capabilities: {
        repositoryIdentity: true,
      },
    }),
    bootstrapSshBearerSession: vi.fn().mockResolvedValue({
      authenticated: true,
      role: "owner",
      sessionMethod: "bearer-session-token",
      expiresAt: "2026-05-01T12:00:00.000Z",
      sessionToken: "ssh-bearer-token",
    }),
    fetchSshSessionState: vi.fn().mockResolvedValue({
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie", "bearer-session-token"],
        sessionCookieName: "threadlines_session",
      },
      role: "owner",
      sessionMethod: "bearer-session-token",
      expiresAt: "2026-05-01T12:00:00.000Z",
    }),
    issueSshWebSocketToken: vi.fn().mockResolvedValue({
      token: "ssh-ws-token",
      expiresAt: "2026-05-01T12:05:00.000Z",
    }),
    onSshPasswordPrompt: vi.fn(() => () => {}),
    resolveSshPasswordPrompt: vi.fn().mockResolvedValue(undefined),
    getServerExposureState: vi.fn().mockResolvedValue(
      overrides?.serverExposureState ?? {
        mode: "local-only",
        endpointUrl: null,
        advertisedHost: null,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      },
    ),
    setServerExposureMode:
      overrides?.setServerExposureMode ??
      vi.fn().mockImplementation(async (mode) => ({
        mode,
        endpointUrl: mode === "network-accessible" ? "http://192.168.1.44:3773" : null,
        advertisedHost: mode === "network-accessible" ? "192.168.1.44" : null,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      })),
    setTailscaleServeEnabled: vi.fn().mockImplementation(async (input) => ({
      mode: overrides?.serverExposureState?.mode ?? "network-accessible",
      endpointUrl: overrides?.serverExposureState?.endpointUrl ?? "http://192.168.1.44:3773",
      advertisedHost: overrides?.serverExposureState?.advertisedHost ?? "192.168.1.44",
      tailscaleServeEnabled: input.enabled,
      tailscaleServePort: input.port ?? 443,
    })),
    getAdvertisedEndpoints: vi.fn().mockResolvedValue(overrides?.advertisedEndpoints ?? []),
    getRetiredPhoneLinkNotice:
      overrides?.getRetiredPhoneLinkNotice ?? vi.fn().mockResolvedValue(false),
    dismissRetiredPhoneLinkNotice:
      overrides?.dismissRetiredPhoneLinkNotice ?? vi.fn().mockResolvedValue(undefined),
    pickFolder: vi.fn().mockResolvedValue(null),
    confirm: vi.fn().mockResolvedValue(false),
    setTheme: vi.fn().mockResolvedValue(undefined),
    showContextMenu: vi.fn().mockResolvedValue(null),
    openExternal: overrides?.openExternal ?? vi.fn().mockResolvedValue(true),
    onMenuAction: () => () => {},
    getUpdateState: vi.fn().mockResolvedValue(idleUpdateState),
    setUpdateChannel:
      overrides?.setUpdateChannel ??
      vi.fn().mockImplementation(async (channel: DesktopUpdateChannel) => ({
        ...idleUpdateState,
        channel,
      })),
    checkForUpdate: vi.fn().mockResolvedValue({ checked: false, state: idleUpdateState }),
    downloadUpdate: vi
      .fn()
      .mockResolvedValue({ accepted: false, completed: false, state: idleUpdateState }),
    installUpdate: vi
      .fn()
      .mockResolvedValue({ accepted: false, completed: false, state: idleUpdateState }),
    onUpdateState: () => () => {},
  };
};

describe("GeneralSettingsPanel observability", () => {
  let mounted:
    | (Awaited<ReturnType<typeof render>> & {
        cleanup?: () => Promise<void>;
        unmount?: () => Promise<void>;
      })
    | null = null;

  beforeEach(async () => {
    resetServerStateForTests();
    await __resetLocalApiForTests();
    localStorage.clear();
    useUiStateStore.setState({ defaultAdvertisedEndpointKey: null });
    authAccessHarness.reset();
    providerAuthHarness.reset();
    // Settings signs in on this app's own computer.
    __setProviderAuthClientForTests(
      null,
      providerAuthHarness.client as unknown as ProviderAuthClient,
    );
    relayAccessHarness.reset();
    mockConnectDesktopSshEnvironment.mockReset();
    savedComputersHarness.reset();
    __resetComputerLinksForTests();
    closeConnectComputerDialog();
  });

  afterEach(async () => {
    if (mounted) {
      const teardown = mounted.cleanup ?? mounted.unmount;
      await teardown?.call(mounted).catch(() => {});
    }
    mounted = null;
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, "desktopBridge");
    Reflect.deleteProperty(window, "nativeApi");
    await resetTestPage();
    resetServerStateForTests();
    await __resetLocalApiForTests();
    authAccessHarness.reset();
    __resetEnvironmentApiOverridesForTests();
    resetWsConnectionStateForTests();
  });

  it("lets a browser-served owner connect devices without listing its own tab", async () => {
    Reflect.deleteProperty(window, "desktopBridge");
    authAccessHarness.setSnapshot({
      pairingLinks: [],
      clientSessions: [
        makeClientSession({
          sessionId: "session-owner",
          subject: "browser-owner",
          role: "owner",
          method: "browser-session-cookie",
          client: {
            label: "Chrome on Mac",
            deviceType: "desktop",
            os: "macOS",
            browser: "Chrome",
            ipAddress: "127.0.0.1",
          },
          issuedAt: "2036-04-07T00:00:00.000Z",
          expiresAt: "2036-05-07T00:00:00.000Z",
          connected: true,
          current: true,
        }),
      ],
    });
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({
            authenticated: true,
            auth: createBaseServerConfig().auth,
            role: "owner",
            sessionMethod: "browser-session-cookie",
            expiresAt: "2036-05-07T00:00:00.000Z",
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }

      throw new Error(`Unhandled fetch GET ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ConnectionsSettings />
      </TestAppProviders>,
    );

    await expect
      .element(page.getByRole("button", { name: "Connect a device", exact: true }))
      .toBeInTheDocument();
    await expect.element(page.getByText("Chrome on Mac")).not.toBeInTheDocument();
    await openConnectionOptions();
    await expect
      .element(
        page.getByText(
          "Only devices using a code can reach this computer. To allow same-network connections, restart Threadlines with network access on.",
        ),
      )
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("switch", { name: "Same network" }))
      .not.toBeInTheDocument();
  });

  it("shows a code for a new device and allows it once the numbers match", async () => {
    window.desktopBridge = createDesktopBridgeStub();
    relayAccessHarness.client.createInvite.mockResolvedValue(makeRelayInvite());
    relayAccessHarness.client.respondToJoinRequest.mockResolvedValue({
      requestId: RelayRequestId.make("request-1"),
      state: "approved",
    });
    relayAccessHarness.emit(makeRelayAccessSnapshot());
    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ConnectionsSettings />
      </TestAppProviders>,
    );

    await page.getByRole("button", { name: "Connect a device", exact: true }).click();
    await expect.element(page.getByText("482 913", { exact: true })).toBeInTheDocument();
    await expect.element(page.getByText("Scan with your camera.")).toBeInTheDocument();

    // No Allow until the server has checked the joiner's half of the number.
    relayAccessHarness.emit(makeRelayAccessSnapshot([makeRelayJoinRequest("pending", {})]));
    await expect
      .element(page.getByText("Will's Desktop typed your code. Getting the number to compare."))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Allow", exact: true }))
      .not.toBeInTheDocument();

    relayAccessHarness.emit(makeRelayAccessSnapshot([makeRelayJoinRequest("pending")]));
    await expect
      .element(page.getByRole("heading", { name: "Allow Will's Desktop?", exact: true }))
      .toBeInTheDocument();
    await expect.element(page.getByText("4721", { exact: true })).toBeInTheDocument();
    await page.getByRole("button", { name: "Allow", exact: true }).click();
    await vi.waitFor(() => {
      expect(relayAccessHarness.client.respondToJoinRequest).toHaveBeenCalledWith({
        requestId: "request-1",
        allow: true,
      });
    });

    relayAccessHarness.emit(makeRelayAccessSnapshot([makeRelayJoinRequest("approved")]));
    await expect
      .element(page.getByText("Will's Desktop can now use this computer."))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    // A used code has nothing left to cancel.
    expect(relayAccessHarness.client.cancelInvite).not.toHaveBeenCalled();
  });

  it("cancels an unused code when the connect dialog closes", async () => {
    window.desktopBridge = createDesktopBridgeStub();
    relayAccessHarness.client.createInvite.mockResolvedValue(makeRelayInvite());
    relayAccessHarness.emit(makeRelayAccessSnapshot());
    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ConnectionsSettings />
      </TestAppProviders>,
    );

    await page.getByRole("button", { name: "Connect a device", exact: true }).click();
    await expect.element(page.getByText("482 913", { exact: true })).toBeInTheDocument();
    await page.getByRole("button", { name: "Close", exact: true }).first().click();
    await vi.waitFor(() => {
      expect(relayAccessHarness.client.cancelInvite).toHaveBeenCalledWith({
        inviteId: "invite-1",
      });
    });

    // Closed while the code is still being made: it's cancelled as it arrives.
    let finishMaking: (invite: ReturnType<typeof makeRelayInvite>) => void = () => {};
    relayAccessHarness.client.createInvite.mockReturnValueOnce(
      new Promise((resolve) => {
        finishMaking = resolve;
      }),
    );
    await page.getByRole("button", { name: "Connect a device", exact: true }).click();
    await expect.element(page.getByText("Making a code")).toBeInTheDocument();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    finishMaking({ ...makeRelayInvite(), inviteId: RelayInviteId.make("invite-2") });
    await vi.waitFor(() => {
      expect(relayAccessHarness.client.cancelInvite).toHaveBeenLastCalledWith({
        inviteId: "invite-2",
      });
    });
  });

  it("hides advertised endpoint rows when desktop network access is disabled", async () => {
    window.desktopBridge = createDesktopBridgeStub({
      serverExposureState: {
        mode: "local-only",
        endpointUrl: null,
        advertisedHost: null,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      },
      advertisedEndpoints: [
        {
          id: "loopback",
          label: "This machine",
          provider: {
            id: "desktop-core",
            label: "Desktop",
            kind: "manual",
            isAddon: false,
          },
          httpBaseUrl: "http://127.0.0.1:3773/",
          wsBaseUrl: "ws://127.0.0.1:3773/",
          reachability: "loopback",
          compatibility: {
            hostedHttpsApp: "mixed-content-blocked",
            desktopApp: "compatible",
          },
          source: "desktop-core",
          status: "available",
          isDefault: true,
        },
        {
          id: "tailscale-ip",
          label: "Tailscale IP",
          provider: {
            id: "tailscale",
            label: "Tailscale",
            kind: "private-network",
            isAddon: true,
          },
          httpBaseUrl: "http://100.105.39.17:3773/",
          wsBaseUrl: "ws://100.105.39.17:3773/",
          reachability: "private-network",
          compatibility: {
            hostedHttpsApp: "mixed-content-blocked",
            desktopApp: "compatible",
          },
          source: "desktop-addon",
          status: "available",
        },
      ],
    });
    authAccessHarness.setSnapshot({
      pairingLinks: [],
      clientSessions: [],
    });
    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ConnectionsSettings />
      </TestAppProviders>,
    );

    await openConnectionOptions();
    await expect
      .element(page.getByRole("switch", { name: "Same network" }))
      .toHaveAttribute("aria-checked", "false");
    await expect
      .element(page.getByRole("heading", { name: "This machine", exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("heading", { name: "Tailscale IP", exact: true }))
      .not.toBeInTheDocument();
  });

  it("collapses advertised endpoints behind the network access summary", async () => {
    window.desktopBridge = createDesktopBridgeStub({
      serverExposureState: {
        mode: "network-accessible",
        endpointUrl: "http://192.168.86.39:3773",
        advertisedHost: "192.168.86.39",
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      },
      advertisedEndpoints: [
        {
          id: "desktop-loopback:3773",
          label: "This machine",
          provider: {
            id: "desktop-core",
            label: "Desktop",
            kind: "manual",
            isAddon: false,
          },
          httpBaseUrl: "http://127.0.0.1:3773/",
          wsBaseUrl: "ws://127.0.0.1:3773/",
          reachability: "loopback",
          compatibility: {
            hostedHttpsApp: "mixed-content-blocked",
            desktopApp: "compatible",
          },
          source: "desktop-core",
          status: "available",
        },
        {
          id: "desktop-lan:http://192.168.86.39:3773",
          label: "Local network",
          provider: {
            id: "desktop-core",
            label: "Desktop",
            kind: "manual",
            isAddon: false,
          },
          httpBaseUrl: "http://192.168.86.39:3773/",
          wsBaseUrl: "ws://192.168.86.39:3773/",
          reachability: "lan",
          compatibility: {
            hostedHttpsApp: "mixed-content-blocked",
            desktopApp: "compatible",
          },
          source: "desktop-core",
          status: "available",
          isDefault: true,
        },
        {
          id: "tailscale-ip:http://100.105.39.17:3773",
          label: "Tailscale IP",
          provider: {
            id: "tailscale",
            label: "Tailscale",
            kind: "private-network",
            isAddon: true,
          },
          httpBaseUrl: "http://100.105.39.17:3773/",
          wsBaseUrl: "ws://100.105.39.17:3773/",
          reachability: "private-network",
          compatibility: {
            hostedHttpsApp: "mixed-content-blocked",
            desktopApp: "compatible",
          },
          source: "desktop-addon",
          status: "available",
        },
      ],
    });
    authAccessHarness.setSnapshot({
      pairingLinks: [],
      clientSessions: [],
    });
    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ConnectionsSettings />
      </TestAppProviders>,
    );

    await openConnectionOptions();
    await expect.element(page.getByText("http://192.168.86.39:3773/")).toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "+2" })).toBeInTheDocument();
    await expect
      .element(page.getByRole("heading", { name: "Local network", exact: true }))
      .not.toBeInTheDocument();

    await page.getByRole("button", { name: "+2" }).click();

    await expect
      .element(page.getByRole("heading", { name: "Local network", exact: true }))
      .toBeInTheDocument();
    await expect.element(page.getByText("Default", { exact: true })).toBeInTheDocument();
    await page.getByRole("button", { name: "Set as default" }).first().click();
    await expect.element(page.getByText("http://127.0.0.1:3773/").first()).toBeInTheDocument();
  });

  it("turns Claude Code Mode on from the Claude card's Configuration, off until chosen", async () => {
    const updateSettings = vi.fn(async (patch: object) => ({
      ...DEFAULT_SERVER_SETTINGS,
      ...patch,
    }));
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: { updateSettings },
    } as unknown as LocalApi;
    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    // It left the Threads page for the Claude card, under Suggestions.
    await expect
      .element(page.getByRole("switch", { name: "Enable Claude Code Mode" }))
      .not.toBeInTheDocument();
    await openProviderDetails("Claude");
    await page.getByRole("button", { name: "Configuration" }).click();
    await vi.waitFor(() =>
      expect(document.querySelector('[data-place="providers.claude"]')).not.toBeNull(),
    );

    const codeMode = page.getByRole("switch", { name: "Enable Claude Code Mode" });
    await expect.element(codeMode).not.toBeChecked();
    await expect.element(page.getByText(/New Claude chats only/)).toBeVisible();
    await codeMode.click();
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({ enableClaudeCodeMode: true });
    });
  });

  it("creates and shows a pairing link when network access is enabled", async () => {
    window.desktopBridge = createDesktopBridgeStub({
      serverExposureState: {
        mode: "network-accessible",
        endpointUrl: "http://192.168.1.44:3773",
        advertisedHost: "192.168.1.44",
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      },
    });
    let pairingLinks: Array<AuthAccessSnapshot["pairingLinks"][number]> = [];
    let clientSessions: Array<AuthAccessSnapshot["clientSessions"][number]> = [
      makeClientSession({
        sessionId: "session-owner",
        subject: "desktop-bootstrap",
        role: "owner",
        method: "browser-session-cookie",
        client: {
          label: "This Mac",
          deviceType: "desktop",
          os: "macOS",
          browser: "Electron",
          ipAddress: "127.0.0.1",
        },
        issuedAt: "2036-04-07T00:00:00.000Z",
        expiresAt: "2036-05-07T00:00:00.000Z",
        connected: true,
        current: true,
      }),
    ];
    authAccessHarness.setSnapshot({
      pairingLinks,
      clientSessions,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/api/auth/pairing-token") && method === "POST") {
          pairingLinks = [
            makePairingLink({
              id: "pairing-link-1",
              credential: "pairing-token",
              role: "client",
              subject: "one-time-token",
              label: "Julius iPhone",
              createdAt: "2036-04-07T00:00:00.000Z",
              expiresAt: "2036-04-10T00:05:00.000Z",
            }),
          ];
          clientSessions = [
            ...clientSessions,
            makeClientSession({
              sessionId: "session-client",
              subject: "one-time-token",
              role: "client",
              method: "browser-session-cookie",
              client: {
                label: "Julius iPhone",
                deviceType: "mobile",
                os: "iOS",
                browser: "Safari",
                ipAddress: "192.168.1.88",
              },
              issuedAt: "2036-04-07T00:01:00.000Z",
              expiresAt: "2036-05-07T00:01:00.000Z",
              connected: false,
              current: false,
            }),
          ];
          authAccessHarness.setSnapshot({
            pairingLinks,
            clientSessions,
          });
          return new Response(
            JSON.stringify({
              id: "pairing-link-1",
              credential: "pairing-token",
              label: "Julius iPhone",
              expiresAt: "2036-04-10T00:05:00.000Z",
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }

        throw new Error(`Unhandled fetch ${method} ${url}`);
      }),
    );

    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ConnectionsSettings />
      </TestAppProviders>,
    );

    await expect
      .element(page.getByText("Devices that can use this computer", { exact: true }))
      .toBeInTheDocument();
    // The desktop window's own sign-in is this computer, not a device using it.
    await expect.element(page.getByText("This Mac")).not.toBeInTheDocument();
    await openConnectionOptions();
    await page.getByRole("button", { name: "Make a link", exact: true }).click();
    await page.getByPlaceholder("e.g. Work laptop").fill("Julius iPhone");
    await page.getByRole("button", { name: "Make link", exact: true }).click();
    authAccessHarness.emitPairingLinkUpserted(pairingLinks[0]!);
    authAccessHarness.emitClientUpserted(clientSessions[1]!);
    await expect
      .element(page.getByText("Phone · Same network · iOS · Safari · Not connected yet"))
      .toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: /^Copy link for:/ })).toBeInTheDocument();
  });

  it("removes every other device from settings after confirming", async () => {
    window.desktopBridge = createDesktopBridgeStub({
      serverExposureState: {
        mode: "network-accessible",
        endpointUrl: "http://192.168.1.44:3773",
        advertisedHost: "192.168.1.44",
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      },
    });
    let clientSessions: Array<AuthAccessSnapshot["clientSessions"][number]> = [
      makeClientSession({
        sessionId: "session-owner",
        subject: "desktop-bootstrap",
        role: "owner",
        method: "browser-session-cookie",
        client: {
          label: "This Mac",
          deviceType: "desktop",
          os: "macOS",
          browser: "Electron",
        },
        issuedAt: "2036-04-05T00:00:00.000Z",
        expiresAt: "2036-05-05T00:00:00.000Z",
        connected: true,
        current: true,
      }),
      makeClientSession({
        sessionId: "session-client",
        subject: "one-time-token",
        role: "client",
        method: "browser-session-cookie",
        client: {
          label: "Julius iPhone",
          deviceType: "mobile",
          os: "iOS",
          browser: "Safari",
          ipAddress: "192.168.1.88",
        },
        issuedAt: "2036-04-05T00:01:00.000Z",
        expiresAt: "2036-05-05T00:01:00.000Z",
        connected: false,
        current: false,
      }),
      makeClientSession({
        sessionId: "session-relay-device",
        subject: "relay-device",
        role: "client",
        method: "bearer-session-token",
        client: {
          label: "Will's Desktop",
          deviceType: "desktop",
          os: "Windows",
        },
        issuedAt: "2036-04-05T00:02:00.000Z",
        expiresAt: "2036-07-04T00:02:00.000Z",
        connected: true,
        current: false,
      }),
    ];
    authAccessHarness.setSnapshot({
      pairingLinks: [],
      clientSessions,
    });

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/auth/clients/revoke-others") && method === "POST") {
        clientSessions = clientSessions.filter((session) => session.current);
        authAccessHarness.setSnapshot({
          pairingLinks: [],
          clientSessions,
        });
        authAccessHarness.emitClientRemoved("session-client");
        authAccessHarness.emitClientRemoved("session-relay-device");
        return new Response(JSON.stringify({ revokedCount: 2 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`Unhandled fetch ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ConnectionsSettings />
      </TestAppProviders>,
    );

    await expect.element(page.getByText("Julius iPhone")).toBeInTheDocument();
    // Code-joined devices show what they are, not the browser they joined from.
    await expect
      .element(page.getByText("Computer · Windows · Connected now", { exact: true }))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Remove all", exact: true }).click();
    const confirmDialog = page.getByRole("alertdialog");
    await expect
      .element(
        confirmDialog.getByText(
          "2 devices will lose access to this computer and need to connect again.",
        ),
      )
      .toBeInTheDocument();
    await confirmDialog.getByRole("button", { name: "Remove all", exact: true }).click();
    await expect.element(page.getByText("Julius iPhone")).not.toBeInTheDocument();
    await expect.element(page.getByText("Will's Desktop")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalled();
  });

  // An audit read the pre-snapshot section as "nothing paired" because it was
  // rendered completely empty, and offered to remove devices it hadn't loaded.
  it("shows a device-row skeleton until the access snapshot lands", async () => {
    window.desktopBridge = createDesktopBridgeStub({
      serverExposureState: {
        mode: "network-accessible",
        endpointUrl: "http://192.168.1.44:3773",
        advertisedHost: "192.168.1.44",
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      },
    });
    const clientSessions = [
      makeClientSession({
        sessionId: "session-owner",
        subject: "desktop-bootstrap",
        role: "owner",
        method: "browser-session-cookie",
        client: { label: "This Mac", deviceType: "desktop", os: "macOS", browser: "Electron" },
        issuedAt: "2036-04-05T00:00:00.000Z",
        expiresAt: "2036-05-05T00:00:00.000Z",
        connected: true,
        current: true,
      }),
      makeClientSession({
        sessionId: "session-client",
        subject: "one-time-token",
        role: "client",
        method: "browser-session-cookie",
        client: {
          label: "Julius iPhone",
          deviceType: "mobile",
          os: "iOS",
          browser: "Safari",
          ipAddress: "192.168.1.88",
        },
        issuedAt: "2036-04-05T00:01:00.000Z",
        expiresAt: "2036-05-05T00:01:00.000Z",
        connected: true,
        current: false,
      }),
      makeClientSession({
        sessionId: "session-tablet",
        subject: "one-time-token",
        role: "client",
        method: "browser-session-cookie",
        client: { label: "Julius iPad", deviceType: "tablet", os: "iPadOS", browser: "Safari" },
        issuedAt: "2036-04-05T00:02:00.000Z",
        expiresAt: "2036-05-05T00:02:00.000Z",
        connected: false,
        current: false,
      }),
    ];
    authAccessHarness.setSnapshot({ pairingLinks: [], clientSessions });
    authAccessHarness.deferSnapshot();

    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ConnectionsSettings />
      </TestAppProviders>,
    );

    await expect.element(page.getByTestId("connected-devices-skeleton")).toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Remove all", exact: true }))
      .not.toBeInTheDocument();

    authAccessHarness.emitSnapshot();

    await expect.element(page.getByText("Julius iPhone")).toBeInTheDocument();
    await expect.element(page.getByTestId("connected-devices-skeleton")).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Remove all", exact: true }))
      .not.toBeDisabled();
  });

  it("renames this computer and tells apart, then renames, two phones", async () => {
    window.desktopBridge = createDesktopBridgeStub();
    const iPhone = (sessionId: string, issuedAt: string, name?: string) =>
      makeClientSession({
        sessionId,
        subject: "relay-device",
        role: "client",
        method: "bearer-session-token",
        client: { label: "iPhone", deviceType: "mobile", os: "iOS", ...(name ? { name } : {}) },
        issuedAt,
        expiresAt: "2036-05-05T00:00:00.000Z",
        connected: false,
        current: false,
      });
    authAccessHarness.setSnapshot({
      pairingLinks: [],
      clientSessions: [
        iPhone("session-first", "2036-04-02T09:00:00.000Z"),
        iPhone("session-second", "2036-04-05T18:00:00.000Z"),
      ],
    });
    const renames: Array<unknown> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/api/auth/clients/rename") && init?.method === "POST") {
          renames.push(JSON.parse(String(init.body)));
          return new Response(JSON.stringify({ renamed: true }), { status: 200 });
        }
        throw new Error(`Unhandled fetch ${init?.method ?? "GET"} ${url}`);
      }),
    );
    const base = createBaseServerConfig();
    const named = (label: string, computerName: string | null): ServerConfig => ({
      ...base,
      environment: {
        ...base.environment,
        label,
        systemLabel: "WILFREDO",
        platform: { os: "windows", arch: "x64" },
        capabilities: { ...base.environment.capabilities, deviceNames: true },
      },
      settings: { ...base.settings, computerName },
    });
    const updateSettings = vi.fn<EnvironmentApi["settings"]["update"]>(async (patch) => ({
      ...base.settings,
      computerName: patch.computerName ?? null,
    }));
    __setEnvironmentApiOverrideForTests(base.environment.environmentId, {
      settings: { update: updateSettings },
    } as unknown as EnvironmentApi);
    // Renaming saves on the computer, so it's offered only while connected.
    recordWsConnectionOpened();
    setServerConfigSnapshot(named("WILFREDO", null));

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ConnectionsSettings />
        <DeviceRenameDialogHost />
      </TestAppProviders>,
    );

    // This computer: saved on it, and the new name comes back from it.
    await page.getByTestId("connections-rename-computer").click();
    await expect.element(page.getByTestId("computer-rename-dialog")).toBeInTheDocument();
    await expect
      .element(page.getByText("Leave it empty to use WILFREDO, the name Windows gives it."))
      .toBeInTheDocument();
    await page.getByTestId("computer-rename-input").fill("Windows PC");
    await page.getByTestId("computer-rename-save").click();
    await expect.element(page.getByTestId("computer-rename-dialog")).not.toBeInTheDocument();
    expect(updateSettings).toHaveBeenCalledWith({ computerName: "Windows PC" });
    setServerConfigSnapshot(named("Windows PC", "Windows PC"));
    await expect.element(page.getByText("Windows PC", { exact: true })).toBeInTheDocument();

    // Two iPhones nobody named say when they paired.
    const firstRow = page.getByText(/^iPhone \(paired .+\)$/).first();
    await expect.element(firstRow).toBeInTheDocument();
    await expect.element(page.getByText(/^iPhone \(paired .+\)$/).nth(1)).toBeInTheDocument();
    await page.getByTestId("device-rename-session-first").click();
    await expect.element(page.getByTestId("device-rename-input")).toHaveValue("iPhone");
    await page.getByTestId("device-rename-input").fill("Kitchen phone");
    // Enter saves, like the button.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByTestId("device-rename-dialog")).not.toBeInTheDocument();
    expect(renames).toEqual([{ sessionId: "session-first", name: "Kitchen phone" }]);
    authAccessHarness.emitClientUpserted(
      iPhone("session-first", "2036-04-02T09:00:00.000Z", "Kitchen phone"),
    );
    await expect.element(page.getByText("Kitchen phone", { exact: true })).toBeInTheDocument();
    // The other one is the only iPhone now: its name alone tells it apart.
    await expect.element(page.getByText("iPhone", { exact: true })).toBeInTheDocument();
  });

  it("turns on same-network access from connection options after a restart warning", async () => {
    const desktopBridge = createDesktopBridgeStub();
    window.desktopBridge = desktopBridge;

    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ConnectionsSettings />
      </TestAppProviders>,
    );

    await openConnectionOptions();
    const networkAccessToggle = page.getByRole("switch", { name: "Same network" });
    await expect.element(networkAccessToggle).not.toBeDisabled();
    await networkAccessToggle.click();
    await expect
      .element(page.getByText("Let devices on this network connect?"))
      .toBeInTheDocument();
    await expect
      .element(
        page.getByText(
          "Threadlines will restart so devices on your network can reach this computer directly.",
        ),
      )
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Restart and allow", exact: true }).click();
    await vi.waitFor(() => {
      expect(desktopBridge.setServerExposureMode).toHaveBeenCalledWith("network-accessible");
    });
    await expect.element(page.getByText("http://192.168.1.44:3773")).toBeInTheDocument();
  });

  it("says what a network change's restart would stop on this computer", async () => {
    const thisComputer = EnvironmentId.make("env-this-computer");
    writePrimaryEnvironmentDescriptor({
      environmentId: thisComputer,
      label: "This Mac",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.0",
      capabilities: { repositoryIdentity: false },
    });
    const threadKey = scopedThreadKey(scopeThreadRef(thisComputer, ThreadId.make("thread-1")));
    useTerminalStateStore.setState({
      terminalStateByThreadKey: {
        [threadKey]: {
          terminalOpen: false,
          terminalHeight: 280,
          terminalIds: ["default"],
          runningTerminalIds: ["default"],
          activeTerminalId: "default",
          terminalGroups: [{ id: "group-default", terminalIds: ["default"] }],
          activeTerminalGroupId: "group-default",
        },
      },
      terminalActivityCommandByKey: { [`${threadKey}\u0000default`]: "npm run dev" },
    });
    const desktopBridge = createDesktopBridgeStub();
    window.desktopBridge = desktopBridge;
    setServerConfigSnapshot(createBaseServerConfig());

    try {
      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <ConnectionsSettings />
        </TestAppProviders>,
      );
      await openConnectionOptions();
      const networkAccessToggle = page.getByRole("switch", { name: "Same network" });
      await expect.element(networkAccessToggle).not.toBeDisabled();
      await networkAccessToggle.click();
      await expect
        .element(page.getByText("Let devices on this network connect?"))
        .toBeInTheDocument();
      await expect
        .element(
          page.getByText(
            "npm run dev is still running in a terminal. Restarting now will stop it.",
            {
              exact: false,
            },
          ),
        )
        .toBeInTheDocument();
    } finally {
      useTerminalStateStore.setState({
        terminalStateByThreadKey: {},
        terminalActivityCommandByKey: {},
      });
      resetPrimaryEnvironmentDescriptorForTests();
    }
  });

  it("adds desktop ssh environments from the connect-to-a-computer dialog", async () => {
    const discoverSshHosts = vi.fn().mockResolvedValue([
      {
        alias: "devbox",
        hostname: "devbox.example.com",
        username: "julius",
        port: 22,
        source: "ssh-config" as const,
      },
    ]);
    window.desktopBridge = createDesktopBridgeStub({
      discoverSshHosts,
    });
    mockConnectDesktopSshEnvironment.mockResolvedValue({
      environmentId: EnvironmentId.make("environment-devbox"),
      label: "Build box",
      wsBaseUrl: "ws://127.0.0.1:3774/",
      httpBaseUrl: "http://127.0.0.1:3774/",
      createdAt: "2036-04-07T00:00:00.000Z",
      lastConnectedAt: "2036-04-07T00:00:00.000Z",
      desktopSsh: {
        alias: "devbox.example.com",
        hostname: "devbox.example.com",
        username: "julius",
        port: 2222,
      },
    });

    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ConnectionsSettings />
        <ConnectComputerDialogHost />
      </TestAppProviders>,
    );

    await expect
      .element(page.getByTestId("connections-computers-summary"))
      .toMatchTextContent("No computers yet");
    await page.getByRole("button", { name: "Connect to a computer", exact: true }).click();
    const addEnvironmentDialog = page.getByRole("dialog", { name: "Connect to a computer" });
    await addEnvironmentDialog.getByRole("button", { name: /^Other ways to connect/ }).click();
    await addEnvironmentDialog.getByRole("button", { name: /^SSH/ }).click();
    await vi.waitFor(() => {
      expect(discoverSshHosts).toHaveBeenCalledTimes(1);
    });
    await expect
      .element(page.getByRole("heading", { name: "devbox", exact: true }))
      .toBeInTheDocument();

    await addEnvironmentDialog
      .getByLabelText("Computer name or SSH host")
      .fill("devbox.example.com");
    await addEnvironmentDialog.getByLabelText("User name").fill("julius");
    await addEnvironmentDialog.getByLabelText("Port").fill("2222");
    await addEnvironmentDialog
      .getByRole("button", { name: "Add this computer", exact: true })
      .click();

    await vi.waitFor(() => {
      expect(mockConnectDesktopSshEnvironment).toHaveBeenCalledWith(
        {
          alias: "devbox.example.com",
          hostname: "devbox.example.com",
          username: "julius",
          port: 2222,
        },
        { label: "" },
      );
    });
    // Build box doesn't take links (it hasn't connected yet): plain "Connected".
    await expect
      .element(addEnvironmentDialog.getByText("Connected to Build box.", { exact: true }))
      .toBeInTheDocument();
  });

  it("walks every connection action of a saved computer on its Fleet page", async () => {
    const environmentId = EnvironmentId.make("environment-macbook");
    const record = {
      environmentId,
      label: "Denys's MacBook Pro",
      httpBaseUrl: "http://10.0.0.219:3773/",
      wsBaseUrl: "ws://10.0.0.219:3773/",
      createdAt: "2036-04-07T00:00:00.000Z",
      lastConnectedAt: "2036-04-07T00:00:00.000Z",
    };
    const runtime = {
      connectionState: "disconnected",
      authState: "unknown",
      lastError: null,
      lastErrorAt: null,
      role: null,
      descriptor: null,
      serverConfig: null,
      connectedAt: null,
      disconnectedAt: null,
      route: null,
      waitingToReconnect: false,
      replacedByAnotherWindow: false,
    };
    setServerConfigSnapshot(createBaseServerConfig());
    const showGroup = async (
      recordPatch: Record<string, unknown>,
      runtimePatch: Record<string, unknown>,
    ) => {
      if (mounted) {
        const teardown = mounted.cleanup ?? mounted.unmount;
        await teardown?.call(mounted);
      }
      savedComputersHarness.registryById[environmentId] = { ...record, ...recordPatch };
      savedComputersHarness.runtimeById[environmentId] = { ...runtime, ...runtimePatch };
      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <ComputerConnectionGroup environmentId={environmentId} />
          <ConnectComputerDialogHost />
        </TestAppProviders>,
      );
    };

    // Waiting for a computer that didn't answer: the last problem, a retry now,
    // and Disconnect to stop waiting for it.
    await showGroup(
      {},
      {
        waitingToReconnect: true,
        lastError:
          "Can't reach Denys's MacBook Pro. It may be asleep, off, or offline. Threadlines will connect when it's back.",
      },
    );
    await expect
      .element(page.getByText("Threadlines will connect when it's back.", { exact: false }))
      .toBeInTheDocument();
    await expect.element(page.getByTestId("fleet-connect")).toMatchTextContent("Reconnect");
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    await vi.waitFor(() => {
      expect(savedComputersHarness.disconnectByUser).toHaveBeenCalledWith(environmentId);
    });

    // Connected over SSH, on another version: the route, the SSH target, the
    // version warning, and Disconnect (which keeps it saved).
    savedComputersHarness.disconnectByUser.mockClear();
    await showGroup(
      {
        desktopSsh: {
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "julius",
          port: 2222,
        },
      },
      {
        connectionState: "connected",
        authState: "authenticated",
        connectedAt: "2036-04-07T00:00:00.000Z",
        serverConfig: {
          ...createBaseServerConfig(),
          environment: { ...createBaseServerConfig().environment, serverVersion: "9.9.9" },
        },
      },
    );
    await expect
      .element(page.getByText("SSH julius@devbox.example.com:2222", { exact: false }))
      .toBeInTheDocument();
    await expect
      .element(page.getByText("It runs Threadlines 9.9.9", { exact: false }))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    await vi.waitFor(() => {
      expect(savedComputersHarness.disconnectByUser).toHaveBeenCalledWith(environmentId);
    });

    // Offline: when it was last connected, and Reconnect.
    await showGroup({}, {});
    await expect.element(page.getByText("Last connected", { exact: false })).toBeInTheDocument();
    await page.getByTestId("fleet-connect").click();
    await vi.waitFor(() => {
      expect(savedComputersHarness.reconnect).toHaveBeenCalledWith(environmentId);
    });

    // Disconnected by the user: it says so instead of its last problem, and
    // Connect is all there is to do.
    savedComputersHarness.reconnect.mockClear();
    await showGroup({ disconnectedByUser: true }, { lastError: "Can't reach it." });
    await expect.element(page.getByText("Disconnected", { exact: true })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Can't reach it.");
    expect(document.querySelector("[data-testid='fleet-disconnect']")).toBeNull();
    await expect.element(page.getByTestId("fleet-connect")).toMatchTextContent("Connect");
    await page.getByTestId("fleet-connect").click();
    await vi.waitFor(() => {
      expect(savedComputersHarness.reconnect).toHaveBeenCalledWith(environmentId);
    });

    // Its sign-in ended: it says so, and a new code is the way back.
    await showGroup(
      {},
      {
        authState: "requires-auth",
        lastError: "Your sign-in to Remote has ended. Connect again with a new code.",
      },
    );
    await expect.element(page.getByText("Sign-in ended", { exact: true })).toBeInTheDocument();
    await expect
      .element(page.getByText("Your sign-in to Remote has ended.", { exact: false }))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Connect again with a new code", exact: true }).click();
    await expect
      .element(page.getByRole("dialog", { name: "Connect to a computer" }))
      .toBeInTheDocument();
    await userEvent.keyboard("{Escape}");

    // It removed this app's access: a retry can't fix that, a new code can.
    const relay = {
      version: 2 as const,
      relayOrigin: "https://relay.example.test",
      hostId: "host-1",
      deviceId: "device-1",
    };
    const onRelay = { connectionState: "connected", authState: "authenticated", route: "relay" };
    const localRelay = { ...relay, directRoutes: ["ws://10.0.0.219:3773/relay/direct/device-1"] };
    await showGroup({ relay }, { authState: "requires-auth" });
    await page.getByRole("button", { name: "Connect again with a new code", exact: true }).click();
    await expect
      .element(page.getByRole("dialog", { name: "Connect to a computer" }))
      .toBeInTheDocument();
    await userEvent.keyboard("{Escape}");

    // On the relay with a private address saved: the tap that asks the browser,
    // and where to allow it once it's blocked.
    await showGroup({ relay: localRelay }, onRelay);
    expect(document.body.textContent).not.toContain("Direct connection");
    useLocalNetworkAccessStore.setState({ access: "prompt" });
    await page.getByRole("button", { name: "Connect on this network", exact: true }).click();
    await vi.waitFor(() => {
      expect(savedComputersHarness.connectOnThisNetwork).toHaveBeenCalledWith(environmentId);
    });
    useLocalNetworkAccessStore.setState({ access: "denied" });
    await expect
      .element(page.getByText("Local network access is blocked", { exact: false }))
      .toBeInTheDocument();
    // That stops its Tailscale address too, so it says so with no private one saved.
    await showGroup(
      { relay: { ...relay, directRoutes: ["wss://studio.example.ts.net/relay/direct/device-1"] } },
      onRelay,
    );
    await expect
      .element(page.getByText("Local network access is blocked", { exact: false }))
      .toBeInTheDocument();
    await showGroup({ relay: localRelay }, { ...onRelay, route: "direct" });
    expect(document.body.textContent).not.toContain("Direct connection");
    await showGroup({ relay: localRelay }, { replacedByAnotherWindow: true });
    expect(document.body.textContent).not.toContain("Direct connection");
    useLocalNetworkAccessStore.setState({ access: null });

    // At the daily limit in a browser that can't ask: the way around it, beside the problem.
    await showGroup({ relay: localRelay }, { relayIssue: "limit", lastError: "Used up." });
    await expect
      .element(
        page.getByText("Used up. On the same network? Turn on Same network", { exact: false }),
      )
      .toBeInTheDocument();

    // Still being added: the number to compare, and Cancel.
    await showGroup(
      {
        relay: {
          ...relay,
          pendingRequest: {
            requestId: "request-1",
            requestSecret: "secret",
            expiresAt: "2036-04-07T00:10:00.000Z",
            matchNumber: "42",
          },
        },
      },
      {},
    );
    await expect
      .element(page.getByText("Check it shows 42.", { exact: false }))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await vi.waitFor(() => {
      expect(savedComputersHarness.cancelPending).toHaveBeenCalledWith(environmentId);
    });
  });

  it("joins linked computers to their links by session, even two with one name", async () => {
    const thisComputer = EnvironmentId.make("environment-local");
    const linkedSession = AuthSessionId.make("session-linked-studio");
    const otherSession = AuthSessionId.make("session-other-studio");
    window.desktopBridge = createDesktopBridgeStub();
    const peerSession = (sessionId: AuthSessionId) =>
      makeClientSession({
        sessionId,
        subject: "relay-device",
        role: "peer",
        method: "bearer-session-token",
        client: { label: "Studio", deviceType: "desktop", os: "macOS" },
        issuedAt: "2036-04-07T00:00:00.000Z",
        expiresAt: "2036-05-07T00:00:00.000Z",
        connected: true,
        current: false,
      });
    authAccessHarness.setSnapshot({
      pairingLinks: [],
      clientSessions: [peerSession(linkedSession), peerSession(otherSession)],
    });
    const remove = vi.fn(async () => ({ otherComputer: "not_asked" as const }));
    __setComputerLinksClientForTests(thisComputer, {
      remove,
    } as unknown as ComputerLinksClient);
    useComputerLinksStore.getState().put(thisComputer, {
      outbound: [],
      inbound: [
        {
          deviceId: "device-studio",
          environmentId: EnvironmentId.make("environment-studio"),
          label: "Studio",
          platform: "macOS",
          sessionId: linkedSession,
          access: "allowed",
          maxRuntimeMode: "auto",
          createdAt: "2036-04-07T00:00:00.000Z",
          lastUsedAt: null,
        },
      ],
      pending: [],
    });
    setServerConfigSnapshot(createBaseServerConfig());

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ConnectionsSettings />
      </TestAppProviders>,
    );

    const linkedRow = page.getByTestId(`linked-computer-row-${linkedSession}`);
    const otherRow = page.getByTestId(`linked-computer-row-${otherSession}`);
    await expect
      .element(linkedRow)
      .toMatchTextContent("Linked computer · its agents: Allowed · Connected now");
    await expect
      .element(linkedRow.getByRole("button", { name: "Manage in Fleet", exact: true }))
      .toBeInTheDocument();
    // Same name, no link of its own: it is never mistaken for the other.
    await expect.element(otherRow).toMatchTextContent("Linked computer · Connected now");
    await expect
      .element(otherRow.getByRole("button", { name: "Manage in Fleet", exact: true }))
      .not.toBeInTheDocument();

    // Removing a linked computer's access removes its link and stops its work.
    await linkedRow.getByRole("button", { name: "Remove access", exact: true }).click();
    await vi.waitFor(() => {
      expect(remove).toHaveBeenCalledWith({
        direction: "inbound",
        deviceId: "device-studio",
        stopRunning: true,
      });
    });
  });

  it("offers to link a computer added from the hosted app only when it has another computer", async () => {
    const windows = EnvironmentId.make("environment-windows");
    const mac = EnvironmentId.make("environment-mac");
    const linksDescriptor = (environmentId: EnvironmentId, label: string) => ({
      ...createBaseServerConfig().environment,
      environmentId,
      label,
      capabilities: {
        ...createBaseServerConfig().environment.capabilities,
        computerLinks: true,
        threadMoveBatch: true,
      },
    });
    const connectedRuntime = (environmentId: EnvironmentId, label: string) => ({
      connectionState: "connected",
      authState: "authenticated",
      lastError: null,
      lastErrorAt: null,
      role: "client",
      descriptor: linksDescriptor(environmentId, label),
      serverConfig: null,
      connectedAt: "2036-04-07T00:00:00.000Z",
      disconnectedAt: null,
      route: "relay",
      waitingToReconnect: false,
      replacedByAnotherWindow: false,
    });
    const savedRecord = (environmentId: EnvironmentId, label: string) => ({
      environmentId,
      label,
      httpBaseUrl: `https://${environmentId}.example.test/`,
      wsBaseUrl: `wss://${environmentId}.example.test/`,
      createdAt: "2036-04-07T00:00:00.000Z",
      lastConnectedAt: "2036-04-07T00:00:00.000Z",
    });
    savedComputersHarness.addSavedEnvironment.mockImplementation(async () => {
      savedComputersHarness.registryById[windows] = savedRecord(windows, "Windows PC");
      savedComputersHarness.runtimeById[windows] = connectedRuntime(windows, "Windows PC");
      return savedRecord(windows, "Windows PC");
    });
    const addWindows = async () => {
      openConnectComputerDialog();
      const dialog = page.getByRole("dialog", { name: "Connect to a computer" });
      await dialog.getByRole("button", { name: /^Other ways to connect/ }).click();
      await dialog.getByLabelText("Computer address").fill("https://windows.example.test");
      await dialog.getByLabelText("Pairing code").fill("PAIRCODE");
      await dialog.getByRole("button", { name: "Add this computer", exact: true }).click();
      return dialog;
    };
    setServerConfigSnapshot(createBaseServerConfig());

    // Its only computer: nothing to link with, so no question.
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <InboxThreadsProvider>
          <ConnectComputerDialogHost />
          <MoveThreadsDialogHost />
        </InboxThreadsProvider>
      </TestAppProviders>,
    );
    let dialog = await addWindows();
    await expect
      .element(dialog.getByText("Connected to Windows PC.", { exact: true }))
      .toBeInTheDocument();
    await expect
      .element(dialog.getByRole("button", { name: "Link (Ask first)", exact: true }))
      .not.toBeInTheDocument();
    await dialog.getByRole("button", { name: "Done", exact: true }).click();

    // With Mac saved too, and Windows PC on a version from before links: what to do about it.
    savedComputersHarness.registryById[mac] = savedRecord(mac, "Mac");
    savedComputersHarness.runtimeById[mac] = connectedRuntime(mac, "Mac");
    useStore.getState().syncServerShellSnapshot(
      decodeShellSnapshot({
        snapshotSequence: 1,
        projects: [],
        threads: [
          {
            id: "thread-on-mac",
            projectId: "project-on-mac",
            title: "Fix the installer",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            runtimeMode: "auto",
            branch: null,
            worktreePath: null,
            latestTurn: null,
            createdAt: "2036-04-07T00:00:00.000Z",
            updatedAt: "2036-04-07T00:00:00.000Z",
            session: null,
            latestUserMessageAt: null,
            hasPendingApprovals: false,
            hasPendingUserInput: false,
            hasActionableProposedPlan: false,
          },
        ],
        updatedAt: "2036-04-07T00:00:00.000Z",
      }),
      mac,
    );
    onTestFinished(() => {
      closeMoveThreadsDialog();
      useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
    });
    const olderDescriptor = linksDescriptor(windows, "Windows PC");
    savedComputersHarness.addSavedEnvironment.mockImplementationOnce(async () => {
      savedComputersHarness.patchRuntime(windows, {
        descriptor: {
          ...olderDescriptor,
          capabilities: { ...olderDescriptor.capabilities, computerLinks: false },
        },
      });
      return savedRecord(windows, "Windows PC");
    });
    dialog = await addWindows();
    await expect.element(dialog.getByText(/update Threadlines on Windows PC/)).toBeInTheDocument();
    await dialog.getByRole("button", { name: "Done", exact: true }).click();

    // On this version, its connection still opening and Mac's too: no Done to
    // press past the question.
    savedComputersHarness.patchRuntime(mac, { connectionState: "connecting" });
    savedComputersHarness.addSavedEnvironment.mockImplementationOnce(async () => {
      savedComputersHarness.patchRuntime(windows, {
        connectionState: "connecting",
        descriptor: null,
      });
      return savedRecord(windows, "Windows PC");
    });
    const invite = (environmentId: EnvironmentId, label: string) => ({
      hostId: RelayHostId.make(`host-${environmentId}`),
      relayOrigin: "https://relay.example.test",
      inviteId: RelayInviteId.make(`invite-${environmentId}`),
      inviteSecret: "secret",
      hostPublicKey: "key",
      directOrigins: [],
      environmentId,
      label,
      expiresAt: "2036-04-07T00:10:00.000Z",
    });
    // Each computer's own links arrive before its accept answers, as they do for real.
    const clientFor = (environmentId: EnvironmentId, label: string) => ({
      createInvite: vi.fn(async () => invite(environmentId, label)),
      accept: vi.fn(async ({ invite: to }: { invite: ReturnType<typeof invite> }) => {
        useComputerLinksStore.getState().put(environmentId, {
          outbound: [
            {
              linkId: ComputerLinkId.make(`link-${environmentId}`),
              remoteEnvironmentId: to.environmentId,
              remoteLabel: to.label,
              remotePlatform: null,
              state: "active",
              connection: "idle",
              route: null,
              createdAt: "2036-04-07T00:00:00.000Z",
              lastConnectedAt: null,
              lastError: null,
            },
          ],
          inbound: [],
          pending: [],
        });
        return { state: "active" };
      }),
    });
    const macClient = clientFor(mac, "Mac");
    const windowsClient = clientFor(windows, "Windows PC");
    __setComputerLinksClientForTests(mac, macClient as unknown as ComputerLinksClient);
    __setComputerLinksClientForTests(windows, windowsClient as unknown as ComputerLinksClient);
    dialog = await addWindows();
    const finishing = dialog.getByText("Finishing the connection");
    const done = dialog.getByRole("button", { name: "Done", exact: true });
    await expect.element(finishing).toBeInTheDocument();
    await expect.element(done).not.toBeInTheDocument();
    savedComputersHarness.patchRuntime(windows, connectedRuntime(windows, "Windows PC"));
    await expect.element(finishing).toBeInTheDocument();
    await expect.element(done).not.toBeInTheDocument();
    // Both open, but neither has said which links it has: they could be linked already.
    savedComputersHarness.patchRuntime(mac, connectedRuntime(mac, "Mac"));
    await expect.element(finishing).toBeInTheDocument();
    await expect.element(dialog.getByText("Link Mac and Windows PC?")).not.toBeInTheDocument();

    // Known: the question, naming both, and Link makes both directions.
    for (const computer of [mac, windows]) {
      useComputerLinksStore.getState().put(computer, { outbound: [], inbound: [], pending: [] });
    }
    await expect.element(dialog.getByText("Link Mac and Windows PC?")).toBeInTheDocument();
    await expect.element(dialog.getByText(/move threads between them/)).toBeInTheDocument();
    await expect
      .element(dialog.getByRole("combobox", { name: "Link with" }))
      .toMatchTextContent("Mac");
    await dialog.getByRole("button", { name: "Link (Ask first)", exact: true }).click();
    await vi.waitFor(() => {
      expect(windowsClient.accept).toHaveBeenCalledWith({ invite: invite(mac, "Mac") });
      expect(macClient.accept).toHaveBeenCalledWith({ invite: invite(windows, "Windows PC") });
    });

    // Linked: it says so and offers what the link is for.
    await expect.element(dialog.getByText("Mac and Windows PC are linked.")).toBeInTheDocument();
    await dialog.getByRole("button", { name: "Move threads to Windows PC", exact: true }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(page.getByTestId("move-threads-dialog")).toBeInTheDocument();
  });

  it("orders CPU by thread by the last minute's average, not by each refresh", async () => {
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    onTestFinished(() => focus.mockRestore());
    const read = (
      groups: ReadonlyArray<{
        readonly id: "threadlines" | "opencode" | "thread";
        readonly avg: number;
        readonly now: number;
      }>,
    ): ServerThreadCpuUsageResult => ({
      readAt: makeUtc("2036-04-07T00:00:00.000Z"),
      windowMs: 60_000,
      coreCount: 18,
      machineCpuPercent: 940,
      groups: groups.map(({ id, avg, now }) => {
        const numbers = {
          cpuPercent: now,
          avgCpuPercent: avg,
          rssBytes: 64 * 1024 * 1024,
          processCount: 2,
          topProcesses: [
            { pid: 42, command: "/usr/local/bin/node vitest run", cpuPercent: now, rssBytes: 1024 },
          ],
        };
        return id === "thread"
          ? { kind: "thread", threadId: ThreadId.make("thread-gone"), ...numbers }
          : id === "opencode"
            ? { kind: "shared", provider: ProviderDriverKind.make("opencode"), ...numbers }
            : { kind: "threadlines", ...numbers };
      }),
      error: Option.none(),
    });
    const getThreadCpuUsage = vi
      .fn()
      .mockResolvedValueOnce(
        read([
          { id: "threadlines", avg: 50, now: 10 },
          { id: "thread", avg: 300, now: 5 },
          { id: "opencode", avg: 120, now: 400 },
        ]),
      )
      .mockResolvedValue(
        read([
          { id: "threadlines", avg: 60, now: 900 },
          { id: "thread", avg: 290, now: 0 },
          { id: "opencode", avg: 130, now: 20 },
        ]),
      );
    window.nativeApi = { server: { getThreadCpuUsage } } as unknown as LocalApi;

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ThreadCpuUsageSection refreshMs={20} />
      </TestAppProviders>,
    );

    const order = async () =>
      (await page.getByTestId("thread-cpu-row").all()).map((row) =>
        row.element().getAttribute("data-group"),
      );
    await expect.element(page.getByText("9.4 of 18 cores busy", { exact: false })).toBeVisible();
    await expect.element(page.getByText("OpenCode", { exact: true })).toBeVisible();
    await expect.element(page.getByText("A thread not listed here")).toBeVisible();
    expect(await order()).toEqual(["thread:thread-gone", "shared:opencode", "threadlines"]);

    await vi.waitFor(() => expect(getThreadCpuUsage.mock.calls.length).toBeGreaterThanOrEqual(2));
    await expect.element(page.getByText("900%", { exact: true })).toBeVisible();
    expect(await order()).toEqual(["thread:thread-gone", "shared:opencode", "threadlines"]);
  });

  it("distinguishes configured Claude chat auth from verified usage", async () => {
    const claude = createClaudeProvider();
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [
        {
          ...claude,
          auth: {
            status: "authenticated",
            label: "Claude Max Subscription",
            capabilities: {
              chat: {
                status: "configured",
                detail: "A credential was found locally.",
              },
              usage: {
                status: "verified",
                detail: "Subscription usage was fetched successfully.",
              },
            },
          },
        },
      ],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    await expect.element(page.getByText(/Credential configured · Claude Max/)).toBeInTheDocument();
    await openProviderDetails("Claude");
    await expect.element(page.getByText("Chat configured")).toBeVisible();
    await expect.element(page.getByText("Usage verified")).toBeVisible();
  });

  it("says a Claude row is signed out of usage and opens its sign-in from there", async () => {
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [
        {
          ...createClaudeProvider(),
          auth: {
            status: "authenticated",
            type: "maxplan",
            label: "Claude Max Subscription",
            capabilities: {
              chat: { status: "configured" },
              usage: { status: "unavailable", reason: "signed_out" },
            },
          },
        },
      ],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    const signedOut = page.getByRole("button", {
      name: "Claude usage. Claude is signed out. Sign in to see usage.",
    });
    await expect.element(signedOut).toMatchTextContent("Usage signed out");
    // No empty meter stands in for a reading the app does not have.
    const row = signedOut.element().closest('[data-testid="provider-instance-row"]');
    expect(row?.textContent).not.toContain("0%");

    await signedOut.click();
    await expect.element(page.getByText("Account & Sign-in")).toBeVisible();
  });

  it("does not send a Claude row to sign-in over a usage check that only failed", async () => {
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [
        {
          ...createClaudeProvider(),
          auth: {
            status: "authenticated",
            type: "maxplan",
            label: "Claude Max Subscription",
            capabilities: {
              chat: { status: "configured" },
              usage: { status: "unavailable", reason: "rate_limited" },
            },
          },
        },
      ],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    await page
      .getByRole("button", {
        name: "Claude usage. Claude is limiting usage checks. Trying again soon.",
      })
      .click();
    // The row opens on its Usage tab, which explains it; nothing asks for a sign-in.
    await expect
      .element(page.getByText("Claude is limiting usage checks. Trying again soon."))
      .toBeVisible();
    await expect.element(page.getByText("Account & Sign-in")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
  });

  it("signs a provider in without leaving settings", async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      shell: { openExternal },
      server: {},
    } as unknown as LocalApi;
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [
        {
          ...createClaudeProvider(),
          auth: { status: "unauthenticated" },
        },
      ],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    await openProviderDetails("Claude");
    const signIn = page.getByRole("button", { name: "Sign in", exact: true });
    await expect.element(signIn).toBeVisible();
    await signIn.click();

    await vi.waitFor(() => {
      expect(providerAuthHarness.startCalls).toEqual([
        { instanceId: "claudeAgent", flow: "login" },
      ]);
    });

    // This panel's own run, of a command that opens its page itself.
    providerAuthHarness.emit({
      instanceId: "claudeAgent",
      createdAt: "2026-08-03T00:00:00.000Z",
      type: "command",
      flow: "login",
      command: "claude auth login",
      flowId: "flow-1",
      ...(providerAuthHarness.startRequestIds[0]
        ? { requestId: providerAuthHarness.startRequestIds[0] }
        : {}),
      surface: "terminal",
      opensPageItself: true,
    });
    providerAuthHarness.emit({
      instanceId: "claudeAgent",
      createdAt: "2026-08-03T00:00:00.000Z",
      type: "status",
      status: "running",
      exitCode: null,
      detail: null,
    });
    providerAuthHarness.emit({
      instanceId: "claudeAgent",
      createdAt: "2026-08-03T00:00:01.000Z",
      type: "output",
      data: "Opening browser to complete sign-in\r\n",
    });

    await expect
      .element(page.getByText("Finish sign-in in your browser, then come back to this page."))
      .toBeVisible();
    await expect.element(page.getByText("Opening browser to complete sign-in")).toBeVisible();

    // Claude opened the page itself: the address it prints is a link, not a second tab.
    const fallbackUrl = "https://claude.com/cai/oauth/authorize?code=true&state=abc";
    providerAuthHarness.emit({
      instanceId: "claudeAgent",
      createdAt: "2026-08-03T00:00:01.500Z",
      type: "output",
      data: `If the browser didn't open, visit: ${fallbackUrl}\r\n`,
    });
    const openPage = page.getByRole("button", { name: "Open sign-in page" });
    await openPage.click();
    // Opened once, by the click.
    expect(openExternal.mock.calls).toEqual([[fallbackUrl]]);

    providerAuthHarness.emit({
      instanceId: "claudeAgent",
      createdAt: "2026-08-03T00:00:02.000Z",
      type: "status",
      status: "succeeded",
      exitCode: 0,
      detail: null,
    });

    await expect.element(page.getByText("Signed in", { exact: true })).toBeVisible();
  });

  it("asks Pi's sign-in questions in Settings and never shows a typed key", async () => {
    const piInstanceId = ProviderInstanceId.make("pi");
    const openExternal = vi.fn().mockResolvedValue(undefined);
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      shell: { openExternal },
      server: {},
    } as unknown as LocalApi;
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [
        {
          ...createClaudeProvider(),
          instanceId: piInstanceId,
          driver: ProviderDriverKind.make("pi"),
          displayName: "Pi",
          status: "error",
          auth: { status: "unauthenticated" },
          models: [],
        },
      ],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [piInstanceId]: { driver: ProviderDriverKind.make("pi"), enabled: true, config: {} },
        },
      },
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    await openProviderDetails("Pi", piInstanceId);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await vi.waitFor(() => {
      expect(providerAuthHarness.startCalls).toEqual([{ instanceId: "pi", flow: "login" }]);
    });
    expect(providerAuthHarness.startQuestions).toEqual([true]);

    const at = "2026-10-20T10:00:00.000Z";
    const emit = (
      event: Parameters<typeof providerAuthHarness.emit>[0] extends infer E
        ? E extends { readonly instanceId: string; readonly createdAt: string }
          ? Omit<E, "instanceId" | "createdAt">
          : never
        : never,
    ) => providerAuthHarness.emit({ instanceId: "pi", createdAt: at, ...event } as never);
    emit({
      type: "command",
      flow: "login",
      command: "Sign in to Pi",
      flowId: "flow-1",
      surface: "browser",
    });
    emit({ type: "status", status: "running", exitCode: null, detail: null });
    emit({
      type: "question",
      flowId: "flow-1",
      requestId: "choice-1",
      kind: "choice",
      message: "Choose what Pi connects to",
      options: [
        {
          id: "oauth:openai",
          label: "OpenAI (ChatGPT subscription)",
          group: "Sign in with an account",
        },
        { id: "api_key:anthropic", label: "Anthropic", group: "Use an API key", configured: true },
        { id: "api_key:groq", label: "Groq", group: "Use an API key" },
      ],
      settled: false,
    });

    await expect.element(page.getByText("Choose what Pi connects to")).toBeVisible();
    await expect.element(page.getByText("Sign in with an account")).toBeVisible();
    await expect.element(page.getByText("Connected")).toBeVisible();
    // Pi takes a pasted address in its own question, not the shared field.
    await expect
      .element(page.getByRole("textbox", { name: "Address the browser ended on" }))
      .not.toBeInTheDocument();
    await page.getByRole("option", { name: "Groq" }).click();
    await vi.waitFor(() => {
      expect(providerAuthHarness.respondCalls).toEqual([
        {
          instanceId: "pi",
          flowId: "flow-1",
          requestId: "choice-1",
          accept: true,
          value: "api_key:groq",
        },
      ]);
    });

    emit({
      type: "question",
      flowId: "flow-1",
      requestId: "choice-1",
      kind: "choice",
      message: "Choose what Pi connects to",
      settled: true,
    });
    emit({
      type: "question",
      flowId: "flow-1",
      requestId: "key-1",
      kind: "secret",
      message: "Enter Groq API key",
      settled: false,
    });
    const key = page.getByLabelText("Enter Groq API key");
    await expect.element(key).toHaveAttribute("type", "password");
    await key.fill("gsk-typed-secret");
    await page.getByRole("button", { name: "Continue" }).click();
    await vi.waitFor(() => {
      expect(providerAuthHarness.respondCalls.at(-1)).toEqual({
        instanceId: "pi",
        flowId: "flow-1",
        requestId: "key-1",
        accept: true,
        value: "gsk-typed-secret",
      });
    });
    emit({
      type: "question",
      flowId: "flow-1",
      requestId: "key-1",
      kind: "secret",
      message: "Enter Groq API key",
      settled: true,
    });
    await expect.element(page.getByLabelText("Enter Groq API key")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("gsk-typed-secret");

    // A device code stays up until the run ends, and opens nothing by itself.
    emit({
      type: "pageRequest",
      flowId: "flow-1",
      requestId: "code-1",
      url: "https://github.com/login/device",
      message: null,
      code: "ABCD-1234",
      settled: false,
    });
    await expect
      .element(page.getByTestId("provider-auth-device-code"))
      .toMatchTextContent("ABCD-1234");
    expect(openExternal).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Copy code and open page" }).click();
    expect(openExternal).toHaveBeenCalledWith("https://github.com/login/device");
    await expect.element(page.getByTestId("provider-auth-device-code")).toBeVisible();

    emit({ type: "status", status: "succeeded", exitCode: null, detail: null });
    await expect.element(page.getByText("Signed in", { exact: true })).toBeVisible();

    // Pi's own terminal sign-in is still one click away.
    await page.getByText("Prefer your own terminal?").click();
    await expect.element(page.getByText("Then type /login and pick a provider.")).toBeVisible();
    await page.getByRole("button", { name: "Open it here" }).click();
    await vi.waitFor(() => {
      expect(providerAuthHarness.startQuestions).toEqual([true, false]);
    });
  });

  it("signs a signed-out provider in from its row without opening the card first", async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      shell: { openExternal },
      server: {},
    } as unknown as LocalApi;
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [
        {
          ...createClaudeProvider(),
          auth: { status: "unauthenticated" },
        },
      ],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    await page.getByRole("button", { name: "Sign in to Claude" }).click();

    await vi.waitFor(() => {
      expect(providerAuthHarness.startCalls).toEqual([
        { instanceId: "claudeAgent", flow: "login" },
      ]);
    });
    // The card opens on its Account section so the sign-in progress is in view.
    await expect
      .element(page.getByRole("button", { name: "Sign in", exact: true }), { timeout: 5_000 })
      .toBeVisible();

    // A command that leaves its page to Threadlines (fx in WSL prints a device
    // page and waits): the row that started the run opens it, once, though
    // the card shows the same run.
    const devicePage = "https://vercel.com/oauth/device?user_code=ROWS-1234";
    providerAuthHarness.emit({
      instanceId: "claudeAgent",
      createdAt: "2026-08-03T00:00:00.000Z",
      type: "command",
      flow: "login",
      command: "fx login",
      flowId: "flow-row",
      ...(providerAuthHarness.startRequestIds[0]
        ? { requestId: providerAuthHarness.startRequestIds[0] }
        : {}),
      surface: "terminal",
      opensPageItself: false,
    });
    providerAuthHarness.emit({
      instanceId: "claudeAgent",
      createdAt: "2026-08-03T00:00:00.000Z",
      type: "status",
      status: "running",
      exitCode: null,
      detail: null,
    });
    providerAuthHarness.emit({
      instanceId: "claudeAgent",
      createdAt: "2026-08-03T00:00:01.000Z",
      type: "output",
      data: `Open ${devicePage}\r\nCode: ROWS-1234\r\n`,
    });
    await vi.waitFor(() => {
      expect(openExternal.mock.calls).toEqual([[devicePage]]);
    });

    // The next run prints the same page (a fixed device page): it opens again.
    providerAuthHarness.emit({
      instanceId: "claudeAgent",
      createdAt: "2026-08-03T00:00:02.000Z",
      type: "status",
      status: "failed",
      exitCode: 1,
      detail: null,
    });
    await page.getByRole("button", { name: "Sign in to Claude" }).click();
    await vi.waitFor(() => {
      expect(providerAuthHarness.startRequestIds).toHaveLength(2);
    });
    providerAuthHarness.emit({
      instanceId: "claudeAgent",
      createdAt: "2026-08-03T00:00:03.000Z",
      type: "command",
      flow: "login",
      command: "fx login",
      flowId: "flow-row-2",
      ...(providerAuthHarness.startRequestIds[1]
        ? { requestId: providerAuthHarness.startRequestIds[1] }
        : {}),
      surface: "terminal",
      opensPageItself: false,
    });
    providerAuthHarness.emit({
      instanceId: "claudeAgent",
      createdAt: "2026-08-03T00:00:03.000Z",
      type: "status",
      status: "running",
      exitCode: null,
      detail: null,
    });
    providerAuthHarness.emit({
      instanceId: "claudeAgent",
      createdAt: "2026-08-03T00:00:04.000Z",
      type: "output",
      data: `Open ${devicePage}\r\nCode: ROWS-1234\r\n`,
    });
    await vi.waitFor(() => {
      expect(openExternal.mock.calls).toEqual([[devicePage], [devicePage]]);
    });
  });

  it("switches Antigravity to a Gemini API key in one save, then checks the key", async () => {
    const updateSettings = vi
      .fn<LocalApi["server"]["updateSettings"]>()
      .mockResolvedValue(DEFAULT_SERVER_SETTINGS);
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: { updateSettings },
      shell: { openExternal: vi.fn().mockResolvedValue(undefined) },
    } as unknown as LocalApi;
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [
        {
          ...createClaudeProvider(),
          instanceId: ProviderInstanceId.make("antigravity"),
          driver: ProviderDriverKind.make("antigravity"),
          displayName: "Antigravity",
          version: "1.3.0",
          auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
        },
      ],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    await openProviderDetails("Antigravity");
    await expect
      .element(page.getByRole("radio", { name: /Google account/ }))
      .toHaveAttribute("aria-checked", "true");
    await page.getByRole("radio", { name: /Gemini API key/ }).click();
    // Per-use methods say so before anything is saved.
    await expect
      .element(page.getByText("Google bills each request to you", { exact: false }))
      .toBeVisible();
    const switchButton = page.getByRole("button", { name: "Switch to Gemini API key" });
    await expect.element(switchButton).toBeDisabled();
    await page.getByLabelText("Gemini API key").fill("AIzaSyTestKey000000000007Qx2");
    await switchButton.click();

    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenCalledTimes(1);
    });
    const saved =
      updateSettings.mock.calls[0]![0].providerInstances?.[ProviderInstanceId.make("antigravity")];
    expect(saved?.config).toMatchObject({ authMethod: "gemini-api-key" });
    expect(saved?.environment).toEqual([
      { name: "GEMINI_API_KEY", value: "AIzaSyTestKey000000000007Qx2", sensitive: true },
    ]);
    // The key check starts once the save landed.
    await vi.waitFor(() => {
      expect(providerAuthHarness.startCalls).toEqual([
        { instanceId: "antigravity", flow: "login" },
      ]);
    });
  });

  it("shows Grok Build with Sign out and surfaces only explicit retired Grok entries for safe removal", async () => {
    const removeProviderAccount = vi.fn().mockResolvedValue(undefined);
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: { removeProviderAccount },
      shell: { openExternal: vi.fn().mockResolvedValue(undefined) },
    } as unknown as LocalApi;
    const grokExtraId = ProviderInstanceId.make("grok_work_123456");
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providers: {
          ...DEFAULT_SERVER_SETTINGS.providers,
          cursor: {
            ...DEFAULT_SERVER_SETTINGS.providers.cursor,
            enabled: true,
          },
          grok: {
            ...DEFAULT_SERVER_SETTINGS.providers.grok,
            enabled: true,
          },
        },
        providerInstances: {
          [grokExtraId]: {
            driver: ProviderDriverKind.make("grok"),
            displayName: "Work",
            enabled: true,
            config: { enabled: true },
          },
        },
      },
      providers: [
        {
          ...createClaudeProvider(),
          instanceId: ProviderInstanceId.make("cursor"),
          driver: ProviderDriverKind.make("cursor"),
          displayName: "Grok Build",
          version: "1.5.4",
          auth: {
            status: "authenticated",
            type: "oauth",
            label: "Grok Build account",
            email: "will@example.com",
          },
        },
      ],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    // Grok Build renders under its new display name and supports Sign out.
    await openProviderDetails("Grok Build");
    await expect.element(page.getByRole("button", { name: "Sign out" })).toBeVisible();

    // Only the explicit providerInstances retired Grok entry appears under Retired,
    // never a synthesized row from legacy settings.providers.grok.
    const retiredRows = Array.from(
      document.querySelectorAll<HTMLElement>('[data-agent-status="retired"]'),
    );
    expect(retiredRows.map((row) => row.dataset.providerInstanceId)).toEqual([String(grokExtraId)]);
    await expect.element(page.getByText("Grok · Work", { exact: true })).toBeVisible();

    // Removing the retired entry opens confirmation mentioning ~/.grok is untouched.
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog.getByText(/~\/\.grok is left untouched/)).toBeVisible();
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();

    await vi.waitFor(() => {
      expect(removeProviderAccount).toHaveBeenCalledWith({ instanceId: grokExtraId });
    });
  });

  async function renderCodexWorkspaces(
    options: Pick<ServerProvider["auth"], "workspaces" | "supportsChatgptAccountSwitching">,
  ) {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      shell: { openExternal },
      server: {},
    } as unknown as LocalApi;
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [
        {
          ...createCodexProviderWithResetCredits(),
          auth: {
            status: "authenticated",
            type: "chatgpt",
            email: "will@example.com",
            label: "ChatGPT Business",
            ...options,
          },
        },
      ],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    return openExternal;
  }

  it("switches saved ChatGPT logins even when they share a workspace", async () => {
    await renderCodexWorkspaces({
      supportsChatgptAccountSwitching: true,
      workspaces: [
        {
          id: "personal",
          kind: "personal",
          sessionId: "one",
          loginLabel: "will@example.com",
          current: true,
        },
        {
          id: "acct-acme",
          name: "Acme",
          sessionId: "one",
          loginLabel: "will@example.com",
          current: false,
        },
        {
          id: "acct-acme",
          name: "Acme",
          sessionId: "two",
          loginLabel: "dev@example.com",
          current: false,
        },
      ],
    });
    await openProviderDetails("Codex");
    const switchButton = page.getByRole("button", { name: "Switch", exact: true });
    await expect.element(switchButton).toBeDisabled();
    await page.getByRole("combobox", { name: "Workspace" }).click();
    await page.getByRole("option", { name: /Acme.*dev@example.com/ }).click();
    await expect
      .element(page.getByRole("combobox", { name: "Workspace" }))
      .toHaveTextContent("Acme · dev@example.com");
    await switchButton.click();
    await vi.waitFor(() => {
      expect(providerAuthHarness.startCalls).toEqual([
        {
          instanceId: "codex",
          flow: "switch-workspace",
          workspaceId: "acct-acme",
          sessionId: "two",
        },
      ]);
    });
  });

  it("opens and cancels a saved ChatGPT login with only one workspace", async () => {
    const openExternal = await renderCodexWorkspaces({
      supportsChatgptAccountSwitching: true,
      workspaces: [
        {
          id: "personal",
          kind: "personal",
          sessionId: "one",
          loginLabel: "will@example.com",
          current: true,
        },
      ],
    });
    await openProviderDetails("Codex");
    await expect.element(page.getByRole("combobox", { name: "Workspace" })).not.toBeInTheDocument();
    await page.getByRole("button", { name: "Add ChatGPT login" }).click();
    await vi.waitFor(() =>
      expect(providerAuthHarness.startCalls).toEqual([
        { instanceId: "codex", flow: "add-account" },
      ]),
    );
    const base = { instanceId: "codex", createdAt: "2026-11-06T00:00:00.000Z" };
    providerAuthHarness.emit({
      ...base,
      type: "command",
      flow: "add-account",
      command: "Add ChatGPT account",
      flowId: "add-one",
      requestId: providerAuthHarness.startRequestIds[0]!,
      surface: "browser",
    });
    providerAuthHarness.emit({
      ...base,
      type: "status",
      status: "running",
      exitCode: null,
      detail: null,
    });
    const url = "https://auth.example.com/chatgpt?state=add";
    providerAuthHarness.emit({ ...base, type: "output", data: `${url}\r\n` });
    await vi.waitFor(() => expect(openExternal).toHaveBeenCalledWith(url));
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(providerAuthHarness.client.stop).toHaveBeenCalledWith({
      instanceId: "codex",
      flowId: "add-one",
    });
    await expect
      .element(page.getByRole("button", { name: "Open sign-in page" }))
      .not.toBeInTheDocument();
  });

  it("switches Codex to another ChatGPT workspace from its Account tab", async () => {
    await renderCodexWorkspaces({
      workspaces: [
        { id: "acct-personal", kind: "personal", current: true },
        { id: "acct-acme", name: "Acme", kind: "workspace", current: false },
      ],
    });
    // The row says which workspace Codex is in.
    await expect.element(page.getByText("· Personal", { exact: true })).toBeVisible();
    await openProviderDetails("Codex");
    await expect
      .element(page.getByRole("button", { name: "Add ChatGPT login" }))
      .not.toBeInTheDocument();
    const switchButton = page.getByRole("button", { name: "Switch", exact: true });
    await expect.element(switchButton).toBeDisabled();

    await page.getByRole("combobox", { name: "Workspace" }).click();
    await page.getByRole("option", { name: "Acme" }).click();
    await switchButton.click();
    await vi.waitFor(() => {
      expect(providerAuthHarness.startCalls).toEqual([
        { instanceId: "codex", flow: "switch-workspace", workspaceId: "acct-acme" },
      ]);
    });

    const emit = (
      event: Parameters<typeof providerAuthHarness.emit>[0] extends infer E
        ? E extends unknown
          ? Omit<E, "instanceId" | "createdAt">
          : never
        : never,
    ) =>
      providerAuthHarness.emit({
        instanceId: "codex",
        createdAt: "2026-11-06T00:00:00.000Z",
        ...event,
      } as never);
    emit({
      type: "command",
      flow: "switch-workspace",
      command: "Switch ChatGPT workspace",
      flowId: "flow-switch",
      ...(providerAuthHarness.startRequestIds[0]
        ? { requestId: providerAuthHarness.startRequestIds[0] }
        : {}),
      surface: "browser",
    });
    emit({ type: "status", status: "running", exitCode: null, detail: null });
    emit({ type: "output", data: "Stopping Codex chats on this computer…\r\n" });
    await expect.element(page.getByText("Switching workspace", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Stopping Codex chats on this computer…")).toBeVisible();

    emit({ type: "output", data: "Switched to Acme.\r\n" });
    emit({ type: "status", status: "succeeded", exitCode: null, detail: null });
    await expect.element(page.getByText("Switched to Acme.", { exact: true })).toBeVisible();
  });

  it("opens Grok Build's browser sign-in page only on a device it didn't already open it on", async () => {
    // The desktop app, whose own server runs Grok Build on this computer.
    window.desktopBridge = createDesktopBridgeStub();
    const openExternal = vi.fn().mockResolvedValue(undefined);
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      shell: { openExternal },
      server: {},
    } as unknown as LocalApi;
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providers: {
          ...DEFAULT_SERVER_SETTINGS.providers,
          cursor: {
            ...DEFAULT_SERVER_SETTINGS.providers.cursor,
            enabled: true,
          },
        },
      },
      providers: [
        {
          ...createClaudeProvider(),
          instanceId: ProviderInstanceId.make("cursor"),
          driver: ProviderDriverKind.make("cursor"),
          displayName: "Grok Build",
          version: "1.5.4",
          auth: { status: "authenticated", type: "oauth", label: "Grok Build account" },
        },
      ],
    });
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );
    await openProviderDetails("Grok Build");

    // Grok Build's own run of its sign-in, which opens the page on the server's computer.
    const runSignIn = (run: number, url: string) => {
      providerAuthHarness.emit({
        instanceId: "cursor",
        createdAt: "2026-08-03T00:00:00.000Z",
        type: "command",
        flow: "login",
        command: "Sign in with Grok Build",
        flowId: `cursor-${run}`,
        ...(providerAuthHarness.startRequestIds[run]
          ? { requestId: providerAuthHarness.startRequestIds[run] }
          : {}),
        surface: "browser",
        opensPageItself: true,
      });
      providerAuthHarness.emit({
        instanceId: "cursor",
        createdAt: "2026-08-03T00:00:00.000Z",
        type: "status",
        status: "running",
        exitCode: null,
        detail: null,
      });
      providerAuthHarness.emit({
        instanceId: "cursor",
        createdAt: "2026-08-03T00:00:01.000Z",
        type: "output",
        data: `${url}\r\nApprove the sign-in on that page.\r\n`,
      });
    };

    // On this computer: the server opened it, so Threadlines only offers the link.
    await page.getByRole("button", { name: "Sign in again" }).click();
    await vi.waitFor(() => {
      expect(providerAuthHarness.startRequestIds).toHaveLength(1);
    });
    runSignIn(0, "https://cursor.com/loginDeepControl?challenge=HERE-0001");
    await expect.element(page.getByRole("button", { name: "Open sign-in page" })).toBeVisible();

    // From another device: Threadlines opens it here.
    providerAuthHarness.emit({
      instanceId: "cursor",
      createdAt: "2026-08-03T00:00:02.000Z",
      type: "status",
      status: "failed",
      exitCode: null,
      detail: "Sign-in timed out after 10 minutes. Try again.",
    });
    await page.getByRole("button", { name: "Try again" }).first().click();
    await vi.waitFor(() => {
      expect(providerAuthHarness.startRequestIds).toHaveLength(2);
    });
    Reflect.deleteProperty(window, "desktopBridge");
    const remotePage = "https://cursor.com/loginDeepControl?challenge=AWAY-0002";
    runSignIn(1, remotePage);
    await vi.waitFor(() => {
      expect(openExternal.mock.calls).toEqual([[remotePage]]);
    });
  });

  it("fills a complete sparse lifetime history with zero-usage dates through today", async () => {
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [createCodexProviderWithTokenHistory()],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    await openProviderDetails("Codex");
    await page.getByRole("button", { name: "Usage", exact: true }).click();

    const beforeFirstActivity = formatTokenActivityTestDate(utcDateKeyAtOffset(-41));
    const missingActivityDate = formatTokenActivityTestDate(utcDateKeyAtOffset(-39));
    const today = formatTokenActivityTestDate(utcDateKeyAtOffset(0));
    const visibleActivityGrid = page.getByLabelText("Token history daily token activity").last();
    await expect
      .element(visibleActivityGrid.getByLabelText(`0 tokens on ${beforeFirstActivity}`))
      .toBeVisible();
    await expect
      .element(visibleActivityGrid.getByLabelText(`0 tokens on ${missingActivityDate}`))
      .toBeVisible();
    await expect.element(visibleActivityGrid.getByLabelText(`0 tokens on ${today}`)).toBeVisible();
  });

  it("shows paired-computer Claude token history with an all-machines link", async () => {
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [createClaudeProviderWithTokenHistory()],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    await openProviderDetails("Claude");
    await page.getByRole("button", { name: "Usage", exact: true }).click();

    await expect.element(page.getByText("Local token activity").first()).toBeVisible();
    await expect
      .element(page.getByText("Observed on this computer from Claude Code history."))
      .toBeVisible();
    const allMachinesLink = page.getByRole("link", { name: "View all machines" });
    await expect.element(allMachinesLink).toHaveAttribute("href", "/usage");
    const root = document.documentElement;
    const hadDarkClass = root.classList.contains("dark");
    root.classList.add("dark");
    try {
      await allMachinesLink.hover();
      const expectedHoverColor = getComputedStyle(root)
        .getPropertyValue("--primary-readable")
        .trim();
      await vi.waitFor(() => {
        expect(getComputedStyle(allMachinesLink.element()).color).toBe(expectedHoverColor);
      });
    } finally {
      if (!hadDarkClass) root.classList.remove("dark");
    }

    const today = formatTokenActivityTestDate(utcDateKeyAtOffset(0));
    const visibleActivityGrid = page
      .getByLabelText("Local token activity daily token activity")
      .last();
    await expect.element(visibleActivityGrid.getByLabelText(`0 tokens on ${today}`)).toBeVisible();
    // Before the known days: usage still shows, a day without any is unknown, not zero.
    const earlyUsageDate = formatTokenActivityTestDate(utcDateKeyAtOffset(-40));
    const earlyQuietDate = formatTokenActivityTestDate(utcDateKeyAtOffset(-39));
    await expect
      .element(visibleActivityGrid.getByLabelText(new RegExp(`tokens on ${earlyUsageDate}$`)))
      .toBeVisible();
    await expect
      .element(visibleActivityGrid.getByLabelText(`Usage unavailable on ${earlyQuietDate}`))
      .toBeVisible();

    // With unknown days behind it, a running total is a floor, never an exact sum.
    await page.getByRole("button", { name: "Cumulative" }).last().click();
    const cumulativeGrid = page
      .getByLabelText("Local token activity cumulative token activity")
      .last();
    // A week after the first usage and before the known range still shows the floor.
    const unknownDayMs = Date.parse(`${utcDateKeyAtOffset(-34)}T00:00:00.000Z`);
    const unknownWeekStart = new Date(
      unknownDayMs - new Date(unknownDayMs).getUTCDay() * 86_400_000,
    )
      .toISOString()
      .slice(0, 10);
    await expect
      .element(
        cumulativeGrid.getByLabelText(
          `At least 4k tokens through week of ${formatTokenActivityTestDate(unknownWeekStart)}`,
        ),
      )
      .toBeVisible();
    const weekLabels = [
      ...cumulativeGrid.element().querySelectorAll<HTMLElement>('[role="img"]'),
    ].map((week) => week.getAttribute("aria-label") ?? "");
    expect(weekLabels.filter((label) => /^\d/.test(label))).toEqual([]);
  });

  it("leaves days after today blank in the token calendar", async () => {
    // A Monday, so two days ahead falls inside the week the calendar shows.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-23T12:00:00.000Z"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const withBuckets = (
      dailyBuckets: ReadonlyArray<{ readonly startDate: string; readonly tokens: number }>,
    ): ServerProvider => {
      const provider = createClaudeProviderWithTokenHistory();
      const tokenUsage = provider.accountUsage?.tokenUsage;
      if (!provider.accountUsage || !tokenUsage) throw new Error("fixture has no token history");
      return {
        ...provider,
        accountUsage: { ...provider.accountUsage, tokenUsage: { ...tokenUsage, dailyBuckets } },
      };
    };
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [
        // Logged on a paired computer whose clock runs two days ahead.
        withBuckets([
          { startDate: "2026-11-23", tokens: 1000 },
          { startDate: "2026-11-25", tokens: 5000 },
        ]),
      ],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    await openProviderDetails("Claude");
    await page.getByRole("button", { name: "Usage", exact: true }).click();
    const dailyGrid = page.getByLabelText("Local token activity daily token activity").last();
    await expect
      .element(
        dailyGrid.getByLabelText(`1k tokens on ${formatTokenActivityTestDate("2026-11-23")}`),
      )
      .toBeVisible();
    expect(dailyGrid.getByLabelText(/^5k tokens/).elements()).toHaveLength(0);

    await page.getByRole("button", { name: "Weekly" }).last().click();
    await expect
      .element(
        page
          .getByLabelText("Local token activity weekly token activity")
          .last()
          .getByLabelText(`1k tokens on week of ${formatTokenActivityTestDate("2026-11-22")}`),
      )
      .toBeVisible();

    // Left open until Sunday: the calendar moves on to the new week.
    await page.getByRole("button", { name: "Daily" }).last().click();
    vi.setSystemTime(new Date("2026-11-29T01:00:00.000Z"));
    window.dispatchEvent(new Event("focus"));
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [withBuckets([{ startDate: "2026-11-29", tokens: 2000 }])],
    });
    await expect
      .element(
        page
          .getByLabelText("Local token activity daily token activity")
          .last()
          .getByLabelText(`2k tokens on ${formatTokenActivityTestDate("2026-11-29")}`),
      )
      .toBeVisible();
  });

  it("configures Claude fallback models from the provider models list", async () => {
    const updateSettings = vi
      .fn<LocalApi["server"]["updateSettings"]>()
      .mockResolvedValue(DEFAULT_SERVER_SETTINGS);
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: {
        updateSettings,
      },
    } as unknown as LocalApi;

    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [createClaudeProvider()],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    await openProviderDetails("Claude");
    await page.getByRole("button", { name: "Models" }).click();
    await page.getByRole("button", { name: "Add Claude Sonnet 4.6 to fallback chain" }).click();

    await expect.element(page.getByText("fallback 1")).toBeInTheDocument();
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          providerInstances: expect.objectContaining({
            [ProviderInstanceId.make("claudeAgent")]: expect.objectContaining({
              config: expect.objectContaining({
                fallbackModel: ["claude-sonnet-4-6"],
              }),
            }),
          }),
        }),
      );
    });
  });

  it("runs one-click provider updates from the provider card", async () => {
    const updateProvider = vi.fn<LocalApi["server"]["updateProvider"]>().mockResolvedValue({
      providers: [createOutdatedProvider("codex")],
    });
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: {
        updateProvider,
      },
    } as unknown as LocalApi;

    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [createOutdatedProvider("codex")],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    await page.getByRole("button", { name: /^Update (Codex|Claude) to / }).click();
    await expect.element(page.getByRole("button", { name: "Update now" })).toBeInTheDocument();
    await page.getByRole("button", { name: "Update now" }).click();

    expect(updateProvider).toHaveBeenCalledWith({
      provider: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex"),
    });
  });

  it("installs a missing provider CLI from the provider card", async () => {
    const updateProvider = vi.fn<LocalApi["server"]["updateProvider"]>().mockResolvedValue({
      providers: [createMissingClaudeProvider({ canInstall: true })],
    });
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: {
        updateProvider,
      },
    } as unknown as LocalApi;

    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [createMissingClaudeProvider({ canInstall: true })],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    // The button replaces the manual recipe; the diagnosis sentence stays.
    await expect
      .element(page.getByText("Claude Agent CLI (`claude`) is not installed or not on PATH."))
      .toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "https://claude.com/product/claude-code" }))
      .not.toBeInTheDocument();
    await page.getByRole("button", { name: "Install Claude" }).click();

    expect(updateProvider).toHaveBeenCalledWith({
      provider: ProviderDriverKind.make("claudeAgent"),
      instanceId: ProviderInstanceId.make("claudeAgent"),
      action: "install",
    });
  });

  it("keeps every Install button still while installing several agents", async () => {
    const updateSettings = vi
      .fn<LocalApi["server"]["updateSettings"]>()
      .mockResolvedValue(DEFAULT_SERVER_SETTINGS);
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: { updateSettings, updateProvider: vi.fn().mockResolvedValue({ providers: [] }) },
    } as unknown as LocalApi;
    const offAndMissing = (driver: string): ServerProvider => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      checkedAt: "2026-05-04T10:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
      enabled: false,
      installed: false,
      version: null,
      status: "disabled",
      auth: { status: "unknown" },
      detection: { status: "notFound" },
    });
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [offAndMissing("muse"), offAndMissing("pi")],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    const row = (id: string) =>
      document.querySelector<HTMLElement>(`[data-provider-instance-id="${id}"]`)!;
    const tops = () => ({
      muse: row("muse").getBoundingClientRect().top,
      pi: row("pi").getBoundingClientRect().top,
    });
    const savedAsOn = (...drivers: string[]) =>
      applySettingsUpdated({
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: Object.fromEntries(
          drivers.map((driver) => [
            ProviderInstanceId.make(driver),
            { driver: ProviderDriverKind.make(driver), enabled: true },
          ]),
        ),
      });
    const installPi = page.getByRole("button", { name: "Install Pi" });
    await expect.element(installPi).toBeInTheDocument();
    row("pi").scrollIntoView({ block: "center" });
    const before = tops();

    await installPi.click();
    await expect.element(page.getByRole("switch", { name: "Use Pi" })).toBeChecked();
    // Still where it was, so the next click hits the row it aims at.
    expect(tops()).toEqual(before);

    // By keyboard. The server's answer to the first install comes after it.
    (page.getByRole("button", { name: "Install Muse Code" }).element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    savedAsOn("pi");
    await expect.element(page.getByRole("switch", { name: "Use Pi" })).toBeChecked();
    savedAsOn("pi", "muse");
    await expect.element(page.getByRole("switch", { name: "Use Muse Code" })).toBeChecked();
    expect(tops()).toEqual(before);

    // Focus outside doesn't count while the pointer is still on the list.
    const refresh = page.getByRole("button", { name: "Refresh provider status" });
    (refresh.element() as HTMLElement).focus();
    expect(tops()).toEqual(before);
    await userEvent.hover(page.getByText(/^Agents run on this computer/));
    await vi.waitFor(() => expect(tops()).not.toEqual(before));
  });

  it("reinstalls a provider CLI that cannot start, instead of offering a sign-in", async () => {
    // What a half-finished update leaves: the CLI is there, fails to start,
    // and the check could not read who is signed in.
    const brokenClaude: ServerProvider = {
      ...createClaudeProvider(),
      version: null,
      status: "error",
      runnable: false,
      auth: { status: "unknown" },
      message: "Claude Agent CLI is installed but failed to run. Missing optional dependency.",
      models: [],
      versionAdvisory: {
        status: "unknown",
        currentVersion: null,
        latestVersion: null,
        updateCommand: "npm install -g @anthropic-ai/claude-code@latest",
        canUpdate: true,
        installCommand: null,
        canInstall: false,
        canRepair: true,
        checkedAt: null,
        message: null,
      },
    };
    const updateProvider = vi.fn<LocalApi["server"]["updateProvider"]>().mockResolvedValue({
      providers: [brokenClaude],
    });
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: {
        updateProvider,
      },
    } as unknown as LocalApi;

    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [brokenClaude],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    await expect.element(page.getByText("Reinstalling should fix it.")).toBeVisible();
    await page.getByRole("button", { name: "Reinstall Claude" }).click();
    expect(updateProvider).toHaveBeenCalledWith({
      provider: ProviderDriverKind.make("claudeAgent"),
      instanceId: ProviderInstanceId.make("claudeAgent"),
      action: "repair",
    });

    // The Account tab says why signing in is not the fix.
    await page.getByRole("button", { name: "Toggle Claude details" }).click();
    await expect
      .element(page.getByText("Signing in won't work until Claude can start. Reinstall it first."))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: /^Sign in/ })).not.toBeInTheDocument();
  });

  it("adds another account from the header menu and starts signing it in", async () => {
    const workInstanceId = ProviderInstanceId.make("claudeAgent_work_ab12cd");
    const addProviderAccount = vi
      .fn<LocalApi["server"]["addProviderAccount"]>()
      .mockImplementation(async () => {
        // The server saves the account and its row appears, signed out.
        setServerConfigSnapshot({
          ...createBaseServerConfig(),
          providers: [
            createClaudeProvider(),
            {
              ...createClaudeProvider(),
              instanceId: workInstanceId,
              displayName: "Work",
              accentColor: "#16a34a",
              auth: { status: "unauthenticated" },
            },
          ],
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [workInstanceId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                displayName: "Work",
                accentColor: "#16a34a",
                enabled: true,
                config: { accountFolder: "/state/accounts/claudeAgent_work_ab12cd" },
              },
            },
          },
        });
        return { instanceId: workInstanceId };
      });
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: { addProviderAccount },
    } as unknown as LocalApi;
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [createClaudeProvider()],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    await page.getByRole("button", { name: "Add an account or provider instance" }).click();
    await page.getByRole("menuitem", { name: "Add a Claude account" }).click();

    const form = page.getByTestId("add-provider-account-form");
    await expect.element(form.getByRole("textbox", { name: "Name" })).toHaveValue("Work");
    await form.getByRole("button", { name: "Sign in to Claude" }).click();

    await vi.waitFor(() =>
      expect(addProviderAccount).toHaveBeenCalledWith({
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Work",
        accentColor: "#16a34a",
      }),
    );
    // The new row signs itself in; the agent's own row is left alone.
    await vi.waitFor(() => {
      expect(providerAuthHarness.startCalls).toEqual([
        { instanceId: "claudeAgent_work_ab12cd", flow: "login" },
      ]);
    });
    await expect
      .element(page.getByRole("button", { name: "Toggle Claude · Work details" }))
      .toHaveAttribute("aria-expanded", "true");
  });

  it("stops blocking Windows Claude processes and immediately starts updating", async () => {
    const provider = createClaudeUpdateLockFailedProvider();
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
    let finishUpdate!: (result: Awaited<ReturnType<LocalApi["server"]["updateProvider"]>>) => void;
    const updateProvider = vi.fn<LocalApi["server"]["updateProvider"]>().mockImplementation(
      () =>
        new Promise((resolve) => {
          finishUpdate = resolve;
        }),
    );
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: {
        resolveProviderUpdateBlockers,
        updateProvider,
      },
    } as unknown as LocalApi;

    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [provider],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    await page.getByRole("button", { name: /^Update (Codex|Claude) to / }).click();

    await expect
      .element(
        page.getByText("Claude is running in the background, so Windows can't replace claude.exe."),
      )
      .toBeInTheDocument();
    await expect.element(page.getByText("#< CLIXML")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Update now" })).not.toBeInTheDocument();

    await page.getByRole("button", { name: "Stop Claude and update" }).click();

    // While stopping blockers, the button clearly says "Stopping Claude" and never spins "Updating".
    await expect.element(page.getByRole("button", { name: "Stopping Claude" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Updating" })).not.toBeInTheDocument();
    expect(resolveProviderUpdateBlockers).toHaveBeenCalledWith({
      provider: ProviderDriverKind.make("claudeAgent"),
      instanceId: ProviderInstanceId.make("claudeAgent"),
    });
    expect(updateProvider).not.toHaveBeenCalled();

    // Once blockers are cleared, the update starts right away and the button transitions to "Updating".
    const clearedProvider = { ...provider };
    delete clearedProvider.updateState;
    finishStop({
      providers: [clearedProvider],
      stoppedProcessCount: 1,
      remainingProcessCount: 0,
      message: "Stopped 1 process running Claude. Run the update again.",
    });

    await vi.waitFor(() =>
      expect(updateProvider).toHaveBeenCalledWith({
        provider: ProviderDriverKind.make("claudeAgent"),
        instanceId: ProviderInstanceId.make("claudeAgent"),
      }),
    );
    await expect.element(page.getByRole("button", { name: "Updating" })).toBeDisabled();

    finishUpdate({ providers: [clearedProvider] });
  });

  it("keeps the process-lock retry action without updating when Claude processes remain", async () => {
    const provider = createClaudeUpdateLockFailedProvider();
    const remainingMessage =
      "Claude still has 1 process running. Close remaining Claude sessions and try again.";
    const resolveProviderUpdateBlockers = vi
      .fn<LocalApi["server"]["resolveProviderUpdateBlockers"]>()
      .mockResolvedValue({
        providers: [
          {
            ...provider,
            updateState: {
              status: "failed",
              startedAt: "2026-05-04T10:02:00.000Z",
              finishedAt: "2026-05-04T10:02:01.000Z",
              message: remainingMessage,
              output: null,
            },
          },
        ],
        stoppedProcessCount: 1,
        remainingProcessCount: 1,
        message: remainingMessage,
      });
    const updateProvider = vi.fn<LocalApi["server"]["updateProvider"]>();
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: {
        resolveProviderUpdateBlockers,
        updateProvider,
      },
    } as unknown as LocalApi;

    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers: [provider],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    await page.getByRole("button", { name: /^Update (Codex|Claude) to / }).click();
    await page.getByRole("button", { name: "Stop Claude and update" }).click();

    await expect.element(page.getByText(remainingMessage).first()).toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Stop Claude and update" }))
      .toBeEnabled();
    expect(updateProvider).not.toHaveBeenCalled();
  });

  it("shows Unavailable and the full unavailableReason when expanding a broken provider row", async () => {
    const workId = ProviderInstanceId.make("codex_work");
    const reason =
      "Cannot prepare Codex shadow home at C:\\Users\\alice\\.threadlines\\accounts\\work because C:\\Users\\alice\\.threadlines\\accounts\\work\\state_5.sqlite-shm already exists and is not a symlink. Move or remove that file, then turn this account off and on again.";
    const baseConfig = createBaseServerConfig();

    setServerConfigSnapshot({
      ...baseConfig,
      settings: {
        ...baseConfig.settings,
        providerInstances: {
          ...baseConfig.settings.providerInstances,
          [workId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Work",
            enabled: true,
            config: {
              shadowHomePath: "C:\\Users\\alice\\.threadlines\\accounts\\work",
            },
          },
        },
      },
      providers: [
        {
          instanceId: workId,
          driver: ProviderDriverKind.make("codex"),
          displayName: "Work",
          enabled: false,
          installed: false,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: reason,
          availability: "unavailable",
          unavailableReason: reason,
          checkedAt: "2026-11-27T12:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ],
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );

    const row = await vi.waitUntil(() =>
      document.querySelector<HTMLElement>(`[data-provider-instance-id="${workId}"]`),
    );
    expect(row.textContent).toContain("Unavailable");
    expect(row.textContent).not.toContain("Disabled");

    await openProviderDetails("Codex · Work", workId);

    const alert = page.elementLocator(row).getByRole("alert");
    await expect.element(alert).toBeVisible();
    await expect.element(alert).toHaveTextContent(reason);
    await expect
      .element(
        page.elementLocator(row).getByText("Fix the problem above first, then sign in here."),
      )
      .toBeVisible();
    expect(row.textContent).not.toContain("Turn Codex · Work on to sign in.");

    // Switching tabs keeps the error reason visible while editing configuration.
    await page.elementLocator(row).getByRole("button", { name: "Configuration" }).click();
    await expect.element(alert).toBeVisible();
    await expect.element(alert).toHaveTextContent(reason);
  });
});

describe("ThreadsSettingsPanel new thread defaults", () => {
  let mounted:
    | (Awaited<ReturnType<typeof render>> & {
        cleanup?: () => Promise<void>;
        unmount?: () => Promise<void>;
      })
    | null = null;

  const codexWithAstra = (): ServerProvider => ({
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-04T00:00:00.000Z",
    models: [
      { slug: "gpt-6-astra", name: "GPT-6 Astra", isCustom: false, capabilities: null },
      { slug: "gpt-6.1-sol", name: "GPT-6.1 Sol", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
  });
  const astra = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" };
  const sol = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };

  const mountWith = async (
    settings: Partial<ServerConfig["settings"]>,
    Panel: typeof ThreadsSettingsPanel = ThreadsSettingsPanel,
    device: {
      readonly saved?: typeof DEFAULT_CLIENT_SETTINGS;
      readonly updateClientSettings?: (patch: object) => Promise<object>;
    } = {},
    providers = [codexWithAstra()],
  ) => {
    const updateSettings = vi
      .fn<LocalApi["server"]["updateSettings"]>()
      .mockResolvedValue(DEFAULT_SERVER_SETTINGS);
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(device.saved ?? null),
        updateClientSettings: device.updateClientSettings ?? vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: { updateSettings },
    } as unknown as LocalApi;
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers,
      settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
    });
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <Panel />
      </TestAppProviders>,
    );
    return updateSettings;
  };

  beforeEach(async () => {
    resetServerStateForTests();
    await __resetLocalApiForTests();
    localStorage.clear();
  });

  afterEach(async () => {
    if (mounted) {
      const teardown = mounted.cleanup ?? mounted.unmount;
      await teardown?.call(mounted).catch(() => {});
    }
    mounted = null;
    Reflect.deleteProperty(window, "nativeApi");
    await resetTestPage();
    resetServerStateForTests();
    await __resetLocalApiForTests();
  });

  it("starts on the device's last used model, sets a default, and goes back to last used", async () => {
    const updateSettings = await mountWith({});

    await page.getByRole("button", { name: "Last used" }).click();
    await page.getByRole("tab", { name: "Codex" }).click();
    await page.getByRole("option", { name: /GPT-6 Astra/ }).click();
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({
        newThreadModelSelection: { instanceId: "codex", model: "gpt-6-astra" },
      });
    });
    await expect
      .element(page.getByText("Every new thread starts with this model and reasoning."))
      .toBeInTheDocument();

    await page.getByRole("button", { name: "GPT-6 Astra" }).first().click();
    await page.getByRole("button", { name: /Last used/ }).click();
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenLastCalledWith({ newThreadModelSelection: null });
    });
  });

  it("lets threads share a checkout only when chosen, and only while agents can start threads", async () => {
    const updateSettings = await mountWith({}, AgentAbilitiesPanel);
    const sharing = page.getByRole("switch", { name: "Threads can share a checkout" });
    await expect.element(sharing).not.toBeChecked();
    await sharing.click();
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({ agentThreadsShareWorktrees: true });
    });

    const teardown = mounted?.cleanup ?? mounted?.unmount;
    await teardown?.call(mounted);
    // Chosen, but agents can't start threads at all: it reads off and can't be changed.
    await mountWith({ agentThreads: "off", agentThreadsShareWorktrees: true }, AgentAbilitiesPanel);
    const riding = page.getByRole("switch", { name: "Threads can share a checkout" });
    await expect.element(riding).not.toBeChecked();
    await expect.element(riding).toBeDisabled();
    await expect
      .element(page.getByText("Turn on Agents can start threads to use this."))
      .toBeInTheDocument();
  });

  it("changes who may read other chats, and takes back what an agent can read", async () => {
    const config = createBaseServerConfig();
    const { environmentId } = config.environment;
    const updateSettings = await mountWith({}, AgentAbilitiesPanel);
    setServerConfigSnapshot({
      ...config,
      environment: {
        ...config.environment,
        capabilities: { ...config.environment.capabilities, chatReads: true },
      },
      settings: DEFAULT_SERVER_SETTINGS,
    });
    useStore.setState({ activeEnvironmentId: environmentId });
    const revoke = vi.fn<ChatReadsClient["revoke"]>(async () => undefined);
    __setChatReadsClientForTests(environmentId, { revoke } as unknown as ChatReadsClient);
    receiveChatReads(environmentId, {
      requests: [],
      waiting: [],
      grants: [
        {
          grantId: ChatReadGrantId.make("grant-1"),
          from: { deviceId: "device-pc", environmentId: null, label: "Windows PC" },
          askerThreadId: ThreadId.make("asking"),
          askerThreadTitle: "Release notes",
          agentName: "Codex",
          providerName: "OpenAI",
          chatCount: 12,
          createdAt: "2026-12-29T10:00:00.000Z",
          expiresAt: "2026-12-30T10:00:00.000Z",
        },
      ],
    });
    const grant = page.getByTestId("chat-read-grant-grant-1");
    await expect.element(grant).toMatchTextContent('Codex in "Release notes" on Windows PC');
    await expect.element(grant).toMatchTextContent("12 chats, until");
    await grant.getByRole("button", { name: "Remove" }).click();
    await vi.waitFor(() => {
      expect(revoke).toHaveBeenCalledWith({ grantId: "grant-1" });
    });

    // What an agent here may read on another computer is listed too, and taken back there.
    const laptopId = EnvironmentId.make("environment-laptop");
    const revokeThere = vi.fn<ChatReadsClient["revoke"]>(async () => undefined);
    __setChatReadsClientForTests(laptopId, { revoke: revokeThere } as unknown as ChatReadsClient);
    const held = (grantId: string, from: EnvironmentId | null) => ({
      grantId: ChatReadGrantId.make(grantId),
      from:
        from === null ? null : { deviceId: "device-here", environmentId: from, label: "Desktop" },
      askerThreadId: ThreadId.make("asking-there"),
      askerThreadTitle: "CSV retry",
      agentName: "Claude",
      providerName: "Anthropic",
      chatCount: 1,
      createdAt: "2026-12-29T10:00:00.000Z",
      expiresAt: "2026-12-30T10:00:00.000Z",
    });
    receiveChatReads(laptopId, {
      requests: [],
      waiting: [],
      grants: [held("grant-2", environmentId), held("grant-3", null)],
    });
    const there = page.getByTestId("chat-read-grant-grant-2");
    await expect.element(there).toMatchTextContent('Claude in "CSV retry"');
    await expect.element(there).toMatchTextContent("1 chat on another computer, until");
    await expect.element(page.getByTestId("chat-read-grant-grant-3")).not.toBeInTheDocument();
    await there.getByRole("button", { name: "Remove" }).click();
    await vi.waitFor(() => {
      expect(revokeThere).toHaveBeenCalledWith({ grantId: "grant-2" });
    });

    await page.getByRole("combobox", { name: "Agents reading your other chats" }).click();
    await page.getByRole("option", { name: "Off", exact: true }).click();
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({ agentChatReading: "off" });
    });
    __resetChatReadsForTests();
  });

  it("restores the other defaults when a browser may not loosen chat reading", async () => {
    const addToast = vi.spyOn(toastManager, "add");
    onTestFinished(() => addToast.mockRestore());
    function Restore() {
      const { restoreDefaults } = useSettingsRestore("settings.abilities");
      const settings = useSettings();
      return (
        <>
          <button type="button" onClick={() => void restoreDefaults()}>
            Restore
          </button>
          <span data-testid="reading">{settings.agentChatReading}</span>
        </>
      );
    }
    const updateSettings = await mountWith(
      { agentChatReading: "off", agentThreads: "off" },
      Restore,
    );
    Object.assign(window.nativeApi!, { dialogs: { confirm: async () => true } });
    updateSettings.mockImplementation(async (patch) => {
      if (patch.agentChatReading !== undefined) throw new Error("A browser can't allow this.");
      return DEFAULT_SERVER_SETTINGS;
    });
    await page.getByRole("button", { name: "Restore" }).click();
    await vi.waitFor(() => {
      expect(addToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Couldn't change this setting" }),
      );
    });
    expect(updateSettings.mock.calls.map(([patch]) => patch)).toEqual([
      expect.objectContaining({ agentThreads: "ask" }),
      { agentChatReading: "ask" },
    ]);
    await expect.element(page.getByTestId("reading")).toHaveTextContent("off");
  });

  it("picks the branch new worktrees start from among every project's branches", async () => {
    const environmentId = createBaseServerConfig().environment.environmentId;
    const project = (id: string, title: string) => ({
      id: ProjectId.make(id),
      kind: "workspace" as const,
      title,
      workspaceRoot: `/repo/${title}`,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-10-23T00:00:00.000Z",
      updatedAt: "2026-10-23T00:00:00.000Z",
    });
    useStore.getState().syncServerShellSnapshot(
      {
        snapshotSequence: 1,
        projects: [project("project-api", "api"), project("project-web", "web")],
        threads: [],
        updatedAt: "2026-10-23T00:00:00.000Z",
      },
      environmentId,
    );
    const ref = (name: string, remoteName?: string) => ({
      name,
      current: false,
      isDefault: name === "main",
      worktreePath: null,
      ...(remoteName ? { isRemote: true, remoteName } : {}),
    });
    const refsByCwd: Record<string, ReturnType<typeof ref>[]> = {
      "/repo/api": [ref("main"), ref("develop"), ref("threadlines/abcd1234")],
      // Only a remote copy here: it counts as the same branch.
      "/repo/web": [ref("main"), ref("origin/develop", "origin"), ref("release/2.0")],
    };
    __setEnvironmentApiOverrideForTests(environmentId, {
      vcs: {
        listRefs: async ({ cwd }: { cwd: string }) => {
          const refs = refsByCwd[cwd] ?? [];
          return {
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: refs.length,
            refs,
          };
        },
      },
    } as unknown as EnvironmentApi);

    try {
      const updateSettings = await mountWith({});
      await page.getByRole("combobox", { name: "New worktrees start from" }).click();
      await page.getByRole("option", { name: "Another branch" }).click();
      await vi.waitFor(() => {
        expect(updateSettings).toHaveBeenCalledWith({
          newWorktreeBase: { from: "named", branch: "" },
        });
      });

      // The picker opens by itself, listing each branch once with the
      // projects that have it, and no throwaway thread branches.
      const develop = page.getByRole("option", { name: /^develop/ });
      await expect.element(develop).toBeInTheDocument();
      // Shared branches first, each with its projects; the closed "New
      // worktrees from" menu keeps its own options in the page.
      expect(
        page
          .getByRole("option")
          .elements()
          .map((option) => option.textContent)
          .filter((text) => !text?.endsWith(" branch")),
      ).toEqual(["mainapi, web", "developapi, web", "release/2.0web"]);

      await develop.click();
      await vi.waitFor(() => {
        expect(updateSettings).toHaveBeenLastCalledWith({
          newWorktreeBase: { from: "named", branch: "develop" },
        });
      });
    } finally {
      __resetEnvironmentApiOverridesForTests();
      useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
    }
  });

  it("lists the room's agents, renames and removes them", async () => {
    const updateSettings = await mountWith({
      newThreadRoomAgents: [{ modelSelection: astra, role: "Reviewer" }],
    });

    const name = page.getByRole("textbox", { name: "Name for agent 1" });
    await expect.element(name).toHaveValue("Reviewer");
    await expect
      .element(page.getByText("Threads that start with other agents can't be reverted."))
      .toBeInTheDocument();

    await name.fill("Checker");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({
        newThreadRoomAgents: [{ modelSelection: astra, role: "Checker" }],
      });
    });

    await page.getByRole("button", { name: "Remove agent 1" }).click();
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenLastCalledWith({ newThreadRoomAgents: [] });
    });
    await expect
      .element(page.getByText("No other agents. New threads start with one agent."))
      .toBeInTheDocument();
  });

  it("makes another agent the main one, each keeping its reasoning and name", async () => {
    const solHigh = { ...sol, options: [{ id: "reasoningEffort", value: "high" }] };
    const updateSettings = await mountWith({
      newThreadModelSelection: solHigh,
      newThreadAgentRole: "Builder",
      newThreadRoomAgents: [{ modelSelection: astra, role: "Reviewer" }, { modelSelection: astra }],
    });

    await page.getByRole("button", { name: "Make main, agent 1" }).click();
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({
        newThreadModelSelection: astra,
        newThreadAgentRole: "Reviewer",
        newThreadRoomAgents: [
          { modelSelection: solHigh, role: "Builder" },
          { modelSelection: astra },
        ],
      });
    });
    await expect
      .element(page.getByRole("textbox", { name: "Name for the main agent" }))
      .toHaveValue("Reviewer");
    await expect
      .element(page.getByRole("textbox", { name: "Name for agent 1" }))
      .toHaveValue("Builder");
  });

  it.each([
    {
      which: "takes the new main agent's place",
      lastUsed: sol,
      role: null,
      left: [{ modelSelection: sol }],
    },
    { which: "isn't listed twice", lastUsed: astra, role: null, left: [] },
    {
      which: "keeps its own name on the same model",
      lastUsed: astra,
      role: "Builder",
      left: [{ modelSelection: astra, role: "Builder" }],
    },
  ])("makes an agent main over Last used, whose model $which", async ({ lastUsed, role, left }) => {
    useComposerDraftStore.setState({
      stickyActiveProvider: lastUsed.instanceId,
      stickyModelSelectionByProvider: { [lastUsed.instanceId]: lastUsed },
    });
    onTestFinished(() => {
      useComposerDraftStore.setState({
        stickyActiveProvider: null,
        stickyModelSelectionByProvider: {},
      });
    });
    const updateSettings = await mountWith({
      newThreadAgentRole: role,
      newThreadRoomAgents: [{ modelSelection: astra }],
    });

    await page.getByRole("button", { name: "Make main, agent 1" }).click();
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({
        newThreadModelSelection: astra,
        newThreadAgentRole: null,
        newThreadRoomAgents: left,
      });
    });
  });

  it("lists the backups in order, moves one up and removes one", async () => {
    const away = { instanceId: ProviderInstanceId.make("away"), model: "carbon" };
    const updateSettings = await mountWith({ usageSwitchBackups: [away, astra] });

    await expect
      .element(page.getByText("This provider isn't set up here. Threads skip it until it's back."))
      .toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Move backup 1 up" })).toBeDisabled();

    await page.getByRole("button", { name: "Move backup 2 up" }).click();
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({ usageSwitchBackups: [astra, away] });
    });

    await page.getByRole("button", { name: "Remove backup 1" }).click();
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenLastCalledWith({ usageSwitchBackups: [away] });
    });
  });

  it.each([
    {
      why: "is billed per use",
      login: { auth: { status: "authenticated" as const, type: "apiKey" } },
      note: "This account is billed per use, so threads skip it.",
    },
    {
      why: "may lack a subscription",
      login: {
        driver: ProviderDriverKind.make("muse"),
        auth: { status: "authenticated" as const, type: "metaAccount" },
      },
      note: "Threads skip this account until Muse Code says it has a subscription.",
    },
    {
      why: "is on a model that may be billed per use",
      login: {
        models: codexWithAstra().models.map((model) => ({ ...model, billedPerUse: true as const })),
      },
      note: "This model may be billed per use, so threads skip it.",
    },
  ])("says threads skip a backup that $why", async ({ login, note }) => {
    await mountWith({ usageSwitchBackups: [astra] }, undefined, undefined, [
      { ...codexWithAstra(), ...login },
    ]);

    await expect.element(page.getByText(note)).toBeInTheDocument();
  });

  it("adds a backup from an account that isn't listed yet", async () => {
    const updateSettings = await mountWith({});

    await expect
      .element(page.getByText("No other providers. Threads stay on their own."))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Add backup" }).click();
    await page.getByRole("option", { name: /GPT-6 Astra/ }).click();
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({ usageSwitchBackups: [astra] });
    });
    // The only account is listed now, so there is nothing left to add.
    await expect.element(page.getByRole("button", { name: "Add backup" })).not.toBeInTheDocument();
  });

  it("holds the room back while Rooms is off", async () => {
    await mountWith({ enableRooms: false, newThreadRoomAgents: [{ modelSelection: astra }] });

    await expect
      .element(page.getByText("Turn on Rooms below to start threads with more than one agent."))
      .toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Add agent" })).toBeDisabled();
  });

  it("switches this device's sidebar layout, keeps one it chose before, and resets it", async () => {
    const updateClientSettings = vi.fn(async (patch: object) => ({
      ...DEFAULT_CLIENT_SETTINGS,
      ...patch,
    }));
    await mountWith({}, ThreadsSettingsPanel, {
      saved: { ...DEFAULT_CLIENT_SETTINGS, enableYourTurnSidebar: true },
      updateClientSettings,
    });
    const layout = page.getByRole("combobox", { name: "Sidebar layout" });
    // Saved while it was the "New sidebar" switch.
    await expect.element(layout).toHaveTextContent("Your turn first");

    await page.getByRole("button", { name: /sidebar layout/ }).click();
    await expect.element(layout).toHaveTextContent("One list");
    expect(updateClientSettings).toHaveBeenLastCalledWith({ enableYourTurnSidebar: false });

    await layout.click();
    await page.getByRole("option", { name: /^Your turn first/ }).click();
    await expect.element(layout).toHaveTextContent("Your turn first");
    expect(updateClientSettings).toHaveBeenLastCalledWith({ enableYourTurnSidebar: true });
  });
});

describe("Agent Instructions", () => {
  const THIS_MAC = EnvironmentId.make("env-this-mac");
  const STUDIO = EnvironmentId.make("env-studio");
  const SHARED_PATH = "/repo/app";

  /** A computer whose project sits at the shared path, with its own CLAUDE.md. */
  const seedComputer = (environmentId: EnvironmentId, contents: string) => {
    useStore.getState().syncServerShellSnapshot(
      {
        snapshotSequence: 1,
        projects: [
          {
            id: ProjectId.make(`project-${environmentId}`),
            kind: "workspace" as const,
            title: "app",
            workspaceRoot: SHARED_PATH,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-23T00:00:00.000Z",
            updatedAt: "2026-10-23T00:00:00.000Z",
          },
        ],
        threads: [],
        updatedAt: "2026-10-23T00:00:00.000Z",
      },
      environmentId,
    );
    const file = {
      kind: "claude-instructions" as const,
      scope: "project" as const,
      path: `${SHARED_PATH}/CLAUDE.md`,
      relativePath: "CLAUDE.md",
      exists: true,
      editable: true,
      contents,
    };
    const providers = {
      getInstructionFiles: vi.fn(async ({ cwd }: { cwd: string }) => ({
        cwd,
        generatedAt: "2026-10-23T00:00:00.000Z",
        instructionFiles: [file],
      })),
      writeInstructionFile: vi.fn(async (input: { contents: string }) => ({
        file: { ...file, contents: input.contents },
      })),
    };
    __setEnvironmentApiOverrideForTests(environmentId, { providers } as unknown as EnvironmentApi);
    return providers;
  };

  afterEach(() => {
    __resetEnvironmentApiOverridesForTests();
    useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
    delete savedComputersHarness.registryById[STUDIO];
    resetPrimaryEnvironmentDescriptorForTests();
  });

  it("reads and saves on the computer picked when two share a project's path", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: THIS_MAC,
      label: "This Mac",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.0",
      capabilities: { repositoryIdentity: false },
    });
    savedComputersHarness.registryById[STUDIO] = { environmentId: STUDIO, label: "Studio" };
    const here = seedComputer(THIS_MAC, "the Mac's instructions");
    const studio = seedComputer(STUDIO, "the Studio's instructions");

    await renderWithTestRouter(
      <TestAppProviders>
        <AgentInstructionsSettingsPanel />
      </TestAppProviders>,
    );

    const contents = page.getByLabelText("Claude instruction file contents");
    await expect.element(contents).toHaveValue("the Mac's instructions");

    await page.getByRole("combobox", { name: "Project" }).click();
    await page.getByRole("group", { name: "Studio" }).getByRole("option", { name: "app" }).click();
    await expect.element(contents).toHaveValue("the Studio's instructions");
    expect(studio.getInstructionFiles).toHaveBeenCalledWith({ cwd: SHARED_PATH });

    await contents.fill("edited on the Studio");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await vi.waitFor(() => {
      expect(studio.writeInstructionFile).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: SHARED_PATH, contents: "edited on the Studio" }),
      );
    });
    expect(here.writeInstructionFile).not.toHaveBeenCalled();
  });

  it("keeps a save that finishes after a switch out of the new project's editor", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: THIS_MAC,
      label: "This Mac",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.0",
      capabilities: { repositoryIdentity: false },
    });
    savedComputersHarness.registryById[STUDIO] = { environmentId: STUDIO, label: "Studio" };
    seedComputer(THIS_MAC, "the Mac's instructions");
    const studio = seedComputer(STUDIO, "the Studio's instructions");
    const saveAsSent = studio.writeInstructionFile.getMockImplementation()!;
    let finishSave = () => {};
    studio.writeInstructionFile.mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => {
        finishSave = resolve;
      });
      return saveAsSent(input);
    });

    await renderWithTestRouter(
      <TestAppProviders>
        <AgentInstructionsSettingsPanel />
      </TestAppProviders>,
    );

    const contents = page.getByLabelText("Claude instruction file contents");
    await expect.element(contents).toHaveValue("the Mac's instructions");
    await page.getByRole("combobox", { name: "Project" }).click();
    await page.getByRole("group", { name: "Studio" }).getByRole("option", { name: "app" }).click();
    await expect.element(contents).toHaveValue("the Studio's instructions");
    await contents.fill("edited on the Studio");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await vi.waitFor(() => expect(studio.writeInstructionFile).toHaveBeenCalled());

    await page.getByRole("combobox", { name: "Project" }).click();
    await page
      .getByRole("group", { name: "This device" })
      .getByRole("option", { name: "app" })
      .click();
    await expect.element(contents).toHaveValue("the Mac's instructions");

    // Back on the project it was saving, with a newer edit: the old save stays out.
    await page.getByRole("combobox", { name: "Project" }).click();
    await page.getByRole("group", { name: "Studio" }).getByRole("option", { name: "app" }).click();
    await expect.element(contents).toHaveValue("the Studio's instructions");
    await contents.fill("newer edit");

    finishSave();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect.element(contents).toHaveValue("newer edit");
    await expect.element(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  });
});

describe("Agent Instructions › Brief", () => {
  const THIS_MAC = EnvironmentId.make("env-this-mac");
  const STUDIO = EnvironmentId.make("env-studio");
  const SHARED_PATH = "/repo/app";
  const projectOn = (environmentId: EnvironmentId) => ProjectId.make(`project-${environmentId}`);

  /** A computer with the project (the same repository on each), and the briefs and notes it keeps. */
  const seedComputer = (
    environmentId: EnvironmentId,
    brief: ProjectBrief | null,
    held: {
      readonly notes?: readonly ProjectNoteListing[];
      readonly suggestions?: readonly ProjectNoteSuggestion[];
    } = {},
  ) => {
    useStore.getState().syncServerShellSnapshot(
      {
        snapshotSequence: 1,
        projects: [
          {
            id: projectOn(environmentId),
            kind: "workspace" as const,
            title: "app",
            workspaceRoot: SHARED_PATH,
            repositoryIdentity: {
              canonicalKey: "github.com/acme/app",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://github.com/acme/app.git",
              },
            },
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-11-01T00:00:00.000Z",
            updatedAt: "2026-11-01T00:00:00.000Z",
          },
        ],
        threads: [],
        updatedAt: "2026-11-01T00:00:00.000Z",
      },
      environmentId,
    );
    __setEnvironmentApiOverrideForTests(environmentId, {
      providers: {
        getInstructionFiles: async ({ cwd }: { cwd: string }) => ({
          cwd,
          generatedAt: "2026-11-01T00:00:00.000Z",
          instructionFiles: [],
        }),
      },
    } as unknown as EnvironmentApi);

    // The computer's server: saves count revisions and refuse a stale one.
    let snapshot: ProjectContextSnapshot = {
      briefs: brief === null ? [] : [brief],
      notes: held.notes ?? [],
      suggestions: held.suggestions ?? [],
    };
    const listeners = new Set<(next: ProjectContextSnapshot) => void>();
    const current = (projectId: ProjectId): ProjectBrief =>
      snapshot.briefs.find((entry) => entry.projectId === projectId) ?? {
        projectId,
        text: "",
        revision: 0,
        updatedAt: null,
      };
    const computer = {
      emit(next: ProjectContextSnapshot) {
        snapshot = next;
        for (const listener of listeners) listener(next);
      },
      textOf: (projectId: ProjectId) => current(projectId).text,
      setBrief: vi.fn(async (input: ProjectBriefSetInput): Promise<ProjectBriefSetResult> => {
        const brief = current(input.projectId);
        if (brief.revision !== input.expectedRevision) return { outcome: "stale", brief };
        const saved: ProjectBrief = {
          projectId: input.projectId,
          text: input.text,
          revision: brief.revision + 1,
          updatedAt: "2026-11-18T00:00:00.000Z",
        };
        computer.emit({
          ...snapshot,
          briefs: [
            ...snapshot.briefs.filter((entry) => entry.projectId !== saved.projectId),
            saved,
          ],
        });
        return { outcome: "saved", brief: saved };
      }),
      readNote: vi.fn(async (): Promise<ProjectNote> => {
        throw new Error("not used");
      }),
      // The computer's note changes, each as the server would answer it.
      changeNote: vi.fn(async (change: ProjectNoteChange): Promise<ProjectNoteChangeResult> => {
        switch (change.kind) {
          case "save": {
            const note = {
              id: change.noteId ?? ProjectNoteId.make(`note-${snapshot.notes.length + 1}`),
              projectId: change.projectId,
              title: change.title,
              summary: change.summary,
              approved: true,
              writerCeiling: null,
              author: { kind: "user" as const },
              createdAt: "2026-11-18T00:00:00.000Z",
              updatedAt: "2026-11-18T00:00:00.000Z",
            };
            computer.emit({
              ...snapshot,
              notes: [...snapshot.notes.filter((entry) => entry.id !== note.id), note],
            });
            return { note: { ...note, text: change.text } };
          }
          case "approve":
            computer.emit({
              ...snapshot,
              notes: snapshot.notes.map((note) =>
                note.id === change.noteId ? { ...note, approved: true, writerCeiling: null } : note,
              ),
            });
            return { note: null };
          case "remove":
            computer.emit({
              ...snapshot,
              notes: snapshot.notes.filter((note) => note.id !== change.noteId),
            });
            return { note: null };
          case "resolveSuggestion":
            computer.emit({
              ...snapshot,
              suggestions: snapshot.suggestions.filter((entry) => entry.id !== change.suggestionId),
            });
            return { note: null };
        }
      }),
    };
    projectContextHarness.connections.set(environmentId, {
      client: {
        projectContext: {
          subscribe: (listener: (next: ProjectContextSnapshot) => void) => {
            listeners.add(listener);
            listener(snapshot);
            return () => listeners.delete(listener);
          },
          setBrief: computer.setBrief,
          readNote: computer.readNote,
          changeNote: computer.changeNote,
        },
      },
    });
    return computer;
  };

  const brief = (environmentId: EnvironmentId, text: string, revision: number): ProjectBrief => ({
    projectId: projectOn(environmentId),
    text,
    revision,
    updatedAt: "2026-11-10T00:00:00.000Z",
  });

  const describeComputers = (keepsBriefs: boolean) => {
    writePrimaryEnvironmentDescriptor({
      environmentId: THIS_MAC,
      label: "This Mac",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.0",
      capabilities: { repositoryIdentity: true, projectContext: keepsBriefs },
    });
    savedComputersHarness.registryById[STUDIO] = { environmentId: STUDIO, label: "Studio" };
    savedComputersHarness.runtimeById[STUDIO] = {
      connectionState: "connected",
      descriptor: { label: "Studio", capabilities: { projectContext: true } },
    };
  };

  const renderPage = () =>
    renderWithTestRouter(
      <TestAppProviders>
        <AgentInstructionsSettingsPanel />
      </TestAppProviders>,
    );

  afterEach(() => {
    __resetEnvironmentApiOverridesForTests();
    projectContextHarness.reset();
    useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
    delete savedComputersHarness.registryById[STUDIO];
    delete savedComputersHarness.runtimeById[STUDIO];
    resetPrimaryEnvironmentDescriptorForTests();
  });

  it("copies the brief to a computer that differs, then saves an edit on every computer", async () => {
    describeComputers(true);
    const mac = seedComputer(THIS_MAC, brief(THIS_MAC, "Branch from develop.", 2));
    const studio = seedComputer(STUDIO, brief(STUDIO, "An older rule.", 5));

    await renderPage();

    const box = page.getByLabelText("Project brief");
    await expect.element(box).toHaveValue("Branch from develop.");
    await expect.element(page.getByText("Studio has a different brief.")).toBeVisible();

    await page.getByRole("button", { name: "Use this brief on Studio too" }).click();
    await vi.waitFor(() =>
      expect(studio.setBrief).toHaveBeenCalledWith({
        projectId: projectOn(STUDIO),
        text: "Branch from develop.",
        expectedRevision: 5,
      }),
    );
    await expect.element(page.getByText("Saved on Studio.")).toBeVisible();
    await expect.element(page.getByText("Studio has a different brief.")).not.toBeInTheDocument();

    await box.fill("Branch from main.");
    await page.getByRole("button", { name: "Save brief" }).click();
    await expect.element(page.getByText("Saved on this device and Studio.")).toBeVisible();
    expect(mac.setBrief).toHaveBeenCalledWith({
      projectId: projectOn(THIS_MAC),
      text: "Branch from main.",
      expectedRevision: 2,
    });
    expect(studio.setBrief).toHaveBeenLastCalledWith({
      projectId: projectOn(STUDIO),
      text: "Branch from main.",
      expectedRevision: 6,
    });
    expect(studio.textOf(projectOn(STUDIO))).toBe("Branch from main.");
    await expect.element(box).toHaveValue("Branch from main.");
  });

  it("shows the newer brief when another device saved first, and doesn't overwrite it", async () => {
    describeComputers(true);
    const mac = seedComputer(THIS_MAC, brief(THIS_MAC, "Branch from develop.", 2));
    const studio = seedComputer(STUDIO, brief(STUDIO, "Branch from develop.", 1));

    await renderPage();

    const box = page.getByLabelText("Project brief");
    await expect.element(box).toHaveValue("Branch from develop.");
    await box.fill("My edit.");
    // Another device saves while this page holds an edit.
    mac.emit({ briefs: [brief(THIS_MAC, "Their newer rule.", 3)], notes: [], suggestions: [] });
    await page.getByRole("button", { name: "Save brief" }).click();

    await expect
      .element(page.getByText("Another device saved this brief first.", { exact: false }))
      .toBeVisible();
    await expect.element(box).toHaveValue("Their newer rule.");
    expect(mac.textOf(projectOn(THIS_MAC))).toBe("Their newer rule.");
    expect(studio.setBrief).not.toHaveBeenCalled();

    // The user's text comes back, to save over the newer one on purpose.
    await page.getByRole("button", { name: "Bring back my edit" }).click();
    await expect.element(box).toHaveValue("My edit.");
  });

  it("leaves another computer's newer brief alone when it changed after the edit began", async () => {
    describeComputers(true);
    const mac = seedComputer(THIS_MAC, brief(THIS_MAC, "Branch from develop.", 2));
    const studio = seedComputer(STUDIO, brief(STUDIO, "Branch from develop.", 1));

    await renderPage();

    const box = page.getByLabelText("Project brief");
    await expect.element(box).toHaveValue("Branch from develop.");
    await box.fill("My edit.");
    // Someone saves on Studio directly while this page holds the edit.
    studio.emit({
      briefs: [brief(STUDIO, "Studio's newer rule.", 2)],
      notes: [],
      suggestions: [],
    });
    await page.getByRole("button", { name: "Save brief" }).click();

    await expect
      .element(
        page.getByText("Not saved on Studio. Its brief changed there first.", { exact: false }),
      )
      .toBeVisible();
    expect(mac.textOf(projectOn(THIS_MAC))).toBe("My edit.");
    expect(studio.setBrief).toHaveBeenLastCalledWith({
      projectId: projectOn(STUDIO),
      text: "My edit.",
      expectedRevision: 1,
    });
    expect(studio.textOf(projectOn(STUDIO))).toBe("Studio's newer rule.");
  });

  const agentAuthor = {
    kind: "agent" as const,
    threadId: ThreadId.make("thread-notes"),
    participantId: null,
    agentName: "Codex",
  };
  const suggestionOn = (id: string, title: string, createdAt: string): ProjectNoteSuggestion => ({
    id: ProjectNoteSuggestionId.make(id),
    projectId: projectOn(THIS_MAC),
    title,
    summary: `${title}, in one line.`,
    text: `${title}, in full.`,
    author: agentAuthor,
    turnId: null,
    createdAt,
  });

  it("keeps exactly the suggestion the user read", async () => {
    describeComputers(true);
    const mac = seedComputer(THIS_MAC, null, {
      suggestions: [
        suggestionOn("suggestion-old", "Test database", "2026-11-17T00:00:00.000Z"),
        suggestionOn("suggestion-new", "Release branch", "2026-11-18T00:00:00.000Z"),
      ],
    });
    seedComputer(STUDIO, null);

    await renderPage();

    await expect.element(page.getByText("Release branch", { exact: true })).toBeVisible();
    // Its text is in the snapshot: opening the row shows it before Keep.
    await page.getByRole("button", { name: /^Release branch/ }).click();
    await expect.element(page.getByText("Release branch, in full.")).toBeVisible();
    await page.getByRole("button", { name: "Keep Release branch" }).click();

    await vi.waitFor(() =>
      expect(mac.changeNote).toHaveBeenCalledWith({
        kind: "resolveSuggestion",
        projectId: projectOn(THIS_MAC),
        suggestionId: ProjectNoteSuggestionId.make("suggestion-new"),
        decision: "keep",
      }),
    );
    expect(mac.changeNote).toHaveBeenCalledTimes(1);
    await expect
      .element(page.getByRole("button", { name: "Keep Release branch" }))
      .not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Keep Test database" })).toBeVisible();
  });

  it("keeps an open note's draft when the note changes elsewhere", async () => {
    describeComputers(true);
    const noteId = ProjectNoteId.make("note-open");
    const listed = {
      id: noteId,
      projectId: projectOn(THIS_MAC),
      title: "Dev ports",
      summary: "Which ports the dev servers use.",
      approved: true,
      writerCeiling: null,
      author: { kind: "user" as const },
      createdAt: "2026-11-17T00:00:00.000Z",
      updatedAt: "2026-11-17T00:00:00.000Z",
    };
    const mac = seedComputer(THIS_MAC, null, { notes: [listed] });
    mac.readNote.mockImplementation(async () => ({ ...listed, text: "Web on 5733." }));
    seedComputer(STUDIO, null);

    await renderPage();

    await page.getByRole("button", { name: "Dev ports" }).click();
    const text = page.getByLabelText("Note text");
    await expect.element(text).toHaveValue("Web on 5733.");
    await text.fill("Web on 5733, server on 13773.");
    // An agent or another device rewrites it while the user types.
    mac.emit({
      briefs: [],
      notes: [{ ...listed, updatedAt: "2026-11-18T09:00:00.000Z" }],
      suggestions: [],
    });

    await expect
      .element(page.getByText("This note changed since you opened it.", { exact: false }))
      .toBeVisible();
    await expect.element(text).toHaveValue("Web on 5733, server on 13773.");
  });

  it("approves only the text an open note shows, not a rewrite that came in under it", async () => {
    describeComputers(true);
    const noteId = ProjectNoteId.make("note-rewritten");
    const listed = {
      id: noteId,
      projectId: projectOn(THIS_MAC),
      title: "Deploys",
      summary: "How deploys go out.",
      approved: false,
      writerCeiling: {
        runtimeMode: "approval-required" as const,
        interactionMode: "default" as const,
      },
      author: agentAuthor,
      createdAt: "2026-11-17T00:00:00.000Z",
      updatedAt: "2026-11-17T00:00:00.000Z",
    };
    const mac = seedComputer(THIS_MAC, null, { notes: [listed] });
    mac.readNote.mockImplementation(async () => ({ ...listed, text: "Deploy from main." }));
    seedComputer(STUDIO, null);

    await renderPage();

    await page.getByRole("button", { name: "Deploys" }).click();
    await expect.element(page.getByLabelText("Note text")).toHaveValue("Deploy from main.");
    // Its writer rewrites it while the user has the old text open.
    mac.emit({
      briefs: [],
      notes: [{ ...listed, updatedAt: "2026-11-18T09:00:00.000Z" }],
      suggestions: [],
    });
    await expect
      .element(page.getByText("This note changed since you opened it.", { exact: false }))
      .toBeVisible();
    await page.getByRole("button", { name: "Show to all threads" }).click();

    await vi.waitFor(() =>
      expect(mac.changeNote).toHaveBeenCalledWith({
        kind: "approve",
        projectId: projectOn(THIS_MAC),
        noteId,
        updatedAt: "2026-11-17T00:00:00.000Z",
      }),
    );
  });

  it("shows a note kept without asking to all threads", async () => {
    describeComputers(true);
    const noteId = ProjectNoteId.make("note-limited");
    const mac = seedComputer(THIS_MAC, null, {
      notes: [
        {
          id: noteId,
          projectId: projectOn(THIS_MAC),
          title: "Flaky tests",
          summary: "Which tests to re-run before calling them broken.",
          approved: false,
          writerCeiling: { runtimeMode: "approval-required", interactionMode: "default" },
          author: agentAuthor,
          createdAt: "2026-11-17T00:00:00.000Z",
          updatedAt: "2026-11-17T00:00:00.000Z",
        },
      ],
    });
    seedComputer(STUDIO, null);

    await renderPage();

    const limited = page.getByText(
      "Kept automatically. Threads with more access than its writer do not see it.",
    );
    await expect.element(limited).toBeVisible();
    await page.getByRole("button", { name: "Show to all threads" }).click();

    await vi.waitFor(() =>
      expect(mac.changeNote).toHaveBeenCalledWith({
        kind: "approve",
        projectId: projectOn(THIS_MAC),
        noteId,
        updatedAt: "2026-11-17T00:00:00.000Z",
      }),
    );
    await expect.element(limited).not.toBeInTheDocument();
  });

  it("adds the user's own note", async () => {
    describeComputers(true);
    const mac = seedComputer(THIS_MAC, null);
    seedComputer(STUDIO, null);

    await renderPage();

    await page.getByRole("button", { name: "Add note" }).click();
    await page.getByLabelText("Note title").fill("Ports");
    await page.getByLabelText("Note one line").fill("Which ports the dev servers use.");
    await page.getByLabelText("Note text").fill("Web on 5733, server on 3773.");
    await page.getByRole("button", { name: "Save note" }).click();

    await vi.waitFor(() =>
      expect(mac.changeNote).toHaveBeenCalledWith({
        kind: "save",
        projectId: projectOn(THIS_MAC),
        title: "Ports",
        summary: "Which ports the dev servers use.",
        text: "Web on 5733, server on 3773.",
      }),
    );
    await expect.element(page.getByLabelText("Note title")).not.toBeInTheDocument();
    await expect.element(page.getByText("Which ports the dev servers use.")).toBeVisible();
  });

  it("is hidden when the project's computer keeps no briefs", async () => {
    describeComputers(false);
    seedComputer(THIS_MAC, null);
    seedComputer(STUDIO, null);

    await renderPage();

    await expect.element(page.getByText("No files")).toBeVisible();
    await expect.element(page.getByLabelText("Project brief")).not.toBeInTheDocument();
  });
});

describe("SourceControlSettingsPanel discovery states", () => {
  let mounted:
    | (Awaited<ReturnType<typeof render>> & {
        cleanup?: () => Promise<void>;
        unmount?: () => Promise<void>;
      })
    | null = null;

  beforeEach(async () => {
    // The Code tabs share one pick, which Settings forgets when it closes.
    useCodeSettingsScopeStore.getState().clear();
    resetAppAtomRegistryForTests();
    await __resetLocalApiForTests();
    await resetTestPage();
  });

  afterEach(async () => {
    if (mounted) {
      const teardown = mounted.cleanup ?? mounted.unmount;
      await teardown?.call(mounted).catch(() => {});
    }
    mounted = null;
    Reflect.deleteProperty(window, "nativeApi");
    projectContextHarness.reset();
    resetPrimaryEnvironmentDescriptorForTests();
    await resetTestPage();
    await __resetLocalApiForTests();
    resetAppAtomRegistryForTests();
  });

  function setSourceControlDiscoveryStub(
    discoverSourceControl: () => Promise<SourceControlDiscoveryResult>,
    updateSourceControlTool?: LocalApi["server"]["updateSourceControlTool"],
    setup: Partial<
      Pick<
        LocalApi["server"],
        | "getSourceControlSetup"
        | "startGitHubAuth"
        | "cancelGitHubAuth"
        | "switchGitHubAccount"
        | "startAzureDevOpsAuth"
        | "cancelAzureDevOpsAuth"
        | "signInAzureDevOpsPat"
        | "signOutAzureDevOps"
        | "signInSourceControlToken"
        | "signOutSourceControlHost"
        | "saveBitbucketCredentials"
        | "clearBitbucketCredentials"
      >
    > = {},
    environmentId?: EnvironmentId,
  ) {
    resetSourceControlDiscoveryStateForTests();
    const serverStub = {
      discoverSourceControl,
      getSourceControlSetup: async () => ({
        tools: [],
        githubAuth: { status: "idle", verificationUrl: null, userCode: null, message: null },
      }),
      ...setup,
      ...(updateSourceControlTool ? { updateSourceControlTool } : {}),
    };
    window.nativeApi = {
      server: serverStub,
      shell: { openExternal: vi.fn(async () => {}) },
    } as unknown as LocalApi;
    if (environmentId) {
      projectContextHarness.connections.set(environmentId, {
        client: { server: serverStub },
      });
    }
  }

  it("restores an installation check and supports GitHub browser sign-in, cancellation, and safe links", async () => {
    const discovery: SourceControlDiscoveryResult = {
      versionControlSystems: [
        {
          kind: "git",
          label: "Git",
          executable: "git",
          implemented: true,
          status: "available",
          version: Option.some("2.55.0"),
          installHint: "Install Git.",
          detail: Option.none(),
        },
      ],
      sourceControlProviders: [
        {
          kind: "github",
          label: "GitHub",
          executable: "gh",
          status: "available",
          version: Option.some("2.98.0"),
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
    };
    let state: SourceControlSetupState = {
      tools: [
        {
          target: "git",
          operation: "install",
          status: "checking",
          message: "Checking the installed Git version…",
        },
      ],
      githubAuth: { status: "idle", verificationUrl: null, userCode: null, message: null },
    };
    let verificationUrl = "https://github.com/login/device";
    const cancel = vi.fn(async () => {
      state = {
        ...state,
        githubAuth: { status: "cancelled", verificationUrl: null, userCode: null, message: null },
      };
    });
    setSourceControlDiscoveryStub(async () => discovery, undefined, {
      getSourceControlSetup: async () => state,
      startGitHubAuth: async () => {
        state = {
          ...state,
          githubAuth: { status: "running", verificationUrl, userCode: "ABCD-1234", message: null },
        };
        // The code comes from a later poll, after the row has made room for it.
        return { ...state.githubAuth, verificationUrl: null, userCode: null };
      },
      cancelGitHubAuth: cancel,
    });
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );
    await expect.element(page.getByText("Checking the installed Git version…")).toBeVisible();
    await page.getByRole("button", { name: "Sign in to GitHub" }).click();
    await expect.element(page.getByText("ABCD-1234", { exact: true })).toBeVisible();
    // The page opens by itself; copying and opening it again are separate.
    const openExternal = vi.mocked(window.nativeApi!.shell.openExternal);
    await expect.poll(() => openExternal.mock.calls).toEqual([["https://github.com/login/device"]]);
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await page.getByRole("button", { name: "Copy code", exact: true }).click();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("ABCD-1234");
    writeText.mockRestore();
    expect(openExternal).toHaveBeenCalledTimes(1);
    await page.getByRole("button", { name: "Open GitHub", exact: true }).click();
    expect(openExternal).toHaveBeenCalledTimes(2);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "Sign in to GitHub" })).toBeVisible();
    expect(cancel).toHaveBeenCalledOnce();
    verificationUrl = "https://github.com.evil.example/login/device";
    await page.getByRole("button", { name: "Sign in to GitHub" }).click();
    await expect.element(page.getByText("ABCD-1234", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Copy code", exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Open GitHub", exact: true }))
      .not.toBeInTheDocument();
    expect(window.nativeApi!.shell.openExternal).toHaveBeenCalledTimes(2);
  });

  it("offers to check again, not to sign in, when GitHub couldn't be reached", async () => {
    let online = false;
    setSourceControlDiscoveryStub(async () => ({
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
            status: online ? "authenticated" : "unknown",
            account: online ? Option.some("octocat") : Option.none(),
            host: Option.some("github.com"),
            detail: online
              ? Option.none()
              : Option.some("Couldn't reach github.com (no such host)."),
            accounts: [
              {
                host: "github.com",
                account: Option.some("octocat"),
                status: online ? "authenticated" : "unknown",
                active: true,
                source: "cli",
                detail: online
                  ? Option.none()
                  : Option.some("Couldn't reach github.com (no such host)."),
              },
            ],
          },
        },
      ],
    }));
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    await expect.element(page.getByText("Couldn't reach github.com (no such host).")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Sign in to GitHub", exact: true }))
      .not.toBeInTheDocument();
    online = true;
    await page.getByRole("button", { name: "Check again: GitHub sign-in" }).click();
    await expect.element(page.getByText("Signed in on 1 host.")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Check again: GitHub sign-in" }))
      .not.toBeInTheDocument();
  });

  it.each([
    { gitHub: "authenticated" as const, signIn: false },
    { gitHub: "unauthenticated" as const, signIn: true },
  ])(
    "offers to check an offline Enterprise host again while github.com is $gitHub",
    async ({ gitHub, signIn }) => {
      setSourceControlDiscoveryStub(async () => ({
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
              status: gitHub,
              account: gitHub === "authenticated" ? Option.some("octocat") : Option.none(),
              host: Option.some("github.com"),
              detail: Option.none(),
              accounts: [
                {
                  host: "github.com",
                  account: Option.some("octocat"),
                  status: gitHub,
                  active: true,
                  source: "cli",
                  detail: Option.none(),
                },
                {
                  host: "ghe.corp.internal",
                  account: Option.some("octo-corp"),
                  status: "unknown",
                  active: true,
                  source: "cli",
                  detail: Option.some("Couldn't reach ghe.corp.internal (no such host)."),
                },
              ],
            },
          },
        ],
      }));
      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <SourceControlSettingsPanel />
        </TestAppProviders>,
      );

      await expect
        .element(page.getByRole("button", { name: "Check again: GitHub sign-in" }))
        .toBeVisible();
      const signInButton = page.getByRole("button", { name: "Sign in to GitHub", exact: true });
      if (signIn) {
        await expect.element(signInButton).toBeVisible();
      } else {
        await expect.element(signInButton).not.toBeInTheDocument();
      }
    },
  );

  it("offers to check again, not to sign in, when GitLab couldn't be reached", async () => {
    const envId = EnvironmentId.make("env-gitlab-offline");
    writePrimaryEnvironmentDescriptor({
      environmentId: envId,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.0",
      capabilities: { repositoryIdentity: true, sourceControlHostAuth: true },
    });
    const detail = "Couldn't reach gitlab.com (no such host).";
    setSourceControlDiscoveryStub(
      async () => ({
        versionControlSystems: [],
        sourceControlProviders: [
          {
            kind: "gitlab",
            label: "GitLab",
            executable: "glab",
            status: "available",
            version: Option.some("1.140.0"),
            installHint: "Install GitLab CLI.",
            detail: Option.none(),
            auth: {
              status: "unknown",
              account: Option.none(),
              host: Option.some("gitlab.com"),
              detail: Option.some(detail),
              accounts: [
                {
                  host: "gitlab.com",
                  account: Option.none(),
                  status: "unknown",
                  source: "cli",
                  detail: Option.some(detail),
                },
              ],
            },
          },
        ],
      }),
      undefined,
      {},
      envId,
    );
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    await expect.element(page.getByText(detail)).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Check again: GitLab sign-in" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Sign in to GitLab", exact: true }))
      .not.toBeInTheDocument();
    // A blank host must not send another host's token to gitlab.com.
    await page.getByRole("button", { name: "Add GitLab host" }).click();
    await page.getByLabelText("Personal access token").fill("glpat-corp");
    const submit = page.getByRole("button", { name: "Verify and sign in" });
    await expect.element(submit).toBeDisabled();
    await page.getByLabelText("Hostname").fill("gitlab.acme.internal");
    await expect.element(submit).toBeEnabled();
  });

  it("opens a sign-in's page once, whichever control is on screen when the code arrives", async () => {
    const idle = { status: "idle", verificationUrl: null, userCode: null, message: null } as const;
    const waiting = { ...idle, status: "running" } as const;
    const ready = {
      ...waiting,
      verificationUrl: "https://github.com/login/device",
      userCode: "ABCD-1234",
    };
    let githubAuth: SourceControlSetupState["githubAuth"] = idle;
    const startGitHubAuth = vi.fn(async () => (githubAuth = waiting));
    setSourceControlDiscoveryStub(
      async () => ({ versionControlSystems: [], sourceControlProviders: [] }),
      undefined,
      { getSourceControlSetup: async () => ({ tools: [], githubAuth }), startGitHubAuth },
    );
    function Controls() {
      const [shown, setShown] = useState<"dialog" | "row" | "both">("dialog");
      return (
        <>
          <button type="button" onClick={() => setShown("row")}>
            Close dialog
          </button>
          <button type="button" onClick={() => setShown("both")}>
            Open dialog
          </button>
          {shown === "row" ? null : <GitHubSignInAction key="dialog" buttonLabel="Dialog" />}
          {/* The settings row follows whichever host the server says is signing in. */}
          {shown === "dialog" ? null : (
            <GitHubSignInAction key="row" host={githubAuth.host ?? undefined} buttonLabel="Row" />
          )}
        </>
      );
    }
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <Controls />
      </TestAppProviders>,
    );
    const openExternal = vi.mocked(window.nativeApi!.shell.openExternal);

    // The dialog closes before the code arrives.
    await page.getByText("Dialog", { exact: true }).click();
    await expect.element(page.getByText("Getting a code from GitHub…")).toBeVisible();
    await page.getByText("Close dialog").click();
    githubAuth = ready;
    await expect.element(page.getByText("ABCD-1234", { exact: true })).toBeVisible();
    await expect.poll(() => openExternal.mock.calls.length).toBe(1);

    // That attempt fails, and the retry comes from the other control.
    githubAuth = { ...idle, status: "failed", message: "The code expired." };
    await expect.element(page.getByText("The code expired.")).toBeVisible();
    await page.getByText("Open dialog").click();
    await page.getByText("Dialog", { exact: true }).click();
    await expect.poll(() => startGitHubAuth.mock.calls.length).toBe(2);
    githubAuth = ready;
    await expect
      .poll(() => page.getByText("ABCD-1234", { exact: true }).elements().length, {
        timeout: 5_000,
      })
      .toBe(2);
    await expect.poll(() => openExternal.mock.calls.length).toBe(2);
    await page.getByText("Close dialog").click();
    await page.getByText("Open dialog").click();
    expect(openExternal).toHaveBeenCalledTimes(2);

    // The server comes back with a host nobody here asked for.
    githubAuth = { ...idle, status: "failed", message: "The code expired again." };
    await expect.element(page.getByText("The code expired again.").first()).toBeVisible();
    await page.getByText("Row", { exact: true }).click();
    await expect.poll(() => startGitHubAuth.mock.calls.length).toBe(3);
    githubAuth = {
      ...ready,
      host: "ghe.corp.internal",
      verificationUrl: "https://ghe.corp.internal/login/device",
    };
    await expect
      .element(page.getByText("Sign-in in progress for ghe.corp.internal.").first())
      .toBeVisible();
    await page.getByText("Close dialog").click();
    await expect.element(page.getByText("ABCD-1234", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Open ghe.corp.internal" }))
      .toBeVisible();
    expect(openExternal).toHaveBeenCalledTimes(2);
  });

  it("runs a verified source control tool update only after Update now is clicked", async () => {
    const discoveryResult: SourceControlDiscoveryResult = {
      versionControlSystems: [
        {
          kind: "git",
          label: "Git",
          executable: "git",
          implemented: true,
          status: "available",
          version: Option.some("git version 2.55.0.windows.4"),
          installHint: "Install Git.",
          detail: Option.none(),
          versionAdvisory: {
            status: "behind_latest",
            severity: "info",
            currentVersion: "2.55.0.windows.4",
            latestVersion: "2.56.0.windows.1",
            recommendedVersion: "2.56.0.windows.1",
            checkedAt: "2026-08-14T00:00:00.000Z",
            message: "A newer Git for Windows release is available.",
            notificationKey: null,
            actions: [],
          },
        },
      ],
      sourceControlProviders: [
        {
          kind: "github",
          label: "GitHub",
          executable: "gh",
          status: "available",
          version: Option.some("gh version 2.92.0"),
          installHint: "Install GitHub CLI.",
          detail: Option.none(),
          auth: {
            status: "authenticated",
            account: Option.some("octocat"),
            host: Option.some("github.com"),
            detail: Option.none(),
          },
          versionAdvisory: {
            status: "recommended_update",
            severity: "warning",
            currentVersion: "2.92.0",
            latestVersion: "2.98.0",
            recommendedVersion: "2.97.0",
            checkedAt: "2026-08-14T00:00:00.000Z",
            message:
              "This GitHub CLI version can briefly open terminal windows during background telemetry on Windows and is below the recommended security-fix release.",
            notificationKey: "github-cli:2.98.0",
            actions: [
              {
                label: "Update now",
                kind: "runUpdate",
                target: "github-cli",
              },
              {
                label: "Copy WinGet command",
                kind: "copyCommand",
                value:
                  "winget upgrade --id GitHub.cli --exact --source winget --silent --accept-source-agreements --accept-package-agreements --disable-interactivity",
              },
              {
                label: "Open releases",
                kind: "openUrl",
                value: "https://github.com/cli/cli/releases/latest",
              },
            ],
          },
        },
      ],
    };
    const updateSourceControlTool = vi
      .fn<LocalApi["server"]["updateSourceControlTool"]>()
      .mockResolvedValue({
        target: "github-cli",
        operation: "update",
        status: "succeeded",
        previousVersion: "2.92.0",
        currentVersion: "2.98.0",
        discovery: discoveryResult,
      });
    setSourceControlDiscoveryStub(async () => discoveryResult, updateSourceControlTool);

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    const advisoryButton = page.getByRole("button", { name: "GitHub update advisory" });
    await expect.element(advisoryButton).toBeInTheDocument();

    await advisoryButton.click();

    await expect.element(page.getByText("Update available")).toBeVisible();
    await expect.element(page.getByText("Latest")).toBeVisible();
    await expect
      .element(
        page.getByText(
          "winget upgrade --id GitHub.cli --exact --source winget --silent --accept-source-agreements --accept-package-agreements --disable-interactivity",
        ),
      )
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Update now" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Open releases" })).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Threadlines runs only the verified WinGet package shown above after you click Update now. Windows may ask for permission.",
        ),
      )
      .toBeVisible();
    expect(updateSourceControlTool).not.toHaveBeenCalled();

    await page.getByRole("button", { name: "Update now" }).click();
    expect(updateSourceControlTool).toHaveBeenCalledWith({ target: "github-cli" });

    const warnings = collectSourceControlToolUpdateNotices({
      discovery: discoveryResult,
      environmentKey: "environment:test-host",
    });
    expect(warnings).toHaveLength(1);
    expect(sourceControlToolUpdateNoticeSetKey(warnings)).toBe(
      "environment:test-host:github-cli:2.98.0",
    );
  });

  it("runs a verified Homebrew install only after Install now is clicked, and drops the failure notice once it works", async () => {
    const discoveryResult: SourceControlDiscoveryResult = {
      versionControlSystems: [],
      sourceControlProviders: [
        {
          kind: "github",
          label: "GitHub",
          executable: "gh",
          status: "missing",
          version: Option.none(),
          installHint:
            "Install GitHub CLI from https://cli.github.com or with your package manager.",
          detail: Option.some("gh was not found on the server PATH."),
          auth: {
            status: "unknown",
            account: Option.none(),
            host: Option.none(),
            detail: Option.none(),
          },
          versionAdvisory: {
            status: "install_available",
            severity: "info",
            currentVersion: null,
            latestVersion: null,
            recommendedVersion: null,
            checkedAt: "2026-08-14T00:00:00.000Z",
            message: "Install GitHub CLI so Threadlines can use it.",
            notificationKey: null,
            actions: [
              {
                label: "Install now",
                kind: "runUpdate",
                target: "github-cli",
                operation: "install",
              },
              {
                label: "Copy Homebrew command",
                kind: "copyCommand",
                value: "brew install gh",
              },
              {
                label: "Open install guide",
                kind: "openUrl",
                value: "https://cli.github.com/",
              },
            ],
          },
        },
      ],
    };
    const updateSourceControlTool = vi
      .fn<LocalApi["server"]["updateSourceControlTool"]>()
      .mockRejectedValueOnce(new Error("GitHub couldn't be installed."))
      .mockResolvedValue({
        target: "github-cli",
        operation: "install",
        status: "succeeded",
        previousVersion: null,
        currentVersion: "2.98.0",
        discovery: discoveryResult,
      });
    const message = "Waiting for the installer to finish. This can take a few minutes.";
    setSourceControlDiscoveryStub(async () => discoveryResult, updateSourceControlTool, {
      getSourceControlSetup: async () => ({
        tools:
          updateSourceControlTool.mock.calls.length > 1
            ? [{ target: "github-cli", operation: "install", status: "running", message }]
            : [],
        githubAuth: { status: "idle", verificationUrl: null, userCode: null, message: null },
      }),
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ToastProvider>
          <SourceControlSettingsPanel />
        </ToastProvider>
      </TestAppProviders>,
    );

    const installHint = page.getByRole("link", { name: "cli.github.com", exact: true });
    await expect.element(installHint).toHaveAttribute("href", "https://cli.github.com");
    expect(updateSourceControlTool).not.toHaveBeenCalled();

    await page.getByRole("button", { name: "Install GitHub" }).click();
    expect(updateSourceControlTool).toHaveBeenCalledWith({
      target: "github-cli",
      operation: "install",
    });
    const failure = page.getByText("Couldn't install GitHub", { exact: true });
    await expect.element(failure).toBeVisible();
    await page.getByRole("button", { name: "Install GitHub" }).click();
    await expect.element(page.getByText("GitHub installed", { exact: true })).toBeVisible();
    await expect.element(failure).not.toBeInTheDocument();
    // How it goes takes the place of how to install it, on the row's own line.
    await expect.element(page.getByRole("status").getByText(message)).toBeVisible();
    await expect.element(installHint).not.toBeInTheDocument();
  });

  it("offers the official Git for Windows updater without waiting for WinGet", async () => {
    setSourceControlDiscoveryStub(async () => ({
      versionControlSystems: [
        {
          kind: "git",
          label: "Git",
          executable: "git",
          implemented: true,
          status: "available",
          version: Option.some("git version 2.55.0.windows.3"),
          installHint: "Install Git.",
          detail: Option.none(),
          versionAdvisory: {
            status: "recommended_update",
            severity: "warning",
            currentVersion: "2.55.0.windows.3",
            latestVersion: "2.55.0.windows.4",
            recommendedVersion: "2.55.0.windows.4",
            checkedAt: "2026-08-14T00:00:00.000Z",
            message:
              "This Git for Windows version is below the recommended security-fix release. The official updater may close open Git Bash windows during installation.",
            notificationKey: "git-for-windows:2.56.0.windows.1",
            actions: [
              {
                label: "Update now",
                kind: "runUpdate",
                target: "git",
              },
              {
                label: "Copy Git for Windows update command",
                kind: "copyCommand",
                value: "git update-git-for-windows --yes",
              },
              {
                label: "Open official release",
                kind: "openUrl",
                value: "https://github.com/git-for-windows/git/releases/latest",
              },
            ],
          },
        },
      ],
      sourceControlProviders: [],
    }));

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    await page.getByRole("button", { name: "Git update advisory" }).click();

    await expect.element(page.getByRole("button", { name: "Update now" })).toBeVisible();
    await expect.element(page.getByText("git update-git-for-windows --yes")).toBeVisible();
    await expect.element(page.getByText(/may close open Git Bash windows/i)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Open official release" })).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Threadlines runs Git for Windows' official updater after you click Update now. Windows may ask for permission.",
        ),
      )
      .toBeVisible();
  });

  it("shows unauthenticated source control providers under Other providers until expanded", async () => {
    setSourceControlDiscoveryStub(async () => ({
      versionControlSystems: [],
      sourceControlProviders: [
        {
          kind: "github",
          label: "GitHub",
          executable: "gh",
          status: "available",
          version: Option.some("gh version 2.92.0"),
          installHint: "Install GitHub CLI.",
          detail: Option.none(),
          auth: {
            status: "authenticated",
            account: Option.some("octocat"),
            host: Option.some("github.com"),
            detail: Option.none(),
          },
        },
        {
          kind: "bitbucket",
          label: "Bitbucket",
          status: "available",
          version: Option.none(),
          installHint: "Set THREADLINES_BITBUCKET_EMAIL and THREADLINES_BITBUCKET_API_TOKEN.",
          detail: Option.none(),
          auth: {
            status: "unauthenticated",
            account: Option.none(),
            host: Option.some("bitbucket.org"),
            detail: Option.none(),
          },
        },
      ],
    }));

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    await expect.element(page.getByText("Ready", { exact: true })).toBeVisible();
    expect(page.getByRole("switch", { name: "GitHub availability" }).elements()).toHaveLength(0);
    expect(page.getByRole("switch", { name: "Bitbucket availability" }).elements()).toHaveLength(0);

    const otherProviders = page.getByRole("button", { name: /Other providers/ });
    await expect.element(otherProviders).toHaveAttribute("aria-expanded", "false");
    await expect.element(page.getByText("Not signed in", { exact: true })).not.toBeInTheDocument();

    await otherProviders.click();
    await expect.element(otherProviders).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText("Not signed in", { exact: true })).toBeVisible();
  });

  it("supports multi-host GitHub token sign-in, per-host sign-out, and evicts cached PR diffs", async () => {
    const envId = EnvironmentId.make("env-host-auth");
    writePrimaryEnvironmentDescriptor({
      environmentId: envId,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.0",
      capabilities: { repositoryIdentity: true, sourceControlHostAuth: true },
    });

    let accounts = [
      {
        host: "github.com",
        account: Option.some("octocat"),
        status: "authenticated" as const,
        active: true,
        source: "cli" as const,
        detail: Option.none<string>(),
      },
    ];
    const signInToken = vi.fn<LocalApi["server"]["signInSourceControlToken"]>(async (input) => {
      accounts = [
        ...accounts,
        {
          host: input.host ?? "github.com",
          account: Option.some("corp-dev"),
          status: "authenticated" as const,
          active: true,
          source: "cli" as const,
          detail: Option.none<string>(),
        },
      ];
      return {
        provider: input.provider,
        host: input.host ?? "github.com",
        account: "corp-dev",
        message: `Signed in to ${input.host ?? "github.com"} as corp-dev.`,
      };
    });
    const signOutHost = vi.fn<LocalApi["server"]["signOutSourceControlHost"]>(async (input) => {
      accounts = accounts.filter((entry) => entry.host !== input.host);
      return {
        provider: input.provider,
        host: input.host,
        account: input.account ?? null,
        message: `Signed out of ${input.host}.`,
      };
    });

    setSourceControlDiscoveryStub(
      async () => ({
        versionControlSystems: [],
        sourceControlProviders: [
          {
            kind: "github",
            label: "GitHub",
            executable: "gh",
            status: "available",
            version: Option.some("2.106.0"),
            installHint: "Install GitHub CLI.",
            detail: Option.none(),
            auth: {
              status: accounts.length > 0 ? "authenticated" : "unauthenticated",
              account: accounts[0]?.account ?? Option.none(),
              host: accounts[0] ? Option.some(accounts[0].host) : Option.none(),
              detail: Option.none(),
              accounts,
            },
          },
        ],
      }),
      undefined,
      {
        signInSourceControlToken: signInToken,
        signOutSourceControlHost: signOutHost,
      },
      envId,
    );

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const diffKey = pullRequestQueryKeys.diff(envId, {
      projectId: ProjectId.make("proj-1"),
      host: "github.com",
      repository: "acme/private",
      number: 7,
    });
    queryClient.setQueryData(diffKey, { patch: "private diff content", truncated: false });

    mounted = await renderWithTestRouter(
      <QueryClientProvider client={queryClient}>
        <AppAtomRegistryProvider>
          <SourceControlSettingsPanel />
        </AppAtomRegistryProvider>
      </QueryClientProvider>,
    );

    await expect.element(page.getByText("github.com", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Add GitHub host" }).click();

    await page.getByLabelText("Hostname").fill("github.acme.internal");
    await page.getByRole("button", { name: "Access token", exact: true }).click();
    await page.getByLabelText("Personal access token").fill("ghp_enterprise_secret");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();

    expect(signInToken).toHaveBeenCalledWith({
      provider: "github",
      host: "github.acme.internal",
      token: "ghp_enterprise_secret",
    });
    await expect.element(page.getByText("github.acme.internal", { exact: true })).toBeVisible();
    expect(queryClient.getQueryData(diffKey)).toBeUndefined();

    // Seed again, then sign out of GHES and confirm PR diff cache is evicted again.
    queryClient.setQueryData(diffKey, { patch: "private diff content 2", truncated: false });
    await page.getByRole("button", { name: "Sign out corp-dev from github.acme.internal" }).click();
    expect(signOutHost).toHaveBeenCalledWith({
      provider: "github",
      host: "github.acme.internal",
      account: "corp-dev",
    });
    await expect
      .element(page.getByText("github.acme.internal", { exact: true }))
      .not.toBeInTheDocument();
    expect(queryClient.getQueryData(diffKey)).toBeUndefined();
  });

  it("supports GitLab token sign-in and Bitbucket Cloud credential configuration and disconnect", async () => {
    const envId = EnvironmentId.make("env-gl-bb");
    writePrimaryEnvironmentDescriptor({
      environmentId: envId,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.0",
      capabilities: { repositoryIdentity: true, sourceControlHostAuth: true },
    });

    let gitlabSignedIn = false;
    let bitbucketSaved = false;
    const signInToken = vi.fn<LocalApi["server"]["signInSourceControlToken"]>(async (input) => {
      gitlabSignedIn = true;
      return {
        provider: input.provider,
        host: input.host ?? "gitlab.com",
        account: "gl-user",
        message: "Signed in to GitLab as gl-user.",
      };
    });
    const saveBitbucket = vi.fn<LocalApi["server"]["saveBitbucketCredentials"]>(async () => {
      bitbucketSaved = true;
      return {
        status: "authenticated" as const,
        account: Option.some("bb-user"),
        host: Option.some("bitbucket.org"),
        detail: Option.none(),
        accounts: [
          {
            host: "bitbucket.org",
            account: Option.some("bb-user"),
            status: "authenticated" as const,
            source: "saved" as const,
            authType: "api-token" as const,
            detail: Option.none(),
          },
        ],
      };
    });
    const clearBitbucket = vi.fn<LocalApi["server"]["clearBitbucketCredentials"]>(async () => {
      bitbucketSaved = false;
      return {
        status: "unauthenticated" as const,
        account: Option.none(),
        host: Option.some("bitbucket.org"),
        detail: Option.none(),
        accounts: [],
      };
    });

    setSourceControlDiscoveryStub(
      async () => ({
        versionControlSystems: [],
        sourceControlProviders: [
          {
            kind: "gitlab",
            label: "GitLab",
            executable: "glab",
            status: "available",
            version: Option.some("1.52.0"),
            installHint: "Install GitLab CLI.",
            detail: Option.none(),
            auth: gitlabSignedIn
              ? {
                  status: "authenticated",
                  account: Option.some("gl-user"),
                  host: Option.some("gitlab.acme.internal"),
                  detail: Option.none(),
                  accounts: [
                    {
                      host: "gitlab.acme.internal",
                      account: Option.some("gl-user"),
                      status: "authenticated",
                      source: "cli",
                      detail: Option.none(),
                    },
                  ],
                }
              : {
                  status: "unauthenticated",
                  account: Option.none(),
                  host: Option.none(),
                  detail: Option.none(),
                  accounts: [],
                },
          },
          {
            kind: "bitbucket",
            label: "Bitbucket",
            status: "available",
            version: Option.none(),
            installHint: "Configure Bitbucket.",
            detail: Option.none(),
            auth: bitbucketSaved
              ? {
                  status: "authenticated",
                  account: Option.some("bb-user"),
                  host: Option.some("bitbucket.org"),
                  detail: Option.none(),
                  accounts: [
                    {
                      host: "bitbucket.org",
                      account: Option.some("bb-user"),
                      status: "authenticated",
                      source: "saved",
                      authType: "api-token",
                      detail: Option.none(),
                    },
                  ],
                }
              : {
                  status: "unauthenticated",
                  account: Option.none(),
                  host: Option.some("bitbucket.org"),
                  detail: Option.none(),
                  accounts: [],
                },
          },
        ],
      }),
      undefined,
      {
        signInSourceControlToken: signInToken,
        saveBitbucketCredentials: saveBitbucket,
        clearBitbucketCredentials: clearBitbucket,
      },
      envId,
    );

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    // GitLab sign-in via self-hosted host + PAT.
    await page.getByRole("button", { name: "Sign in to GitLab" }).click();
    await page.getByLabelText("Hostname").fill("gitlab.acme.internal");
    await page.getByLabelText("Personal access token").fill("glpat_token_123");
    await page.getByRole("button", { name: "Verify and sign in" }).click();
    expect(signInToken).toHaveBeenCalledWith({
      provider: "gitlab",
      host: "gitlab.acme.internal",
      token: "glpat_token_123",
    });
    await expect.element(page.getByText("gitlab.acme.internal", { exact: true })).toBeVisible();

    // Expand Other providers -> Configure Bitbucket Cloud -> Disconnect.
    await page.getByRole("button", { name: /Other providers/ }).click();
    await page.getByRole("button", { name: "Configure Bitbucket" }).click();
    await page.getByLabelText("Atlassian email").fill("dev@example.com");
    await page.getByLabelText("API token").fill("ATATT_secret");
    await page.getByRole("button", { name: "Verify and save" }).click();
    expect(saveBitbucket).toHaveBeenCalledWith({
      authType: "api-token",
      email: "dev@example.com",
      apiToken: "ATATT_secret",
    });
    await expect.element(page.getByText("bitbucket.org", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Disconnect Bitbucket" }).click();
    expect(clearBitbucket).toHaveBeenCalledOnce();
  });

  it("gates host auth actions on older servers and keeps default github.com sign-in payload empty", async () => {
    const envId = EnvironmentId.make("env-legacy");
    writePrimaryEnvironmentDescriptor({
      environmentId: envId,
      label: "Older server",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.1",
      // sourceControlHostAuth capability intentionally absent.
      capabilities: { repositoryIdentity: true },
    });

    const startGitHubAuth = vi.fn<LocalApi["server"]["startGitHubAuth"]>(async () => ({
      status: "running" as const,
      verificationUrl: "https://github.com/login/device",
      userCode: "OLD1-2345",
      message: null,
    }));
    const signInToken = vi.fn<LocalApi["server"]["signInSourceControlToken"]>();
    const saveBitbucket = vi.fn<LocalApi["server"]["saveBitbucketCredentials"]>();

    setSourceControlDiscoveryStub(
      async () => ({
        versionControlSystems: [],
        sourceControlProviders: [
          {
            kind: "github",
            label: "GitHub",
            executable: "gh",
            status: "available",
            version: Option.some("2.90.0"),
            installHint: "Install GitHub CLI.",
            detail: Option.none(),
            // Legacy scalar fields only (no accounts array).
            auth: {
              status: "unauthenticated",
              account: Option.none(),
              host: Option.none(),
              detail: Option.none(),
            },
          },
          {
            kind: "gitlab",
            label: "GitLab",
            executable: "glab",
            status: "available",
            version: Option.some("1.50.0"),
            installHint: "Install GitLab CLI.",
            detail: Option.none(),
            auth: {
              status: "authenticated",
              account: Option.some("legacy-gitlab-user"),
              host: Option.some("gitlab.com"),
              detail: Option.none(),
            },
          },
        ],
      }),
      undefined,
      {
        startGitHubAuth,
        signInSourceControlToken: signInToken,
        saveBitbucketCredentials: saveBitbucket,
      },
      envId,
    );

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    // Legacy scalar account renders cleanly, and new host-auth buttons are absent.
    await expect.element(page.getByText("Ready", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Add GitLab host" }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: /GitHub Enterprise/i }))
      .not.toBeInTheDocument();

    // Default GitHub sign-in invokes startGitHubAuth with no arguments (`{}` on wire).
    await page.getByRole("button", { name: "Sign in to GitHub" }).click();
    expect(startGitHubAuth).toHaveBeenCalledWith();
    expect(signInToken).not.toHaveBeenCalled();
    expect(saveBitbucket).not.toHaveBeenCalled();
  });

  it("signs in and out of Gitea / Forgejo hosts when giteaHostAuth capability is present and hides controls without it", async () => {
    const envId = EnvironmentId.make("env-gitea");
    writePrimaryEnvironmentDescriptor({
      environmentId: envId,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.0",
      capabilities: {
        repositoryIdentity: true,
        sourceControlHostAuth: true,
        giteaHostAuth: true,
      },
    });

    let giteaSignedIn = false;
    const signInToken = vi.fn<LocalApi["server"]["signInSourceControlToken"]>(async (input) => {
      giteaSignedIn = true;
      return {
        provider: input.provider,
        host: input.host ?? "codeberg.org",
        account: "alice",
        message: "Signed in.",
      };
    });
    const signOutHost = vi.fn<LocalApi["server"]["signOutSourceControlHost"]>(async (input) => {
      giteaSignedIn = false;
      return {
        provider: input.provider,
        host: input.host,
        account: null,
        message: "Signed out.",
      };
    });

    setSourceControlDiscoveryStub(
      async () => ({
        versionControlSystems: [],
        sourceControlProviders: [
          {
            kind: "github",
            label: "GitHub",
            executable: "gh",
            status: "available",
            version: Option.some("2.98.0"),
            installHint: "Install GitHub CLI.",
            detail: Option.none(),
            auth: {
              status: "authenticated",
              account: Option.some("octocat"),
              host: Option.some("github.com"),
              detail: Option.none(),
              accounts: [],
            },
          },
          {
            kind: "gitea",
            label: "Gitea / Forgejo",
            status: "available",
            version: Option.none(),
            installHint: "Configure Gitea / Forgejo.",
            detail: Option.none(),
            auth: giteaSignedIn
              ? {
                  status: "authenticated",
                  account: Option.some("alice"),
                  host: Option.some("codeberg.org"),
                  detail: Option.none(),
                  accounts: [
                    {
                      host: "codeberg.org",
                      account: Option.some("alice"),
                      status: "authenticated",
                      source: "saved",
                      detail: Option.none(),
                    },
                    {
                      host: "env.forge.internal",
                      account: Option.some("env-bot"),
                      status: "authenticated",
                      source: "env",
                      detail: Option.none(),
                    },
                  ],
                }
              : {
                  status: "unauthenticated",
                  account: Option.none(),
                  host: Option.none(),
                  detail: Option.none(),
                  accounts: [],
                },
          },
        ],
      }),
      undefined,
      {
        signInSourceControlToken: signInToken,
        signOutSourceControlHost: signOutHost,
      },
      envId,
    );

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    // Expand Other providers -> sign in to Codeberg via PAT.
    await page.getByRole("button", { name: /Other providers/ }).click();
    await page.getByRole("button", { name: "Sign in to Gitea / Forgejo" }).click();
    await page.getByLabelText("Hostname").fill("codeberg.org");
    await page.getByLabelText("Personal access token").fill("gitea_tok_123");
    await page.getByRole("button", { name: "Verify and sign in" }).click();
    expect(signInToken).toHaveBeenCalledWith({
      provider: "gitea",
      host: "codeberg.org",
      token: "gitea_tok_123",
    });

    await expect.element(page.getByText("codeberg.org", { exact: true })).toBeVisible();
    await expect.element(page.getByText("env.forge.internal", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Environment", { exact: true })).toBeVisible();

    // Env-managed host has no Sign out button; saved host can sign out.
    await expect
      .element(page.getByRole("button", { name: /Sign out.*env\.forge\.internal/ }))
      .not.toBeInTheDocument();
    await page.getByRole("button", { name: "Sign out alice from codeberg.org" }).click();
    expect(signOutHost).toHaveBeenCalledWith({
      provider: "gitea",
      host: "codeberg.org",
    });

    // Without giteaHostAuth capability (even with sourceControlHostAuth), Gitea auth button stays hidden.
    await mounted.unmount();
    writePrimaryEnvironmentDescriptor({
      environmentId: envId,
      label: "Older server",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.9",
      capabilities: {
        repositoryIdentity: true,
        sourceControlHostAuth: true,
      },
    });
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );
    await page.getByRole("button", { name: /Other providers/ }).click();
    await expect
      .element(page.getByRole("button", { name: "Sign in to Gitea / Forgejo" }))
      .not.toBeInTheDocument();
  });

  it("switches same-host GitHub accounts without reordering rows and hides switch when unsupported or env-managed", async () => {
    const envId = EnvironmentId.make("env-gh-switch");
    writePrimaryEnvironmentDescriptor({
      environmentId: envId,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.14.0",
      capabilities: {
        repositoryIdentity: true,
        sourceControlHostAuth: true,
        gitHubAccountSwitch: true,
      },
    });

    let activeAccount = "work-octo";
    const switchCalls: Array<{ host: string; account: string }> = [];
    setSourceControlDiscoveryStub(
      async () => ({
        versionControlSystems: [],
        sourceControlProviders: [
          {
            kind: "github",
            label: "GitHub",
            executable: "gh",
            status: "available",
            version: Option.some("gh version 2.86.0"),
            installHint: "Install GitHub CLI.",
            detail: Option.none(),
            auth: {
              status: "authenticated",
              account: Option.some(activeAccount),
              host: Option.some("github.com"),
              detail: Option.none(),
              accounts: [
                {
                  host: "github.com",
                  account: Option.some("personal-octo"),
                  status: "authenticated",
                  active: activeAccount === "personal-octo",
                  source: "cli",
                  detail: Option.none(),
                },
                {
                  host: "github.com",
                  account: Option.some("work-octo"),
                  status: "authenticated",
                  active: activeAccount === "work-octo",
                  source: "cli",
                  detail: Option.none(),
                },
              ],
            },
          },
        ],
      }),
      undefined,
      {
        switchGitHubAccount: async (input) => {
          switchCalls.push(input);
          activeAccount = input.account;
          return {
            provider: "github",
            host: input.host,
            account: input.account,
            message: `Switched ${input.host} to ${input.account}.`,
          };
        },
      },
      envId,
    );

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    await expect.element(page.getByText("Signed in on 1 host (2 accounts).")).toBeVisible();
    await expect.element(page.getByText("Active", { exact: true })).toBeVisible();
    const usePersonal = page.getByRole("button", { name: "Use personal-octo on github.com" });
    await expect.element(usePersonal).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Use work-octo on github.com" }))
      .not.toBeInTheDocument();

    await usePersonal.click();
    expect(switchCalls).toEqual([{ host: "github.com", account: "personal-octo" }]);
    await expect
      .element(page.getByRole("button", { name: "Use work-octo on github.com" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Use personal-octo on github.com" }))
      .not.toBeInTheDocument();

    // Without gitHubAccountSwitch capability, Use account stays hidden.
    await mounted.unmount();
    writePrimaryEnvironmentDescriptor({
      environmentId: envId,
      label: "Older server",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.13.0",
      capabilities: {
        repositoryIdentity: true,
        sourceControlHostAuth: true,
      },
    });
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );
    await expect.element(page.getByText("Signed in on 1 host (2 accounts).")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Use work-octo on github.com" }))
      .not.toBeInTheDocument();
  });

  it("supports guided Azure DevOps browser and PAT sign-in, sign-out, and capability gating", async () => {
    const envId = EnvironmentId.make("env-azure-auth");
    writePrimaryEnvironmentDescriptor({
      environmentId: envId,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.14.0",
      capabilities: {
        repositoryIdentity: true,
        sourceControlHostAuth: true,
        azureDevOpsHostAuth: true,
      },
    });

    let entraSignedIn = false;
    let patOrgSignedIn = false;
    let setupState: SourceControlSetupState = {
      tools: [],
      githubAuth: { status: "idle", verificationUrl: null, userCode: null, message: null },
      azureAuth: { status: "idle", verificationUrl: null, userCode: null, message: null },
    };
    const patSignInCalls: Array<{ organization: string; token: string }> = [];
    const signOutCalls: Array<Record<string, unknown>> = [];

    setSourceControlDiscoveryStub(
      async () => ({
        versionControlSystems: [],
        sourceControlProviders: [
          {
            kind: "azure-devops",
            label: "Azure DevOps",
            executable: "az",
            status: "available",
            version: Option.some("azure-cli 2.68.0"),
            installHint: "Install Azure CLI.",
            detail: Option.none(),
            auth: {
              status: entraSignedIn || patOrgSignedIn ? "authenticated" : "unauthenticated",
              account: entraSignedIn
                ? Option.some("alice@contoso.com")
                : patOrgSignedIn
                  ? Option.some("contoso")
                  : Option.none(),
              host: entraSignedIn || patOrgSignedIn ? Option.some("dev.azure.com") : Option.none(),
              detail: Option.none(),
              accounts: [
                ...(entraSignedIn
                  ? [
                      {
                        host: "dev.azure.com",
                        account: Option.some("alice@contoso.com"),
                        status: "authenticated" as const,
                        active: true,
                        source: "cli" as const,
                        azureAuthMode: "entra" as const,
                        detail: Option.none(),
                      },
                    ]
                  : []),
                ...(patOrgSignedIn
                  ? [
                      {
                        host: "dev.azure.com",
                        organization: "contoso",
                        account: Option.some("Alice Dev"),
                        status: entraSignedIn ? ("unknown" as const) : ("authenticated" as const),
                        source: "cli" as const,
                        azureAuthMode: "pat" as const,
                        detail: entraSignedIn
                          ? Option.some("Saved organization token.")
                          : Option.none(),
                      },
                    ]
                  : []),
              ],
            },
          },
        ],
      }),
      undefined,
      {
        getSourceControlSetup: async () => setupState,
        startAzureDevOpsAuth: async () => {
          setupState = {
            ...setupState,
            azureAuth: {
              status: "running",
              verificationUrl: "https://microsoft.com/devicelogin",
              userCode: "AZ12CD34E",
              message: "Enter this code on Microsoft to finish signing in to Azure CLI.",
            },
          };
          return setupState.azureAuth!;
        },
        cancelAzureDevOpsAuth: async () => {
          setupState = {
            ...setupState,
            azureAuth: {
              status: "cancelled",
              verificationUrl: null,
              userCode: null,
              message: "Azure DevOps sign-in cancelled.",
            },
          };
        },
        signInAzureDevOpsPat: async (input) => {
          patSignInCalls.push(input);
          patOrgSignedIn = true;
          return {
            provider: "azure-devops",
            host: "dev.azure.com",
            account: "Alice Dev",
            message: `Signed in to Azure DevOps organization ${input.organization}.`,
          };
        },
        signOutAzureDevOps: async (input) => {
          signOutCalls.push(input);
          if (input.mode === "entra") entraSignedIn = false;
          if (input.mode === "pat") patOrgSignedIn = false;
          return {
            provider: "azure-devops",
            host: "dev.azure.com",
            account: input.mode === "entra" ? input.account : input.organization,
            message: "Signed out.",
          };
        },
      },
      envId,
    );

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    // Open Azure sign-in dialog and test browser device-code flow, dialog-close handoff, and cancel.
    await page.getByRole("button", { name: "Sign in to Azure DevOps" }).click();
    const dialog = page.getByRole("dialog");
    await dialog
      .getByRole("button", { name: "Sign in to Azure DevOps with Microsoft Entra ID" })
      .click();
    await expect.element(dialog.getByText("AZ12CD34E")).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Open Microsoft" })).toBeVisible();
    // Switching to the Access token tab stays disabled while browser login is running.
    await expect
      .element(dialog.getByRole("button", { name: "Access token", exact: true }))
      .toBeDisabled();
    // Closing the dialog hands the live device code and Cancel action to the Azure DevOps row.
    await dialog.getByText("Close", { exact: true }).click();
    await expect.element(page.getByText("AZ12CD34E")).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect.element(page.getByText("AZ12CD34E")).not.toBeInTheDocument();

    // Failed browser sign-in after closing the dialog surfaces an inline alert on the row.
    setupState = {
      ...setupState,
      azureAuth: {
        status: "failed",
        verificationUrl: null,
        userCode: null,
        message: "Azure CLI sign-in timed out.",
      },
    };
    await sourceControlSetupManager.refresh("primary");
    await expect.element(page.getByText("Azure CLI sign-in timed out.")).toBeVisible();
    setupState = {
      ...setupState,
      azureAuth: {
        status: "succeeded",
        verificationUrl: null,
        userCode: null,
        message: "Signed in to Azure CLI as alice@contoso.com.",
      },
    };
    entraSignedIn = true;
    patOrgSignedIn = true;
    await sourceControlSetupManager.refresh("primary");
    await refreshSourceControlDiscovery({ environmentId: envId, force: true });
    await expect
      .element(page.getByText("Signed in to Azure CLI as alice@contoso.com."))
      .toBeVisible();
    // Signing out Entra clears the stale succeeded status even while a PAT org stays connected.
    await page.getByRole("button", { name: "Sign out alice@contoso.com from Azure CLI" }).click();
    await expect
      .element(page.getByText("Signed in to Azure CLI as alice@contoso.com."))
      .not.toBeInTheDocument();
    await expect.element(page.getByText("Signed in to 1 organization.")).toBeVisible();

    // Sign out of the organization PAT so we can verify fresh PAT sign-in via the dialog.
    await page
      .getByRole("button", { name: "Sign out of Azure DevOps organization contoso" })
      .click();
    await expect.element(page.getByText("dev.azure.com/contoso")).not.toBeInTheDocument();
    signOutCalls.length = 0;

    // Reopen dialog, switch to Access token tab, and sign in to an organization with a PAT.
    await page.getByRole("button", { name: "Sign in to Azure DevOps" }).click();
    await page.getByRole("button", { name: "Access token", exact: true }).click();
    await page.getByLabelText("Organization").fill("https://dev.azure.com/contoso");
    await page.getByLabelText("Personal access token").fill("pat-secret-123");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    expect(patSignInCalls).toEqual([{ organization: "contoso", token: "pat-secret-123" }]);
    await expect.element(page.getByText("Signed in to 1 organization.")).toBeVisible();
    await expect.element(page.getByText("dev.azure.com/contoso")).toBeVisible();

    // Sign out of the organization PAT.
    await page
      .getByRole("button", { name: "Sign out of Azure DevOps organization contoso" })
      .click();
    expect(signOutCalls).toEqual([{ mode: "pat", organization: "contoso" }]);
    await expect.element(page.getByText("dev.azure.com/contoso")).not.toBeInTheDocument();

    // Older server without azureDevOpsHostAuth hides inline Sign in button.
    await mounted.unmount();
    writePrimaryEnvironmentDescriptor({
      environmentId: envId,
      label: "Older server",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.13.0",
      capabilities: {
        repositoryIdentity: true,
        sourceControlHostAuth: true,
      },
    });
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );
    await expect
      .element(page.getByRole("button", { name: "Sign in to Azure DevOps" }))
      .not.toBeInTheDocument();
  });

  it("keeps an in-progress GHES browser sign-in visible and cancellable even when github.com is already signed in", async () => {
    const envId = EnvironmentId.make("env-concurrent");
    writePrimaryEnvironmentDescriptor({
      environmentId: envId,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.0",
      capabilities: { repositoryIdentity: true, sourceControlHostAuth: true },
    });

    const cancel = vi.fn(async () => {});
    setSourceControlDiscoveryStub(
      async () => ({
        versionControlSystems: [],
        sourceControlProviders: [
          {
            kind: "github",
            label: "GitHub",
            executable: "gh",
            status: "available",
            version: Option.some("2.106.0"),
            installHint: "Install GitHub CLI.",
            detail: Option.none(),
            auth: {
              status: "authenticated",
              account: Option.some("octocat"),
              host: Option.some("github.com"),
              detail: Option.none(),
              accounts: [
                {
                  host: "github.com",
                  account: Option.some("octocat"),
                  status: "authenticated",
                  source: "cli",
                  detail: Option.none(),
                },
              ],
            },
          },
        ],
      }),
      undefined,
      {
        getSourceControlSetup: async () => ({
          tools: [],
          githubAuth: {
            status: "running",
            host: "github.acme.internal",
            verificationUrl: "https://github.acme.internal/login/device",
            userCode: "GHES-5678",
            message: "Enter this code on github.acme.internal to finish signing in.",
          },
        }),
        cancelGitHubAuth: cancel,
      },
      envId,
    );

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    // Even after closing the Add host dialog while github.com is already authenticated,
    // Settings surfaces the active GHES device code, Open button, and Cancel action.
    await expect.element(page.getByText("GHES-5678")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Open github.acme.internal" }))
      .toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    expect(cancel).toHaveBeenCalledWith({ host: "github.acme.internal" });
  });

  it("does not display or allow cancelling a GHES browser sign-in when the server lacks host auth capability", async () => {
    const envId = EnvironmentId.make("env-concurrent-legacy");
    writePrimaryEnvironmentDescriptor({
      environmentId: envId,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.0",
      capabilities: { repositoryIdentity: true },
    });

    const cancel = vi.fn(async () => {});
    setSourceControlDiscoveryStub(
      async () => ({
        versionControlSystems: [],
        sourceControlProviders: [
          {
            kind: "github",
            label: "GitHub",
            executable: "gh",
            status: "available",
            version: Option.some("2.106.0"),
            installHint: "Install GitHub CLI.",
            detail: Option.none(),
            auth: {
              status: "unauthenticated",
              account: Option.none(),
              host: Option.none(),
              detail: Option.none(),
              accounts: [],
            },
          },
        ],
      }),
      undefined,
      {
        getSourceControlSetup: async () => ({
          tools: [],
          githubAuth: {
            status: "running",
            host: "github.acme.internal",
            verificationUrl: "https://github.acme.internal/login/device",
            userCode: "GHES-5678",
            message: "Enter this code on github.acme.internal to finish signing in.",
          },
        }),
        cancelGitHubAuth: cancel,
      },
      envId,
    );

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    // Legacy github.com-only caller must not show GHES device code or Cancel for the other host.
    await expect.element(page.getByText(/Sign-in in progress for/i)).toBeVisible();
    await expect.element(page.getByText("GHES-5678")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("does not rescan on remount while the discovery atom is fresh", async () => {
    let calls = 0;
    setSourceControlDiscoveryStub(async () => {
      calls += 1;
      return {
        versionControlSystems: [
          {
            kind: "git",
            label: "Git",
            executable: "git",
            implemented: true,
            status: "available",
            version: Option.some("git version 2.50.0"),
            installHint: "Install Git.",
            detail: Option.none(),
          },
        ],
        sourceControlProviders: [],
      };
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    await expect.element(page.getByText("Installed", { exact: true })).toBeVisible();
    expect(calls).toBe(1);

    const teardown = mounted.cleanup ?? mounted.unmount;
    await teardown?.call(mounted).catch(() => {});
    mounted = null;
    await resetTestPage();

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    await expect.element(page.getByText("Installed", { exact: true })).toBeVisible();
    expect(calls).toBe(1);
  });

  it("hides unimplemented VCS rows and keeps installed non-GitHub CLIs visible", async () => {
    setSourceControlDiscoveryStub(async () => ({
      versionControlSystems: [
        {
          kind: "git",
          label: "Git",
          executable: "git",
          implemented: true,
          status: "available",
          version: Option.some("git version 2.50.0"),
          installHint: "Install Git.",
          detail: Option.none(),
        },
        {
          kind: "jj",
          label: "Jujutsu",
          executable: "jj",
          implemented: false,
          status: "missing",
          version: Option.none(),
          installHint: "Install Jujutsu.",
          detail: Option.none(),
        },
      ],
      sourceControlProviders: [
        {
          kind: "github",
          label: "GitHub",
          executable: "gh",
          status: "available",
          version: Option.some("gh version 2.92.0"),
          installHint: "Install GitHub CLI.",
          detail: Option.none(),
          auth: {
            status: "authenticated",
            account: Option.some("octocat"),
            host: Option.some("github.com"),
            detail: Option.none(),
          },
        },
        {
          kind: "gitlab",
          label: "GitLab",
          executable: "glab",
          status: "available",
          version: Option.some("glab version 1.50.0"),
          installHint: "Install GitLab CLI.",
          detail: Option.none(),
          auth: {
            status: "unauthenticated",
            account: Option.none(),
            host: Option.some("gitlab.com"),
            detail: Option.none(),
          },
        },
        {
          kind: "azure-devops",
          label: "Azure DevOps",
          executable: "az",
          status: "missing",
          version: Option.some("azure-cli 2.67.0"),
          installHint: "Run `az extension add --name azure-devops`.",
          detail: Option.none(),
          auth: {
            status: "unknown",
            account: Option.none(),
            host: Option.none(),
            detail: Option.none(),
          },
        },
        {
          kind: "bitbucket",
          label: "Bitbucket",
          status: "available",
          version: Option.none(),
          installHint: "Set THREADLINES_BITBUCKET_EMAIL and THREADLINES_BITBUCKET_API_TOKEN.",
          detail: Option.none(),
          auth: {
            status: "unauthenticated",
            account: Option.none(),
            host: Option.some("bitbucket.org"),
            detail: Option.none(),
          },
        },
      ],
    }));

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    await expect.element(page.getByText("GitLab", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Azure DevOps", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Setup required", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Jujutsu", { exact: true })).not.toBeInTheDocument();
    await expect
      .element(page.getByText("Jujutsu details", { exact: true }))
      .not.toBeInTheDocument();
    const otherProviders = page.getByRole("button", { name: /Other providers/ });
    await expect.element(otherProviders).toBeVisible();

    await otherProviders.click();
    await expect
      .element(
        page.getByText("Set THREADLINES_BITBUCKET_EMAIL and THREADLINES_BITBUCKET_API_TOKEN."),
      )
      .toBeVisible();
  });

  it("renders implemented Jujutsu row, binary path validation, and saves jjBinaryPath", async () => {
    const primaryEnvId = EnvironmentId.make("env-sc-jj-settings");
    const updateCalls: Array<Record<string, unknown>> = [];
    const discoveryResult: SourceControlDiscoveryResult = {
      versionControlSystems: [
        {
          kind: "git",
          label: "Git",
          executable: "git",
          implemented: true,
          status: "available",
          version: Option.some("git version 2.50.0"),
          installHint: "Install Git.",
          detail: Option.none(),
        },
        {
          kind: "jj",
          label: "Jujutsu",
          executable: "jj",
          implemented: true,
          status: "available",
          version: Option.some("jj 0.28.0"),
          installHint: "Install Jujutsu.",
          detail: Option.none(),
        },
      ],
      sourceControlProviders: [],
    };
    onTestFinished(() => {
      projectContextHarness.reset();
      resetPrimaryEnvironmentDescriptorForTests();
      resetServerStateForTests();
    });
    resetSourceControlDiscoveryStateForTests();
    setSourceControlDiscoveryStub(async () => discoveryResult);
    const baseServer = window.nativeApi!.server;
    const updateSettings = vi.fn(async (patch: Record<string, unknown>) => {
      updateCalls.push(patch);
      return {
        ...DEFAULT_SERVER_SETTINGS,
        ...patch,
      };
    });
    window.nativeApi!.server = {
      ...baseServer,
      updateSettings,
    };
    projectContextHarness.connections.set(primaryEnvId, {
      client: {
        server: {
          discoverSourceControl: vi.fn(async () => discoveryResult),
          getSourceControlSetup: vi.fn(async () => ({
            tools: [],
            githubAuth: { status: "idle", verificationUrl: null, userCode: null, message: null },
          })),
          updateSettings,
        },
      },
    });
    const baseConfig = createBaseServerConfig();
    setServerConfigSnapshot({
      ...baseConfig,
      environment: {
        ...baseConfig.environment,
        environmentId: primaryEnvId,
        platform: { os: "darwin", arch: "arm64" },
        capabilities: { ...baseConfig.environment.capabilities, vcsJujutsu: true },
      },
    });
    writePrimaryEnvironmentDescriptor({
      environmentId: primaryEnvId,
      label: "Local",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.0",
      capabilities: { repositoryIdentity: true, vcsJujutsu: true },
    });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    await expect.element(page.getByText("Jujutsu", { exact: true })).toBeVisible();
    await expect.element(page.getByText("jj 0.28.0", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("Ready for local repositories, bookmarks, and workspaces."))
      .toBeVisible();

    await page.getByRole("button", { name: /Jujutsu details/ }).click();
    const input = page.getByLabelText("Jujutsu binary path");
    await expect.element(input).toBeVisible();

    // Rejects wrong-OS path on macOS without saving.
    await input.fill("C:/tools/jj.exe");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText(/must be an absolute path/i)).toBeVisible();
    expect(updateCalls).toHaveLength(0);

    // Accepts POSIX absolute path and persists jjBinaryPath.
    await input.fill("/opt/homebrew/bin/jj");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => {
      expect(updateCalls).toContainEqual({ jjBinaryPath: "/opt/homebrew/bin/jj" });
    });
  });

  it("queries the primary computer even when another environment is selected in the sidebar", async () => {
    const primaryEnvId = EnvironmentId.make("env-sc-primary");
    const remoteEnvId = EnvironmentId.make("env-sc-remote");
    const primaryDiscover = vi.fn(async (): Promise<SourceControlDiscoveryResult> => ({
      versionControlSystems: [
        {
          kind: "git",
          label: "Git",
          executable: "git",
          implemented: true,
          status: "available",
          version: Option.some("git version 2.50.0"),
          installHint: "Install Git.",
          detail: Option.none(),
        },
      ],
      sourceControlProviders: [],
    }));
    const remoteDiscover = vi.fn(async (): Promise<SourceControlDiscoveryResult> => ({
      versionControlSystems: [],
      sourceControlProviders: [],
    }));

    onTestFinished(() => {
      projectContextHarness.reset();
      useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
      resetPrimaryEnvironmentDescriptorForTests();
    });

    resetSourceControlDiscoveryStateForTests();
    projectContextHarness.connections.set(primaryEnvId, {
      client: {
        server: {
          discoverSourceControl: primaryDiscover,
          getSourceControlSetup: vi.fn(async () => ({
            tools: [],
            githubAuth: { status: "idle", verificationUrl: null, userCode: null, message: null },
          })),
        },
      },
    });
    projectContextHarness.connections.set(remoteEnvId, {
      client: {
        server: {
          discoverSourceControl: remoteDiscover,
          getSourceControlSetup: vi.fn(async () => ({
            tools: [],
            githubAuth: { status: "idle", verificationUrl: null, userCode: null, message: null },
          })),
        },
      },
    });
    writePrimaryEnvironmentDescriptor({
      environmentId: primaryEnvId,
      label: "Primary Mac",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.0",
      capabilities: { repositoryIdentity: false },
    });
    useStore.setState({ activeEnvironmentId: remoteEnvId });

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    await expect.element(page.getByText("Installed", { exact: true })).toBeVisible();
    expect(primaryDiscover).toHaveBeenCalledTimes(1);
    expect(remoteDiscover).not.toHaveBeenCalled();
  });

  it("includes Diff layout in Restore defaults and resets diffRenderMode", async () => {
    const updateClientSettings = vi.fn(async (patch: object) => patch);
    window.nativeApi = {
      dialogs: {
        confirm: vi.fn(async () => true),
      },
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings,
        subscribeClientSettings: () => () => undefined,
      },
      server: {
        updateSettings: vi.fn(async (patch: object) => ({
          ...DEFAULT_SERVER_SETTINGS,
          ...patch,
        })),
      },
    } as unknown as LocalApi;

    function RestoreHarness() {
      const settings = useSettings();
      const { updateSettings } = useUpdateSettings();
      const { changedSettingLabels, restoreDefaults } = useSettingsRestore("settings.general");
      return (
        <div>
          <span data-testid="diff-mode">{settings.diffRenderMode}</span>
          <span data-testid="changed-labels">{changedSettingLabels.join(",")}</span>
          <button type="button" onClick={() => updateSettings({ diffRenderMode: "split" })}>
            Set split
          </button>
          <button type="button" onClick={restoreDefaults}>
            Reset all
          </button>
        </div>
      );
    }

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <RestoreHarness />
      </TestAppProviders>,
    );

    await page.getByRole("button", { name: "Set split" }).click();
    await expect.element(page.getByTestId("diff-mode")).toHaveTextContent("split");
    await expect.element(page.getByTestId("changed-labels")).toHaveTextContent("Diff layout");

    await page.getByRole("button", { name: "Reset all" }).click();
    await expect
      .element(page.getByTestId("diff-mode"))
      .toHaveTextContent(DEFAULT_CLIENT_SETTINGS.diffRenderMode);
    expect(updateClientSettings).toHaveBeenCalledWith(
      expect.objectContaining({ diffRenderMode: DEFAULT_CLIENT_SETTINGS.diffRenderMode }),
    );
  });

  it("renders Git details disclosure and fetch presets on Source Control, and the workflow sections on Commits and Worktrees", async () => {
    const updateSettings = vi.fn(async (patch: object) => ({
      ...DEFAULT_SERVER_SETTINGS,
      ...patch,
    }));
    setServerConfigSnapshot(createBaseServerConfig());
    setSourceControlDiscoveryStub(
      async () => ({
        versionControlSystems: [
          {
            kind: "git",
            label: "Git",
            executable: "git",
            implemented: true,
            status: "available",
            version: Option.some("git version 2.50.0"),
            installHint: "Install Git.",
            detail: Option.none(),
            gitDetails: {
              userName: "Will Dev",
              userEmail: "will@example.com",
              commitSigning: true,
              signingFormat: "ssh",
              signingKeyConfigured: true,
              resolvedBinaryPath: "/opt/homebrew/bin/git",
            },
          },
        ],
        sourceControlProviders: [],
      }),
      undefined,
      {},
    );
    (window.nativeApi as unknown as { server: Record<string, unknown> }).server.updateSettings =
      updateSettings;

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <SourceControlSettingsPanel />
      </TestAppProviders>,
    );

    // Source Control is Git on this computer: the workflow sections have their own tabs.
    await expect.element(page.getByRole("heading", { name: "Version control" })).toBeVisible();
    await expect
      .element(page.getByRole("heading", { name: "Commits and writing" }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("heading", { name: "Reviews and pull requests" }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("textbox", { name: "Worktrees directory" }))
      .not.toBeInTheDocument();

    // Git details start collapsed and expand on click to show identity, signing, and binary input.
    await expect.element(page.getByText("Will Dev <will@example.com>")).not.toBeVisible();
    await page.getByRole("button", { name: /Git details/ }).click();
    await expect.element(page.getByText("Will Dev <will@example.com>")).toBeVisible();
    await expect.element(page.getByText("SSH signing (key configured)")).toBeVisible();
    await expect.element(page.getByText("/opt/homebrew/bin/git")).toBeVisible();

    // Selecting Custom on Fetch interval reveals the custom seconds field.
    await page.getByRole("combobox", { name: "Fetch interval" }).click();
    await page.getByRole("option", { name: "Custom" }).click();
    await expect
      .element(page.getByLabelText("Automatic Git fetch interval in seconds"))
      .toBeVisible();

    // Toggling Prune deleted remote branches dispatches a server settings update.
    await page.getByRole("switch", { name: "Prune deleted remote branches" }).click();
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({ gitFetchPrune: false });
    });
    await mounted.unmount();

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <CommitsSettingsPanel />
      </TestAppProviders>,
    );
    await expect.element(page.getByRole("heading", { name: "Commits and writing" })).toBeVisible();
    await expect
      .element(page.getByRole("heading", { name: "Reviews and pull requests" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("heading", { name: "Text generation" }))
      .not.toBeInTheDocument();

    // Toggling Strip AI co-author trailers on merge dispatches a server settings update.
    await page.getByRole("switch", { name: "Strip AI co-author trailers on merge" }).click();
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({ removeAgentCreditsOnMerge: true });
    });
    await mounted.unmount();

    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <WorktreesSettingsPanel />
      </TestAppProviders>,
    );
    await expect
      .element(page.getByRole("heading", { name: "New worktrees", exact: true }))
      .toBeVisible();

    // Worktrees directory validates invalid paths inline and saves valid custom paths.
    const worktreesInput = page.getByRole("textbox", { name: "Worktrees directory" });
    await expect.element(worktreesInput).toBeVisible();
    await userEvent.fill(worktreesInput, "./relative-worktrees");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText(/must be an absolute path/i)).toBeVisible();
    expect(updateSettings).not.toHaveBeenCalledWith({
      worktreesDirectory: "./relative-worktrees",
    });

    await userEvent.fill(worktreesInput, "~/my-worktrees");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({ worktreesDirectory: "~/my-worktrees" });
    });
  });

  it("previews and confirms automatic worktree cleanup in Worktrees settings while gating on capability", async () => {
    const baseConfig = createBaseServerConfig();
    const envId = baseConfig.environment.environmentId;
    const previewWorktreeCleanup = vi.fn(async () => ({
      olderThanDays: 7,
      deleteBranch: true,
      scannedProjectCount: 1,
      skippedProjectCount: 0,
      keptUnusedCount: 1,
      candidates: [
        {
          projectId: ProjectId.make("project-demo"),
          projectTitle: "Demo Repo",
          projectWorkspaceRoot: "/Users/will/code/demo",
          path: "/Users/will/.threadlines/worktrees/demo/feat-shipped",
          refName: "feat/shipped",
          baseBranchName: "main",
          lastActivityAt: "2026-11-20T12:00:00.000Z",
          willDeleteBranch: true,
        },
        {
          projectId: ProjectId.make("project-demo"),
          projectTitle: "Demo Repo",
          projectWorkspaceRoot: "/Users/will/code/demo",
          path: "/Users/will/.threadlines/worktrees/demo/feat-skipped",
          refName: "feat/skipped",
          baseBranchName: "main",
          lastActivityAt: "2026-11-21T12:00:00.000Z",
          willDeleteBranch: false,
        },
      ],
    }));
    const runWorktreeCleanup = vi.fn(async () => ({
      removedCount: 1,
      deletedBranchCount: 1,
      skipped: [
        {
          projectTitle: "Demo Repo",
          path: "/Users/will/.threadlines/worktrees/demo/feat-skipped",
          reason: "Contains initialized submodules; remove manually if no longer needed.",
        },
      ],
      failed: [],
    }));
    let latestConfig: ServerConfig = {
      ...baseConfig,
      environment: {
        ...baseConfig.environment,
        capabilities: {
          ...baseConfig.environment.capabilities,
          customWorktreesDirectory: true,
          automaticWorktreeCleanup: true,
          worktreeStorage: true,
        },
      },
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        autoCleanupUnusedWorktreesDays: 0,
        autoCleanupUnusedWorktreesDeleteBranch: false,
      },
    };
    const updateSettingsSpy = vi.fn(async (patch: Partial<typeof DEFAULT_SERVER_SETTINGS>) => {
      latestConfig = {
        ...latestConfig,
        settings: { ...latestConfig.settings, ...patch },
      };
      setServerConfigSnapshot(latestConfig);
      return latestConfig.settings;
    });

    setServerConfigSnapshot(latestConfig);
    writePrimaryEnvironmentDescriptor(latestConfig.environment);
    setSourceControlDiscoveryStub(
      async () => ({
        versionControlSystems: [],
        sourceControlProviders: [],
      }),
      undefined,
      {},
    );
    __setEnvironmentApiOverrideForTests(envId, {
      settings: { update: updateSettingsSpy },
      vcs: { previewWorktreeCleanup, runWorktreeCleanup },
    } as unknown as EnvironmentApi);
    (window.nativeApi as unknown as { server: Record<string, unknown> }).server.updateSettings =
      updateSettingsSpy;

    try {
      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <WorktreesSettingsPanel />
        </TestAppProviders>,
      );

      // Zero background scans run on mount.
      expect(previewWorktreeCleanup).not.toHaveBeenCalled();

      const deleteBranchSwitch = page.getByRole("switch", {
        name: "Delete merged branches during cleanup",
      });
      await expect.element(deleteBranchSwitch).toBeVisible();
      await expect.element(deleteBranchSwitch).not.toBeDisabled();
      const storage = page.getByRole("combobox", { name: "Thread worktrees" });
      await expect.element(storage).toHaveTextContent("Manual");
      await storage.click();
      await page.getByRole("option", { name: "Automatic", exact: true }).click();
      await vi.waitFor(() => expect(latestConfig.settings.worktreeStorageMode).toBe("automatic"));
      await expect
        .element(page.getByRole("switch", { name: "Clear packages and build files" }))
        .not.toBeChecked();
      await deleteBranchSwitch.click();
      await vi.waitFor(() =>
        expect(updateSettingsSpy).toHaveBeenCalledWith({
          autoCleanupUnusedWorktreesDeleteBranch: true,
        }),
      );

      const previewButton = page.getByRole("button", { name: "Preview" });
      await previewButton.click();
      await vi.waitFor(() =>
        expect(previewWorktreeCleanup).toHaveBeenCalledWith({
          olderThanDays: 7,
          deleteBranch: true,
        }),
      );

      await expect
        .element(page.getByText(/Previewing unused worktrees with no commits/i))
        .toBeVisible();
      await expect.element(page.getByText("Demo Repo")).toBeVisible();

      const cleanUpButton = page.getByRole("button", { name: "Clean up 2 worktrees..." });
      await expect.element(cleanUpButton).toBeVisible();
      // The switch changes what cleanup may remove, so an earlier preview no longer holds.
      await page.getByRole("switch", { name: "Clear packages and build files" }).click();
      await expect.element(cleanUpButton).not.toBeInTheDocument();
      await previewButton.click();
      await expect.element(cleanUpButton).toBeVisible();
      await cleanUpButton.click();

      // Destructive confirmation dialog names count, project, and branch deletion.
      await expect
        .element(page.getByRole("heading", { name: "Clean up 2 worktrees?" }))
        .toBeVisible();
      await expect.element(page.getByText(/1 merged branch will also be deleted/i)).toBeVisible();

      const confirmButton = page.getByRole("button", { name: "Clean up", exact: true });
      await confirmButton.click();

      await vi.waitFor(() =>
        expect(runWorktreeCleanup).toHaveBeenCalledWith({
          olderThanDays: 7,
          deleteBranch: true,
          paths: [
            "/Users/will/.threadlines/worktrees/demo/feat-shipped",
            "/Users/will/.threadlines/worktrees/demo/feat-skipped",
          ],
        }),
      );

      await expect
        .element(page.getByText("Removed 1 worktree and deleted 1 merged branch."))
        .toBeVisible();
      await expect
        .element(
          page.getByText(
            "Skipped feat-skipped: Contains initialized submodules; remove manually if no longer needed.",
          ),
        )
        .toBeVisible();
    } finally {
      __resetEnvironmentApiOverridesForTests();
      resetPrimaryEnvironmentDescriptorForTests();
    }
  });

  it("hides the Source Control scope picker when the server lacks sourceControlProjectOverrides", async () => {
    const baseConfig = createBaseServerConfig();
    const environmentId = baseConfig.environment.environmentId;
    useStore.getState().syncServerShellSnapshot(
      {
        snapshotSequence: 1,
        projects: [
          {
            id: ProjectId.make("project-legacy"),
            kind: "workspace",
            title: "legacy-repo",
            workspaceRoot: "/repo/legacy-repo",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-23T00:00:00.000Z",
            updatedAt: "2026-10-23T00:00:00.000Z",
          },
        ],
        threads: [],
        updatedAt: "2026-10-23T00:00:00.000Z",
      },
      environmentId,
    );
    writePrimaryEnvironmentDescriptor({
      ...baseConfig.environment,
      capabilities: {
        ...baseConfig.environment.capabilities,
        sourceControlProjectOverrides: false,
      },
    });
    setServerConfigSnapshot({
      ...baseConfig,
      environment: {
        ...baseConfig.environment,
        capabilities: {
          ...baseConfig.environment.capabilities,
          sourceControlProjectOverrides: false,
        },
      },
    });
    setSourceControlDiscoveryStub(
      async () => ({ versionControlSystems: [], sourceControlProviders: [] }),
      undefined,
      {},
    );
    try {
      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <CommitsSettingsPanel />
        </TestAppProviders>,
      );
      await expect
        .element(page.getByRole("heading", { name: "Commits and writing" }))
        .toBeVisible();
      await expect
        .element(page.getByTestId("source-control-scope-trigger"))
        .not.toBeInTheDocument();
    } finally {
      useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
    }
  });

  it("supports per-project Source Control overrides with scope picker, badges, individual reset, and Reset all", async () => {
    const baseConfig = createBaseServerConfig();
    const environmentId = baseConfig.environment.environmentId;
    const projectApi = ProjectId.make("project-api");
    const projectWeb = ProjectId.make("project-web");
    const projectGeneral = ProjectId.make("project-general");
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");

    useStore.getState().syncServerShellSnapshot(
      {
        snapshotSequence: 1,
        projects: [
          {
            id: projectApi,
            kind: "workspace",
            title: "api-service",
            workspaceRoot: "/repo/api-service",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-23T00:00:00.000Z",
            updatedAt: "2026-10-23T00:00:00.000Z",
          },
          {
            id: projectWeb,
            kind: "workspace",
            title: "web-app",
            workspaceRoot: "/repo/web-app",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-24T00:00:00.000Z",
            updatedAt: "2026-10-24T00:00:00.000Z",
          },
          {
            id: projectGeneral,
            kind: "general-chat",
            title: "General Chats",
            workspaceRoot: "/repo/general",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-25T00:00:00.000Z",
            updatedAt: "2026-10-25T00:00:00.000Z",
          },
        ],
        threads: [],
        updatedAt: "2026-10-25T00:00:00.000Z",
      },
      environmentId,
    );

    const updateSettings = vi.fn(async (patch: object) => ({
      ...DEFAULT_SERVER_SETTINGS,
      ...patch,
    }));

    try {
      writePrimaryEnvironmentDescriptor({
        ...baseConfig.environment,
        capabilities: {
          ...baseConfig.environment.capabilities,
          sourceControlProjectOverrides: true,
        },
      });
      setServerConfigSnapshot({
        ...baseConfig,
        environment: {
          ...baseConfig.environment,
          capabilities: {
            ...baseConfig.environment.capabilities,
            sourceControlProjectOverrides: true,
          },
        },
        providers: [
          {
            instanceId: claudeInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-10-25T00:00:00.000Z",
            models: [
              {
                slug: "claude-haiku-4-5",
                name: "Claude Haiku 4.5",
                isCustom: false,
                capabilities: {},
              },
            ],
            slashCommands: [],
            skills: [],
          },
        ],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sourceControlBranchPrefix: "will/",
          sourceControlWriterModelSelection: {
            instanceId: claudeInstanceId,
            model: "claude-haiku-4-5",
          },
          sourceControlProjectOverrides: {
            [projectWeb]: {
              defaultCommitAction: "commit",
            },
          },
        },
      });
      setSourceControlDiscoveryStub(
        async () => ({ versionControlSystems: [], sourceControlProviders: [] }),
        undefined,
        {},
      );
      (window.nativeApi as unknown as { server: Record<string, unknown> }).server.updateSettings =
        updateSettings;

      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <CommitsSettingsPanel />
        </TestAppProviders>,
      );

      const scopeTrigger = page.getByTestId("source-control-scope-trigger");
      await expect.element(scopeTrigger).toHaveTextContent("This computer");
      await expect
        .element(page.getByText("Defaults for all projects on this computer."))
        .toBeVisible();

      // Open the scope menu: workspace projects appear (excluding General Chats) with override counts.
      await scopeTrigger.click();
      await expect
        .element(page.getByTestId(`source-control-scope-project-${projectApi}`))
        .toBeVisible();
      await expect
        .element(page.getByTestId(`source-control-scope-project-${projectWeb}`))
        .toHaveTextContent("web-app1");
      await expect
        .element(page.getByTestId(`source-control-scope-project-${projectGeneral}`))
        .not.toBeInTheDocument();
      // api-service sorts first even though web-app was active more recently.
      expect(document.querySelector('[data-testid^="source-control-scope-project-"]')).toBe(
        page.getByTestId(`source-control-scope-project-${projectApi}`).element(),
      );

      // Select api-service: every section of this tab stays, now for the project.
      await page.getByTestId(`source-control-scope-project-${projectApi}`).click();
      await expect.element(scopeTrigger).toHaveTextContent("api-service");
      await expect
        .element(page.getByText("Inheriting all settings from this computer."))
        .toBeVisible();
      await expect
        .element(page.getByRole("heading", { name: "Commits and writing" }))
        .toBeVisible();
      await expect
        .element(page.getByRole("heading", { name: "Reviews and pull requests" }))
        .toBeVisible();

      // Clear branch prefix explicitly to "" (overriding computer's "will/").
      const prefixInput = page.getByRole("textbox", { name: "Branch prefix" });
      await expect.element(prefixInput).toHaveValue("will/");
      await userEvent.clear(prefixInput);
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => {
        expect(updateSettings).toHaveBeenCalledWith({
          sourceControlProjectOverrides: {
            [projectApi]: { branchPrefix: "" },
          },
        });
      });
      await expect.element(page.getByText("1 override on this page.")).toBeVisible();
      await expect.element(page.getByText("This project", { exact: true })).toBeVisible();

      // Turn dedicated writer model OFF for this project (explicit `null`, overriding computer's Haiku).
      const writerSwitch = page.getByRole("switch", {
        name: "Use a dedicated source control writer model",
      });
      await expect.element(writerSwitch).toBeChecked();
      await writerSwitch.click();
      await vi.waitFor(() => {
        expect(updateSettings).toHaveBeenCalledWith({
          sourceControlProjectOverrides: {
            [projectApi]: { writerModelSelection: null },
          },
        });
      });
      await expect.element(page.getByText("2 overrides on this page.")).toBeVisible();

      // Reset branch prefix back to computer default individually.
      await page.getByRole("button", { name: "Reset branch prefix to computer default" }).click();
      await vi.waitFor(() => {
        expect(updateSettings).toHaveBeenCalledWith({
          sourceControlProjectOverrides: {
            [projectApi]: { clear: ["branchPrefix"] },
          },
        });
      });
      await expect.element(page.getByText("1 override on this page.")).toBeVisible();
      await expect.element(prefixInput).toHaveValue("will/");

      // Reset all clears only the keys this page holds for the project.
      await page.getByRole("button", { name: "Reset all" }).click();
      await vi.waitFor(() => {
        expect(updateSettings).toHaveBeenCalledWith({
          sourceControlProjectOverrides: {
            [projectApi]: { clear: ["writerModelSelection"] },
          },
        });
      });
      await expect
        .element(page.getByText("Inheriting all settings from this computer."))
        .toBeVisible();
      await expect.element(writerSwitch).toBeChecked();
      await expect.element(page.getByRole("button", { name: "Reset all" })).not.toBeInTheDocument();
    } finally {
      useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
    }
  });

  it("opens directly in project scope for query-only ?project= links, waits for late-arriving projects, and disambiguates duplicate project names", async () => {
    const baseConfig = createBaseServerConfig();
    const environmentId = baseConfig.environment.environmentId;
    const workApp = ProjectId.make("project-app-work");
    const personalApp = ProjectId.make("project-app-personal");

    try {
      writePrimaryEnvironmentDescriptor({
        ...baseConfig.environment,
        capabilities: {
          ...baseConfig.environment.capabilities,
          sourceControlProjectOverrides: true,
        },
      });
      setServerConfigSnapshot({
        ...baseConfig,
        environment: {
          ...baseConfig.environment,
          capabilities: {
            ...baseConfig.environment.capabilities,
            sourceControlProjectOverrides: true,
          },
        },
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sourceControlBranchPrefix: "default/",
          sourceControlProjectOverrides: {
            [workApp]: { branchPrefix: "work/" },
          },
        },
      });
      setSourceControlDiscoveryStub(
        async () => ({ versionControlSystems: [], sourceControlProviders: [] }),
        undefined,
        {},
      );

      // Start BEFORE projects have loaded (`bootstrapComplete: false`) with a query-only ?project= link
      // plus a #place= hash. Computer-scope rows must not render while waiting for the project snapshot.
      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <CommitsSettingsPanel />
        </TestAppProviders>,
        "/?project=/Users/will/work/app#place=sourceControl.branchPrefix&n=1",
      );

      await expect.element(page.getByText("Loading project settings...")).toBeVisible();
      await expect
        .element(page.getByRole("heading", { name: "Commits and writing" }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("textbox", { name: "Branch prefix" }))
        .not.toBeInTheDocument();

      // Deliver the workspace snapshot with two same-named checkouts.
      useStore.getState().syncServerShellSnapshot(
        {
          snapshotSequence: 1,
          projects: [
            {
              id: workApp,
              kind: "workspace",
              title: "app",
              workspaceRoot: "/Users/will/work/app",
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-10-23T00:00:00.000Z",
              updatedAt: "2026-10-24T00:00:00.000Z",
            },
            {
              id: personalApp,
              kind: "workspace",
              title: "app",
              workspaceRoot: "/Users/will/personal/app",
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-10-23T00:00:00.000Z",
              updatedAt: "2026-10-23T00:00:00.000Z",
            },
          ],
          threads: [],
          updatedAt: "2026-10-24T00:00:00.000Z",
        },
        environmentId,
      );

      // The requested project loads directly into project scope with its disambiguated path.
      const scopeTrigger = page.getByTestId("source-control-scope-trigger");
      await expect.element(scopeTrigger.getByText("app", { exact: true })).toBeVisible();
      await expect.element(scopeTrigger.getByText("~/work/app", { exact: true })).toBeVisible();
      await expect
        .element(page.getByRole("textbox", { name: "Branch prefix" }))
        .toHaveValue("work/");
      await expect.element(page.getByText("1 override on this page.")).toBeVisible();

      // Opening the scope menu shows distinct checkout paths for both same-named clones.
      await scopeTrigger.click();
      await expect
        .element(
          page
            .getByTestId(`source-control-scope-project-${workApp}`)
            .getByText("~/work/app", { exact: true }),
        )
        .toBeVisible();
      await expect
        .element(
          page
            .getByTestId(`source-control-scope-project-${personalApp}`)
            .getByText("~/personal/app", { exact: true }),
        )
        .toBeVisible();

      // Manually switching back to This computer sticks even while ?project= stays in the URL.
      await page.getByTestId("source-control-scope-computer").click();
      await expect.element(scopeTrigger).toHaveTextContent("This computer");
      await expect
        .element(page.getByRole("textbox", { name: "Branch prefix" }))
        .toHaveValue("default/");
    } finally {
      useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
    }
  });

  it("manages Source Control settings across two connected computers with isolated Reset all, remote controls, and cross-computer deep links", async () => {
    const baseConfig = createBaseServerConfig();
    const macEnvId = baseConfig.environment.environmentId;
    const winEnvId = EnvironmentId.make("environment-windows-pc");
    const sharedProjectId = ProjectId.make("project-shared");
    const originalDesktopBridge = window.desktopBridge;

    const macDescriptor = {
      ...baseConfig.environment,
      label: "Primary Mac",
      platform: { os: "darwin" as const, arch: "arm64" as const },
      capabilities: {
        ...baseConfig.environment.capabilities,
        sourceControlHostAuth: true,
        sourceControlProjectOverrides: true,
        customWorktreesDirectory: true,
      },
    };
    const winDescriptor = {
      environmentId: winEnvId,
      label: "Windows PC",
      platform: { os: "windows" as const, arch: "x64" as const },
      serverVersion: "0.0.0-test",
      capabilities: {
        repositoryIdentity: true,
        sourceControlHostAuth: true,
        sourceControlProjectOverrides: true,
        customWorktreesDirectory: true,
      },
    };
    const winConfig: ServerConfig = {
      ...baseConfig,
      environment: winDescriptor,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        sourceControlDefaultCommitAction: "commit",
        sourceControlBranchPrefix: "win/",
        worktreesDirectory: "C:\\worktrees",
        sourceControlProjectOverrides: {
          [sharedProjectId]: { branchPrefix: "win-proj/" },
        },
      },
    };

    const updatePrimary = vi.fn(async (patch: object) => ({
      ...DEFAULT_SERVER_SETTINGS,
      ...patch,
    }));
    const updateWindows = vi.fn(async (patch: Partial<typeof DEFAULT_SERVER_SETTINGS>) => {
      const current = (
        savedComputersHarness.runtimeById[winEnvId] as { serverConfig: ServerConfig }
      ).serverConfig.settings;
      return {
        ...current,
        ...patch,
        // Its one override is the branch prefix, so a reset of the project leaves none.
        ...(patch.sourceControlProjectOverrides?.[sharedProjectId] === null ||
        (patch.sourceControlProjectOverrides?.[sharedProjectId] as { clear?: unknown } | undefined)
          ?.clear !== undefined
          ? { sourceControlProjectOverrides: {} }
          : {}),
      };
    });
    const discoverWindows = vi.fn(async () => ({
      versionControlSystems: [
        {
          kind: "git" as const,
          label: "Git",
          executable: "git",
          implemented: true,
          status: "available" as const,
          version: Option.some("git version 2.49.0.windows.1"),
          installHint: "Install Git.",
          detail: Option.none(),
          gitDetails: {
            userName: "Win Dev",
            userEmail: "win@example.com",
            commitSigning: false,
            signingFormat: null,
            signingKeyConfigured: false,
            resolvedBinaryPath: "C:\\Program Files\\Git\\cmd\\git.exe",
          },
        },
      ],
      sourceControlProviders: [],
    }));

    try {
      window.desktopBridge = {
        getLocalEnvironmentBootstrap: () => ({
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        }),
      } as unknown as DesktopBridge;
      writePrimaryEnvironmentDescriptor(macDescriptor);
      setServerConfigSnapshot({
        ...baseConfig,
        environment: macDescriptor,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sourceControlDefaultCommitAction: "commit_push",
          sourceControlBranchPrefix: "mac/",
          sourceControlProjectOverrides: {
            [sharedProjectId]: { branchPrefix: "mac-proj/" },
          },
        },
      });
      savedComputersHarness.setRegistry(winEnvId, {
        environmentId: winEnvId,
        label: "Windows PC",
      });
      savedComputersHarness.patchRuntime(winEnvId, {
        connectionState: "connected",
        authState: "authenticated",
        descriptor: winDescriptor,
        serverConfig: winConfig,
        serverConfigStale: false,
        serverConfigStreamVersion: 1,
      });
      __setEnvironmentApiOverrideForTests(winEnvId, {
        settings: { update: updateWindows },
      } as unknown as EnvironmentApi);
      projectContextHarness.connections.set(winEnvId, {
        environmentId: winEnvId,
        client: {
          server: {
            discoverSourceControl: discoverWindows,
            getSourceControlSetup: vi.fn(async () => ({
              tools: [],
              githubAuth: {
                status: "idle" as const,
                verificationUrl: null,
                userCode: null,
                message: null,
              },
            })),
          },
        },
      });

      useStore.getState().syncServerShellSnapshot(
        {
          snapshotSequence: 1,
          projects: [
            {
              id: sharedProjectId,
              kind: "workspace",
              title: "shared-repo",
              workspaceRoot: "/Users/will/shared-repo",
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-10-23T00:00:00.000Z",
              updatedAt: "2026-10-24T00:00:00.000Z",
            },
          ],
          threads: [],
          updatedAt: "2026-10-24T00:00:00.000Z",
        },
        macEnvId,
      );
      useStore.getState().syncServerShellSnapshot(
        {
          snapshotSequence: 1,
          projects: [
            {
              id: sharedProjectId,
              kind: "workspace",
              title: "shared-repo",
              workspaceRoot: "C:/code/shared-repo",
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-10-23T00:00:00.000Z",
              updatedAt: "2026-10-24T00:00:00.000Z",
            },
          ],
          threads: [],
          updatedAt: "2026-10-24T00:00:00.000Z",
        },
        winEnvId,
      );
      setSourceControlDiscoveryStub(
        async () => ({ versionControlSystems: [], sourceControlProviders: [] }),
        undefined,
        {},
      );
      (window.nativeApi as unknown as { server: Record<string, unknown> }).server.updateSettings =
        updatePrimary;

      // Open Commits & pull requests via a cross-computer deep link targeting Windows PC's shared-repo.
      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <CommitsSettingsPanel />
        </TestAppProviders>,
        `/?environment=${winEnvId}&project=C%3A%2Fcode%2Fshared-repo#place=sourceControl.branchPrefix&n=1`,
      );

      const scopeTrigger = page.getByTestId("source-control-scope-trigger");
      await expect.element(scopeTrigger.getByText("shared-repo", { exact: true })).toBeVisible();
      await expect.element(scopeTrigger.getByText("Windows PC", { exact: true })).toBeVisible();
      await expect
        .element(page.getByRole("textbox", { name: "Branch prefix" }))
        .toHaveValue("win-proj/");
      await expect.element(page.getByText("1 override on this page.")).toBeVisible();

      // Clicking Reset all on Windows PC clears Windows PC's override without touching Primary Mac's.
      await page.getByRole("button", { name: "Reset all" }).click();
      await vi.waitFor(() => {
        expect(updateWindows).toHaveBeenCalledWith({
          sourceControlProjectOverrides: { [sharedProjectId]: { clear: ["branchPrefix"] } },
        });
      });
      expect(updatePrimary).not.toHaveBeenCalled();
      await expect
        .element(page.getByRole("textbox", { name: "Branch prefix" }))
        .toHaveValue("win/");

      // Switch to Windows PC computer defaults.
      await scopeTrigger.click();
      await page.getByTestId(`source-control-scope-machine-${winEnvId}`).click();
      await expect.element(scopeTrigger.getByText("Windows PC", { exact: true })).toBeVisible();
      await expect
        .element(page.getByText("Defaults for all projects on Windows PC."))
        .toBeVisible();
      await mounted.unmount();

      // The other Code tabs open on Windows PC too: its Git shows, the local Panel toggle doesn't.
      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <SourceControlSettingsPanel />
        </TestAppProviders>,
      );
      await expect.element(scopeTrigger.getByText("Windows PC", { exact: true })).toBeVisible();
      await expect.element(page.getByText("Git and sign-ins on Windows PC.")).toBeVisible();
      await expect.element(page.getByText("git version 2.49.0.windows.1")).toBeVisible();
      await expect
        .element(page.getByRole("switch", { name: "Open source control panel by default" }))
        .not.toBeInTheDocument();
      await mounted.unmount();

      // Its worktrees directory, with no local Browse.
      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <WorktreesSettingsPanel />
        </TestAppProviders>,
      );
      await expect
        .element(page.getByRole("textbox", { name: "Worktrees directory" }))
        .toHaveValue("C:\\worktrees");
      await expect.element(page.getByRole("button", { name: "Browse" })).not.toBeInTheDocument();

      // Switch to Primary Mac computer defaults: local Browse returns, and the Panel toggle.
      await scopeTrigger.click();
      await page.getByTestId("source-control-scope-computer").click();
      await expect.element(page.getByRole("button", { name: "Browse" })).toBeVisible();
      await mounted.unmount();
      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <SourceControlSettingsPanel />
        </TestAppProviders>,
      );
      await expect
        .element(page.getByRole("switch", { name: "Open source control panel by default" }))
        .toBeVisible();
      await mounted.unmount();

      // Mac defaults, and Primary Mac's override on the same projectId survived Windows PC's Reset all.
      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <CommitsSettingsPanel />
        </TestAppProviders>,
      );
      await expect
        .element(page.getByRole("textbox", { name: "Branch prefix" }))
        .toHaveValue("mac/");
      await scopeTrigger.click();
      await page.getByTestId(`source-control-scope-project-${macEnvId}-${sharedProjectId}`).click();
      await expect
        .element(page.getByRole("textbox", { name: "Branch prefix" }))
        .toHaveValue("mac-proj/");
    } finally {
      if (originalDesktopBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = originalDesktopBridge;
      }
      projectContextHarness.reset();
      useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
    }
  });

  it("blocks edits on offline or reconnecting stale linked computers and preserves hosted phone capabilities", async () => {
    const baseConfig = createBaseServerConfig();
    const linuxEnvId = EnvironmentId.make("environment-linux-box");
    const linuxProjectId = ProjectId.make("project-linux");
    const linuxDescriptor = {
      environmentId: linuxEnvId,
      label: "Linux Box",
      platform: { os: "linux" as const, arch: "x64" as const },
      serverVersion: "0.0.0-test",
      capabilities: {
        repositoryIdentity: true,
        sourceControlHostAuth: true,
        sourceControlProjectOverrides: true,
        customWorktreesDirectory: true,
      },
    };
    const linuxConfig: ServerConfig = {
      ...baseConfig,
      environment: linuxDescriptor,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        sourceControlBranchPrefix: "linux/",
      },
    };
    const discoverLinux = vi.fn(async () => ({
      versionControlSystems: [],
      sourceControlProviders: [],
    }));

    try {
      // Simulate hosted-static phone mode: no primary descriptor, only a paired saved computer.
      resetPrimaryEnvironmentDescriptorForTests();
      useStore.setState({ environmentStateById: {}, activeEnvironmentId: linuxEnvId });
      useStore.getState().syncServerShellSnapshot(
        {
          snapshotSequence: 1,
          projects: [
            {
              id: linuxProjectId,
              kind: "workspace",
              title: "backend",
              workspaceRoot: "/srv/backend",
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-10-23T00:00:00.000Z",
              updatedAt: "2026-10-24T00:00:00.000Z",
            },
          ],
          threads: [],
          updatedAt: "2026-10-24T00:00:00.000Z",
        },
        linuxEnvId,
      );
      savedComputersHarness.setRegistry(linuxEnvId, {
        environmentId: linuxEnvId,
        label: "Linux Box",
      });
      savedComputersHarness.patchRuntime(linuxEnvId, {
        connectionState: "disconnected",
        authState: "authenticated",
        descriptor: linuxDescriptor,
        serverConfig: linuxConfig,
        serverConfigStale: true,
        serverConfigStreamVersion: 1,
      });
      projectContextHarness.connections.set(linuxEnvId, {
        environmentId: linuxEnvId,
        client: {
          server: {
            discoverSourceControl: discoverLinux,
            getSourceControlSetup: vi.fn(async () => ({
              tools: [],
              githubAuth: {
                status: "idle" as const,
                verificationUrl: null,
                userCode: null,
                message: null,
              },
            })),
          },
        },
      });

      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <CommitsSettingsPanel surface="phone" />
        </TestAppProviders>,
      );

      // Disconnected: shows offline notice with Open in Fleet, hides editable settings, does not scan.
      await expect
        .element(page.getByRole("heading", { name: "Linux Box is not connected" }))
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Open in Fleet" })).toBeVisible();
      await expect
        .element(page.getByRole("textbox", { name: "Branch prefix" }))
        .not.toBeInTheDocument();
      expect(discoverLinux).not.toHaveBeenCalled();

      // Reconnected socket before fresh config snapshot arrives (`serverConfigStale: true`): still gated.
      __setEnvironmentApiOverrideForTests(linuxEnvId, {
        settings: { update: vi.fn(async () => linuxConfig.settings) },
      } as unknown as EnvironmentApi);
      savedComputersHarness.patchRuntime(linuxEnvId, {
        connectionState: "connected",
        serverConfigStale: true,
      });
      await expect
        .element(page.getByRole("heading", { name: "Syncing settings from Linux Box..." }))
        .toBeVisible();
      await expect
        .element(page.getByRole("textbox", { name: "Branch prefix" }))
        .not.toBeInTheDocument();

      // Fresh snapshot arrives (`serverConfigStale: false`): live settings AND saved-computer capabilities appear.
      savedComputersHarness.patchRuntime(linuxEnvId, {
        connectionState: "connected",
        serverConfig: {
          ...linuxConfig,
          settings: {
            ...linuxConfig.settings,
            sourceControlBranchPrefix: "fresh-linux/",
          },
        },
        serverConfigStale: false,
        serverConfigStreamVersion: 2,
      });
      await expect
        .element(page.getByRole("textbox", { name: "Branch prefix" }))
        .toHaveValue("fresh-linux/");
      await expect.element(page.getByTestId("source-control-scope-trigger")).toBeVisible();
      await mounted.unmount();

      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <WorktreesSettingsPanel surface="phone" />
        </TestAppProviders>,
      );
      await expect
        .element(page.getByRole("textbox", { name: "Worktrees directory" }))
        .toBeVisible();
    } finally {
      Reflect.deleteProperty(window, "desktopBridge");
      __resetEnvironmentApiOverridesForTests();
      resetWsConnectionStateForTests();
      savedComputersHarness.reset();
      projectContextHarness.reset();
      useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
    }
  });

  it("writes the Agent Git grid's cells for a project and for this computer, and shows the menu rows on a narrow screen", async () => {
    const baseConfig = createBaseServerConfig();
    const environmentId = baseConfig.environment.environmentId;
    const projectId = ProjectId.make("project-grid");
    const environment = {
      ...baseConfig.environment,
      capabilities: {
        ...baseConfig.environment.capabilities,
        sourceControlProjectOverrides: true,
        sourceControlAgentGitRules: true,
      },
    };
    const updateSettings = vi.fn(async (patch: object) => ({
      ...DEFAULT_SERVER_SETTINGS,
      ...patch,
    }));
    try {
      writePrimaryEnvironmentDescriptor(environment);
      setServerConfigSnapshot({ ...baseConfig, environment });
      setSourceControlDiscoveryStub(
        async () => ({ versionControlSystems: [], sourceControlProviders: [] }),
        undefined,
        {},
      );
      (window.nativeApi as unknown as { server: Record<string, unknown> }).server.updateSettings =
        updateSettings;
      useStore.getState().syncServerShellSnapshot(
        {
          snapshotSequence: 1,
          projects: [
            {
              id: projectId,
              kind: "workspace",
              title: "grid-repo",
              workspaceRoot: "/repo/grid-repo",
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-10-23T00:00:00.000Z",
              updatedAt: "2026-10-23T00:00:00.000Z",
            },
          ],
          threads: [],
          updatedAt: "2026-10-23T00:00:00.000Z",
        },
        environmentId,
      );

      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <CommitsSettingsPanel />
        </TestAppProviders>,
      );
      await waitForProductionStyles();
      const grid = page.getByTestId("agent-git-rules-grid");
      const scheduledPushes = grid.getByRole("checkbox", {
        name: "Agent pushes in Scheduled tasks",
        exact: true,
      });

      // In a project: the click is the project's own rule, marked as such.
      await page.getByTestId("source-control-scope-trigger").click();
      await page.getByTestId(`source-control-scope-project-${projectId}`).click();
      await expect
        .element(page.getByTestId("source-control-scope-trigger"))
        .toHaveTextContent("grid-repo");
      await expect.element(scheduledPushes).toBeChecked();
      await expect.element(grid.getByText("This project", { exact: true })).not.toBeInTheDocument();
      await scheduledPushes.click();
      await vi.waitFor(() =>
        expect(updateSettings).toHaveBeenLastCalledWith({
          sourceControlProjectOverrides: {
            [projectId]: { agentGitBlockPushIn: ["scheduledTasks"] },
          },
        }),
      );
      await expect.element(scheduledPushes).not.toBeChecked();
      await expect.element(grid.getByText("This project", { exact: true })).toBeVisible();

      // For this computer: the same click blocks pushes in scheduled tasks everywhere.
      await page.getByTestId("source-control-scope-trigger").click();
      await page.getByTestId("source-control-scope-computer").click();
      await expect.element(scheduledPushes).toBeChecked();
      await scheduledPushes.click();
      await vi.waitFor(() =>
        expect(updateSettings).toHaveBeenLastCalledWith({
          agentGitBlockPushIn: ["scheduledTasks"],
        }),
      );
      await expect.element(scheduledPushes).not.toBeChecked();

      // Below sm the grid gives way to a menu row per action.
      await page.viewport(390, 844);
      await expect.element(grid).not.toBeVisible();
      await expect.element(page.getByRole("button", { name: /^Agent pushes rule:/ })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: /^Agent pushes rule:/ }))
        .toHaveTextContent("Blocked in scheduled tasks");
    } finally {
      await page.viewport(1_600, 1_300);
      useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
    }
  });

  it("clears with Reset all only this page's overrides the project has", async () => {
    const baseConfig = createBaseServerConfig();
    const environmentId = baseConfig.environment.environmentId;
    const projectId = ProjectId.make("project-reset");
    const environment = {
      ...baseConfig.environment,
      capabilities: {
        ...baseConfig.environment.capabilities,
        sourceControlProjectOverrides: true,
        customWorktreesDirectory: true,
      },
    };
    const updateSettings = vi.fn(async (patch: object) => ({
      ...DEFAULT_SERVER_SETTINGS,
      ...patch,
    }));
    try {
      writePrimaryEnvironmentDescriptor(environment);
      setServerConfigSnapshot({
        ...baseConfig,
        environment,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sourceControlProjectOverrides: {
            [projectId]: {
              autoNameWorktreeBranches: false,
              worktreeSubmodules: "none",
              branchPrefix: "",
              writerModelSelection: null,
            },
          },
        },
      });
      setSourceControlDiscoveryStub(
        async () => ({ versionControlSystems: [], sourceControlProviders: [] }),
        undefined,
        {},
      );
      (window.nativeApi as unknown as { server: Record<string, unknown> }).server.updateSettings =
        updateSettings;
      useStore.getState().syncServerShellSnapshot(
        {
          snapshotSequence: 1,
          projects: [
            {
              id: projectId,
              kind: "workspace",
              title: "reset-repo",
              workspaceRoot: "/repo/reset-repo",
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-10-23T00:00:00.000Z",
              updatedAt: "2026-10-23T00:00:00.000Z",
            },
          ],
          threads: [],
          updatedAt: "2026-10-23T00:00:00.000Z",
        },
        environmentId,
      );

      // Worktrees: its two overrides of three keys, and nothing of Commits'.
      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <WorktreesSettingsPanel />
        </TestAppProviders>,
        "/?project=%2Frepo%2Freset-repo",
      );
      await expect.element(page.getByText("2 overrides on this page.")).toBeVisible();
      await page.getByRole("button", { name: "Reset all" }).click();
      await vi.waitFor(() =>
        expect(updateSettings).toHaveBeenLastCalledWith({
          sourceControlProjectOverrides: {
            [projectId]: { clear: ["autoNameWorktreeBranches", "worktreeSubmodules"] },
          },
        }),
      );
      await expect.element(page.getByText("No overrides on this page.")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Reset all" })).not.toBeInTheDocument();
      await mounted.unmount();

      // Commits: an explicit "" and null are overrides too, and no key the project lacks is sent.
      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <CommitsSettingsPanel />
        </TestAppProviders>,
      );
      await expect.element(page.getByText("2 overrides on this page.")).toBeVisible();
      await page.getByRole("button", { name: "Reset all" }).click();
      await vi.waitFor(() =>
        expect(updateSettings).toHaveBeenLastCalledWith({
          sourceControlProjectOverrides: {
            [projectId]: { clear: ["branchPrefix", "writerModelSelection"] },
          },
        }),
      );
      await expect
        .element(page.getByText("Inheriting all settings from this computer."))
        .toBeVisible();
    } finally {
      useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
    }
  });

  it("edits Agent Git rules for computer defaults, explicit empty project overrides, and hides on older linked servers", async () => {
    const baseConfig = createBaseServerConfig();
    const primaryEnvId = baseConfig.environment.environmentId;
    const primaryProjectId = ProjectId.make("project-agent-git-primary");
    const legacyEnvId = EnvironmentId.make("environment-legacy-linux");
    const legacyProjectId = ProjectId.make("project-agent-git-legacy");

    const primaryDescriptor = {
      ...baseConfig.environment,
      label: "Primary Mac",
      capabilities: {
        repositoryIdentity: true,
        sourceControlHostAuth: true,
        sourceControlProjectOverrides: true,
        sourceControlAgentGitRules: true,
      },
    };
    const legacyDescriptor = {
      environmentId: legacyEnvId,
      label: "Older Linux Box",
      platform: { os: "linux" as const, arch: "x64" as const },
      serverVersion: "0.13.0",
      capabilities: {
        repositoryIdentity: true,
        sourceControlHostAuth: true,
        sourceControlProjectOverrides: true,
        sourceControlAgentGitRules: false,
      },
    };

    let currentPrimarySettings = {
      ...DEFAULT_SERVER_SETTINGS,
      agentGitBlockPushIn: ["scheduledTasks"] as Array<
        "chats" | "childThreads" | "goals" | "scheduledTasks"
      >,
      agentGitBlockAiTrailers: true,
    };
    const updatePrimarySettings = vi.fn(async (patch: Record<string, unknown>) => {
      const nextOverrides: Record<string, Record<string, unknown>> = {
        ...(currentPrimarySettings.sourceControlProjectOverrides as Record<
          string,
          Record<string, unknown>
        >),
      };
      if (
        patch.sourceControlProjectOverrides &&
        typeof patch.sourceControlProjectOverrides === "object"
      ) {
        for (const [pid, overridePatch] of Object.entries(
          patch.sourceControlProjectOverrides as Record<string, unknown>,
        )) {
          if (overridePatch === null) {
            delete nextOverrides[pid];
          } else if (overridePatch && typeof overridePatch === "object") {
            const record = overridePatch as Record<string, unknown>;
            const prev: Record<string, unknown> = { ...nextOverrides[pid] };
            if (Array.isArray(record.clear)) {
              for (const key of record.clear) {
                if (typeof key === "string") delete prev[key];
              }
            }
            for (const [k, v] of Object.entries(record)) {
              if (k !== "clear") prev[k] = v;
            }
            if (Object.keys(prev).length === 0) {
              delete nextOverrides[pid];
            } else {
              nextOverrides[pid] = prev;
            }
          }
        }
      }
      currentPrimarySettings = {
        ...currentPrimarySettings,
        ...patch,
        sourceControlProjectOverrides: nextOverrides,
      } as typeof currentPrimarySettings;
      setServerConfigSnapshot({
        ...baseConfig,
        environment: primaryDescriptor,
        settings: currentPrimarySettings,
      });
      return currentPrimarySettings;
    });

    const legacyConfig: ServerConfig = {
      ...baseConfig,
      environment: legacyDescriptor,
      settings: { ...DEFAULT_SERVER_SETTINGS },
    };

    try {
      window.desktopBridge = {
        getLocalEnvironmentBootstrap: () => ({
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        }),
      } as unknown as DesktopBridge;
      writePrimaryEnvironmentDescriptor(primaryDescriptor);
      setServerConfigSnapshot({
        ...baseConfig,
        environment: primaryDescriptor,
        settings: currentPrimarySettings,
      });
      setSourceControlDiscoveryStub(
        async () => ({ versionControlSystems: [], sourceControlProviders: [] }),
        undefined,
        {},
      );
      (window.nativeApi as unknown as { server: Record<string, unknown> }).server.updateSettings =
        updatePrimarySettings;
      useStore.setState({ environmentStateById: {}, activeEnvironmentId: primaryEnvId });
      useStore.getState().syncServerShellSnapshot(
        {
          snapshotSequence: 1,
          projects: [
            {
              id: primaryProjectId,
              kind: "workspace",
              title: "app-repo",
              workspaceRoot: "/repo/app-repo",
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-10-23T00:00:00.000Z",
              updatedAt: "2026-10-24T00:00:00.000Z",
            },
          ],
          threads: [],
          updatedAt: "2026-10-24T00:00:00.000Z",
        },
        primaryEnvId,
      );
      useStore.getState().syncServerShellSnapshot(
        {
          snapshotSequence: 1,
          projects: [
            {
              id: legacyProjectId,
              kind: "workspace",
              title: "legacy-repo",
              workspaceRoot: "/srv/legacy-repo",
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-10-23T00:00:00.000Z",
              updatedAt: "2026-10-24T00:00:00.000Z",
            },
          ],
          threads: [],
          updatedAt: "2026-10-24T00:00:00.000Z",
        },
        legacyEnvId,
      );
      savedComputersHarness.setRegistry(legacyEnvId, {
        environmentId: legacyEnvId,
        label: "Older Linux Box",
      });
      savedComputersHarness.patchRuntime(legacyEnvId, {
        connectionState: "connected",
        authState: "authenticated",
        descriptor: legacyDescriptor,
        serverConfig: legacyConfig,
        serverConfigStale: false,
        serverConfigStreamVersion: 1,
      });
      projectContextHarness.connections.set(legacyEnvId, {
        environmentId: legacyEnvId,
        client: {
          server: {
            discoverSourceControl: vi.fn(async () => ({
              versionControlSystems: [],
              sourceControlProviders: [],
            })),
            getSourceControlSetup: vi.fn(async () => ({
              tools: [],
              githubAuth: {
                status: "idle" as const,
                verificationUrl: null,
                userCode: null,
                message: null,
              },
            })),
          },
        },
      });

      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <CommitsSettingsPanel />
        </TestAppProviders>,
      );

      // Computer defaults: one checkbox per run type, checked where agents may push.
      await expect.element(page.getByRole("heading", { name: "Agent Git rules" })).toBeVisible();
      await expect.element(page.getByTestId("agent-git-rules-grid")).toBeVisible();
      const pushIn = (runType: string) =>
        page.getByRole("checkbox", { name: `Agent pushes in ${runType}`, exact: true });
      await expect.element(pushIn("Scheduled tasks")).not.toBeChecked();
      await expect.element(pushIn("/goal runs")).toBeChecked();

      // Untick /goal runs to block both goals and scheduled tasks.
      await pushIn("/goal runs").click();
      await expect.poll(() => updatePrimarySettings.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(updatePrimarySettings).toHaveBeenLastCalledWith({
        agentGitBlockPushIn: ["goals", "scheduledTasks"],
      });
      await expect.element(pushIn("/goal runs")).not.toBeChecked();

      // Switch to primary project scope and allow pushes everywhere: an explicit empty override `[]`.
      await page.getByTestId("source-control-scope-trigger").click();
      await page
        .getByTestId(`source-control-scope-project-${primaryEnvId}-${primaryProjectId}`)
        .click();
      await expect.element(page.getByRole("heading", { name: "Agent Git rules" })).toBeVisible();
      await expect.element(pushIn("/goal runs")).not.toBeChecked();
      await pushIn("/goal runs").click();
      await expect
        .poll(() => currentPrimarySettings.sourceControlProjectOverrides?.[primaryProjectId])
        .toEqual({ agentGitBlockPushIn: ["scheduledTasks"] });
      await pushIn("Scheduled tasks").click();
      await expect
        .poll(() => currentPrimarySettings.sourceControlProjectOverrides?.[primaryProjectId])
        .toEqual({ agentGitBlockPushIn: [] });
      await expect.element(pushIn("Scheduled tasks")).toBeChecked();
      await expect
        .element(
          page.getByTestId("agent-git-rules-grid").getByText("This project", { exact: true }),
        )
        .toBeVisible();
      // The computer still blocks them: the override is what allows them here.
      expect(currentPrimarySettings.agentGitBlockPushIn).toEqual(["goals", "scheduledTasks"]);

      // Reset project override back to computer default.
      await page
        .getByRole("button", { name: "Reset agent pushes rule to computer default" })
        .click();
      await expect
        .poll(() => currentPrimarySettings.sourceControlProjectOverrides?.[primaryProjectId])
        .toBeUndefined();
      await expect.element(pushIn("Scheduled tasks")).not.toBeChecked();

      // Switch to older linked computer: Agent Git rules hidden in BOTH computer and project views.
      await page.getByTestId("source-control-scope-trigger").click();
      await page.getByTestId(`source-control-scope-machine-${legacyEnvId}`).click();
      await expect
        .element(page.getByRole("heading", { name: "Reviews and pull requests" }))
        .toBeVisible();
      await expect
        .element(page.getByRole("heading", { name: "Agent Git rules" }))
        .not.toBeInTheDocument();

      await page.getByTestId("source-control-scope-trigger").click();
      await page
        .getByTestId(`source-control-scope-project-${legacyEnvId}-${legacyProjectId}`)
        .click();
      await expect
        .element(page.getByRole("heading", { name: "Reviews and pull requests" }))
        .toBeVisible();
      await expect
        .element(page.getByRole("heading", { name: "Agent Git rules" }))
        .not.toBeInTheDocument();
    } finally {
      Reflect.deleteProperty(window, "desktopBridge");
      __resetEnvironmentApiOverridesForTests();
      resetWsConnectionStateForTests();
      savedComputersHarness.reset();
      projectContextHarness.reset();
      useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
    }
  });
});

const COMMUNITY_DRIVER = ProviderDriverKind.make("acpRegistry");
const PI_INSTANCE_ID = ProviderInstanceId.make("acp_pi-acp");
const digestOf = (seed: string) => seed.repeat(64).slice(0, 64);

function createCommunityCatalogAgent(
  overrides: Partial<Record<keyof AcpRegistryCatalogAgent, unknown>> & { readonly agentId: string },
): AcpRegistryCatalogAgent {
  return {
    name: overrides.agentId,
    version: "1.0.0",
    recipeDigest: digestOf("a"),
    description: "A coding agent.",
    authors: ["Someone"],
    license: "MIT",
    website: null,
    repository: null,
    iconSvg: null,
    source: "npm",
    packageSpec: `${overrides.agentId}@1.0.0`,
    host: null,
    integrity: "package",
    ...overrides,
  } as AcpRegistryCatalogAgent;
}

function createCommunityCatalog(
  agents: ReadonlyArray<AcpRegistryCatalogAgent>,
  overrides: Partial<AcpRegistryCatalog> = {},
): AcpRegistryCatalog {
  return {
    agents,
    fetchedAt: "2026-10-05T10:00:00.000Z",
    stale: false,
    quarantineKnown: true,
    unsupportedCount: 0,
    ...overrides,
  } as AcpRegistryCatalog;
}

const PI_CATALOG_AGENT = createCommunityCatalogAgent({
  agentId: "pi-acp",
  name: "Pi",
  authors: ["Mario Zechner"],
  recipeDigest: digestOf("b"),
  packageSpec: "pi-acp@0.3.0",
  version: "0.3.0",
});

/** An installed community agent, as the server reports it and as settings hold it. */
function createCommunityProvider(
  overrides: Omit<Partial<ServerProvider>, "community"> & {
    readonly community?: Partial<ServerProviderCommunity>;
  } = {},
): ServerProvider {
  const { community, ...provider } = overrides;
  return {
    instanceId: PI_INSTANCE_ID,
    driver: COMMUNITY_DRIVER,
    displayName: "Pi",
    enabled: true,
    installed: true,
    version: "0.3.0",
    status: "ready",
    auth: { status: "unknown" },
    checkedAt: "2026-10-05T10:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...provider,
    community: {
      agentId: "pi-acp",
      authors: ["Mario Zechner"],
      website: null,
      repository: null,
      iconSvg: null,
      source: "npm",
      packageSpec: "pi-acp@0.3.0",
      host: null,
      verification: "packageRegistry",
      confirmedRecipeDigest: digestOf("b"),
      updateCandidate: null,
      reportedVersionChanged: false,
      signIn: { methods: [], selected: null, canSignOut: false },
      ...community,
    } as ServerProviderCommunity,
  } as ServerProvider;
}

function communityServerConfig(provider: ServerProvider): ServerConfig {
  const base = createBaseServerConfig();
  return {
    ...base,
    providers: [provider],
    settings: {
      ...base.settings,
      providerInstances: {
        ...base.settings.providerInstances,
        [PI_INSTANCE_ID]: {
          driver: COMMUNITY_DRIVER,
          displayName: "Pi",
          enabled: true,
          config: { agentId: "pi-acp" },
        },
      },
    },
  };
}

describe("ProviderSettingsPanel community agents", () => {
  let mounted:
    | (Awaited<ReturnType<typeof render>> & {
        cleanup?: () => Promise<void>;
        unmount?: () => Promise<void>;
      })
    | null = null;

  const mountProviders = async () => {
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
    );
  };

  const stubServer = (server: Record<string, unknown>) => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      shell: { openExternal },
      server,
    } as unknown as LocalApi;
    return { openExternal };
  };

  beforeEach(async () => {
    resetAppAtomRegistryForTests();
    resetServerStateForTests();
    await __resetLocalApiForTests();
    providerAuthHarness.reset();
    // Settings signs in on this app's own computer.
    __setProviderAuthClientForTests(
      null,
      providerAuthHarness.client as unknown as ProviderAuthClient,
    );
    await resetTestPage();
  });

  afterEach(async () => {
    if (mounted) {
      const teardown = mounted.cleanup ?? mounted.unmount;
      await teardown?.call(mounted).catch(() => {});
    }
    mounted = null;
    Reflect.deleteProperty(window, "nativeApi");
    await resetTestPage();
    resetServerStateForTests();
    await __resetLocalApiForTests();
  });

  it("lists the agents that aren't added yet, filters them, and installs only what was confirmed", async () => {
    const others = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf"].map(
      (agentId) => createCommunityCatalogAgent({ agentId, name: `Agent ${agentId}` }),
    );
    const listAcpRegistryAgents = vi.fn().mockResolvedValue(
      createCommunityCatalog([
        PI_CATALOG_AGENT,
        ...others,
        // Already has a row above: not offered again.
        createCommunityCatalogAgent({ agentId: "added-agent", name: "Added Agent" }),
      ]),
    );
    const addAcpRegistryAgent = vi.fn().mockResolvedValue({ instanceId: PI_INSTANCE_ID });
    stubServer({ listAcpRegistryAgents, addAcpRegistryAgent });
    const base = createBaseServerConfig();
    setServerConfigSnapshot({
      ...base,
      settings: {
        ...base.settings,
        providerInstances: {
          [ProviderInstanceId.make("acp_added-agent")]: {
            driver: COMMUNITY_DRIVER,
            displayName: "Added Agent",
            enabled: true,
            config: { agentId: "added-agent" },
          },
        },
      },
    });

    await mountProviders();

    const piRow = page.getByTestId("community-agent-pi-acp");
    await expect.element(piRow).toBeVisible();
    await expect.element(piRow).toMatchTextContent("Pi");
    await expect.element(page.getByTestId("community-agent-alpha")).toBeVisible();
    await expect.element(page.getByTestId("community-agent-added-agent")).not.toBeInTheDocument();
    // The first look takes the server's saved copy.
    expect(listAcpRegistryAgents).toHaveBeenCalledWith({ refresh: false });

    await page.getByLabelText("Search community agents").fill("pi");
    await expect.element(page.getByTestId("community-agent-alpha")).not.toBeInTheDocument();
    await expect.element(piRow).toBeVisible();

    // Install asks first, in the row, and says who made it and what it can do.
    await piRow.getByRole("button", { name: "Install", exact: true }).click();
    await expect
      .element(
        page.getByText(
          "Pi is made by Mario Zechner. Threadlines hasn't reviewed it. It runs on this computer and can read and change files in your projects.",
        ),
      )
      .toBeVisible();
    expect(addAcpRegistryAgent).not.toHaveBeenCalled();

    await piRow.getByRole("button", { name: "Install", exact: true }).click();
    // Named by what was on screen: the listing's digest goes with the id.
    await vi.waitFor(() => {
      expect(addAcpRegistryAgent).toHaveBeenCalledWith({
        agentId: "pi-acp",
        recipeDigest: digestOf("b"),
      });
    });
    expect(addAcpRegistryAgent).toHaveBeenCalledTimes(1);
  });

  it("offers no install while the registry's quarantine list is unknown", async () => {
    const addAcpRegistryAgent = vi.fn();
    stubServer({
      listAcpRegistryAgents: vi
        .fn()
        .mockResolvedValue(createCommunityCatalog([PI_CATALOG_AGENT], { quarantineKnown: false })),
      addAcpRegistryAgent,
    });
    setServerConfigSnapshot(createBaseServerConfig());

    await mountProviders();

    await expect
      .element(
        page.getByText(
          "Couldn't check the registry's quarantine list, so nothing can be installed yet.",
        ),
      )
      .toBeVisible();
    await expect
      .element(page.getByTestId("community-agent-pi-acp").getByRole("button", { name: "Install" }))
      .toBeDisabled();
    expect(addAcpRegistryAgent).not.toHaveBeenCalled();
  });

  it("keeps the rest of the page when the community list can't be read", async () => {
    // A server from before community agents: it has no such request at all.
    stubServer({});
    setServerConfigSnapshot({ ...createBaseServerConfig(), providers: [createClaudeProvider()] });

    await mountProviders();

    await expect.element(page.getByText("Couldn't read the community agent list.")).toBeVisible();
    await expect.element(page.getByLabelText("Toggle Claude details")).toBeVisible();
  });

  it("offers the built-in Pi on the community Pi row while the built-in one is off", async () => {
    const updateSettings = vi
      .fn<LocalApi["server"]["updateSettings"]>()
      .mockResolvedValue(DEFAULT_SERVER_SETTINGS);
    stubServer({
      listAcpRegistryAgents: vi.fn().mockResolvedValue(createCommunityCatalog([])),
      updateSettings,
    });
    setServerConfigSnapshot(
      communityServerConfig(
        createCommunityProvider({ community: { builtInDriver: ProviderDriverKind.make("pi") } }),
      ),
    );

    await mountProviders();

    const communityRow = page.elementLocator(
      await vi.waitUntil(() =>
        document.querySelector<HTMLElement>(`[data-provider-instance-id="${PI_INSTANCE_ID}"]`),
      ),
    );
    await expect.element(communityRow).toMatchTextContent("Pi is now built in");
    await communityRow.getByRole("button", { name: "Use the built-in Pi" }).click();
    await vi.waitFor(() => {
      expect(updateSettings).toHaveBeenCalledTimes(1);
    });
    expect(
      updateSettings.mock.calls[0]![0].providerInstances?.[ProviderInstanceId.make("pi")]?.enabled,
    ).toBe(true);
  });

  it("updates an added agent to the listing it showed, and removes it only after asking", async () => {
    const updateProvider = vi.fn().mockResolvedValue({ providers: [] });
    const removeAcpRegistryAgent = vi.fn().mockResolvedValue(undefined);
    stubServer({
      listAcpRegistryAgents: vi.fn().mockResolvedValue(createCommunityCatalog([])),
      updateProvider,
      removeAcpRegistryAgent,
    });
    setServerConfigSnapshot(
      communityServerConfig(
        createCommunityProvider({
          versionAdvisory: {
            status: "behind_latest",
            currentVersion: "0.3.0",
            latestVersion: "0.4.0",
            message: "Update available.",
            checkedAt: "2026-10-05T10:00:00.000Z",
            updateCommand: "Update Pi (Threadlines downloads it)",
            canUpdate: true,
            installCommand: null,
            canInstall: false,
          },
          community: { updateCandidate: { version: "0.4.0", recipeDigest: digestOf("c") } },
        }),
      ),
    );

    await mountProviders();

    // The tag that sets it apart from the agents Threadlines tests.
    await expect
      .element(page.getByTestId("provider-instance-row").filter({ hasText: "Community" }))
      .toMatchTextContent("Pi");
    await page.getByRole("button", { name: /^Update Pi to / }).click();
    // The new version is as unreviewed as the old, and there is no command to copy.
    await expect.element(page.getByText("Threadlines hasn't reviewed this version.")).toBeVisible();
    await expect.element(page.getByText("or, update manually using")).not.toBeInTheDocument();
    await page.getByRole("button", { name: "Update now" }).click();
    await vi.waitFor(() => {
      expect(updateProvider).toHaveBeenCalledWith({
        provider: "acpRegistry",
        instanceId: PI_INSTANCE_ID,
        recipeDigest: digestOf("c"),
      });
    });

    await openProviderDetails("Pi", PI_INSTANCE_ID);
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await expect.element(page.getByRole("alertdialog")).toMatchTextContent("Remove Pi?");
    expect(removeAcpRegistryAgent).not.toHaveBeenCalled();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Remove", exact: true })
      .click();
    await vi.waitFor(() => {
      expect(removeAcpRegistryAgent).toHaveBeenCalledWith({ instanceId: PI_INSTANCE_ID });
    });
  });

  it("shows a page an agent's sign-in asks for, and opens it only on a click", async () => {
    const { openExternal } = stubServer({
      listAcpRegistryAgents: vi.fn().mockResolvedValue(createCommunityCatalog([])),
    });
    setServerConfigSnapshot(
      communityServerConfig(
        createCommunityProvider({
          status: "error",
          auth: { status: "unauthenticated" },
          message: "Sign in to Pi to use it.",
          community: {
            signIn: {
              methods: [
                {
                  id: "oauth",
                  name: "Sign in with Pi",
                  description: null,
                  kind: "agent",
                  envVars: [],
                },
              ],
              selected: "oauth",
              canSignOut: false,
            },
          },
        }),
      ),
    );

    await mountProviders();
    await openProviderDetails("Pi", PI_INSTANCE_ID);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await vi.waitFor(() => {
      expect(providerAuthHarness.startCalls).toEqual([
        { instanceId: PI_INSTANCE_ID, flow: "login" },
      ]);
    });

    const at = "2026-10-05T10:00:00.000Z";
    providerAuthHarness.emit({
      instanceId: PI_INSTANCE_ID,
      createdAt: at,
      type: "command",
      flow: "login",
      command: "Sign in with Pi",
      flowId: "flow-1",
      surface: "browser",
    });
    providerAuthHarness.emit({
      instanceId: PI_INSTANCE_ID,
      createdAt: at,
      type: "status",
      status: "running",
      exitCode: null,
      detail: null,
    });
    // An address the agent printed is shown, never opened for it.
    providerAuthHarness.emit({
      instanceId: PI_INSTANCE_ID,
      createdAt: at,
      type: "output",
      data: "Visit https://pi.example/printed to continue\r\n",
    });
    providerAuthHarness.emit({
      instanceId: PI_INSTANCE_ID,
      createdAt: at,
      type: "pageRequest",
      flowId: "flow-1",
      requestId: "request-1",
      url: "https://pi.example/device?code=ABCD",
      message: "Open this page to sign in to Pi.",
      settled: false,
    });

    await expect.element(page.getByText("Open this page to sign in to Pi.")).toBeVisible();
    await expect.element(page.getByText("https://pi.example/device?code=ABCD")).toBeVisible();
    expect(openExternal).not.toHaveBeenCalled();
    expect(providerAuthHarness.respondCalls).toEqual([]);

    await page.getByRole("button", { name: "Open sign-in page" }).click();
    await vi.waitFor(() => {
      expect(providerAuthHarness.respondCalls).toEqual([
        { instanceId: PI_INSTANCE_ID, flowId: "flow-1", requestId: "request-1", accept: true },
      ]);
    });
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith("https://pi.example/device?code=ABCD");
  });
});

describe("Agents outside Threadlines", () => {
  const THIS_COMPUTER = EnvironmentId.make("environment-local");
  const WEB = ProjectId.make("project-web");
  const API = ProjectId.make("project-api");
  const ADDRESS = "http://127.0.0.1:3773/mcp/connect";
  const ASSISTANT_ADDRESS = "https://connect.threadlines.dev/mcp";
  let mounted: Awaited<ReturnType<typeof render>> | null = null;

  function pendingRequest(
    id: string,
    overrides: Partial<OutsideAgentPendingRequest> = {},
  ): OutsideAgentPendingRequest {
    return {
      requestId: OutsideAgentRequestId.make(id),
      name: "Claude Code",
      code: "K4D-82P",
      callbackPort: 51_234,
      requestedAccess: "start",
      replaces: null,
      createdAt: new Date(Date.now() - 10_000).toISOString(),
      expiresAt: new Date(Date.now() + 290_000).toISOString(),
      ...overrides,
    };
  }

  function connection(overrides: Partial<OutsideAgentConnection> = {}): OutsideAgentConnection {
    return {
      connectionId: OutsideAgentConnectionId.make("connection-claude"),
      name: "Claude Code",
      givenName: null,
      assistant: null,
      kind: "local",
      signIn: "oauth",
      identity: null,
      via: null,
      access: "start",
      maxRuntimeMode: "approval-required",
      projectIds: [WEB],
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      lastUsedAt: new Date(Date.now() - 2 * 60_000 - 5_000).toISOString(),
      ...overrides,
    };
  }

  /** The Mac, where an agent is connected, asking for it to use this computer too. */
  function linkedAsk(
    id: string,
    overrides: Partial<OutsideAgentLinkedAsk> = {},
  ): OutsideAgentLinkedAsk {
    return {
      requestId: OutsideAgentRequestId.make(id),
      name: "Grok Bot",
      givenName: null,
      assistant: "grok-bot",
      kind: "assistant",
      fromEnvironmentId: EnvironmentId.make("environment-mac"),
      fromComputer: "Mac",
      requestedAccess: "start",
      maxRuntimeMode: "auto",
      createdAt: new Date(Date.now() - 5_000).toISOString(),
      expiresAt: new Date(Date.now() + 295_000).toISOString(),
      ...overrides,
    };
  }

  /** The assistants door open, with nothing showing or waiting. */
  function assistantsState(
    parts: Partial<OutsideAgentAssistantsState> = {},
  ): OutsideAgentAssistantsState {
    return {
      status: "ready",
      address: ASSISTANT_ADDRESS,
      code: null,
      signIns: [],
      alertTargets: [],
      reviewComputer: false,
      ...parts,
    };
  }

  function assistantSignIn(
    id: string,
    overrides: Partial<OutsideAgentAssistantSignIn> = {},
  ): OutsideAgentAssistantSignIn {
    return {
      requestId: OutsideAgentRequestId.make(id),
      name: "Grok Bot",
      givenName: null,
      assistant: "grok-bot",
      identity: { host: "cursor.sh", verified: false, known: false },
      place: "Austin, US",
      requestedAccess: "start",
      replaces: null,
      createdAt: new Date(Date.now() - 5_000).toISOString(),
      expiresAt: new Date(Date.now() + 295_000).toISOString(),
      ...overrides,
    };
  }

  function assistantConnection(
    id: string,
    overrides: Partial<OutsideAgentConnection> = {},
  ): OutsideAgentConnection {
    return connection({
      connectionId: OutsideAgentConnectionId.make(id),
      name: "Grok Bot",
      assistant: "grok-bot",
      kind: "assistant",
      identity: { host: "cursor.sh", verified: true, known: true },
      access: "see",
      projectIds: null,
      lastUsedAt: null,
      ...overrides,
    });
  }

  function snapshot(parts: Partial<OutsideAgentsSnapshot> = {}): OutsideAgentsSnapshot {
    return {
      address: ADDRESS,
      connections: [],
      pending: [],
      linkedAsks: [],
      quietUntil: null,
      assistants: {
        status: "off",
        address: null,
        code: null,
        signIns: [],
        alertTargets: [],
        reviewComputer: false,
      },
      ...parts,
    };
  }

  async function mountAlertsWithHost() {
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <AlertsSettingsPanel />
        <OutsideAgentsHost />
      </TestAppProviders>,
    );
  }

  async function mountConnectionsWithHost() {
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ConnectionsSettings />
        <OutsideAgentsHost />
      </TestAppProviders>,
    );
  }

  beforeEach(async () => {
    resetServerStateForTests();
    await __resetLocalApiForTests();
    authAccessHarness.reset();
    relayAccessHarness.reset();
    savedComputersHarness.reset();
    outsideAgentsHarness.reset();
    writePrimaryEnvironmentDescriptor({
      environmentId: THIS_COMPUTER,
      label: "Local environment",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true, outsideAgents: true },
    });
    useStore.getState().syncServerShellSnapshot(
      {
        snapshotSequence: 1,
        projects: [WEB, API].map((id) => ({
          id,
          kind: "workspace" as const,
          title: id === WEB ? "web" : "api",
          workspaceRoot: `/repo/${id}`,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
        })),
        threads: [],
        updatedAt: "2026-10-01T00:00:00.000Z",
      },
      THIS_COMPUTER,
    );
    // The desktop app's own window is its computer's owner.
    window.desktopBridge = createDesktopBridgeStub();
    setServerConfigSnapshot(createBaseServerConfig());
  });

  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    toastManager.close();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, "desktopBridge");
    await resetTestPage();
    resetPrimaryEnvironmentDescriptorForTests();
    useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
    resetServerStateForTests();
    await __resetLocalApiForTests();
    outsideAgentsHarness.reset();
  });

  it("allows a sign-in to start threads in the projects picked", async () => {
    outsideAgentsHarness.emit(
      snapshot({
        pending: [
          pendingRequest("request-1", {
            replaces: { connectionId: connection().connectionId, name: "Claude Code" },
          }),
        ],
      }),
    );
    outsideAgentsHarness.client.approve.mockResolvedValue(connection());
    await mountConnectionsWithHost();

    const dialog = page.getByTestId("outside-agent-dialog");
    await expect
      .element(dialog.getByRole("heading", { name: "Claude Code wants to use Threadlines" }))
      .toBeVisible();
    await expect.element(dialog.getByTestId("outside-agent-code")).toHaveTextContent("K4D-82P");
    await expect
      .element(
        dialog.getByText("Name given by the agent. It signs in on this computer (port 51234)."),
      )
      .toBeVisible();
    await expect
      .element(dialog.getByTestId("outside-agent-replaces"))
      .toHaveTextContent("Replaces your earlier Claude Code connection.");
    // A sign-in starts at the least: see threads, every project.
    await expect.element(dialog.getByTestId("outside-agent-ceiling")).not.toBeInTheDocument();

    await dialog.getByTestId("outside-agent-access-start").click();
    await expect
      .element(dialog.getByTestId("outside-agent-ceiling"))
      .toHaveTextContent("Supervised");
    await dialog.getByTestId("outside-agent-projects-some").click();
    // Nothing ticked yet: nothing to allow.
    await expect.element(dialog.getByTestId("outside-agent-allow")).toBeDisabled();
    await dialog.getByRole("checkbox", { name: "web" }).click();
    await dialog.getByTestId("outside-agent-allow").click();

    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.approve).toHaveBeenCalledWith({
        requestId: "request-1",
        access: "start",
        maxRuntimeMode: "approval-required",
        projectIds: [WEB],
      });
    });
    await expect.element(page.getByTestId("outside-agent-dialog")).not.toBeInTheDocument();
  });

  it("denies one sign-in, denies the rest, then takes requests again", async () => {
    outsideAgentsHarness.emit(
      snapshot({
        pending: [
          pendingRequest("request-1"),
          pendingRequest("request-2", { name: "Gemini CLI", requestedAccess: "see" }),
          pendingRequest("request-3", { name: "Codex" }),
        ],
      }),
    );
    await mountConnectionsWithHost();

    const dialog = page.getByTestId("outside-agent-dialog");
    await expect.element(dialog.getByText("2 more waiting")).toBeVisible();
    await dialog.getByTestId("outside-agent-deny").click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.deny).toHaveBeenCalledWith({ requestId: "request-1" });
    });

    // The next one asked only to see threads: it can't be allowed to start them.
    await expect
      .element(dialog.getByRole("heading", { name: "Gemini CLI wants to use Threadlines" }))
      .toBeVisible();
    await expect
      .element(dialog.getByTestId("outside-agent-access-start"))
      .toHaveAttribute("aria-disabled", "true");
    await expect
      .element(dialog.getByTestId("outside-agent-access-work"))
      .toHaveAttribute("aria-disabled", "true");
    await expect.element(dialog.getByText("It only asked to see threads.").first()).toBeVisible();
    await expect.element(dialog.getByText("1 more waiting")).toBeVisible();

    await dialog.getByTestId("outside-agent-deny-all").click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.denyAll).toHaveBeenCalledTimes(1);
    });
    await expect.element(page.getByTestId("outside-agent-dialog")).not.toBeInTheDocument();

    outsideAgentsHarness.emit(
      snapshot({ quietUntil: new Date(Date.now() + 9 * 60_000 + 30_000).toISOString() }),
    );
    const quiet = page.getByTestId("outside-agents-quiet");
    await expect.element(quiet).toMatchTextContent("Not taking new agent sign-ins (10 min left)");
    await quiet.getByRole("button", { name: "Take requests again" }).click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.resumeRequests).toHaveBeenCalledTimes(1);
    });
    await expect.element(page.getByTestId("outside-agents-quiet")).not.toBeInTheDocument();
  });

  it("changes what a connection may do, and removes it after asking", async () => {
    const claude = connection();
    outsideAgentsHarness.emit(snapshot({ connections: [claude] }));
    outsideAgentsHarness.client.update.mockImplementation(
      async (input: Pick<OutsideAgentConnection, "access">) => ({ ...claude, ...input }),
    );
    await mountConnectionsWithHost();

    await expect.element(page.getByTestId("outside-agents-address")).toHaveTextContent(ADDRESS);
    const row = page.getByTestId(`outside-agent-row-${claude.connectionId}`);
    await expect.element(row).toMatchTextContent("Starts threads · Supervised · web · Used 2m ago");

    await row.getByRole("button", { name: "Change", exact: true }).click();
    const dialog = page.getByTestId("outside-agent-dialog");
    await expect
      .element(dialog.getByRole("heading", { name: "Change what Claude Code can do" }))
      .toBeVisible();
    await expect.element(dialog.getByTestId("outside-agent-code")).not.toBeInTheDocument();
    await expect.element(dialog.getByRole("checkbox", { name: "web" })).toBeChecked();
    await dialog.getByTestId("outside-agent-access-see").click();
    await dialog.getByTestId("outside-agent-save").click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.update).toHaveBeenCalledWith({
        connectionId: claude.connectionId,
        access: "see",
        maxRuntimeMode: "approval-required",
        projectIds: [WEB],
      });
    });
    await expect.element(page.getByTestId("outside-agent-dialog")).not.toBeInTheDocument();
    await expect.element(row).toMatchTextContent("Sees threads · web · Used 2m ago");

    // Work is the user's to give: Change offers it, with the highest access it works under.
    await row.getByRole("button", { name: "Change", exact: true }).click();
    await dialog.getByTestId("outside-agent-access-work").click();
    await expect
      .element(dialog.getByTestId("outside-agent-ceiling-hint"))
      .toHaveTextContent(
        "It can message, stop and answer questions in threads at or under this access, and only read the rest. It can't answer approvals. You do that here.",
      );
    await dialog.getByTestId("outside-agent-save").click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.update).toHaveBeenLastCalledWith({
        connectionId: claude.connectionId,
        access: "work",
        maxRuntimeMode: "approval-required",
        projectIds: [WEB],
      });
    });
    await expect
      .element(row)
      .toMatchTextContent("Works with all threads · Supervised · web · Used 2m ago");

    await row.getByRole("button", { name: "Remove access", exact: true }).click();
    await expect.element(page.getByText("Remove access for Claude Code?")).toBeVisible();
    expect(outsideAgentsHarness.client.remove).not.toHaveBeenCalled();
    await page.getByTestId("outside-agent-remove-confirm").click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.remove).toHaveBeenCalledWith({
        connectionId: claude.connectionId,
      });
    });
    await expect
      .element(page.getByTestId(`outside-agent-row-${claude.connectionId}`))
      .not.toBeInTheDocument();
  });

  it("lets an agent connected on a linked computer in here, never with more than it has there", async () => {
    outsideAgentsHarness.emit(
      snapshot({ linkedAsks: [linkedAsk("ask-mac", { requestedAccess: "start" })] }),
    );
    outsideAgentsHarness.client.approve.mockResolvedValue(
      assistantConnection("connection-grok-via-mac"),
    );
    await mountConnectionsWithHost();

    const dialog = page.getByTestId("outside-agent-dialog");
    await expect
      .element(dialog.getByRole("heading", { name: "Grok Bot wants to use this computer too" }))
      .toBeVisible();
    await expect.element(dialog.getByTestId("assistant-mark-grok-bot")).toBeInTheDocument();
    await expect
      .element(dialog.getByTestId("outside-agent-identity"))
      .toHaveTextContent(
        "It's connected to Threadlines on Mac. Allowing it here lets it work on this computer through Mac.",
      );
    // Its sign-in was on Mac: nothing here to pick or match.
    await expect.element(dialog.getByTestId("outside-agent-assistant")).not.toBeInTheDocument();
    await expect.element(dialog.getByTestId("outside-agent-code")).not.toBeInTheDocument();
    // It may start threads on Mac, not work with all of them.
    await expect
      .element(dialog.getByTestId("outside-agent-access-work"))
      .toHaveAttribute("aria-disabled", "true");
    await expect.element(dialog.getByText("It can't do this on Mac.")).toBeVisible();

    await dialog.getByTestId("outside-agent-access-start").click();
    await expect
      .element(dialog.getByTestId("outside-agent-ceiling-limit"))
      .toHaveTextContent("It has at most Auto on Mac.");
    await dialog.getByTestId("outside-agent-ceiling").click();
    await expect
      .element(page.getByRole("option", { name: "Full access" }))
      .toHaveAttribute("aria-disabled", "true");
    await page.getByRole("option", { name: "Auto", exact: true }).click();
    await dialog.getByTestId("outside-agent-allow").click();

    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.approve).toHaveBeenCalledWith({
        requestId: "ask-mac",
        access: "start",
        maxRuntimeMode: "auto",
        projectIds: null,
        assistant: "grok-bot",
      });
    });
    await expect.element(page.getByTestId("outside-agent-dialog")).not.toBeInTheDocument();
  });

  it("says which linked computer brings a connection, and keeps its Change to this computer", async () => {
    const grok = assistantConnection("connection-grok-via-mac", {
      signIn: "linked",
      identity: null,
      via: {
        environmentId: EnvironmentId.make("environment-mac"),
        computer: "Mac",
        connectionId: OutsideAgentConnectionId.make("connection-grok"),
      },
      access: "start",
      lastUsedAt: new Date(Date.now() - 2 * 60_000 - 5_000).toISOString(),
    });
    const muse = assistantConnection("connection-muse", {
      name: "Muse",
      assistant: "muse",
      signIn: "key",
      identity: null,
    });
    outsideAgentsHarness.emit(
      snapshot({ connections: [grok, muse], assistants: assistantsState() }),
    );
    await mountConnectionsWithHost();

    const row = page.getByTestId(`outside-agent-row-${grok.connectionId}`);
    await expect
      .element(row)
      .toMatchTextContent("Through Mac · Starts threads · Supervised · All projects · Used 2m ago");
    await row.getByRole("button", { name: "Change", exact: true }).click();
    const dialog = page.getByTestId("outside-agent-dialog");
    await expect
      .element(dialog.getByTestId("outside-agent-identity"))
      .toHaveTextContent(
        "It's connected to Threadlines on Mac. Changes apply on its next call. Newly allowed tools show up once it refreshes its tool list.",
      );
    // Mac names it, and its own linked computers are Mac's to ask.
    await expect.element(dialog.getByTestId("outside-agent-assistant")).not.toBeInTheDocument();
    await expect
      .element(dialog.getByTestId("outside-agent-other-computers"))
      .not.toBeInTheDocument();
    expect(outsideAgentsHarness.client.reach).not.toHaveBeenCalled();
  });

  it("shows where else a connection may work, and asks, cancels and removes there", async () => {
    const grok = assistantConnection("connection-grok", { access: "start" });
    const reach = (
      id: string,
      computer: string,
      state: OutsideAgentReach["state"],
      parts: Partial<OutsideAgentReach> = {},
    ): OutsideAgentReach => ({
      environmentId: EnvironmentId.make(id),
      computer,
      state,
      ...parts,
    });
    const windows = reach("environment-windows", "Windows PC", "none");
    const studio = reach("environment-studio", "Studio", "allowed", {
      access: "start",
      maxRuntimeMode: "approval-required",
      projectCount: 2,
    });
    const laptop = reach("environment-laptop", "Laptop", "asked");
    outsideAgentsHarness.client.reach.mockResolvedValue({
      computers: [
        windows,
        studio,
        laptop,
        reach("environment-old", "Old Mac mini", "unsupported"),
        reach("environment-travel", "Travel laptop", "offline"),
      ],
    });
    outsideAgentsHarness.client.reachAsk.mockResolvedValue({ ...windows, state: "asked" });
    outsideAgentsHarness.client.reachRemove.mockImplementation(
      async (input: { environmentId: EnvironmentId }) => {
        if (input.environmentId === laptop.environmentId) {
          throw new Error("Laptop didn't answer.");
        }
        return reach("environment-studio", "Studio", "none");
      },
    );
    outsideAgentsHarness.emit(snapshot({ connections: [grok], assistants: assistantsState() }));
    await mountConnectionsWithHost();

    await page
      .getByTestId(`outside-agent-row-${grok.connectionId}`)
      .getByRole("button", { name: "Change", exact: true })
      .click();
    const section = page.getByTestId("outside-agent-other-computers");
    const row = (environmentId: EnvironmentId) =>
      section.getByTestId(`outside-agent-reach-${environmentId}`);
    await expect
      .element(section)
      .toMatchTextContent(
        "Let it work on your linked computers too. Each one asks you there first.",
      );
    await expect.element(row(windows.environmentId)).toMatchTextContent("Windows PCNot allowed");
    await expect
      .element(row(studio.environmentId))
      .toMatchTextContent("Starts threads · Supervised · 2 projects");
    await expect
      .element(row(laptop.environmentId))
      .toMatchTextContent("Waiting for you to allow it on Laptop");
    await expect
      .element(row(EnvironmentId.make("environment-old")))
      .toMatchTextContent("Update Threadlines on Old Mac mini to use this.");
    await expect
      .element(row(EnvironmentId.make("environment-travel")))
      .toMatchTextContent("Offline. Try again when it's on.");
    await expect
      .element(row(EnvironmentId.make("environment-travel")).getByRole("button"))
      .not.toBeInTheDocument();
    expect(outsideAgentsHarness.client.reach).toHaveBeenCalledWith({
      connectionId: grok.connectionId,
    });
    await row(windows.environmentId).getByRole("button", { name: "Ask" }).click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.reachAsk).toHaveBeenCalledWith({
        connectionId: grok.connectionId,
        environmentId: windows.environmentId,
      });
    });
    await expect
      .element(row(windows.environmentId))
      .toMatchTextContent("Waiting for you to allow it on Windows PC");
    await expect
      .element(row(windows.environmentId).getByRole("button", { name: "Cancel" }))
      .toBeVisible();

    await row(studio.environmentId).getByRole("button", { name: "Remove" }).click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.reachRemove).toHaveBeenCalledWith({
        connectionId: grok.connectionId,
        environmentId: studio.environmentId,
      });
    });
    await expect.element(row(studio.environmentId)).toMatchTextContent("Not allowed");

    // A computer that doesn't answer says so, and its row stays as it was.
    await row(laptop.environmentId).getByRole("button", { name: "Cancel" }).click();
    await expect
      .element(section.getByTestId("outside-agent-reach-error"))
      .toHaveTextContent("Laptop didn't answer.");
    await expect
      .element(row(laptop.environmentId))
      .toMatchTextContent("Waiting for you to allow it on Laptop");
  });

  it("installs the desktop app's threadlines command over another copy, and Cancel on Remove keeps it", async () => {
    const path = "/usr/local/bin/threadlines";
    let status: DesktopCliCommandStatus = {
      state: "other_copy",
      path,
      folderOnPath: true,
      reason: null,
      devCommand: null,
    };
    const installCliCommand = vi.fn(async (): Promise<DesktopCliCommandResult> => {
      status = { ...status, state: "installed" };
      return { outcome: "done", detail: null, status };
    });
    // The system's administrator prompt, cancelled: nothing changes.
    const removeCliCommand = vi.fn(async (): Promise<DesktopCliCommandResult> => ({
      outcome: "cancelled",
      detail: null,
      status,
    }));
    window.desktopBridge = {
      ...createDesktopBridgeStub(),
      getCliCommandStatus: async () => status,
      installCliCommand,
      removeCliCommand,
    };
    outsideAgentsHarness.emit(snapshot());
    await mountConnectionsWithHost();

    const row = page.getByTestId("threadlines-command");
    await expect.element(row).toMatchTextContent(`${path} points at another copy of Threadlines.`);
    await row.getByRole("button", { name: "Install again" }).click();
    await expect
      .element(row)
      .toMatchTextContent(`Installed at ${path}. Run threadlines connect in a new terminal`);
    expect(installCliCommand).toHaveBeenCalledTimes(1);

    await row.getByRole("button", { name: "Remove" }).click();
    await vi.waitFor(() => {
      expect(removeCliCommand).toHaveBeenCalledTimes(1);
    });
    await expect.element(row.getByRole("button", { name: "Remove" })).toBeEnabled();
    await expect.element(row).toMatchTextContent(`Installed at ${path}`);
  });

  it("shows a device that isn't the computer's owner neither the group nor a sign-in", async () => {
    Reflect.deleteProperty(window, "desktopBridge");
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async (input) => {
        if (String(input).endsWith("/api/auth/session")) {
          return Response.json({
            authenticated: true,
            auth: createBaseServerConfig().auth,
            role: "client",
            sessionMethod: "browser-session-cookie",
            expiresAt: "2036-05-07T00:00:00.000Z",
          });
        }
        throw new Error(`Unhandled fetch GET ${String(input)}`);
      }),
    );
    outsideAgentsHarness.emit(
      snapshot({
        pending: [pendingRequest("request-1")],
        assistants: assistantsState({ signIns: [assistantSignIn("request-grok")] }),
      }),
    );
    await mountConnectionsWithHost();

    await expect.element(page.getByText("Owner only")).toBeVisible();
    await expect.element(page.getByTestId("outside-agents-section")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("assistants-section")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("outside-agent-dialog")).not.toBeInTheDocument();
    expect(outsideAgentsHarness.listenerCount()).toBe(0);
  });

  it("gives assistants their own group: the address to paste, and each connection with how it signs in", async () => {
    const claude = connection();
    const grok = assistantConnection("connection-grok", {
      lastUsedAt: new Date(Date.now() - 5 * 60_000 - 5_000).toISOString(),
    });
    const muse = assistantConnection("connection-muse", {
      name: "Muse",
      signIn: "key",
      identity: null,
    });
    outsideAgentsHarness.emit(
      snapshot({ connections: [grok, muse, claude], assistants: assistantsState() }),
    );
    await mountConnectionsWithHost();

    const assistants = page.getByTestId("assistants-section");
    await expect
      .element(assistants.getByTestId("assistants-address"))
      .toHaveTextContent(ASSISTANT_ADDRESS);
    await expect
      .element(
        assistants.getByText(
          "Use the Threadlines connector in Claude, or paste this address into another assistant as a custom connector.",
        ),
      )
      .toBeVisible();
    const claudeConnectorLink = assistants.getByRole("link", {
      name: "the Threadlines connector in Claude",
    });
    await expect
      .element(claudeConnectorLink)
      .toHaveAttribute("href", "https://claude.ai/directory/connectors/threadlines");
    await claudeConnectorLink.click();
    expect(window.desktopBridge?.openExternal).toHaveBeenCalledWith(
      "https://claude.ai/directory/connectors/threadlines",
    );
    await expect
      .element(assistants.getByRole("button", { name: "Copy the address for assistants" }))
      .toBeVisible();
    // Local agents stay in the Agents group; assistants list here, with how each signs in.
    const agents = page.getByTestId("outside-agents-section");
    await expect
      .element(agents.getByTestId(`outside-agent-row-${claude.connectionId}`))
      .toBeVisible();
    await expect
      .element(agents.getByTestId(`outside-agent-row-${grok.connectionId}`))
      .not.toBeInTheDocument();
    await expect
      .element(assistants.getByTestId(`outside-agent-row-${claude.connectionId}`))
      .not.toBeInTheDocument();
    await expect
      .element(assistants.getByTestId(`outside-agent-row-${grok.connectionId}`))
      .toMatchTextContent("Signs in from cursor.sh · Sees threads · All projects · Used 5m ago");
    await expect
      .element(assistants.getByTestId(`outside-agent-row-${muse.connectionId}`))
      .toMatchTextContent("Key · Sees threads · All projects · Not used yet");

    // The door shut, or the relay out of reach: why, and nothing to press.
    outsideAgentsHarness.emit(
      snapshot({
        connections: [grok],
        assistants: assistantsState({ status: "off", address: null }),
      }),
    );
    await expect
      .element(assistants.getByText("Assistants are turned off on this computer's relay."))
      .toBeVisible();
    await expect.element(assistants.getByTestId("assistants-address")).not.toBeInTheDocument();
    await expect.element(assistants.getByTestId("assistants-connect")).toBeDisabled();
    await expect.element(assistants.getByTestId("assistants-create-key")).toBeDisabled();
    outsideAgentsHarness.emit(
      snapshot({ assistants: assistantsState({ status: "unreachable", address: null }) }),
    );
    await expect
      .element(assistants.getByText("Can't reach the relay right now. Threadlines keeps trying."))
      .toBeVisible();
    await expect.element(assistants.getByTestId("assistants-connect")).toBeDisabled();

    // Only the reviewers' demo computer says it connects review sign-ins on its own.
    await expect
      .element(assistants.getByTestId("assistants-review-computer"))
      .not.toBeInTheDocument();
    outsideAgentsHarness.emit(snapshot({ assistants: assistantsState({ reviewComputer: true }) }));
    await expect
      .element(assistants.getByTestId("assistants-review-computer"))
      .toMatchTextContent("Review sign-ins are allowed without a click");
  });

  it("names an assistant by what it is, with its mark, and lets Change say it's another", async () => {
    // Grok Bot signs in as "Cursor" through Cursor's site.
    const grok = assistantConnection("connection-grok", {
      givenName: "Cursor",
      identity: { host: "www.cursor.com", verified: false, known: true },
    });
    outsideAgentsHarness.emit(snapshot({ connections: [grok], assistants: assistantsState() }));
    outsideAgentsHarness.client.update.mockResolvedValue({
      ...grok,
      name: "Cursor",
      givenName: null,
      assistant: "cursor",
    });
    await mountConnectionsWithHost();

    const row = page.getByTestId(`outside-agent-row-${grok.connectionId}`);
    await expect.element(row.getByRole("heading", { name: "Grok Bot" })).toBeVisible();
    await expect.element(row.getByTestId("assistant-mark-grok-bot")).toBeInTheDocument();
    await expect
      .element(row)
      .toMatchTextContent("Signs in as Cursor through www.cursor.com · Sees threads");

    await row.getByRole("button", { name: "Change", exact: true }).click();
    const dialog = page.getByTestId("outside-agent-dialog");
    await expect
      .element(dialog.getByRole("heading", { name: "Change what Grok Bot can do" }))
      .toBeVisible();
    await expect
      .element(dialog.getByTestId("outside-agent-assistant"))
      .toHaveTextContent("Grok Bot");
    await dialog.getByTestId("outside-agent-assistant").click();
    await page.getByRole("option", { name: "Cursor", exact: true }).click();
    // The dialog names it as picked before it's saved.
    await expect
      .element(dialog.getByRole("heading", { name: "Change what Cursor can do" }))
      .toBeVisible();
    await dialog.getByTestId("outside-agent-save").click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.update).toHaveBeenCalledWith({
        connectionId: grok.connectionId,
        access: "see",
        maxRuntimeMode: "approval-required",
        projectIds: null,
        assistant: "cursor",
      });
    });
    await expect.element(row.getByRole("heading", { name: "Cursor" })).toBeVisible();
    await expect.element(row.getByTestId("assistant-mark-cursor")).toBeInTheDocument();
  });

  it("shows an assistant's sign-in code with its warning, cancels it, and offers a new one once it runs out", async () => {
    outsideAgentsHarness.emit(snapshot({ assistants: assistantsState() }));
    outsideAgentsHarness.client.assistantCode.mockImplementation(async () => ({
      code: "K4D82PQX",
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    }));
    await mountConnectionsWithHost();

    const assistants = page.getByTestId("assistants-section");
    await assistants.getByRole("button", { name: "Connect an assistant" }).click();
    const row = assistants.getByTestId("assistant-code-row");
    await expect.element(row.getByTestId("assistant-code")).toHaveTextContent("K4D8-2PQX");
    await expect
      .element(row)
      .toMatchTextContent(
        "Type this only into the Threadlines page your assistant just opened. Never give it to anyone.",
      );
    await expect
      .element(row.getByTestId("assistant-code-countdown"))
      .toMatchTextContent(/Expires in (10:00|9:5\d)/);
    await row.getByRole("button", { name: "Cancel" }).click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.assistantCodeCancel).toHaveBeenCalledTimes(1);
    });
    await expect.element(assistants.getByTestId("assistant-code-row")).not.toBeInTheDocument();
    await expect
      .element(assistants.getByRole("button", { name: "Connect an assistant" }))
      .toBeEnabled();

    outsideAgentsHarness.emit(
      snapshot({
        assistants: assistantsState({
          code: { code: "M7Q2R9TX", expiresAt: new Date(Date.now() - 1_000).toISOString() },
        }),
      }),
    );
    const expired = assistants.getByTestId("assistant-code-expired");
    await expect.element(expired).toMatchTextContent("This code expired.");
    await expired.getByRole("button", { name: "Show a new code" }).click();
    await expect.element(assistants.getByTestId("assistant-code")).toHaveTextContent("K4D8-2PQX");
    expect(outsideAgentsHarness.client.assistantCode).toHaveBeenCalledTimes(2);
  });

  it("turns the code into an assistant's sign-in, says who it is and where its page was opened, and allows it", async () => {
    outsideAgentsHarness.emit(
      snapshot({
        assistants: assistantsState({
          code: { code: "K4D82PQX", expiresAt: new Date(Date.now() + 9 * 60_000).toISOString() },
        }),
      }),
    );
    outsideAgentsHarness.client.approve.mockResolvedValue(assistantConnection("connection-grok"));
    await mountConnectionsWithHost();
    await expect.element(page.getByTestId("assistant-code")).toHaveTextContent("K4D8-2PQX");

    // Its page typed the code: the server drops the code, and the sign-in
    // waits ahead of a local agent's that came after it.
    outsideAgentsHarness.emit(
      snapshot({
        pending: [
          pendingRequest("request-local", {
            createdAt: new Date(Date.now() - 1_000).toISOString(),
          }),
        ],
        assistants: assistantsState({ signIns: [assistantSignIn("request-grok")] }),
      }),
    );
    const dialog = page.getByTestId("outside-agent-dialog");
    await expect
      .element(dialog.getByRole("heading", { name: "Grok Bot wants to use Threadlines" }))
      .toBeVisible();
    await expect
      .element(dialog.getByTestId("outside-agent-identity"))
      .toHaveTextContent("Name given by the assistant. Sign-in returns to cursor.sh.");
    await expect
      .element(dialog.getByTestId("outside-agent-unknown"))
      .toHaveTextContent(
        "Threadlines doesn't know this assistant. Only allow it if you added it yourself.",
      );
    await expect
      .element(dialog.getByTestId("outside-agent-place"))
      .toHaveTextContent("The sign-in page was opened near Austin, US.");
    await expect.element(dialog.getByTestId("outside-agent-code")).not.toBeInTheDocument();
    await expect.element(dialog.getByText("1 more waiting")).toBeVisible();
    // The code was used, not run out.
    await expect.element(page.getByTestId("assistant-code-row")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("assistant-code-expired")).not.toBeInTheDocument();

    await dialog.getByTestId("outside-agent-access-start").click();
    await dialog.getByTestId("outside-agent-allow").click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.approve).toHaveBeenCalledWith({
        requestId: "request-grok",
        access: "start",
        maxRuntimeMode: "approval-required",
        projectIds: null,
        assistant: "grok-bot",
      });
    });
    await expect
      .element(dialog.getByRole("heading", { name: "Claude Code wants to use Threadlines" }))
      .toBeVisible();
  });

  it("creates a key, shows it once with the address, and lets it go after Done", async () => {
    const KEY = "tlak1.host-1.connection-muse.tag.secret-value";
    const muse = assistantConnection("connection-muse", {
      name: "Muse",
      signIn: "key",
      identity: null,
      access: "work",
    });
    outsideAgentsHarness.emit(snapshot({ assistants: assistantsState() }));
    outsideAgentsHarness.client.createKey.mockResolvedValue({
      connection: muse,
      key: KEY,
      address: ASSISTANT_ADDRESS,
    });
    await mountConnectionsWithHost();

    await page.getByTestId("assistants-create-key").click();
    const form = page.getByTestId("assistant-key-dialog");
    await expect.element(form.getByTestId("assistant-key-create")).toBeDisabled();
    await form.getByTestId("assistant-key-name").fill("  Muse ");
    // A key asks as Start does, so every level is the user's to give.
    await form.getByTestId("outside-agent-access-work").click();
    await form.getByTestId("assistant-key-create").click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.createKey).toHaveBeenCalledWith({
        name: "Muse",
        access: "work",
        maxRuntimeMode: "approval-required",
        projectIds: null,
      });
    });

    const made = page.getByTestId("assistant-key-made");
    await expect.element(made.getByTestId("assistant-key-value")).toHaveTextContent(KEY);
    await expect
      .element(made.getByTestId("assistant-key-address"))
      .toHaveTextContent(ASSISTANT_ADDRESS);
    await expect
      .element(
        made.getByText(
          "You won't see this key again. Give both to your assistant, the key only where it asks for one (Muse has its own box), never in a chat.",
        ),
      )
      .toBeVisible();
    await made.getByRole("button", { name: "Done" }).click();
    await expect.element(page.getByTestId("assistant-key-made")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(KEY);
    await expect
      .element(page.getByTestId(`outside-agent-row-${muse.connectionId}`))
      .toMatchTextContent(
        "Key · Works with all threads · Supervised · All projects · Not used yet",
      );

    // Opening it again starts a new key; the last one is gone.
    await page.getByTestId("assistants-create-key").click();
    await expect.element(page.getByTestId("assistant-key-name")).toHaveValue("");
    expect(document.body.textContent).not.toContain(KEY);
  });

  function alertTarget(
    id: string,
    overrides: Partial<AssistantAlertTarget> = {},
  ): AssistantAlertTarget {
    return {
      targetId: AssistantAlertTargetId.make(id),
      url: "https://hooks.example.com/routines/abc",
      kinds: ["needs_you", "finished", "failed"],
      projectIds: null,
      skipViewed: true,
      finishedWhenAsked: false,
      state: "on",
      hasAuthorization: false,
      refusedSince: null,
      lastSentAt: null,
      lastError: null,
      retrying: 0,
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      addedBy: null,
      expiresAt: null,
      ...overrides,
    };
  }

  it("draws Alerts to a web address on the Alerts page for its owner, and only this device's alerts on a hosted phone", async () => {
    outsideAgentsHarness.emit(snapshot({ assistants: assistantsState() }));
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <AlertsSettingsPanel />
      </TestAppProviders>,
    );
    await expect
      .element(page.getByRole("heading", { name: "On this device", exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("heading", { name: "Alerts to a web address", exact: true }))
      .toBeVisible();
    expect(outsideAgentsHarness.listenerCount()).toBe(1);
    await mounted.unmount();
    expect(outsideAgentsHarness.listenerCount()).toBe(0);

    // The phone app has no computer of its own to hold the outside agents stream open on.
    Reflect.deleteProperty(window, "desktopBridge");
    resetPrimaryEnvironmentDescriptorForTests();
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <AlertsSettingsPanel surface="phone" />
      </TestAppProviders>,
    );
    await expect
      .element(page.getByRole("heading", { name: "On this device", exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("heading", { name: "Alerts to a web address", exact: true }))
      .not.toBeInTheDocument();
    expect(outsideAgentsHarness.listenerCount()).toBe(0);
  });

  it("adds a web address for alerts with the dialog's choices, and edits its header without showing it", async () => {
    outsideAgentsHarness.emit(snapshot({ assistants: assistantsState() }));
    await mountAlertsWithHost();

    const alerts = page.getByTestId("assistant-alerts-section");
    await expect.element(alerts).toMatchTextContent("No web addresses yet.");
    await alerts.getByRole("button", { name: "Add a web address" }).click();
    const dialog = page.getByTestId("assistant-alert-dialog");
    await expect.element(dialog.getByTestId("assistant-alert-save")).toBeDisabled();
    await dialog.getByTestId("assistant-alert-url").fill(" http://10.0.0.5/hook ");
    await dialog.getByTestId("assistant-alert-authorization").fill("Bearer crsr_secret");
    await dialog.getByTestId("assistant-alert-kind-finished").click();
    await dialog.getByTestId("outside-agent-projects-some").click();
    await dialog.getByRole("checkbox", { name: "web" }).click();
    await dialog.getByTestId("assistant-alert-skip-viewed").click();

    // The server checks the address, and its refusal shows in its words.
    outsideAgentsHarness.client.alertTargetCreate.mockRejectedValueOnce({
      _tag: "OutsideAgentError",
      detail: "Alerts only go to https addresses.",
    });
    await dialog.getByTestId("assistant-alert-save").click();
    await expect
      .element(dialog.getByTestId("outside-agent-error"))
      .toHaveTextContent("Alerts only go to https addresses.");

    const added = alertTarget("target-new", {
      kinds: ["needs_you", "failed"],
      projectIds: [WEB],
      skipViewed: false,
      hasAuthorization: true,
    });
    outsideAgentsHarness.client.alertTargetCreate.mockResolvedValue({ targetId: added.targetId });
    await dialog.getByTestId("assistant-alert-url").fill("https://hooks.example.com/routines/abc");
    await dialog.getByTestId("assistant-alert-save").click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.alertTargetCreate).toHaveBeenLastCalledWith({
        url: "https://hooks.example.com/routines/abc",
        kinds: ["needs_you", "failed"],
        projectIds: [WEB],
        skipViewed: false,
        finishedWhenAsked: false,
        authorization: "Bearer crsr_secret",
      });
    });
    await expect.element(page.getByTestId("assistant-alert-dialog")).not.toBeInTheDocument();

    outsideAgentsHarness.emit(snapshot({ assistants: assistantsState({ alertTargets: [added] }) }));
    const row = alerts.getByTestId(`assistant-alert-row-${added.targetId}`);
    await expect.element(row.getByRole("heading", { name: "hooks.example.com" })).toBeVisible();
    await expect.element(row).toMatchTextContent("Needs you and failed · web · Nothing sent yet");

    // Edit says a header is set, never what it is, and can clear it. Finished
    // can come back for only the turns the user asks an agent to alert about.
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    await expect
      .element(dialog.getByTestId("assistant-alert-authorization-state"))
      .toHaveTextContent("Unchanged");
    expect(document.body.textContent).not.toContain("crsr_secret");
    await dialog.getByTestId("assistant-alert-authorization-clear").click();
    await expect
      .element(dialog.getByTestId("assistant-alert-finished-when-asked"))
      .not.toBeInTheDocument();
    await dialog.getByTestId("assistant-alert-kind-finished").click();
    await dialog.getByTestId("assistant-alert-finished-when-asked").click();
    await dialog.getByTestId("assistant-alert-save").click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.alertTargetUpdate).toHaveBeenCalledWith({
        targetId: added.targetId,
        url: added.url,
        kinds: ["needs_you", "finished", "failed"],
        projectIds: [WEB],
        skipViewed: false,
        finishedWhenAsked: true,
        authorization: { kind: "clear" },
      });
    });
    await expect.element(page.getByTestId("assistant-alert-dialog")).not.toBeInTheDocument();
    outsideAgentsHarness.emit(
      snapshot({
        assistants: assistantsState({
          alertTargets: [
            {
              ...added,
              kinds: ["needs_you", "finished", "failed"],
              finishedWhenAsked: true,
              hasAuthorization: false,
            },
          ],
        }),
      }),
    );
    await expect
      .element(row)
      .toMatchTextContent("Needs you, finished when you ask and failed · web · Nothing sent yet");
  });

  it("says how each web address is doing, sends a test, and turns one the receiver turned off back on", async () => {
    const refused = alertTarget("target-refused", {
      lastSentAt: new Date(Date.now() - 2 * 60_000 - 5_000).toISOString(),
      retrying: 2,
      refusedSince: new Date(Date.now() - 60_000).toISOString(),
      lastError: "The receiver answered 401.",
    });
    const gone = alertTarget("target-gone", {
      url: "https://alerts.example.org/in",
      kinds: ["needs_you"],
      state: "gone",
    });
    outsideAgentsHarness.emit(
      snapshot({ assistants: assistantsState({ alertTargets: [refused, gone] }) }),
    );
    outsideAgentsHarness.client.alertTargetTest.mockResolvedValue({
      outcome: "refused",
      status: 401,
      detail: "The receiver answered 401. Check the Authorization header.",
    });
    mounted = await renderWithTestRouter(
      <TestAppProviders>
        <ToastProvider>
          <AlertsSettingsPanel />
        </ToastProvider>
      </TestAppProviders>,
    );

    const refusedRow = page.getByTestId(`assistant-alert-row-${refused.targetId}`);
    await expect
      .element(refusedRow)
      .toMatchTextContent(
        "Needs you, finished and failed · All projects · Last sent 2m ago · retrying 2",
      );
    await expect
      .element(page.getByTestId(`assistant-alert-warning-${refused.targetId}`))
      .toHaveTextContent("Refused by the receiver. The receiver answered 401.");
    await refusedRow.getByRole("button", { name: "Send a test" }).click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.alertTargetTest).toHaveBeenCalledWith({
        targetId: refused.targetId,
      });
    });
    await expect.element(page.getByText("Couldn't send a test")).toBeVisible();
    await expect
      .element(page.getByText("The receiver answered 401. Check the Authorization header."))
      .toBeVisible();

    const goneRow = page.getByTestId(`assistant-alert-row-${gone.targetId}`);
    await expect
      .element(goneRow.getByRole("heading", { name: "alerts.example.org" }))
      .toBeVisible();
    await expect.element(goneRow).toMatchTextContent("Needs you · All projects");
    await expect
      .element(page.getByTestId(`assistant-alert-warning-${gone.targetId}`))
      .toHaveTextContent("Turned off by the receiver");
    await expect
      .element(goneRow.getByRole("button", { name: "Send a test" }))
      .not.toBeInTheDocument();
    await goneRow.getByRole("button", { name: "Turn on" }).click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.alertTargetSetOn).toHaveBeenCalledWith({
        targetId: gone.targetId,
        on: true,
      });
    });
    await expect.element(goneRow).toMatchTextContent("Needs you · All projects · Nothing sent yet");
    await expect
      .element(page.getByTestId(`assistant-alert-warning-${gone.targetId}`))
      .not.toBeInTheDocument();
  });

  it("shows a subscription an assistant made with who added it and when it renews, and only removes it", async () => {
    const dots = assistantConnection("connection-dots", { name: "dots", assistant: "chatgpt" });
    const url = "https://chatgpt.com/api/mcp/events/abc?id=1";
    const expiresAt = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const subscription = alertTarget("target-subscription", {
      url,
      kinds: ["finished"],
      projectIds: [WEB],
      addedBy: { connectionId: dots.connectionId, name: dots.name },
      expiresAt,
    });
    outsideAgentsHarness.emit(
      snapshot({
        connections: [dots],
        assistants: assistantsState({ alertTargets: [subscription] }),
      }),
    );
    await mountAlertsWithHost();

    const row = page.getByTestId(`assistant-alert-row-${subscription.targetId}`);
    await expect
      .element(row.getByRole("heading", { name: "chatgpt.com/api/mcp/events/abc" }))
      .toHaveAttribute("title", url);
    await expect
      .element(row)
      .toMatchTextContent(
        `Added by dots · Finished · web · Nothing sent yet · Renews by ${formatDateAndTime(expiresAt, "locale")}`,
      );
    await expect.element(row.getByTestId("assistant-mark-chatgpt")).toBeInTheDocument();
    expect(
      row
        .getByRole("button")
        .elements()
        .map((button) => button.textContent),
    ).toEqual(["Remove"]);

    await row.getByRole("button", { name: "Remove" }).click();
    await expect.element(page.getByText("Remove this subscription?")).toBeVisible();
    await expect
      .element(
        page.getByText(
          "dots can subscribe again while it's connected. Remove the assistant to stop it for good.",
        ),
      )
      .toBeVisible();
    await page.getByTestId("assistant-alert-remove-confirm").click();
    await vi.waitFor(() => {
      expect(outsideAgentsHarness.client.alertTargetRemove).toHaveBeenCalledWith({
        targetId: subscription.targetId,
      });
    });
    await expect.element(row).not.toBeInTheDocument();
  });
});

describe("Settings search", () => {
  let mounted: Awaited<ReturnType<typeof render>> | null = null;

  beforeEach(async () => {
    resetServerStateForTests();
    await __resetLocalApiForTests();
    localStorage.clear();
    useSettingsSearchStore.getState().clear();
  });

  afterEach(async () => {
    await mounted?.unmount().catch(() => {});
    mounted = null;
    useSettingsSearchStore.getState().clear();
    Reflect.deleteProperty(window, "nativeApi");
    await resetTestPage();
    resetServerStateForTests();
    await __resetLocalApiForTests();
  });

  it("finds settings, changes one where it stands, narrows from the menu and opens the page at a setting", async () => {
    window.nativeApi = {
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings: vi.fn(async (patch: object) => patch),
        subscribeClientSettings: () => () => undefined,
      },
      server: { updateSettings: vi.fn().mockResolvedValue(DEFAULT_SERVER_SETTINGS) },
    } as unknown as LocalApi;
    setServerConfigSnapshot(createBaseServerConfig());

    // Stands in for the settings layout: the menu, the results while there is
    // a query, and the page with its place arrival.
    function ResultsWhileSearching() {
      return useSettingsSearchActive() ? <SettingsSearchResultsBody /> : null;
    }
    function SettingsPage({ children }: { children: ReactNode }) {
      usePlaceArrival();
      return children;
    }
    const rootRoute = createRootRoute({
      component: () => (
        <TestAppProviders>
          <SidebarProvider>
            <SettingsSidebarNav pathname="/settings/general" />
            <ResultsWhileSearching />
            <Outlet />
          </SidebarProvider>
        </TestAppProviders>
      ),
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([
        createRoute({
          getParentRoute: () => rootRoute,
          path: "/settings/general",
          component: () => (
            <SettingsPage>
              <GeneralSettingsPanel />
            </SettingsPage>
          ),
        }),
        createRoute({
          getParentRoute: () => rootRoute,
          path: "/settings/appearance",
          component: () => (
            <SettingsPage>
              <AppearanceSettingsPanel />
            </SettingsPage>
          ),
        }),
        createRoute({
          getParentRoute: () => rootRoute,
          path: "/settings/archived",
          component: () => <div>Archives page</div>,
        }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/settings/general"] }),
    });
    mounted = await render(<RouterProvider router={router} />);

    const field = page.getByRole("textbox", { name: "Search settings" });
    await field.fill("wrap");
    const results = page.getByTestId("settings-search-results");
    await expect.element(results).toBeInTheDocument();
    await expect
      .element(page.getByText("4 matches for “wrap”.", { exact: false }))
      .toBeInTheDocument();

    // A result is the setting's own switch: it changes the setting the page shows too.
    const resultSwitch = results.getByRole("switch", { name: "Wrap diff lines by default" });
    const pageSwitch = () =>
      document.querySelector<HTMLElement>(
        '[data-place="general.wrapDiffLines"]:not([data-testid="settings-search-results"] *) [role="switch"]',
      );
    const before = resultSwitch.element().getAttribute("aria-checked");
    await resultSwitch.click();
    await vi.waitFor(() => {
      expect(resultSwitch.element().getAttribute("aria-checked")).not.toBe(before);
      expect(pageSwitch()?.getAttribute("aria-checked")).not.toBe(before);
    });

    // The menu keeps every section; one with matches narrows the results to itself.
    const menuButton = (label: string) =>
      page.elementLocator(
        [...document.querySelectorAll<HTMLElement>('[data-sidebar="menu-button"]')].find((button) =>
          button.textContent?.startsWith(label),
        )!,
      );
    expect(menuButton("Threads").element().textContent).toBe("Threads3");
    await menuButton("Threads").click();
    await expect
      .element(page.getByText("3 of 4 matches for “wrap”, in Threads.", { exact: false }))
      .toBeInTheDocument();

    // One without matches leaves the search for its page.
    await menuButton("Archives").click();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/settings/archived"));
    expect(useSettingsSearchStore.getState().query).toBe("");

    // The line under a result opens its page at the setting, highlighted there.
    await router.navigate({ to: "/settings/general" });
    await field.fill("font size");
    await page.getByRole("button", { name: "Open General › Terminal" }).click();
    await vi.waitFor(() => {
      expect(router.state.location.hash).toContain("place=general.terminalTextSize");
      expect(
        document.querySelector('[data-place="general.terminalTextSize"] > .place-arrival-overlay'),
      ).not.toBeNull();
    });
    expect(document.querySelector('[data-testid="settings-search-results"]')).toBeNull();

    // An address saved before themes left General goes on to Appearance, and arrives.
    await router.navigate({ to: "/settings/general", hash: "place=general.theme&n=99" });
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/appearance");
      expect(
        document.querySelector('[data-place="appearance.theme"] > .place-arrival-overlay'),
      ).not.toBeNull();
    });
    // Leaving it through the menu stays left.
    await menuButton("General").click();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/settings/general"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(router.state.location.pathname).toBe("/settings/general");
  });
});

describe("Settings search rows", () => {
  beforeEach(async () => {
    useCodeSettingsScopeStore.getState().clear();
    resetServerStateForTests();
    await __resetLocalApiForTests();
    resetSourceControlDiscoveryStateForTests();
    localStorage.clear();
  });

  afterEach(async () => {
    Reflect.deleteProperty(window, "nativeApi");
    Reflect.deleteProperty(window, "desktopBridge");
    await resetTestPage();
    resetServerStateForTests();
    await __resetLocalApiForTests();
  });

  it("resolves active paired-computer capabilities for Settings Search on hosted phone", async () => {
    const linuxEnvId = EnvironmentId.make("environment-phone-linux");
    const legacyEnvId = EnvironmentId.make("environment-phone-legacy");
    const baseConfig = createBaseServerConfig();
    const linuxDescriptor = {
      ...baseConfig.environment,
      environmentId: linuxEnvId,
      label: "Linux Box",
      platform: { os: "linux" as const, arch: "x64" as const },
      capabilities: {
        repositoryIdentity: true,
        customWorktreesDirectory: true,
        automaticWorktreeCleanup: true,
        sourceControlAgentGitRules: true,
        projectContext: true,
        outsideAgents: true,
        devices: true,
      },
    };
    const linuxConfig: ServerConfig = {
      ...baseConfig,
      environment: linuxDescriptor,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        agentGitBlockAiTrailers: false,
      },
    };
    const legacyDescriptor = {
      ...baseConfig.environment,
      environmentId: legacyEnvId,
      label: "Legacy Box",
      platform: { os: "linux" as const, arch: "x64" as const },
      capabilities: {
        repositoryIdentity: true,
      },
    };
    const legacyConfig: ServerConfig = {
      ...baseConfig,
      environment: legacyDescriptor,
      settings: DEFAULT_SERVER_SETTINGS,
    };

    const updateLinuxSettings = vi.fn(async (patch: Partial<typeof DEFAULT_SERVER_SETTINGS>) => ({
      ...linuxConfig.settings,
      ...patch,
    }));

    let shown: ((id: SettingsPlaceSearchId) => boolean) | null = null;
    function ReadShown() {
      shown = useSettingsPlaceShown();
      return null;
    }

    let mounted: Awaited<ReturnType<typeof renderWithTestRouter>> | null = null;
    try {
      // Simulate hosted-static phone mode: no primary descriptor, only paired saved computers.
      resetPrimaryEnvironmentDescriptorForTests();
      setServerConfigSnapshot(linuxConfig);
      useStore.setState({ environmentStateById: {}, activeEnvironmentId: linuxEnvId });
      savedComputersHarness.setRegistry(linuxEnvId, {
        environmentId: linuxEnvId,
        label: "Linux Box",
      });
      savedComputersHarness.setRegistry(legacyEnvId, {
        environmentId: legacyEnvId,
        label: "Legacy Box",
      });
      savedComputersHarness.patchRuntime(linuxEnvId, {
        connectionState: "connected",
        authState: "authenticated",
        descriptor: linuxDescriptor,
        serverConfig: linuxConfig,
        serverConfigStale: false,
        serverConfigStreamVersion: 1,
      });
      savedComputersHarness.patchRuntime(legacyEnvId, {
        connectionState: "connected",
        authState: "authenticated",
        descriptor: legacyDescriptor,
        serverConfig: legacyConfig,
        serverConfigStale: false,
        serverConfigStreamVersion: 1,
      });
      __setEnvironmentApiOverrideForTests(linuxEnvId, {
        settings: { update: updateLinuxSettings },
      } as unknown as EnvironmentApi);
      projectContextHarness.connections.set(linuxEnvId, {
        environmentId: linuxEnvId,
        client: {
          server: {
            discoverSourceControl: vi.fn(async () => ({
              versionControlSystems: [],
              sourceControlProviders: [],
            })),
            getSourceControlSetup: vi.fn(async () => ({
              tools: [],
              githubAuth: {
                status: "idle" as const,
                verificationUrl: null,
                userCode: null,
                message: null,
              },
            })),
          },
        },
      });

      useSettingsSearchStore.getState().setQuery("co-author");
      mounted = await renderWithTestRouter(
        <TestAppProviders>
          <SettingsAvailabilityProvider
            surface="phone"
            host={{ searchActive: true, searchSession: 1 }}
          >
            <ReadShown />
            <SettingsSearchResultsBody />
            <SourceControlSettingsPanel surface="phone" />
            <CommitsSettingsPanel surface="phone" />
            <WorktreesSettingsPanel surface="phone" />
          </SettingsAvailabilityProvider>
        </TestAppProviders>,
      );

      await vi.waitFor(() => {
        expect(shown?.("sourceControl.worktreesDirectory")).toBe(true);
        expect(shown?.("sourceControl.autoCleanupWorktrees")).toBe(true);
        expect(shown?.("sourceControl.autoCleanupWorktreesDeleteBranch")).toBe(true);
        expect(shown?.("sourceControl.agentGitRules")).toBe(true);
        expect(shown?.("sourceControl.agentGitCommits")).toBe(true);
        expect(shown?.("sourceControl.agentGitTrailers")).toBe(true);
        expect(shown?.("instructions.notesMode")).toBe(true);
        // Phone-excluded sections stay hidden even when the paired computer supports them.
        expect(shown?.("connections.agents")).toBe(false);
        expect(shown?.("settings.devices")).toBe(false);
      });

      // Settings Search and the three Code pages agree on every live row of theirs on phone.
      const codePages = new Set<string>([
        "settings.sourceControl",
        "settings.commits",
        "settings.worktrees",
      ]);
      const scLiveRows = Object.entries(SETTINGS_ROWS).flatMap(([id, entry]) =>
        entry.kind === "live" && codePages.has(placePage(id as SettingsRowPlaceId).id)
          ? [id as SettingsRowPlaceId]
          : [],
      );
      await vi.waitFor(() => {
        for (const id of scLiveRows) {
          const drawnOnPage =
            document.querySelector(
              `[data-place="${id}"]:not([data-testid="settings-search-results"] *)`,
            ) !== null;
          expect(drawnOnPage, id).toBe(shown!(id));
        }
      });

      // Live search result on phone updates the paired computer's server settings.
      const results = page.getByTestId("settings-search-results");
      await expect.element(results).toBeInTheDocument();
      const trailerSwitch = results.getByRole("switch", { name: "Block AI co-author trailers" });
      await expect.element(trailerSwitch).toBeVisible();
      await trailerSwitch.click();
      await vi.waitFor(() =>
        expect(updateLinuxSettings).toHaveBeenCalledWith({ agentGitBlockAiTrailers: true }),
      );

      // Disconnecting or syncing a stale config hides capability-gated rows so
      // offline or stale computers are not offered as live controls in Search.
      savedComputersHarness.patchRuntime(linuxEnvId, {
        connectionState: "disconnected",
      });
      await vi.waitFor(() => {
        expect(shown?.("sourceControl.worktreesDirectory")).toBe(false);
        expect(shown?.("sourceControl.autoCleanupWorktrees")).toBe(false);
        expect(shown?.("sourceControl.autoCleanupWorktreesDeleteBranch")).toBe(false);
        expect(shown?.("sourceControl.agentGitRules")).toBe(false);
        expect(shown?.("sourceControl.agentGitCommits")).toBe(false);
        expect(shown?.("sourceControl.agentGitTrailers")).toBe(false);
        expect(shown?.("instructions.notesMode")).toBe(false);
      });

      savedComputersHarness.patchRuntime(linuxEnvId, {
        connectionState: "connected",
        serverConfigStale: true,
      });
      await vi.waitFor(() => {
        expect(shown?.("sourceControl.worktreesDirectory")).toBe(false);
        expect(shown?.("instructions.notesMode")).toBe(false);
      });

      savedComputersHarness.patchRuntime(linuxEnvId, {
        connectionState: "connected",
        serverConfigStale: false,
      });
      await vi.waitFor(() => {
        expect(shown?.("sourceControl.worktreesDirectory")).toBe(true);
        expect(shown?.("instructions.notesMode")).toBe(true);
      });

      // Unpairing clears activeEnvironmentId before the server config mirror clears;
      // capabilities must disappear on that render instead of leaking from the mirror.
      useStore.setState({ activeEnvironmentId: null });
      await vi.waitFor(() => {
        expect(shown?.("sourceControl.worktreesDirectory")).toBe(false);
        expect(shown?.("sourceControl.agentGitRules")).toBe(false);
        expect(shown?.("instructions.notesMode")).toBe(false);
      });

      // Switching the active computer to an older server hides capability-gated rows immediately,
      // even before appServerConfig catches up from the previous computer.
      useStore.setState({ activeEnvironmentId: legacyEnvId });
      await vi.waitFor(() => {
        expect(shown?.("sourceControl.worktreesDirectory")).toBe(false);
        expect(shown?.("sourceControl.autoCleanupWorktrees")).toBe(false);
        expect(shown?.("sourceControl.autoCleanupWorktreesDeleteBranch")).toBe(false);
        expect(shown?.("sourceControl.agentGitRules")).toBe(false);
        expect(shown?.("sourceControl.agentGitCommits")).toBe(false);
        expect(shown?.("sourceControl.agentGitTrailers")).toBe(false);
        expect(shown?.("instructions.notesMode")).toBe(false);
      });
    } finally {
      useSettingsSearchStore.getState().clear();
      if (mounted) await mounted.unmount();
      savedComputersHarness.reset();
      projectContextHarness.reset();
      __resetEnvironmentApiOverridesForTests();
      useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
      resetPrimaryEnvironmentDescriptorForTests();
    }
  });
});

describe("Settings pages in the Settings layout", () => {
  const environmentId = createBaseServerConfig().environment.environmentId;
  const API = ProjectId.make("project-api");
  let mounted: Awaited<ReturnType<typeof render>> | null = null;
  let updateSettings = vi.fn<(patch: object) => Promise<object>>();
  let updateClientSettings = vi.fn<(patch: object) => Promise<object>>();

  /** This computer, with project overrides and the worktree capabilities the Code tabs gate on. */
  function codeConfig(settings: Partial<ServerConfig["settings"]> = {}): ServerConfig {
    const base = createBaseServerConfig();
    return {
      ...base,
      environment: {
        ...base.environment,
        capabilities: {
          ...base.environment.capabilities,
          sourceControlProjectOverrides: true,
          customWorktreesDirectory: true,
          automaticWorktreeCleanup: true,
        },
      },
      settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
    };
  }

  function setUp(config: ServerConfig) {
    updateSettings = vi.fn(async (patch: object) => ({ ...config.settings, ...patch }));
    updateClientSettings = vi.fn(async (patch: object) => patch);
    window.nativeApi = {
      dialogs: { confirm: vi.fn(async () => true) },
      persistence: {
        getClientSettings: vi.fn().mockResolvedValue(null),
        updateClientSettings,
        subscribeClientSettings: () => () => undefined,
      },
      server: {
        updateSettings,
        discoverSourceControl: async (): Promise<SourceControlDiscoveryResult> => ({
          versionControlSystems: [],
          sourceControlProviders: [],
        }),
        getSourceControlSetup: async () => ({
          tools: [],
          githubAuth: { status: "idle", verificationUrl: null, userCode: null, message: null },
        }),
      },
      shell: { openExternal: vi.fn(async () => {}) },
    } as unknown as LocalApi;
    writePrimaryEnvironmentDescriptor(config.environment);
    setServerConfigSnapshot(config);
    // The layout follows this computer's dictation status for Settings search.
    __setEnvironmentApiOverrideForTests(environmentId, {
      dictation: { subscribeStatus: () => () => undefined },
    } as unknown as EnvironmentApi);
  }

  function syncProjects() {
    useStore.getState().syncServerShellSnapshot(
      {
        snapshotSequence: 1,
        projects: [
          {
            id: API,
            kind: "workspace",
            title: "api-service",
            workspaceRoot: "/repo/api-service",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-23T00:00:00.000Z",
            updatedAt: "2026-10-23T00:00:00.000Z",
          },
        ],
        threads: [],
        updatedAt: "2026-10-23T00:00:00.000Z",
      },
      environmentId,
    );
  }

  /**
   * The real Settings layout (routes/settings.tsx) with its pages, under a
   * home page to leave it for. The layout owns Restore defaults, place
   * arrival and forgetting the Code tabs' pick when Settings closes.
   */
  async function renderSettingsApp(
    initialEntry: string,
    { hostedStatic = false }: { readonly hostedStatic?: boolean } = {},
  ) {
    const rootRoute = createRootRouteWithContext<{
      authGateState: { status: "authenticated" | "hosted-static" };
    }>()({
      component: () => (
        <TestAppProviders>
          <SidebarProvider>
            <TitleRow>
              <Outlet />
            </TitleRow>
          </SidebarProvider>
        </TestAppProviders>
      ),
    });
    const settingsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings",
      component: SettingsLayoutRoute.options.component as never,
    });
    const settingsPage = (
      path: string,
      route: {
        readonly options: { readonly component?: unknown; readonly validateSearch?: unknown };
      },
    ) =>
      createRoute({
        getParentRoute: () => settingsRoute,
        path,
        component: route.options.component as never,
        ...(route.options.validateSearch === undefined
          ? {}
          : { validateSearch: route.options.validateSearch as never }),
      }) as unknown as AnyRoute;
    const router = createRouter({
      routeTree: rootRoute.addChildren([
        createRoute({
          getParentRoute: () => rootRoute,
          path: "/",
          component: () => <p>Threads home</p>,
        }),
        settingsRoute.addChildren([
          settingsPage("/", SettingsIndexRoute),
          settingsPage("general", SettingsGeneralRoute),
          settingsPage("threads", SettingsThreadsRoute),
          settingsPage("browser", SettingsBrowserRoute),
          settingsPage("source-control", SettingsSourceControlRoute),
          settingsPage("commits", SettingsCommitsRoute),
          settingsPage("worktrees", SettingsWorktreesRoute),
        ]),
      ]),
      history: createMemoryHistory({ initialEntries: [initialEntry] }),
      context: { authGateState: { status: hostedStatic ? "hosted-static" : "authenticated" } },
    });
    mounted = await render(<RouterProvider router={router} />);
    return router;
  }

  /** The window's title row, where a page's controls (Restore defaults) go at desktop width. */
  function TitleRow({ children }: { readonly children: ReactNode }) {
    const [slot, setSlot] = useState<HTMLElement | null>(null);
    return (
      <>
        <div ref={setSlot} className="flex h-10" />
        <TitleBarSlotContext value={slot}>{children}</TitleBarSlotContext>
      </>
    );
  }

  const scopeTrigger = () => page.getByTestId("source-control-scope-trigger");
  const arrivedAt = (place: string) =>
    document.querySelector(`[data-place="${place}"] > .place-arrival-overlay`) !== null;

  beforeEach(async () => {
    resetServerStateForTests();
    await __resetLocalApiForTests();
    resetSourceControlDiscoveryStateForTests();
    localStorage.clear();
    useSettingsSearchStore.getState().clear();
    useCodeSettingsScopeStore.getState().clear();
  });

  afterEach(async () => {
    await mounted?.unmount().catch(() => {});
    mounted = null;
    Reflect.deleteProperty(window, "nativeApi");
    useSettingsSearchStore.getState().clear();
    useCodeSettingsScopeStore.getState().clear();
    await resetTestPage();
    __resetEnvironmentApiOverridesForTests();
    useStore.setState({ environmentStateById: {}, activeEnvironmentId: null });
    resetPrimaryEnvironmentDescriptorForTests();
    resetServerStateForTests();
    await __resetLocalApiForTests();
  });

  it("keeps the computer or project picked on one Code tab on the others, and forgets it once Settings closes", async () => {
    setUp(codeConfig());
    syncProjects();
    const router = await renderSettingsApp("/settings/commits");

    await expect.element(scopeTrigger()).toHaveTextContent("This computer");
    await scopeTrigger().click();
    await page.getByTestId(`source-control-scope-project-${API}`).click();
    await expect.element(scopeTrigger()).toHaveTextContent("api-service");

    // Worktrees opens on the project: its project rows, no computer-only ones.
    await router.navigate({ to: "/settings/worktrees" });
    await expect
      .element(page.getByRole("heading", { name: "New worktrees", exact: true }))
      .toBeVisible();
    await expect.element(scopeTrigger()).toHaveTextContent("api-service");
    await expect.element(page.getByText("New worktrees from")).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Worktrees directory" }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("heading", { name: "Cleanup", exact: true }))
      .not.toBeInTheDocument();

    // Source Control picks only a computer, and leaves the project picked.
    await router.navigate({ to: "/settings/source-control" });
    await expect.element(page.getByRole("heading", { name: "Version control" })).toBeVisible();
    await router.navigate({ to: "/settings/commits" });
    await expect.element(scopeTrigger()).toHaveTextContent("api-service");

    // Closing Settings forgets the pick: it opens on this computer again.
    await router.navigate({ to: "/" });
    await expect.element(page.getByText("Threads home")).toBeVisible();
    expect(useCodeSettingsScopeStore.getState().choice).toBeNull();
    await router.navigate({ to: "/settings/commits" });
    await expect.element(scopeTrigger()).toHaveTextContent("This computer");
  });

  it("moves an old Source Control address on to Commits with its computer and project, and arrives", async () => {
    setUp(codeConfig({ sourceControlProjectOverrides: { [API]: { branchPrefix: "api/" } } }));
    syncProjects();
    const router = await renderSettingsApp(
      `/settings/source-control?environment=${environmentId}&project=%2Frepo%2Fapi-service#place=sourceControl.branchPrefix&n=1`,
    );

    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/commits");
      expect(router.state.location.search).toEqual({
        environment: environmentId,
        project: "/repo/api-service",
      });
    });
    await expect.element(scopeTrigger()).toHaveTextContent("api-service");
    await expect.element(page.getByRole("textbox", { name: "Branch prefix" })).toHaveValue("api/");
    await vi.waitFor(() => expect(arrivedAt("sourceControl.branchPrefix")).toBe(true));
  });

  it("keeps a project-only address's project through the hop to Commits, for projects that load late", async () => {
    setUp(codeConfig({ sourceControlProjectOverrides: { [API]: { branchPrefix: "api/" } } }));
    const router = await renderSettingsApp(
      "/settings/source-control?project=%2Frepo%2Fapi-service#place=sourceControl.branchPrefix&n=1",
    );

    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/commits");
      expect(router.state.location.search).toEqual({ project: "/repo/api-service" });
    });
    await expect.element(page.getByText("Loading project settings...")).toBeVisible();

    syncProjects();
    await expect.element(scopeTrigger()).toHaveTextContent("api-service");
    await expect.element(page.getByRole("textbox", { name: "Branch prefix" })).toHaveValue("api/");
    await vi.waitFor(() => expect(arrivedAt("sourceControl.branchPrefix")).toBe(true));
  });

  it("arrives at Cleanup from a project's thread on this computer's Worktrees, where it shows", async () => {
    setUp(codeConfig());
    syncProjects();
    await renderSettingsApp(
      `/settings/worktrees?environment=${environmentId}&project=%2Frepo%2Fapi-service#place=worktrees.cleanup&n=1`,
    );

    await expect.element(scopeTrigger()).toHaveTextContent("This computer");
    await expect.element(page.getByRole("heading", { name: "Cleanup", exact: true })).toBeVisible();
    await vi.waitFor(() => expect(arrivedAt("worktrees.cleanup")).toBe(true));
  });

  it("restores from General only General's settings, Sending while an agent works among them", async () => {
    // A Threads setting differs from its default; General's button doesn't see it.
    setUp(codeConfig({ continueAfterRestart: !DEFAULT_SERVER_SETTINGS.continueAfterRestart }));
    await renderSettingsApp("/settings/general");

    const restore = page.getByRole("button", { name: "Restore defaults" });
    await expect.element(restore).toBeDisabled();

    const sending = page.getByRole("combobox", { name: "Sending while an agent works" });
    await sending.click();
    await page.getByRole("option", { name: "Send when done" }).click();
    await expect.element(sending).toHaveTextContent("Send when done");
    await expect.element(restore).toBeEnabled();

    await restore.click();
    await vi.waitFor(() =>
      expect(updateClientSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({ followUpDelivery: "steer" }),
      ),
    );
    await expect
      .element(page.getByRole("combobox", { name: "Sending while an agent works" }))
      .toHaveTextContent("Steer now");
    for (const [patch] of updateSettings.mock.calls) {
      expect(patch).not.toHaveProperty("continueAfterRestart");
    }
  });

  it("restores from Threads a branch New worktrees from kept after a switch back to Default", async () => {
    setUp(codeConfig({ newWorktreeBase: { from: "default", branch: "develop" } }));
    await renderSettingsApp("/settings/threads");

    const restore = page.getByRole("button", { name: "Restore defaults" });
    await expect.element(restore).toBeEnabled();
    await restore.click();
    await vi.waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({ newWorktreeBase: { from: "default", branch: "" } }),
      ),
    );
  });
});

describe("AppearanceSettingsPanel", () => {
  afterEach(async () => {
    rememberSystemPair(null);
    chooseTheme({ kind: "builtin", id: "light" });
    setBackdropStatus(null);
    localStorage.clear();
    await resetTestPage();
    resetServerStateForTests();
    await __resetLocalApiForTests();
  });

  it("switches to System with a light theme of the user's, names both on its tile, and resets to plain System", async () => {
    setServerConfigSnapshot(createBaseServerConfig());
    let activeName: string | null = null;
    let committedKind: string | null = null;
    function ReadTheme() {
      activeName = useActiveTheme().manifest?.name ?? null;
      committedKind = useThemeChoice().kind;
      return null;
    }
    await renderWithTestRouter(
      <TestAppProviders>
        <ReadTheme />
        <AppearanceSettingsPanel />
      </TestAppProviders>,
    );
    const systemTile = () =>
      document.querySelector<HTMLElement>('[data-theme-tile="builtin:system"]');
    const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    const [shown, other] = dark ? (["Dark", "Light"] as const) : (["Light", "Dark"] as const);
    const starter = dark ? "Tokyo Rain" : "Meadow";
    // A first visit: plain Light and Dark, marked Default, and said to be changeable.
    await expect
      .element(page.getByText("Plain Light and Dark for now.", { exact: false }))
      .toBeInTheDocument();

    await page.getByRole("combobox", { name: `${shown} theme for System` }).click();
    await page.getByRole("option", { name: starter }).click();
    await vi.waitFor(() => expect(activeName).toBe(starter));
    expect(committedKind).toBe("pair");
    const named = dark ? `${other} and ${starter}` : `${starter} and ${other}`;
    await vi.waitFor(() => expect(systemTile()?.textContent).toContain(named));
    expect(systemTile()?.getAttribute("aria-pressed")).toBe("true");

    // The gallery marks it, and a theme's options set the other side.
    const starterTile = await vi.waitUntil(() =>
      document.querySelector<HTMLElement>(
        `[data-theme-tile="starter:${dark ? "tokyo-rain" : "meadow"}"]`,
      ),
    );
    await vi.waitFor(() => expect(starterTile.textContent).toContain("System"));
    const otherStarter = dark ? "Meadow" : "Tokyo Rain";
    await page.getByRole("button", { name: `${otherStarter} options` }).click();
    await page
      .getByRole("menuitem", { name: `Use when my computer is ${other.toLowerCase()}` })
      .click();
    await vi.waitFor(() =>
      expect(systemTile()?.textContent).toContain(
        dark ? `${otherStarter} and ${starter}` : `${starter} and ${otherStarter}`,
      ),
    );

    await page.getByRole("button", { name: "Reset System themes to default" }).click();
    await vi.waitFor(() => expect(committedKind).toBe("builtin"));
    expect(activeName).toBeNull();
    expect(systemTile()?.textContent).toContain("Light or dark with your computer");
  });
});

describe("ProviderSettingsPanel suggestions", () => {
  beforeEach(async () => {
    resetAppAtomRegistryForTests();
    resetServerStateForTests();
    await __resetLocalApiForTests();
    await resetTestPage();
  });

  afterEach(async () => {
    Reflect.deleteProperty(window, "nativeApi");
    await resetTestPage();
    resetServerStateForTests();
    await __resetLocalApiForTests();
  });

  it("auto-opens a provider row to Configuration when arriving via a suggestion place link", async () => {
    const baseConfig = createBaseServerConfig();
    setServerConfigSnapshot({
      ...baseConfig,
      settings: {
        ...baseConfig.settings,
        providers: {
          ...baseConfig.settings.providers,
          opencode: { ...baseConfig.settings.providers.opencode, enabled: true },
        },
      },
    });

    await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
      "/#place=providers.codexSuggestions&n=1",
    );

    const codexSwitch = page.getByRole("switch", { name: "Codex suggestions" });
    await expect.element(codexSwitch).toBeInTheDocument();
    await expect.element(codexSwitch).toBeChecked();

    await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
      "/#place=providers.opencodeSuggestions&n=2",
    );

    const opencodeSwitch = page.getByRole("switch", { name: "OpenCode suggestions" });
    await expect.element(opencodeSwitch).toBeInTheDocument();
    await expect.element(opencodeSwitch).toBeChecked();
  });

  it("opens the Claude card's Configuration on arrival at Claude Code Mode", async () => {
    setServerConfigSnapshot(createBaseServerConfig());

    await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
      "/#place=threads.claudeCodeMode&n=1",
    );

    await expect
      .element(page.getByRole("switch", { name: "Enable Claude Code Mode" }))
      .toBeVisible();
    await expect.element(page.getByRole("switch", { name: "Claude suggestions" })).toBeVisible();
    expect(document.querySelectorAll('[data-place="providers.claude"]')).toHaveLength(1);
  });

  it("emits Claude row place anchors only on the designated Claude account card", async () => {
    const workId = ProviderInstanceId.make("claudeAgent_work_ab12cd");
    const baseConfig = createBaseServerConfig();
    const defaultClaude = createClaudeProvider();
    setServerConfigSnapshot({
      ...baseConfig,
      settings: {
        ...baseConfig.settings,
        providerInstances: {
          ...baseConfig.settings.providerInstances,
          [workId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: "Work",
            accentColor: "#16a34a",
            enabled: true,
            config: { accountFolder: "/state/accounts/claudeAgent_work_ab12cd" },
          },
        },
      },
      providers: [
        {
          ...defaultClaude,
          instanceId: workId,
          displayName: "Work",
          accentColor: "#16a34a",
        },
        defaultClaude,
      ],
    });

    await renderWithTestRouter(
      <TestAppProviders>
        <ProviderSettingsPanel />
      </TestAppProviders>,
      "/#place=threads.claudeCodeMode&n=1",
    );

    // Open the non-default Claude account's Configuration tab too.
    await openProviderDetails("Claude · Work", workId);
    const workRow = document.querySelector<HTMLElement>(`[data-provider-instance-id="${workId}"]`);
    expect(workRow).not.toBeNull();
    await page.elementLocator(workRow!).getByRole("button", { name: "Configuration" }).click();

    await vi.waitFor(() => {
      expect(document.querySelectorAll('[aria-label="Enable Claude Code Mode"]')).toHaveLength(2);
    });

    const claudeSections = document.querySelectorAll('[data-place="providers.claude"]');
    const workflowRows = document.querySelectorAll('[data-place="threads.claudeWorkflowSize"]');
    const codeModeRows = document.querySelectorAll('[data-place="threads.claudeCodeMode"]');
    expect(claudeSections).toHaveLength(1);
    expect(workflowRows).toHaveLength(1);
    expect(codeModeRows).toHaveLength(1);
    expect(claudeSections[0]!.contains(workflowRows[0]!)).toBe(true);
    expect(claudeSections[0]!.contains(codeModeRows[0]!)).toBe(true);
    expect(workRow!.contains(codeModeRows[0]!)).toBe(false);
  });
});

describe("ExtensionsSettingsPanel multi-provider support", () => {
  let envId: EnvironmentId;

  beforeEach(async ({ task }) => {
    // A previous test's machine can still have a fresh list in the shared cache.
    envId = EnvironmentId.make(`env-ext-local-${task.id}`);
    resetAppAtomRegistryForTests();
    resetServerStateForTests();
    __resetEnvironmentApiOverridesForTests();
    await __resetLocalApiForTests();
    await resetTestPage();
    writePrimaryEnvironmentDescriptor({
      environmentId: envId,
      label: "This device",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.11.0",
      capabilities: { repositoryIdentity: true },
    });
  });

  afterEach(async () => {
    // Unmount the page before clearing the registry its provider icons still read.
    await resetTestPage();
    useStore.getState().removeEnvironmentState(envId);
    __resetEnvironmentApiOverridesForTests();
    resetPrimaryEnvironmentDescriptorForTests();
    savedComputersHarness.reset();
    resetServerStateForTests();
    await __resetLocalApiForTests();
  });

  it("lists all enabled providers, hides unsupported plugin controls, and renders shared-path skills across providers", async () => {
    const sharedSkillPath = "/Users/will/claude-dotfiles/skills/gemini-frontend-design/SKILL.md";
    const providers: ReadonlyArray<ServerProvider> = [
      { ...createOutdatedProvider("codex"), displayName: "Codex" },
      { ...createOutdatedProvider("claudeAgent"), displayName: "Claude" },
      { ...createOutdatedProvider("antigravity"), displayName: "Antigravity" },
      { ...createOutdatedProvider("grok"), displayName: "Grok" },
      { ...createOutdatedProvider("cursor"), displayName: "Cursor" },
    ];
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      providers,
    });

    const fullInventory = {
      generatedAt: "2026-11-24T12:00:00.000Z",
      instructionFiles: [],
      providers: [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          status: "ready" as const,
          capabilities: {
            plugins: true,
            mcpServers: true,
            apps: true,
            hooks: true,
            skillCreate: true,
          },
          plugins: [],
          marketplaces: [],
          skills: [],
          mcpServers: [],
          mcpServersStatus: "ready" as const,
          apps: [],
          appsStatus: "ready" as const,
          appsCatalogStatus: "ready" as const,
        },
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude",
          status: "ready" as const,
          capabilities: {
            plugins: true,
            mcpServers: true,
            apps: false,
            hooks: true,
            skillCreate: true,
          },
          plugins: [],
          marketplaces: [],
          skills: [
            {
              name: "gemini-frontend-design",
              path: sharedSkillPath,
              scope: "user",
              enabled: true,
              canToggle: true,
              canDelete: true,
            },
          ],
          mcpServers: [],
          mcpServersStatus: "ready" as const,
          apps: [],
        },
        {
          instanceId: ProviderInstanceId.make("antigravity"),
          driver: ProviderDriverKind.make("antigravity"),
          displayName: "Antigravity",
          status: "ready" as const,
          capabilities: {
            plugins: true,
            mcpServers: true,
            mcpServerManage: true,
            pluginMarketplaces: false,
            pluginSourceInstall: true,
            apps: false,
            hooks: false,
            skillCreate: true,
          },
          plugins: [
            {
              id: "firebase",
              name: "firebase",
              displayName: "Firebase",
              description: "Firebase tools and skills",
              installed: true,
              enabled: true,
              scope: "user",
              marketplaceName: "antigravity-plugins-official",
            },
          ],
          marketplaces: [
            {
              name: "antigravity-plugins-official",
              displayName: "Antigravity Official",
              installedPluginCount: 1,
              remote: true,
              removable: false,
            },
          ],
          pluginCatalogStatus: "deferred" as const,
          skills: [
            {
              name: "gemini-frontend-design",
              path: "/Users/will/.gemini/config/skills/gemini-frontend-design/SKILL.md",
              resolvedPath: sharedSkillPath,
              scope: "user",
              enabled: true,
              canToggle: true,
              canDelete: true,
              toggleNotice:
                "Applies inside Threadlines only. Terminal agy sessions still load ~/.gemini/config/skills.",
            },
          ],
          mcpServers: [
            {
              name: "posthog",
              origin: { kind: "user" as const },
              transport: "oauth (mcp-remote)",
              authStatus: "Not logged in",
              status: "Needs auth",
              enabled: true,
              canToggle: true,
              canEdit: true,
              configPath:
                "/Users/will/.threadlines/dev/providers/antigravity/abc/config/mcp_config.json",
              config: {
                mode: "oauth" as const,
                url: "https://mcp.posthog.com/mcp",
              },
              detail: "https://mcp.posthog.com/mcp",
            },
          ],
          mcpServersStatus: "ready" as const,
          apps: [],
        },
        {
          instanceId: ProviderInstanceId.make("grok"),
          driver: ProviderDriverKind.make("grok"),
          displayName: "Grok",
          status: "ready" as const,
          capabilities: {
            plugins: false,
            mcpServers: false,
            apps: false,
            hooks: false,
            skillCreate: true,
          },
          plugins: [],
          marketplaces: [],
          skills: [
            {
              name: "gemini-frontend-design",
              path: "/Users/will/.grok/skills/gemini-frontend-design/SKILL.md",
              resolvedPath: sharedSkillPath,
              configPath: "/Users/will/.grok/config.toml",
              scope: "user",
              enabled: true,
              canToggle: true,
              canDelete: true,
            },
          ],
          mcpServers: [],
          apps: [],
        },
        {
          instanceId: ProviderInstanceId.make("cursor"),
          driver: ProviderDriverKind.make("cursor"),
          displayName: "Cursor",
          status: "ready" as const,
          capabilities: {
            plugins: false,
            mcpServers: true,
            apps: false,
            hooks: false,
            skillCreate: true,
          },
          plugins: [],
          marketplaces: [],
          skills: [
            {
              name: "cursor-only-skill",
              path: "/Users/will/.cursor/skills/cursor-only-skill/SKILL.md",
              scope: "user",
              enabled: true,
              canDelete: true,
            },
          ],
          mcpServers: [
            {
              name: "supabase",
              origin: { kind: "user" as const },
              transport: "http",
              status: "Configured",
              detail: "https://mcp.supabase.com/mcp",
            },
          ],
          mcpServersStatus: "ready" as const,
          apps: [],
        },
      ],
    };

    __setEnvironmentApiOverrideForTests(envId, {
      providers: {
        getExtensions: vi.fn(async (input: { readonly providerInstanceId?: string }) => ({
          ...fullInventory,
          providers: input.providerInstanceId
            ? fullInventory.providers.filter(
                (entry) => String(entry.instanceId) === input.providerInstanceId,
              )
            : fullInventory.providers,
        })),
        readExtensionSkill: vi.fn(async () => ({
          contents: "# Skill body",
          truncated: false,
        })),
      },
    } as unknown as EnvironmentApi);

    await renderWithTestRouter(
      <TestAppProviders>
        <ExtensionsSettingsPanel />
      </TestAppProviders>,
    );

    // Five enabled providers render as a dropdown (`> 3`) and surface Cursor's MCP connection.
    const providerSelect = page.getByRole("combobox", { name: "Provider" });
    await expect.element(providerSelect).toBeInTheDocument();
    await expect.element(page.getByText("supabase")).toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Browse catalog" })).toBeInTheDocument();

    // Filtering to Grok hides Browse catalog and explains plugin/MCP capability cleanly.
    await providerSelect.click();
    await page.getByRole("option", { name: "Grok" }).click();
    await expect.element(page.getByText("Grok does not manage plugins here.")).toBeInTheDocument();
    await expect
      .element(page.getByText("Grok does not report MCP connections here."))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Browse catalog" }))
      .not.toBeInTheDocument();

    // Filtering to Antigravity shows its installed plugins, Browse catalog, Install from source,
    // Add connection, and its OAuth MCP server with toggle and Authorize action.
    await providerSelect.click();
    await page.getByRole("option", { name: "Antigravity" }).click();
    await expect.element(page.getByText("Firebase", { exact: true })).toBeInTheDocument();
    await expect.element(page.getByText("posthog", { exact: true })).toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Browse catalog" })).toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Install from source" }))
      .toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Add connection" })).toBeInTheDocument();

    // Opening Add connection dialog lets the user configure a Remote OAuth server.
    await page.getByRole("button", { name: "Add connection" }).click();
    await expect.element(page.getByRole("heading", { name: "Add connection" })).toBeInTheDocument();
    await expect.element(page.getByText(/Uses mcp-remote with OAuth tokens/i)).toBeInTheDocument();
    await page.getByRole("button", { name: "Cancel" }).click();

    // Switching back to All providers on the Skills tab shows interactive switches for Claude,
    // Antigravity, and Grok, plus a disabled switch with tooltip for Cursor's disk-loaded skill.
    await providerSelect.click();
    await page.getByRole("option", { name: "All providers" }).click();
    await page.getByRole("tab", { name: /Skills/i }).click();
    await vi.waitFor(() => {
      const matches = [...document.querySelectorAll("button")].filter((el) =>
        el.textContent?.includes("gemini-frontend-design"),
      );
      expect(matches.length).toBe(3);
      const switches = [...document.querySelectorAll('[role="switch"]')];
      expect(switches.length).toBe(4);
      const disabledSwitches = switches.filter(
        (el) => el.getAttribute("aria-disabled") === "true" || el.hasAttribute("data-disabled"),
      );
      expect(disabledSwitches.length).toBe(1);
    });

    // Hovering Cursor's disabled switch explains how to manage it.
    const lockedSwitch = page.getByRole("switch", {
      name: /cursor-only-skill \(enabled, cannot be toggled\)/i,
    });
    await lockedSwitch.hover();
    await expect
      .element(page.getByText("Cursor loads this skill from disk. Click to reveal or remove."))
      .toBeInTheDocument();

    // Clicking Grok's skill opens the detail modal with Links to, Open config, and Reveal in folder.
    const grokSkillButton = [...document.querySelectorAll("button")].find((el) =>
      el.textContent?.includes("/Users/will/.grok/skills/gemini-frontend-design/SKILL.md"),
    );
    expect(grokSkillButton).toBeTruthy();
    grokSkillButton!.click();
    await expect.element(page.getByRole("button", { name: "Open config" })).toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Reveal in folder" }))
      .toBeInTheDocument();
    await expect.element(page.getByText(/Shared through a symlink\./i)).toBeInTheDocument();
  });

  /** Give the scope picker a project on the computer this test uses. */
  function seedGameIdea(environmentId: EnvironmentId) {
    const projectCwd = "/Users/will/code/GameIdea";
    useStore.getState().syncServerShellSnapshot(
      {
        snapshotSequence: 1,
        projects: [
          {
            id: ProjectId.make("proj-gameidea"),
            kind: "workspace",
            title: "GameIdea",
            workspaceRoot: projectCwd,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        threads: [],
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      environmentId,
    );
    return projectCwd;
  }

  it("shows Antigravity customization budget warnings and per-project override badges with reset to machine default", async () => {
    const projectCwd = seedGameIdea(envId);
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      cwd: projectCwd,
      providers: [{ ...createOutdatedProvider("antigravity"), displayName: "Antigravity" }],
    });

    const setExtensionPluginEnabled = vi.fn(async () => ({ effectiveEnabled: true }));
    const setExtensionMcpServerEnabled = vi.fn(async () => ({ effectiveEnabled: true }));
    const setExtensionMcpToolPolicy = vi.fn(async (input) => ({
      serverName: input.serverName,
      toolName: input.toolName,
      enabled: input.enabled ?? true,
      eager: input.eager ?? false,
    }));
    const setExtensionMcpServerPreload = vi.fn(async (input) => ({
      serverName: input.serverName,
      loadBeforeFirstTurn: input.loadBeforeFirstTurn,
    }));
    let supabasePreload = false;
    let supabaseEnabled = false;
    __setEnvironmentApiOverrideForTests(envId, {
      providers: {
        getExtensions: vi.fn(async () => ({
          cwd: projectCwd,
          generatedAt: "2026-01-01T00:00:00.000Z",
          instructionFiles: [],
          providers: [
            {
              instanceId: ProviderInstanceId.make("antigravity"),
              driver: ProviderDriverKind.make("antigravity"),
              displayName: "Antigravity",
              status: "ready" as const,
              capabilities: {
                plugins: true,
                mcpServers: true,
                mcpServerManage: true,
                pluginSourceInstall: true,
                skillCreate: true,
                projectOverrides: true,
                mcpProjectOverrides: true,
                mcpToolPolicies: true,
                mcpPreloadBeforeFirstTurn: true,
              },
              plugins: [
                {
                  id: "vercel-plugin",
                  name: "vercel-plugin",
                  displayName: "Vercel Plugin",
                  description: "Vercel platform skills",
                  installed: true,
                  enabled: false,
                  scope: "user",
                  projectOverride: true,
                  defaultEnabled: true,
                },
              ],
              marketplaces: [],
              pluginCatalogStatus: "deferred" as const,
              skills: [],
              mcpServers: [
                {
                  name: "supabase-staging",
                  origin: { kind: "user" as const },
                  transport: "oauth (mcp-remote)",
                  authStatus: "OAuth",
                  status: supabaseEnabled ? "Ready" : "Disabled",
                  enabled: supabaseEnabled,
                  canToggle: true,
                  canEdit: true,
                  canLoadBeforeFirstTurn: true,
                  ...(supabasePreload ? { loadBeforeFirstTurn: true } : {}),
                  projectOverride: true,
                  defaultEnabled: true,
                  tools: ["execute_sql", "list_tables", "deploy_edge_function"],
                  toolDefinitions: [
                    {
                      name: "execute_sql",
                      description: "Run SQL queries against staging.",
                      inputSchema: { type: "object" },
                    },
                    {
                      name: "list_tables",
                      description: "List tables in a schema.",
                      inputSchema: { type: "object" },
                    },
                    {
                      name: "deploy_edge_function",
                      description: "Deploy a Supabase Edge Function.",
                      inputSchema: { type: "object" },
                    },
                  ],
                  eagerTools: ["execute_sql"],
                  disabledTools: ["deploy_edge_function"],
                  toolCount: 3,
                  resourceCount: 0,
                  detail: "https://mcp.supabase.com/mcp",
                },
              ],
              mcpServersStatus: "ready" as const,
              apps: [],
              customizationBudget: {
                estimatedTokens: 17_400,
                limitTokens: 20_000,
                status: "warning" as const,
                scope: "project" as const,
                segments: [
                  {
                    id: "threadlinesTools" as const,
                    label: "Threadlines tools",
                    tokens: 7_900,
                    itemCount: 47,
                  },
                  { id: "plugins" as const, label: "Plugins", tokens: 7_500, itemCount: 40 },
                  { id: "skills" as const, label: "Skills", tokens: 700, itemCount: 15 },
                  { id: "builtin" as const, label: "Built-in", tokens: 1_300, itemCount: 16 },
                ],
                topContributors: [
                  {
                    kind: "plugin" as const,
                    id: "supabase",
                    label: "Supabase",
                    tokens: 7_500,
                    itemCount: 40,
                  },
                ],
              },
            },
          ],
        })),
        setExtensionPluginEnabled,
        setExtensionMcpServerEnabled,
        setExtensionMcpToolPolicy,
        setExtensionMcpServerPreload,
      },
    } as unknown as EnvironmentApi);

    await renderWithTestRouter(
      <TestAppProviders>
        <ExtensionsSettingsPanel />
      </TestAppProviders>,
    );

    // Ensure the Plugins tab is active and select the project in the scope picker.
    await page.getByRole("tab", { name: /Plugins/i }).click();
    const scopePicker = page.getByRole("button", { name: /Scope/i });
    await scopePicker.click();
    await page.getByRole("menuitem", { name: /GameIdea/i }).click();

    const budget = page.getByTestId("extensions-customization-budget");
    await expect.element(budget).toBeInTheDocument();
    await expect
      .element(page.getByText(/Near Antigravity's 20k-token eager limit/i))
      .toBeInTheDocument();
    await expect
      .element(page.getByText("This project", { exact: true }).first())
      .toBeInTheDocument();

    // Toggling the plugin row while scoped to a project sends overrideMode: "project".
    await page.getByRole("switch", { name: /Vercel Plugin/i }).click();
    await vi.waitFor(() => {
      expect(setExtensionPluginEnabled).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: projectCwd,
          pluginId: "vercel-plugin",
          enabled: true,
          overrideMode: "project",
        }),
      );
    });

    // Open the overridden plugin and reset it back to the machine default.
    await page.getByText("Vercel Plugin", { exact: true }).click();
    await expect
      .element(page.getByText("Overridden for this project (machine default: On)."))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Use machine default" }).click();
    await vi.waitFor(() => {
      expect(setExtensionPluginEnabled).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: projectCwd,
          pluginId: "vercel-plugin",
          overrideMode: "clearProject",
        }),
      );
    });
    await page.getByRole("button", { name: "Close" }).click();

    // Toggling the MCP connection row while scoped to a project sends overrideMode: "project".
    await expect
      .element(
        page.getByText(
          /MCP servers your agents can use\. Toggles for Antigravity apply only to this project\./i,
        ),
      )
      .toBeInTheDocument();
    await page.getByRole("switch", { name: /Enable supabase-staging/i }).click();
    await vi.waitFor(() => {
      expect(setExtensionMcpServerEnabled).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: projectCwd,
          serverName: "supabase-staging",
          enabled: true,
          overrideMode: "project",
        }),
      );
    });

    // Open the overridden MCP server to verify per-project reset and per-tool controls.
    await page.getByText("supabase-staging", { exact: true }).click();
    await expect
      .element(page.getByText("Overridden for this project (machine default: On)."))
      .toBeInTheDocument();
    await expect.element(page.getByText("Tools (2 of 3 on, 1 eager)")).toBeInTheDocument();
    await expect
      .element(page.getByText("Profile-wide. Applies to new sessions.", { exact: true }))
      .toBeInTheDocument();

    await page.getByRole("button", { name: "Load on demand execute_sql" }).click();
    await vi.waitFor(() => {
      expect(setExtensionMcpToolPolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: projectCwd,
          serverName: "supabase-staging",
          toolName: "execute_sql",
          eager: false,
        }),
      );
    });

    await page.getByRole("switch", { name: "Enable deploy_edge_function" }).click();
    await vi.waitFor(() => {
      expect(setExtensionMcpToolPolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: projectCwd,
          serverName: "supabase-staging",
          toolName: "deploy_edge_function",
          enabled: true,
        }),
      );
    });

    await page.getByRole("button", { name: "Use machine default" }).click();
    await vi.waitFor(() => {
      expect(setExtensionMcpServerEnabled).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: projectCwd,
          serverName: "supabase-staging",
          overrideMode: "clearProject",
        }),
      );
    });

    // Enable Load before first turn: calls RPC, switches Tools list to read-only all-eager mode,
    // and shows the Turn 1 badge on the enabled connection row.
    await expect.element(page.getByText("Load before first turn")).toBeInTheDocument();
    await expect
      .element(page.getByText(/Loads all 3 tools eagerly \(~.*tokens toward the 20k budget\)\./i))
      .toBeInTheDocument();
    supabaseEnabled = true;
    supabasePreload = true;
    await page.getByRole("switch", { name: "Load supabase-staging before first turn" }).click();
    await vi.waitFor(() => {
      expect(setExtensionMcpServerPreload).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: projectCwd,
          serverName: "supabase-staging",
          loadBeforeFirstTurn: true,
        }),
      );
    });
    await expect.element(page.getByText("Tools (3, all eager)")).toBeInTheDocument();
    await expect
      .element(page.getByText("All tools load eagerly while Load before first turn is on."))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Close" }).click();
    await expect.element(page.getByText("Turn 1", { exact: true })).toBeInTheDocument();
  });

  it("validates MCP header rows, reloads only the toggled provider on MCP switch toggle, and keeps dialog drafts across refreshes", async () => {
    useStore.getState().syncServerShellSnapshot(
      {
        snapshotSequence: 2,
        projects: [],
        threads: [],
        updatedAt: "2026-01-01T00:00:01.000Z",
      },
      envId,
    );
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      cwd: "/tmp/mcp-validation-workspace",
      providers: [
        { ...createOutdatedProvider("codex"), displayName: "Codex" },
        { ...createOutdatedProvider("antigravity"), displayName: "Antigravity" },
      ],
    });

    const getExtensions = vi.fn(async () => ({
      generatedAt: new Date().toISOString(),
      instructionFiles: [],
      providers: [
        {
          instanceId: ProviderInstanceId.make("antigravity"),
          driver: ProviderDriverKind.make("antigravity"),
          displayName: "Antigravity",
          status: "ready" as const,
          capabilities: {
            plugins: true,
            mcpServers: true,
            mcpServerManage: true,
            pluginSourceInstall: true,
            skillCreate: true,
          },
          plugins: [],
          marketplaces: [],
          skills: [],
          mcpServers: [
            {
              name: "posthog",
              origin: { kind: "user" as const },
              transport: "oauth (mcp-remote)",
              status: "Needs auth",
              authStatus: "Not logged in",
              enabled: true,
              canToggle: true,
              canEdit: true,
              config: { mode: "oauth" as const, url: "https://mcp.posthog.com/mcp" },
            },
          ],
          mcpServersStatus: "ready" as const,
          apps: [],
        },
      ],
    }));
    const setExtensionMcpServerEnabled = vi.fn(async () => ({ effectiveEnabled: false }));
    const saveExtensionMcpServer = vi.fn(async () => ({
      name: "posthog",
      configPath: "/tmp/mcp_config.json",
    }));

    __setEnvironmentApiOverrideForTests(envId, {
      providers: {
        getExtensions,
        setExtensionMcpServerEnabled,
        saveExtensionMcpServer,
      },
    } as unknown as EnvironmentApi);

    await renderWithTestRouter(
      <TestAppProviders>
        <ExtensionsSettingsPanel />
      </TestAppProviders>,
    );

    await page.getByRole("tab", { name: /Plugins/i }).click();
    await expect.element(page.getByText("posthog", { exact: true })).toBeInTheDocument();

    // Toggling an Antigravity MCP switch reloads only the antigravity provider, not all providers.
    getExtensions.mockClear();
    await page.getByRole("switch", { name: "Disable posthog" }).click();
    await vi.waitFor(() => {
      expect(setExtensionMcpServerEnabled).toHaveBeenCalledWith(
        expect.objectContaining({
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          serverName: "posthog",
          enabled: false,
        }),
      );
      expect(getExtensions).toHaveBeenCalledWith(
        expect.objectContaining({
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          includeMcpServers: true,
        }),
      );
    });

    // Opening Add connection and entering a header with a blank value shows a validation error instead of silently dropping it.
    await page.getByRole("button", { name: "Add connection" }).click();
    const nameInput = page.getByPlaceholder("posthog", { exact: true });
    await nameInput.fill("my-api");
    await page
      .getByPlaceholder("https://mcp.posthog.com/mcp", { exact: true })
      .fill("https://api.example.com/mcp");

    // A background config update with a fresh providers array must not wipe the open draft.
    setServerConfigSnapshot({
      ...createBaseServerConfig(),
      cwd: "/tmp/mcp-validation-workspace",
      providers: [
        { ...createOutdatedProvider("codex"), displayName: "Codex" },
        { ...createOutdatedProvider("antigravity"), displayName: "Antigravity" },
      ],
    });
    await expect.element(nameInput).toHaveValue("my-api");

    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByLabelText("HTTP headers name").fill("Authorization");
    await page.getByRole("button", { name: "Add connection" }).last().click();
    await expect
      .element(page.getByText('Enter a value for HTTP header "Authorization", or remove the row.'))
      .toBeInTheDocument();
    expect(saveExtensionMcpServer).not.toHaveBeenCalled();
  });

  describe("with two computers", () => {
    type Inventory = ReturnType<typeof inventoryOf>;
    /** Codex with one plugin, and its connections, or null for ones yet to be checked. */
    const inventoryOf = (
      plugin: string,
      {
        enabled = true,
        connections = ["docs-server"],
      }: { enabled?: boolean; connections?: ReadonlyArray<string> | null } = {},
    ) => ({
      generatedAt: "2026-11-24T12:00:00.000Z",
      instructionFiles: [],
      providers: [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          status: "ready" as const,
          capabilities: { plugins: true, mcpServers: true, skillCreate: true },
          plugins: [
            {
              id: plugin,
              name: plugin,
              displayName: plugin,
              iconPath: `/plugins/${plugin}.svg`,
              installed: true,
              enabled,
              canToggle: true,
              scope: "user",
            },
          ],
          marketplaces: [],
          skills: [],
          mcpServers: (connections ?? []).map((name) => ({
            name,
            origin: { kind: "user" as const },
            transport: "http",
            status: "Configured",
          })),
          mcpServersStatus: connections ? ("ready" as const) : ("deferred" as const),
          apps: [],
        },
      ],
    });
    const pageTakesAnswer = () => new Promise((resolve) => setTimeout(resolve, 0));
    function held<T>() {
      let settle!: (value: T | Promise<T>) => void;
      const promise = new Promise<T>((resolve) => {
        settle = resolve;
      });
      return { promise, settle };
    }

    it("checks cached Claude connections while the Codex check is still pending", async () => {
      const providers = [
        { ...createOutdatedProvider("claudeAgent"), displayName: "Claude" },
        { ...createOutdatedProvider("codex"), displayName: "Codex" },
      ];
      setServerConfigSnapshot({ ...createBaseServerConfig(), providers });
      const codexCheck = held<void>();
      onTestFinished(() => codexCheck.settle(undefined));
      const getExtensions = vi.fn(
        async ({
          providerInstanceId,
          includeMcpServers,
        }: {
          providerInstanceId?: string;
          includeMcpServers: boolean;
        }) => {
          if (providerInstanceId === "codex" && includeMcpServers) await codexCheck.promise;
          const list = inventoryOf("Local plugin", {
            connections: includeMcpServers ? [`${providerInstanceId}-docs`] : null,
          });
          return {
            ...list,
            providers: providers
              .filter(({ instanceId }) => !providerInstanceId || instanceId === providerInstanceId)
              .map(({ instanceId, driver, displayName }) => ({
                ...list.providers[0]!,
                instanceId,
                driver,
                displayName,
              })),
          };
        },
      );
      __setEnvironmentApiOverrideForTests(envId, {
        providers: { getExtensions },
      } as unknown as EnvironmentApi);
      await renderWithTestRouter(
        <TestAppProviders>
          <ExtensionsSettingsPanel />
        </TestAppProviders>,
        "/?tab=skills",
      );
      const waitForRequest = (providerInstanceId: string, includeMcpServers: boolean) =>
        vi.waitFor(() =>
          expect(getExtensions).toHaveBeenLastCalledWith(
            expect.objectContaining({ providerInstanceId, includeMcpServers }),
          ),
        );

      // Skills caches both lists without checking connections.
      const claude = page.getByRole("button", { name: "Claude", exact: true });
      await claude.click();
      await waitForRequest("claudeAgent", false);
      await page.getByRole("button", { name: "Codex", exact: true }).click();
      await waitForRequest("codex", false);
      await page.getByRole("tab", { name: /Plugins/i }).click();
      await waitForRequest("codex", true);
      getExtensions.mockClear();

      await claude.click();

      await waitForRequest("claudeAgent", true);
      expect(getExtensions).toHaveBeenCalledTimes(1);
      await expect.element(page.getByText("claudeAgent-docs")).toBeVisible();
    });

    /** Opens the page on this device, beside a link to a computer yet to answer. The page keeps
     *  the last list it read for a computer, so each test names its own (`run`). */
    async function openBesideLink(
      run: string,
      askHere: (request: {
        cwd?: string;
        includeMcpServers?: boolean;
        providerInstanceId?: string;
      }) => Promise<Inventory> = async () => inventoryOf("Local plugin"),
      savePlugin?: () => Promise<object>,
      destination = "plugins.installed",
    ) {
      const hereId = EnvironmentId.make(`env-ext-here-${run}`);
      const otherId = EnvironmentId.make(`env-ext-other-${run}`);
      const otherList = held<Inventory>();
      const askOther = vi.fn(() => otherList.promise);
      const saveOther = vi.fn(async () => ({}));
      const changeSaved = held<object>();
      const signInStatus = vi.fn(() => changeSaved.promise);
      writePrimaryEnvironmentDescriptor({
        environmentId: hereId,
        label: "This device",
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "0.11.0",
        capabilities: { repositoryIdentity: true },
      });
      // Both computers call the instance "codex", but each has its own account letter.
      const config = createBaseServerConfig();
      const codex = { ...createOutdatedProvider("codex"), accentColor: "#00347D" };
      setServerConfigSnapshot({
        ...config,
        environment: { ...config.environment, environmentId: hereId, label: "This device" },
        providers: [{ ...codex, displayName: "Codex · Home" }],
      });
      savedComputersHarness.setRegistry(otherId, { environmentId: otherId, label: "Windows PC" });
      savedComputersHarness.patchRuntime(otherId, {
        connectionState: "connected",
        authState: "authenticated",
        serverConfig: {
          ...config,
          environment: { ...config.environment, environmentId: otherId, label: "Windows PC" },
          providers: [{ ...codex, displayName: "Codex · Work" }],
        },
      });
      __setEnvironmentApiOverrideForTests(hereId, {
        providers: {
          getExtensions: askHere,
          readExtensionPlugin: () => held().promise,
          setExtensionPluginEnabled: savePlugin ?? (() => changeSaved.promise),
          setExtensionMcpServerEnabled: () => changeSaved.promise,
          saveExtensionMcpServer: () => changeSaved.promise,
          startExtensionMcpOAuth: async () => ({
            operationId: "sign-in",
            terminalCommand: "codex mcp login docs-server",
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
          }),
          getExtensionOperationStatus: signInStatus,
        },
      } as unknown as EnvironmentApi);
      const connectOther = () =>
        __setEnvironmentApiOverrideForTests(otherId, {
          providers: {
            getExtensions: askOther,
            saveExtensionMcpServer: saveOther,
            installExtensionPlugin: saveOther,
            createExtensionSkill: saveOther,
          },
        } as unknown as EnvironmentApi);
      connectOther();
      let links = 0;
      function FollowLink() {
        const { history } = useRouter();
        const follow = () => {
          links += 1;
          history.push(`/?environment=${otherId}#place=${destination}&n=${links}`);
        };
        return (
          <>
            <button onClick={follow}>Follow link</button>
            <button onClick={() => history.push(`/?environment=${hereId}#place=plugins.apps&n=1`)}>
              Link back
            </button>
            <button
              onClick={() =>
                history.push(
                  `/?environment=${otherId}&project=/Users/will/code/GameIdea#place=plugins.installed&n=2`,
                )
              }
            >
              Project link
            </button>
          </>
        );
      }
      function Visit() {
        usePlaceArrival();
        const [visiting, setVisiting] = useState(true);
        return (
          <>
            <button onClick={() => setVisiting(!visiting)}>{visiting ? "Leave" : "Return"}</button>
            {visiting ? <ExtensionsSettingsPanel /> : null}
          </>
        );
      }
      await renderWithTestRouter(
        <TestAppProviders>
          <FollowLink />
          <Visit />
        </TestAppProviders>,
      );
      // The page keeps its last tab too.
      await page.getByRole("tab", { name: /Plugins/i }).click();
      return {
        hereId,
        otherId,
        pickHere: async () => {
          await page.getByRole("button", { name: "Plugin scope" }).click();
          await page.getByTestId(`extension-scope-machine-${hereId}`).click();
        },
        followLink: async () => {
          // Without the pointer, which an open window keeps from it.
          (page.getByText("Follow link").element() as HTMLElement).click();
          await expect.element(page.getByText("All projects · Windows PC")).toBeVisible();
          await vi.waitFor(() => expect(askOther).toHaveBeenCalled());
        },
        visitAgain: async () => {
          await page.getByRole("button", { name: "Leave", exact: true }).click();
          await page.getByRole("button", { name: "Return", exact: true }).click();
        },
        otherAnswers: (list = inventoryOf("Windows plugin")) => otherList.settle(list),
        /** Drops the linked computer long enough for the page to let go of its list, then brings
         *  it back with `list`. */
        reconnectOther: async (list: Inventory) => {
          const notice = page.getByText("Windows PC is not connected.");
          vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
          onTestFinished(() => void vi.useRealTimers());
          __resetEnvironmentApiOverridesForTests();
          savedComputersHarness.unreachable.add(otherId);
          savedComputersHarness.patchRuntime(otherId, { connectionState: "disconnected" });
          await expect.element(notice).toBeInTheDocument();
          await vi.waitFor(() => expect(page.getByText("Windows plugin").query()).toBeNull());
          askOther.mockResolvedValue(list);
          savedComputersHarness.unreachable.delete(otherId);
          connectOther();
          savedComputersHarness.patchRuntime(otherId, { connectionState: "connected" });
          await expect.element(notice).not.toBeInTheDocument();
          await pageTakesAnswer();
        },
        saveOther,
        signInStatus,
        changeSaves: async (result: object | Promise<object> = {}) => {
          changeSaved.settle(result);
          await pageTakesAnswer();
        },
      };
    }

    it("takes one computer's plugins off the page as soon as a link opens another's", async () => {
      const { followLink, otherAnswers } = await openBesideLink("link");
      await expect.element(page.getByText("Local plugin")).toBeVisible();

      await followLink();
      expect(page.getByText("Local plugin").query()).toBeNull();

      otherAnswers();
      await expect.element(page.getByText("Windows plugin")).toBeVisible();
    });

    it("scrolls to Apps on the linked computer, even when the previous one also has Apps", async () => {
      const { followLink, otherAnswers } = await openBesideLink(
        "apps",
        undefined,
        undefined,
        "plugins.apps",
      );
      const apps = () => document.querySelector('[data-place="plugins.apps"]');
      await vi.waitFor(() => expect(apps()).not.toBeNull());
      const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
      onTestFinished(() => scroll.mockRestore());
      await followLink();
      expect(apps()).toBeNull();
      otherAnswers();
      await vi.waitFor(() => {
        expect(apps()).not.toBeNull();
        expect(scroll.mock.contexts).toContain(apps());
      });
    });

    it("does not scroll to another computer's Apps if the user moves on before the link loads", async () => {
      const { followLink, pickHere } = await openBesideLink(
        "apps-return",
        undefined,
        undefined,
        "plugins.apps",
      );
      const apps = () => document.querySelector('[data-place="plugins.apps"]');
      await vi.waitFor(() => expect(apps()).not.toBeNull());
      await followLink();
      expect(apps()).toBeNull();
      const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
      onTestFinished(() => scroll.mockRestore());
      await pickHere();
      await vi.waitFor(() => expect(apps()).not.toBeNull());
      await pageTakesAnswer();
      expect(scroll.mock.contexts).not.toContain(apps());
    });

    it("honors a manual pick while a link waits for its project to be listed", async () => {
      const { otherId, pickHere } = await openBesideLink("pending-project");
      await expect.element(page.getByText("Local plugin")).toBeVisible();
      await page.getByRole("button", { name: "Project link" }).click();
      await pickHere();
      onTestFinished(() => useStore.getState().removeEnvironmentState(otherId));
      seedGameIdea(otherId);
      await page.getByRole("button", { name: "Plugin scope" }).click();
      await expect.element(page.getByRole("menuitem", { name: /GameIdea/ })).toBeVisible();
      await expect.element(page.getByText("Local plugin")).toBeVisible();
    });

    it("checks the destination even when two Apps links have the same click number", async () => {
      const { followLink, otherAnswers } = await openBesideLink(
        "repeat-click",
        undefined,
        undefined,
        "plugins.apps",
      );
      await followLink();
      otherAnswers();
      await expect.element(page.getByText("Windows plugin")).toBeVisible();
      const previous = document.querySelector('[data-place="plugins.apps"]');
      expect(previous).not.toBeNull();
      const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
      onTestFinished(() => scroll.mockRestore());
      await page.getByRole("button", { name: "Link back" }).click();
      await expect.element(page.getByText("Local plugin")).toBeVisible();
      await vi.waitFor(() =>
        expect(scroll.mock.contexts).toContain(
          document.querySelector('[data-place="plugins.apps"]'),
        ),
      );
      expect(scroll.mock.contexts).not.toContain(previous);
    });

    it("hides the machine list while a project on that computer loads", async () => {
      const project = held<Inventory>();
      const askHere = vi.fn(async ({ cwd }: { cwd?: string }) =>
        cwd ? project.promise : inventoryOf("Local plugin"),
      );
      const { hereId } = await openBesideLink("project", askHere);
      await expect.element(page.getByText("Local plugin")).toBeVisible();
      onTestFinished(() => useStore.getState().removeEnvironmentState(hereId));
      const cwd = seedGameIdea(hereId);

      await page.getByRole("button", { name: "Plugin scope" }).click();
      await page.getByRole("menuitem", { name: /GameIdea/i }).click();

      await vi.waitFor(() =>
        expect(askHere).toHaveBeenCalledWith(expect.objectContaining({ cwd })),
      );
      expect(page.getByText("Local plugin").query()).toBeNull();
      project.settle(inventoryOf("Project plugin"));
      await expect.element(page.getByText("Project plugin")).toBeVisible();
    });

    it("closes the catalog when the selected computer is removed", async () => {
      const { followLink, otherAnswers } = await openBesideLink("removed");
      await expect.element(page.getByText("Local plugin")).toBeVisible();
      await followLink();
      otherAnswers();
      await expect.element(page.getByText("Windows plugin")).toBeVisible();
      await page.getByRole("button", { name: "Browse catalog" }).click();
      await expect.element(page.getByRole("dialog")).toBeVisible();

      savedComputersHarness.reset();

      await expect.element(page.getByText("Local plugin")).toBeVisible();
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    });

    it("never asks the computer a link opened for the first one's plugin icons", async () => {
      const { followLink } = await openBesideLink("icons");
      await expect.element(page.getByText("Local plugin")).toBeVisible();
      // Catch changes to an existing icon's address, even before the page is painted.
      const asked: string[] = [];
      const observer = new MutationObserver((changes) => {
        asked.push(...changes.map(({ target }) => (target as HTMLImageElement).src));
      });
      onTestFinished(() => observer.disconnect());
      observer.observe(document.body, { subtree: true, attributeFilter: ["src"] });

      await followLink();

      expect(asked).toEqual([]);
    });

    /** Record changes and replacements, even if React removes the row before the next paint. */
    function watchAccountMarks(panel: Element) {
      const marks = new Set<string>();
      const observer = new MutationObserver((changes) => {
        for (const { type, target, oldValue, addedNodes } of changes) {
          // Several changes to the same badge can arrive in one batch.
          if (oldValue) marks.add(oldValue);
          for (const node of type === "attributes" ? [target] : addedNodes) {
            if (!(node instanceof HTMLElement)) continue;
            const mark =
              node.dataset.accountMark ??
              node.querySelector<HTMLElement>("[data-account-mark]")?.dataset.accountMark;
            if (mark) marks.add(mark);
          }
        }
      });
      onTestFinished(() => observer.disconnect());
      observer.observe(panel, {
        subtree: true,
        childList: true,
        attributeFilter: ["data-account-mark"],
        attributeOldValue: true,
      });
      return marks;
    }

    it("never shows another computer's account letter on an installed plugin", async () => {
      const { followLink, otherAnswers } = await openBesideLink("account-marks");
      await expect.element(page.getByText("Local plugin")).toBeVisible();
      const panel = document.getElementById("extensions-tab-plugins")!;
      const mark = () =>
        panel.querySelector<HTMLElement>("[data-account-mark]")?.dataset.accountMark;
      expect(mark()).toBe("H");
      const changes = watchAccountMarks(panel);

      await followLink();

      expect(mark()).toBeUndefined();
      expect([...changes]).toEqual([]);
      otherAnswers();
      await expect.element(page.getByText("Windows plugin")).toBeVisible();
      expect(mark()).toBe("W");
      expect([...changes]).toEqual(["W"]);
    });

    it("shows the computer a link opened when a change on the first one finishes late", async () => {
      const { followLink, otherAnswers, changeSaves } = await openBesideLink("late");
      await page.getByRole("switch", { name: "Disable Local plugin" }).click();
      await followLink();

      await changeSaves();
      otherAnswers();

      await expect.element(page.getByText("Windows plugin")).toBeVisible();
    });

    it("keeps the plugins on the page when the computer on show is picked again", async () => {
      const { pickHere } = await openBesideLink("again");
      await expect.element(page.getByText("Local plugin")).toBeVisible();

      await pickHere();

      await expect.element(page.getByText("Local plugin")).toBeVisible();
    });

    it("checks a computer's connections again when it is opened again after a late change", async () => {
      const askHere = vi.fn(async (request: { includeMcpServers?: boolean }) =>
        inventoryOf("Local plugin", request.includeMcpServers ? {} : { connections: null }),
      );
      const { followLink, pickHere, changeSaves } = await openBesideLink("recheck", askHere);
      await expect.element(page.getByText("docs-server")).toBeVisible();
      await page.getByRole("switch", { name: "Disable Local plugin" }).click();
      await followLink();
      await changeSaves();
      askHere.mockClear();

      await pickHere();

      await expect.element(page.getByText("docs-server")).toBeVisible();
      expect(askHere).toHaveBeenLastCalledWith(
        expect.objectContaining({ includeMcpServers: true }),
      );
    });

    it("shows a late change on the first computer, not an answer from before it", async () => {
      const check = held<Inventory>();
      const askHere = vi
        .fn(async () => inventoryOf("Local plugin", { enabled: false }))
        .mockResolvedValueOnce(inventoryOf("Local plugin", { connections: null }))
        .mockReturnValueOnce(check.promise);
      const { followLink, pickHere, changeSaves } = await openBesideLink("changed", askHere);
      await vi.waitFor(() => expect(askHere).toHaveBeenCalledTimes(2));
      await page.getByRole("switch", { name: "Disable Local plugin" }).click();
      await followLink();
      await changeSaves();
      check.settle(inventoryOf("Local plugin"));
      await pageTakesAnswer();

      await pickHere();

      await expect.element(page.getByRole("switch", { name: "Enable Local plugin" })).toBeVisible();
    });

    it("shows a change made on this visit, not an answer the last one still waited for", async () => {
      const lastVisit = held<Inventory>();
      const askHere = vi
        .fn(async () => inventoryOf("Local plugin", { enabled: false }))
        // Each visit reads the list, then checks the connections.
        .mockResolvedValueOnce(inventoryOf("Local plugin", { connections: null }))
        .mockReturnValueOnce(lastVisit.promise)
        .mockResolvedValueOnce(inventoryOf("Local plugin", { connections: null }))
        .mockReturnValueOnce(held<Inventory>().promise);
      const { visitAgain, changeSaves } = await openBesideLink("visit", askHere);
      await vi.waitFor(() => expect(askHere).toHaveBeenCalledTimes(2));
      await visitAgain();
      await vi.waitFor(() => expect(askHere).toHaveBeenCalledTimes(4));
      await page.getByRole("switch", { name: "Disable Local plugin" }).click();
      await changeSaves();
      await expect.element(page.getByRole("switch", { name: "Enable Local plugin" })).toBeVisible();
      lastVisit.settle(inventoryOf("Local plugin"));
      await pageTakesAnswer();

      await visitAgain();

      await expect.element(page.getByRole("switch", { name: "Enable Local plugin" })).toBeVisible();
    });

    it("keeps an action's result with the computer it ran on", async () => {
      const { followLink, otherAnswers, pickHere, changeSaves } = await openBesideLink(
        "last-action",
        async () => inventoryOf("Shared plugin"),
      );
      const dialog = page.getByRole("dialog");
      const disable = dialog.getByRole("button", { name: "Disable", exact: true });
      const lastAction = dialog.getByText("Last action");
      await page.getByText("Shared plugin").click();
      await disable.click();
      await expect.element(lastAction).toBeVisible();

      // The other computer has the same plugin, open when the first one answers.
      await followLink();
      otherAnswers(inventoryOf("Shared plugin"));
      await page.getByText("Shared plugin").click();
      await expect.element(disable).toBeEnabled();
      expect(lastAction.query()).toBeNull();
      await changeSaves({ effectiveEnabled: false });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      expect(lastAction.query()).toBeNull();
      expect(dialog.getByText("Plugin disabled.").query()).toBeNull();

      await userEvent.keyboard("{Escape}");
      await expect.element(dialog).not.toBeInTheDocument();
      await pickHere();
      await page.getByText("Shared plugin").click();
      await expect.element(dialog.getByText("Done", { exact: true })).toBeVisible();
    });

    it("shows nothing of a sign-in whose dialog closed before it ended", async () => {
      const { changeSaves, signInStatus } = await openBesideLink("sign-in", async () => {
        const list = inventoryOf("Local plugin", { connections: ["docs-server", "wiki-server"] });
        const [codex] = list.providers;
        const mcpServers = codex!.mcpServers.map((server) => ({
          ...server,
          status: "Not logged in",
        }));
        return { ...list, providers: [{ ...codex!, mcpServers }] };
      });
      const dialog = page.getByRole("dialog");
      await page.getByText("docs-server").click();
      await dialog.getByRole("button", { name: "Authorize" }).click();
      await vi.waitFor(() => expect(signInStatus).toHaveBeenCalled(), { timeout: 5_000 });
      await userEvent.keyboard("{Escape}");
      await expect.element(dialog).not.toBeInTheDocument();
      await page.getByText("wiki-server").click();
      await expect.element(dialog.getByRole("heading", { name: "wiki-server" })).toBeVisible();

      await changeSaves({ status: "running", message: "Waiting for the browser" });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      expect(dialog.getByText(/Waiting for the browser/).query()).toBeNull();

      // It never learned how the sign-in ended, so it names no result.
      await userEvent.keyboard("{Escape}");
      await expect.element(dialog).not.toBeInTheDocument();
      await page.getByText("docs-server").click();
      await expect.element(dialog.getByRole("heading", { name: "docs-server" })).toBeVisible();
      await expect.element(dialog.getByText("Last action")).not.toBeInTheDocument();
    });

    /** Codex, then Antigravity, whose connections can be added and switched on the page. */
    const withAntigravity = (
      codex = inventoryOf("Local plugin"),
      connections = ["docs-server"],
      enabled = true,
    ) => ({
      ...codex,
      providers: [
        ...codex.providers,
        ...inventoryOf("Antigravity plugin", { connections }).providers.map((provider) => ({
          ...provider,
          instanceId: ProviderInstanceId.make("antigravity"),
          driver: ProviderDriverKind.make("antigravity"),
          displayName: "Antigravity",
          capabilities: { ...provider.capabilities, mcpServerManage: true },
          mcpServers: provider.mcpServers.map((server) => ({
            ...server,
            enabled,
            status: enabled ? server.status : "Disabled",
            canToggle: true,
          })),
        })),
      ],
    });

    /** Answers from that list, with only the provider asked for when there is one. */
    const answersFrom = (list: Inventory) => async (request: { providerInstanceId?: string }) => ({
      ...list,
      providers: list.providers.filter(
        ({ instanceId }) => instanceId === (request.providerInstanceId ?? instanceId),
      ),
    });

    it("keeps a disabled plugin when a connection save from an earlier visit finishes late", async () => {
      const reload = held<Inventory>();
      const changed = withAntigravity(
        inventoryOf("Local plugin", { enabled: false }),
        undefined,
        false,
      );
      const askHere = vi
        .fn(answersFrom(changed))
        .mockResolvedValueOnce(withAntigravity())
        .mockReturnValueOnce(reload.promise);
      const { visitAgain, changeSaves } = await openBesideLink("visits", askHere, async () => ({}));
      await page.getByRole("switch", { name: "Disable docs-server" }).click();
      await visitAgain();
      await page.getByRole("switch", { name: "Disable Local plugin" }).click();
      await vi.waitFor(() => expect(askHere).toHaveBeenCalledTimes(2));

      // The earlier visit reads the changed connection before the plugin reload arrives.
      await changeSaves();
      reload.settle(changed);
      await expect.element(page.getByRole("switch", { name: "Enable Local plugin" })).toBeVisible();
      await visitAgain();

      await expect.element(page.getByRole("switch", { name: "Enable Local plugin" })).toBeVisible();
      await expect.element(page.getByRole("switch", { name: "Enable docs-server" })).toBeVisible();
    });

    it("shows a change on the next visit when a second one stopped its reload", async () => {
      const askHere = vi
        .fn(answersFrom(withAntigravity(inventoryOf("Local plugin", { enabled: false }))))
        .mockResolvedValueOnce(withAntigravity())
        // The reload for the first change.
        .mockReturnValueOnce(held<Inventory>().promise);
      const { visitAgain, changeSaves } = await openBesideLink("overlap", askHere);
      await page.getByRole("switch", { name: "Disable Local plugin" }).click();
      await changeSaves();
      await vi.waitFor(() => expect(askHere).toHaveBeenCalledTimes(2));
      await page.getByRole("switch", { name: "Disable docs-server" }).click();
      await vi.waitFor(() => expect(askHere).toHaveBeenCalledTimes(3));
      expect(askHere).toHaveBeenLastCalledWith(
        expect.objectContaining({ includeMcpServers: true }),
      );
      await pageTakesAnswer();

      await visitAgain();

      await expect.element(page.getByRole("switch", { name: "Enable Local plugin" })).toBeVisible();
    });

    it("shows every provider when a change to one finishes while the page loads again", async () => {
      const unanswered = held<Inventory>().promise;
      const askHere = vi
        .fn(answersFrom(withAntigravity()))
        .mockResolvedValueOnce(withAntigravity(inventoryOf("Local plugin", { connections: null })))
        // The check of Codex's connections, then the load on the way back.
        .mockReturnValueOnce(unanswered)
        .mockReturnValueOnce(unanswered);
      const { followLink, pickHere, changeSaves } = await openBesideLink("providers", askHere);
      await vi.waitFor(() => expect(askHere).toHaveBeenCalledTimes(2));
      await page.getByRole("switch", { name: "Disable docs-server" }).click();
      await followLink();
      await pickHere();
      await vi.waitFor(() => expect(askHere).toHaveBeenCalledTimes(3));

      await changeSaves();

      await expect.element(page.getByText("Local plugin")).toBeVisible();
    });

    it.each([
      { run: "browse", opened: "the catalog", button: "Browse catalog" },
      { run: "connect", opened: "a connection's form", button: "Add connection" },
    ])("closes $opened once a link opens another computer", async ({ run, button }) => {
      const { followLink } = await openBesideLink(run, async () => withAntigravity());
      await page.getByRole("button", { name: button }).click();
      await expect.element(page.getByRole("dialog")).toBeVisible();

      await followLink();

      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    });

    const connectionForm = () => ({
      openForm: async () => {
        await page.getByRole("button", { name: "Add connection" }).click();
        await page
          .getByPlaceholder("https://mcp.posthog.com/mcp", { exact: true })
          .fill("https://api.example.com/mcp");
      },
      name: page.getByPlaceholder("posthog", { exact: true }),
      save: page.getByRole("button", { name: "Add connection" }).last(),
    });

    it.each([
      { run: "namesake-before", ends: "before", steps: ["changeSaves", "followLink"] as const },
      { run: "namesake-after", ends: "after", steps: ["followLink", "changeSaves"] as const },
    ])(
      "opens no connection of the same name on another computer when a save ends just $ends the link",
      async ({ run, steps: [first, second] }) => {
        // The reload that follows the save never answers.
        const askHere = vi
          .fn(() => held<Inventory>().promise)
          .mockResolvedValueOnce(withAntigravity());
        const opened = await openBesideLink(run, askHere);
        const { openForm, name, save } = connectionForm();
        await openForm();
        await name.fill("docs-server");
        await save.click();
        await opened[first]();
        await opened[second]();

        opened.otherAnswers({
          ...withAntigravity(inventoryOf("Windows plugin")),
          generatedAt: "2026-11-24T12:01:00.000Z",
        });

        // An open window would keep this click from the page.
        await page.getByText("Windows plugin").click();
        await expect.element(page.getByRole("heading", { name: "Windows plugin" })).toBeVisible();
      },
    );

    it.each([
      { run: "saved", outcome: "saves", result: async () => ({}) },
      { run: "refused", outcome: "fails", result: () => Promise.reject(new Error("Name taken")) },
    ])(
      "leaves another computer's form alone when the first one's $outcome late",
      async ({ run, result }) => {
        const { followLink, otherAnswers, saveOther, changeSaves } = await openBesideLink(
          run,
          async () => withAntigravity(),
        );
        const { openForm, name, save } = connectionForm();
        await openForm();
        await name.fill("for-here");
        await save.click();
        await followLink();
        otherAnswers(withAntigravity(inventoryOf("Windows plugin")));
        await openForm();

        const notice = vi.spyOn(toastManager, "add");
        onTestFinished(() => notice.mockRestore());
        await changeSaves(result());
        if (run === "refused") {
          await vi.waitFor(() =>
            expect(notice).toHaveBeenCalledWith(
              expect.objectContaining({
                type: "error",
                title: "Couldn't save the connection (This device)",
                description: "Name taken",
              }),
            ),
          );
        }

        // The form can be saved once the name is drawn, and so is anything that came before it.
        await name.fill("for-windows");
        await expect.element(save).toBeEnabled();
        expect(page.getByText("Name taken").query()).toBeNull();
        await save.click();
        expect(saveOther).toHaveBeenCalledWith(expect.objectContaining({ name: "for-windows" }));
      },
    );

    /** The linked computer, with one account per name that can take each form's save. */
    const withAccounts = (...names: ReadonlyArray<string>) => {
      const list = inventoryOf("Windows plugin");
      const codex = list.providers[0]!;
      return {
        ...list,
        providers: [
          { ...codex, capabilities: { ...codex.capabilities, skillCreate: false } },
          ...names.map((name) => ({
            ...codex,
            instanceId: ProviderInstanceId.make(name.toLowerCase()),
            driver: ProviderDriverKind.make("antigravity"),
            displayName: name,
            capabilities: {
              ...codex.capabilities,
              mcpServerManage: true,
              pluginSourceInstall: true,
              skillCreate: true,
            },
            plugins: [],
            mcpServers: [],
          })),
        ],
      };
    };
    const pickAccount = async (name: string) => {
      await page.getByRole("dialog").getByRole("combobox").click();
      await page.getByRole("option", { name }).click();
    };

    it.each([
      {
        run: "drop-connection",
        form: "a new connection",
        open: "Add connection",
        fill: async () => {
          await page
            .getByPlaceholder("https://mcp.posthog.com/mcp", { exact: true })
            .fill("https://api.example.com/mcp");
          await page.getByPlaceholder("posthog", { exact: true }).fill("private-api");
        },
        save: "Add connection",
        saved: { name: "private-api", url: "https://api.example.com/mcp" },
      },
      {
        run: "drop-source",
        form: "a plugin from source",
        open: "Install from source",
        fill: () => page.getByPlaceholder(/github\.com/).fill("https://github.com/acme/tools"),
        save: "Install plugin",
        saved: { source: "https://github.com/acme/tools" },
      },
      {
        run: "drop-skill",
        form: "a new skill",
        tab: /Skills/i,
        open: "New skill",
        fill: () => page.getByPlaceholder("review-checklist").fill("release-notes"),
        save: "Create skill",
        saved: { name: "release-notes" },
      },
    ])(
      "saves $form to the account picked before its computer dropped and came back",
      async ({ run, tab, open, fill, save, saved }) => {
        const { followLink, otherAnswers, reconnectOther, saveOther } = await openBesideLink(run);
        await followLink();
        otherAnswers(withAccounts("Personal", "Work"));
        if (tab) await page.getByRole("tab", { name: tab }).click();
        await page.getByRole("button", { name: open }).click();
        await pickAccount("Work");
        await fill();

        await reconnectOther(withAccounts("Personal", "Work"));

        await page.getByRole("dialog").getByRole("button", { name: save }).click();
        expect(saveOther).toHaveBeenCalledWith(
          expect.objectContaining({ ...saved, providerInstanceId: "work" }),
        );
      },
    );

    it("asks for an account again when the one picked is gone, keeping what was typed", async () => {
      const { followLink, otherAnswers, reconnectOther, saveOther } =
        await openBesideLink("account-gone");
      await followLink();
      otherAnswers(withAccounts("Personal", "Work"));
      const { openForm, name } = connectionForm();
      await openForm();
      await pickAccount("Work");
      await name.fill("private-api");

      await reconnectOther(withAccounts("Personal"));

      const dialog = page.getByRole("dialog");
      const save = dialog.getByRole("button", { name: "Add connection" });
      await expect.element(dialog.getByText("Choose an account")).toBeVisible();
      await expect.element(save).toBeDisabled();
      await pickAccount("Personal");
      await save.click();
      expect(saveOther).toHaveBeenCalledWith(
        expect.objectContaining({ name: "private-api", providerInstanceId: "personal" }),
      );
    });

    it("reports a failed connection save even after the user leaves and returns", async () => {
      const { changeSaves } = await openBesideLink("leave-form", async () => withAntigravity());
      const { openForm, name, save } = connectionForm();
      await openForm();
      await name.fill("for-here");
      await save.click();
      (page.getByText("Leave", { exact: true }).element() as HTMLElement).click();
      await page.getByRole("button", { name: "Return", exact: true }).click();
      const notice = vi.spyOn(toastManager, "add");
      onTestFinished(() => notice.mockRestore());
      await changeSaves(Promise.reject(new Error("Name taken")));
      await vi.waitFor(() =>
        expect(notice).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "error",
            title: "Couldn't save the connection (This device)",
            description: "Name taken",
          }),
        ),
      );
    });

    it("keeps the list for the next visit after two quick changes to one provider", async () => {
      const connections = ["docs-server", "wiki-server"];
      const askHere = vi
        .fn(answersFrom(withAntigravity(undefined, connections, false)))
        .mockResolvedValueOnce(withAntigravity(undefined, connections))
        // The reload for the first change, which the second one's takes over.
        .mockReturnValueOnce(held<Inventory>().promise);
      const { visitAgain, changeSaves } = await openBesideLink("same", askHere);
      await page.getByRole("switch", { name: "Disable wiki-server" }).click();
      await changeSaves();
      await vi.waitFor(() => expect(askHere).toHaveBeenCalledTimes(2));
      await page.getByRole("switch", { name: "Disable docs-server" }).click();
      await vi.waitFor(() => expect(askHere).toHaveBeenCalledTimes(3));
      await pageTakesAnswer();

      await visitAgain();
      await pageTakesAnswer();

      await expect.element(page.getByText("wiki-server")).toBeVisible();
      await expect
        .element(page.getByRole("switch", { name: "Enable wiki-server" }))
        .toHaveAttribute("aria-checked", "false");
      await expect
        .element(page.getByRole("switch", { name: "Enable docs-server" }))
        .toHaveAttribute("aria-checked", "false");
      expect(askHere).toHaveBeenCalledTimes(3);
    });

    it("shows a computer's newer list when an older answer for it lands later", async () => {
      const first = held<Inventory>();
      const askHere = vi
        .fn(async () => inventoryOf("Newer plugin"))
        .mockReturnValueOnce(first.promise);
      const { followLink, pickHere } = await openBesideLink("newer", askHere);
      await vi.waitFor(() => expect(askHere).toHaveBeenCalledTimes(1));
      await followLink();
      await pickHere();
      await expect.element(page.getByText("Newer plugin")).toBeVisible();
      await followLink();
      first.settle(inventoryOf("Older plugin"));
      await pageTakesAnswer();

      await pickHere();

      await expect.element(page.getByText("Newer plugin")).toBeVisible();
    });

    /** Leaves this device while it is asked for the `asked`th time, and has that answer land just as
     *  it is opened again. */
    async function openAgainAsAnswerLands(
      run: string,
      askHere: Parameters<typeof openBesideLink>[1],
      asked: number,
      answer: () => void,
    ) {
      const { hereId, followLink, changeSaves } = await openBesideLink(run, askHere);
      await vi.waitFor(() => expect(askHere).toHaveBeenCalledTimes(asked));
      await followLink();
      await page.getByRole("button", { name: "Plugin scope" }).click();
      const here = page.getByTestId(`extension-scope-machine-${hereId}`);
      await expect.element(here).toBeVisible();

      // The page has looked for a kept list by the time the click returns, and asks again only
      // on a timer, so the answer always lands in between.
      flushSync(() => (here.element() as HTMLElement).click());
      answer();
      return { changeSaves };
    }

    it("shows a computer whose first answer lands just as it is opened again", async () => {
      const first = held<Inventory>();
      // Asked again, it never answers, so only the first answer can fill the page.
      const askHere = vi.fn(() => held<Inventory>().promise).mockReturnValueOnce(first.promise);

      await openAgainAsAnswerLands("back", askHere, 1, () =>
        first.settle(inventoryOf("Local plugin")),
      );

      await expect.element(page.getByText("Local plugin")).toBeVisible();
      await expect.element(page.getByText(/^Loaded .+ in \d/)).toBeVisible();
    });

    it("takes a disabled plugin's connection off a list whose check landed late", async () => {
      const check = held<Inventory>();
      const askHere = vi
        .fn(async (request: { includeMcpServers?: boolean }) =>
          inventoryOf("Local plugin", {
            enabled: false,
            connections: request.includeMcpServers ? [] : null,
          }),
        )
        .mockResolvedValueOnce(inventoryOf("Local plugin", { connections: null }))
        .mockReturnValueOnce(check.promise);
      const { changeSaves } = await openAgainAsAnswerLands("back-change", askHere, 2, () =>
        check.settle(inventoryOf("Local plugin")),
      );
      await expect.element(page.getByText("docs-server")).toBeVisible();
      await page.getByText("Local plugin").click();
      await page.getByRole("button", { name: "Disable", exact: true }).click();

      await changeSaves();

      await expect.element(page.getByText("docs-server")).not.toBeInTheDocument();
    });
  });
});
