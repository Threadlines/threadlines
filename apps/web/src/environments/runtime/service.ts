import {
  type AuthSessionRole,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentTarget,
  type EnvironmentId,
  type OrchestrationEvent,
  type OrchestrationShellSnapshot,
  type OrchestrationShellStreamEvent,
  type OrchestrationThreadShell,
  type ScopedThreadRef,
  type ServerConfig,
  type TerminalStreamEvent,
  TERMINALS_PAGE_THREAD_ID,
  ThreadId,
} from "@threadlines/contracts";
import {
  RELAY_CLOSE_CODE_ACCESS_REMOVED,
  RELAY_CLOSE_CODE_DAILY_LIMIT,
  RELAY_CLOSE_CODE_HOST_OFFLINE,
  RELAY_CLOSE_CODE_PEER_UNAVAILABLE,
  RELAY_CLOSE_CODE_RELAY_BUSY,
  RELAY_CLOSE_CODE_REPLACED,
  RELAY_CLOSE_CODE_SESSION_EXPIRED,
} from "@threadlines/contracts/relay";
import { type QueryClient } from "@tanstack/react-query";
import { Throttler } from "@tanstack/react-pacer";
import {
  createKnownEnvironment,
  getKnownEnvironmentWsBaseUrl,
  parseScopedThreadKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@threadlines/client-runtime";

import {
  COMPOSER_DRAFT_STORAGE_KEY,
  markPromotedDraftThreadByRef,
  markPromotedDraftThreadsByRef,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { checkDraftSendThreads, waitForDraftSend } from "~/draftSend";
import { ensureLocalApi } from "~/localApi";
import { collectActiveTerminalThreadIds } from "~/lib/terminalStateCleanup";
import { settleComposerPullRequestDismissals } from "~/lib/composerPullRequestDismissals";
import {
  migrateLegacyInboxStateForEnvironment,
  resendUndeliveredThreadSeen,
} from "~/lib/threadInboxSync";
import {
  deriveOrchestrationBatchEffects,
  serverMergeSwitchTurnedOff,
} from "~/orchestrationEventEffects";
import { projectQueryKeys } from "~/lib/projectReactQuery";
import { providerQueryKeys } from "~/lib/providerReactQuery";
import { pullRequestQueryKeys } from "~/lib/pullRequestsReactQuery";
import {
  markEnvironmentRemoving,
  unmarkEnvironmentRemoving,
  unregisterPushForRemovedEnvironment,
} from "~/pushAlerts/pushRelayCleanup";
import { getPrimaryKnownEnvironment, readPrimaryEnvironmentDescriptor } from "../primary";
import { isLoopbackHostname } from "../primary/target";
import {
  bootstrapRemoteBearerSession,
  fetchRemoteEnvironmentDescriptor,
  fetchRemoteSessionState,
  isRemoteEnvironmentAuthHttpError,
  isRemoteEnvironmentUnreachableError,
  resolveRemoteWebSocketConnectionUrl,
} from "../remote/api";
import { resolveRemotePairingTarget } from "../remote/target";
import {
  getSavedEnvironmentRecord,
  hasSavedEnvironmentRegistryHydrated,
  keepUserDisconnect,
  listSavedEnvironmentRecords,
  persistSavedEnvironmentDirectRoutes,
  persistSavedEnvironmentRecord,
  readSavedEnvironmentBearerToken,
  removeSavedEnvironmentBearerToken,
  type SavedEnvironmentRecord,
  type SavedEnvironmentRuntimeState,
  toPersistedSavedEnvironmentRecord,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
  waitForSavedEnvironmentRegistryHydration,
  writeSavedEnvironmentBearerToken,
} from "./catalog";
import { createEnvironmentConnection, type EnvironmentConnection } from "./connection";
import { isPendingRelayJoin } from "./relayJoins";
import { stopRelayOnlineWatch, stopRelayOnlineWatches, watchRelayOnline } from "./relayOnlineWatch";
import {
  NORMAL_RETRY_WINDOW_MS,
  SAVED_RETRY_WINDOW_MS,
  savedRetryDelayMs,
} from "./savedRetryPolicy";
import {
  bindThreadRowIntentPrewarm as bindThreadRowIntentPrewarmTo,
  createThreadDetailSubscriptions,
  THREAD_INTENT_GRACE_MS,
  THREAD_ROW_HOVER_DWELL_MS,
  THREAD_ROW_TAP_HOLD_MS,
} from "./threadDetailSubscriptions";
import {
  deferStoreNotifications,
  doneOverridesEqual,
  flushStoreNotifications,
  isSidebarThreadRunning,
  useStore,
  selectProjectsAcrossEnvironments,
  selectSidebarThreadSummaryByRef,
  selectThreadByRef,
  selectThreadShellByRef,
  selectThreadShellsAcrossEnvironments,
} from "~/store";
import { useTerminalStateStore } from "~/terminalStateStore";
import { useUiStateStore } from "~/uiStateStore";
import type { WsProtocolCloseContext } from "../../rpc/protocol";
import type { SidebarThreadSummary } from "../../types";
import { resolveThreadStatusPill } from "../../components/Sidebar.logic";
import { applyServerConfigStreamEvent } from "../../rpc/serverConfigEvents";
import { getServerConfig } from "../../rpc/serverState";
import {
  notifySourceControlEnvironmentReconnected,
  observeServerSourceControlAuthRevision,
} from "../../lib/sourceControlAuthEvents";
import {
  TransportRequestRetriesExhaustedError,
  TransportUrlUnavailableError,
} from "../../rpc/transportError";
import { getWsConnectionStatus, getWsReconnectDelayMsForRetry } from "../../rpc/wsConnectionState";
import { WsTransport } from "../../rpc/wsTransport";
import { createWsRpcClient, type WsRpcClient } from "../../rpc/wsRpcClient";
import { relayWebSocketProtocols } from "../../relayTransport";
import { localNetworkAccessKnown, onLocalNetworkAllowed } from "../../localNetworkAccess";
import {
  askForLocalNetwork,
  probeDirectRoutes,
  SECURE_CLOSE_CODE_NO_ROUTE,
  SECURE_CLOSE_CODE_PROTOCOL,
  SECURE_OPEN_TIMEOUT_MS,
  SecureRelaySocket,
  usableDirectRoutes,
  type SecureRelayTarget,
} from "../../rpc/secureRelaySocket";
import { readRelayDeviceCredentials } from "./relayCredentials";
import { appendVersionMismatchHint, resolveServerConfigVersionMismatch } from "../../versionSkew";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
} from "../../logicalProject";
import { forgetThreadScroll, forgetThreadScrollExcept } from "../../threadScrollMemory";
import { getClientSettings } from "~/hooks/useSettings";
import { useOptimisticThreadMessagesStore } from "~/optimisticThreadMessages";

type EnvironmentServiceState = {
  readonly queryClient: QueryClient;
  readonly queryInvalidationThrottler: Throttler<() => void>;
  refCount: number;
  stop: () => void;
};

const environmentConnections = new Map<EnvironmentId, EnvironmentConnection>();
class SavedEnvironmentConnectionCancelledError extends Error {
  constructor(environmentId: EnvironmentId) {
    super(`Saved environment ${environmentId} connection was cancelled.`);
    this.name = "SavedEnvironmentConnectionCancelledError";
  }
}

function isSavedEnvironmentConnectionCancelledError(
  error: unknown,
): error is SavedEnvironmentConnectionCancelledError {
  return error instanceof SavedEnvironmentConnectionCancelledError;
}

interface PendingSavedEnvironmentConnection {
  /** An SSH attempt nobody asked for; see `resumeDesktopSshConnection`. */
  readonly quiet: boolean;
  /** The computer refused the saved sign-in while this attempt was opening its socket. */
  signInRefused: boolean;
  cancelled: boolean;
  /** Disposes the unregistered client/connection immediately if cancelled before registration. */
  disposeInFlight: (() => void) | null;
  readonly promise: Promise<EnvironmentConnection>;
}

const pendingSavedEnvironmentConnections = new Map<
  EnvironmentId,
  PendingSavedEnvironmentConnection
>();
const environmentConnectionListeners = new Set<() => void>();
const lastAppliedProjectionVersionByEnvironment = new Map<
  EnvironmentId,
  {
    readonly sequence: number;
    readonly updatedAt: string | null;
  }
>();

let activeService: EnvironmentServiceState | null = null;
let needsProviderInvalidation = false;
let needsPullRequestInvalidation = false;
let lastBrowserHiddenAt: number | null = null;
let lastBrowserResumeReconnectAt = Number.NEGATIVE_INFINITY;

// Function declarations below are hoisted, so the registry can hold them now
// and call them once connections exist.
const threadDetails = createThreadDetailSubscriptions({
  readConnection: readEnvironmentConnection,
  subscribeConnections: subscribeEnvironmentConnections,
  applyThreadDetailEvent: applyEnvironmentThreadDetailEvent,
  isMeteredRoute: isMeteredRelayRoute,
});

/** How many jump-hinted threads are prewarmed while the hints are on screen. */
const THREAD_JUMP_PREWARM_LIMIT = 4;
/**
 * How long the jump hints must stay up before their threads prewarm. The
 * hints appear 100ms into holding the modifier, which a slow Cmd+C or
 * Cmd+Tab also does; someone reading the numbers holds it longer.
 */
const THREAD_JUMP_PREWARM_DWELL_MS = 250;

/**
 * Keeps a thread's detail stream open for a mounted chat until the returned
 * release runs. Mounted chats always load first.
 */
export function retainThreadDetailSubscription(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): () => void {
  return threadDetails.retain(environmentId, threadId, "foreground");
}

/** Restarts a retained thread's stream to fetch a fresh snapshot; false if none is open. */
export function refreshThreadDetailSubscription(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): boolean {
  return threadDetails.refresh(environmentId, threadId);
}

/**
 * Holds intent on `refs` once `dwellMs` has passed. The release lets loaded
 * ones go after a grace period and cancels the rest.
 */
function holdIntentAfterDwell(refs: ReadonlyArray<ScopedThreadRef>, dwellMs: number): () => void {
  let endIntent: (() => void) | null = null;
  const timeoutId = setTimeout(() => {
    endIntent = threadDetails.holdIntent(refs, { graceMs: THREAD_INTENT_GRACE_MS });
  }, dwellMs);
  return () => {
    clearTimeout(timeoutId);
    endIntent?.();
    endIntent = null;
  };
}

/**
 * Prewarms the threads behind the jump-hint numbers once they have been on
 * screen a moment (the first few only).
 */
export function prewarmThreadJumpTargets(refs: ReadonlyArray<ScopedThreadRef>): () => void {
  return holdIntentAfterDwell(
    refs.slice(0, THREAD_JUMP_PREWARM_LIMIT),
    THREAD_JUMP_PREWARM_DWELL_MS,
  );
}

/**
 * Prewarms the thread a list highlights (a search result under the keyboard
 * or the pointer) once the highlight rests on it as long as a pointer rests
 * on a sidebar row, so arrowing past results starts nothing.
 */
export function prewarmHighlightedThread(ref: ScopedThreadRef): () => void {
  return holdIntentAfterDwell([ref], THREAD_ROW_HOVER_DWELL_MS);
}

/**
 * Starts loading a thread the user just chose to open, ahead of its chat
 * mounting, as a tapped sidebar row does. Call it before navigating there.
 */
export function holdThreadDetailForOpen(ref: ScopedThreadRef): void {
  threadDetails.holdForOpen(ref.environmentId, ref.threadId, THREAD_ROW_TAP_HOLD_MS);
}

/**
 * The environment whose server runs on this machine (reached over loopback),
 * if any: the desktop app's own, or a local `threadlines` opened in a
 * browser. A primary environment reached by hostname is remote like any
 * saved one.
 */
export function readLocalEnvironmentId(): EnvironmentId | null {
  const primary = getPrimaryKnownEnvironment();
  if (!primary?.environmentId) {
    return null;
  }
  try {
    return isLoopbackHostname(new URL(primary.target.httpBaseUrl).hostname)
      ? primary.environmentId
      : null;
  } catch {
    return null;
  }
}

/**
 * Prewarms these threads one at a time when the page is idle and nothing in
 * the foreground is loading. They stay retained until the cancel runs. Only
 * this machine's own threads take part: over a network or relayed connection
 * a detail is too costly to fetch on speculation, so those load on intent.
 */
export function requestIdleThreadDetailPrewarm(refs: ReadonlyArray<ScopedThreadRef>): () => void {
  const localEnvironmentId = readLocalEnvironmentId();
  return threadDetails.requestIdlePrewarm(
    localEnvironmentId ? refs.filter((ref) => ref.environmentId === localEnvironmentId) : [],
  );
}

/**
 * Prewarms a thread when a pointer rests on its row, or a finger lands on it
 * (any element under `target` carrying `data-thread-key`). Returns the cleanup.
 */
export function bindThreadRowIntentPrewarm(
  target: Parameters<typeof bindThreadRowIntentPrewarmTo>[0],
): () => void {
  return bindThreadRowIntentPrewarmTo(target, (refs) =>
    threadDetails.holdIntent(refs, { graceMs: THREAD_INTENT_GRACE_MS }),
  );
}

const BROWSER_RESUME_RECONNECT_COOLDOWN_MS = 2_000;
const INITIAL_SERVER_CONFIG_SNAPSHOT_WAIT_MS = 150;
const NOOP = () => undefined;
/** Electron puts its own words in front of an error from the desktop side. */
const SSH_HTTP_STATUS_RE = /\[ssh_http:(\d+)\]\s/u;

function createDeferredPromise<T>() {
  let resolve: ((value: T) => void) | null = null;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });

  return {
    promise,
    resolve: (value: T) => {
      resolve?.(value);
      resolve = null;
    },
  };
}

async function waitForConfigSnapshot(
  promise: Promise<ServerConfig>,
  timeoutMs: number,
): Promise<ServerConfig | null> {
  return await new Promise<ServerConfig | null>((resolve) => {
    const timeoutId = globalThis.setTimeout(() => resolve(null), timeoutMs);
    promise.then(
      (config) => {
        clearTimeout(timeoutId);
        resolve(config);
      },
      () => {
        clearTimeout(timeoutId);
        resolve(null);
      },
    );
  });
}

function createSavedEnvironmentSyncScheduler() {
  let activeSync: Promise<void> | null = null;
  let queued = false;

  const run = async (): Promise<void> => {
    do {
      queued = false;
      await syncSavedEnvironmentConnections(listSavedEnvironmentRecords());
    } while (queued);
  };

  return () => {
    // Ahead of the queue: a sync under way can be waiting on the very
    // connection attempt this stops.
    leaveComputersDisconnectedElsewhere();
    if (activeSync) {
      queued = true;
      return activeSync;
    }

    activeSync = run()
      .catch(() => undefined)
      .finally(() => {
        activeSync = null;
      });

    return activeSync;
  };
}
function compareAppliedProjectionVersion(
  left: { readonly sequence: number; readonly updatedAt: string | null },
  right: { readonly sequence: number; readonly updatedAt: string | null },
): number {
  if (left.sequence !== right.sequence) {
    return left.sequence - right.sequence;
  }

  const leftUpdatedAt = left.updatedAt ?? "";
  const rightUpdatedAt = right.updatedAt ?? "";
  if (leftUpdatedAt === rightUpdatedAt) {
    return 0;
  }

  return leftUpdatedAt < rightUpdatedAt ? -1 : 1;
}

function toAppliedProjectionVersion(
  snapshot: Pick<OrchestrationShellSnapshot, "snapshotSequence" | "updatedAt">,
): {
  readonly sequence: number;
  readonly updatedAt: string;
} {
  return {
    sequence: snapshot.snapshotSequence,
    updatedAt: snapshot.updatedAt,
  };
}

export function shouldApplyProjectionSnapshot(input: {
  readonly current: {
    readonly sequence: number;
    readonly updatedAt: string | null;
  } | null;
  readonly next: Pick<OrchestrationShellSnapshot, "snapshotSequence" | "updatedAt">;
}): boolean {
  if (input.current === null) {
    return true;
  }

  return compareAppliedProjectionVersion(input.current, toAppliedProjectionVersion(input.next)) < 0;
}

export function shouldApplyProjectionEvent(input: {
  readonly current: {
    readonly sequence: number;
    readonly updatedAt: string | null;
  } | null;
  readonly sequence: number;
}): boolean {
  if (input.current === null) {
    return true;
  }

  return input.sequence > input.current.sequence;
}

function readLastAppliedProjectionVersion(environmentId: EnvironmentId): {
  readonly sequence: number;
  readonly updatedAt: string | null;
} | null {
  return lastAppliedProjectionVersionByEnvironment.get(environmentId) ?? null;
}

function markAppliedProjectionSnapshot(
  environmentId: EnvironmentId,
  snapshot: Pick<OrchestrationShellSnapshot, "snapshotSequence" | "updatedAt">,
): void {
  const nextVersion = toAppliedProjectionVersion(snapshot);
  const currentVersion = readLastAppliedProjectionVersion(environmentId);
  if (
    currentVersion !== null &&
    compareAppliedProjectionVersion(currentVersion, nextVersion) >= 0
  ) {
    return;
  }

  lastAppliedProjectionVersionByEnvironment.set(environmentId, nextVersion);
}

