import { getKnownEnvironmentHttpBaseUrl } from "@threadlines/client-runtime";
import type {
  AuthSessionRole,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  PersistedSavedEnvironmentRecord,
  ServerConfig,
} from "@threadlines/contracts";
import { create } from "zustand";

import {
  mutateBrowserSavedEnvironmentRegistry,
  subscribeBrowserSavedEnvironmentRegistry,
} from "../../clientPersistenceStorage";
import { ensureLocalApi } from "../../localApi";
import {
  getPrimaryKnownEnvironment,
  readPrimaryEnvironmentDescriptor,
  resolveInitialPrimaryEnvironmentDescriptor,
} from "../primary";

export interface SavedEnvironmentRecord {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly wsBaseUrl: string;
  readonly httpBaseUrl: string;
  readonly createdAt: string;
  readonly lastConnectedAt: string | null;
  readonly desktopSsh?: PersistedSavedEnvironmentRecord["desktopSsh"];
  readonly relay?: PersistedSavedEnvironmentRecord["relay"];
  /**
   * The user disconnected it. Its threads leave this app and nothing
   * reconnects it, across launches too, until they connect or pair it again.
   */
  readonly disconnectedByUser?: boolean;
}

interface SavedEnvironmentRegistryState {
  readonly byId: Record<EnvironmentId, SavedEnvironmentRecord>;
}

interface SavedEnvironmentRegistryStore extends SavedEnvironmentRegistryState {
  readonly upsert: (record: SavedEnvironmentRecord) => void;
  readonly remove: (environmentId: EnvironmentId) => void;
  readonly markConnected: (environmentId: EnvironmentId, connectedAt: string) => void;
  readonly rename: (environmentId: EnvironmentId, label: string) => void;
  readonly setDisconnectedByUser: (
    environmentId: EnvironmentId,
    disconnectedByUser: boolean,
  ) => void;
  readonly reset: () => void;
}

let savedEnvironmentRegistryHydrated = false;
let savedEnvironmentRegistryHydrationPromise: Promise<void> | null = null;
let unsubscribeCrossTabRegistry: (() => void) | null = null;
let pendingBrowserRegistryMutations = 0;
let browserRegistryGeneration = 0;

export function toPersistedSavedEnvironmentRecord(
  record: SavedEnvironmentRecord,
): PersistedSavedEnvironmentRecord {
  return {
    environmentId: record.environmentId,
    label: record.label,
    httpBaseUrl: record.httpBaseUrl,
    wsBaseUrl: record.wsBaseUrl,
    createdAt: record.createdAt,
    lastConnectedAt: record.lastConnectedAt,
    ...(record.desktopSsh ? { desktopSsh: record.desktopSsh } : {}),
    ...(record.relay ? { relay: record.relay } : {}),
    ...(record.disconnectedByUser ? { disconnectedByUser: true } : {}),
  };
}

type UserDisconnect = Pick<SavedEnvironmentRecord, "disconnectedByUser">;

function withDisconnectedByUser<T extends UserDisconnect>(
  record: T,
  disconnectedByUser: boolean,
): T {
  const { disconnectedByUser: _previous, ...rest } = record;
  return (disconnectedByUser ? { ...rest, disconnectedByUser: true } : rest) as T;
}

/**
 * `record` with whether the user has it disconnected taken from `current`, the
 * copy saved now. For writes that refresh an address or a route: one that
 * began before a Disconnect must not undo it when it lands.
 */
export function keepUserDisconnect<T extends UserDisconnect>(
  record: T,
  current: UserDisconnect | null | undefined,
): T {
  return current ? withDisconnectedByUser(record, current.disconnectedByUser === true) : record;
}

function valuesOfSavedEnvironmentRegistry(
  byId: Record<EnvironmentId, SavedEnvironmentRecord>,
): ReadonlyArray<SavedEnvironmentRecord> {
  return Object.values(byId) as ReadonlyArray<SavedEnvironmentRecord>;
}

