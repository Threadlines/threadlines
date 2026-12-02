// @effect-diagnostics globalDate:off cryptoRandomUUID:off globalConsole:off
import { DurableObject } from "cloudflare:workers";
import type {
  RelayConnectionId,
  RelayConnectionRole,
  RelayForwardedEvent,
  RelayPeerJoinedEvent,
  RelayPeerLeftEvent,
  RelayPeerSummary,
  RelayReadyEvent,
  RelayRenewSessionResult,
  RelaySessionStatusResult,
} from "@threadlines/contracts/relay";
import {
  RELAY_CLOSE_CODE_PEER_UNAVAILABLE,
  RELAY_CLOSE_CODE_REPLACED,
  RELAY_CLOSE_CODE_SESSION_EXPIRED,
  RELAY_RAW_CONTROL_PREFIX,
} from "@threadlines/contracts/relay";
import {
  createJsonResponse,
  isRelayConnectionRole,
  parseBearerToken,
  parseRelayClientMessage,
  parseRelayTokenProtocol,
  RELAY_WEBSOCKET_PROTOCOL,
} from "./protocol.ts";
import { generateToken, sha256Base64Url } from "./crypto.ts";
import { log, loggedPath } from "./log.ts";
import { publicRelayOrigin, type RelayV2Env } from "./v2/env.ts";
import { routeAssistants } from "./v2/assistants/route.ts";
import { routeV2 } from "./v2/routing.ts";

export { RelayHost } from "./v2/RelayHost.ts";
export { RelayCodeShard } from "./v2/RelayCodeShard.ts";
export { RelayLedger } from "./v2/RelayLedger.ts";
export { RelayAssistantSignIn } from "./v2/assistants/RelayAssistantSignIn.ts";

type ThreadlinesRelayEnv = RelayV2Env & {
  readonly THREADLINES_RELAY_SESSION_CREATION_ENABLED: string;
};

interface StoredSessionRow extends Record<string, SqlStorageValue> {
  readonly session_id: string;
  readonly desktop_token_hash: string;
  readonly device_token_hash: string;
  readonly created_at: number;
  readonly expires_at: number;
}