function markAppliedProjectionEvent(environmentId: EnvironmentId, sequence: number): void {
  const currentVersion = readLastAppliedProjectionVersion(environmentId);
  if (currentVersion !== null && sequence <= currentVersion.sequence) {
    return;
  }

  lastAppliedProjectionVersionByEnvironment.set(environmentId, {
    sequence,
    updatedAt: currentVersion?.updatedAt ?? null,
  });
}
function emitEnvironmentConnectionRegistryChange() {
  for (const listener of environmentConnectionListeners) {
    listener();
  }
}

function getRuntimeErrorFields(error: unknown) {
  return {
    lastError: error instanceof Error ? error.message : String(error),
    lastErrorAt: new Date().toISOString(),
  } as const;
}

function isoNow(): string {
  return new Date().toISOString();
}

function readSshHttpErrorStatus(error: unknown): number | null {
  if (!(error instanceof Error)) {
    return null;
  }

  const match = SSH_HTTP_STATUS_RE.exec(error.message);
  if (!match) {
    return null;
  }

  const parsed = Number.parseInt(match[1] ?? "", 10);
  return Number.isInteger(parsed) ? parsed : null;
}

function isSshHttpAuthError(error: unknown, status: number): boolean {
  return readSshHttpErrorStatus(error) === status;
}

function isDesktopSshTargetEqual(
  left: DesktopSshEnvironmentTarget | undefined,
  right: DesktopSshEnvironmentTarget | undefined,
): boolean {
  if (!left || !right) {
    return false;
  }

  return (
    left.alias === right.alias &&
    left.hostname === right.hostname &&
    left.username === right.username &&
    left.port === right.port
  );
}

function findSavedEnvironmentRecordByDesktopSshTarget(
  target: DesktopSshEnvironmentTarget | undefined,
): SavedEnvironmentRecord | null {
  if (!target) {
    return null;
  }

  return (
    listSavedEnvironmentRecords().find((record) =>
      isDesktopSshTargetEqual(record.desktopSsh, target),
    ) ?? null
  );
}

function buildSavedEnvironmentRegistryById(
  records: ReadonlyArray<SavedEnvironmentRecord>,
): Record<EnvironmentId, SavedEnvironmentRecord> {
  return Object.fromEntries(records.map((record) => [record.environmentId, record])) as Record<
    EnvironmentId,
    SavedEnvironmentRecord
  >;
}

type SavedEnvironmentRegistrySnapshot = ReadonlyMap<EnvironmentId, SavedEnvironmentRecord | null>;

function snapshotSavedEnvironmentRegistry(
  environmentIds: ReadonlyArray<EnvironmentId>,
): SavedEnvironmentRegistrySnapshot {
  return new Map(
    environmentIds.map((environmentId) => [
      environmentId,
      getSavedEnvironmentRecord(environmentId) ?? null,
    ]),
  );
}

async function persistSavedEnvironmentRegistryRollback(
  snapshot: SavedEnvironmentRegistrySnapshot,
): Promise<void> {
  const rolledBack = () => {
    const byId = buildSavedEnvironmentRegistryById(listSavedEnvironmentRecords());
    for (const [environmentId, record] of snapshot) {
      if (record) {
        byId[environmentId] = keepUserDisconnect(record, byId[environmentId]);
        continue;
      }
      delete byId[environmentId];
    }
    return byId;
  };
  await ensureLocalApi().persistence.setSavedEnvironmentRegistry(
    Object.values(rolledBack()).map((entry) => toPersistedSavedEnvironmentRecord(entry)),
  );
  // Read again: the user may have disconnected a computer during the save.
  useSavedEnvironmentRegistryStore.setState({ byId: rolledBack() });
}

async function resolveDesktopSshEnvironmentBootstrap(
  target: DesktopSshEnvironmentTarget,
  options?: { readonly issuePairingToken?: boolean },
): Promise<DesktopSshEnvironmentBootstrap> {
  const desktopBridge = window.desktopBridge;
  if (!desktopBridge) {
    throw new Error("SSH launch is only available in the desktop app.");
  }

  return await desktopBridge.ensureSshEnvironment(target, options);
}

function getDesktopSshBridge() {
  const desktopBridge = window.desktopBridge;
  if (!desktopBridge) {
    throw new Error("SSH launch is only available in the desktop app.");
  }
  return desktopBridge;
}

async function fetchDesktopSshEnvironmentDescriptor(httpBaseUrl: string) {
  return await getDesktopSshBridge().fetchSshEnvironmentDescriptor(httpBaseUrl);
}

async function bootstrapDesktopSshBearerSession(httpBaseUrl: string, credential: string) {
  return await getDesktopSshBridge().bootstrapSshBearerSession(httpBaseUrl, credential);
}

async function fetchDesktopSshSessionState(httpBaseUrl: string, bearerToken: string) {
  return await getDesktopSshBridge().fetchSshSessionState(httpBaseUrl, bearerToken);
}

async function resolveDesktopSshWebSocketConnectionUrl(
  wsBaseUrl: string,
  httpBaseUrl: string,
  bearerToken: string,
) {
  const issued = await getDesktopSshBridge().issueSshWebSocketToken(httpBaseUrl, bearerToken);
  const url = new URL(wsBaseUrl, window.location.origin);
  url.searchParams.set("wsToken", issued.token);
  return url.toString();
}

async function prepareSavedEnvironmentRecordForConnection(
  record: SavedEnvironmentRecord,
  options?: { readonly issuePairingToken?: boolean },
): Promise<{
  readonly record: SavedEnvironmentRecord;
  readonly pairingToken: string | null;
  readonly remotePort: number | null;
  readonly remoteServerKind: "external" | "managed" | null;
}> {
  if (!record.desktopSsh) {
    return {
      record,
      pairingToken: null,
      remotePort: null,
      remoteServerKind: null,
    };
  }

  // This starts Threadlines on the computer, which Disconnect has just stopped.
  if (isDisconnectedByUser(record.environmentId)) {
    throw new SavedEnvironmentConnectionCancelledError(record.environmentId);
  }
  const started = await resolveDesktopSshEnvironmentBootstrap(record.desktopSsh, options).then(
    (bootstrap) => ({ bootstrap }),
    (error: unknown) => ({ error }),
  );
  if (isDisconnectedByUser(record.environmentId)) {
    // Disconnected partway: this may have started it again, even if what came
    // after failed, so stop it again.
    await window.desktopBridge?.disconnectSshEnvironment(record.desktopSsh).catch(() => undefined);
    throw new SavedEnvironmentConnectionCancelledError(record.environmentId);
  }
  if ("error" in started) throw started.error;
  const { bootstrap } = started;
  return {
    record: await saveDesktopSshAddress(record, bootstrap),
    pairingToken: bootstrap.pairingToken,
    remotePort: bootstrap.remotePort ?? null,
    remoteServerKind: bootstrap.remoteServerKind ?? null,
  };
}

/** Each tunnel gets its own local port, so a computer's address changes with it. */
async function saveDesktopSshAddress(
  record: SavedEnvironmentRecord,
  bootstrap: DesktopSshEnvironmentBootstrap,
): Promise<SavedEnvironmentRecord> {
  const nextRecord: SavedEnvironmentRecord = {
    ...record,
    httpBaseUrl: bootstrap.httpBaseUrl,
    wsBaseUrl: bootstrap.wsBaseUrl,
    desktopSsh: bootstrap.target,
  };
  if (
    nextRecord.httpBaseUrl !== record.httpBaseUrl ||
    nextRecord.wsBaseUrl !== record.wsBaseUrl ||
    !isDesktopSshTargetEqual(nextRecord.desktopSsh, record.desktopSsh)
  ) {
    await persistSavedEnvironmentRecord(nextRecord);
    useSavedEnvironmentRegistryStore
      .getState()
      .upsert(keepUserDisconnect(nextRecord, getSavedEnvironmentRecord(record.environmentId)));
  }
  return nextRecord;
}

/** SSH or the computer refused this app, so only the user can connect it again. */
class DesktopSshSignInNeededError extends Error {}

/** Reconnects over SSH the user asked for that are still under way. */
const userSshReconnects = new Map<EnvironmentId, object>();

/** SSH computers this launch has tried in full, which can ask for a password. */
const sshComputersTriedAtLaunch = new Set<EnvironmentId>();

/**
 * Opens the tunnel to a computer again without the user: it never asks for a
 * password, and starts, stops and replaces nothing there. Reconnect does those.
 * Fails with `TransportUrlUnavailableError` when trying again later can help.
 */
async function resumeDesktopSshConnection(
  record: SavedEnvironmentRecord,
): Promise<SavedEnvironmentRecord> {
  const { environmentId, desktopSsh } = record;
  if (!desktopSsh || isDisconnectedByUser(environmentId)) {
    throw new SavedEnvironmentConnectionCancelledError(environmentId);
  }
  const result = await getDesktopSshBridge().resumeSshEnvironment(desktopSsh);
  if (!getSavedEnvironmentRecord(environmentId) || isDisconnectedByUser(environmentId)) {
    throw new SavedEnvironmentConnectionCancelledError(environmentId);
  }
  useSavedEnvironmentRuntimeStore
    .getState()
    .patch(environmentId, { serverStopped: result.status === "server-stopped" });
  switch (result.status) {
    case "ready":
      return await saveDesktopSshAddress(record, result.environment);
    case "unreachable":
      throw new TransportUrlUnavailableError(cantReachComputerMessage(record.label), {
        cause: result.message,
      });
    case "server-stopped":
      throw new TransportUrlUnavailableError(serverStoppedMessage(record.label));
    case "sign-in-needed":
      throw new DesktopSshSignInNeededError(result.message);
    case "failed":
      throw new Error(result.message);
  }
}

/**
 * The address for one connection attempt over SSH. When nothing answers behind
 * the tunnel, it has closed, so this opens it again first.
 */
async function resolveDesktopSshSocketUrl(
  record: SavedEnvironmentRecord,
  bearerToken: string,
): Promise<string> {
  const resolveUrl = async (current: SavedEnvironmentRecord) => {
    try {
      return await resolveDesktopSshWebSocketConnectionUrl(
        current.wsBaseUrl,
        current.httpBaseUrl,
        bearerToken,
      );
    } catch (error) {
      const status = readSshHttpErrorStatus(error);
      if (status !== null && !isTemporaryHttpStatus(status)) throw error;
      throw new TransportUrlUnavailableError(cantReachComputerMessage(record.label), {
        cause: error,
      });
    }
  };
  try {
    return await resolveUrl(record);
  } catch (error) {
    // It answered, so the tunnel is fine.
    if (!(error instanceof TransportUrlUnavailableError)) throw error;
    if (readSshHttpErrorStatus(error.cause) !== null) throw error;
  }
  return await resolveUrl(await resumeDesktopSshConnection(record));
}

async function issueDesktopSshBearerSession(record: SavedEnvironmentRecord): Promise<{
  readonly record: SavedEnvironmentRecord;
  readonly bearerToken: string;
  readonly role: AuthSessionRole | null;
}> {
  const registrySnapshot = snapshotSavedEnvironmentRegistry([record.environmentId]);
  const prepared = await prepareSavedEnvironmentRecordForConnection(record, {
    issuePairingToken: true,
  });
  if (!prepared.pairingToken) {
    await persistSavedEnvironmentRegistryRollback(registrySnapshot);
    throw new Error("Desktop SSH launch did not return a pairing token.");
  }

  const bearerSession = await bootstrapDesktopSshBearerSession(
    prepared.record.httpBaseUrl,
    prepared.pairingToken,
  ).catch(async (error) => {
    await persistSavedEnvironmentRegistryRollback(registrySnapshot);
    const detail = [
      `local ${prepared.record.httpBaseUrl}`,
      `remote port ${prepared.remotePort ?? "unknown"}`,
      prepared.remoteServerKind ? `remote server ${prepared.remoteServerKind}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message} (${detail})`);
  });
  const didPersistBearerToken = await writeSavedEnvironmentBearerToken(
    prepared.record.environmentId,
    bearerSession.sessionToken,
  );
  if (!didPersistBearerToken) {
    await persistSavedEnvironmentRegistryRollback(registrySnapshot);
    throw new Error("Unable to persist saved environment credentials.");
  }

  return {
    record: prepared.record,
    bearerToken: bearerSession.sessionToken,
    role: bearerSession.role ?? null,
  };
}

export const RELAY_LINK_EXPIRED_MESSAGE =
  "This phone link no longer works. On your computer, open Settings › Connections › Connect a device and scan the new QR code.";

/**
 * Marks a relay-paired environment as permanently unpairable (relay session
 * expired or deleted) and tears down its connection so the transport stops
 * retrying a handshake that can never succeed.
 */
export async function markRelaySavedEnvironmentLinkExpired(
  environmentId: EnvironmentId,
): Promise<void> {
  await disconnectSavedEnvironment(environmentId).catch(() => undefined);
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
    authState: "requires-auth",
    connectionState: "disconnected",
    role: null,
    lastError: RELAY_LINK_EXPIRED_MESSAGE,
    lastErrorAt: isoNow(),
  });
}

/**
 * What this app says once a computer stops accepting its sign-in, because it
 * ran out or the computer removed it. An SSH computer signs in again by itself
 * on the next connect; any other needs a new code from that computer.
 */
export function savedEnvironmentSignInEndedMessage(input: {
  readonly label: string;
  readonly viaSsh?: boolean;
}): string {
  return input.viaSsh
    ? `Your sign-in to ${input.label} has ended. Reconnect to sign in again.`
    : `Your sign-in to ${input.label} has ended. Connect again with a new code.`;
}

function signInEndedFields(record: SavedEnvironmentRecord) {
  return {
    authState: "requires-auth",
    connectionState: "disconnected",
    role: null,
    lastError: savedEnvironmentSignInEndedMessage({
      label: record.label,
      viaSsh: Boolean(record.desktopSsh),
    }),
    lastErrorAt: isoNow(),
  } as const;
}

/**
 * A computer answered and refused the saved sign-in while this app was asking
 * for a connection. Trying again can't help, and the transport's own report of
 * it reads as an unknown socket error. So this says what happened and tears the
 * connection down. The sign-in stays saved: a refusal can also mean that computer
 * couldn't check it just then, and Reconnect or the next launch asks again. Over
 * SSH, connecting makes a new sign-in, so a refused one is dropped. Threadlines
 * keeps running there: only the user's Disconnect stops it.
 */
function markSavedEnvironmentSignInEnded(
  record: SavedEnvironmentRecord,
  client: WsRpcClient,
  error: unknown,
): void {
  const { environmentId } = record;
  // Now, so the transport's report that follows this refusal finds it said.
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, signInEndedFields(record));
  clearRetryWindow(environmentId);
  void detachSavedEnvironment(environmentId)
    .catch(() => undefined)
    .then(async () => {
      // Disconnecting says it was disconnected; what ended it still stands,
      // unless the computer was paired again in the meantime.
      if (!isCurrentSavedEnvironmentClient(environmentId, client)) return;
      useSavedEnvironmentRuntimeStore.getState().patch(environmentId, signInEndedFields(record));
      if (record.desktopSsh && isSshHttpAuthError(error, 401)) {
        await removeSavedEnvironmentBearerToken(environmentId);
      }
    });
}

/**
 * The newest client made for each saved computer. A ticket request can answer
 * after the computer was paired again or removed, and a refusal of that old
 * sign-in says nothing about the one replacing it.
 */
const currentSavedEnvironmentClients = new Map<EnvironmentId, WsRpcClient>();

function isCurrentSavedEnvironmentClient(environmentId: EnvironmentId, client: WsRpcClient) {
  const record = getSavedEnvironmentRecord(environmentId);
  return record
    ? !record.relay && currentSavedEnvironmentClients.get(environmentId) === client
    : false;
}

function setRuntimeConnecting(environmentId: EnvironmentId) {
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
    connectionState: "connecting",
    retriesPaused: false,
    serverStopped: false,
    serverConfigStale: true,
    replacedByAnotherWindow: false,
    nextRetryAtMs: null,
    relayIssue: null,
    lastError: null,
    lastErrorAt: null,
  });
}

function setRuntimeConnected(environmentId: EnvironmentId) {
  clearRetryWindow(environmentId);
  const connectedAt = isoNow();
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
    connectionState: "connected",
    retriesPaused: false,
    serverStopped: false,
    authState: "authenticated",
    connectedAt,
    disconnectedAt: null,
    replacedByAnotherWindow: false,
    nextRetryAtMs: null,
    relayIssue: null,
    lastError: null,
    lastErrorAt: null,
  });
  useSavedEnvironmentRegistryStore.getState().markConnected(environmentId, connectedAt);
}

function setRuntimeDisconnected(environmentId: EnvironmentId, reason?: string | null) {
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
    connectionState: "disconnected",
    serverConfigStale: true,
    disconnectedAt: isoNow(),
    ...(reason && reason.trim().length > 0
      ? {
          lastError: reason,
          lastErrorAt: isoNow(),
        }
      : {}),
  });
}

function isRelayV2Record(record: SavedEnvironmentRecord | null | undefined): boolean {
  const relay = record?.relay;
  return Boolean(relay && "version" in relay && relay.version === 2);
}

/**
 * Whether an environment currently runs over a metered relay rather than a
 * local or direct (LAN/Tailscale) connection. Relay v2 records default to
 * metered until `onRoute("direct")` confirms a direct path.
 */