function usesBrowserLocalStoragePersistence(): boolean {
  return (
    typeof window !== "undefined" &&
    window.desktopBridge === undefined &&
    window.nativeApi === undefined &&
    typeof window.localStorage !== "undefined"
  );
}

function persistSavedEnvironmentRegistryState(
  byId: Record<EnvironmentId, SavedEnvironmentRecord>,
): void {
  try {
    void ensureLocalApi()
      .persistence.setSavedEnvironmentRegistry(
        valuesOfSavedEnvironmentRegistry(byId).map((record) =>
          toPersistedSavedEnvironmentRecord(record),
        ),
      )
      .catch((error) => {
        console.error("[SAVED_ENVIRONMENTS] persist failed", error);
      });
  } catch (error) {
    console.error("[SAVED_ENVIRONMENTS] persist failed", error);
  }
}

function sameSavedEnvironmentRecord(
  left: SavedEnvironmentRecord,
  right: PersistedSavedEnvironmentRecord,
): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.label === right.label &&
    left.httpBaseUrl === right.httpBaseUrl &&
    left.wsBaseUrl === right.wsBaseUrl &&
    left.createdAt === right.createdAt &&
    left.lastConnectedAt === right.lastConnectedAt &&
    (left.disconnectedByUser ?? false) === (right.disconnectedByUser ?? false) &&
    JSON.stringify(left.desktopSsh ?? null) === JSON.stringify(right.desktopSsh ?? null) &&
    JSON.stringify(left.relay ?? null) === JSON.stringify(right.relay ?? null)
  );
}

function syncStoreFromBrowserRecords(
  records: ReadonlyArray<PersistedSavedEnvironmentRecord>,
): void {
  const currentById = useSavedEnvironmentRegistryStore.getState().byId;
  const currentKeys = Object.keys(currentById);
  if (
    currentKeys.length === records.length &&
    records.every((record) => {
      const existing = currentById[record.environmentId];
      return existing !== undefined && sameSavedEnvironmentRecord(existing, record);
    })
  ) {
    return;
  }
  const nextById = Object.fromEntries(
    records.map((record) => [record.environmentId, record]),
  ) as Record<EnvironmentId, SavedEnvironmentRecord>;
  useSavedEnvironmentRegistryStore.setState({ byId: nextById });
}

function persistBrowserRegistryMutation(
  mutate: Parameters<typeof mutateBrowserSavedEnvironmentRegistry>[0],
  fallbackById: Record<EnvironmentId, SavedEnvironmentRecord>,
): void {
  if (!usesBrowserLocalStoragePersistence()) {
    persistSavedEnvironmentRegistryState(fallbackById);
    return;
  }
  const generation = browserRegistryGeneration;
  pendingBrowserRegistryMutations += 1;
  void mutateBrowserSavedEnvironmentRegistry(mutate)
    .then((records) => {
      if (generation !== browserRegistryGeneration) return;
      pendingBrowserRegistryMutations = Math.max(0, pendingBrowserRegistryMutations - 1);
      if (pendingBrowserRegistryMutations === 0) {
        syncStoreFromBrowserRecords(records);
      }
    })
    .catch((error) => {
      if (generation === browserRegistryGeneration) {
        pendingBrowserRegistryMutations = Math.max(0, pendingBrowserRegistryMutations - 1);
      }
      console.error("[SAVED_ENVIRONMENTS] persist failed", error);
    });
}

/**
 * Keeps browser tabs in sync when another tab adds, re-pairs, or removes a
 * saved computer in localStorage.
 */
export function subscribeCrossTabSavedEnvironmentRegistry(): () => void {
  if (!usesBrowserLocalStoragePersistence()) {
    return () => undefined;
  }
  return subscribeBrowserSavedEnvironmentRegistry((records) => {
    if (!savedEnvironmentRegistryHydrated || pendingBrowserRegistryMutations > 0) return;
    syncStoreFromBrowserRecords(records);
  });
}

