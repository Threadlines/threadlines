// @effect-diagnostics globalDate:off cryptoRandomUUID:off globalConsole:off
import { DurableObject } from "cloudflare:workers";
import type {
  RelayControlEvent,
  RelayDeviceAlertOutcome,
  RelayDeviceStatusResult,
  RelayHookMintResult,
  RelayHookStatusResult,
  RelayJoinResult,
  RelayPipeId,
  RelayDeviceId,
  RelayUsageToday,
  RelayWatchEvent,
} from "@threadlines/contracts/relay";
import {
  RELAY_CLOSE_CODE_ACCESS_REMOVED,
  RELAY_CLOSE_CODE_DAILY_LIMIT,
  RELAY_CLOSE_CODE_HOST_OFFLINE,
  RELAY_ONLINE_WATCH,
  RELAY_CLOSE_CODE_PEER_UNAVAILABLE,
  RELAY_CLOSE_CODE_RELAY_BUSY,
  RELAY_CLOSE_CODE_REPLACED,
  RELAY_ERROR_BAD_HOST_SECRET,
  RELAY_ERROR_HOOKS_OFF,
  RELAY_ERROR_STALE_REVISION,
  RELAY_ERROR_UNKNOWN_HOST,
  RELAY_HEARTBEAT_PING_FRAME,
  RELAY_HEARTBEAT_PONG_FRAME,
  RELAY_RAW_CONTROL_PREFIX,
} from "@threadlines/contracts/relay";
import {
  ASSISTANT_SIGN_IN_TTL_MS,
  type RelayAssistantCodeResult,
  type RelayAssistantDecisionFrame,
  type RelayAssistantInfo,
  type RelayAssistantRelayFrame,
  type RelayAssistantRouteTagResult,
  type RelayAssistantSignIn,
} from "@threadlines/contracts/relayAssistants";
import {
  assistantRouteTag,
  generateAssistantSignInCode,
  parseAssistantCredential,
  verifyAssistantRouteTag,
} from "@threadlines/shared/assistantCredentials";
import { hookDeliveryAad, sealHookDelivery } from "@threadlines/shared/relayHookSeal";
import { decodePublicKey } from "@threadlines/shared/relaySecure";

import { randomDigits, sha256Base64Url } from "../crypto.ts";
import { log, loggedPath } from "../log.ts";
import { createJsonResponse, parseBearerToken, parseRelayTokenProtocol } from "../protocol.ts";
import { RELAY_WEBSOCKET_PROTOCOL } from "../protocol.ts";
import {
  type AssistantAnswer,
  doorOff,
  invalidGrant,
  mcpUnauthorized,
} from "./assistants/answers.ts";
import { assistantCodeShardName } from "./assistants/codes.ts";
import { ASSISTANTS_OFF_CODE, assistantsConfig, assistantsInfo } from "./assistants/config.ts";
import {
  AssistantDoor,
  type AssistantDoorRequest,
  currentAssistantSocket,
  parseHostFrame,
} from "./assistants/door.ts";
import { AssistantPresence } from "./assistants/presence.ts";
import {
  AssistantHostCore,
  parseRevokeRequest,
  parseRouteTagRequest,
} from "./assistants/hostAssistants.ts";
import { signInShardName } from "./assistants/signIns.ts";
import { codeShardName } from "./codeShardCore.ts";
import { hostLimitsFromEnv, isPushEnabled, publicRelayOrigin, type RelayV2Env } from "./env.ts";
import {
  type HookDeliveryInput,
  type HookDeliveryOutcome,
  hookMac,
  hookPayload,
  hookUrl,
  isHookId,
  newHookId,
  parseKeptHeaders,
} from "./hooks.ts";
import {
  AWAKE_WINDOW_MS,
  HostCore,
  HostCoreError,
  HostCoreErrorWithEffects,
  type HookAdmission,
  type HostEffect,
  type JoinInput,
  type PendingUsage,
  utcDay,
} from "./hostCore.ts";
import { RELAY_LEDGER_NAME } from "./RelayLedger.ts";
import { base64UrlField, hostErrorStatus, joinErrorStatus, parseJoinBody } from "./http.ts";
import {
  checkPushEndpoint,
  classifyPushResponse,
  loadVapidKeyring,
  makeVapidAuthorizer,
  MAX_PUSH_REQUEST_BYTES,
  parseDeviceAlertBody,
  parseDevicePushBody,
  parseDevicePushRemoveBody,
  pushRequestInit,
  readCappedJson,
} from "./webPush.ts";

/** A host that has not sent a lease frame for this long counts as offline (it leases every 60 s). */
const HOST_LEASE_MS = 150_000;
/** Grace window after an abnormal control-socket drop before tearing down active pipes. */
const CONTROL_DROP_GRACE_MS = 5_000;
const MAX_CONTROL_RETURN_WAITERS = 32;
/** Pending usage held on sockets is committed to storage at most this often. */
const USAGE_COMMIT_INTERVAL_MS = 60_000;
/** How long a device's connect waits for the host to attach its end of the pipe. */
const PIPE_ATTACH_TIMEOUT_MS = 10_000;
/** Waits before each try at handing a sign-in decision to its shard. */
const DECISION_RETRY_DELAYS_MS = [0, 500, 2_000, 5_000] as const;
const LEDGER_BUSY_CACHE_MS = 60_000;
const MAX_BUFFERED_PIPE_FRAMES = 200;
const CODE_CLAIM_ATTEMPTS = 8;
/** Whole deliveries replayed on one (re)connect, in sealed bytes; the rest are announced and fetched. */
const HOOK_REPLAY_INLINE_BYTES = 4 * 1024 * 1024;
/** In-memory mirror of RELAY_MESSAGE_RATE_LIMITER so data-pipe forwarding never awaits. */
const MESSAGE_RATE_WINDOW_MS = 60_000;
const MESSAGE_RATE_LIMIT_PER_MINUTE = 3_000;
/** Per-device connect cap so a flapping device cannot flood the host control socket. */
const DEVICE_CONNECT_RATE_WINDOW_MS = 60_000;
const DEVICE_CONNECT_LIMIT_PER_MINUTE = 20;
const MAX_JSON_BODY_BYTES = 256 * 1024;

type SocketRole = "control" | "device" | "host-pipe" | "watch" | "assistant";

interface SocketAttachment {
  readonly role: SocketRole;
  readonly connectedAt: number;
  readonly deviceId?: string;
  readonly pipeId?: string;
  readonly requestId?: string;
  /** Assistant sockets only: which socket a forwarded request went out on. */
  readonly socketId?: string;
  /**
   * Assistant sockets only: one more than any assistant socket the host still
   * listed when this one connected, so the newest is known even when two share
   * a millisecond (currentAssistantSocket).
   */
  readonly generation?: number;
  /** Assistant sockets only: requests forwarded and not yet committed to today's allowance. */
  readonly pendingRequests?: number;
  /** Control sockets only: last lease frame, kept on the socket so it survives hibernation. */
  readonly leaseAt?: number;
  /**
   * Usage tallies not yet committed. Memory is lost whenever the object
   * hibernates, so they ride on socket attachments, which survive it:
   * forwarded frames on each device socket, awake windows on the control
   * socket.
   */
  readonly pendingMessages?: number;
  readonly pendingAwakeSeconds?: number;
  readonly lastAwakeWindow?: number;
  readonly lastCommitAt?: number;
  /**
   * Control sockets only: the ledger's last relay-wide answer and when it was
   * asked, so a woken object doesn't forward on a forgotten "not busy".
   */
  readonly ledgerBusy?: boolean;
  readonly ledgerCheckedAt?: number;
}

type PipeOutcome = "attached" | "not-yet" | "revoked" | "timeout" | "replaced" | "host-offline";

interface PipeReservation {
  readonly deviceId: string;
  readonly pipeId: string;
  readonly settle: (outcome: PipeOutcome) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export type RelayHostJoinOutcome =
  | { readonly ok: true; readonly result: RelayJoinResult }
  | { readonly ok: false; readonly code: string; readonly message: string };

/**
 * One relay host (one Threadlines server). Holds the host's control socket,
 * per-device data pipes, joiner watch sockets, and the {@link HostCore} state.
 *
 * Every device's data socket is paired with its own host pipe socket (same
 * `pipe:<id>` tag), so devices never see each other's frames. RPC heartbeats
 * are answered at the edge by the auto-response, so idle connections never
 * wake this object; host liveness comes from the control socket's lease.
 *
 * The assistants door (docs/design/assistants.md) adds one more socket, the
 * host's `assistant` socket: assistants' `/mcp` and `/token` requests go out
 * on it as JSON frames and come back as answers (assistants/door.ts), and
 * sign-ins whose page typed this host's code wait here for its decision.
 */
export class RelayHost extends DurableObject<RelayV2Env> {
  private readonly core: HostCore;
  private assistantsCache: AssistantHostCore | null = null;
  private doorCache: AssistantDoor | null = null;
  /** Holds a request a moment while the computer's sockets come back (presence.ts). */
  private readonly presence = new AssistantPresence();
  /** Sign-ins whose decision is being passed to their shard right now. */
  private readonly decidingSignIns = new Set<string>();
  private readonly reservations = new Map<string, PipeReservation>();
  private readonly earlyPipeFrames = new Map<string, Array<string | ArrayBuffer>>();
  private readonly messageRateWindows = new Map<string, { window: number; count: number }>();
  private readonly deviceConnectWindows = new Map<string, { window: number; count: number }>();
  private controlGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private controlGraceUntil = 0;
  private readonly controlWaiters = new Map<
    string,
    (control: WebSocket | "replaced" | "revoked" | null) => void
  >();
  private ledgerBusy = false;
  private ledgerCheckedAt = 0;
  private ledgerRefreshing = false;
  /**
   * Running sum of uncommitted socket tallies while this object is awake
   * (hydrated lazily from socket attachments after hibernation). Avoids
   * scanning and deserializing every socket attachment on every forwarded frame.
   */
  private cachedPendingMessages: number | null = null;
  private cachedPendingAwakeSeconds: number | null = null;
  /** Alerts this object is sending right now; more than a few waits for the next try. */
  private alertsInFlight = 0;
  /** `endpoint\nalertKey` of each alert being sent now: a second copy waits for the first. */
  private readonly alertKeysInFlight = new Set<string>();
  private readonly authorizeVapid = makeVapidAuthorizer();

  constructor(ctx: DurableObjectState, env: RelayV2Env) {
    super(ctx, env);
    this.core = new HostCore(ctx.storage.sql, hostLimitsFromEnv(env));
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(RELAY_HEARTBEAT_PING_FRAME, RELAY_HEARTBEAT_PONG_FRAME),
    );
  }

  private get assistants(): AssistantHostCore {
    if (this.assistantsCache === null) {
      this.assistantsCache = new AssistantHostCore(this.ctx.storage.sql);
    }
    return this.assistantsCache;
  }

  private get door(): AssistantDoor {
    if (this.doorCache === null) {
      this.doorCache = new AssistantDoor(this.assistants);
    }
    return this.doorCache;
  }

  // ----- RPC from the worker ---------------------------------------------------