function isMeteredRelayRoute(environmentId: EnvironmentId): boolean {
  const record = getSavedEnvironmentRecord(environmentId);
  if (!record?.relay) return false;
  if (!isRelayV2Record(record)) return true;
  const route = useSavedEnvironmentRuntimeStore.getState().byId[environmentId]?.route ?? null;
  return route !== "direct";
}

type RelayHoldKind = "offline" | "limit" | "replaced" | "access-removed";

interface RelayHoldEntry {
  readonly kind: RelayHoldKind;
  until: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** While the relay route is held, its direct routes are still tried now and then. */
  probe: ReturnType<typeof setInterval> | null;
  probeInFlight: boolean;
}

/**
 * Relay ("Connect a device") computers the client should leave alone for a
 * while. Every connect attempt costs the shared free relay allowance, so an
 * offline host is retried slowly, a used-up allowance waits, and a removed
 * device waits until it pairs again. Cleared by an explicit Connect.
 */
const relayHolds = new Map<EnvironmentId, RelayHoldEntry>();
const RELAY_HOLD_DIRECT_PROBE_MS = 60_000;
/** How often a live relay session checks whether a direct route came back into reach. */
const RELAY_DIRECT_UPGRADE_PROBE_MS = 2 * 60_000;
/** Only disrupt an active relay when a direct route answers well inside the normal race budget. */
const DIRECT_UPGRADE_PROBE_TIMEOUT_MS = 1_000;
const RELAY_RESUME_WAKE_MIN_HIDDEN_MS = 5_000;
const relayDirectUpgradeProbes = new Map<EnvironmentId, ReturnType<typeof setInterval>>();
const relayDirectUpgradeInFlight = new Set<EnvironmentId>();
const relayDirectUpgradePending = new Set<EnvironmentId>();
const relayDirectUpgradeSuppressed = new Set<EnvironmentId>();
/** Tracks the active v2 pairing deviceId per computer so cross-tab re-pairs reset stale holds. */
const knownRelayDeviceIds = new Map<EnvironmentId, string>();
const relayOfflineAttempts = new Map<EnvironmentId, number>();
const RELAY_OFFLINE_RETRY_MS = [30_000, 60_000, 120_000, 300_000] as const;
const RELAY_LIMIT_RETRY_MS = 15 * 60_000;

// One deadline for the whole outage. A failed handshake can move from the
// socket to a relay hold or a direct check without starting the clock over.
const retryDeadlines = new Map<EnvironmentId, ReturnType<typeof setTimeout>>();

function clearRetryWindow(environmentId: EnvironmentId): void {
  stopRelayOnlineWatch(environmentId);
  clearRetryDeadline(environmentId);
}

function clearRetryDeadline(environmentId: EnvironmentId): void {
  const timer = retryDeadlines.get(environmentId);
  if (timer === undefined) return;
  clearTimeout(timer);
  retryDeadlines.delete(environmentId);
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, { retryStartedAtMs: null });
}

function savedRetryDelay(environmentId: EnvironmentId, normalMs: number): number {
  const store = useSavedEnvironmentRuntimeStore.getState();
  const startedAt = store.byId[environmentId]?.retryStartedAtMs;
  if (startedAt != null) return savedRetryDelayMs(Date.now() - startedAt, normalMs);
  const now = Date.now();
  const timer = setTimeout(() => pauseSavedRetries(environmentId), SAVED_RETRY_WINDOW_MS);
  retryDeadlines.set(environmentId, timer);
  store.patch(environmentId, { retryStartedAtMs: now });
  return normalMs;
}

// Check the clock on wake as well. A laptop can sleep through the deadline
// and run an older retry timer first when it wakes.
function pauseSavedRetries(environmentId: EnvironmentId): boolean {
  const store = useSavedEnvironmentRuntimeStore.getState();
  const runtime = store.byId[environmentId];
  if (!runtime) return false;
  if (runtime.retriesPaused) return true;
  const start = runtime.retryStartedAtMs;
  if (start == null || Date.now() - start < SAVED_RETRY_WINDOW_MS) return false;
  clearRetryDeadline(environmentId);
  if (
    !getSavedEnvironmentRecord(environmentId) ||
    isDisconnectedByUser(environmentId) ||
    runtime.authState === "requires-auth" ||
    runtime.replacedByAnotherWindow ||
    runtime.connectionState === "connected"
  ) {
    return false;
  }
  clearRelayHold(environmentId);
  relayOfflineAttempts.delete(environmentId);
  void detachSavedEnvironment(environmentId).catch(() => undefined);
  store.patch(environmentId, {
    retriesPaused: true,
    waitingToReconnect: false,
    nextRetryAtMs: null,
    lastError: null,
    lastErrorAt: null,
  });
  return true;
}

function nextRetryAt(environmentId: EnvironmentId, delayMs: number): number | null {
  const start = useSavedEnvironmentRuntimeStore.getState().byId[environmentId]?.retryStartedAtMs;
  const next = Date.now() + delayMs;
  return start != null && next >= start + SAVED_RETRY_WINDOW_MS ? null : next;
}

/** After the short recovery period, a scheduled attempt already checks all
 * routes. Ordinary tab changes and extra route probes must not undo the delay. */
function skipBackgroundWake(environmentId: EnvironmentId): boolean {
  const runtime = useSavedEnvironmentRuntimeStore.getState().byId[environmentId];
  return (
    runtime?.retriesPaused === true ||
    (runtime?.retryStartedAtMs != null &&
      Date.now() - runtime.retryStartedAtMs >= NORMAL_RETRY_WINDOW_MS)
  );
}

function isRelayHeld(environmentId: EnvironmentId): boolean {
  const hold = relayHolds.get(environmentId);
  return hold !== undefined && hold.until > Date.now();
}

function clearRelayHold(environmentId: EnvironmentId): boolean {
  const hold = relayHolds.get(environmentId);
  if (hold === undefined) return false;
  if (hold.timer) clearTimeout(hold.timer);
  if (hold.probe) clearInterval(hold.probe);
  relayHolds.delete(environmentId);
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
    waitingToReconnect: false,
    nextRetryAtMs: null,
    relayIssue: null,
  });
  return true;
}

function clearRelayDirectUpgradeProbe(environmentId: EnvironmentId): void {
  const timer = relayDirectUpgradeProbes.get(environmentId);
  if (timer === undefined) return;
  clearInterval(timer);
  relayDirectUpgradeProbes.delete(environmentId);
}

function runRelayDirectUpgradeProbe(environmentId: EnvironmentId): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  if (
    relayDirectUpgradeInFlight.has(environmentId) ||
    relayDirectUpgradeSuppressed.has(environmentId)
  ) {
    return;
  }
  const runtime = useSavedEnvironmentRuntimeStore.getState().byId[environmentId];
  if (runtime?.connectionState !== "connected" || runtime.route !== "relay") return;
  const record = getSavedEnvironmentRecord(environmentId);
  if (!record || !isRelayV2Record(record)) return;
  const relay = record.relay;
  if (!relay || !("version" in relay)) return;
  const routeCount = usableDirectRoutes(relay.directRoutes ?? []).length;
  if (routeCount === 0) return;
  relayDirectUpgradeInFlight.add(environmentId);
  void resolveSecureRelayTarget(environmentId)
    .then((target) => probeDirectRoutes(target, undefined, DIRECT_UPGRADE_PROBE_TIMEOUT_MS))
    .then((route) => {
      if (!route) return;
      const latest = useSavedEnvironmentRuntimeStore.getState().byId[environmentId];
      if (latest?.connectionState === "connected" && latest.route === "relay") {
        relayDirectUpgradePending.add(environmentId);
        void retrySavedEnvironment(environmentId).catch(() => {
          relayDirectUpgradePending.delete(environmentId);
        });
      }
    })
    .catch(() => undefined)
    .finally(() => {
      relayDirectUpgradeInFlight.delete(environmentId);
      // Access allowed during the check brought routes it didn't try.
      if (usableDirectRoutes(relay.directRoutes ?? []).length > routeCount) {
        runRelayDirectUpgradeProbe(environmentId);
      }
    });
}

function scheduleRelayDirectUpgradeProbe(environmentId: EnvironmentId): void {
  clearRelayDirectUpgradeProbe(environmentId);
  if (relayDirectUpgradeSuppressed.has(environmentId)) return;
  const record = getSavedEnvironmentRecord(environmentId);
  const relay = record?.relay;
  // Each check decides which routes this page can use by then, since the user
  // can allow local network access at any time.
  if (
    !record ||
    !relay ||
    !("version" in relay) ||
    relay.version !== 2 ||
    !relay.directRoutes?.length
  ) {
    return;
  }
  const timer = setInterval(() => {
    runRelayDirectUpgradeProbe(environmentId);
  }, RELAY_DIRECT_UPGRADE_PROBE_MS);
  relayDirectUpgradeProbes.set(environmentId, timer);
}

function cantReachComputerMessage(label: string): string {
  return `Can't reach ${label}. It may be asleep, off, or offline. Threadlines will connect when it's back.`;
}

function serverStoppedMessage(label: string): string {
  return `Threadlines isn't running on ${label}. Reconnect to start it.`;
}

/** A computer that answers with one of these may well take the next request. */
function isTemporaryHttpStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

interface UnreachableSavedEnvironment {
  readonly attempt: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Over SSH: the failed connect this is looking into. */
  readonly failure?: unknown;
}

/**
 * Direct and SSH computers whose connection could not be made because they did
 * not answer, most often a computer that was asleep when this app started. Each
 * is checked now and then, a direct one with an unauthenticated request and an
 * SSH one by opening its tunnel (see `resumeDesktopSshConnection`), and
 * reconnected as soon as it answers. Relay computers have their own holds.
 */
const unreachableSavedEnvironments = new Map<EnvironmentId, UnreachableSavedEnvironment>();

/** See `SavedEnvironmentRecord.disconnectedByUser`. */
function isDisconnectedByUser(environmentId: EnvironmentId): boolean {
  return getSavedEnvironmentRecord(environmentId)?.disconnectedByUser === true;
}

function liftUserDisconnect(environmentId: EnvironmentId): void {
  useSavedEnvironmentRegistryStore.getState().setDisconnectedByUser(environmentId, false);
}

/** The computer did not answer, which can clear up on its own. */
function isUnreachableConnectFailure(error: unknown): boolean {
  return (
    isRemoteEnvironmentUnreachableError(error) ||
    error instanceof TransportRequestRetriesExhaustedError
  );
}

/**
 * After a connect failed: a direct or SSH computer that did not answer is
 * checked again until it does. Any other failure, like a refused or missing
 * credential, waits for the user.
 */
function waitForUnreachableSavedEnvironment(record: SavedEnvironmentRecord, error: unknown): void {
  if (isSavedEnvironmentConnectionCancelledError(error)) {
    return;
  }
  if (
    activeService === null ||
    record.relay ||
    isDisconnectedByUser(record.environmentId) ||
    (!record.desktopSsh && !isUnreachableConnectFailure(error))
  ) {
    stopWaitingForUnreachableSavedEnvironment(record.environmentId);
    return;
  }
  if (record.desktopSsh) {
    void waitForUnreachableSshEnvironment(record, error);
    return;
  }
  setRuntimeDisconnected(record.environmentId, cantReachComputerMessage(record.label));
  const previous = unreachableSavedEnvironments.get(record.environmentId);
  scheduleUnreachableSavedEnvironmentCheck(
    record.environmentId,
    previous === undefined ? 0 : previous.attempt + 1,
  );
}

/**
 * After a connect over SSH failed. What the full attempt fails with arrives as
 * plain text, so this asks once more, quietly, where the computer stands. One
 * that may come back is checked again; otherwise what failed stands, for the
 * user to read.
 */
async function waitForUnreachableSshEnvironment(
  record: SavedEnvironmentRecord,
  error: unknown,
): Promise<void> {
  const { environmentId } = record;
  const previous = unreachableSavedEnvironments.get(environmentId);
  // Callers that shared one attempt share its failure too.
  if (previous?.failure === error && error !== undefined) return;
  if (previous?.timer) clearTimeout(previous.timer);
  const entry: UnreachableSavedEnvironment = {
    attempt: previous === undefined ? 0 : previous.attempt + 1,
    timer: null,
    failure: error,
  };
  unreachableSavedEnvironments.set(environmentId, entry);
  setRuntimeError(environmentId, error);
  const isQuietFailure =
    error instanceof TransportUrlUnavailableError || error instanceof DesktopSshSignInNeededError;
  const failure = isQuietFailure
    ? { error }
    : await resumeDesktopSshConnection(record).then(
        () => null,
        (quietError: unknown) => ({ error: quietError }),
      );
  // Connected, disconnected or checked from elsewhere in the meantime.
  if (unreachableSavedEnvironments.get(environmentId) !== entry) return;
  if (failure === null) {
    // It came back just now, which is worth one more try. A second one that
    // fails while the computer answers has another cause.
    if (previous === undefined) {
      scheduleUnreachableSavedEnvironmentCheck(environmentId, entry.attempt);
    } else {
      stopWaitingForUnreachableSavedEnvironment(environmentId);
    }
    return;
  }
  settleQuietSshFailure(record, entry.attempt, failure.error, error);
}

/** Check again after a quiet attempt that can work later, and leave any other to the user. */
function settleQuietSshFailure(
  record: SavedEnvironmentRecord,
  nextAttempt: number,
  error: unknown,
  reported: unknown = error,
): void {
  const { environmentId } = record;
  if (error instanceof TransportUrlUnavailableError) {
    setRuntimeDisconnected(environmentId, error.message);
    scheduleUnreachableSavedEnvironmentCheck(environmentId, nextAttempt);
    return;
  }
  stopWaitingForUnreachableSavedEnvironment(environmentId);
  if (error instanceof DesktopSshSignInNeededError) {
    useSavedEnvironmentRuntimeStore.getState().patch(environmentId, signInEndedFields(record));
  } else if (!isSavedEnvironmentConnectionCancelledError(error)) {
    setRuntimeError(environmentId, reported);
  }
}

function scheduleUnreachableSavedEnvironmentCheck(
  environmentId: EnvironmentId,
  attempt: number,
  delayMs = savedRetryDelay(environmentId, getWsReconnectDelayMsForRetry(attempt)),
): void {
  const previous = unreachableSavedEnvironments.get(environmentId);
  if (previous?.timer) clearTimeout(previous.timer);
  const entry: UnreachableSavedEnvironment = { attempt, timer: null };
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (pauseSavedRetries(environmentId)) return;
    void checkUnreachableSavedEnvironment(environmentId, entry);
  }, delayMs);
  unreachableSavedEnvironments.set(environmentId, entry);
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
    waitingToReconnect: true,
    nextRetryAtMs: nextRetryAt(environmentId, delayMs),
  });
}

function stopWaitingForUnreachableSavedEnvironment(environmentId: EnvironmentId): void {
  const entry = unreachableSavedEnvironments.get(environmentId);
  if (entry === undefined) return;
  if (entry.timer) clearTimeout(entry.timer);
  unreachableSavedEnvironments.delete(environmentId);
  useSavedEnvironmentRuntimeStore
    .getState()
    .patch(environmentId, { waitingToReconnect: false, nextRetryAtMs: null });
}

/**
 * Check every computer waiting to answer right away, starting its backoff
 * over. One whose check is already out is left to finish it.
 */
function checkUnreachableSavedEnvironmentsNow(online: boolean): void {
  for (const [environmentId, entry] of unreachableSavedEnvironments) {
    if (!online && skipBackgroundWake(environmentId)) continue;
    if (entry.timer !== null) {
      scheduleUnreachableSavedEnvironmentCheck(environmentId, 0, 0);
    }
  }
}

async function checkUnreachableSavedEnvironment(
  environmentId: EnvironmentId,
  entry: UnreachableSavedEnvironment,
): Promise<void> {
  const isCurrent = () => unreachableSavedEnvironments.get(environmentId) === entry;
  const record = getSavedEnvironmentRecord(environmentId);
  if (!record || environmentConnections.has(environmentId)) {
    if (isCurrent()) stopWaitingForUnreachableSavedEnvironment(environmentId);
    return;
  }
  const failure = await (
    record.desktopSsh
      ? resumeDesktopSshConnection(record)
      : fetchRemoteEnvironmentDescriptor({ httpBaseUrl: record.httpBaseUrl })
  ).then(
    () => null,
    (error: unknown) => ({ error }),
  );
  // Stopped, or rescheduled from elsewhere, while the check was out.
  if (!isCurrent()) return;
  if (record.desktopSsh && failure) {
    settleQuietSshFailure(record, entry.attempt + 1, failure.error);
    return;
  }
  if (failure && isRemoteEnvironmentUnreachableError(failure.error)) {
    scheduleUnreachableSavedEnvironmentCheck(environmentId, entry.attempt + 1);
    return;
  }
  // It answers, so connect the way Reconnect does. If that still finds it
  // unreachable, the failure schedules the next check.
  await retrySavedEnvironment(environmentId).then(
    () => {
      if (isCurrent()) stopWaitingForUnreachableSavedEnvironment(environmentId);
    },
    () => undefined,
  );
}

/**
 * Everything a secure connection to a "Connect a device" computer needs: its
 * pinned key, this device's key, the direct routes it last reported, and the
 * relay route unless that is on hold.
 */