function replaceSavedEnvironmentRegistryState(
  records: ReadonlyArray<SavedEnvironmentRecord>,
): void {
  const currentById = useSavedEnvironmentRegistryStore.getState().byId;
  const hydratedById = Object.fromEntries(records.map((record) => [record.environmentId, record]));
  useSavedEnvironmentRegistryStore.setState({
    byId: {
      ...hydratedById,
      ...currentById,
    },
  });
}

async function hydrateSavedEnvironmentRegistry(): Promise<void> {
  if (savedEnvironmentRegistryHydrated) {
    return;
  }
  if (savedEnvironmentRegistryHydrationPromise) {
    return savedEnvironmentRegistryHydrationPromise;
  }

  const nextHydration = (async () => {
    try {
      const persistedRecords = await ensureLocalApi().persistence.getSavedEnvironmentRegistry();
      replaceSavedEnvironmentRegistryState(persistedRecords);
    } catch (error) {
      console.error("[SAVED_ENVIRONMENTS] hydrate failed", error);
    } finally {
      savedEnvironmentRegistryHydrated = true;
      if (unsubscribeCrossTabRegistry === null) {
        unsubscribeCrossTabRegistry = subscribeCrossTabSavedEnvironmentRegistry();
      }
    }
  })();

  const hydrationPromise = nextHydration.finally(() => {
    if (savedEnvironmentRegistryHydrationPromise === hydrationPromise) {
      savedEnvironmentRegistryHydrationPromise = null;
    }
  });
  savedEnvironmentRegistryHydrationPromise = hydrationPromise;

  return savedEnvironmentRegistryHydrationPromise;
}

export const useSavedEnvironmentRegistryStore = create<SavedEnvironmentRegistryStore>()((set) => ({
  byId: {},
  upsert: (record) =>
    set((state) => {
      const byId = {
        ...state.byId,
        [record.environmentId]: record,
      };
      const persisted = toPersistedSavedEnvironmentRecord(record);
      persistBrowserRegistryMutation((current) => {
        const existing = current.find((entry) => entry.environmentId === record.environmentId);
        const nextEntry = existing?.bearerToken
          ? { ...persisted, bearerToken: existing.bearerToken }
          : persisted;
        const without = current.filter((entry) => entry.environmentId !== record.environmentId);
        return [...without, nextEntry];
      }, byId);
      return { byId };
    }),
  remove: (environmentId) =>
    set((state) => {
      const { [environmentId]: _removed, ...remaining } = state.byId;
      persistBrowserRegistryMutation(
        (current) => current.filter((entry) => entry.environmentId !== environmentId),
        remaining,
      );
      return {
        byId: remaining,
      };
    }),
  markConnected: (environmentId, connectedAt) =>
    set((state) => {
      const existing = state.byId[environmentId];
      if (!existing) {
        return state;
      }
      const byId = {
        ...state.byId,
        [environmentId]: {
          ...existing,
          lastConnectedAt: connectedAt,
        },
      };
      persistBrowserRegistryMutation(
        (current) =>
          current.map((entry) =>
            entry.environmentId === environmentId
              ? { ...entry, lastConnectedAt: connectedAt }
              : entry,
          ),
        byId,
      );
      return { byId };
    }),
  rename: (environmentId, label) =>
    set((state) => {
      const existing = state.byId[environmentId];
      const nextLabel = label.trim();
      if (!existing || nextLabel.length === 0 || existing.label === nextLabel) {
        return state;
      }
      const byId = {
        ...state.byId,
        [environmentId]: {
          ...existing,
          label: nextLabel,
        },
      };
      persistBrowserRegistryMutation(
        (current) =>
          current.map((entry) =>
            entry.environmentId === environmentId ? { ...entry, label: nextLabel } : entry,
          ),
        byId,
      );
      return { byId };
    }),
  setDisconnectedByUser: (environmentId, disconnectedByUser) =>
    set((state) => {
      const existing = state.byId[environmentId];
      if (!existing || (existing.disconnectedByUser === true) === disconnectedByUser) {
        return state;
      }
      const byId = {
        ...state.byId,
        [environmentId]: withDisconnectedByUser(existing, disconnectedByUser),
      };
      persistBrowserRegistryMutation(
        (current) =>
          current.map((entry) =>
            entry.environmentId === environmentId
              ? withDisconnectedByUser(entry, disconnectedByUser)
              : entry,
          ),
        byId,
      );
      return { byId };
    }),
  reset: () => {
    persistBrowserRegistryMutation(() => [], {});
    set({
      byId: {},
    });
  },
}));