interface InitializeRelaySessionInput {
  readonly sessionId: string;
  readonly desktopTokenHash: string;
  readonly deviceTokenHash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

interface SocketAttachment {
  readonly role: RelayConnectionRole;
  readonly connectionId: string;
  readonly connectedAt: number;
  readonly mode: "envelope" | "raw";
  /** Optional for sockets accepted before the rate-limit rollout. */
  readonly sessionId?: string;
}

const DEFAULT_APP_ORIGIN = "https://app.threadlines.dev";
const DEFAULT_ALLOWED_ORIGINS = [
  DEFAULT_APP_ORIGIN,
  "https://nightly.app.threadlines.dev",
  "http://localhost:5733",
  "http://127.0.0.1:5733",
];
const DEFAULT_SESSION_TTL_SECONDS = 12 * 60 * 60;
const MAX_SESSION_TTL_SECONDS = 24 * 60 * 60;
const MAX_DEVICE_CONNECTIONS = 4;
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export class RelaySession extends DurableObject<ThreadlinesRelayEnv> {
  private schemaReady = false;

  constructor(ctx: DurableObjectState, env: ThreadlinesRelayEnv) {
    super(ctx, env);
    this.schemaReady =
      this.ctx.storage.sql
        .exec<{ readonly name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'relay_sessions'",
        )
        .toArray().length > 0;
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS relay_sessions (
        session_id TEXT PRIMARY KEY,
        desktop_token_hash TEXT NOT NULL,
        device_token_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    this.schemaReady = true;
  }

  async initialize(input: InitializeRelaySessionInput): Promise<void> {
    this.ensureSchema();
    const existing = this.readSession();
    if (existing) {
      throw new Error("Relay session already exists.");
    }

    this.ctx.storage.sql.exec(
      `
        INSERT INTO relay_sessions (
          session_id,
          desktop_token_hash,
          device_token_hash,
          created_at,
          expires_at
        )
        VALUES (?, ?, ?, ?, ?)
      `,
      input.sessionId,
      input.desktopTokenHash,
      input.deviceTokenHash,
      input.createdAt,
      input.expiresAt,
    );
    await this.ctx.storage.setAlarm(input.expiresAt);
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.method === "GET" && new URL(request.url).pathname.endsWith("/status")) {
      return this.handleStatusRequest(request);
    }

    if (request.method === "POST" && new URL(request.url).pathname.endsWith("/renew")) {
      return this.handleRenewRequest(request);
    }

    if (request.method === "DELETE") {
      return this.handleDeleteRequest(request);
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return createJsonResponse({ error: "Expected WebSocket upgrade." }, { status: 400 });
    }

    if (!isAllowedOrigin(request, this.env)) {
      return createJsonResponse({ error: "Origin is not allowed." }, { status: 403 });
    }

    const url = new URL(request.url);
    const role = url.searchParams.get("role");
    if (!isRelayConnectionRole(role)) {
      return createJsonResponse({ error: "Missing or invalid relay role." }, { status: 400 });
    }

    const token = readConnectionToken(request);
    if (!token) {
      return createJsonResponse({ error: "Missing relay token." }, { status: 401 });
    }

    const session = this.readSession();
    if (!session) {
      return createJsonResponse({ error: "Relay session was not found." }, { status: 404 });
    }

    if (session.expires_at <= Date.now()) {
      await this.expireSession("session-expired");
      return createJsonResponse({ error: "Relay session expired." }, { status: 410 });
    }

    const tokenHash = await sha256Base64Url(token);
    const expectedHash =
      role === "desktop" ? session.desktop_token_hash : session.device_token_hash;
    if (tokenHash !== expectedHash) {
      return createJsonResponse({ error: "Invalid relay token." }, { status: 401 });
    }

    if (role === "device" && this.getPeerSummary().deviceCount >= MAX_DEVICE_CONNECTIONS) {
      return createJsonResponse(
        { error: "This relay session already has the maximum number of devices." },
        { status: 429, headers: { "Retry-After": "60" } },
      );
    }

    if (role === "desktop") {
      // A half-dead desktop socket (sleep, network drop) can look OPEN here
      // for minutes. Replace it instead of rejecting the reconnect.
      this.closeConnectedSockets("desktop", "Replaced by a newer desktop connection.");
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const mode = url.searchParams.get("mode") === "raw" ? "raw" : "envelope";
    const attachment: SocketAttachment = {
      role,
      connectionId: crypto.randomUUID(),
      connectedAt: Date.now(),
      mode,
      sessionId: session.session_id,
    };
    server.serializeAttachment(attachment);
    this.ctx.acceptWebSocket(server);

    if (mode === "envelope") {
      this.sendJson(server, {
        version: 1,
        type: "relay.ready",
        sessionId: session.session_id as RelayReadyEvent["sessionId"],
        connectionId: attachment.connectionId as RelayConnectionId,
        role,
        peers: this.getPeerSummary(),
      } satisfies RelayReadyEvent);
      this.broadcastPeerJoined(attachment, server);
    } else if (role === "device") {
      this.notifyRawDesktopsOfDevice("relay.peer-joined", attachment);
    }

    const { selectedProtocol } = parseRelayTokenProtocol(
      request.headers.get("Sec-WebSocket-Protocol"),
    );
    const headers = new Headers();
    if (selectedProtocol) {
      headers.set("Sec-WebSocket-Protocol", RELAY_WEBSOCKET_PROTOCOL);
    }

    return new Response(null, {
      status: 101,
      webSocket: client,
      headers,
    });
  }

  // Browser WebSockets cannot observe handshake failures (404/410/401), so
  // paired devices probe this endpoint to distinguish "desktop offline" from
  // "session gone, re-pair" and render the right reconnect UX.
  private async handleStatusRequest(request: Request): Promise<Response> {
    if (!isAllowedOrigin(request, this.env)) {
      return createJsonResponse({ error: "Origin is not allowed." }, { status: 403 });
    }

    const token = parseBearerToken(request.headers.get("Authorization"));
    if (!token) {
      return createJsonResponse({ error: "Missing relay token." }, { status: 401 });
    }

    const session = this.readSession();
    if (!session) {
      return createJsonResponse({
        exists: false,
        expired: false,
        desktopConnected: false,
      } satisfies RelaySessionStatusResult);
    }

    const tokenHash = await sha256Base64Url(token);
    if (tokenHash !== session.desktop_token_hash && tokenHash !== session.device_token_hash) {
      return createJsonResponse({ error: "Invalid relay token." }, { status: 401 });
    }

    if (session.expires_at <= Date.now()) {
      await this.expireSession("session-expired");
      return createJsonResponse({
        exists: true,
        expired: true,
        desktopConnected: false,
      } satisfies RelaySessionStatusResult);
    }

    return createJsonResponse({
      exists: true,
      expired: false,
      desktopConnected: this.getPeerSummary().desktopConnected,
      expiresAt: new Date(session.expires_at).toISOString(),
    } satisfies RelaySessionStatusResult);
  }

  // Slides the session expiry forward so a phone link stays usable for as
  // long as the desktop keeps renewing it, instead of dying at the original
  // TTL. Desktop-token gated: only the session owner can extend it.
  private async handleRenewRequest(request: Request): Promise<Response> {
    if (!isAllowedOrigin(request, this.env)) {
      return createJsonResponse({ error: "Origin is not allowed." }, { status: 403 });
    }

    const token = parseBearerToken(request.headers.get("Authorization"));
    if (!token) {
      return createJsonResponse({ error: "Missing relay token." }, { status: 401 });
    }

    const session = this.readSession();
    if (!session) {
      return createJsonResponse({ error: "Relay session was not found." }, { status: 404 });
    }

    if (session.expires_at <= Date.now()) {
      await this.expireSession("session-expired");
      return createJsonResponse({ error: "Relay session expired." }, { status: 410 });
    }

    const tokenHash = await sha256Base64Url(token);
    if (tokenHash !== session.desktop_token_hash) {
      return createJsonResponse({ error: "Invalid relay token." }, { status: 401 });
    }

    const expiresAt = Math.max(
      session.expires_at,
      Date.now() + resolveSessionTtlSeconds(this.env) * 1000,
    );
    this.ctx.storage.sql.exec(
      "UPDATE relay_sessions SET expires_at = ? WHERE session_id = ?",
      expiresAt,
      session.session_id,
    );
    await this.ctx.storage.setAlarm(expiresAt);

    return createJsonResponse({
      expiresAt: new Date(expiresAt).toISOString(),
    } satisfies RelayRenewSessionResult);
  }

  // Ends a phone link for good. Updated desktops call this once when they
  // retire their old link, so paired phones see "link no longer works" right
  // away instead of "computer offline" until the session would have expired.
  private async handleDeleteRequest(request: Request): Promise<Response> {
    if (!isAllowedOrigin(request, this.env)) {
      return createJsonResponse({ error: "Origin is not allowed." }, { status: 403 });
    }
    const token = parseBearerToken(request.headers.get("Authorization"));
    if (!token) {
      return createJsonResponse({ error: "Missing relay token." }, { status: 401 });
    }
    const session = this.readSession();
    if (!session) {
      return createJsonResponse({ deleted: false });
    }
    const tokenHash = await sha256Base64Url(token);
    if (tokenHash !== session.desktop_token_hash) {
      return createJsonResponse({ error: "Invalid relay token." }, { status: 401 });
    }
    await this.expireSession("session-deleted");
    return createJsonResponse({ deleted: true });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = readSocketAttachment(ws);
    if (!attachment) {
      this.sendError(ws, "not-authenticated", "This device is not connected to the relay.");
      ws.close(1008, "Missing relay connection.");
      return;
    }

    const sessionId = attachment.sessionId ?? this.readSession()?.session_id;
    if (!sessionId) {
      ws.close(1013, "Relay session unavailable.");
      return;
    }

    let messageAllowed = false;
    try {
      messageAllowed = (
        await this.env.RELAY_MESSAGE_RATE_LIMITER.limit({ key: `session:${sessionId}` })
      ).success;
    } catch (error) {
      log("error", "relay message rate limiter failed", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      ws.close(1013, "Relay rate limiter unavailable.");
      return;
    }
    if (!messageAllowed) {
      log("warn", "relay message rate limit exceeded", {
        sessionId,
        connectionId: attachment.connectionId,
        role: attachment.role,
      });
      ws.close(1013, "Relay message rate limit exceeded.");
      return;
    }

    if (typeof message !== "string") {
      if (attachment.mode === "raw") {
        this.forwardRawMessage(ws, attachment, message);
        return;
      }
      this.sendError(ws, "bad-message", "Relay messages must be JSON text.");
      return;
    }

    if (attachment.mode === "raw") {
      this.forwardRawMessage(ws, attachment, message);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      this.sendError(ws, "bad-message", "Relay message was not valid JSON.");
      return;
    }

    const clientMessage = parseRelayClientMessage(parsed);
    if (!clientMessage) {
      this.sendError(ws, "bad-message", "Relay message shape was not recognized.");
      return;
    }

    if (clientMessage.type === "relay.ping") {
      this.sendJson(ws, { version: 1, type: "relay.pong" });
      return;
    }

    const recipients = this.getRecipients(ws, attachment.role, clientMessage.target);
    if (recipients.length === 0) {
      this.sendError(ws, "peer-unavailable", "The other device is not connected.");
      return;
    }

    const forwarded: RelayForwardedEvent = {
      version: 1,
      type: "relay.forwarded",
      from: attachment.role,
      connectionId: attachment.connectionId as RelayConnectionId,
      payload: clientMessage.payload,
    };
    for (const recipient of recipients) {
      this.sendJson(recipient, forwarded);
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const attachment = readSocketAttachment(ws);
    if (attachment?.mode === "envelope") {
      this.broadcastPeerLeft(attachment, ws);
    }
    if (attachment?.mode === "raw" && attachment.role === "device") {
      this.notifyRawDesktopsOfDevice("relay.peer-left", attachment);
    }
    try {
      ws.close(code, reason);
    } catch {
      // A dropped connection reports 1005/1006, which can't be sent back.
    }
  }

  override async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    const attachment = readSocketAttachment(ws);
    if (attachment?.mode === "raw" && attachment.role === "device") {
      this.notifyRawDesktopsOfDevice("relay.peer-left", attachment);
    }
    log("warn", "relay websocket error", {
      connectionId: attachment?.connectionId,
      role: attachment?.role,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  override async alarm(): Promise<void> {
    await this.expireSession("session-expired");
  }

  private readSession(): StoredSessionRow | null {
    if (!this.schemaReady) {
      return null;
    }
    return (
      this.ctx.storage.sql
        .exec<StoredSessionRow>(
          `
            SELECT
              session_id,
              desktop_token_hash,
              device_token_hash,
              created_at,
              expires_at
            FROM relay_sessions
            LIMIT 1
          `,
        )
        .toArray()[0] ?? null
    );
  }

  private getPeerSummary(): RelayPeerSummary {
    let desktopConnected = false;
    let deviceCount = 0;
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const attachment = readSocketAttachment(socket);
      if (!attachment) continue;
      if (attachment.role === "desktop") {
        desktopConnected = true;
      } else {
        deviceCount += 1;
      }
    }
    return { desktopConnected, deviceCount };
  }

  private getRecipients(
    sender: WebSocket,
    senderRole: RelayConnectionRole,
    target: "desktop" | "devices",
  ): ReadonlyArray<WebSocket> {
    const recipients: WebSocket[] = [];
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === sender || socket.readyState !== WebSocket.OPEN) continue;
      const attachment = readSocketAttachment(socket);
      if (!attachment) continue;
      if (target === "desktop" && attachment.role === "desktop" && senderRole === "device") {
        recipients.push(socket);
      }
      if (target === "devices" && attachment.role === "device" && senderRole === "desktop") {
        recipients.push(socket);
      }
    }
    return recipients;
  }

  private forwardRawMessage(
    sender: WebSocket,
    attachment: SocketAttachment,
    message: string | ArrayBuffer,
  ): void {
    const target = attachment.role === "device" ? "desktop" : "devices";
    const recipients = this.getRecipients(sender, attachment.role, target);
    if (recipients.length === 0) {
      if (attachment.role === "desktop") {
        // Devices resync from a fresh snapshot when they reconnect, so frames
        // sent while no device is connected are dropped. Closing the desktop
        // socket here caused desktop and device reconnect loops to chase each
        // other's backoff windows.
        return;
      }
      sender.close(RELAY_CLOSE_CODE_PEER_UNAVAILABLE, "Relay peer unavailable.");
      return;
    }

    for (const recipient of recipients) {
      recipient.send(message);
    }
  }

  private closeConnectedSockets(role: RelayConnectionRole, reason: string): void {
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (readSocketAttachment(socket)?.role !== role) continue;
      socket.close(RELAY_CLOSE_CODE_REPLACED, reason);
    }
  }

  private notifyRawDesktopsOfDevice(
    type: "relay.peer-joined" | "relay.peer-left",
    attachment: SocketAttachment,
  ): void {
    const event: RelayPeerJoinedEvent | RelayPeerLeftEvent = {
      version: 1,
      type,
      role: attachment.role,
      connectionId: attachment.connectionId as RelayConnectionId,
      peers: this.getPeerSummary(),
    };
    const frame = `${RELAY_RAW_CONTROL_PREFIX}${JSON.stringify(event)}`;
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const recipient = readSocketAttachment(socket);
      if (recipient?.role !== "desktop" || recipient.mode !== "raw") continue;
      socket.send(frame);
    }
  }

  private broadcastPeerJoined(attachment: SocketAttachment, except: WebSocket): void {
    this.broadcastExcept(except, {
      version: 1,
      type: "relay.peer-joined",
      role: attachment.role,
      connectionId: attachment.connectionId as RelayConnectionId,
      peers: this.getPeerSummary(),
    } satisfies RelayPeerJoinedEvent);
  }

  private broadcastPeerLeft(attachment: SocketAttachment, except: WebSocket): void {
    this.broadcastExcept(except, {
      version: 1,
      type: "relay.peer-left",
      role: attachment.role,
      connectionId: attachment.connectionId as RelayConnectionId,
      peers: this.getPeerSummary(),
    } satisfies RelayPeerLeftEvent);
  }

  private broadcastExcept(except: WebSocket, event: unknown): void {
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === except || socket.readyState !== WebSocket.OPEN) continue;
      this.sendJson(socket, event);
    }
  }

  private sendError(
    ws: WebSocket,
    code: "bad-message" | "not-authenticated" | "peer-unavailable" | "session-expired",
    message: string,
  ): void {
    this.sendJson(ws, {
      version: 1,
      type: "relay.error",
      code,
      message,
    });
  }

  private sendJson(ws: WebSocket, event: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }
    ws.send(JSON.stringify(event));
  }

  private async expireSession(reason: string): Promise<void> {
    for (const socket of this.ctx.getWebSockets()) {
      this.sendError(socket, "session-expired", "This relay session has expired.");
      socket.close(RELAY_CLOSE_CODE_SESSION_EXPIRED, reason);
    }
    if (this.schemaReady) {
      this.ctx.storage.sql.exec("DELETE FROM relay_sessions");
    }
    await this.ctx.storage.deleteAlarm();
  }
}