async function resolveSecureRelayTarget(environmentId: EnvironmentId): Promise<SecureRelayTarget> {
  const record = getSavedEnvironmentRecord(environmentId);
  const relay = record?.relay;
  if (!record || !relay || !("version" in relay) || relay.version !== 2 || !relay.hostPublicKey) {
    throw new Error("This computer was connected before encryption and has to be connected again.");
  }
  const credentials = await readRelayDeviceCredentials(environmentId);
  if (!credentials) {
    throw new Error("This computer's keys are missing. Connect it again.");
  }
  await localNetworkAccessKnown();
  return {
    hostId: relay.hostId,
    deviceId: relay.deviceId,
    hostPublicKey: relay.hostPublicKey,
    deviceKey: credentials.deviceKey,
    directRoutes: relay.directRoutes ?? [],
    relay: isRelayHeld(environmentId)
      ? null
      : { url: record.wsBaseUrl, protocols: relayWebSocketProtocols(credentials.deviceSecret) },
  };
}

/**
 * Has the browser ask for local network access, from a tap. Allowing it moves
 * this computer, and every other saved one in reach, off the relay through
 * `onLocalNetworkAllowed`.
 */
export async function connectOnThisNetwork(environmentId: EnvironmentId): Promise<void> {
  await askForLocalNetwork(await resolveSecureRelayTarget(environmentId));
}

/** Saves the host's latest direct routes on its record (used from the next connection on). */
async function saveDirectRoutes(
  environmentId: EnvironmentId,
  routes: ReadonlyArray<string>,
): Promise<void> {
  const record = getSavedEnvironmentRecord(environmentId);
  const relay = record?.relay;
  if (!record || !relay || !("version" in relay) || relay.version !== 2) return;
  const changed = await persistSavedEnvironmentDirectRoutes(environmentId, relay.deviceId, routes);
  if (changed) {
    relayDirectUpgradeSuppressed.delete(environmentId);
  }
}

function probeHeldRelayDirectRoutes(environmentId: EnvironmentId, hold: RelayHoldEntry): void {
  if (relayHolds.get(environmentId) !== hold || hold.probeInFlight) return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  const record = getSavedEnvironmentRecord(environmentId);
  const relay = record?.relay;
  if (!record || !relay || !("version" in relay) || relay.version !== 2) return;
  const routeCount = usableDirectRoutes(relay.directRoutes ?? []).length;
  if (routeCount === 0) return;
  hold.probeInFlight = true;
  void resolveSecureRelayTarget(environmentId)
    .then((target) => probeDirectRoutes(target))
    .then((route) => {
      if (!route || relayHolds.get(environmentId) !== hold) return;
      clearRelayHold(environmentId);
      void retrySavedEnvironment(environmentId).catch(() => undefined);
    })
    .catch(() => undefined)
    .finally(() => {
      hold.probeInFlight = false;
      // Access allowed during the check brought routes it didn't try.
      if (usableDirectRoutes(relay.directRoutes ?? []).length > routeCount) {
        probeHeldRelayDirectRoutes(environmentId, hold);
      }
    });
}

function holdRelayEnvironment(
  environmentId: EnvironmentId,
  issue: NonNullable<SavedEnvironmentRuntimeState["relayIssue"]>,
  normalDelayMs: number,
  reason: string,
): void {
  clearRelayHold(environmentId);
  clearRelayDirectUpgradeProbe(environmentId);
  const willRetry = Number.isFinite(normalDelayMs);
  // A busy or rate-limited relay follows its own recovery schedule. The
  // computer may still be online through a direct route.
  const offline = issue === "host-offline" || issue === "no-route" || issue === "protocol";
  if (!offline) clearRetryWindow(environmentId);
  const delayMs = offline ? savedRetryDelay(environmentId, normalDelayMs) : normalDelayMs;
  const hold: RelayHoldEntry = {
    kind: issue === "busy" ? "limit" : offline ? "offline" : issue,
    until: Date.now() + delayMs,
    timer: null,
    probe: null,
    probeInFlight: false,
  };
  if (willRetry) {
    hold.timer = setTimeout(() => {
      if (relayHolds.get(environmentId) !== hold) return;
      if (pauseSavedRetries(environmentId)) return;
      clearRelayHold(environmentId);
      if (getSavedEnvironmentRecord(environmentId) && !isDisconnectedByUser(environmentId)) {
        void retrySavedEnvironment(environmentId).catch(() => undefined);
      }
    }, delayMs);
  }
  // A retryable relay hold doesn't stop a computer reachable over a usable
  // direct route: keep checking while the app is visible and come back as soon
  // as one answers. Non-retryable holds (access removed, replaced by another
  // window) never probe direct routes.
  const record = getSavedEnvironmentRecord(environmentId);
  if (record?.relay && "version" in record.relay && record.relay.version === 2) {
    knownRelayDeviceIds.set(environmentId, record.relay.deviceId);
    if (issue === "host-offline") {
      void watchRelayOnline(
        environmentId,
        record.relay,
        () => wakeRelayEnvironmentIfHostOnline(environmentId),
        () => markRelayV2AccessRemoved(environmentId),
        () =>
          useSavedEnvironmentRuntimeStore.getState().byId[environmentId]?.retriesPaused === true,
      ).catch(() => undefined);
    }
  }
  const hasDirectRoutes =
    willRetry &&
    record?.relay !== undefined &&
    "version" in record.relay &&
    record.relay.version === 2 &&
    (record.relay.directRoutes ?? []).length > 0;
  if (hasDirectRoutes && !skipBackgroundWake(environmentId)) {
    hold.probe = setInterval(() => {
      if (relayHolds.get(environmentId) !== hold || skipBackgroundWake(environmentId)) {
        if (hold.probe) clearInterval(hold.probe);
        hold.probe = null;
        return;
      }
      probeHeldRelayDirectRoutes(environmentId, hold);
    }, RELAY_HOLD_DIRECT_PROBE_MS);
  }
  relayHolds.set(environmentId, hold);
  void detachSavedEnvironment(environmentId, reason).catch(() => undefined);
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
    relayIssue: issue,
    retriesPaused: false,
    waitingToReconnect: willRetry,
    nextRetryAtMs: willRetry ? nextRetryAt(environmentId, delayMs) : null,
    replacedByAnotherWindow: issue === "replaced",
    ...(issue === "access-removed" ? { authState: "requires-auth", role: null } : {}),
  });
}

export function wakeRelayEnvironmentIfHostOnline(environmentId: EnvironmentId): void {
  if (getSavedEnvironmentRecord(environmentId)?.relay) wakeSavedEnvironment(environmentId);
}

/** A chat opened, the network returned, or we just heard from the host.
 * Only interrupt a scheduled wait. Never take over someone else's session. */
export function wakeSavedEnvironment(environmentId: EnvironmentId): void {
  const record = getSavedEnvironmentRecord(environmentId);
  if (!record || isPendingRelayJoin(record)) return;
  pauseSavedRetries(environmentId);
  const runtime = useSavedEnvironmentRuntimeStore.getState().byId[environmentId];
  if (
    !runtime ||
    isDisconnectedByUser(environmentId) ||
    runtime.replacedByAnotherWindow ||
    runtime.authState === "requires-auth" ||
    runtime.connectionState === "connected" ||
    runtime.connectionState === "connecting" ||
    pendingSavedEnvironmentConnections.has(environmentId)
  ) {
    return;
  }
  const hold = relayHolds.get(environmentId);
  if (hold && hold.kind !== "offline") return;
  const check = unreachableSavedEnvironments.get(environmentId);
  if (check) {
    if (check.timer !== null) scheduleUnreachableSavedEnvironmentCheck(environmentId, 0, 0);
    return;
  }
  if (!hold && !runtime.retriesPaused && runtime.retryStartedAtMs == null) return;
  relayOfflineAttempts.delete(environmentId);
  if (record.desktopSsh && !environmentConnections.has(environmentId)) {
    // Connecting from nothing can ask for the password, which takes a Reconnect.
    setRuntimeConnecting(environmentId);
    scheduleUnreachableSavedEnvironmentCheck(environmentId, 0, 0);
    return;
  }
  void retrySavedEnvironment(environmentId).catch(() => undefined);
}

/**
 * Stops retries for a v2 relay device whose credentials the relay rejected
 * (401/404 or revoked), surfacing the terminal re-pair state immediately.
 */
export function markRelayV2AccessRemoved(environmentId: EnvironmentId): void {
  const record = getSavedEnvironmentRecord(environmentId);
  if (!record || !isRelayV2Record(record)) return;
  const label = record.label;
  holdRelayEnvironment(
    environmentId,
    "access-removed",
    Number.POSITIVE_INFINITY,
    `${label} removed this computer's access. Connect again with a new code.`,
  );
}

/** Maps a relay v2 close code to what the client does next. Returns true if handled. */
function handleRelayV2Close(environmentId: EnvironmentId, code: number): boolean {
  const label = getSavedEnvironmentRecord(environmentId)?.label ?? "That computer";
  switch (code) {
    case RELAY_CLOSE_CODE_ACCESS_REMOVED:
      markRelayV2AccessRemoved(environmentId);
      return true;
    case RELAY_CLOSE_CODE_DAILY_LIMIT:
      holdRelayEnvironment(
        environmentId,
        "limit",
        RELAY_LIMIT_RETRY_MS,
        `Today's relay allowance for ${label} is used up. It resets at midnight UTC.`,
      );
      return true;
    case RELAY_CLOSE_CODE_RELAY_BUSY:
      holdRelayEnvironment(
        environmentId,
        "busy",
        RELAY_LIMIT_RETRY_MS,
        "The relay is busy today. Threadlines will try again later.",
      );
      return true;
    case RELAY_CLOSE_CODE_HOST_OFFLINE:
    case SECURE_CLOSE_CODE_NO_ROUTE: {
      // Never let a follow-up NO_ROUTE (from a retry seeing an active hold)
      // downgrade a stronger terminal or quota hold.
      const activeHold = relayHolds.get(environmentId);
      if (
        code === SECURE_CLOSE_CODE_NO_ROUTE &&
        activeHold !== undefined &&
        activeHold.kind !== "offline" &&
        activeHold.until > Date.now()
      ) {
        return true;
      }
      const attempt = relayOfflineAttempts.get(environmentId) ?? 0;
      relayOfflineAttempts.set(environmentId, attempt + 1);
      holdRelayEnvironment(
        environmentId,
        code === RELAY_CLOSE_CODE_HOST_OFFLINE ? "host-offline" : "no-route",
        RELAY_OFFLINE_RETRY_MS[Math.min(attempt, RELAY_OFFLINE_RETRY_MS.length - 1)]!,
        cantReachComputerMessage(label),
      );
      return true;
    }
    case SECURE_CLOSE_CODE_PROTOCOL: {
      // A broken or tampered connection; retrying at once would only spend
      // the relay allowance on the same failure.
      const attempt = relayOfflineAttempts.get(environmentId) ?? 0;
      relayOfflineAttempts.set(environmentId, attempt + 1);
      holdRelayEnvironment(
        environmentId,
        "protocol",
        RELAY_OFFLINE_RETRY_MS[Math.min(attempt, RELAY_OFFLINE_RETRY_MS.length - 1)]!,
        `The secure connection to ${label} failed. Threadlines will try again shortly.`,
      );
      return true;
    }
    case RELAY_CLOSE_CODE_REPLACED:
      holdRelayEnvironment(
        environmentId,
        "replaced",
        Number.POSITIVE_INFINITY,
        `This computer connected to ${label} from another window.`,
      );
      return true;
    default:
      return false;
  }
}

function setRuntimeError(environmentId: EnvironmentId, error: unknown) {
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
    connectionState: "error",
    nextRetryAtMs: null,
    ...getRuntimeErrorFields(error),
  });
}

function coalesceOrchestrationUiEvents(
  events: ReadonlyArray<OrchestrationEvent>,
): OrchestrationEvent[] {
  if (events.length < 2) {
    return [...events];
  }

  const coalesced: OrchestrationEvent[] = [];
  for (const event of events) {
    const previous = coalesced.at(-1);
    if (
      previous?.type === "thread.message-sent" &&
      event.type === "thread.message-sent" &&
      previous.payload.threadId === event.payload.threadId &&
      previous.payload.messageId === event.payload.messageId
    ) {
      coalesced[coalesced.length - 1] = {
        ...event,
        payload: {
          ...event.payload,
          attachments: event.payload.attachments ?? previous.payload.attachments,
          // Only the write that created the message carries its stamps.
          ...(previous.payload.agentModels !== undefined
            ? { agentModels: previous.payload.agentModels }
            : {}),
          createdAt: previous.payload.createdAt,
          text:
            !event.payload.streaming && event.payload.text.length > 0
              ? event.payload.text
              : previous.payload.text + event.payload.text,
        },
      };
      continue;
    }

    coalesced.push(event);
  }

  return coalesced;
}

function syncProjectUiFromStore() {
  const projects = selectProjectsAcrossEnvironments(useStore.getState());
  const clientSettings = getClientSettings();
  useUiStateStore.getState().syncProjects(
    projects.map((project) => ({
      key: derivePhysicalProjectKey(project),
      logicalKey: deriveLogicalProjectKeyFromSettings(project, clientSettings),
      cwd: project.cwd,
    })),
  );
}

function syncSingleThreadUiFromShell(
  thread: OrchestrationThreadShell,
  environmentId: EnvironmentId,
) {
  useUiStateStore.getState().syncThread({
    key: scopedThreadKey(scopeThreadRef(environmentId, thread.id)),
    seedVisitedAt: thread.updatedAt ?? thread.createdAt,
    serverLastSeenAt: thread.lastSeenAt,
    serverDoneOverrideAt: thread.doneOverride?.at ?? null,
  });
}

function syncThreadUiFromStore() {
  const appState = useStore.getState();
  // The shells carry everything read here; whole threads would rebuild every
  // changed thread's detail on each of the shell stream's frequent events.
  const threads = selectThreadShellsAcrossEnvironments(appState);
  useUiStateStore.getState().syncThreads(
    threads.map((thread) => ({
      key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      seedVisitedAt: thread.updatedAt ?? thread.createdAt,
      serverLastSeenAt: thread.lastSeenAt,
      serverDoneOverrideAt: thread.doneOverride?.at ?? null,
    })),
    {
      // A remote computer still connecting has not listed its threads yet;
      // its saved choices wait for it.
      loadedEnvironmentIds: new Set(
        Object.entries(appState.environmentStateById)
          .filter(([, environmentState]) => environmentState.bootstrapComplete)
          .map(([environmentId]) => environmentId),
      ),
    },
  );
  markPromotedDraftThreadsByRef(
    threads.map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
  );
}

function reconcileSnapshotDerivedState() {
  syncProjectUiFromStore();
  syncThreadUiFromStore();

  const threads = selectThreadShellsAcrossEnvironments(useStore.getState());
  const activeThreadKeys = collectActiveTerminalThreadIds({
    snapshotThreads: threads.map((thread) => ({
      key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      deletedAt: null,
      archivedAt: thread.archivedAt,
    })),
    draftThreadKeys: useComposerDraftStore.getState().listDraftThreadKeys(),
    // Every computer's Terminals page keeps its layout, also one whose
    // threads haven't loaded yet (the saved list loads after the first
    // snapshot can arrive); removing the computer drops it.
    environmentIds: Object.keys(useTerminalStateStore.getState().terminalStateByThreadKey)
      .map((key) => parseScopedThreadKey(key))
      .filter((ref) => ref?.threadId === TERMINALS_PAGE_THREAD_ID)
      .map((ref) => ref!.environmentId),
  });
  useTerminalStateStore.getState().removeOrphanedTerminalStates(activeThreadKeys);
  forgetThreadScrollExcept(activeThreadKeys);
}

/**
 * Whether a terminal event is for a thread this client shows, or for the
 * Terminals page, which no thread backs. Before the
 * environment's threads have loaded nothing is known yet, and what a server
 * sends on connect (every thread's tabs and what runs in them) must not be
 * lost; threads that turn out archived or gone are cleaned up when the
 * threads load (reconcileSnapshotDerivedState).
 */
export function shouldApplyTerminalEvent(input: {
  serverThreadArchivedAt: string | null | undefined;
  hasDraftThread: boolean;
  threadsLoaded?: boolean;
  terminalsPage?: boolean;
}): boolean {
  if (input.terminalsPage === true) return true;
  if (input.serverThreadArchivedAt !== undefined) {
    return input.serverThreadArchivedAt === null;
  }

  return input.hasDraftThread || input.threadsLoaded === false;
}