export function hasSavedEnvironmentRegistryHydrated(): boolean {
  return savedEnvironmentRegistryHydrated;
}

export function waitForSavedEnvironmentRegistryHydration(): Promise<void> {
  if (hasSavedEnvironmentRegistryHydrated()) {
    return Promise.resolve();
  }

  return hydrateSavedEnvironmentRegistry();
}

export function listSavedEnvironmentRecords(): ReadonlyArray<SavedEnvironmentRecord> {
  return Object.values(useSavedEnvironmentRegistryStore.getState().byId).toSorted((left, right) =>
    left.label.localeCompare(right.label),
  );
}

/**
 * The saved computer the phone app opens to: the first one the user hasn't
 * disconnected, or the first of all when they have disconnected every one.
 */
export function getPreferredSavedEnvironmentRecord(): SavedEnvironmentRecord | null {
  const records = listSavedEnvironmentRecords();
  return records.find((record) => record.disconnectedByUser !== true) ?? records[0] ?? null;
}

export function getSavedEnvironmentRecord(
  environmentId: EnvironmentId,
): SavedEnvironmentRecord | null {
  return useSavedEnvironmentRegistryStore.getState().byId[environmentId] ?? null;
}

/**
 * Whether server-held bytes (attachment previews, favicons, …) must travel
 * over the WebSocket RPC instead of a plain `<img src>` / `fetch`.
 *
 * True for every saved environment, relay-paired or direct. A saved
 * environment authenticates over its WebSocket, and the browser cannot attach
 * that credential to a cross-origin request: no cookie is scoped to the other
 * machine's origin and no bearer header rides along, so the request comes back
 * 401. Relay-paired environments (phonelink) can't even reach the route — the
 * relay tunnels only the WebSocket. Only the primary environment, which is
 * same-origin, keeps the direct HTTP path.
 */
export function environmentRequiresRpcAssetTransport(environmentId: EnvironmentId): boolean {
  return getSavedEnvironmentRecord(environmentId) != null;
}

export function getEnvironmentHttpBaseUrl(environmentId: EnvironmentId): string | null {
  const primaryEnvironment = getPrimaryKnownEnvironment();
  if (primaryEnvironment?.environmentId === environmentId) {
    return getKnownEnvironmentHttpBaseUrl(primaryEnvironment);
  }

  return getSavedEnvironmentRecord(environmentId)?.httpBaseUrl ?? null;
}

export function resolveEnvironmentHttpUrl(input: {
  readonly environmentId: EnvironmentId;
  readonly pathname: string;
  readonly searchParams?: Record<string, string>;
}): string {
  const httpBaseUrl = getEnvironmentHttpBaseUrl(input.environmentId);
  if (!httpBaseUrl) {
    throw new Error(`Unable to resolve HTTP base URL for environment ${input.environmentId}.`);
  }

  const url = new URL(httpBaseUrl);
  url.pathname = input.pathname;
  if (input.searchParams) {
    url.search = new URLSearchParams(input.searchParams).toString();
  }
  return url.toString();
}

