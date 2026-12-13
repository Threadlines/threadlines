/**
 * ComputerLinkClient: this server's connections to the computers it links to
 * (docs/design/fleet.md, "Server pieces (A side, outbound)").
 *
 * Each link is a `peer` device of the other computer's server. A connection
 * is the shared end-to-end encrypted channel (direct routes first, then the
 * relay) carrying an Effect RPC client for PeerRpcGroup. It is opened on
 * first use, kept while anything uses it (a watch stream holds it open while
 * requests or reports are owed), and closed after two idle minutes.
 * Reconnects back off up to a minute. A connection the other computer
 * refuses because it removed the link marks the link `revoked`. A link this
 * computer is unlinking (`unlinking`) is used for nothing but telling the
 * other computer (`unlinkPeer`); that computer refusing it finishes the
 * unlink.
 */
import {
  type ComputerLinkConnection,
  type ComputerLinkId,
  type EnvironmentId,
  type PeerDescriptor,
  PeerRpcGroup,
  type PeerRpcError,
  type PeerUnlinkInput,
  RELAY_CLOSE_CODE_ACCESS_REMOVED,
  RELAY_CLOSE_CODE_DAILY_LIMIT,
  RELAY_CLOSE_CODE_HOST_OFFLINE,
  RELAY_CLOSE_CODE_RELAY_BUSY,
  RELAY_TOKEN_PROTOCOL_PREFIX,
  RELAY_WEBSOCKET_PROTOCOL,
} from "@threadlines/contracts";
import { relayDeviceSocketUrl } from "@threadlines/shared/relayJoin";
import {
  SECURE_CLOSE_CODE_NO_ROUTE,
  SECURE_OPEN_TIMEOUT_MS,
  type SecureRoute,
} from "@threadlines/shared/relaySecureSocket";
import type { StoredKeyPair } from "@threadlines/shared/relaySecure";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { RpcClientError } from "effect/rpc";
import { RpcClient, RpcSerialization } from "effect/rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Socket from "effect/socket/Socket";

import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import {
  ComputerLinkRepository,
  type ComputerLinkRepositoryError,
  type ComputerLinkRow,
  isUsableLink,
} from "./ComputerLinkRepository.ts";
import { PeerSocket } from "./peerSocket.ts";

type PeerRpcs = typeof PeerRpcGroup extends RpcGroup.RpcGroup<infer Rpcs> ? Rpcs : never;
/** An RPC client for one linked computer's PeerRpcGroup. */
export type PeerClient = RpcClient.RpcClient<PeerRpcs, RpcClientError.RpcClientError>;

/** How long an unused connection stays open. */
export const LINK_IDLE_CLOSE_MS = 2 * 60_000;
/** How long a computer's description (agents, projects) is reused before asking again. */
export const LINK_DESCRIBE_TTL_MS = 5 * 60_000;
/** How often a link that keeps failing asks its direct routes whether it was removed. */
export const LINK_REVOKED_PROBE_EVERY_MS = 30_000;
/** How long telling the other computer about an unlink waits before it is left for later. */
export const LINK_UNLINK_WAIT_MS = 5_000;
/** Backoff after the relay confirms the other computer is offline or unreachable. */
const OFFLINE_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000] as const;
const LIMIT_RETRY_DELAY_MS = 15 * 60_000;
const IDLE_SWEEP_MS = 15_000;
const REQUEST_TIMEOUT_MS = 30_000;

/** The name a link's device keys are kept under in the server secret store. */
export const computerLinkSecretName = (linkId: string) => `computer-link-${linkId}`;

export const ComputerLinkSecrets = Schema.Struct({
  deviceSecret: Schema.String,
  deviceKey: Schema.Struct({ privateKey: Schema.String, publicKey: Schema.String }),
});
export type ComputerLinkSecrets = typeof ComputerLinkSecrets.Type;
const ComputerLinkSecretsJson = Schema.fromJsonString(ComputerLinkSecrets);
export const encodeComputerLinkSecrets = Schema.encodeSync(ComputerLinkSecretsJson);
const decodeComputerLinkSecrets = Schema.decodeUnknownOption(ComputerLinkSecretsJson);

/** The other computer can't be reached right now, or removed the link. */
export class ComputerLinkUnavailableError extends Data.TaggedError("ComputerLinkUnavailableError")<{
  readonly environmentId: string;
  readonly detail: string;
  readonly revoked: boolean;
}> {
  override get message(): string {
    return this.detail;
  }
}

export interface ComputerLinkLiveStatus {
  readonly linkId: ComputerLinkId;
  readonly environmentId: EnvironmentId;
  readonly connection: ComputerLinkConnection;
  readonly route: SecureRoute | null;
}