function applyRecoveredEventBatch(
  events: ReadonlyArray<OrchestrationEvent>,
  environmentId: EnvironmentId,
) {
  if (events.length === 0) {
    return;
  }

  const batchEffects = deriveOrchestrationBatchEffects(events);
  const uiEvents = coalesceOrchestrationUiEvents(events);
  const needsProjectUiSync = events.some(
    (event) =>
      event.type === "project.created" ||
      event.type === "project.meta-updated" ||
      event.type === "project.deleted",
  );

  if (batchEffects.needsProviderInvalidation) {
    needsProviderInvalidation = true;
    void activeService?.queryInvalidationThrottler.maybeExecute();
  }
  if (batchEffects.needsPullRequestInvalidation) {
    needsPullRequestInvalidation = true;
    void activeService?.queryInvalidationThrottler.maybeExecute();
  }

  useStore.getState().applyOrchestrationEvents(uiEvents, environmentId);
  if (needsProjectUiSync) {
    const projects = selectProjectsAcrossEnvironments(useStore.getState());
    const clientSettings = getClientSettings();
    useUiStateStore.getState().syncProjects(
      projects.map((project) => ({
        key: derivePhysicalProjectKey(project),
        logicalKey: deriveLogicalProjectKeyFromSettings(project, clientSettings),
        cwd: project.cwd,
      })),
    );
  }

  const needsThreadUiSync = events.some(
    (event) =>
      event.type === "thread.created" ||
      event.type === "thread.deleted" ||
      // Retires the optimistic overlay these events confirm or supersede.
      event.type === "thread.seen-set" ||
      event.type === "thread.done-override-set",
  );
  if (needsThreadUiSync) {
    syncThreadUiFromStore();
  }

  const draftStore = useComposerDraftStore.getState();
  for (const threadId of batchEffects.promoteDraftThreadIds) {
    markPromotedDraftThreadByRef(scopeThreadRef(environmentId, threadId));
  }
  for (const threadId of batchEffects.clearDeletedThreadIds) {
    const threadRef = scopeThreadRef(environmentId, threadId);
    useOptimisticThreadMessagesStore.getState().clearThread(threadRef);
    draftStore.clearDraftThread(threadRef);
    useUiStateStore.getState().clearThreadUi(scopedThreadKey(threadRef));
  }
  for (const event of events) {
    if (event.type === "project.deleted") {
      draftStore.clearProjectDraftThreadId(scopeProjectRef(environmentId, event.payload.projectId));
    }
  }
  for (const threadId of batchEffects.removeTerminalStateThreadIds) {
    const threadRef = scopeThreadRef(environmentId, threadId);
    useTerminalStateStore.getState().removeTerminalState(threadRef);
    forgetThreadScroll(scopedThreadKey(threadRef));
  }

  threadDetails.reconcileEvictionForEnvironment(environmentId);
}

/**
 * Whether a thread stands the same in every list and badge: it exists, keeps
 * the row details a user changes (name, archived, pinned, done, seen, queued
 * follow-ups), shows the same status pill, and counts as running (or not) for
 * the Dock and the quit warnings. Streamed text, tool steps and counts are
 * progress, which leave all of these alone.
 */
function sameThreadStanding(
  left: SidebarThreadSummary | undefined,
  right: SidebarThreadSummary | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    left.title === right.title &&
    left.archivedAt === right.archivedAt &&
    left.pinnedAt === right.pinnedAt &&
    left.lastSeenAt === right.lastSeenAt &&
    left.hasPendingUserInput === right.hasPendingUserInput &&
    doneOverridesEqual(left.doneOverride, right.doneOverride) &&
    (left.queuedFollowUpCount ?? 0) === (right.queuedFollowUpCount ?? 0) &&
    isSidebarThreadRunning(left) === isSidebarThreadRunning(right) &&
    resolveThreadStatusPill({ thread: left })?.label ===
      resolveThreadStatusPill({ thread: right })?.label
  );
}

/**
 * Writes the store for one thread. A thread no open chat shows reaches the
 * screen only through lists (sidebar, inbox, the rail's counts), where a
 * tenth of a second of progress goes unseen: those writes are batched, so
 * threads streaming in the background cost about ten renders a second rather
 * than one per event. A write that changes the thread's standing (it appears
 * or goes, finishes, or asks the user something) still goes out at once.
 */
function writeThreadStore(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  write: () => void,
): void {
  if (threadId === null || threadDetails.isShown(environmentId, threadId)) {
    write();
    return;
  }
  const threadRef = scopeThreadRef(environmentId, threadId);
  const before = selectSidebarThreadSummaryByRef(useStore.getState(), threadRef);
  deferStoreNotifications(write);
  if (
    !sameThreadStanding(before, selectSidebarThreadSummaryByRef(useStore.getState(), threadRef))
  ) {
    flushStoreNotifications();
  }
}

export function applyEnvironmentThreadDetailEvent(
  event: OrchestrationEvent,
  environmentId: EnvironmentId,
) {
  writeThreadStore(environmentId, "threadId" in event.payload ? event.payload.threadId : null, () =>
    applyRecoveredEventBatch([event], environmentId),
  );
}

function applyShellEvent(event: OrchestrationShellStreamEvent, environmentId: EnvironmentId) {
  if (
    !shouldApplyProjectionEvent({
      current: readLastAppliedProjectionVersion(environmentId),
      sequence: event.sequence,
    })
  ) {
    return;
  }

  const threadId =
    event.kind === "thread-upserted"
      ? event.thread.id
      : event.kind === "thread-removed"
        ? event.threadId
        : null;
  const threadRef = threadId ? scopeThreadRef(environmentId, threadId) : null;
  const previousThread = threadRef
    ? selectThreadShellByRef(useStore.getState(), threadRef)
    : undefined;

  writeThreadStore(environmentId, threadId, () =>
    useStore.getState().applyShellEvent(event, environmentId),
  );
  markAppliedProjectionEvent(environmentId, event.sequence);

  switch (event.kind) {
    case "project-upserted":
    case "project-removed":
      syncProjectUiFromStore();
      return;
    case "thread-upserted":
      syncSingleThreadUiFromShell(event.thread, environmentId);
      settleComposerPullRequestDismissals({
        environmentId,
        threadId: event.thread.id,
        sequence: event.sequence,
      });
      if (threadRef) {
        markPromotedDraftThreadByRef(threadRef);
      }
      threadDetails.warmNonIdle(environmentId, [event.thread]);
      if (previousThread?.archivedAt === null && event.thread.archivedAt !== null && threadRef) {
        useTerminalStateStore.getState().removeTerminalState(threadRef);
        forgetThreadScroll(scopedThreadKey(threadRef));
      }
      // The shell carries every thread, including ones with no detail stream
      // open, so a server-held merge that ends off screen is seen here too.
      if (serverMergeSwitchTurnedOff(previousThread, event.thread)) {
        needsPullRequestInvalidation = true;
        void activeService?.queryInvalidationThrottler.maybeExecute();
      }
      threadDetails.reconcileEvictionForThread(environmentId, event.thread.id);
      threadDetails.evictIdleToCapacity();
      return;
    case "thread-removed":
      settleComposerPullRequestDismissals({
        environmentId,
        threadId: event.threadId,
        sequence: event.sequence,
        removed: true,
      });
      if (threadRef) {
        threadDetails.disposeThread(environmentId, threadRef.threadId);
        useOptimisticThreadMessagesStore.getState().clearThread(threadRef);
        useComposerDraftStore.getState().clearDraftThread(threadRef);
        useUiStateStore.getState().clearThreadUi(scopedThreadKey(threadRef));
        useTerminalStateStore.getState().removeTerminalState(threadRef);
        forgetThreadScroll(scopedThreadKey(threadRef));
      }
      syncThreadUiFromStore();
      return;
  }
}

function createEnvironmentConnectionHandlers() {
  return {
    applyShellEvent,
    syncShellSnapshot: (snapshot: OrchestrationShellSnapshot, environmentId: EnvironmentId) => {
      if (
        shouldApplyProjectionSnapshot({
          current: readLastAppliedProjectionVersion(environmentId),
          next: snapshot,
        })
      ) {
        useStore.getState().syncServerShellSnapshot(snapshot, environmentId);
        markAppliedProjectionSnapshot(environmentId, snapshot);
        checkDraftSendThreads(environmentId, snapshot.threads);
        settleComposerPullRequestDismissals({
          environmentId,
          sequence: snapshot.snapshotSequence,
        });
        threadDetails.warmNonIdle(environmentId, snapshot.threads);
        threadDetails.reconcileForEnvironment(
          environmentId,
          snapshot.threads.map((thread) => thread.id),
        );
        threadDetails.noteShellLoaded(environmentId);
        threadDetails.reconcileEvictionForEnvironment(environmentId);
        reconcileSnapshotDerivedState();
        // Deferred inside; the first snapshot is what makes the environment's
        // threads (and their server-held lifecycle state) knowable.
        migrateLegacyInboxStateForEnvironment(environmentId);
      }
      // Any thread list means the environment is answering, including one
      // that carries nothing new after a reconnect.
      resendUndeliveredThreadSeen(environmentId);
    },
    applyTerminalEvent: (event: TerminalStreamEvent, environmentId: EnvironmentId) => {
      if (event.type === "catalog") {
        useTerminalStateStore.getState().applyTerminalCatalog(environmentId, event.threads);
        return;
      }
      // Output and stream markers are for the drawer (terminalStreams.ts).
      if (
        event.type === "output" ||
        event.type === "cleared" ||
        event.type === "subscribed" ||
        event.type === "resync"
      ) {
        return;
      }
      const threadRef = scopeThreadRef(environmentId, ThreadId.make(event.threadId));
      const serverThread = selectThreadByRef(useStore.getState(), threadRef);
      const hasDraftThread =
        useComposerDraftStore.getState().getDraftThreadByRef(threadRef) !== null;
      if (
        !shouldApplyTerminalEvent({
          serverThreadArchivedAt: serverThread?.archivedAt,
          hasDraftThread,
          threadsLoaded:
            useStore.getState().environmentStateById[environmentId]?.bootstrapComplete === true,
          terminalsPage: event.threadId === TERMINALS_PAGE_THREAD_ID,
        })
      ) {
        return;
      }
      if (event.type === "tabs") {
        useTerminalStateStore.getState().applyTerminalTabs(threadRef, event.tabs);
        return;
      }
      useTerminalStateStore.getState().applyTerminalEvent(threadRef, event);
    },
  };
}

function createPrimaryEnvironmentClient(
  knownEnvironment: ReturnType<typeof getPrimaryKnownEnvironment>,
) {
  const wsBaseUrl = getKnownEnvironmentWsBaseUrl(knownEnvironment);
  if (!wsBaseUrl) {
    throw new Error(
      `Unable to resolve websocket URL for ${knownEnvironment?.label ?? "primary environment"}.`,
    );
  }
  const connectionLabel = knownEnvironment?.label ?? null;

  return createWsRpcClient(
    new WsTransport(wsBaseUrl, {
      getConnectionLabel: () => connectionLabel,
      getVersionMismatchHint: () =>
        resolveServerConfigVersionMismatch(getServerConfig())?.hint ?? null,
    }),
  );
}

function createSavedEnvironmentClient(
  environmentId: EnvironmentId,
  bearerToken: string,
): WsRpcClient {
  useSavedEnvironmentRuntimeStore.getState().ensure(environmentId);
  const isRelay = Boolean(getSavedEnvironmentRecord(environmentId)?.relay);
  const isSecureRelay = isRelayV2Record(getSavedEnvironmentRecord(environmentId));

  const client: WsRpcClient = createWsRpcClient(
    new WsTransport(
      async () => {
        if (pauseSavedRetries(environmentId)) {
          throw new SavedEnvironmentConnectionCancelledError(environmentId);
        }
        const record = getSavedEnvironmentRecord(environmentId);
        if (!record) {
          throw new Error(`Saved environment ${environmentId} not found.`);
        }
        if (record.relay) {
          return record.wsBaseUrl;
        }
        try {
          const url = record.desktopSsh
            ? await resolveDesktopSshSocketUrl(record, bearerToken)
            : await resolveRemoteWebSocketConnectionUrl({
                wsBaseUrl: record.wsBaseUrl,
                httpBaseUrl: record.httpBaseUrl,
                bearerToken,
              });
          // It took the sign-in, so an earlier refusal no longer holds, whatever
          // becomes of this socket.
          const runtime = useSavedEnvironmentRuntimeStore.getState();
          if (
            runtime.byId[environmentId]?.authState === "requires-auth" &&
            isCurrentSavedEnvironmentClient(environmentId, client)
          ) {
            runtime.patch(environmentId, { authState: "unknown" });
          }
          return url;
        } catch (error) {
          const refused = record.desktopSsh
            ? isSshHttpAuthError(error, 401) || error instanceof DesktopSshSignInNeededError
            : isRemoteEnvironmentAuthHttpError(error) && error.status === 401;
          const attempt = pendingSavedEnvironmentConnections.get(environmentId);
          if (
            refused &&
            record.desktopSsh &&
            (attempt !== undefined || userSshReconnects.has(environmentId))
          ) {
            // Whoever is connecting signs in again or reports it. Ending the
            // connection here would take theirs down with it.
            if (attempt) attempt.signInRefused = isSshHttpAuthError(error, 401);
            throw error;
          }
          if (
            record.desktopSsh &&
            useSavedEnvironmentRuntimeStore.getState().byId[environmentId]?.connectionState ===
              "connected"
          ) {
            // It connected while this was out, so this is about an older socket.
            throw error;
          }
          if (isCurrentSavedEnvironmentClient(environmentId, client)) {
            if (refused) markSavedEnvironmentSignInEnded(record, client, error);
            // Other ticket errors end the socket retry loop for good.
            else if (!(error instanceof TransportUrlUnavailableError))
              clearRetryWindow(environmentId);
          }
          throw error;
        }
      },
      {
        // Its state lives in the saved environment runtime, not the app's own link.
        reportsAppConnection: false,
        getConnectionLabel: () => getSavedEnvironmentRecord(environmentId)?.label ?? null,
        getVersionMismatchHint: () =>
          resolveServerConfigVersionMismatch(
            useSavedEnvironmentRuntimeStore.getState().byId[environmentId]?.serverConfig,
          )?.hint ?? null,
        onAttempt: () => {
          setRuntimeConnecting(environmentId);
        },
        onHeartbeatTimeout: () => {
          setRuntimeDisconnected(environmentId, "The computer stopped responding.");
        },
        getRetryDelayMs: (delayMs) =>
          isRelayHeld(environmentId) || isDisconnectedByUser(environmentId)
            ? delayMs
            : savedRetryDelay(environmentId, delayMs),
        onRetryScheduled: (delayMs) => {
          if (isRelayHeld(environmentId) || isDisconnectedByUser(environmentId)) return;
          useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
            nextRetryAtMs: nextRetryAt(environmentId, delayMs),
          });
        },
        onOpen: () => {
          // A secure connection only opens once the computer itself answered
          // the handshake, so it is connected now.
          if (isSecureRelay) {
            relayOfflineAttempts.delete(environmentId);
            setRuntimeConnected(environmentId);
            // Refresh direct routes after in-session reconnects too so new
            // LAN/Tailscale routes take effect without a full reload.
            const liveClient = currentSavedEnvironmentClients.get(environmentId);
            if (liveClient === client) {
              void liveClient.relay
                .directRoutes()
                .then(({ routes }) => saveDirectRoutes(environmentId, routes))
                .catch(() => undefined);
            }
            return;
          }
          // The relay accepts device sockets whether or not the desktop is
          // bridged behind it, so an open relay socket proves nothing about
          // the desktop. Stay "connecting" until the first inbound frame —
          // in raw mode the relay only forwards desktop frames to devices.
          if (isRelay) {
            setRuntimeConnecting(environmentId);
            return;
          }
          setRuntimeConnected(environmentId);
        },
        onFirstMessage: () => {
          if (isRelay) {
            relayOfflineAttempts.delete(environmentId);
            setRuntimeConnected(environmentId);
          }
        },
        onError: (message: string) => {
          const runtime = useSavedEnvironmentRuntimeStore.getState().byId[environmentId];
          // Already told why: the connection is ending because the sign-in did.
          if (runtime?.authState === "requires-auth" && runtime.lastError) {
            return;
          }
          const mismatch = resolveServerConfigVersionMismatch(runtime?.serverConfig);
          useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
            connectionState: "error",
            nextRetryAtMs: null,
            serverConfigStale: true,
            lastError: appendVersionMismatchHint(message, mismatch),
            lastErrorAt: isoNow(),
          });
        },
        onClose: (
          details: { readonly code: number; readonly reason: string },
          context: WsProtocolCloseContext,
        ) => {
          if (context.intentional) {
            return;
          }
          if (
            isRelayV2Record(getSavedEnvironmentRecord(environmentId)) &&
            handleRelayV2Close(environmentId, details.code)
          ) {
            return;
          }
          if (
            details.code === RELAY_CLOSE_CODE_SESSION_EXPIRED &&
            getSavedEnvironmentRecord(environmentId)?.relay
          ) {
            // The relay deleted the session; reconnecting can never succeed.
            void markRelaySavedEnvironmentLinkExpired(environmentId);
            return;
          }
          if (
            details.code === RELAY_CLOSE_CODE_PEER_UNAVAILABLE &&
            getSavedEnvironmentRecord(environmentId)?.relay
          ) {
            // The relay closes device sockets when the far end of the pipe goes
            // away; surface that instead of the raw close reason.
            setRuntimeDisconnected(
              environmentId,
              isRelayV2Record(getSavedEnvironmentRecord(environmentId))
                ? "Reconnecting to the other computer."
                : "The desktop app is not connected to the relay.",
            );
            return;
          }
          setRuntimeDisconnected(
            environmentId,
            appendVersionMismatchHint(
              details.reason,
              resolveServerConfigVersionMismatch(
                useSavedEnvironmentRuntimeStore.getState().byId[environmentId]?.serverConfig,
              ),
            ),
          );
        },
      },
      isSecureRelay
        ? {
            preservePath: true,
            openTimeoutMs: SECURE_OPEN_TIMEOUT_MS,
            // Cellular uplinks and multi-chunk encrypted transfers can delay a
            // pong beyond the 5 s local default; keep pings every 5 s while
            // allowing 25 s before dropping the socket.
            pingIntervalMs: 5_000,
            pingTimeoutMs: 25_000,
            secureSocket: (socketUrl, hooks) =>
              new SecureRelaySocket(socketUrl, {
                resolveTarget: () => resolveSecureRelayTarget(environmentId),
                onRoute: (route) => {
                  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, { route });
                  threadDetails.reconcileRouteForEnvironment(environmentId);
                  if (route === "relay") {
                    if (relayDirectUpgradePending.delete(environmentId)) {
                      // An upgrade reconnect landed back on relay: stop
                      // interrupting the session until the network or routes
                      // change.
                      relayDirectUpgradeSuppressed.add(environmentId);
                      clearRelayDirectUpgradeProbe(environmentId);
                    } else {
                      scheduleRelayDirectUpgradeProbe(environmentId);
                    }
                  } else {
                    relayDirectUpgradePending.delete(environmentId);
                    relayDirectUpgradeSuppressed.delete(environmentId);
                    clearRelayDirectUpgradeProbe(environmentId);
                  }
                },
                onHostActivity: hooks.onHostActivity,
              }),
          }
        : isRelay
          ? {
              preservePath: true,
              protocols: relayWebSocketProtocols(bearerToken),
              chunkFrames: true,
            }
          : undefined,
    ),
  );
  currentSavedEnvironmentClients.set(environmentId, client);
  return client;
}