export function resetSavedEnvironmentRegistryStoreForTests() {
  unsubscribeCrossTabRegistry?.();
  unsubscribeCrossTabRegistry = null;
  browserRegistryGeneration += 1;
  pendingBrowserRegistryMutations = 0;
  savedEnvironmentRegistryHydrated = false;
  savedEnvironmentRegistryHydrationPromise = null;
  useSavedEnvironmentRegistryStore.setState({ byId: {} });
}

/**
 * Saves one record with the rest of the list. Waits for the saved list to
 * load first: pages that skip loading it at startup (like the QR join page)
 * would otherwise write a list holding only this record. A computer the user
 * disconnected stays so here, until `upsert` puts the new record to use.
 */
export async function persistSavedEnvironmentRecord(record: SavedEnvironmentRecord): Promise<void> {
  await waitForSavedEnvironmentRegistryHydration();
  if (usesBrowserLocalStoragePersistence()) {
    const persisted = toPersistedSavedEnvironmentRecord(record);
    const generation = browserRegistryGeneration;
    pendingBrowserRegistryMutations += 1;
    let records: ReadonlyArray<PersistedSavedEnvironmentRecord>;
    try {
      records = await mutateBrowserSavedEnvironmentRegistry((current) => {
        const existing = current.find((entry) => entry.environmentId === record.environmentId);
        const kept = keepUserDisconnect(persisted, existing);
        const nextEntry = existing?.bearerToken
          ? { ...kept, bearerToken: existing.bearerToken }
          : kept;
        const without = current.filter((entry) => entry.environmentId !== record.environmentId);
        return [...without, nextEntry];
      });
    } finally {
      if (generation === browserRegistryGeneration) {
        pendingBrowserRegistryMutations = Math.max(0, pendingBrowserRegistryMutations - 1);
      }
    }
    if (generation === browserRegistryGeneration && pendingBrowserRegistryMutations === 0) {
      syncStoreFromBrowserRecords(records);
    }
    return;
  }
  const currentById = useSavedEnvironmentRegistryStore.getState().byId;
  const byId = {
    ...currentById,
    [record.environmentId]: keepUserDisconnect(record, currentById[record.environmentId]),
  };

  await ensureLocalApi().persistence.setSavedEnvironmentRegistry(
    valuesOfSavedEnvironmentRegistry(byId).map((entry) => toPersistedSavedEnvironmentRecord(entry)),
  );
}

/**
 * Updates only a v2 relay record's cached direct routes, refusing to overwrite
 * a newer pairing if another tab re-paired the same computer concurrently.
 */
export async function persistSavedEnvironmentDirectRoutes(
  environmentId: EnvironmentId,
  expectedDeviceId: string,
  routes: ReadonlyArray<string>,
): Promise<boolean> {
  await waitForSavedEnvironmentRegistryHydration();
  const routesMatch = (existing: ReadonlyArray<string> | undefined) =>
    (existing?.length ?? 0) === routes.length &&
    (existing ?? []).every((route, index) => route === routes[index]);

  if (usesBrowserLocalStoragePersistence()) {
    const generation = browserRegistryGeneration;
    pendingBrowserRegistryMutations += 1;
    let changed = false;
    let records: ReadonlyArray<PersistedSavedEnvironmentRecord>;
    try {
      records = await mutateBrowserSavedEnvironmentRegistry((current) =>
        current.map((entry) => {
          if (entry.environmentId !== environmentId) return entry;
          const relay = entry.relay;
          if (!relay || !("version" in relay) || relay.version !== 2) return entry;
          if (relay.deviceId !== expectedDeviceId) return entry;
          if (routesMatch(relay.directRoutes)) return entry;
          changed = true;
          return {
            ...entry,
            relay: { ...relay, directRoutes: [...routes] },
          };
        }),
      );
    } finally {
      if (generation === browserRegistryGeneration) {
        pendingBrowserRegistryMutations = Math.max(0, pendingBrowserRegistryMutations - 1);
      }
    }
    if (generation === browserRegistryGeneration && pendingBrowserRegistryMutations === 0) {
      syncStoreFromBrowserRecords(records);
    }
    return changed;
  }

  const latest = useSavedEnvironmentRegistryStore.getState().byId[environmentId];
  const relay = latest?.relay;
  if (
    !latest ||
    !relay ||
    !("version" in relay) ||
    relay.version !== 2 ||
    relay.deviceId !== expectedDeviceId ||
    routesMatch(relay.directRoutes)
  ) {
    return false;
  }
  const next: SavedEnvironmentRecord = {
    ...latest,
    relay: { ...relay, directRoutes: [...routes] },
  };
  const byId = {
    ...useSavedEnvironmentRegistryStore.getState().byId,
    [environmentId]: next,
  };
  await ensureLocalApi().persistence.setSavedEnvironmentRegistry(
    valuesOfSavedEnvironmentRegistry(byId).map((entry) => toPersistedSavedEnvironmentRecord(entry)),
  );
  useSavedEnvironmentRegistryStore
    .getState()
    .upsert(keepUserDisconnect(next, getSavedEnvironmentRecord(environmentId)));
  return true;
}