export interface ComputerLinkClientShape {
  /**
   * Runs `use` with a client for the linked computer, opening or reusing the
   * connection. Transport failures become ComputerLinkUnavailableError.
   */
  readonly withPeer: <A>(
    environmentId: EnvironmentId,
    use: (client: PeerClient) => Effect.Effect<A, PeerRpcError | RpcClientError.RpcClientError>,
    /** How long the call may take; 30 s when left out. */
    options?: { readonly timeout?: Duration.Duration },
  ) => Effect.Effect<A, PeerRpcError | ComputerLinkUnavailableError>;
  /** A stream from the linked computer; the connection stays open while it runs. */
  readonly peerStream: <A>(
    environmentId: EnvironmentId,
    use: (client: PeerClient) => Stream.Stream<A, PeerRpcError | RpcClientError.RpcClientError>,
  ) => Stream.Stream<A, PeerRpcError | ComputerLinkUnavailableError>;
  /** peer.describe, reused for five minutes unless `fresh`. */
  readonly describe: (
    environmentId: EnvironmentId,
    options?: { readonly fresh?: boolean },
  ) => Effect.Effect<PeerDescriptor, PeerRpcError | ComputerLinkUnavailableError>;
  /** The last description this server got, however old; null if none. */
  readonly cachedDescribe: (environmentId: EnvironmentId) => PeerDescriptor | null;
  /**
   * The name that computer told this one it has now (it called after a
   * rename): kept in the cached description, and a description that was
   * already on its way when it said so can't put the old name back.
   */
  readonly noteRemoteLabel: (environmentId: EnvironmentId, label: string) => void;
  /** Each time a description changed the name this computer had for that one. */
  readonly remoteLabelChanges: Stream.Stream<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  /**
   * peer.describe over that very link, not whichever link to its computer is
   * in use: how to ask whether the other computer still takes one link.
   * Fails `revoked` when it is refused (or already marked so here).
   */
  readonly describeOver: (
    linkId: ComputerLinkId,
  ) => Effect.Effect<PeerDescriptor, PeerRpcError | ComputerLinkUnavailableError>;
  /** Live connection state of every link; current value first. */
  readonly statuses: Stream.Stream<ReadonlyMap<string, ComputerLinkLiveStatus>>;
  readonly currentStatuses: Effect.Effect<ReadonlyMap<string, ComputerLinkLiveStatus>>;
  /** Closes and forgets a link's connection (it was removed or revoked). */
  readonly disconnect: (linkId: ComputerLinkId) => Effect.Effect<void>;
  /**
   * Tells the other computer this one removed the link (`peer.unlink`), over
   * that very link whatever its state here, waiting LINK_UNLINK_WAIT_MS at
   * most; its connection is closed afterwards. Fails `revoked` when the link
   * is already gone there (or here).
   */
  readonly unlinkPeer: (
    linkId: ComputerLinkId,
    input: PeerUnlinkInput,
    options?: { readonly bypassHold?: boolean },
  ) => Effect.Effect<void, PeerRpcError | ComputerLinkUnavailableError>;
  /** Closes a link's connection and deletes it with its keys. */
  readonly forget: (linkId: ComputerLinkId) => Effect.Effect<void, ComputerLinkRepositoryError>;
}

export class ComputerLinkClient extends Context.Service<
  ComputerLinkClient,
  ComputerLinkClientShape
>()("threadlines/links/ComputerLinkClient") {}

interface ClosedConnection {
  readonly error: ComputerLinkUnavailableError;
  readonly closerFiberId: number;
}

interface Connection {
  readonly linkId: ComputerLinkId;
  readonly environmentId: EnvironmentId;
  readonly scope: Scope.Closeable;
  readonly client: PeerClient;
  inUse: number;
  connected: boolean;
  lastUsedAt: number;
  closed: ClosedConnection | null;
}

interface OfflineHold {
  readonly environmentId: EnvironmentId;
  readonly until: number;
  readonly attempts: number;
  readonly detail: string;
}

interface RelayHold {
  readonly environmentId: EnvironmentId;
  readonly until: number;
  readonly detail: string;
}

const isOfflineCloseCode = (code: number) =>
  code === RELAY_CLOSE_CODE_HOST_OFFLINE ||
  code === SECURE_CLOSE_CODE_NO_ROUTE ||
  code === RELAY_CLOSE_CODE_DAILY_LIMIT ||
  code === RELAY_CLOSE_CODE_RELAY_BUSY;

const isRpcClientError = (error: unknown): error is RpcClientError.RpcClientError =>
  typeof error === "object" &&
  error !== null &&
  (error as { readonly _tag?: unknown })._tag === "RpcClientError";