export default {
  async fetch(request: Request, env: ThreadlinesRelayEnv): Promise<Response> {
    const url = new URL(request.url);

    try {
      // The assistants door owns a few paths on its own origin, before v1 and v2.
      const assistantResponse = await routeAssistants(request, env);
      if (assistantResponse) {
        return assistantResponse;
      }
      const v2Response = await routeV2(request, env, resolveAllowedOrigins(env));
      if (v2Response) {
        return v2Response;
      }
    } catch (error) {
      log("error", "relay v2 request failed", {
        path: loggedPath(url.pathname),
        method: request.method,
        error: error instanceof Error ? error.message : String(error),
      });
      return createJsonResponse({ error: "Relay request failed." }, { status: 500 });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(request, env),
      });
    }

    try {
      if (request.method === "GET" && url.pathname === "/health") {
        return withCors(
          request,
          env,
          createJsonResponse({
            ok: true,
            service: "threadlines-relay",
          }),
        );
      }

      if (request.method === "POST" && url.pathname === "/v1/sessions") {
        if (!isSessionCreationEnabled(env)) {
          return withCors(
            request,
            env,
            createJsonResponse(
              { error: "Relay session creation is temporarily unavailable." },
              { status: 503 },
            ),
          );
        }

        const rateLimitKey = request.headers.get("CF-Connecting-IP")?.trim() || "unknown";
        const creationAllowed = await env.SESSION_CREATE_RATE_LIMITER.limit({
          key: `create:${rateLimitKey}`,
        });
        if (!creationAllowed.success) {
          log("warn", "relay session creation rate limit exceeded", {
            colo: request.cf?.colo,
          });
          return withCors(
            request,
            env,
            createJsonResponse(
              { error: "Too many relay sessions were created. Try again in a minute." },
              { status: 429, headers: { "Retry-After": "60" } },
            ),
          );
        }
        return withCors(request, env, await createRelaySession(request, env));
      }

      const connectMatch = /^\/v1\/sessions\/([^/]+)\/connect$/u.exec(url.pathname);
      if (request.method === "GET" && connectMatch) {
        const sessionId = connectMatch[1];
        if (!sessionId || !SESSION_ID_PATTERN.test(sessionId)) {
          return createJsonResponse({ error: "Invalid relay session." }, { status: 400 });
        }
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          return createJsonResponse({ error: "Expected WebSocket upgrade." }, { status: 400 });
        }
        if (!isAllowedOrigin(request, env)) {
          return createJsonResponse({ error: "Origin is not allowed." }, { status: 403 });
        }
        if (!isRelayConnectionRole(url.searchParams.get("role"))) {
          return createJsonResponse({ error: "Missing or invalid relay role." }, { status: 400 });
        }
        if (!readConnectionToken(request)) {
          return createJsonResponse({ error: "Missing relay token." }, { status: 401 });
        }
        const stub = env.RELAY_SESSION.getByName(sessionId);
        return stub.fetch(request);
      }

      const statusMatch = /^\/v1\/sessions\/([^/]+)\/status$/u.exec(url.pathname);
      if (request.method === "GET" && statusMatch) {
        const sessionId = statusMatch[1];
        if (!sessionId || !SESSION_ID_PATTERN.test(sessionId)) {
          return withCors(
            request,
            env,
            createJsonResponse({ error: "Invalid relay session." }, { status: 400 }),
          );
        }
        if (!isAllowedOrigin(request, env)) {
          return withCors(
            request,
            env,
            createJsonResponse({ error: "Origin is not allowed." }, { status: 403 }),
          );
        }
        if (!parseBearerToken(request.headers.get("Authorization"))) {
          return withCors(
            request,
            env,
            createJsonResponse({ error: "Missing relay token." }, { status: 401 }),
          );
        }
        const stub = env.RELAY_SESSION.getByName(sessionId);
        return withCors(request, env, await stub.fetch(request));
      }

      const deleteMatch = /^\/v1\/sessions\/([^/]+)$/u.exec(url.pathname);
      if (request.method === "DELETE" && deleteMatch) {
        const sessionId = deleteMatch[1];
        if (!sessionId || !SESSION_ID_PATTERN.test(sessionId)) {
          return withCors(
            request,
            env,
            createJsonResponse({ error: "Invalid relay session." }, { status: 400 }),
          );
        }
        if (!isAllowedOrigin(request, env)) {
          return withCors(
            request,
            env,
            createJsonResponse({ error: "Origin is not allowed." }, { status: 403 }),
          );
        }
        if (!parseBearerToken(request.headers.get("Authorization"))) {
          return withCors(
            request,
            env,
            createJsonResponse({ error: "Missing relay token." }, { status: 401 }),
          );
        }
        const stub = env.RELAY_SESSION.getByName(sessionId);
        return withCors(request, env, await stub.fetch(request));
      }

      const renewMatch = /^\/v1\/sessions\/([^/]+)\/renew$/u.exec(url.pathname);
      if (request.method === "POST" && renewMatch) {
        const sessionId = renewMatch[1];
        if (!sessionId || !SESSION_ID_PATTERN.test(sessionId)) {
          return withCors(
            request,
            env,
            createJsonResponse({ error: "Invalid relay session." }, { status: 400 }),
          );
        }
        if (!isAllowedOrigin(request, env)) {
          return withCors(
            request,
            env,
            createJsonResponse({ error: "Origin is not allowed." }, { status: 403 }),
          );
        }
        if (!parseBearerToken(request.headers.get("Authorization"))) {
          return withCors(
            request,
            env,
            createJsonResponse({ error: "Missing relay token." }, { status: 401 }),
          );
        }
        const stub = env.RELAY_SESSION.getByName(sessionId);
        return withCors(request, env, await stub.fetch(request));
      }

      return withCors(request, env, createJsonResponse({ error: "Not found." }, { status: 404 }));
    } catch (error) {
      log("error", "relay request failed", {
        path: loggedPath(url.pathname),
        method: request.method,
        error: error instanceof Error ? error.message : String(error),
      });
      return withCors(
        request,
        env,
        createJsonResponse({ error: "Relay request failed." }, { status: 500 }),
      );
    }
  },
};