/**
 * A previous connection's config can still populate the UI, but it cannot
 * confirm a reconnect. Prefer a current snapshot over an older RPC reply
 * when the stream delivers an update while the request is in flight.
 */
function currentSavedConfig(environmentId: EnvironmentId): ServerConfig | null {
  const runtime = useSavedEnvironmentRuntimeStore.getState().byId[environmentId];
  return runtime?.serverConfigStale ? null : (runtime?.serverConfig ?? null);
}

async function refreshSavedEnvironmentMetadata(
  environmentId: EnvironmentId,
  bearerToken: string,
  client: WsRpcClient,
  roleHint?: AuthSessionRole | null,
  configHint?: ServerConfig | null,
): Promise<void> {
  const record = getSavedEnvironmentRecord(environmentId);
  if (!record) {
    throw new Error(`Saved environment ${environmentId} not found.`);
  }

  if (record.relay) {
    const fetchedConfig =
      configHint ?? currentSavedConfig(environmentId) ?? (await client.server.getConfig());
    const serverConfig = currentSavedConfig(environmentId) ?? fetchedConfig;
    useSavedEnvironmentRuntimeStore.getState().patch(record.environmentId, {
      authState: "authenticated",
      descriptor: serverConfig.environment,
      serverConfig,
      // Old phone links rode the desktop's own owner session; devices that
      // joined with a code get their own client session.
      role: roleHint ?? (isRelayV2Record(record) ? "client" : "owner"),
    });
    if (isRelayV2Record(record)) {
      // Where to reach the computer without the relay next time. Older
      // servers don't have this; their computers just stay on the relay.
      void client.relay
        .directRoutes()
        .then(async ({ routes }) => {
          await saveDirectRoutes(record.environmentId, routes);
          if (
            useSavedEnvironmentRuntimeStore.getState().byId[record.environmentId]?.route === "relay"
          ) {
            scheduleRelayDirectUpgradeProbe(record.environmentId);
          }
        })
        .catch(() => undefined);
    }
    useSavedEnvironmentRegistryStore
      .getState()
      .rename(record.environmentId, serverConfig.environment.label);
    return;
  }

  const [fetchedConfig, sessionState] = await Promise.all([
    configHint ? Promise.resolve(configHint) : client.server.getConfig(),
    record.desktopSsh
      ? fetchDesktopSshSessionState(record.httpBaseUrl, bearerToken)
      : fetchRemoteSessionState({
          httpBaseUrl: record.httpBaseUrl,
          bearerToken,
        }),
  ]);
  const serverConfig = currentSavedConfig(environmentId) ?? fetchedConfig;

  useSavedEnvironmentRuntimeStore.getState().patch(record.environmentId, {
    authState: sessionState.authenticated ? "authenticated" : "requires-auth",
    descriptor: serverConfig.environment,
    serverConfig,
    role: sessionState.authenticated ? (sessionState.role ?? roleHint ?? null) : null,
  });
  useSavedEnvironmentRegistryStore
    .getState()
    .rename(record.environmentId, serverConfig.environment.label);
}

function registerConnection(connection: EnvironmentConnection): EnvironmentConnection {
  const existing = environmentConnections.get(connection.environmentId);
  if (existing && existing !== connection) {
    throw new Error(`Environment ${connection.environmentId} already has an active connection.`);
  }
  environmentConnections.set(connection.environmentId, connection);
  if (connection.kind === "saved") {
    stopWaitingForUnreachableSavedEnvironment(connection.environmentId);
  }
  threadDetails.attachForEnvironment(connection.environmentId);
  emitEnvironmentConnectionRegistryChange();
  return connection;
}

async function removeConnection(environmentId: EnvironmentId): Promise<boolean> {
  const connection = environmentConnections.get(environmentId);
  if (!connection) {
    return false;
  }

  lastAppliedProjectionVersionByEnvironment.delete(environmentId);
  environmentConnections.delete(environmentId);
  emitEnvironmentConnectionRegistryChange();
  threadDetails.detachForEnvironment(environmentId);
  await connection.dispose();
  return true;
}

function createPrimaryEnvironmentConnection(): EnvironmentConnection {
  const knownEnvironment = getPrimaryKnownEnvironment();
  if (!knownEnvironment?.environmentId) {
    throw new Error("Unable to resolve the primary environment.");
  }

  const existing = environmentConnections.get(knownEnvironment.environmentId);
  if (existing) {
    return existing;
  }

  return registerConnection(
    createEnvironmentConnection({
      kind: "primary",
      knownEnvironment,
      descriptor: readPrimaryEnvironmentDescriptor(),
      client: createPrimaryEnvironmentClient(knownEnvironment),
      ...createEnvironmentConnectionHandlers(),
    }),
  );
}

function maybeCreatePrimaryEnvironmentConnection(): EnvironmentConnection | null {
  return getPrimaryKnownEnvironment()?.environmentId ? createPrimaryEnvironmentConnection() : null;
}

async function ensureSavedEnvironmentConnection(
  record: SavedEnvironmentRecord,
  options?: {
    readonly client?: WsRpcClient;
    readonly bearerToken?: string;
    readonly role?: AuthSessionRole | null;
    readonly serverConfig?: ServerConfig | null;
    /** Over SSH: leave out whatever takes the user. See `resumeDesktopSshConnection`. */
    readonly quiet?: boolean;
  },
): Promise<EnvironmentConnection> {
  const quiet = options?.quiet === true && record.desktopSsh !== undefined;
  const existing = environmentConnections.get(record.environmentId);
  if (existing) {
    return existing;
  }

  const pending = pendingSavedEnvironmentConnections.get(record.environmentId);
  if (pending) {
    if (quiet || !pending.quiet) return pending.promise;
    // A quiet attempt gives up where this one asks the user, so take over.
    pending.cancelled = true;
    pendingSavedEnvironmentConnections.delete(record.environmentId);
    pending.disposeInFlight?.();
  }

  if (isPendingRelayJoin(record)) {
    throw new Error("This computer is still waiting to be allowed.");
  }

  const throwIfCancelled = () => {
    if (pendingEntry.cancelled || isDisconnectedByUser(record.environmentId)) {
      throw new SavedEnvironmentConnectionCancelledError(record.environmentId);
    }
  };
  const pendingEntry: PendingSavedEnvironmentConnection = {
    quiet,
    signInRefused: false,
    cancelled: false,
    disposeInFlight: null,
    promise: Promise.resolve().then(async () => {
      let activeRecord = record;
      let roleHint = options?.role ?? null;
      let bearerToken =
        options?.bearerToken ?? (await readSavedEnvironmentBearerToken(record.environmentId));
      throwIfCancelled();
      if (!bearerToken) {
        if (record.relay) {
          useSavedEnvironmentRuntimeStore.getState().patch(record.environmentId, {
            authState: "requires-auth",
            role: null,
            connectionState: "disconnected",
            lastError: isRelayV2Record(record)
              ? `This computer's key for ${record.label} is missing. Connect again with a new code.`
              : RELAY_LINK_EXPIRED_MESSAGE,
            lastErrorAt: isoNow(),
          });
          throw new Error("Saved relay connection is missing its device token.");
        } else if (record.desktopSsh) {
          if (quiet) throw new DesktopSshSignInNeededError(signInEndedFields(record).lastError);
          const issued = await issueDesktopSshBearerSession(record);
          activeRecord = issued.record;
          bearerToken = issued.bearerToken;
          roleHint = issued.role;
        } else {
          useSavedEnvironmentRuntimeStore.getState().patch(record.environmentId, {
            authState: "requires-auth",
            role: null,
            connectionState: "disconnected",
            lastError: savedEnvironmentSignInEndedMessage(record),
            lastErrorAt: isoNow(),
          });
          throw new Error(savedEnvironmentSignInEndedMessage(record));
        }
      } else if (quiet) {
        activeRecord = await resumeDesktopSshConnection(record);
      } else {
        const prepared = await prepareSavedEnvironmentRecordForConnection(record);
        activeRecord = prepared.record;
      }
      throwIfCancelled();

      const activeBearerToken = bearerToken;
      const client =
        options?.client ??
        createSavedEnvironmentClient(activeRecord.environmentId, activeBearerToken);
      const initialConfigSnapshot = createDeferredPromise<ServerConfig>();
      const knownEnvironment = createKnownEnvironment({
        id: activeRecord.environmentId,
        label: activeRecord.label,
        source: "manual",
        target: {
          httpBaseUrl: activeRecord.httpBaseUrl,
          wsBaseUrl: activeRecord.wsBaseUrl,
        },
      });
      let pendingSourceControlReconnectRefresh = false;
      const connection = createEnvironmentConnection({
        kind: "saved",
        knownEnvironment: {
          ...knownEnvironment,
          environmentId: activeRecord.environmentId,
        },
        client,
        refreshMetadata: async () => {
          await refreshSavedEnvironmentMetadata(
            activeRecord.environmentId,
            activeBearerToken,
            client,
          );
        },
        onConfigEvent: (event) => {
          const currentRuntime =
            useSavedEnvironmentRuntimeStore.getState().byId[activeRecord.environmentId];
          const currentStreamVersion = currentRuntime?.serverConfigStreamVersion ?? 0;
          if (event.type === "snapshot") {
            const wasStale = currentRuntime?.serverConfigStale === true;
            initialConfigSnapshot.resolve(event.config);
            useSavedEnvironmentRuntimeStore.getState().patch(activeRecord.environmentId, {
              descriptor: event.config.environment,
              serverConfig: event.config,
              serverConfigStale: false,
              serverConfigStreamVersion: currentStreamVersion + 1,
            });
            // A renamed computer comes back as a new snapshot: its saved
            // record follows, so the name stays while it's offline.
            useSavedEnvironmentRegistryStore
              .getState()
              .rename(activeRecord.environmentId, event.config.environment.label);
            observeServerSourceControlAuthRevision(
              activeRecord.environmentId,
              event.config.sourceControlAuthRevision,
            );
            if (wasStale) {
              if (environmentConnections.get(activeRecord.environmentId) === connection) {
                notifySourceControlEnvironmentReconnected(activeRecord.environmentId);
              } else {
                pendingSourceControlReconnectRefresh = true;
              }
            }
            return;
          }
          const currentConfig = currentRuntime?.serverConfig ?? null;
          const nextConfig = applyServerConfigStreamEvent(currentConfig, event);
          if (!nextConfig) {
            return;
          }
          useSavedEnvironmentRuntimeStore.getState().patch(activeRecord.environmentId, {
            serverConfig: nextConfig,
            // Only settings-bearing events advance the settings stream version;
            // unrelated provider/keybinding events must not suppress rollback of
            // an in-flight failed optimistic settings write.
            ...(event.type === "settingsUpdated"
              ? { serverConfigStreamVersion: currentStreamVersion + 1 }
              : {}),
          });
        },
        onWelcome: (payload) => {
          // Only until the config stream has spoken: after that it alone
          // names the computer, in order, and a welcome may be older.
          const current =
            useSavedEnvironmentRuntimeStore.getState().byId[activeRecord.environmentId];
          if (current?.serverConfig) return;
          useSavedEnvironmentRuntimeStore.getState().patch(activeRecord.environmentId, {
            descriptor: payload.environment,
          });
        },
        ...createEnvironmentConnectionHandlers(),
      });
      let disposedInFlight = false;
      const disposeConnectionOnce = () => {
        if (disposedInFlight) {
          return Promise.resolve();
        }
        disposedInFlight = true;
        return connection.dispose().catch(() => undefined);
      };
      pendingEntry.disposeInFlight = () => {
        void disposeConnectionOnce();
      };

      try {
        try {
          const initialServerConfig =
            options?.serverConfig ??
            (await waitForConfigSnapshot(
              initialConfigSnapshot.promise,
              INITIAL_SERVER_CONFIG_SNAPSHOT_WAIT_MS,
            ));
          await refreshSavedEnvironmentMetadata(
            activeRecord.environmentId,
            activeBearerToken,
            client,
            roleHint,
            initialServerConfig,
          );
        } catch (error) {
          const isAuthError = activeRecord.desktopSsh
            ? pendingEntry.signInRefused || isSshHttpAuthError(error, 401)
            : isRemoteEnvironmentAuthHttpError(error) && error.status === 401;
          if (!isAuthError) {
            throw error;
          }
          throwIfCancelled();
          if (!activeRecord.desktopSsh) {
            await removeSavedEnvironmentBearerToken(activeRecord.environmentId);
            useSavedEnvironmentRuntimeStore.getState().patch(activeRecord.environmentId, {
              authState: "requires-auth",
              role: null,
            });
            throw new Error(savedEnvironmentSignInEndedMessage(activeRecord), { cause: error });
          }

          if (quiet) {
            await removeSavedEnvironmentBearerToken(activeRecord.environmentId);
            throw new DesktopSshSignInNeededError(signInEndedFields(activeRecord).lastError);
          }
          const issued = await issueDesktopSshBearerSession(activeRecord);
          activeRecord = issued.record;
          bearerToken = issued.bearerToken;
          roleHint = issued.role;
          await disposeConnectionOnce();
          throwIfCancelled();
          pendingSavedEnvironmentConnections.delete(activeRecord.environmentId);
          return await ensureSavedEnvironmentConnection(activeRecord, {
            bearerToken,
            role: roleHint,
            serverConfig: options?.serverConfig ?? null,
          });
        }
        throwIfCancelled();
        if (pendingSavedEnvironmentConnections.get(activeRecord.environmentId) !== pendingEntry) {
          throw new SavedEnvironmentConnectionCancelledError(activeRecord.environmentId);
        }
        pendingEntry.disposeInFlight = null;
        registerConnection(connection);
        if (pendingSourceControlReconnectRefresh) {
          pendingSourceControlReconnectRefresh = false;
          notifySourceControlEnvironmentReconnected(activeRecord.environmentId);
        }
        return connection;
      } catch (error) {
        if (error instanceof SavedEnvironmentConnectionCancelledError) {
          await disposeConnectionOnce();
          throw error;
        }
        if (!pendingEntry.cancelled) {
          setRuntimeError(activeRecord.environmentId, error);
        }
        // Only this attempt's own connection: a newer attempt may have
        // connected the computer in the meantime.
        const removed =
          environmentConnections.get(activeRecord.environmentId) === connection &&
          (await removeConnection(activeRecord.environmentId).catch(() => false));
        if (!removed) {
          await disposeConnectionOnce();
        }
        // Disconnected while this attempt was out or cleaning up, so its
        // failure no longer says anything about the computer.
        if (pendingEntry.cancelled) {
          throw new SavedEnvironmentConnectionCancelledError(activeRecord.environmentId);
        }
        throw error;
      }
    }),
  };

  pendingSavedEnvironmentConnections.set(record.environmentId, pendingEntry);
  return await pendingEntry.promise.finally(() => {
    if (pendingSavedEnvironmentConnections.get(record.environmentId) === pendingEntry) {
      pendingSavedEnvironmentConnections.delete(record.environmentId);
    }
  });
}

function resetForNewPairing(environmentId: EnvironmentId): void {
  clearRelayHold(environmentId);
  clearRetryWindow(environmentId);
  relayOfflineAttempts.delete(environmentId);
  relayDirectUpgradeSuppressed.delete(environmentId);
  relayDirectUpgradePending.delete(environmentId);
  stopWaitingForUnreachableSavedEnvironment(environmentId);
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
    authState: "unknown",
    retriesPaused: false,
    replacedByAnotherWindow: false,
    waitingToReconnect: false,
    nextRetryAtMs: null,
    lastError: null,
    lastErrorAt: null,
  });
}