export async function readSavedEnvironmentBearerToken(
  environmentId: EnvironmentId,
): Promise<string | null> {
  return ensureLocalApi().persistence.getSavedEnvironmentSecret(environmentId);
}

export async function writeSavedEnvironmentBearerToken(
  environmentId: EnvironmentId,
  bearerToken: string,
): Promise<boolean> {
  return ensureLocalApi().persistence.setSavedEnvironmentSecret(environmentId, bearerToken);
}

export async function removeSavedEnvironmentBearerToken(
  environmentId: EnvironmentId,
): Promise<void> {
  await ensureLocalApi().persistence.removeSavedEnvironmentSecret(environmentId);
}

export type SavedEnvironmentConnectionState = "connecting" | "connected" | "disconnected" | "error";

export type SavedEnvironmentAuthState = "authenticated" | "requires-auth" | "unknown";

export interface SavedEnvironmentRuntimeState {
  readonly connectionState: SavedEnvironmentConnectionState;
  readonly authState: SavedEnvironmentAuthState;
  readonly lastError: string | null;
  readonly lastErrorAt: string | null;
  readonly role: AuthSessionRole | null;
  readonly descriptor: ExecutionEnvironmentDescriptor | null;
  readonly serverConfig: ServerConfig | null;
  /**
   * True after a disconnect, reconnect, or connection error while the retained
   * `serverConfig` has not yet been replaced by a fresh snapshot on the current
   * connection. Settings writers refuse edits until a fresh snapshot lands.
   */
  readonly serverConfigStale?: boolean;
  /**
   * Monotonic counter bumped each time the ordered config stream delivers a
   * snapshot or settings update for this computer, so stale RPC replies never
   * overwrite newer server-pushed state.
   */
  readonly serverConfigStreamVersion?: number;
  readonly connectedAt: string | null;
  readonly disconnectedAt: string | null;
  /** "Connect a device" computers: how the current connection reaches it. */
  readonly route: "direct" | "relay" | null;
  /**
   * The computer did not answer, and the app checks now and then to connect
   * once it does. Settings offers Stop trying while this is on.
   */
  readonly waitingToReconnect: boolean;
  /** Wall clock deadline of the scheduled check or socket retry, in milliseconds. */
  readonly nextRetryAtMs?: number | null;
  /** First scheduled retry in this outage, shared by the socket, relay and direct checks. */
  readonly retryStartedAtMs?: number | null;
  /** The automatic retry window ended. A new connection signal can resume it. */
  readonly retriesPaused?: boolean;
  /** SSH reaches the computer, but Threadlines isn't running there. */
  readonly serverStopped?: boolean;
  /** What made the relay stop, while the connection is on hold. */
  readonly relayIssue?:
    | "host-offline"
    | "no-route"
    | "protocol"
    | "limit"
    | "busy"
    | "replaced"
    | "access-removed"
    | null;
  /** Another browser tab or window took over this device's relay connection (`4001`). */
  readonly replacedByAnotherWindow: boolean;
}