async function createRelaySession(request: Request, env: ThreadlinesRelayEnv): Promise<Response> {
  const createdAt = Date.now();
  const expiresAt = createdAt + resolveSessionTtlSeconds(env) * 1000;
  const sessionId = crypto.randomUUID();
  const desktopToken = generateToken();
  const deviceToken = generateToken();
  const relayOrigin = publicRelayOrigin(request, env);
  const stub = env.RELAY_SESSION.getByName(sessionId);

  await stub.initialize({
    sessionId,
    desktopTokenHash: await sha256Base64Url(desktopToken),
    deviceTokenHash: await sha256Base64Url(deviceToken),
    createdAt,
    expiresAt,
  });

  const desktopSocketUrl = buildSocketUrl(relayOrigin, sessionId, "desktop");
  const deviceSocketUrl = buildSocketUrl(relayOrigin, sessionId, "device");
  const pairingUrl = buildPairingUrl(resolveAppOrigin(env), relayOrigin, sessionId, deviceToken);

  return createJsonResponse(
    {
      sessionId,
      desktopToken,
      deviceToken,
      expiresAt: new Date(expiresAt).toISOString(),
      desktopSocketUrl,
      deviceSocketUrl,
      pairingUrl,
    },
    { status: 201 },
  );
}

function readConnectionToken(request: Request): string | null {
  const protocolToken = parseRelayTokenProtocol(
    request.headers.get("Sec-WebSocket-Protocol"),
  ).token;
  return protocolToken;
}