  async initialize(input: {
    readonly hostId: string;
    readonly secretHash: string;
    readonly label: string;
    readonly environmentId: string;
  }): Promise<void> {
    this.core.initialize({ ...input, now: Date.now() });
  }

  async join(input: Omit<JoinInput, "now" | "fresh">): Promise<RelayHostJoinOutcome> {
    const now = Date.now();
    try {
      const outcome = this.core.join({
        ...input,
        now,
        fresh: {
          requestId: crypto.randomUUID(),
          deviceId: crypto.randomUUID(),
        },
      });
      await this.applyEffects(outcome.effects);
      await this.scheduleDeadlines();
      return { ok: true, result: outcome.result };
    } catch (error) {
      if (error instanceof HostCoreErrorWithEffects) {
        await this.applyEffects(error.effects);
      }
      if (error instanceof HostCoreError) {
        return { ok: false, code: error.code, message: error.message };
      }
      throw error;
    }
  }

  /**
   * An assistant's `POST /mcp` or `POST /token`, from the edge, which already
   * parsed its credential and checked the route tag (assistants/route.ts).
   * The computer authenticates the credential; this object only routes,
   * refuses removed connections, and answers for an offline computer.
   */
  async assistantRequest(
    input: AssistantDoorRequest & { readonly hostId: string },
  ): Promise<AssistantAnswer> {
    const config = await assistantsConfig(this.env);
    if (!config.enabled) return doorOff();
    const host = this.core.host();
    if (!host || host.host_id !== input.hostId) {
      // Not (or no longer) registered here: the credential can't work again.
      return input.route === "mcp" ? mcpUnauthorized(config.origin, true) : invalidGrant();
    }
    let now = Date.now();
    let live = this.liveAssistantSocket(now);
    if (
      !live &&
      !this.assistants.isRevoked(input.connectionId) &&
      this.presence.mayComeBack(now, this.hasLeasedControlSocket(now))
    ) {
      // A reconnect in progress: wait a moment rather than say it's offline.
      live = await this.presence.wait(() => this.liveAssistantSocket(Date.now()));
      now = Date.now();
    }
    const answer = await this.door.request(input, {
      now,
      origin: config.origin,
      resource: config.resource,
      dailyRequests: config.dailyRequests,
      socket: live
        ? { socketId: live.socketId, send: (text: string) => live.socket.send(text) }
        : null,
      relayBusy: this.knownRelayBusy(now),
      uncommittedRequests: live ? (readAttachment(live.socket)?.pendingRequests ?? 0) : 0,
      onForwarded: () => {
        if (live) this.tallyAssistantRequest(live.socket);
      },
    });
    if (live) this.commitAssistantUsage(live.socket, Date.now(), false);
    return answer;
  }

  /**
   * From a sign-in shard: a page typed this host's code, or the reviewers'
   * code when this is the demo computer (`code` null, the sign-in marked
   * `review`). The sign-in waits here for the computer's decision; it goes out
   * on the assistant socket now if there is one, and again after every
   * reconnect until it ends.
   */
  async beginAssistantSignIn(input: {
    readonly hostId: string;
    readonly signIn: RelayAssistantSignIn;
    readonly code: string | null;
  }): Promise<void> {
    const host = this.core.host();
    if (!host || host.host_id !== input.hostId) {
      throw new Error("This computer isn't registered with the relay.");
    }
    if (input.code === null) {
      // Checked here too: only the computer the relay names takes a review sign-in.
      const config = await assistantsConfig(this.env);
      if (
        input.signIn.review !== true ||
        !config.enabled ||
        config.review?.hostId !== input.hostId
      ) {
        throw new Error("This computer doesn't take review sign-ins.");
      }
    } else if (input.signIn.review === true) {
      throw new Error("A sign-in with a computer's code can't be a review sign-in.");
    } else if (!this.assistants.claimCode(input.code, Date.now())) {
      // The code must still be this host's live one: a cancelled or replaced
      // code whose shard didn't hear yet starts nothing.
      throw new Error("That code was cancelled or replaced.");
    }
    this.assistants.addSignIn(input.signIn);
    for (const socket of this.ctx.getWebSockets("assistant")) {
      this.sendAssistant(socket, { type: "signin", signIn: input.signIn });
    }
    await this.scheduleDeadlines();
  }