/** Another tab disconnected these, so this one lets go of them too. */
function leaveComputersDisconnectedElsewhere(): void {
  for (const { environmentId, disconnectedByUser } of listSavedEnvironmentRecords()) {
    if (disconnectedByUser && isSavedEnvironmentInUse(environmentId)) {
      void disconnectSavedEnvironmentByUser(environmentId).catch(() => undefined);
    }
  }
}

async function syncSavedEnvironmentConnections(
  records: ReadonlyArray<SavedEnvironmentRecord>,
): Promise<void> {
  const expectedEnvironmentIds = new Set(records.map((record) => record.environmentId));
  for (const environmentId of Array.from(knownRelayDeviceIds.keys())) {
    if (!expectedEnvironmentIds.has(environmentId)) {
      clearRetryWindow(environmentId);
      clearRelayHold(environmentId);
      knownRelayDeviceIds.delete(environmentId);
    }
  }
  const staleEnvironmentIds = [...environmentConnections.values()]
    .filter((connection) => connection.kind === "saved")
    .map((connection) => connection.environmentId)
    .filter((environmentId) => !expectedEnvironmentIds.has(environmentId));

  // If another tab re-paired a v2 relay computer with a new deviceId, lift any
  // old hold / auth-expired state and drop the old connection so this tab
  // connects immediately with the new pairing.
  const repairedEnvironmentIds: Array<EnvironmentId> = [];
  for (const record of records) {
    if (record.relay && "version" in record.relay && record.relay.version === 2) {
      if (isPendingRelayJoin(record)) continue;
      const previousDeviceId = knownRelayDeviceIds.get(record.environmentId);
      knownRelayDeviceIds.set(record.environmentId, record.relay.deviceId);
      if (previousDeviceId !== undefined && previousDeviceId !== record.relay.deviceId) {
        resetForNewPairing(record.environmentId);
        repairedEnvironmentIds.push(record.environmentId);
      }
    }
  }

  await Promise.all(
    [...staleEnvironmentIds, ...repairedEnvironmentIds].map((environmentId) =>
      disconnectSavedEnvironment(environmentId),
    ),
  );
  await Promise.all(
    records
      .filter(
        (record) =>
          !isPendingRelayJoin(record) &&
          !isRelayHeld(record.environmentId) &&
          !unreachableSavedEnvironments.has(record.environmentId) &&
          !isDisconnectedByUser(record.environmentId) &&
          !useSavedEnvironmentRuntimeStore.getState().byId[record.environmentId]?.retriesPaused &&
          useSavedEnvironmentRuntimeStore.getState().byId[record.environmentId]?.authState !==
            "requires-auth",
      )
      .map((record) =>
        ensureSavedEnvironmentConnection(record, {
          quiet: !isFirstSshAttemptOfLaunch(record),
        }).catch((error: unknown) => waitForUnreachableSavedEnvironment(record, error)),
      ),
  );
}

/**
 * Any change to the saved computers comes back here for the ones that are not
 * connected. Only the first time may ask for an SSH password or start a server.
 */
function isFirstSshAttemptOfLaunch(record: SavedEnvironmentRecord): boolean {
  if (sshComputersTriedAtLaunch.has(record.environmentId)) return false;
  sshComputersTriedAtLaunch.add(record.environmentId);
  return true;
}

function stopActiveService() {
  activeService?.stop();
  activeService = null;
}

function wakeHeldRelayEnvironments(reason: "resume" | "online", hiddenDurationMs: number): void {
  const now = Date.now();
  for (const [environmentId, hold] of Array.from(relayHolds.entries())) {
    if (!getSavedEnvironmentRecord(environmentId) || isDisconnectedByUser(environmentId)) {
      continue;
    }
    if (hold.kind === "access-removed" || hold.kind === "replaced") {
      continue;
    }
    if (hold.kind === "limit") {
      // Relay quota or busy holds keep the relay closed, but a network change
      // or resume may have brought a direct LAN/Tailscale route into reach.
      probeHeldRelayDirectRoutes(environmentId, hold);
      continue;
    }
    if (reason === "resume" && skipBackgroundWake(environmentId)) continue;
    // Offline holds: wake immediately on network recovery, once a frozen iOS
    // timer has already expired, or after returning from backgrounding.
    if (
      reason === "online" ||
      hold.until <= now ||
      hiddenDurationMs >= RELAY_RESUME_WAKE_MIN_HIDDEN_MS
    ) {
      relayOfflineAttempts.delete(environmentId);
      clearRelayHold(environmentId);
      void retrySavedEnvironment(environmentId).catch(() => undefined);
    }
  }
}

function reconnectEnvironmentConnectionsAfterBrowserResume(
  reason: string,
  hiddenDurationMs = 0,
  alreadyRestarted?: ReadonlySet<EnvironmentId>,
): void {
  const now = Date.now();
  const isOnlineEvent = reason === "online";
  if (!isOnlineEvent && now - lastBrowserResumeReconnectAt < BROWSER_RESUME_RECONNECT_COOLDOWN_MS) {
    return;
  }
  for (const id of retryDeadlines.keys()) pauseSavedRetries(id);
  checkUnreachableSavedEnvironmentsNow(isOnlineEvent);
  if (isOnlineEvent) {
    for (const record of listSavedEnvironmentRecords()) {
      // A network change can silently break an idle listener. A new offline
      // response will subscribe on the new network.
      stopRelayOnlineWatch(record.environmentId);
      if (useSavedEnvironmentRuntimeStore.getState().byId[record.environmentId]?.retriesPaused) {
        wakeSavedEnvironment(record.environmentId);
      }
    }
  }
  wakeHeldRelayEnvironments(isOnlineEvent ? "online" : "resume", hiddenDurationMs);
  if (isOnlineEvent) {
    relayDirectUpgradeSuppressed.clear();
  }

  for (const connection of environmentConnections.values()) {
    if (alreadyRestarted?.has(connection.environmentId)) continue;
    if (connection.kind === "saved") {
      const runtime = useSavedEnvironmentRuntimeStore.getState().byId[connection.environmentId];
      if (isOnlineEvent && runtime?.retryStartedAtMs != null) {
        wakeSavedEnvironment(connection.environmentId);
        continue;
      }
      if (!isOnlineEvent && skipBackgroundWake(connection.environmentId)) continue;
    }
    if (connection.client.isHeartbeatFresh()) {
      // Even when the edge heartbeat looks fresh (for example a short iOS
      // switch or Wi-Fi/cellular handoff), gently probe encrypted host
      // liveness and check whether a direct route is now available.
      connection.client.probeHostLiveness?.(10_000);
      if (isOnlineEvent && connection.kind === "saved") {
        runRelayDirectUpgradeProbe(connection.environmentId);
      }
      continue;
    }
    // WebSocketConnectionCoordinator already reconnects a non-connected primary
    // on `online`; only reconnect primary here when its phase still reads
    // "connected" with a stale heartbeat.
    if (
      isOnlineEvent &&
      connection.kind === "primary" &&
      getWsConnectionStatus().phase !== "connected"
    ) {
      continue;
    }
    lastBrowserResumeReconnectAt = now;
    const reconnectPromise =
      connection.kind === "saved"
        ? retrySavedEnvironment(connection.environmentId)
        : connection.reconnect();
    void reconnectPromise.catch((error) => {
      console.warn("Environment reconnect after browser resume failed", {
        environmentId: connection.environmentId,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
}

/** Starts over the attempts that chose their routes before the user allowed access. */
function restartConnectingEnvironments(): ReadonlySet<EnvironmentId> {
  const restarted = new Set<EnvironmentId>();
  for (const { environmentId, relay } of listSavedEnvironmentRecords()) {
    const runtime = useSavedEnvironmentRuntimeStore.getState().byId[environmentId];
    // A first attempt also counts between its tries, and while it loads over the relay.
    const isUnderWay =
      runtime?.connectionState === "connecting" ||
      pendingSavedEnvironmentConnections.has(environmentId);
    if (!isUnderWay || !relay || !("version" in relay)) continue;
    if (usableDirectRoutes(relay.directRoutes ?? []).length === 0) continue;
    restarted.add(environmentId);
    // A first attempt has to end, or trying again would only join it. A live
    // session reconnects in place, which keeps the requests it still has to send.
    const ended = environmentConnections.has(environmentId)
      ? Promise.resolve()
      : detachSavedEnvironment(environmentId);
    void ended.then(() => retrySavedEnvironment(environmentId)).catch(() => undefined);
  }
  return restarted;
}

function subscribeBrowserResumeReconnects(
  getForegroundEnvironmentId?: () => EnvironmentId | null,
): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return NOOP;
  }

  let allowedWhileHidden = false;
  const resume = (reason: string, hiddenDurationMs: number) => {
    if (allowedWhileHidden) handleAccessAllowed();
    else reconnectEnvironmentConnectionsAfterBrowserResume(reason, hiddenDurationMs);
    // A phone can sleep past the deadline without an online event. Returning
    // to the open chat should wake just its computer, like opening it again.
    if (hiddenDurationMs < NORMAL_RETRY_WINDOW_MS) return;
    const id = getForegroundEnvironmentId?.();
    if (id && skipBackgroundWake(id)) wakeSavedEnvironment(id);
  };

  const handleVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      lastBrowserHiddenAt = Date.now();
      return;
    }
    if (document.visibilityState === "visible" && lastBrowserHiddenAt !== null) {
      const hiddenDurationMs = Math.max(0, Date.now() - lastBrowserHiddenAt);
      lastBrowserHiddenAt = null;
      resume("visibilitychange", hiddenDurationMs);
    }
  };

  const handlePageShow = (event: PageTransitionEvent) => {
    if (event.persisted || lastBrowserHiddenAt !== null) {
      const hiddenDurationMs =
        lastBrowserHiddenAt !== null
          ? Math.max(0, Date.now() - lastBrowserHiddenAt)
          : RELAY_RESUME_WAKE_MIN_HIDDEN_MS;
      lastBrowserHiddenAt = null;
      resume("pageshow", hiddenDurationMs);
    }
  };

  // Back on a network (or switched Wi-Fi <-> cellular): wake unreachable direct
  // and held relay computers, verify active sockets, and check direct upgrades.
  const wakeOnNewNetwork = (alreadyRestarted?: ReadonlySet<EnvironmentId>) =>
    reconnectEnvironmentConnectionsAfterBrowserResume(
      "online",
      RELAY_RESUME_WAKE_MIN_HIDDEN_MS,
      alreadyRestarted,
    );
  const handleOnline = () => wakeOnNewNetwork();

  // Allowing local network access brings new routes into reach, as a network
  // change does. The browser's own settings can cover this page while the user
  // allows it, and a hidden page checks no routes, so that waits for its return.
  const handleAccessAllowed = () => {
    allowedWhileHidden = document.visibilityState === "hidden";
    if (allowedWhileHidden) {
      // A page that opened hidden never noted when that began.
      lastBrowserHiddenAt ??= Date.now();
      return;
    }
    wakeOnNewNetwork(restartConnectingEnvironments());
  };

  // If the sending tab closes, an already open chat needs a fresh transcript too.
  const handleDraftChange = (event: StorageEvent) => {
    if (event.key !== COMPOSER_DRAFT_STORAGE_KEY || !navigator.locks) return;
    const drafts = useComposerDraftStore.getState().draftsByThreadKey;
    for (const [key, { send }] of Object.entries(drafts)) {
      if (!send || !key.startsWith("sending/") || event.oldValue?.includes(JSON.stringify(key)))
        continue;
      waitForDraftSend(send, threadDetails.refresh);
    }
  };

  window.addEventListener("storage", handleDraftChange);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  window.addEventListener("pageshow", handlePageShow);
  window.addEventListener("online", handleOnline);
  const stopWatchingAccess = onLocalNetworkAllowed(handleAccessAllowed);
  return () => {
    stopWatchingAccess();
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    window.removeEventListener("pageshow", handlePageShow);
    window.removeEventListener("online", handleOnline);
    window.removeEventListener("storage", handleDraftChange);
  };
}

export function subscribeEnvironmentConnections(listener: () => void): () => void {
  environmentConnectionListeners.add(listener);
  return () => {
    environmentConnectionListeners.delete(listener);
  };
}

export function listEnvironmentConnections(): ReadonlyArray<EnvironmentConnection> {
  return [...environmentConnections.values()];
}

export function readEnvironmentConnection(
  environmentId: EnvironmentId,
): EnvironmentConnection | null {
  return environmentConnections.get(environmentId) ?? null;
}

export function requireEnvironmentConnection(environmentId: EnvironmentId): EnvironmentConnection {
  const connection = readEnvironmentConnection(environmentId);
  if (!connection) {
    throw new Error(`No websocket client registered for environment ${environmentId}.`);
  }
  return connection;
}

export function getPrimaryEnvironmentConnection(): EnvironmentConnection {
  return createPrimaryEnvironmentConnection();
}

/**
 * The connection that answers app-level ("this computer") backend calls.
 *
 * Desktop and self-hosted builds serve the app from their own backend, so that
 * is the primary environment. The hosted app has no backend of its own — a
 * phone opens it and pairs with a computer — so the environment the user is
 * looking at stands in as the backend for settings, providers, and extensions.
 */
export function readBackendEnvironmentConnection(): EnvironmentConnection | null {
  if (getPrimaryKnownEnvironment()?.environmentId) {
    return createPrimaryEnvironmentConnection();
  }
  const activeEnvironmentId = useStore.getState().activeEnvironmentId;
  return activeEnvironmentId ? readEnvironmentConnection(activeEnvironmentId) : null;
}

export async function disconnectSavedEnvironment(
  environmentId: EnvironmentId,
  reason?: string,
): Promise<void> {
  clearRetryWindow(environmentId);
  const record = getSavedEnvironmentRecord(environmentId);
  await detachSavedEnvironment(environmentId, reason);
  // Pausing socket retries leaves the SSH session alone. A wake can reuse
  // it immediately without racing a disconnect that deletes its new token.
  if (record?.desktopSsh && typeof window !== "undefined") {
    await window.desktopBridge?.disconnectSshEnvironment(record.desktopSsh);
    await removeSavedEnvironmentBearerToken(environmentId);
  }
}

async function detachSavedEnvironment(
  environmentId: EnvironmentId,
  reason?: string,
): Promise<void> {
  const wasWaiting = unreachableSavedEnvironments.has(environmentId);
  stopWaitingForUnreachableSavedEnvironment(environmentId);
  clearRelayDirectUpgradeProbe(environmentId);
  const pendingConnection = pendingSavedEnvironmentConnections.get(environmentId);
  if (pendingConnection) {
    pendingConnection.cancelled = true;
    pendingSavedEnvironmentConnections.delete(environmentId);
    pendingConnection.disposeInFlight?.();
  }
  const connection = environmentConnections.get(environmentId);

  // Disposing the socket can settle a reconnect before cleanup finishes.
  // Publish the disconnect first so that attempt sees the right result.
  setRuntimeDisconnected(environmentId, reason);
  if (useSavedEnvironmentRuntimeStore.getState().byId[environmentId]?.nextRetryAtMs != null) {
    useSavedEnvironmentRuntimeStore.getState().patch(environmentId, { nextRetryAtMs: null });
  }
  if (connection?.kind === "saved") {
    await removeConnection(environmentId).catch(() => false);
  }
  if (wasWaiting) {
    // It no longer connects when it's back, so stop saying it will.
    useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
      lastError: null,
      lastErrorAt: null,
    });
  }
}

/** Whether this app is connected, connecting or waiting to connect, or shows its threads. */
function isSavedEnvironmentInUse(environmentId: EnvironmentId): boolean {
  return (
    environmentConnections.has(environmentId) ||
    pendingSavedEnvironmentConnections.has(environmentId) ||
    unreachableSavedEnvironments.has(environmentId) ||
    relayHolds.has(environmentId) ||
    useStore.getState().environmentStateById[environmentId] !== undefined
  );
}

/** Disconnects still finishing: an SSH one takes a while to stop the server there. */
const userDisconnectsInFlight = new Map<EnvironmentId, Promise<void>>();

/**
 * Disconnect: the computer's threads leave this app at once, and it stays
 * disconnected until the user connects it again, across launches too. The
 * threads themselves keep going on that computer.
 */
export function disconnectSavedEnvironmentByUser(environmentId: EnvironmentId): Promise<void> {
  const inFlight = userDisconnectsInFlight.get(environmentId);
  if (inFlight) return inFlight;
  const disconnected = leaveSavedEnvironment(environmentId).finally(() => {
    userDisconnectsInFlight.delete(environmentId);
  });
  userDisconnectsInFlight.set(environmentId, disconnected);
  // Last: saving it starts a sync, which must find this disconnect under way.
  useSavedEnvironmentRegistryStore.getState().setDisconnectedByUser(environmentId, true);
  return disconnected;
}

/**
 * Takes a computer's threads and projects out of the app, along with the mark
 * of how recent they were: with it, an unchanged list would look already
 * loaded on the next connection and stay out.
 */
function forgetEnvironmentState(environmentId: EnvironmentId): void {
  lastAppliedProjectionVersionByEnvironment.delete(environmentId);
  useStore.getState().removeEnvironmentState(environmentId);
}