function readSocketAttachment(ws: WebSocket): SocketAttachment | null {
  try {
    const value = ws.deserializeAttachment() as SocketAttachment | undefined;
    return value ?? null;
  } catch {
    return null;
  }
}

function buildSocketUrl(relayOrigin: string, sessionId: string, role: RelayConnectionRole): string {
  const url = new URL(`/v1/sessions/${encodeURIComponent(sessionId)}/connect`, relayOrigin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("role", role);
  return url.toString();
}

function buildPairingUrl(
  appOrigin: string,
  relayOrigin: string,
  sessionId: string,
  deviceToken: string,
): string {
  const url = new URL("/pair", appOrigin);
  url.searchParams.set("relay", relayOrigin);
  url.searchParams.set("session", sessionId);
  url.hash = `token=${encodeURIComponent(deviceToken)}`;
  return url.toString();
}

function resolveAppOrigin(env: ThreadlinesRelayEnv): string {
  return env.THREADLINES_APP_ORIGIN?.trim() || DEFAULT_APP_ORIGIN;
}

function resolveAllowedOrigins(env: ThreadlinesRelayEnv): ReadonlySet<string> {
  const configured = env.THREADLINES_ALLOWED_ORIGINS?.trim();
  const origins = configured
    ? configured
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean)
    : DEFAULT_ALLOWED_ORIGINS;
  return new Set(origins);
}