const make = Effect.gen(function* () {
  const repo = yield* ComputerLinkRepository;
  const secrets = yield* ServerSecretStore;
  const environment = yield* ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);

  const connections = new Map<string, Connection>();
  const opening = new Map<string, Promise<Connection>>();
  const connectionGenerations = new Map<string, number>();
  const connectedEpochs = new Map<string, number>();
  const forgetting = new Set<string>();
  let disposed = false;
  const bumpGeneration = (linkId: string) => {
    const next = (connectionGenerations.get(linkId) ?? 0) + 1;
    connectionGenerations.set(linkId, next);
    return next;
  };
  /**
   * Links whose far computer recently answered offline or unreachable.
   * Holding them closed between retries prevents background watches from
   * hammering the relay and SQLite every minute while the peer is off.
   */
  const offlineHolds = new Map<string, OfflineHold>();
  /**
   * Links whose relay route is temporarily rate-limited or busy. Direct LAN
   * or Tailscale routes remain usable while this hold suppresses relay dials.
   */
  const relayHolds = new Map<string, RelayHold>();
  /** Last error written to `computer_links`, so repeated offline retries skip redundant writes. */
  const lastWrittenError = new Map<string, string | null>();
  /** Each computer's last description; `askedAt` orders it against the others and labelNotes. */
  const describeCache = new Map<
    string,
    { readonly at: number; readonly askedAt: number; readonly value: PeerDescriptor }
  >();
  /** The last name each computer said it has when it called. */
  const labelNotes = new Map<string, { readonly at: number; readonly label: string }>();
  /** Orders descriptions asked for and names heard, so the newest name wins. */
  let labelClock = 0;
  const remoteLabelPubSub = yield* PubSub.unbounded<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>();
  const statusRef = yield* SubscriptionRef.make<ReadonlyMap<string, ComputerLinkLiveStatus>>(
    new Map(),
  );

  const setStatus = (
    row: Pick<ComputerLinkRow, "linkId" | "remoteEnvironmentId">,
    patch: {
      readonly connection: ComputerLinkConnection;
      readonly route?: SecureRoute | null;
    },
  ) =>
    SubscriptionRef.update(statusRef, (current) => {
      const previous = current.get(row.linkId);
      const nextRoute = patch.route !== undefined ? patch.route : (previous?.route ?? null);
      if (previous?.connection === patch.connection && previous.route === nextRoute) {
        return current;
      }
      const next = new Map(current);
      next.set(row.linkId, {
        linkId: row.linkId,
        environmentId: row.remoteEnvironmentId,
        connection: patch.connection,
        route: nextRoute,
      });
      return next;
    });

  const recordLastError = (linkId: ComputerLinkId, error: string | null) => {
    if (lastWrittenError.get(linkId) === error) return Effect.void;
    lastWrittenError.set(linkId, error);
    return repo.update({ linkId, lastError: error }).pipe(Effect.ignore);
  };

  const clearOfflineHoldsForEnvironment = (environmentId: EnvironmentId) => {
    for (const [linkId, hold] of offlineHolds) {
      if (hold.environmentId === environmentId) offlineHolds.delete(linkId);
    }
  };

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const unavailable = (environmentId: string, detail: string, revoked = false) =>
    new ComputerLinkUnavailableError({ environmentId, detail, revoked });

  /** The link this server uses for a computer, if it has a usable one. */
  const linkFor = (environmentId: EnvironmentId) =>
    repo.getByEnvironment(environmentId).pipe(
      Effect.mapError(() => unavailable(environmentId, "This computer's links couldn't be read.")),
      Effect.flatMap((row) =>
        Option.isNone(row)
          ? Effect.fail(unavailable(environmentId, "That computer isn't linked to this one."))
          : row.value.state === "revoked"
            ? Effect.fail(
                unavailable(
                  environmentId,
                  `${row.value.remoteLabel} removed this computer's link. Link them again.`,
                  true,
                ),
              )
            : row.value.state === "unlinking"
              ? Effect.fail(
                  unavailable(
                    environmentId,
                    `This computer unlinked ${row.value.remoteLabel}.`,
                    true,
                  ),
                )
              : Effect.succeed(row.value),
      ),
    );

  const readSecrets = (linkId: string) =>
    secrets.get(computerLinkSecretName(linkId)).pipe(
      Effect.map((bytes) =>
        bytes === null
          ? Option.none<ComputerLinkSecrets>()
          : decodeComputerLinkSecrets(new TextDecoder().decode(bytes)),
      ),
      Effect.orElseSucceed(() => Option.none<ComputerLinkSecrets>()),
    );

  /**
   * The other computer removed the link: no more tries until it is linked
   * again. One this computer was unlinking is then unlinked on both sides,
   * so it is forgotten.
   */
  const markRevoked = (row: ComputerLinkRow) =>
    Effect.gen(function* () {
      offlineHolds.delete(row.linkId);
      relayHolds.delete(row.linkId);
      describeCache.delete(row.remoteEnvironmentId);
      yield* repo
        .update({
          linkId: row.linkId,
          state: "revoked",
          lastError: `${row.remoteLabel} removed this computer's link.`,
          onlyFrom: ["active", "failed"],
        })
        .pipe(Effect.ignore);
      const current = yield* repo.get(row.linkId).pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(current) && current.value.state === "unlinking") {
        yield* forget(row.linkId).pipe(Effect.ignore);
        yield* Effect.logInfo("links.unlinked", { linkId: row.linkId });
        return;
      }
      yield* closeConnection(
        row.linkId,
        unavailable(
          row.remoteEnvironmentId,
          `${row.remoteLabel} removed this computer's link. Link them again.`,
          true,
        ),
      );
      if (Option.isNone(current)) return;
      yield* setStatus(row, { connection: "offline", route: null });
      yield* Effect.logInfo("links.revoked", { linkId: row.linkId });
    });

  /**
   * Whether the far end of a direct route answers "gone" (410) for this
   * device: a direct route can't carry a close code before the upgrade.
   */
  const directRoutesSayRevoked = (row: ComputerLinkRow) =>
    Effect.gen(function* () {
      const current = yield* repo
        .get(row.linkId)
        .pipe(Effect.orElseSucceed(() => Option.none<ComputerLinkRow>()));
      const routes = Option.getOrElse(current, () => row).directRoutes;
      if (routes.length === 0) return false;
      return yield* Effect.promise(async () => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2_000);
        try {
          const results = await Promise.all(
            routes.map(async (route) => {
              try {
                const url = new URL(route);
                url.protocol = url.protocol === "wss:" ? "https:" : "http:";
                const response = await fetch(url, { signal: controller.signal });
                void response.body?.cancel().catch(() => undefined);
                if (response.status === 410) {
                  controller.abort();
                  return true;
                }
              } catch {
                // Not reachable this way.
              }
              return false;
            }),
          );
          return results.some(Boolean);
        } finally {
          clearTimeout(timeout);
        }
      });
    });

  /** When each link's direct routes were last asked whether it was removed. */
  const lastProbeAt = new Map<string, number>();

  const holdOffline = (row: ComputerLinkRow, code: number, reason: string) =>
    Effect.gen(function* () {
      const isLimit = code === RELAY_CLOSE_CODE_DAILY_LIMIT || code === RELAY_CLOSE_CODE_RELAY_BUSY;
      const detail =
        reason.length > 0
          ? reason.slice(0, 300)
          : isLimit
            ? "The relay is unavailable right now."
            : `${row.remoteLabel} is offline.`;
      if (isLimit) {
        // Hold only the relay route so known or newly learned direct LAN/Tailscale
        // routes remain immediately usable with `relay: null`. If direct routes
        // also fail, SecureChannel closes with SECURE_CLOSE_CODE_NO_ROUTE and
        // installs the offline hold below.
        relayHolds.set(row.linkId, {
          environmentId: row.remoteEnvironmentId,
          until: Date.now() + LIMIT_RETRY_DELAY_MS,
          detail,
        });
      } else {
        const previous = offlineHolds.get(row.linkId);
        const attempts = (previous?.attempts ?? 0) + 1;
        const delayMs =
          OFFLINE_RETRY_DELAYS_MS[Math.min(attempts - 1, OFFLINE_RETRY_DELAYS_MS.length - 1)]!;
        offlineHolds.set(row.linkId, {
          environmentId: row.remoteEnvironmentId,
          until: Date.now() + delayMs,
          attempts,
          detail,
        });
      }
      yield* closeConnection(row.linkId, unavailable(row.remoteEnvironmentId, detail));
      yield* setStatus(row, { connection: "offline", route: null });
      yield* recordLastError(row.linkId, detail);
    });

  /**
   * The relay passes a removal on as its close code. A direct route can't
   * (it refuses before the upgrade), and when the relay is down too the
   * channel only reports the relay's failure; so any connection that ended
   * badly asks the direct routes, at most once per LINK_REVOKED_PROBE_EVERY_MS.
   */
  const onSocketClose = (row: ComputerLinkRow, code: number, reason: string) => {
    if (code === RELAY_CLOSE_CODE_ACCESS_REMOVED) {
      offlineHolds.delete(row.linkId);
      relayHolds.delete(row.linkId);
      runFork(markRevoked(row));
      return;
    }
    if (isOfflineCloseCode(code)) {
      runFork(holdOffline(row, code, reason));
    }
    if (code === 1000) return;
    const now = Date.now();
    if (now - (lastProbeAt.get(row.linkId) ?? 0) < LINK_REVOKED_PROBE_EVERY_MS) return;
    lastProbeAt.set(row.linkId, now);
    const epochAtClose = connectedEpochs.get(row.linkId) ?? 0;
    runFork(
      directRoutesSayRevoked(row).pipe(
        Effect.flatMap((revoked) => {
          if (
            !revoked ||
            disposed ||
            forgetting.has(row.linkId) ||
            (connectedEpochs.get(row.linkId) ?? 0) !== epochAtClose ||
            connections.get(row.linkId)?.connected === true
          ) {
            return Effect.void;
          }
          return markRevoked(row);
        }),
      ),
    );
  };

  const openConnection = (row: ComputerLinkRow) =>
    Effect.gen(function* () {
      if (disposed || forgetting.has(row.linkId)) {
        return yield* unavailable(
          row.remoteEnvironmentId,
          `Couldn't connect to ${row.remoteLabel}.`,
        );
      }
      const generation = bumpGeneration(row.linkId);
      const isCurrent = () =>
        !disposed &&
        !forgetting.has(row.linkId) &&
        connectionGenerations.get(row.linkId) === generation;

      const stored = yield* readSecrets(row.linkId);
      if (!isCurrent()) {
        return yield* unavailable(
          row.remoteEnvironmentId,
          `Couldn't connect to ${row.remoteLabel}.`,
        );
      }
      if (Option.isNone(stored)) {
        return yield* unavailable(
          row.remoteEnvironmentId,
          `This computer's keys for ${row.remoteLabel} are missing. Link them again.`,
        );
      }
      const linkSecrets = stored.value;
      const deviceKey: StoredKeyPair = linkSecrets.deviceKey;
      let latestRow = row;
      const resolveTarget = async () => {
        // The latest routes the other computer reported.
        const current = await Effect.runPromiseWith(context)(
          repo.get(row.linkId).pipe(Effect.orElseSucceed(() => Option.none())),
        );
        const latest = Option.getOrElse(current, () => row);
        latestRow = latest;
        const relayHold = relayHolds.get(row.linkId);
        const relayHeld = relayHold !== undefined && relayHold.until > Date.now();
        if (relayHold !== undefined && !relayHeld) {
          relayHolds.delete(row.linkId);
        }
        return {
          hostId: latest.hostId,
          deviceId: latest.deviceId,
          hostPublicKey: latest.hostPublicKey,
          deviceKey,
          directRoutes: latest.directRoutes,
          relay: relayHeld
            ? null
            : {
                url: relayDeviceSocketUrl({
                  relayOrigin: latest.relayOrigin,
                  hostId: latest.hostId,
                  deviceId: latest.deviceId,
                }),
                protocols: [
                  RELAY_WEBSOCKET_PROTOCOL,
                  `${RELAY_TOKEN_PROTOCOL_PREFIX}${linkSecrets.deviceSecret}`,
                ],
              },
        };
      };
      const scope = yield* Scope.make();
      let scopeOwnedByConnection = false;
      let socketConnected = false;
      let reconnectAttempt = 0;
      const retryPolicy = Schedule.addDelay(Schedule.forever, () =>
        Effect.sync(() => {
          const baseDelayMs = Math.min(60_000, 1_000 * 2 ** reconnectAttempt);
          reconnectAttempt += 1;
          const jitteredDelayMs = Math.max(
            250,
            Math.round(baseDelayMs * (0.85 + Math.random() * 0.15)),
          );
          return Duration.millis(jitteredDelayMs);
        }),
      );
      return yield* Effect.gen(function* () {
        const socketLayer = Layer.effect(
          Socket.Socket,
          Socket.fromWebSocket(
            Effect.acquireRelease(
              Effect.sync(() => {
                if (isCurrent()) runFork(setStatus(row, { connection: "connecting" }));
                const socket = new PeerSocket(`peer://${row.remoteEnvironmentId}`, {
                  resolveTarget,
                  onOpen: (route) => {
                    if (!isCurrent()) return;
                    socketConnected = true;
                    connectedEpochs.set(row.linkId, (connectedEpochs.get(row.linkId) ?? 0) + 1);
                    reconnectAttempt = 0;
                    offlineHolds.delete(row.linkId);
                    if (route === "relay") relayHolds.delete(row.linkId);
                    lastWrittenError.set(row.linkId, null);
                    const live = connections.get(row.linkId);
                    if (live !== undefined) {
                      live.connected = true;
                      live.lastUsedAt = Date.now();
                    }
                    runFork(
                      Effect.gen(function* () {
                        if (!isCurrent()) return;
                        yield* setStatus(row, { connection: "connected", route });
                        yield* repo
                          .update({
                            linkId: row.linkId,
                            lastConnectedAt: yield* nowIso,
                            lastError: null,
                          })
                          .pipe(Effect.ignore);
                        // A failed link works again; one being unlinked here,
                        // or removed there, never comes back by connecting.
                        yield* repo
                          .update({ linkId: row.linkId, state: "active", onlyFrom: ["failed"] })
                          .pipe(Effect.ignore);
                      }),
                    );
                  },
                  onClose: (code, reason) => {
                    if (!isCurrent()) return;
                    socketConnected = false;
                    const live = connections.get(row.linkId);
                    if (live !== undefined) live.connected = false;
                    onSocketClose(latestRow, code, reason);
                    if (
                      (code === 1000 && live === undefined) ||
                      code === RELAY_CLOSE_CODE_ACCESS_REMOVED ||
                      isOfflineCloseCode(code)
                    ) {
                      return;
                    }
                    runFork(
                      Effect.gen(function* () {
                        if (!isCurrent()) return;
                        yield* setStatus(row, { connection: "reconnecting", route: null });
                        if (reason.length > 0) {
                          yield* recordLastError(row.linkId, reason.slice(0, 300));
                        }
                      }),
                    );
                  },
                });
                return socket as unknown as globalThis.WebSocket;
              }),
              (socket) => Effect.sync(() => socket.close(1000)),
            ),
            { openTimeout: Duration.millis(SECURE_OPEN_TIMEOUT_MS) },
          ),
        );
        const protocolLayer = Layer.effect(
          RpcClient.Protocol,
          RpcClient.makeProtocolSocket({
            pingInterval: Duration.seconds(10),
            pingTimeout: Duration.seconds(25),
            retryPolicy,
          }),
        ).pipe(Layer.provide(Layer.mergeAll(socketLayer, RpcSerialization.layerJson)));
        const built = yield* Layer.buildWithScope(protocolLayer, scope);
        const client: PeerClient = yield* RpcClient.make(PeerRpcGroup).pipe(
          Effect.provide(built),
          Scope.provide(scope),
        );
        if (!isCurrent()) {
          return yield* unavailable(
            row.remoteEnvironmentId,
            `Couldn't connect to ${row.remoteLabel}.`,
          );
        }
        const connection: Connection = {
          linkId: row.linkId,
          environmentId: row.remoteEnvironmentId,
          scope,
          client,
          inUse: 0,
          connected: socketConnected,
          lastUsedAt: Date.now(),
          closed: null,
        };
        scopeOwnedByConnection = true;
        connections.set(row.linkId, connection);
        return connection;
      }).pipe(
        Effect.onExit((exit) =>
          scopeOwnedByConnection && Exit.isSuccess(exit)
            ? Effect.void
            : Scope.close(scope, Exit.void),
        ),
      );
    });

  /**
   * Closing a connection's scope makes `RpcClient` end in-flight calls and
   * streams with `Cause.interrupt(closer.id)` (or `Effect.interrupt` on the
   * caller's own fiber if a call enters after `isShutdown`). Translate only
   * those interrupts so caller timeouts, cancellations, and shutdown still
   * interrupt normally.
   */
  const closedConnectionError = (
    connection: Connection,
    cause: Cause.Cause<unknown>,
    selfFiberId: number,
  ): ComputerLinkUnavailableError | null => {
    const closed = connection.closed;
    if (closed === null || cause.reasons.length === 0) {
      return null;
    }
    for (const reason of cause.reasons) {
      if (
        !Cause.isInterruptReason(reason) ||
        reason.fiberId === undefined ||
        (reason.fiberId !== closed.closerFiberId && reason.fiberId !== selfFiberId)
      ) {
        return null;
      }
    }
    return closed.error;
  };

  const closeConnection = (linkId: string, closedError?: ComputerLinkUnavailableError | null) =>
    Effect.withFiber((closer) =>
      Effect.gen(function* () {
        bumpGeneration(linkId);
        opening.delete(linkId);
        const connection = connections.get(linkId);
        if (connection === undefined) return;
        connections.delete(linkId);
        if (closedError !== null) {
          connection.closed = {
            error:
              closedError ??
              unavailable(
                connection.environmentId,
                "The other computer can't be reached right now.",
              ),
            closerFiberId: closer.id,
          };
        }
        yield* Scope.close(connection.scope, Exit.void);
      }),
    );

  /** The link's open connection, or a new one. */
  const connectionForRow = (row: ComputerLinkRow, options?: { readonly bypassHold?: boolean }) =>
    Effect.gen(function* () {
      if (disposed || forgetting.has(row.linkId)) {
        return yield* unavailable(
          row.remoteEnvironmentId,
          `Couldn't connect to ${row.remoteLabel}.`,
        );
      }
      const existing = connections.get(row.linkId);
      if (existing !== undefined) {
        if (options?.bypassHold === true) {
          offlineHolds.delete(row.linkId);
          relayHolds.delete(row.linkId);
          if (!existing.connected && existing.inUse === 0) {
            yield* closeConnection(row.linkId);
          } else {
            return existing;
          }
        } else {
          return existing;
        }
      }
      const hold = offlineHolds.get(row.linkId);
      const relayHold = relayHolds.get(row.linkId);
      if (options?.bypassHold === true) {
        offlineHolds.delete(row.linkId);
        relayHolds.delete(row.linkId);
      } else {
        const now = Date.now();
        if (hold !== undefined && hold.until > now) {
          return yield* unavailable(row.remoteEnvironmentId, hold.detail);
        }
        if (relayHold !== undefined) {
          if (relayHold.until <= now) {
            relayHolds.delete(row.linkId);
          } else if (row.directRoutes.length === 0) {
            return yield* unavailable(row.remoteEnvironmentId, relayHold.detail);
          }
        }
      }
      // One connection per link, even when two callers race to open it.
      let pending = opening.get(row.linkId);
      if (pending === undefined) {
        const started = Effect.runPromiseWith(context)(openConnection(row));
        const tracked = started.finally(() => {
          if (opening.get(row.linkId) === tracked) {
            opening.delete(row.linkId);
          }
        });
        opening.set(row.linkId, tracked);
        pending = tracked;
      }
      const opened = pending;
      return yield* Effect.tryPromise({
        try: () => opened,
        catch: (cause) =>
          cause instanceof ComputerLinkUnavailableError
            ? cause
            : unavailable(row.remoteEnvironmentId, `Couldn't connect to ${row.remoteLabel}.`),
      });
    });

  const connectionFor = (
    environmentId: EnvironmentId,
    options?: { readonly bypassHold?: boolean },
  ) => Effect.flatMap(linkFor(environmentId), (row) => connectionForRow(row, options));

  const toUnavailable =
    (environmentId: string, connection?: Connection) =>
    <E>(error: E): Exclude<E, RpcClientError.RpcClientError> | ComputerLinkUnavailableError =>
      isRpcClientError(error)
        ? (connection?.closed?.error ??
          unavailable(environmentId, "The other computer can't be reached right now."))
        : (error as Exclude<E, RpcClientError.RpcClientError>);

  /** One call over a connection, which stays open while it runs. */
  const callOn = <A>(
    connection: Connection,
    use: (client: PeerClient) => Effect.Effect<A, PeerRpcError | RpcClientError.RpcClientError>,
    timeoutMs: number,
  ): Effect.Effect<A, PeerRpcError | ComputerLinkUnavailableError> =>
    Effect.suspend(() => {
      if (connection.closed !== null) {
        return Effect.fail(connection.closed.error);
      }
      connection.inUse += 1;
      if (connection.connected) connection.lastUsedAt = Date.now();
      return Effect.withFiber((self) =>
        use(connection.client).pipe(
          Effect.catchCause((cause) => {
            const closedError = closedConnectionError(connection, cause, self.id);
            return Effect.failCause<
              PeerRpcError | RpcClientError.RpcClientError | ComputerLinkUnavailableError
            >(closedError !== null ? Cause.fail(closedError) : cause);
          }),
        ),
      ).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(timeoutMs),
          orElse: () =>
            Effect.fail(
              unavailable(connection.environmentId, "The other computer didn't answer in time."),
            ),
        }),
        Effect.mapError(toUnavailable(connection.environmentId, connection)),
        Effect.ensuring(
          Effect.sync(() => {
            connection.inUse -= 1;
            if (connection.connected) connection.lastUsedAt = Date.now();
          }),
        ),
      );
    });

  const withPeer = <A>(
    environmentId: EnvironmentId,
    use: (client: PeerClient) => Effect.Effect<A, PeerRpcError | RpcClientError.RpcClientError>,
    options?: { readonly timeout?: Duration.Duration; readonly bypassHold?: boolean },
  ): Effect.Effect<A, PeerRpcError | ComputerLinkUnavailableError> =>
    Effect.flatMap(
      connectionFor(environmentId, options?.bypassHold === true ? { bypassHold: true } : undefined),
      (connection) =>
        callOn(
          connection,
          use,
          options?.timeout === undefined ? REQUEST_TIMEOUT_MS : Duration.toMillis(options.timeout),
        ),
    );

  const peerStream = <A>(
    environmentId: EnvironmentId,
    use: (client: PeerClient) => Stream.Stream<A, PeerRpcError | RpcClientError.RpcClientError>,
  ): Stream.Stream<A, PeerRpcError | ComputerLinkUnavailableError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const connection = yield* connectionFor(environmentId);
        if (connection.closed !== null) {
          return yield* connection.closed.error;
        }
        connection.inUse += 1;
        if (connection.connected) connection.lastUsedAt = Date.now();
        return use(connection.client).pipe(
          Stream.catchCause((cause) =>
            Stream.unwrap(
              Effect.withFiber((self) => {
                const closedError = closedConnectionError(connection, cause, self.id);
                return Effect.succeed(
                  Stream.failCause<
                    PeerRpcError | RpcClientError.RpcClientError | ComputerLinkUnavailableError
                  >(closedError !== null ? Cause.fail(closedError) : cause),
                );
              }),
            ),
          ),
          Stream.mapError(toUnavailable(environmentId, connection)),
          Stream.ensuring(
            Effect.sync(() => {
              connection.inUse -= 1;
              if (connection.connected) connection.lastUsedAt = Date.now();
            }),
          ),
        );
      }),
    );

  const describe: ComputerLinkClientShape["describe"] = (environmentId, options) =>
    Effect.gen(function* () {
      const row = yield* linkFor(environmentId);
      const cached = describeCache.get(environmentId);
      if (options?.fresh !== true && cached && Date.now() - cached.at < LINK_DESCRIBE_TTL_MS) {
        return cached.value;
      }
      labelClock += 1;
      const askedAt = labelClock;
      const answered = yield* withPeer(
        environmentId,
        (client) =>
          client["peer.describe"]({
            caller: { environmentId: descriptor.environmentId, label: environment.currentLabel() },
          }),
        options?.fresh === true ? { bypassHold: true } : undefined,
      );
      // A description asked for later already landed: this one may be older.
      const newer = describeCache.get(environmentId);
      if (newer !== undefined && newer.askedAt > askedAt) return newer.value;
      // It said its new name while this answer was on its way: the answer
      // may predate the rename, so the name it said wins.
      const noted = labelNotes.get(environmentId);
      const value =
        noted !== undefined && noted.at > askedAt ? { ...answered, label: noted.label } : answered;
      describeCache.set(environmentId, { at: Date.now(), askedAt, value });
      // What the other computer says about itself is kept for next time,
      // including an empty directRoutes list so removed LAN/Tailscale routes clear.
      yield* repo
        .update({
          linkId: row.linkId,
          remoteLabel: value.label,
          remotePlatform: value.platform,
          directRoutes: value.directRoutes,
        })
        .pipe(Effect.ignore);
      if (value.label !== row.remoteLabel) {
        yield* PubSub.publish(remoteLabelPubSub, { environmentId, label: value.label });
      }
      return value;
    });

  const cachedDescribe: ComputerLinkClientShape["cachedDescribe"] = (environmentId) =>
    describeCache.get(environmentId)?.value ?? null;

  const noteRemoteLabel: ComputerLinkClientShape["noteRemoteLabel"] = (environmentId, label) => {
    // That computer just contacted us, so any offline backoff for it no longer holds.
    clearOfflineHoldsForEnvironment(environmentId);
    labelClock += 1;
    labelNotes.set(environmentId, { at: labelClock, label });
    const cached = describeCache.get(environmentId);
    if (cached !== undefined && cached.value.label !== label) {
      describeCache.set(environmentId, { ...cached, value: { ...cached.value, label } });
    }
  };

  const describeOver: ComputerLinkClientShape["describeOver"] = (linkId) =>
    Effect.gen(function* () {
      const found = yield* repo.get(linkId).pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(found) || found.value.state === "revoked") {
        return yield* unavailable(
          Option.match(found, { onNone: () => "", onSome: (row) => row.remoteEnvironmentId }),
          "That link is already gone.",
          true,
        );
      }
      const row = found.value;
      if (row.state === "unlinking") {
        return yield* unavailable(
          row.remoteEnvironmentId,
          `This computer unlinked ${row.remoteLabel}.`,
        );
      }
      const connection = yield* connectionForRow(row, { bypassHold: true });
      return yield* callOn(
        connection,
        (peer) =>
          peer["peer.describe"]({
            caller: { environmentId: descriptor.environmentId, label: environment.currentLabel() },
          }),
        REQUEST_TIMEOUT_MS,
      );
    });

  const disconnect: ComputerLinkClientShape["disconnect"] = (linkId) =>
    Effect.gen(function* () {
      offlineHolds.delete(linkId);
      relayHolds.delete(linkId);
      lastWrittenError.delete(linkId);
      const knownEnvironmentId = connections.get(linkId)?.environmentId;
      yield* closeConnection(linkId);
      if (knownEnvironmentId !== undefined) {
        describeCache.delete(knownEnvironmentId);
      } else {
        const row = yield* repo
          .get(linkId)
          .pipe(Effect.orElseSucceed(() => Option.none<ComputerLinkRow>()));
        if (Option.isSome(row)) {
          describeCache.delete(row.value.remoteEnvironmentId);
        }
      }
      yield* SubscriptionRef.update(statusRef, (current) => {
        if (!current.has(linkId)) return current;
        const next = new Map(current);
        next.delete(linkId);
        return next;
      });
    });

  const forget: ComputerLinkClientShape["forget"] = (linkId) =>
    Effect.gen(function* () {
      forgetting.add(linkId);
      yield* disconnect(linkId);
      yield* repo.remove(linkId);
      yield* secrets.remove(computerLinkSecretName(linkId)).pipe(Effect.ignore);
      yield* disconnect(linkId);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          forgetting.delete(linkId);
        }),
      ),
    );

  const unlinkPeer: ComputerLinkClientShape["unlinkPeer"] = (linkId, input, options) =>
    Effect.gen(function* () {
      const found = yield* repo.get(linkId).pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(found) || found.value.state === "revoked") {
        return yield* unavailable(
          Option.match(found, { onNone: () => "", onSome: (row) => row.remoteEnvironmentId }),
          "That link is already gone.",
          true,
        );
      }
      const row = found.value;
      const attempt = yield* connectionForRow(row, {
        bypassHold: options?.bypassHold ?? true,
      }).pipe(
        Effect.flatMap((connection) =>
          callOn(connection, (peer) => peer["peer.unlink"](input), LINK_UNLINK_WAIT_MS),
        ),
        Effect.exit,
        Effect.ensuring(closeConnection(row.linkId)),
      );
      if (Exit.isSuccess(attempt)) return;
      if (Cause.hasInterruptsOnly(attempt.cause)) {
        return yield* Effect.failCause(attempt.cause);
      }
      // The other computer may have refused the link meanwhile (its relay
      // close code, or its direct routes answering "gone"): it's gone there.
      const now = yield* repo.get(linkId).pipe(Effect.orElseSucceed(() => found));
      if (Option.isNone(now) || now.value.state === "revoked") {
        return yield* unavailable(
          row.remoteEnvironmentId,
          `${row.remoteLabel} already removed this computer's link.`,
          true,
        );
      }
      const failure = Cause.findErrorOption(attempt.cause);
      if (Option.isSome(failure)) return yield* failure.value;
      // Cut off: its connection closed under it.
      return yield* unavailable(
        row.remoteEnvironmentId,
        `Couldn't reach ${row.remoteLabel} to unlink it.`,
      );
    });

  // Idle connections close; one in use (a call, a watch) never does.
  yield* Effect.gen(function* () {
    const now = Date.now();
    for (const connection of connections.values()) {
      if (connection.inUse <= 0 && now - connection.lastUsedAt > LINK_IDLE_CLOSE_MS) {
        yield* closeConnection(connection.linkId);
        const row = yield* repo
          .get(connection.linkId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(row) && isUsableLink(row.value)) {
          yield* setStatus(row.value, { connection: "idle", route: null });
        }
      }
    }
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("links.idle-sweep.failed", { cause })),
    Effect.repeat(Schedule.spaced(Duration.millis(IDLE_SWEEP_MS))),
    Effect.forkScoped,
  );

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      disposed = true;
      for (const linkId of opening.keys()) {
        bumpGeneration(linkId);
      }
      opening.clear();
      yield* Effect.forEach([...connections.keys()], (linkId) => closeConnection(linkId, null), {
        discard: true,
      });
    }),
  );

  return ComputerLinkClient.of({
    withPeer,
    peerStream,
    describe,
    cachedDescribe,
    noteRemoteLabel,
    remoteLabelChanges: Stream.fromPubSub(remoteLabelPubSub),
    describeOver,
    statuses: SubscriptionRef.changes(statusRef),
    currentStatuses: SubscriptionRef.get(statusRef),
    disconnect,
    unlinkPeer,
    forget,
  });
});

export const ComputerLinkClientLive = Layer.effect(ComputerLinkClient, make);