  // ----- HTTP and WebSocket routes ----------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean); // v2 hosts {h} ...
    const rest = parts.slice(3);
    const method = request.method;
    try {
      if (!this.core.host()) {
        return json(
          {
            error: "This computer is not registered with the relay.",
            code: RELAY_ERROR_UNKNOWN_HOST,
          },
          404,
        );
      }
      const [section, id, action] = rest;
      if (section === "control" && rest.length === 1) {
        return await this.handleControl(request);
      }
      if (section === "hooks" && rest.length === 1) {
        if (method === "POST") return await this.handleMintHook(request);
        if (method === "PUT") return await this.handleSetHooks(request);
        if (method === "GET") return await this.handleHookStatus(request);
      }
      if (section === "hooks" && id === "deliveries" && action && rest.length === 3) {
        if (method === "GET") return await this.handleGetHookDelivery(request, action);
      }
      if (section === "invites" && method === "POST" && rest.length === 1) {
        return await this.handleCreateInvite(request);
      }
      if (section === "invites" && id && method === "DELETE" && rest.length === 2) {
        return await this.handleCancelInvite(request, id);
      }
      // Action routes match exactly, so nothing slips past the join limiter
      // (which counts these same segments) with an extra or empty segment.
      const isAction = rest.length === 3;
      if (section === "invites" && id && action === "claim" && method === "POST" && isAction) {
        return await this.handleClaim(request, id);
      }
      if (section === "requests" && id && (rest.length === 2 || isAction)) {
        if (rest.length === 2 && method === "GET")
          return await this.handleRequestStatus(request, id);
        if (action === "watch") return await this.handleWatch(request, id);
        if (action === "cancel" && method === "POST")
          return await this.handleCancelRequest(request, id);
        if (action === "host-nonce" && method === "POST")
          return await this.handleHostNonce(request, id);
        if (action === "reveal" && method === "POST") return await this.handleReveal(request, id);
        if ((action === "approve" || action === "deny") && method === "POST") {
          return await this.handleDecision(request, id, action);
        }
      }
      if (section === "devices" && id && isAction) {
        if (action === "connect") return await this.handleDeviceConnect(request, id);
        if (action === "watch-online") return await this.handleOnlineWatch(request, id);
        if (action === "status" && method === "GET")
          return await this.handleDeviceStatus(request, id);
        if (action === "revoke" && method === "POST") return await this.handleRevoke(request, id);
        if (action === "push" && (method === "PUT" || method === "DELETE")) {
          return await this.handleDevicePush(request, id);
        }
        if (action === "alert" && method === "POST") return await this.handleAlert(request, id);
      }
      if (section === "pipes" && id && rest.length === 2) {
        return await this.handlePipe(request, id);
      }
      if (section === "assistants" && rest.length <= 2) {
        return await this.handleAssistants(request, id);
      }
      return json({ error: "Not found." }, 404);
    } catch (error) {
      if (error instanceof HostCoreError) {
        if (error instanceof HostCoreErrorWithEffects) {
          await this.applyEffects(error.effects);
        }
        return json({ error: error.message, code: error.code }, hostErrorStatus(error.code));
      }
      log("error", "relay host request failed", {
        path: loggedPath(url.pathname),
        error: error instanceof Error ? error.message : String(error),
      });
      return json({ error: "Relay request failed." }, 500);
    }
  }

  private async requireHostSecret(request: Request, viaProtocol = false): Promise<boolean> {
    const token = viaProtocol
      ? parseRelayTokenProtocol(request.headers.get("Sec-WebSocket-Protocol")).token
      : parseBearerToken(request.headers.get("Authorization"));
    return token !== null && this.core.verifyHostSecretHash(await sha256Base64Url(token));
  }

  private async handleControl(request: Request): Promise<Response> {
    if (!isWebSocketUpgrade(request)) return json({ error: "Expected WebSocket upgrade." }, 400);
    if (!(await this.requireHostSecret(request, true))) return badHostSecret();

    for (const socket of this.ctx.getWebSockets("control")) {
      socket.close(RELAY_CLOSE_CODE_REPLACED, "Replaced by a newer host connection.");
    }
    const now = Date.now();
    const { client, server } = this.accept(
      ["control"],
      { role: "control", connectedAt: now, leaseAt: now },
      request,
    );
    // Its lease starts now: a request waiting for the computer may go.
    this.presence.changed();

    const pending = this.core.pendingRequests(now);
    await this.applyEffects(pending.effects);
    this.send(server, {
      type: "snapshot",
      requests: pending.result,
      devices: this.core.devices(now),
      usage: this.usageSnapshot(now),
    } satisfies RelayControlEvent);
    // Every delivery the host hasn't acknowledged comes again, oldest first.
    for (const event of this.core.hookReplay(now, HOOK_REPLAY_INLINE_BYTES)) {
      this.send(server, event);
    }
    // Cancel any abnormal-drop grace timer and wake queued device connects now
    // that the host has received its snapshot.
    this.clearControlGraceTimer(server);
    for (const watcher of this.ctx.getWebSockets("watch-online")) {
      this.notifyOnlineWatch(watcher, RELAY_ONLINE_WATCH.online);
    }
    return upgradeResponse(client, request);
  }

  // ----- event task hooks ------------------------------------------------------

  /**
   * A webhook delivery whose address, size and body the worker already
   * checked and read (hookRoute.ts). Admits it (hook active, allowances,
   * queue room), seals it to the host's hook key, stores it, and pushes it
   * to the host if connected.
   */
  async deliverHook(input: HookDeliveryInput): Promise<HookDeliveryOutcome> {
    const host = this.core.host();
    if (!host || host.host_id !== input.hostId) return { status: 404 };
    const now = Date.now();
    const admission = this.core.admitHookDelivery({
      hookId: input.hookId,
      now,
      pending: this.pendingUsage(),
    });
    if (!admission.ok) return hookRefusal(admission);

    const deliveryId = crypto.randomUUID();
    const sealed = await sealHookDelivery({
      publicKey: admission.publicKey,
      aad: hookDeliveryAad(input.hostId, input.hookId, deliveryId),
      payload: hookPayload({
        method: input.method,
        query: input.query,
        headers: new Headers(input.headers.map(([name, value]) => [name, value])),
        keptHeaders: admission.keptHeaders,
        body: input.body,
        receivedAt: new Date(now).toISOString(),
      }),
    });
    const stored = this.core.storeHookDelivery({
      deliveryId,
      hookId: input.hookId,
      sealed,
      now,
      pending: this.pendingUsage(),
    });
    if (!stored.result.ok) return hookRefusal(stored.result);
    await this.applyEffects(stored.effects);
    await this.scheduleDeadlines();
    return { status: 202 };
  }

  /** `POST /v2/hosts/{h}/hooks`: a new active hook and its full public address. */
  private async handleMintHook(request: Request): Promise<Response> {
    if (!(await this.requireHostSecret(request))) return badHostSecret();
    const pathKey = this.env.HOOK_PATH_KEY?.trim();
    if (!pathKey) {
      return json({ error: "This relay doesn't take events.", code: RELAY_ERROR_HOOKS_OFF }, 503);
    }
    const body = (await readJson(request)) as Record<string, unknown> | null;
    const revision = hookRevisionField(body?.revision);
    const publicKey = await hookPublicKeyField(body?.publicKey);
    const keptHeaders = parseKeptHeaders(body?.keptHeaders);
    if (revision === null || publicKey === null || keptHeaders === null) {
      return json({ error: "Missing or invalid hook fields." }, 400);
    }
    const hookId = newHookId();
    const minted = this.core.mintHook({
      hookId,
      revision,
      publicKey,
      keptHeaders,
      now: Date.now(),
    });
    if (!minted.applied) {
      return json(
        { error: "A newer hook change was already applied.", code: RELAY_ERROR_STALE_REVISION },
        409,
      );
    }
    const hostId = this.core.host()!.host_id;
    const url = hookUrl(
      publicRelayOrigin(request, this.env),
      hostId,
      hookId,
      await hookMac(pathKey, hostId, hookId),
    );
    return json({ hookId, url } as RelayHookMintResult, 201);
  }

  /** `PUT /v2/hosts/{h}/hooks`: the host's whole wanted state, applied only if newer. */
  private async handleSetHooks(request: Request): Promise<Response> {
    if (!(await this.requireHostSecret(request))) return badHostSecret();
    const body = (await readJson(request)) as Record<string, unknown> | null;
    const revision = hookRevisionField(body?.revision);
    const publicKey = await hookPublicKeyField(body?.publicKey);
    const active = parseActiveHooks(body?.active);
    if (revision === null || publicKey === null || active === null) {
      return json({ error: "Missing or invalid hook fields." }, 400);
    }
    const result = this.core.setHooks({ revision, publicKey, active, now: Date.now() });
    await this.scheduleDeadlines();
    return json(result);
  }

  /** `GET /v2/hosts/{h}/hooks`: lets a host whose control socket was refused check it still exists. */
  private async handleHookStatus(request: Request): Promise<Response> {
    if (!(await this.requireHostSecret(request))) return badHostSecret();
    return json({ revision: this.core.hookRevision() } satisfies RelayHookStatusResult);
  }

  /** `GET /v2/hosts/{h}/hooks/deliveries/{id}`: a delivery too large for the control socket. */
  private async handleGetHookDelivery(request: Request, deliveryId: string): Promise<Response> {
    if (!(await this.requireHostSecret(request))) return badHostSecret();
    const delivery = this.core.hookDelivery(deliveryId);
    return delivery ? json(delivery) : json({ error: "Not found." }, 404);
  }

  // ----- assistants (host routes) ----------------------------------------------

  /** `/v2/hosts/{h}/assistants[/{action}]`, all with the host secret. */
  private async handleAssistants(request: Request, action: string | undefined): Promise<Response> {
    const method = request.method;
    if (action === undefined && method === "GET") return this.handleAssistantInfo(request);
    if (action === "socket") return this.handleAssistantSocket(request);
    if (action === "code" && method === "POST") return this.handleAssistantCode(request);
    if (action === "code" && method === "DELETE") return this.handleForgetAssistantCode(request);
    if (action === "route-tags" && method === "POST") return this.handleAssistantRouteTag(request);
    if (action === "revocations" && method === "POST") return this.handleAssistantRevoke(request);
    return json({ error: "Not found." }, 404);
  }

  /** `GET .../assistants`: the address to paste, and whether the door is on. */
  private async handleAssistantInfo(request: Request): Promise<Response> {
    if (!(await this.requireHostSecret(request))) return badHostSecret();
    return json((await assistantsInfo(request, this.env)) satisfies RelayAssistantInfo);
  }

  /** `POST .../assistants/code`: a new sign-in code; the host's earlier one stops working. */
  private async handleAssistantCode(request: Request): Promise<Response> {
    if (!(await this.requireHostSecret(request))) return badHostSecret();
    if (!(await assistantsConfig(this.env)).enabled) return assistantsOff();
    const hostId = this.core.host()!.host_id;
    const expiresAt = Date.now() + ASSISTANT_SIGN_IN_TTL_MS;
    let code: string | null = null;
    for (let attempt = 0; attempt < CODE_CLAIM_ATTEMPTS && code === null; attempt += 1) {
      const candidate = generateAssistantSignInCode();
      const claimed = await this.env.RELAY_CODE_SHARD.getByName(
        assistantCodeShardName(candidate),
      ).claimAssistantCode({ code: candidate, hostId, expiresAt });
      if (claimed) code = candidate;
    }
    if (code === null) return json({ error: "Couldn't make a code right now. Try again." }, 503);
    // Read after the waits above: whichever code is stored last is the live one.
    const replaced = this.assistants.setCode(code, expiresAt);
    if (replaced) this.releaseAssistantCode(replaced, hostId);
    await this.scheduleDeadlines();
    return json(
      { code, expiresAt: new Date(expiresAt).toISOString() } satisfies RelayAssistantCodeResult,
      201,
    );
  }

  /** `DELETE .../assistants/code`: the code showing stops working. */
  private async handleForgetAssistantCode(request: Request): Promise<Response> {
    if (!(await this.requireHostSecret(request))) return badHostSecret();
    const forgotten = this.assistants.clearCode();
    if (forgotten) this.releaseAssistantCode(forgotten, this.core.host()!.host_id);
    return json({ ok: true });
  }

  /** `POST .../assistants/route-tags`: the tag every credential of a new connection carries. */
  private async handleAssistantRouteTag(request: Request): Promise<Response> {
    if (!(await this.requireHostSecret(request))) return badHostSecret();
    const config = await assistantsConfig(this.env);
    if (!config.enabled) return assistantsOff();
    const connectionId = parseRouteTagRequest(await readJson(request));
    if (connectionId === null) return json({ error: "Missing or invalid connection id." }, 400);
    // Every connection that can exist must have room on the revocation list,
    // so Remove always holds while the computer is offline.
    if (!this.assistants.canTagConnections()) {
      return json(
        {
          error: "This computer has made too many assistant connections.",
          code: "too-many-connections",
        },
        409,
      );
    }
    this.assistants.noteTagged(connectionId);
    const routeTag = await assistantRouteTag(
      config.routeKey,
      this.core.host()!.host_id,
      connectionId,
    );
    return json({ routeTag } satisfies RelayAssistantRouteTagResult);
  }

  /**
   * `POST .../assistants/revocations`: removed connections, refused from now
   * on, offline or not. Taken even while the door is off, so a removal made
   * then still holds when it comes back.
   */
  private async handleAssistantRevoke(request: Request): Promise<Response> {
    if (!(await this.requireHostSecret(request))) return badHostSecret();
    const connectionIds = parseRevokeRequest(await readJson(request));
    if (connectionIds === null) return json({ error: "Missing or invalid connection ids." }, 400);
    if (!this.assistants.revoke(connectionIds, Date.now())) {
      return json(
        { error: "This computer has removed too many connections.", code: "too-many-revocations" },
        409,
      );
    }
    return json({ ok: true });
  }

  /**
   * `GET .../assistants/socket`: the assistant socket (host secret as the
   * token protocol). One per host: a newer one replaces the older, whose
   * requests in flight fail at once. Sign-ins still waiting go out again.
   */
  private async handleAssistantSocket(request: Request): Promise<Response> {
    if (!isWebSocketUpgrade(request)) return json({ error: "Expected WebSocket upgrade." }, 400);
    if (!(await this.requireHostSecret(request, true))) return badHostSecret();
    if (!(await assistantsConfig(this.env)).enabled) return assistantsOff();
    const now = Date.now();
    let generation = 1;
    for (const socket of this.ctx.getWebSockets("assistant")) {
      generation = Math.max(generation, (readAttachment(socket)?.generation ?? 0) + 1);
      this.closeAssistantSocket(
        socket,
        RELAY_CLOSE_CODE_REPLACED,
        "Replaced by a newer connection.",
      );
    }
    const { client, server } = this.accept(
      ["assistant"],
      {
        role: "assistant",
        connectedAt: now,
        generation,
        socketId: crypto.randomUUID(),
        lastCommitAt: now,
      },
      request,
    );
    for (const signIn of this.assistants.signIns(now)) {
      this.sendAssistant(server, { type: "signin", signIn });
    }
    this.presence.changed();
    return upgradeResponse(client, request);
  }

  private async handleAssistantMessage(
    ws: WebSocket,
    attachment: SocketAttachment,
    message: string | ArrayBuffer,
  ): Promise<void> {
    if (!(await this.allowMessage(`assistant:${this.core.host()?.host_id}`))) {
      this.closeAssistantSocket(ws, 1013, "Relay message rate limit exceeded.");
      return;
    }
    const parsed = parseHostFrame(message);
    if (!parsed.ok) {
      if (parsed.reason === "too-large") this.closeAssistantSocket(ws, 1009, "Frame too large.");
      else if (parsed.reason === "binary") this.closeAssistantSocket(ws, 1003, "Text frames only.");
      else log("warn", "assistant frame not understood");
      return;
    }
    if (parsed.frame.type === "response") {
      // An answer that comes after its request timed out finds nothing waiting; it's dropped.
      if (attachment.socketId) this.door.resolve(attachment.socketId, parsed.frame);
      return;
    }
    await this.handleAssistantDecision(ws, parsed.frame);
  }

  /**
   * The computer's decision on a sign-in it was shown: passed to the sign-in's
   * shard, which sends the page on to the assistant. Allow must carry an
   * authorization code that routes back to this host, or `/token` couldn't
   * find it; anything else ends the sign-in.
   */
  private async handleAssistantDecision(
    ws: WebSocket,
    frame: RelayAssistantDecisionFrame,
  ): Promise<void> {
    // The same decision sent twice: the first one is on its way.
    if (this.decidingSignIns.has(frame.signInId)) return;
    const hostId = this.core.host()?.host_id;
    const now = Date.now();
    const signIn = hostId ? this.assistants.signIn(frame.signInId, now) : null;
    if (!hostId || !signIn) {
      this.sendAssistant(ws, { type: "signin.gone", signInId: frame.signInId, reason: "expired" });
      return;
    }
    this.decidingSignIns.add(frame.signInId);
    try {
      await this.deliverAssistantDecision(ws, frame, hostId);
    } finally {
      this.decidingSignIns.delete(frame.signInId);
    }
  }

  private async deliverAssistantDecision(
    ws: WebSocket,
    frame: RelayAssistantDecisionFrame,
    hostId: string,
  ): Promise<void> {
    if (frame.decision === "allow") {
      const config = await assistantsConfig(this.env);
      const code = parseAssistantCredential(frame.authorizationCode);
      const routable =
        config.enabled &&
        code?.kind === "code" &&
        code.route.hostId === hostId &&
        (await verifyAssistantRouteTag(config.routeKey, code.route));
      if (!routable) {
        log("warn", "assistant sign-in allowed with an unusable authorization code");
        this.assistants.removeSignIn(frame.signInId);
        this.sendAssistant(ws, {
          type: "signin.gone",
          signInId: frame.signInId,
          reason: "cancelled",
        });
        return;
      }
    }
    // Delivered to the sign-in's shard, retried for a few seconds: its
    // `decide` is idempotent, so a retry after a lost reply is safe. If it
    // still can't be reached, the sign-in is kept: it goes to the computer
    // again on its next reconnect, and the computer answers the same way.
    let outcome: "applied" | "expired" | "gone" | null = null;
    for (const delayMs of DECISION_RETRY_DELAYS_MS) {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      try {
        outcome = await this.env.RELAY_ASSISTANT_SIGN_IN.getByName(
          signInShardName(frame.signInId),
        ).decide({
          signInId: frame.signInId,
          hostId,
          decision: frame.decision,
          ...(frame.decision === "allow" ? { authorizationCode: frame.authorizationCode } : {}),
        });
        break;
      } catch (error) {
        log("warn", "couldn't hand an assistant sign-in's decision to its shard", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (outcome === null) return;
    this.assistants.removeSignIn(frame.signInId);
    if (outcome !== "applied") {
      this.sendAssistant(ws, {
        type: "signin.gone",
        signInId: frame.signInId,
        reason: outcome === "expired" ? "expired" : "cancelled",
      });
    }
  }

  /**
   * The computer's assistant socket, when the computer is there: its control
   * socket's lease is fresh too (a sleeping computer's sockets can look open
   * for a while; its lease lapses in 150 s). Older sockets that read open
   * again are closed again (currentAssistantSocket).
   */
  private liveAssistantSocket(
    now: number,
  ): { readonly socket: WebSocket; readonly socketId: string } | null {
    if (!this.liveControlSocket(now)) return null;
    const open: Array<{
      socket: WebSocket;
      socketId: string;
      connectedAt: number;
      generation?: number;
    }> = [];
    for (const socket of this.ctx.getWebSockets("assistant")) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const attachment = readAttachment(socket);
      if (attachment?.socketId) {
        open.push({
          socket,
          socketId: attachment.socketId,
          connectedAt: attachment.connectedAt,
          ...(attachment.generation !== undefined ? { generation: attachment.generation } : {}),
        });
      }
    }
    const { current, replaced } = currentAssistantSocket(open);
    for (const stale of replaced) {
      this.closeAssistantSocket(
        stale.socket,
        RELAY_CLOSE_CODE_REPLACED,
        "Replaced by a newer connection.",
      );
    }
    return current;
  }

  /** Fails what's in flight on the socket, keeps its tally, and closes it. */
  private closeAssistantSocket(socket: WebSocket, code: number, reason: string): void {
    const socketId = readAttachment(socket)?.socketId;
    if (socketId) this.doorCache?.dropSocket(socketId);
    this.commitAssistantUsage(socket, Date.now(), true);
    try {
      socket.close(code, reason);
    } catch {
      // Already closing.
    }
  }

  private tallyAssistantRequest(socket: WebSocket): void {
    const attachment = readAttachment(socket);
    if (!attachment) return;
    socket.serializeAttachment({
      ...attachment,
      pendingRequests: (attachment.pendingRequests ?? 0) + 1,
    } satisfies SocketAttachment);
  }

  /** Moves the socket's tally into today's allowance: at most once a minute, or now (`force`). */
  private commitAssistantUsage(socket: WebSocket, now: number, force: boolean): void {
    const attachment = readAttachment(socket);
    const pending = attachment?.pendingRequests ?? 0;
    if (!attachment || pending === 0) return;
    const lastCommitAt = attachment.lastCommitAt ?? attachment.connectedAt;
    if (!force && now - lastCommitAt < USAGE_COMMIT_INTERVAL_MS) return;
    this.assistants.commitRequests(now, pending);
    socket.serializeAttachment({
      ...attachment,
      pendingRequests: 0,
      lastCommitAt: now,
    } satisfies SocketAttachment);
    this.ctx.waitUntil(this.reportToLedger(pending));
  }

  private releaseAssistantCode(code: string, hostId: string): void {
    this.ctx.waitUntil(
      this.env.RELAY_CODE_SHARD.getByName(assistantCodeShardName(code))
        .releaseAssistantCode({ code, hostId })
        .catch(() => undefined),
    );
  }

  private sendAssistant(socket: WebSocket, frame: RelayAssistantRelayFrame): void {
    this.send(socket, frame);
  }

  private async handleCreateInvite(request: Request): Promise<Response> {
    if (!(await this.requireHostSecret(request))) return badHostSecret();
    const body = (await readJson(request)) as {
      hostLabel?: unknown;
      claimTokenHash?: unknown;
    } | null;
    // The host makes the QR secret; the relay only keeps this hash to gate claims.
    const claimTokenHash = base64UrlField(body?.claimTokenHash, 100);
    if (!claimTokenHash) return json({ error: "Missing claim token hash." }, 400);
    if (typeof body?.hostLabel === "string" && body.hostLabel.trim()) {
      this.core.setLabel(body.hostLabel.trim().slice(0, 120));
    }
    const host = this.core.host()!;
    const now = Date.now();
    const inviteId = crypto.randomUUID();
    const expiresAt = now + hostLimitsFromEnv(this.env).inviteTtlMs;

    let code: string | null = null;
    for (let attempt = 0; attempt < CODE_CLAIM_ATTEMPTS && code === null; attempt += 1) {
      const candidate = randomDigits(6);
      const claimed = await this.env.RELAY_CODE_SHARD.getByName(codeShardName(candidate)).claim({
        code: candidate,
        hostId: host.host_id,
        inviteId,
        expiresAt,
      });
      if (claimed) code = candidate;
    }
    if (code === null) {
      return json({ error: "Couldn't make a code right now. Try again." }, 503);
    }

    const outcome = this.core.createInvite({ inviteId, code, claimTokenHash, now });
    await this.applyEffects(outcome.effects);
    await this.scheduleDeadlines();
    return json(
      { inviteId, code, expiresAt: new Date(outcome.result.expiresAt).toISOString() },
      201,
    );
  }

  private async handleCancelInvite(request: Request, inviteId: string): Promise<Response> {
    if (!(await this.requireHostSecret(request))) return badHostSecret();
    const outcome = this.core.cancelInvite(inviteId, Date.now());
    await this.applyEffects(outcome.effects);
    return json({ ok: true });
  }

  private async handleClaim(request: Request, inviteId: string): Promise<Response> {
    const body = (await readJson(request)) as Record<string, unknown> | null;
    const parsed = parseJoinBody(body, "claim");
    if (!parsed?.claimProof) {
      return json({ error: "That link is incomplete.", code: "invalid-invite" }, 400);
    }
    const outcome = await this.join({
      inviteId,
      joinId: parsed.joinId,
      deviceSecretHash: parsed.deviceSecretHash,
      requestSecretHash: parsed.requestSecretHash,
      devicePublicKey: parsed.devicePublicKey,
      joiner: parsed.joiner,
      claimTokenHash: await sha256Base64Url(parsed.secret),
      claimProof: parsed.claimProof,
    });
    if (!outcome.ok) {
      return json({ error: outcome.message, code: outcome.code }, joinErrorStatus(outcome.code));
    }
    return json(outcome.result, 201);
  }

  private async requestSecretHash(request: Request, viaProtocol = false): Promise<string | null> {
    const token = viaProtocol
      ? parseRelayTokenProtocol(request.headers.get("Sec-WebSocket-Protocol")).token
      : parseBearerToken(request.headers.get("Authorization"));
    return token ? sha256Base64Url(token) : null;
  }

  private async handleRequestStatus(request: Request, requestId: string): Promise<Response> {
    const secretHash = await this.requestSecretHash(request);
    if (!secretHash) return json({ error: "Missing request secret." }, 401);
    const outcome = this.core.requestStatus({
      requestId,
      requestSecretHash: secretHash,
      now: Date.now(),
    });
    await this.applyEffects(outcome.effects);
    return json(outcome.result);
  }

  private async handleHostNonce(request: Request, requestId: string): Promise<Response> {
    if (!(await this.requireHostSecret(request))) return badHostSecret();
    const body = (await readJson(request)) as {
      hostNonce?: unknown;
      hostPublicKey?: unknown;
    } | null;
    const hostNonce = base64UrlField(body?.hostNonce, 100);
    const hostPublicKey = base64UrlField(body?.hostPublicKey, 120);
    if (!hostNonce || !hostPublicKey) return json({ error: "Missing nonce or key." }, 400);
    const outcome = this.core.setHostNonce({
      requestId,
      hostNonce,
      hostPublicKey,
      now: Date.now(),
    });
    await this.applyEffects(outcome.effects);
    return json(outcome.result);
  }

  private async handleReveal(request: Request, requestId: string): Promise<Response> {
    const secretHash = await this.requestSecretHash(request);
    if (!secretHash) return json({ error: "Missing request secret." }, 401);
    const body = (await readJson(request)) as { deviceNonce?: unknown } | null;
    const deviceNonce = base64UrlField(body?.deviceNonce, 100);
    if (!deviceNonce) return json({ error: "Missing nonce." }, 400);
    const outcome = this.core.reveal({
      requestId,
      requestSecretHash: secretHash,
      deviceNonce,
      now: Date.now(),
    });
    await this.applyEffects(outcome.effects);
    return json(outcome.result);
  }

  private async handleCancelRequest(request: Request, requestId: string): Promise<Response> {
    const secretHash = await this.requestSecretHash(request);
    if (!secretHash) return json({ error: "Missing request secret." }, 401);
    const outcome = this.core.cancelRequest({
      requestId,
      requestSecretHash: secretHash,
      now: Date.now(),
    });
    await this.applyEffects(outcome.effects);
    return json(outcome.result);
  }

  private async handleWatch(request: Request, requestId: string): Promise<Response> {
    if (!isWebSocketUpgrade(request)) return json({ error: "Expected WebSocket upgrade." }, 400);
    const secretHash = await this.requestSecretHash(request, true);
    if (!secretHash) return json({ error: "Missing request secret." }, 401);
    const status = this.core.requestStatus({
      requestId,
      requestSecretHash: secretHash,
      now: Date.now(),
    });
    await this.applyEffects(status.effects);

    const tag = `watch:${requestId}`;
    for (const socket of this.ctx.getWebSockets(tag)) {
      socket.close(RELAY_CLOSE_CODE_REPLACED, "Replaced by a newer watcher.");
    }
    const { client, server } = this.accept(
      [tag],
      { role: "watch", connectedAt: Date.now(), requestId },
      request,
    );
    this.send(server, {
      type: "request.state",
      state: status.result.state,
      deviceId: status.result.deviceId,
    } satisfies RelayWatchEvent);
    if (status.result.hostNonce) {
      this.send(server, {
        type: "request.host-nonce",
        hostNonce: status.result.hostNonce,
      } satisfies RelayWatchEvent);
    }
    return upgradeResponse(client, request);
  }

  private async handleDecision(
    request: Request,
    requestId: string,
    action: "approve" | "deny",
  ): Promise<Response> {
    if (!(await this.requireHostSecret(request))) return badHostSecret();
    const body = (await readJson(request)) as { deviceLabel?: unknown } | null;
    const deviceLabel =
      typeof body?.deviceLabel === "string" && body.deviceLabel.trim()
        ? body.deviceLabel.trim().slice(0, 120)
        : undefined;
    const outcome = this.core.decide({
      requestId,
      decision: action,
      ...(deviceLabel ? { deviceLabel } : {}),
      now: Date.now(),
    });
    await this.applyEffects(outcome.effects);
    await this.scheduleDeadlines();
    return json(outcome.result);
  }

  private async handleRevoke(request: Request, deviceId: string): Promise<Response> {
    if (!(await this.requireHostSecret(request))) return badHostSecret();
    const outcome = this.core.revokeDevice(deviceId, Date.now());
    await this.applyEffects(outcome.effects);
    return json(outcome.result);
  }

  /**
   * `PUT|DELETE /v2/hosts/{h}/devices/{d}/push`, with the device's own secret:
   * the phone's push subscription and the alerts it wants. The host never
   * sees this endpoint, so it can't move it anywhere else.
   */
  private async handleDevicePush(request: Request, deviceId: string): Promise<Response> {
    const state = await this.deviceState(request, deviceId, false);
    if (state === null) return json({ error: "Unknown device." }, 401);
    if (request.method === "DELETE") {
      const revision = parseDevicePushRemoveBody(
        await readCappedJson(request, MAX_PUSH_REQUEST_BYTES).catch(() => null),
      );
      return json({ removed: this.core.removeDevicePush(deviceId, revision) });
    }
    if (state !== "active") return json({ error: "This device no longer has access." }, 403);
    const keyring = isPushEnabled(this.env)
      ? await loadVapidKeyring(this.env.PUSH_VAPID_KEYS)
      : null;
    if (!keyring) return json({ error: "This relay doesn't send alerts." }, 503);
    const body = parseDevicePushBody(await readCappedJson(request, MAX_PUSH_REQUEST_BYTES));
    if (!body) return json({ error: "Missing or invalid push fields." }, 400);
    if (!keyring.byKeyId.has(body.keyId)) {
      return json({ error: "That isn't a key this relay signs alerts with." }, 400);
    }
    const registered = this.core.setDevicePush({
      deviceId,
      registrationId: body.registrationId,
      endpoint: body.endpoint.href,
      keyId: body.keyId,
      kinds: body.kinds,
      revision: body.revision,
      now: Date.now(),
    });
    // An older change than one already taken is ignored, not an error.
    return json({ registered });
  }

  /**
   * `POST /v2/hosts/{h}/devices/{d}/alert`, with the host's secret: one alert
   * the host sealed for the phone. Sent only if the phone still wants it
   * (see HostCore.admitAlert) and the relay-wide budget holds; both are
   * charged before the send.
   */
  private async handleAlert(request: Request, deviceId: string): Promise<Response> {
    if (!(await this.requireHostSecret(request))) return badHostSecret();
    const body = parseDeviceAlertBody(await readCappedJson(request, MAX_PUSH_REQUEST_BYTES));
    if (!body) return json({ error: "Missing or invalid alert fields." }, 400);
    const keyring = isPushEnabled(this.env)
      ? await loadVapidKeyring(this.env.PUSH_VAPID_KEYS)
      : null;
    if (!keyring) return alertResult("unavailable");
    if (this.alertsInFlight >= MAX_ALERTS_IN_FLIGHT) return alertResult("retry", 5);
    const check = { deviceId, registrationId: body.registrationId, kind: body.kind };
    const initial = this.core.checkAlert(check);
    if (initial.decision !== "ok") return alertResult(initial.decision);
    // Guard concurrent sends by push endpoint + alertKey, not deviceId, so two
    // legacy device rows sharing an endpoint cannot interleave past admitAlert.
    const keyInFlight = body.alertKey ? `${initial.endpoint}\n${body.alertKey}` : null;
    if (keyInFlight !== null && this.alertKeysInFlight.has(keyInFlight)) {
      return alertResult("retry", 5);
    }
    // Taken before any wait, so requests arriving together can't all pass the checks.
    this.alertsInFlight += 1;
    if (keyInFlight !== null) this.alertKeysInFlight.add(keyInFlight);
    try {
      const admitted = this.core.admitAlert({
        ...check,
        alertKey: body.alertKey,
        now: Date.now(),
      });
      // Sent before, its answer lost on the way back: say so again, don't send it twice.
      if (admitted.decision === "duplicate") return alertResult("sent");
      if (admitted.decision !== "send") return alertResult(admitted.decision);
      const key = keyring.byKeyId.get(admitted.keyId);
      const endpoint = checkPushEndpoint(admitted.endpoint);
      if (!key || !endpoint) return alertResult("unavailable");
      if (!(await this.env.RELAY_LEDGER.getByName(RELAY_LEDGER_NAME).chargeAlert())) {
        return alertResult("limited");
      }
      const authorization = await this.authorizeVapid(key, endpoint, Date.now());
      // Checked again after those waits, with none left before the send: a
      // removal, a new subscription or a switch turned off meanwhile wins,
      // since nothing has gone out yet.
      const recheck = this.core.checkAlert(check);
      if (recheck.decision !== "ok") return alertResult(recheck.decision);
      if (recheck.endpoint !== admitted.endpoint || recheck.keyId !== admitted.keyId) {
        return alertResult("stale");
      }
      // A send whose answer never comes (a timeout, a dropped connection)
      // is retried, so the phone may show it twice. That beats losing it:
      // most such failures never reached the push service at all.
      const response = await fetch(endpoint, {
        ...pushRequestInit(body.message, authorization),
        // A push service answers; it never redirects. Following one would send
        // the alert, and its signed token, to an address nobody checked.
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      const outcome = classifyPushResponse(response.status);
      // Recorded first: the push service took it, whatever the clean-up does.
      if (outcome === "sent" && body.alertKey) {
        this.core.recordAlertSent(deviceId, body.alertKey, Date.now(), admitted.endpoint);
      }
      await response.body?.cancel().catch(() => undefined);
      if (outcome === "gone") this.core.forgetDevicePush(deviceId, body.registrationId);
      if (outcome !== "sent") {
        log("info", "push alert not delivered", { status: response.status, outcome });
      }
      return alertResult(
        outcome,
        outcome === "retry" ? retryAfterSeconds(response.headers.get("Retry-After")) : undefined,
      );
    } catch (error) {
      log("warn", "push alert send failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return alertResult("retry");
    } finally {
      this.alertsInFlight -= 1;
      if (keyInFlight !== null) this.alertKeysInFlight.delete(keyInFlight);
    }
  }

  private async deviceState(
    request: Request,
    deviceId: string,
    viaProtocol: boolean,
  ): Promise<"active" | "revoked" | null> {
    const token = viaProtocol
      ? parseRelayTokenProtocol(request.headers.get("Sec-WebSocket-Protocol")).token
      : parseBearerToken(request.headers.get("Authorization"));
    if (!token) return null;
    return this.core.authenticateDevice(deviceId, await sha256Base64Url(token));
  }

  private async handleDeviceStatus(request: Request, deviceId: string): Promise<Response> {
    const state = await this.deviceState(request, deviceId, false);
    if (state === null) return json({ error: "Unknown device." }, 401);
    const now = Date.now();
    const hostOnline = this.isHostOnline(now);
    const usage = this.core.usage(now, this.pendingUsage());
    return json({
      hostOnline,
      revoked: state === "revoked",
      limited: usage.limited,
      // Only check the global ledger when the host is actually online and the device can connect.
      relayBusy: hostOnline && state !== "revoked" ? await this.isRelayBusy(now) : false,
      ...(usage.limited ? { resetsAt: usage.resetsAt } : {}),
    } satisfies RelayDeviceStatusResult);
  }

  private notifyOnlineWatch(
    socket: WebSocket,
    event: (typeof RELAY_ONLINE_WATCH)[keyof typeof RELAY_ONLINE_WATCH],
  ): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(event);
      if (event !== RELAY_ONLINE_WATCH.online) socket.close(1000);
    } catch {
      // A dropped listener must not interrupt host registration or revocation.
    }
  }

  /** A hibernating socket needs no polling or data pipe. Only one per paired device. */
  private async handleOnlineWatch(request: Request, deviceId: string): Promise<Response> {
    if (!isWebSocketUpgrade(request)) return json({ error: "Expected WebSocket upgrade." }, 400);
    const token = parseRelayTokenProtocol(request.headers.get("Sec-WebSocket-Protocol")).token;
    if (!token) return json({ error: "Missing relay token." }, 401);
    const hash = await sha256Base64Url(token);
    if (this.core.authenticateDevice(deviceId, hash) === null)
      return json({ error: "Unknown device." }, 401);
    const now = Date.now();
    if (!(await this.allowDeviceConnect(deviceId, now))) {
      return json({ error: "Too many connection attempts." }, 429);
    }
    // The device could have been revoked while checking the rate limit.
    if (this.core.authenticateDevice(deviceId, hash) !== "active")
      return json({ error: "Unknown device." }, 401);
    const tag = `watch-online:${deviceId}`;
    for (const watcher of this.ctx.getWebSockets(tag)) {
      this.notifyOnlineWatch(watcher, RELAY_ONLINE_WATCH.replaced);
    }
    const { client, server } = this.accept(
      ["watch-online", tag],
      { role: "watch", connectedAt: now, deviceId },
      request,
    );
    // The host may have returned between the failed connection and this watch.
    if (this.hasLeasedControlSocket(Date.now())) {
      this.notifyOnlineWatch(server, RELAY_ONLINE_WATCH.online);
    }
    return upgradeResponse(client, request);
  }

  private async handleDeviceConnect(request: Request, deviceId: string): Promise<Response> {
    if (!isWebSocketUpgrade(request)) return json({ error: "Expected WebSocket upgrade." }, 400);
    const state = await this.deviceState(request, deviceId, true);
    if (state === null) return json({ error: "Unknown device." }, 401);

    const now = Date.now();
    // Refusals use a plain (non-hibernatable) socket that is accepted and
    // closed at once: the close frame follows the 101, and the close code is
    // how a browser learns why (removed, over the limit, computer offline).
    const refuse = (code: number, reason: string) => {
      const pair = new WebSocketPair();
      pair[1].accept();
      pair[1].close(code, reason);
      return upgradeResponse(pair[0], request);
    };
    if (state === "revoked") return refuse(RELAY_CLOSE_CODE_ACCESS_REMOVED, "Access removed.");
    // Rate-limit connects per device before entering any grace queue or waking
    // the host control socket (in-memory + persistent across hibernation).
    if (!(await this.allowDeviceConnect(deviceId, now))) {
      return refuse(1013, "Too many connection attempts.");
    }
    // Check local host liveness before waking the global ledger singleton:
    // an offline host has no control socket to cache the ledger answer across hibernation.
    let control = this.liveControlSocket(now);
    if (!control && this.inControlGraceWindow(now)) {
      const waited = await this.waitForControlReturn(deviceId);
      if (waited === "replaced") {
        return refuse(RELAY_CLOSE_CODE_REPLACED, "Replaced by a newer connection.");
      }
      if (waited === "revoked") {
        return refuse(RELAY_CLOSE_CODE_ACCESS_REMOVED, "Access removed.");
      }
      if (!waited) return refuse(RELAY_CLOSE_CODE_HOST_OFFLINE, "The computer is offline.");
      control = waited;
      const rechecked = await this.deviceState(request, deviceId, true);
      if (rechecked === null) return json({ error: "Unknown device." }, 401);
      if (rechecked === "revoked") {
        return refuse(RELAY_CLOSE_CODE_ACCESS_REMOVED, "Access removed.");
      }
    }
    if (!control) return refuse(RELAY_CLOSE_CODE_HOST_OFFLINE, "The computer is offline.");
    const connectNow = Date.now();
    if (this.core.isLimited(connectNow, this.pendingUsage())) {
      return refuse(RELAY_CLOSE_CODE_DAILY_LIMIT, "Daily relay allowance used.");
    }
    if (await this.isRelayBusy(connectNow))
      return refuse(RELAY_CLOSE_CODE_RELAY_BUSY, "The relay is busy.");
    control = this.liveControlSocket(Date.now());
    if (!control) return refuse(RELAY_CLOSE_CODE_HOST_OFFLINE, "The computer is offline.");

    // One pending-or-open pipe per device: a newer connect replaces the older one.
    this.reservations.get(deviceId)?.settle("replaced");
    this.closeDeviceSockets(deviceId, RELAY_CLOSE_CODE_REPLACED, "Replaced by a newer connection.");

    const pipeId = crypto.randomUUID();
    const outcome = await new Promise<PipeOutcome>((resolve) => {
      const timer = setTimeout(() => settle("timeout"), PIPE_ATTACH_TIMEOUT_MS);
      const settle = (value: PipeOutcome) => {
        if (this.reservations.get(deviceId)?.pipeId === pipeId) {
          this.reservations.delete(deviceId);
        }
        clearTimeout(timer);
        resolve(value);
      };
      this.reservations.set(deviceId, { deviceId, pipeId, settle, timer });
      this.send(control, {
        type: "device.connecting",
        deviceId: deviceId as RelayDeviceId,
        pipeId: pipeId as RelayPipeId,
      } satisfies RelayControlEvent);
    });

    if (outcome !== "attached") {
      this.earlyPipeFrames.delete(pipeId);
      for (const pipe of this.socketsForPipe(pipeId, "host-pipe")) {
        pipe.close(1000, "Device connection abandoned.");
      }
      if (outcome === "revoked") return refuse(RELAY_CLOSE_CODE_ACCESS_REMOVED, "Access removed.");
      if (outcome === "replaced")
        return refuse(RELAY_CLOSE_CODE_REPLACED, "Replaced by a newer connection.");
      if (outcome === "not-yet") return refuse(RELAY_CLOSE_CODE_PEER_UNAVAILABLE, "Not ready yet.");
      return refuse(RELAY_CLOSE_CODE_HOST_OFFLINE, "The computer didn't answer.");
    }

    const { client, server } = this.accept(
      [`pipe:${pipeId}`, `device:${deviceId}`],
      { role: "device", connectedAt: Date.now(), deviceId, pipeId },
      request,
    );
    const early = this.earlyPipeFrames.get(pipeId) ?? [];
    this.earlyPipeFrames.delete(pipeId);
    for (const frame of early) {
      server.send(frame);
    }
    return upgradeResponse(client, request);
  }

  private async handlePipe(request: Request, pipeId: string): Promise<Response> {
    if (!isWebSocketUpgrade(request)) return json({ error: "Expected WebSocket upgrade." }, 400);
    if (!(await this.requireHostSecret(request, true))) return badHostSecret();
    const reservation = [...this.reservations.values()].find((entry) => entry.pipeId === pipeId);
    if (!reservation) return json({ error: "That pipe is no longer wanted." }, 410);

    const { client } = this.accept(
      [`pipe:${pipeId}`, "host-pipe"],
      { role: "host-pipe", connectedAt: Date.now(), deviceId: reservation.deviceId, pipeId },
      request,
    );
    this.earlyPipeFrames.set(pipeId, []);
    reservation.settle("attached");
    return upgradeResponse(client, request);
  }

  // ----- socket events ---------------------------------------------------------

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = readAttachment(ws);
    if (!attachment) {
      ws.close(1008, "Unknown relay connection.");
      return;
    }
    const now = Date.now();

    if (attachment.role === "assistant") {
      await this.handleAssistantMessage(ws, attachment, message);
      return;
    }
    if (attachment.role === "control") {
      const parsed = parseControlMessage(message);
      if (parsed?.type === "hook.ack") {
        // Acknowledgements have their own budget (at most one a second from
        // the host); an extra one is dropped and the deliveries come again.
        if (await this.allowHookAck()) this.handleHookAck(parsed);
        return;
      }
      if (parsed?.type === "pipe.refuse") {
        // Refusals track incoming device connect volume, kept separate from the
        // 10/min lease budget so a flapping device can't disconnect the host.
        if (await this.allowPipeRefuse()) {
          this.handleControlMessage(ws, attachment, parsed, now);
        }
        return;
      }
      // A host sends a lease a minute; close with 1013 (retryable) on floods so
      // transient bursts don't look like permanent host removal.
      if (!(await this.allowControlMessage())) {
        ws.close(1013, "Too many control messages.");
        return;
      }
      if (parsed) this.handleControlMessage(ws, attachment, parsed, now);
      return;
    }
    if (attachment.role === "watch") {
      // Watchers only listen (their heartbeats are answered at the edge).
      ws.close(1008, "Watch connections don't send messages.");
      return;
    }

    const rateKey =
      attachment.role === "device"
        ? `device:${attachment.deviceId}`
        : `host:${this.core.host()?.host_id}`;
    if (!this.allowMessageSync(rateKey, now)) {
      ws.close(1013, "Relay message rate limit exceeded.");
      return;
    }
    // Check the persistent limiter in the background without awaiting before
    // partner.send: awaiting here would let later frames overtake this one and
    // break sequential Noise AEAD nonces.
    this.ctx.waitUntil(
      this.allowMessage(rateKey).then((allowed) => {
        if (!allowed && ws.readyState === WebSocket.OPEN) {
          ws.close(1013, "Relay message rate limit exceeded.");
        }
      }),
    );

    const pipeId = attachment.pipeId;
    if (!pipeId) {
      ws.close(1008, "Missing relay pipe.");
      return;
    }

    if (
      attachment.role === "device" &&
      !this.liveControlSocket(now) &&
      !this.inControlGraceWindow(now)
    ) {
      this.closePipe(pipeId, RELAY_CLOSE_CODE_HOST_OFFLINE, "The computer went offline.");
      return;
    }
    this.tallyForwarded(ws, attachment, now);
    if (this.core.isLimited(now, this.pendingUsage())) {
      this.commitPendingUsage(now);
      this.closePipe(pipeId, RELAY_CLOSE_CODE_DAILY_LIMIT, "Daily relay allowance used.");
      this.notifyUsage(now);
      return;
    }
    // Open connections stop at the relay-wide budget too, not only new ones.
    if (this.knownRelayBusy(now)) {
      this.commitPendingUsage(now);
      this.closePipe(pipeId, RELAY_CLOSE_CODE_RELAY_BUSY, "The relay is busy.");
      this.notifyUsage(now);
      return;
    }

    const partnerRole: SocketRole = attachment.role === "device" ? "host-pipe" : "device";
    const [partner] = this.socketsForPipe(pipeId, partnerRole);
    if (partner) {
      partner.send(message);
    } else if (attachment.role === "host-pipe") {
      // The device side is still being accepted; hold a few frames for it.
      const early = this.earlyPipeFrames.get(pipeId);
      if (early && early.length < MAX_BUFFERED_PIPE_FRAMES) early.push(message);
    } else {
      ws.close(RELAY_CLOSE_CODE_PEER_UNAVAILABLE, "The computer's end of this connection closed.");
    }
  }

  private handleHookAck(parsed: ControlMessage): void {
    const ids = parsed.deliveryIds;
    if (!Array.isArray(ids) || ids.length > 100) return;
    this.core.ackHookDeliveries(
      ids.filter((id): id is string => typeof id === "string" && id.length <= 100),
    );
  }

  private handleControlMessage(
    ws: WebSocket,
    attachment: SocketAttachment,
    parsed: ControlMessage,
    now: number,
  ): void {
    if (parsed.type === "lease") {
      // Re-read: the copy passed in predates awaits, and writing it back would
      // undo anything saved since (like the ledger's latest answer).
      const current = readAttachment(ws) ?? attachment;
      ws.serializeAttachment({ ...current, leaseAt: now } satisfies SocketAttachment);
      this.presence.changed();
      if (typeof parsed.hostLabel === "string" && parsed.hostLabel.trim()) {
        this.core.setLabel(parsed.hostLabel.trim().slice(0, 120));
      }
      const lastCommitAt = readAttachment(ws)?.lastCommitAt ?? 0;
      if (now - lastCommitAt >= USAGE_COMMIT_INTERVAL_MS && this.commitPendingUsage(now)) {
        this.notifyUsage(now);
      }
      return;
    }
    if (parsed.type === "pipe.refuse" && typeof parsed.pipeId === "string") {
      const reservation = [...this.reservations.values()].find(
        (entry) => entry.pipeId === parsed.pipeId,
      );
      reservation?.settle(parsed.reason === "revoked" ? "revoked" : "not-yet");
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.handleSocketGone(ws, code);
    try {
      ws.close(code, reason);
    } catch {
      // A dropped connection reports 1005/1006, which can't be sent back.
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.handleSocketGone(ws, null);
  }

  private handleSocketGone(ws: WebSocket, closeCode: number | null): void {
    const attachment = readAttachment(ws);
    if (!attachment) return;
    const now = Date.now();
    if (
      // An assistant socket while the computer is there, or a control socket
      // still leased (one whose lease lapsed went quiet long ago: not a blip).
      (attachment.role === "assistant" && this.hasLeasedControlSocket(now)) ||
      (attachment.role === "control" && now - (attachment.leaseAt ?? 0) <= HOST_LEASE_MS)
    ) {
      this.presence.socketGone(now);
    }
    if (attachment.role === "assistant") {
      // Requests waiting on this socket can't be answered any more: 502 now.
      if (attachment.socketId) this.door.dropSocket(attachment.socketId);
      this.commitAssistantUsage(ws, Date.now(), true);
      return;
    }
    if (attachment.role === "device" && (attachment.pendingMessages ?? 0) > 0) {
      // This socket's tally would vanish with it; commit it now.
      const pending = attachment.pendingMessages ?? 0;
      const now = Date.now();
      this.core.commitUsage(now, { messages: pending, awakeSeconds: 0 });
      ws.serializeAttachment({ ...attachment, pendingMessages: 0 } satisfies SocketAttachment);
      if (this.cachedPendingMessages !== null) {
        this.cachedPendingMessages = Math.max(0, this.cachedPendingMessages - pending);
      }
      this.ctx.waitUntil(this.reportToLedger(pending));
    }
    if (attachment.role === "device" && attachment.pipeId) {
      for (const pipe of this.socketsForPipe(attachment.pipeId, "host-pipe")) {
        pipe.close(1000, "Device disconnected.");
      }
    } else if (attachment.role === "host-pipe" && attachment.pipeId) {
      this.earlyPipeFrames.delete(attachment.pipeId);
      for (const device of this.socketsForPipe(attachment.pipeId, "device")) {
        device.close(
          RELAY_CLOSE_CODE_PEER_UNAVAILABLE,
          "The computer's end of this connection closed.",
        );
      }
    } else if (attachment.role === "control") {
      // Recompute pending awake seconds on next read now that this control socket is gone.
      this.cachedPendingAwakeSeconds = null;
      // A replaced control socket can close after its successor has taken
      // device connections; only the last one going means the host is gone.
      const successor = this.ctx
        .getWebSockets("control")
        .some((socket) => socket !== ws && socket.readyState === WebSocket.OPEN);
      if (!successor) {
        const cleanShutdown = closeCode === 1000 || closeCode === 1001;
        const leased = now - (attachment.leaseAt ?? 0) <= HOST_LEASE_MS;
        if (cleanShutdown || !leased) {
          this.dropHostConnections();
        } else {
          // Abnormal drop while leased (network blip, edge recycle): give the
          // host a short grace window to reconnect before tearing down pipes.
          this.startControlGraceTimer(now);
        }
      }
    }
  }

  override async alarm(): Promise<void> {
    if (!this.core.host()) return;
    const now = Date.now();
    await this.applyEffects(this.core.expireDue(now));
    for (const signInId of this.assistants.expireDue(now)) {
      for (const socket of this.ctx.getWebSockets("assistant")) {
        this.sendAssistant(socket, { type: "signin.gone", signInId, reason: "expired" });
      }
    }
    await this.scheduleDeadlines();
  }

  // ----- helpers ---------------------------------------------------------------

  private accept(
    tags: ReadonlyArray<string>,
    attachment: SocketAttachment,
    _request: Request,
  ): { readonly client: WebSocket; readonly server: WebSocket } {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.serializeAttachment(attachment);
    this.ctx.acceptWebSocket(server, [...tags]);
    return { client, server };
  }

  private liveControlSocket(now: number): WebSocket | null {
    let live: WebSocket | null = null;
    const lapsed: WebSocket[] = [];
    for (const socket of this.ctx.getWebSockets("control")) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const leaseAt = readAttachment(socket)?.leaseAt ?? 0;
      if (now - leaseAt <= HOST_LEASE_MS) {
        if (live === null) live = socket;
      } else {
        lapsed.push(socket);
      }
    }
    for (const socket of lapsed) {
      try {
        socket.close(RELAY_CLOSE_CODE_HOST_OFFLINE, "Host lease lapsed.");
      } catch {
        // Already closing.
      }
    }
    if (live !== null) return live;
    if (lapsed.length > 0) {
      this.dropHostConnections();
    }
    return null;
  }

  private inControlGraceWindow(now: number): boolean {
    return this.controlGraceTimer !== null && now < this.controlGraceUntil;
  }

  private startControlGraceTimer(now: number): void {
    if (this.controlGraceTimer !== null) return;
    this.controlGraceUntil = now + CONTROL_DROP_GRACE_MS;
    this.controlGraceTimer = setTimeout(() => {
      this.controlGraceTimer = null;
      this.controlGraceUntil = 0;
      const live = this.liveControlSocket(Date.now());
      if (live !== null) {
        this.resolveControlWaiters(live);
        return;
      }
      this.dropHostConnections();
    }, CONTROL_DROP_GRACE_MS);
  }

  private clearControlGraceTimer(control: WebSocket | null): void {
    if (this.controlGraceTimer !== null) {
      clearTimeout(this.controlGraceTimer);
      this.controlGraceTimer = null;
      this.controlGraceUntil = 0;
    }
    this.resolveControlWaiters(control);
  }

  private resolveControlWaiters(control: WebSocket | null): void {
    if (this.controlWaiters.size === 0) return;
    const waiters = [...this.controlWaiters.values()];
    this.controlWaiters.clear();
    for (const resolve of waiters) {
      resolve(control);
    }
  }

  private waitForControlReturn(
    deviceId: string,
  ): Promise<WebSocket | "replaced" | "revoked" | null> {
    const existing = this.controlWaiters.get(deviceId);
    if (existing) {
      this.controlWaiters.delete(deviceId);
      existing("replaced");
    }
    if (this.controlWaiters.size >= MAX_CONTROL_RETURN_WAITERS) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      this.controlWaiters.set(deviceId, resolve);
    });
  }

  private dropHostConnections(): void {
    this.clearControlGraceTimer(null);
    for (const reservation of this.reservations.values()) {
      reservation.settle("host-offline");
    }
    // Drop active pipes promptly so connected clients don't wait up to
    // 150 s for their encrypted keepalive watchdog to notice shutdown.
    const pipeIds = new Set<string>();
    for (const socket of this.ctx.getWebSockets()) {
      const att = readAttachment(socket);
      if ((att?.role === "device" || att?.role === "host-pipe") && att.pipeId) {
        pipeIds.add(att.pipeId);
      }
    }
    for (const pipeId of pipeIds) {
      this.closePipe(pipeId, RELAY_CLOSE_CODE_HOST_OFFLINE, "The computer went offline.");
    }
    for (const socket of this.ctx.getWebSockets("assistant")) {
      this.closeAssistantSocket(
        socket,
        RELAY_CLOSE_CODE_HOST_OFFLINE,
        "The computer went offline.",
      );
    }
  }

  /**
   * Whether the computer's control socket is open with a fresh lease, without
   * closing a lapsed one (liveControlSocket does that): the computer is there
   * and only its assistant socket is missing. A sleeping computer's lease has
   * lapsed, so it never counts.
   */
  private hasLeasedControlSocket(now: number): boolean {
    return this.ctx
      .getWebSockets("control")
      .some(
        (socket) =>
          socket.readyState === WebSocket.OPEN &&
          now - (readAttachment(socket)?.leaseAt ?? 0) <= HOST_LEASE_MS,
      );
  }

  private isHostOnline(now: number): boolean {
    return this.liveControlSocket(now) !== null || this.inControlGraceWindow(now);
  }

  private socketsForPipe(pipeId: string, role: SocketRole): WebSocket[] {
    return this.ctx
      .getWebSockets(`pipe:${pipeId}`)
      .filter((socket) => readAttachment(socket)?.role === role);
  }

  private closePipe(pipeId: string, code: number, reason: string): void {
    for (const socket of this.ctx.getWebSockets(`pipe:${pipeId}`)) {
      const role = readAttachment(socket)?.role;
      socket.close(role === "device" ? code : 1000, reason);
    }
  }

  private closeDeviceSockets(deviceId: string, code: number, reason: string): void {
    for (const socket of this.ctx.getWebSockets(`device:${deviceId}`)) {
      const pipeId = readAttachment(socket)?.pipeId;
      socket.close(code, reason);
      if (pipeId) {
        for (const pipe of this.socketsForPipe(pipeId, "host-pipe")) {
          pipe.close(1000, reason);
        }
      }
    }
  }

  private async applyEffects(effects: ReadonlyArray<HostEffect>): Promise<void> {
    const host = this.core.host();
    for (const effect of effects) {
      switch (effect.type) {
        case "watch":
          for (const socket of this.ctx.getWebSockets(`watch:${effect.requestId}`)) {
            this.send(socket, effect.event);
          }
          break;
        case "control":
          for (const socket of this.ctx.getWebSockets("control")) {
            this.send(socket, effect.event);
          }
          break;
        case "release-code":
          if (host) {
            this.ctx.waitUntil(
              this.env.RELAY_CODE_SHARD.getByName(codeShardName(effect.code)).release({
                code: effect.code,
                hostId: host.host_id,
                inviteId: effect.inviteId,
              }),
            );
          }
          break;
        case "close-device": {
          for (const watcher of this.ctx.getWebSockets(`watch-online:${effect.deviceId}`)) {
            this.notifyOnlineWatch(watcher, RELAY_ONLINE_WATCH.revoked);
          }
          this.reservations.get(effect.deviceId)?.settle("revoked");
          const waiting = this.controlWaiters.get(effect.deviceId);
          if (waiting) {
            this.controlWaiters.delete(effect.deviceId);
            waiting("revoked");
          }
          this.closeDeviceSockets(effect.deviceId, effect.code, effect.reason);
          break;
        }
      }
    }
  }

  /** Counts one forwarded frame on its device socket and, per 10 s window, on the control socket. */
  private tallyForwarded(ws: WebSocket, attachment: SocketAttachment, now: number): void {
    const deviceSocket =
      attachment.role === "device"
        ? ws
        : attachment.pipeId
          ? this.socketsForPipe(attachment.pipeId, "device")[0]
          : undefined;
    if (deviceSocket) {
      const deviceAttachment = readAttachment(deviceSocket);
      if (deviceAttachment) {
        deviceSocket.serializeAttachment({
          ...deviceAttachment,
          pendingMessages: (deviceAttachment.pendingMessages ?? 0) + 1,
        } satisfies SocketAttachment);
        if (this.cachedPendingMessages !== null) {
          this.cachedPendingMessages += 1;
        }
      }
    }
    const window = Math.floor(now / AWAKE_WINDOW_MS);
    for (const control of this.ctx.getWebSockets("control")) {
      const controlAttachment = readAttachment(control);
      if (!controlAttachment || controlAttachment.lastAwakeWindow === window) continue;
      const awakeDelta = AWAKE_WINDOW_MS / 1000;
      control.serializeAttachment({
        ...controlAttachment,
        lastAwakeWindow: window,
        pendingAwakeSeconds: (controlAttachment.pendingAwakeSeconds ?? 0) + awakeDelta,
      } satisfies SocketAttachment);
      if (this.cachedPendingAwakeSeconds !== null) {
        this.cachedPendingAwakeSeconds += awakeDelta;
      }
    }
  }

  /** Usage held on live sockets and not yet committed. */
  private pendingUsage(): PendingUsage {
    if (this.cachedPendingMessages !== null && this.cachedPendingAwakeSeconds !== null) {
      return {
        messages: this.cachedPendingMessages,
        awakeSeconds: this.cachedPendingAwakeSeconds,
      };
    }
    let messages = 0;
    let awakeSeconds = 0;
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = readAttachment(socket);
      if (attachment?.role === "device") messages += attachment.pendingMessages ?? 0;
      if (attachment?.role === "control") awakeSeconds += attachment.pendingAwakeSeconds ?? 0;
    }
    this.cachedPendingMessages = messages;
    this.cachedPendingAwakeSeconds = awakeSeconds;
    return { messages, awakeSeconds };
  }

  /** Moves socket tallies into storage (one row write) and reports them to the ledger. */
  private commitPendingUsage(now: number): boolean {
    const pending = this.pendingUsage();
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = readAttachment(socket);
      if (attachment?.role === "device" && (attachment.pendingMessages ?? 0) > 0) {
        socket.serializeAttachment({
          ...attachment,
          pendingMessages: 0,
        } satisfies SocketAttachment);
      }
      if (attachment?.role === "control") {
        socket.serializeAttachment({
          ...attachment,
          pendingAwakeSeconds: 0,
          lastCommitAt: now,
        } satisfies SocketAttachment);
      }
    }
    this.cachedPendingMessages = 0;
    this.cachedPendingAwakeSeconds = 0;
    if (pending.messages === 0 && pending.awakeSeconds === 0) return false;
    this.core.commitUsage(now, pending);
    if (pending.messages > 0) this.ctx.waitUntil(this.reportToLedger(pending.messages));
    return true;
  }

  private isCachedLedgerBusyForDay(now: number): boolean {
    return (
      this.ledgerBusy && this.ledgerCheckedAt > 0 && utcDay(this.ledgerCheckedAt) === utcDay(now)
    );
  }

  private usageSnapshot(now: number): RelayUsageToday {
    this.restoreLedgerAnswer();
    return {
      ...this.core.usage(now, this.pendingUsage()),
      relayBusy: this.isCachedLedgerBusyForDay(now),
    };
  }

  private notifyUsage(now: number): void {
    const event: RelayControlEvent = {
      type: "usage",
      usage: this.usageSnapshot(now),
    };
    for (const socket of this.ctx.getWebSockets("control")) {
      this.send(socket, event);
    }
  }

  private async scheduleDeadlines(): Promise<void> {
    const deadlines = [this.core.nextDeadline(), this.assistants.nextDeadline()].filter(
      (deadline): deadline is number => deadline !== null,
    );
    if (deadlines.length === 0) return;
    const next = Math.min(...deadlines);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > next) {
      await this.ctx.storage.setAlarm(next);
    }
  }

  /**
   * The last known relay-wide answer, refreshed in the background. Forwarding
   * must not wait on the ledger: awaiting another object lets later frames
   * overtake this one.
   */
  private knownRelayBusy(now: number): boolean {
    this.restoreLedgerAnswer();
    if (
      (now - this.ledgerCheckedAt >= LEDGER_BUSY_CACHE_MS ||
        (this.ledgerCheckedAt > 0 && utcDay(this.ledgerCheckedAt) !== utcDay(now))) &&
      !this.ledgerRefreshing
    ) {
      this.ledgerRefreshing = true;
      this.ctx.waitUntil(
        this.isRelayBusy(now).finally(() => {
          this.ledgerRefreshing = false;
        }),
      );
    }
    return this.isCachedLedgerBusyForDay(now);
  }

  private async isRelayBusy(now: number): Promise<boolean> {
    this.restoreLedgerAnswer();
    if (
      now - this.ledgerCheckedAt < LEDGER_BUSY_CACHE_MS &&
      this.ledgerCheckedAt > 0 &&
      utcDay(this.ledgerCheckedAt) === utcDay(now)
    ) {
      return this.ledgerBusy;
    }
    let busy: boolean;
    try {
      busy = await this.env.RELAY_LEDGER.getByName(RELAY_LEDGER_NAME).isBusy();
    } catch {
      // A ledger hiccup must not take devices offline.
      busy = false;
    }
    const finishedAt = Date.now();
    if (utcDay(now) !== utcDay(finishedAt)) return false;
    this.rememberLedgerAnswer(busy, finishedAt);
    return busy;
  }

  /** Picks up the last answer from the control socket after hibernation wiped memory. */
  private restoreLedgerAnswer(): void {
    if (this.ledgerCheckedAt !== 0) return;
    for (const socket of this.ctx.getWebSockets("control")) {
      const attachment = readAttachment(socket);
      if (attachment?.ledgerCheckedAt) {
        this.ledgerBusy = attachment.ledgerBusy ?? false;
        this.ledgerCheckedAt = attachment.ledgerCheckedAt;
        return;
      }
    }
  }

  /**
   * Keeps the ledger's answer where hibernation won't lose it, and when the
   * relay just turned busy, ends the data connections already open.
   */
  private rememberLedgerAnswer(busy: boolean, checkedAt: number): void {
    this.restoreLedgerAnswer();
    if (checkedAt < this.ledgerCheckedAt) return;
    const turnedBusy = busy && !this.isCachedLedgerBusyForDay(checkedAt);
    this.ledgerBusy = busy;
    this.ledgerCheckedAt = checkedAt;
    for (const socket of this.ctx.getWebSockets("control")) {
      const attachment = readAttachment(socket);
      if (attachment) {
        socket.serializeAttachment({
          ...attachment,
          ledgerBusy: busy,
          ledgerCheckedAt: checkedAt,
        } satisfies SocketAttachment);
      }
    }
    if (turnedBusy) {
      for (const socket of this.ctx.getWebSockets()) {
        const pipeId =
          readAttachment(socket)?.role === "device" ? readAttachment(socket)?.pipeId : null;
        if (pipeId) this.closePipe(pipeId, RELAY_CLOSE_CODE_RELAY_BUSY, "The relay is busy.");
      }
      this.notifyUsage(checkedAt);
    }
  }

  private async reportToLedger(messages: number): Promise<void> {
    const startedAt = Date.now();
    try {
      const { busy } = await this.env.RELAY_LEDGER.getByName(RELAY_LEDGER_NAME).report(messages);
      const finishedAt = Date.now();
      if (utcDay(startedAt) !== utcDay(finishedAt)) return;
      this.rememberLedgerAnswer(busy, finishedAt);
    } catch (error) {
      log("warn", "relay ledger report failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async allowControlMessage(): Promise<boolean> {
    try {
      return (
        await this.env.CONTROL_RATE_LIMITER.limit({ key: `control:${this.core.host()?.host_id}` })
      ).success;
    } catch {
      return true;
    }
  }

  private async allowHookAck(): Promise<boolean> {
    try {
      return (
        await this.env.HOOK_ACK_RATE_LIMITER.limit({ key: `hooks:${this.core.host()?.host_id}` })
      ).success;
    } catch {
      return true;
    }
  }

  private async allowPipeRefuse(): Promise<boolean> {
    try {
      return (
        await this.env.HOOK_ACK_RATE_LIMITER.limit({ key: `refuse:${this.core.host()?.host_id}` })
      ).success;
    } catch {
      return true;
    }
  }

  private allowMessageSync(key: string, now: number): boolean {
    return takeFixedWindowQuota(
      this.messageRateWindows,
      key,
      now,
      MESSAGE_RATE_WINDOW_MS,
      MESSAGE_RATE_LIMIT_PER_MINUTE,
    );
  }

  private async allowDeviceConnect(deviceId: string, now: number): Promise<boolean> {
    if (
      !takeFixedWindowQuota(
        this.deviceConnectWindows,
        deviceId,
        now,
        DEVICE_CONNECT_RATE_WINDOW_MS,
        DEVICE_CONNECT_LIMIT_PER_MINUTE,
      )
    ) {
      return false;
    }
    // Persistent fallback so hibernation resets within a minute can't bypass the cap.
    try {
      return (
        await this.env.HOOK_RATE_LIMITER.limit({
          key: `connect:${this.core.host()?.host_id}:${deviceId}`,
        })
      ).success;
    } catch {
      return true;
    }
  }

  private async allowMessage(key: string): Promise<boolean> {
    try {
      return (await this.env.RELAY_MESSAGE_RATE_LIMITER.limit({ key })).success;
    } catch {
      return true;
    }
  }

  private send(ws: WebSocket, event: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const role = readAttachment(ws)?.role;
    // Raw data sockets only ever carry app frames or prefixed control frames.
    const prefix = role === "device" || role === "host-pipe" ? RELAY_RAW_CONTROL_PREFIX : "";
    ws.send(`${prefix}${JSON.stringify(event)}`);
  }
}

interface ControlMessage {
  readonly type?: unknown;
  readonly hostLabel?: unknown;
  readonly pipeId?: unknown;
  readonly reason?: unknown;
  readonly deliveryIds?: unknown;
}

function parseControlMessage(message: string | ArrayBuffer): ControlMessage | null {
  if (typeof message !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(message);
    return typeof parsed === "object" && parsed !== null ? (parsed as ControlMessage) : null;
  } catch {
    return null;
  }
}

function badHostSecret(): Response {
  return json({ error: "Invalid host secret.", code: RELAY_ERROR_BAD_HOST_SECRET }, 401);
}

function assistantsOff(): Response {
  return json(
    { error: "Assistants are turned off on this relay.", code: ASSISTANTS_OFF_CODE },
    503,
  );
}

function hookRefusal(refusal: Extract<HookAdmission, { ok: false }>): HookDeliveryOutcome {
  return refusal.status === 404
    ? { status: 404 }
    : {
        status: 429,
        reason: refusal.reason === "daily-limit" ? "daily-limit" : "queue-full",
        retryAfterSeconds: refusal.retryAfterSeconds ?? 60,
      };
}

function hookRevisionField(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/** A P-256 public key (raw point, base64url) that actually imports. */
async function hookPublicKeyField(value: unknown): Promise<string | null> {
  const text = base64UrlField(value, 200);
  return text && (await decodePublicKey(text)) ? text : null;
}

function parseActiveHooks(
  value: unknown,
): Array<{ readonly hookId: string; readonly keptHeaders: string[] }> | null {
  if (!Array.isArray(value) || value.length > 500) return null;
  const hooks: Array<{ readonly hookId: string; readonly keptHeaders: string[] }> = [];
  for (const item of value) {
    const entry = item as { hookId?: unknown; keptHeaders?: unknown } | null;
    const keptHeaders = parseKeptHeaders(entry?.keptHeaders);
    if (!isHookId(entry?.hookId) || keptHeaders === null) return null;
    hooks.push({ hookId: entry.hookId, keptHeaders });
  }
  return hooks;
}

function readAttachment(ws: WebSocket): SocketAttachment | null {
  try {
    return (ws.deserializeAttachment() as SocketAttachment | undefined) ?? null;
  } catch {
    return null;
  }
}

function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get("Upgrade")?.toLowerCase() === "websocket";
}

function upgradeResponse(client: WebSocket, request: Request): Response {
  const { selectedProtocol } = parseRelayTokenProtocol(
    request.headers.get("Sec-WebSocket-Protocol"),
  );
  const headers = new Headers();
  if (selectedProtocol) {
    headers.set("Sec-WebSocket-Protocol", RELAY_WEBSOCKET_PROTOCOL);
  }
  return new Response(null, { status: 101, webSocket: client, headers });
}

function json(body: unknown, status = 200): Response {
  return createJsonResponse(body, { status });
}

const MAX_ALERTS_IN_FLIGHT = 4;

function alertResult(outcome: RelayDeviceAlertOutcome, retryAfter?: number): Response {
  return json(retryAfter === undefined ? { outcome } : { outcome, retryAfterSeconds: retryAfter });
}

/** A push service's `Retry-After` in seconds (delta form only), capped at an hour. */
function retryAfterSeconds(header: string | null): number | undefined {
  const seconds = header === null ? Number.NaN : Number(header.trim());
  return Number.isInteger(seconds) && seconds >= 0 ? Math.min(seconds, 60 * 60) : undefined;
}

function takeFixedWindowQuota(
  windows: Map<string, { window: number; count: number }>,
  key: string,
  now: number,
  windowMs: number,
  limit: number,
): boolean {
  const window = Math.floor(now / windowMs);
  const entry = windows.get(key);
  if (!entry || entry.window !== window) {
    if (windows.size > 200) {
      for (const [entryKey, value] of windows) {
        if (value.window !== window) windows.delete(entryKey);
      }
    }
    windows.set(key, { window, count: 1 });
    return true;
  }
  entry.count += 1;
  return entry.count <= limit;
}

async function readJson(request: Request): Promise<unknown> {
  return readCappedJson(request, MAX_JSON_BODY_BYTES);
}