interface SavedEnvironmentRuntimeStoreState {
  readonly byId: Record<EnvironmentId, SavedEnvironmentRuntimeState>;
  readonly ensure: (environmentId: EnvironmentId) => void;
  readonly patch: (
    environmentId: EnvironmentId,
    patch: Partial<SavedEnvironmentRuntimeState>,
  ) => void;
  readonly clear: (environmentId: EnvironmentId) => void;
  readonly reset: () => void;
}

const DEFAULT_SAVED_ENVIRONMENT_RUNTIME_STATE: SavedEnvironmentRuntimeState = Object.freeze({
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
  nextRetryAtMs: null,
  retryStartedAtMs: null,
  retriesPaused: false,
  serverStopped: false,
  relayIssue: null,
  replacedByAnotherWindow: false,
});

function createDefaultSavedEnvironmentRuntimeState(): SavedEnvironmentRuntimeState {
  return {
    ...DEFAULT_SAVED_ENVIRONMENT_RUNTIME_STATE,
  };
}

export const useSavedEnvironmentRuntimeStore = create<SavedEnvironmentRuntimeStoreState>()(
  (set) => ({
    byId: {},
    ensure: (environmentId) =>
      set((state) => {
        if (state.byId[environmentId]) {
          return state;
        }
        return {
          byId: {
            ...state.byId,
            [environmentId]: createDefaultSavedEnvironmentRuntimeState(),
          },
        };
      }),
    patch: (environmentId, patch) =>
      set((state) => ({
        byId: {
          ...state.byId,
          [environmentId]: {
            ...(state.byId[environmentId] ?? createDefaultSavedEnvironmentRuntimeState()),
            ...patch,
          },
        },
      })),
    clear: (environmentId) =>
      set((state) => {
        const { [environmentId]: _removed, ...remaining } = state.byId;
        return {
          byId: remaining,
        };
      }),
    reset: () =>
      set({
        byId: {},
      }),
  }),
);

export function getSavedEnvironmentRuntimeState(
  environmentId: EnvironmentId,
): SavedEnvironmentRuntimeState {
  return (
    useSavedEnvironmentRuntimeStore.getState().byId[environmentId] ??
    DEFAULT_SAVED_ENVIRONMENT_RUNTIME_STATE
  );
}

export function resetSavedEnvironmentRuntimeStoreForTests() {
  useSavedEnvironmentRuntimeStore.getState().reset();
}

/**
 * Whether this app can show threads from `environmentId`: this device's own
 * server or a computer saved here. Waits for both to be known, so a thread
 * link that just opened the app isn't turned away while it is still loading.
 */
export async function isKnownEnvironment(environmentId: EnvironmentId): Promise<boolean> {
  await waitForSavedEnvironmentRegistryHydration().catch(() => undefined);
  if (getSavedEnvironmentRecord(environmentId) !== null) {
    return true;
  }
  const primary = await resolveInitialPrimaryEnvironmentDescriptor().catch(() => null);
  return primary?.environmentId === environmentId;
}

/**
 * What a connected environment's server says about itself, whether it is this
 * device's or a saved computer's. Null until it has said. Read at the moment
 * of use, so a capability check sees the server that is connected now.
 */
export function readEnvironmentDescriptor(
  environmentId: EnvironmentId,
): ExecutionEnvironmentDescriptor | null {
  const primary = readPrimaryEnvironmentDescriptor();
  if (primary?.environmentId === environmentId) {
    return primary;
  }
  const runtime = useSavedEnvironmentRuntimeStore.getState().byId[environmentId];
  return runtime?.descriptor ?? runtime?.serverConfig?.environment ?? null;
}