async function leaveSavedEnvironment(environmentId: EnvironmentId): Promise<void> {
  const wasRelayHeld = clearRelayHold(environmentId);
  useSavedEnvironmentRuntimeStore.getState().patch(environmentId, { retriesPaused: false });
  // Its streams end before this returns, so nothing brings the threads back.
  const disconnected = disconnectSavedEnvironment(environmentId);
  threadDetails.disposeForEnvironment(environmentId);
  forgetEnvironmentState(environmentId);
  await disconnected;
  if (wasRelayHeld) {
    useSavedEnvironmentRuntimeStore.getState().patch(environmentId, {
      lastError: null,
      lastErrorAt: null,
    });
  }
}

/** Explicit Reconnect starts fresh. Automatic attempts share the original deadline. */
export function reconnectSavedEnvironment(environmentId: EnvironmentId): Promise<void> {
  const disconnecting = userDisconnectsInFlight.get(environmentId);
  if (disconnecting) {
    // What it still has to clear away would take the new connection with it.
    return disconnecting
      .catch(() => undefined)
      .then(() => reconnectSavedEnvironment(environmentId));
  }
  clearRetryWindow(environmentId);
  relayOfflineAttempts.delete(environmentId);
  liftUserDisconnect(environmentId);
  if (!getSavedEnvironmentRecord(environmentId)?.desktopSsh) {
    return retrySavedEnvironment(environmentId, { byUser: true });
  }
  // It signs in again, so an earlier refusal no longer holds. Left standing, it
  // would keep the retries after this from pausing.
  const runtime = useSavedEnvironmentRuntimeStore.getState();
  if (runtime.byId[environmentId]?.authState === "requires-auth") {
    runtime.patch(environmentId, { authState: "unknown" });
  }
  const attempt = {};
  userSshReconnects.set(environmentId, attempt);
  return retrySavedEnvironment(environmentId, { byUser: true }).finally(() => {
    if (userSshReconnects.get(environmentId) === attempt) userSshReconnects.delete(environmentId);
  });
}

async function retrySavedEnvironment(
  environmentId: EnvironmentId,
  options?: { readonly byUser: boolean },
): Promise<void> {
  const record = getSavedEnvironmentRecord(environmentId);
  if (!record) {
    throw new Error("Saved environment not found.");
  }
  if (isDisconnectedByUser(environmentId)) return;
  clearRelayHold(environmentId);
  relayDirectUpgradeSuppressed.delete(environmentId);

  const connection = environmentConnections.get(environmentId);
  if (!connection) {
    setRuntimeConnecting(environmentId);
    try {
      await ensureSavedEnvironmentConnection(record, { quiet: !options?.byUser });
      return;
    } catch (error) {
      // Disconnect can fail the attempt it overtakes, which says nothing
      // about the computer.
      if (
        isSavedEnvironmentConnectionCancelledError(error) ||
        isDisconnectedByUser(environmentId)
      ) {
        return;
      }
      setRuntimeError(environmentId, error);
      waitForUnreachableSavedEnvironment(record, error);
      throw error;
    }
  }

  setRuntimeConnecting(environmentId);
  if (record.desktopSsh && !options?.byUser) {
    // The new socket opens the tunnel again by itself and keeps trying, and it
    // reports how that goes. What this waits for can fail before the tunnel is up.
    await connection.reconnect().catch(() => undefined);
    return;
  }
  let sshReady = false;
  try {
    if (record.desktopSsh) {
      await prepareSavedEnvironmentRecordForConnection(record);
      sshReady = true;
    }
    await connection.reconnect();
  } catch (error) {
    // A disconnect or relay hold owns the status once it removes this connection.
    if (environmentConnections.get(environmentId) !== connection) return;
    if (record.desktopSsh) {
      try {
        // Without SSH there is nothing to sign in to, and it may have just asked
        // for the password.
        if (!sshReady) throw error;
        const issued = await issueDesktopSshBearerSession(
          getSavedEnvironmentRecord(environmentId) ?? record,
        );
        // Disconnected and connected again meanwhile: the new one stays.
        if (environmentConnections.get(environmentId) !== connection) return;
        await removeConnection(environmentId).catch(() => false);
        await ensureSavedEnvironmentConnection(issued.record, {
          bearerToken: issued.bearerToken,
          role: issued.role,
        });
        return;
      } catch (recoveryError) {
        if (
          isSavedEnvironmentConnectionCancelledError(recoveryError) ||
          isDisconnectedByUser(environmentId)
        ) {
          return;
        }
        // Its socket may have given up, so checking again takes over from it.
        if (environmentConnections.get(environmentId) === connection) {
          await removeConnection(environmentId).catch(() => false);
          if (isDisconnectedByUser(environmentId)) return;
        }
        setRuntimeError(environmentId, recoveryError);
        waitForUnreachableSavedEnvironment(record, recoveryError);
        throw recoveryError;
      }
    }
    setRuntimeError(environmentId, error);
    throw error;
  }
}

export async function removeSavedEnvironment(
  environmentId: EnvironmentId,
  options?: { readonly replacingPairing: boolean },
): Promise<void> {
  markEnvironmentRemoving(environmentId);
  try {
    await unregisterPushForRemovedEnvironment({
      environmentId,
      record: getSavedEnvironmentRecord(environmentId),
      // Keep held alerts eligible during replacement. The relay stops sends
      // immediately and the new pairing takes over the computer's registration.
      connection: options?.replacingPairing ? null : readEnvironmentConnection(environmentId),
    });
    clearRelayHold(environmentId);
    relayOfflineAttempts.delete(environmentId);
    currentSavedEnvironmentClients.delete(environmentId);
    await disconnectSavedEnvironment(environmentId);
    threadDetails.disposeForEnvironment(environmentId);
    useSavedEnvironmentRegistryStore.getState().remove(environmentId);
    useSavedEnvironmentRuntimeStore.getState().clear(environmentId);
    forgetEnvironmentState(environmentId);
    // Its Terminals page's layout (its threads' terminals go with the cleanup).
    useTerminalStateStore
      .getState()
      .removeTerminalState(scopeThreadRef(environmentId, ThreadId.make(TERMINALS_PAGE_THREAD_ID)));
    await removeSavedEnvironmentBearerToken(environmentId);
    // Its last storage scan. Loaded here so that startup doesn't carry it.
    await import("../../components/fleet/storage/storageStore").then(
      ({ forgetComputerStorage }) => forgetComputerStorage(environmentId),
      () => undefined,
    );
  } finally {
    unmarkEnvironmentRemoving(environmentId);
  }
}

type ResolvedRelayPairingTarget = Extract<
  ReturnType<typeof resolveRemotePairingTarget>,
  { readonly kind: "relay" }
>;

async function addRelaySavedEnvironment(input: {
  readonly label: string;
  readonly target: ResolvedRelayPairingTarget;
}): Promise<SavedEnvironmentRecord> {
  const client = createWsRpcClient(
    new WsTransport(
      input.target.wsBaseUrl,
      {
        // Pairing with another computer says nothing about this one's link.
        reportsAppConnection: false,
        getConnectionLabel: () => input.label.trim() || "Desktop app",
      },
      {
        preservePath: true,
        protocols: relayWebSocketProtocols(input.target.credential),
        chunkFrames: true,
      },
    ),
  );
  let connectionRegistered = false;

  try {
    const serverConfig = await client.server.getConfig();
    const descriptor = serverConfig.environment;
    const environmentId = descriptor.environmentId;
    const registrySnapshot = snapshotSavedEnvironmentRegistry([environmentId]);
    const existingRecord = getSavedEnvironmentRecord(environmentId);
    const record: SavedEnvironmentRecord = {
      environmentId,
      label: input.label.trim() || existingRecord?.label || descriptor.label,
      wsBaseUrl: input.target.wsBaseUrl,
      httpBaseUrl: input.target.httpBaseUrl,
      createdAt: existingRecord?.createdAt ?? isoNow(),
      lastConnectedAt: isoNow(),
      relay: {
        relayOrigin: input.target.relayOrigin,
        sessionId: input.target.sessionId,
      },
    };

    await persistSavedEnvironmentRecord(record);
    const didPersistRelayToken = await writeSavedEnvironmentBearerToken(
      environmentId,
      input.target.credential,
    );
    if (!didPersistRelayToken) {
      await persistSavedEnvironmentRegistryRollback(registrySnapshot);
      throw new Error("Unable to persist mobile connection credentials.");
    }

    resetForNewPairing(environmentId);
    useSavedEnvironmentRegistryStore.getState().upsert(record);
    await removeConnection(environmentId).catch(() => false);
    await ensureSavedEnvironmentConnection(record, {
      bearerToken: input.target.credential,
      role: "owner",
      serverConfig,
      client,
    });
    connectionRegistered = true;
    return record;
  } catch (error) {
    if (!connectionRegistered) {
      await client.dispose().catch(() => undefined);
    }
    throw error;
  }
}

export async function addSavedEnvironment(input: {
  readonly label: string;
  readonly pairingUrl?: string;
  readonly host?: string;
  readonly pairingCode?: string;
  readonly desktopSsh?: DesktopSshEnvironmentTarget;
}): Promise<SavedEnvironmentRecord> {
  const resolvedTarget = resolveRemotePairingTarget({
    ...(input.pairingUrl !== undefined ? { pairingUrl: input.pairingUrl } : {}),
    ...(input.host !== undefined ? { host: input.host } : {}),
    ...(input.pairingCode !== undefined ? { pairingCode: input.pairingCode } : {}),
  });
  if (resolvedTarget.kind === "relay") {
    return addRelaySavedEnvironment({
      label: input.label,
      target: resolvedTarget,
    });
  }
  const descriptor = input.desktopSsh
    ? await fetchDesktopSshEnvironmentDescriptor(resolvedTarget.httpBaseUrl)
    : await fetchRemoteEnvironmentDescriptor({
        httpBaseUrl: resolvedTarget.httpBaseUrl,
      });
  const environmentId = descriptor.environmentId;
  const registrySnapshot = snapshotSavedEnvironmentRegistry([environmentId]);
  const existingRecord =
    getSavedEnvironmentRecord(environmentId) ??
    findSavedEnvironmentRecordByDesktopSshTarget(input.desktopSsh);
  const staleDesktopSshRecord =
    existingRecord && existingRecord.environmentId !== environmentId ? existingRecord : null;

  const bearerSession = input.desktopSsh
    ? await bootstrapDesktopSshBearerSession(resolvedTarget.httpBaseUrl, resolvedTarget.credential)
    : await bootstrapRemoteBearerSession({
        httpBaseUrl: resolvedTarget.httpBaseUrl,
        credential: resolvedTarget.credential,
      });

  const record: SavedEnvironmentRecord = {
    environmentId,
    label: input.label.trim() || existingRecord?.label || descriptor.label,
    wsBaseUrl: resolvedTarget.wsBaseUrl,
    httpBaseUrl: resolvedTarget.httpBaseUrl,
    createdAt: existingRecord?.createdAt ?? isoNow(),
    lastConnectedAt: isoNow(),
    ...((input.desktopSsh ?? existingRecord?.desktopSsh)
      ? { desktopSsh: input.desktopSsh ?? existingRecord?.desktopSsh }
      : {}),
  };

  await persistSavedEnvironmentRecord(record);
  const didPersistBearerToken = await writeSavedEnvironmentBearerToken(
    environmentId,
    bearerSession.sessionToken,
  );
  if (!didPersistBearerToken) {
    await persistSavedEnvironmentRegistryRollback(registrySnapshot);
    throw new Error("Unable to persist saved environment credentials.");
  }
  resetForNewPairing(environmentId);
  useSavedEnvironmentRegistryStore.getState().upsert(record);
  if (staleDesktopSshRecord) {
    await removeSavedEnvironment(staleDesktopSshRecord.environmentId);
  }
  await removeConnection(environmentId).catch(() => false);
  await ensureSavedEnvironmentConnection(record, {
    bearerToken: bearerSession.sessionToken,
    role: bearerSession.role,
  });
  return record;
}

export async function connectDesktopSshEnvironment(
  target: DesktopSshEnvironmentTarget,
  options?: { label?: string },
): Promise<SavedEnvironmentRecord> {
  const bootstrap = await resolveDesktopSshEnvironmentBootstrap(target, {
    issuePairingToken: true,
  });
  if (!bootstrap.pairingToken) {
    throw new Error("Desktop SSH launch did not return a pairing token.");
  }

  return await addSavedEnvironment({
    label: options?.label?.trim() || bootstrap.target.alias,
    host: bootstrap.httpBaseUrl,
    pairingCode: bootstrap.pairingToken,
    desktopSsh: bootstrap.target,
  }).catch((error) => {
    const detail = [
      `local ${bootstrap.httpBaseUrl}`,
      `remote port ${bootstrap.remotePort ?? "unknown"}`,
      bootstrap.remoteServerKind ? `remote server ${bootstrap.remoteServerKind}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message} (${detail})`);
  });
}

export async function ensureEnvironmentConnectionBootstrapped(
  environmentId: EnvironmentId,
): Promise<void> {
  await environmentConnections.get(environmentId)?.ensureBootstrapped();
}

export interface EnvironmentConnectionServiceOptions {
  /** Read the computer on screen when the user returns to the app. */
  readonly getForegroundEnvironmentId?: () => EnvironmentId | null;
  /**
   * The chat this page load opens into, if any: the routed thread, or the
   * one the launch restores. Its detail is requested before any warm thread.
   * Only the first start of a page load uses it.
   */
  readonly foregroundThreadRef?: ScopedThreadRef | null;
}

export function startEnvironmentConnectionService(
  queryClient: QueryClient,
  options?: EnvironmentConnectionServiceOptions,
): () => void {
  threadDetails.beginBoot(options?.foregroundThreadRef ?? null);
  if (activeService?.queryClient === queryClient) {
    activeService.refCount += 1;
    return () => {
      if (!activeService || activeService.queryClient !== queryClient) {
        return;
      }
      activeService.refCount -= 1;
      if (activeService.refCount === 0) {
        stopActiveService();
      }
    };
  }

  stopActiveService();
  needsProviderInvalidation = false;
  needsPullRequestInvalidation = false;
  const queryInvalidationThrottler = new Throttler(
    () => {
      if (needsProviderInvalidation) {
        needsProviderInvalidation = false;
        void queryClient.invalidateQueries({ queryKey: providerQueryKeys.all });
        void queryClient.invalidateQueries({ queryKey: projectQueryKeys.all });
      }
      if (needsPullRequestInvalidation) {
        needsPullRequestInvalidation = false;
        // Merge automation can only change open PRs. Leave historical branches alone.
        void queryClient.invalidateQueries({
          queryKey: pullRequestQueryKeys.all,
          predicate: ({ queryKey, state }) =>
            queryKey[1] !== "lookup" ||
            (state.data as { pullRequest?: { state: string } } | undefined)?.pullRequest?.state ===
              "open",
        });
      }
    },
    {
      wait: 100,
      leading: false,
      trailing: true,
    },
  );
  const requestSavedEnvironmentSync = createSavedEnvironmentSyncScheduler();

  maybeCreatePrimaryEnvironmentConnection();

  const unsubscribeSavedEnvironments = useSavedEnvironmentRegistryStore.subscribe(() => {
    if (!hasSavedEnvironmentRegistryHydrated()) {
      return;
    }
    void requestSavedEnvironmentSync();
  });

  void waitForSavedEnvironmentRegistryHydration()
    .then(() => requestSavedEnvironmentSync())
    .catch(() => undefined);

  const unsubscribeBrowserResumeReconnects = subscribeBrowserResumeReconnects(
    options?.getForegroundEnvironmentId,
  );

  activeService = {
    queryClient,
    queryInvalidationThrottler,
    refCount: 1,
    stop: () => {
      unsubscribeSavedEnvironments();
      unsubscribeBrowserResumeReconnects();
      queryInvalidationThrottler.cancel();
      stopSavedEnvironmentRetries();
    },
  };

  return () => {
    if (!activeService || activeService.queryClient !== queryClient) {
      return;
    }
    activeService.refCount -= 1;
    if (activeService.refCount === 0) {
      stopActiveService();
    }
  };
}

function stopSavedEnvironmentRetries(): void {
  stopRelayOnlineWatches();
  for (const id of retryDeadlines.keys()) clearRetryDeadline(id);
  for (const id of unreachableSavedEnvironments.keys())
    stopWaitingForUnreachableSavedEnvironment(id);
  for (const id of relayHolds.keys()) clearRelayHold(id);
  for (const id of relayDirectUpgradeProbes.keys()) clearRelayDirectUpgradeProbe(id);
}

export async function resetEnvironmentServiceForTests(): Promise<void> {
  userSshReconnects.clear();
  sshComputersTriedAtLaunch.clear();
  stopActiveService();
  stopSavedEnvironmentRetries();
  relayOfflineAttempts.clear();
  relayDirectUpgradeInFlight.clear();
  relayDirectUpgradePending.clear();
  relayDirectUpgradeSuppressed.clear();
  userDisconnectsInFlight.clear();
  knownRelayDeviceIds.clear();
  lastBrowserHiddenAt = null;
  lastBrowserResumeReconnectAt = Number.NEGATIVE_INFINITY;
  lastAppliedProjectionVersionByEnvironment.clear();
  pendingSavedEnvironmentConnections.clear();
  threadDetails.resetForTests();
  await Promise.all(
    [...environmentConnections.keys()].map((environmentId) => removeConnection(environmentId)),
  );
}