function isAllowedOrigin(request: Request, env: ThreadlinesRelayEnv): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) {
    return true;
  }
  return resolveAllowedOrigins(env).has(origin);
}

function corsHeaders(request: Request, env: ThreadlinesRelayEnv): Headers {
  const headers = new Headers();
  const origin = request.headers.get("Origin");
  if (origin && resolveAllowedOrigins(env).has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
  }
  headers.set("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Authorization,Content-Type");
  return headers;
}

function withCors(request: Request, env: ThreadlinesRelayEnv, response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of corsHeaders(request, env)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function resolveSessionTtlSeconds(env: ThreadlinesRelayEnv): number {
  const value = Number(env.THREADLINES_RELAY_SESSION_TTL_SECONDS ?? DEFAULT_SESSION_TTL_SECONDS);
  if (!Number.isFinite(value) || value <= 0) {
    return DEFAULT_SESSION_TTL_SECONDS;
  }
  return Math.min(Math.floor(value), MAX_SESSION_TTL_SECONDS);
}

function isSessionCreationEnabled(env: ThreadlinesRelayEnv): boolean {
  const configured = env.THREADLINES_RELAY_SESSION_CREATION_ENABLED?.trim().toLowerCase();
  return configured !== "false" && configured !== "0" && configured !== "off";
}
