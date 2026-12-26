import {
  RELAY_HEARTBEAT_PING_FRAME,
  RELAY_HEARTBEAT_PONG_FRAME,
  RELAY_RAW_CONTROL_PREFIX,
} from "@threadlines/contracts/relay";

import {
  binaryFrameBytes,
  decodePublicKey,
  decodeSecureCapabilities,
  encodeSecureCapabilities,
  fromUtf8,
  handshakeFrame,
  kkMessageLength,
  loadStoredKeyPair,
  type NoiseKeyPair,
  readHandshakeFrame,
  SECURE_APP_BATCH_MAX_BYTES,
  SECURE_CAP_APP_BATCH,
  SECURE_CONFIRM_PROBE,
  SECURE_CONFIRM_SESSION,
  SECURE_RECORD_ACK,
  SECURE_RECORD_APP,
  SECURE_RECORD_CONFIRM,
  SECURE_RECORD_KEEPALIVE,
  SECURE_RELAY_APP_BATCH_WINDOW_MS,
  type SecureTransport,
  securePrologue,
  SecureStream,
  startKKInitiator,
  type StoredKeyPair,
} from "./relaySecure.ts";

/**
 * The device side of an end-to-end encrypted "Connect a device" connection,
 * shared by the web app (wrapped as a WebSocket look-alike) and the server
 * (computer links, where this server is a device of another computer). It
 * uses only the global WebSocket and WebCrypto: no DOM event classes, no
 * `location`, so it runs in Node and browsers alike.
 */

/** How a "Connect a device" connection can reach its computer right now. */
export interface SecureRelayTarget {
  readonly hostId: string;
  readonly deviceId: string;
  readonly hostPublicKey: string;
  readonly deviceKey: StoredKeyPair;
  readonly directRoutes: ReadonlyArray<string>;
  /** Null while the relay route is on hold (daily limit, relay busy). */
  readonly relay: { readonly url: string; readonly protocols: ReadonlyArray<string> } | null;
}

export type SecureRoute = "direct" | "relay";

/** Closes a connection that stopped hearing from its computer. */
export const SECURE_CLOSE_CODE_STALE = 4101;
/** Closes a connection whose far end broke the protocol (bad frame, failed handshake). */
export const SECURE_CLOSE_CODE_PROTOCOL = 4102;
/** No route worked and the relay is on hold. */
export const SECURE_CLOSE_CODE_NO_ROUTE = 4103;

/** Head-start given to direct routes before also dialing the relay concurrently. */
const DIRECT_HEAD_START_MS = 250;
const DIRECT_BUDGET_MS = 1_500;
/** Budget for direct routes when the relay is held and has no fallback. */
const DIRECT_ONLY_TIMEOUT_MS = DIRECT_BUDGET_MS * 2;
const RELAY_HANDSHAKE_TIMEOUT_MS = 15_000;
/** Above relay handshake and direct budget; passed to effect's socket as its open timeout. */
export const SECURE_OPEN_TIMEOUT_MS = 20_000;
const KEEPALIVE_AFTER_MS = 60_000;
const KEEPALIVE_RESPONSE_TIMEOUT_MS = 30_000;
const WATCHDOG_INTERVAL_MS = 15_000;
/** Pauses multi-chunk uploads once the socket holds this much so heartbeats can slip through. */
const SEND_BUFFER_HIGH_WATER_BYTES = 1024 * 1024;
const SEND_BUFFER_POLL_MS = 40;
/** Cap on how long a graceful local close waits for queued outbound records to flush. */
const GRACEFUL_CLOSE_FLUSH_TIMEOUT_MS = 2_000;

const PRIVATE_IPV4_PATTERN = /^(?:10\.\d+|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d+\.\d+$/u;

/**
 * Whether a route is plain `ws://` to a private IPv4 address (RFC 1918), the
 * one kind a browser lets an https page open once the user allows it. Names,
 * public addresses and Tailscale's own range stay out. The computer sends the
 * whole address, so the path is checked too: a route can't aim a request at
 * something else on this device's network, such as a router's settings page.
 */
export function isLocalNetworkRoute(route: string): boolean {
  try {
    const { protocol, hostname, pathname } = new URL(route);
    return (
      protocol === "ws:" &&
      PRIVATE_IPV4_PATTERN.test(hostname) &&
      pathname.startsWith("/relay/direct/")
    );
  } catch {
    return false;
  }
}

/**
 * Direct routes a page can use. An https page can't open `ws://` (mixed
 * content), except to a private address once the user allowed local network
 * access. A server passes its own `http:` and keeps every route.
 */
export function usableDirectRoutes(
  routes: ReadonlyArray<string>,
  pageProtocol: string,
  localNetworkAllowed = false,
): ReadonlyArray<string> {
  return routes.filter(
    (route) =>
      pageProtocol !== "https:" ||
      route.startsWith("wss:") ||
      (localNetworkAllowed && isLocalNetworkRoute(route)),
  );
}

/** A route closed before or during the handshake; keeps the far end's close code. */
export class SecureLinkClosedError extends Error {
  readonly code: number;
  readonly reason: string;

  constructor(code: number, reason: string) {
    super(reason || `Closed (${code}).`);
    this.code = code;
    this.reason = reason;
  }
}

/** A route could not be reached or timed out before completing the handshake. */
class SecureLinkUnreachableError extends Error {}

const ERROR_CLOSE_FALLBACK_MS = 50;

interface CloseDetails {
  readonly code: number;
  readonly reason: string;
}

function closeDetails(event: unknown): CloseDetails {
  const candidate = event as { readonly code?: unknown; readonly reason?: unknown } | null;
  return {
    code: typeof candidate?.code === "number" ? candidate.code : 1006,
    reason: typeof candidate?.reason === "string" ? candidate.reason : "",
  };
}

interface LinkHandlers {
  readonly onFrame: (frame: Uint8Array) => void;
  readonly onText: (text: string) => void;
  readonly onClose: (details: CloseDetails) => void;
}

interface Link {
  readonly url: string;
  readonly socket: WebSocket;
  readonly via: SecureRoute;
  readonly transport: SecureTransport;
  /** Closes the underlying socket quietly (used for losing race candidates). */
  readonly close: () => void;
  /**
   * Hands the link to its owner and flushes any frames or close event that
   * arrived between handshake completion and hand-off. Returns false if the
   * socket had already closed (after invoking `handlers.onClose`).
   */
  readonly attach: (handlers: LinkHandlers) => boolean;
}

function closeSocketQuietly(socket: WebSocket): void {
  if (socket.readyState >= WebSocket.CLOSING) return;
  try {
    socket.close(1000);
  } catch {
    // Already closing.
  }
}

/**
 * Opens one route and runs the device side of the Noise KK handshake on it.
 * Resolves with the open socket and transport, or rejects (closing the socket)
 * on timeout, abort, or any handshake failure. A rejection caused by the far
 * end closing is a {@link SecureLinkClosedError}, so relay close codes survive.
 */
function openLink(input: {
  readonly url: string;
  readonly protocols?: ReadonlyArray<string>;
  readonly via: SecureRoute;
  readonly keyPair: NoiseKeyPair;
  readonly hostPublicKey: Uint8Array;
  readonly prologue: Uint8Array;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}): Promise<Link> {
  return new Promise<Link>((resolve, reject) => {
    if (input.signal.aborted) {
      reject(new Error("Aborted."));
      return;
    }
    let socket: WebSocket;
    try {
      socket = input.protocols
        ? new WebSocket(input.url, [...input.protocols])
        : new WebSocket(input.url);
    } catch (error) {
      reject(error);
      return;
    }
    socket.binaryType = "arraybuffer";
    let phase: "handshake" | "finishing" | "ready" | "failed" = "handshake";
    let ready: Link | null = null;
    let owner: LinkHandlers | null = null;
    let closedAfterReady: CloseDetails | null = null;
    let initiator: Awaited<ReturnType<typeof startKKInitiator>> | null = null;
    let closedBy: SecureLinkClosedError | null = null;
    let errorTimer: ReturnType<typeof setTimeout> | null = null;
    const early: Array<Uint8Array> = [];
    const earlyText: Array<string> = [];

    const fail = (reason: unknown) => {
      if (phase === "ready" || phase === "failed") return;
      phase = "failed";
      clearTimeout(timer);
      if (errorTimer !== null) {
        clearTimeout(errorTimer);
        errorTimer = null;
      }
      input.signal.removeEventListener("abort", onAbort);
      closeSocketQuietly(socket);
      reject(closedBy ?? reason);
    };
    const timer = setTimeout(
      () => fail(new SecureLinkUnreachableError("Timed out.")),
      input.timeoutMs,
    );
    const onAbort = () => fail(new Error("Aborted."));
    input.signal.addEventListener("abort", onAbort);

    socket.addEventListener("open", () => {
      void (async () => {
        try {
          initiator = await startKKInitiator({
            staticKeyPair: input.keyPair,
            remoteStaticPublicKey: input.hostPublicKey,
            prologue: input.prologue,
          });
          const message1 = await initiator.writeMessage1();
          if (phase === "handshake" && socket.readyState === WebSocket.OPEN) {
            socket.send(handshakeFrame(message1));
          }
        } catch (error) {
          fail(error);
        }
      })();
    });
    socket.addEventListener("message", (event: { readonly data: unknown }) => {
      if (typeof event.data === "string") {
        if (ready) {
          if (owner) owner.onText(event.data);
          else earlyText.push(event.data);
        } else if (
          input.via !== "relay" ||
          (event.data !== RELAY_HEARTBEAT_PONG_FRAME &&
            !event.data.startsWith(RELAY_RAW_CONTROL_PREFIX))
        ) {
          fail(new Error("Unexpected plaintext."));
        }
        return;
      }
      const frame = binaryFrameBytes(event.data);
      if (!frame) return;
      if (ready) {
        if (owner) owner.onFrame(frame);
        else early.push(frame);
        return;
      }
      if (phase === "finishing") {
        early.push(frame);
        return;
      }
      const reply = readHandshakeFrame(frame, kkMessageLength());
      if (phase !== "handshake" || !reply || !initiator) {
        fail(new Error("Bad handshake."));
        return;
      }
      phase = "finishing";
      void initiator.readMessage2(reply).then(
        ({ transport }) => {
          if (phase !== "finishing") return;
          if (input.signal.aborted) {
            fail(new Error("Aborted."));
            return;
          }
          phase = "ready";
          clearTimeout(timer);
          if (errorTimer !== null) {
            clearTimeout(errorTimer);
            errorTimer = null;
          }
          input.signal.removeEventListener("abort", onAbort);
          ready = {
            url: input.url,
            socket,
            via: input.via,
            transport,
            close: () => closeSocketQuietly(socket),
            attach: (handlers) => {
              if (closedAfterReady !== null || socket.readyState >= WebSocket.CLOSING) {
                handlers.onClose(closedAfterReady ?? { code: 1006, reason: "" });
                return false;
              }
              owner = handlers;
              for (const text of earlyText.splice(0)) {
                if (closedAfterReady !== null) break;
                handlers.onText(text);
              }
              for (const queued of early.splice(0)) {
                if (closedAfterReady !== null) break;
                handlers.onFrame(queued);
              }
              return closedAfterReady === null;
            },
          };
          resolve(ready);
        },
        (error: unknown) => fail(error),
      );
    });
    socket.addEventListener("close", (event: unknown) => {
      const details = closeDetails(event);
      closedBy = new SecureLinkClosedError(details.code, details.reason);
      if (ready) {
        closedAfterReady = details;
        owner?.onClose(details);
      } else {
        fail(closedBy);
      }
    });
    socket.addEventListener("error", () => {
      if (ready || phase === "failed" || errorTimer !== null) return;
      // Stop the handshake deadline so it cannot preempt the short grace
      // window waiting for the paired `close` event's real close code.
      clearTimeout(timer);
      errorTimer = setTimeout(() => {
        errorTimer = null;
        fail(new SecureLinkUnreachableError("Couldn't connect."));
      }, ERROR_CLOSE_FALLBACK_MS);
    });
  });
}

/** Links a child AbortController to an optional parent signal; returns a cleanup callback. */
function linkAbortSignal(
  parentSignal: AbortSignal | undefined,
  controller: AbortController,
): () => void {
  if (!parentSignal) return () => undefined;
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
    return () => undefined;
  }
  const onAbort = () => controller.abort(parentSignal.reason);
  parentSignal.addEventListener("abort", onAbort, { once: true });
  return () => parentSignal.removeEventListener("abort", onAbort);
}

/** The first link to succeed; losers (including simultaneous winners) are aborted and closed. */
async function firstLink(
  attempts: ReadonlyArray<(signal: AbortSignal) => Promise<Link>>,
  parentSignal?: AbortSignal,
): Promise<Link> {
  const controller = new AbortController();
  const unlink = linkAbortSignal(parentSignal, controller);
  let winner: Link | null = null;
  try {
    const raced = attempts.map((attempt) =>
      attempt(controller.signal).then((link) => {
        if (winner !== null) {
          link.close();
          throw new Error("Lost link race.");
        }
        winner = link;
        controller.abort();
        return link;
      }),
    );
    // Prevent unhandled rejections from losing branches after Promise.any settles.
    for (const branch of raced) {
      void branch.catch(() => undefined);
    }
    return await Promise.any(raced);
  } finally {
    controller.abort();
    unlink();
  }
}

/**
 * Checks whether any direct route reaches the computer right now, without
 * opening a session there. Returns the route that answered, or null.
 */
export async function probeDirectRoutes(
  target: SecureRelayTarget,
  pageProtocol: string,
  signal?: AbortSignal,
  timeoutMs: number = DIRECT_ONLY_TIMEOUT_MS,
  localNetworkAllowed = false,
): Promise<string | null> {
  const routes = usableDirectRoutes(target.directRoutes, pageProtocol, localNetworkAllowed);
  const hostPublicKey = await decodePublicKey(target.hostPublicKey);
  if (routes.length === 0 || !hostPublicKey) return null;
  const keyPair = await loadStoredKeyPair(target.deviceKey);
  const prologue = securePrologue(target.hostId, target.deviceId);
  const winner = await firstLink(
    routes.map(
      (url) => (attemptSignal: AbortSignal) =>
        openLink({
          url,
          via: "direct",
          keyPair,
          hostPublicKey,
          prologue,
          timeoutMs,
          signal: attemptSignal,
        }),
    ),
    signal,
  ).catch(() => null);
  if (!winner) return null;
  // The computer acks a probe and closes; it never opens a session for one.
  return new Promise((resolve) => {
    let settled = false;
    let answered = false;
    const finishProbe = () => {
      if (settled) return;
      settled = true;
      clearTimeout(closeTimer);
      resolve(answered ? winner.url : null);
    };
    const stream = new SecureStream({
      transport: winner.transport,
      sendFrame: (frame) => {
        if (winner.socket.readyState !== WebSocket.OPEN) return;
        try {
          winner.socket.send(frame);
        } catch {
          winner.close();
        }
      },
      onRecord: (type) => {
        answered = type === SECURE_RECORD_ACK;
        winner.close();
      },
      onError: () => winner.close(),
    });
    const closeTimer = setTimeout(() => {
      winner.close();
      finishProbe();
    }, DIRECT_ONLY_TIMEOUT_MS);
    const attached = winner.attach({
      onFrame: (frame) => stream.receiveFrame(frame),
      onText: () => undefined,
      onClose: () => finishProbe(),
    });
    if (!attached) {
      finishProbe();
      return;
    }
    stream.sendRecord(SECURE_RECORD_CONFIRM, new Uint8Array([SECURE_CONFIRM_PROBE]));
  });
}

/** What a {@link SecureChannel} tells its owner. Each is called at most once, except messages. */
export interface SecureChannelHandlers {
  readonly onOpen: (route: SecureRoute) => void;
  readonly onMessage: (text: string) => void;
  /**
   * Fires on any decrypted record from the computer itself (RPC replies,
   * keepalive acks, direct heartbeats), never on plaintext relay edge pongs.
   */
  readonly onHostActivity?: () => void;
  /** The channel ended (or never opened); `code` is the far end's or one of the SECURE_CLOSE_CODE_*. */
  readonly onClose: (code: number, reason: string) => void;
}

export interface SecureChannelOptions {
  readonly resolveTarget: () => Promise<SecureRelayTarget>;
  /** The page's protocol (browsers), or `http:` on a server: see usableDirectRoutes. */
  readonly pageProtocol: string;
  /** Read once the target is resolved, so an answer that arrives meanwhile counts. */
  readonly localNetworkAllowed?: () => boolean;
  readonly handlers: SecureChannelHandlers;
  /** Override for the direct-route head-start before also dialing the relay (defaults to 250ms). */
  readonly directHeadStartMs?: number;
}

export const SECURE_CHANNEL_CONNECTING = 0;
export const SECURE_CHANNEL_OPEN = 1;
export const SECURE_CHANNEL_CLOSING = 2;
export const SECURE_CHANNEL_CLOSED = 3;

/**
 * Races direct routes with a short head-start before also starting the relay.
 * Whichever finishes first wins and aborts the other; if both fail, the relay's
 * error is preserved so close codes like 4003/4004/4006 reach the caller.
 */
async function raceDirectAndRelay(input: {
  readonly direct: ReadonlyArray<string>;
  readonly relay: NonNullable<SecureRelayTarget["relay"]>;
  readonly common: {
    readonly keyPair: NoiseKeyPair;
    readonly hostPublicKey: Uint8Array;
    readonly prologue: Uint8Array;
  };
  readonly parentSignal: AbortSignal;
  readonly directHeadStartMs?: number;
}): Promise<Link> {
  const controller = new AbortController();
  const unlink = linkAbortSignal(input.parentSignal, controller);
  let winner: Link | null = null;

  const claimWinner = (link: Link): Link => {
    if (winner !== null) {
      link.close();
      throw new Error("Lost link race.");
    }
    winner = link;
    controller.abort();
    return link;
  };

  try {
    const directState: {
      outcome: { readonly ok: true; readonly link: Link } | { readonly ok: false } | null;
    } = { outcome: null };
    const directPromise = firstLink(
      input.direct.map(
        (url) => (signal: AbortSignal) =>
          openLink({
            ...input.common,
            url,
            via: "direct",
            timeoutMs: DIRECT_BUDGET_MS,
            signal,
          }),
      ),
      controller.signal,
    ).then(
      (link) => {
        const claimed = claimWinner(link);
        directState.outcome = { ok: true, link: claimed };
        return claimed;
      },
      (error: unknown) => {
        directState.outcome = { ok: false };
        throw error;
      },
    );
    void directPromise.catch(() => undefined);

    // Give direct routes a short head-start so fast LAN/Tailscale wins without
    // waking the relay, while off-LAN clients don't stall for the full budget.
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(headStartTimer);
        controller.signal.removeEventListener("abort", done);
        resolve();
      };
      const headStartTimer = setTimeout(done, input.directHeadStartMs ?? DIRECT_HEAD_START_MS);
      if (controller.signal.aborted) {
        done();
        return;
      }
      controller.signal.addEventListener("abort", done, { once: true });
      void directPromise.then(done, done);
    });

    if (directState.outcome !== null && directState.outcome.ok) {
      return directState.outcome.link;
    }
    if (input.parentSignal.aborted) {
      throw new Error("Aborted.");
    }

    const startRelay = () =>
      openLink({
        ...input.common,
        url: input.relay.url,
        protocols: input.relay.protocols,
        via: "relay",
        timeoutMs: RELAY_HANDSHAKE_TIMEOUT_MS,
        signal: controller.signal,
      }).then(claimWinner);

    if (directState.outcome !== null) {
      return await startRelay();
    }

    let relayError: unknown = null;
    const relayPromise = startRelay().catch((error: unknown) => {
      relayError = error;
      throw error;
    });
    void relayPromise.catch(() => undefined);

    try {
      return await Promise.any([directPromise, relayPromise]);
    } catch (aggregate) {
      if (relayError !== null) {
        throw relayError;
      }
      throw aggregate;
    }
  } finally {
    controller.abort();
    unlink();
  }
}

/**
 * One end-to-end encrypted connection to a computer. It gives direct routes a
 * short head-start before racing the relay concurrently, runs the Noise KK
 * handshake with the key pinned at pairing, and only then reports open. App
 * text is encrypted both ways; on the relay route the RPC heartbeat stays
 * plaintext so the relay's edge can answer it without waking up, and an
 * encrypted keepalive proves the computer itself is still there.
 */
export class SecureChannel {
  readyState: number = SECURE_CHANNEL_CONNECTING;
  private link: Link | null = null;
  private stream: SecureStream | null = null;
  private readonly abort = new AbortController();
  private lastAuthenticatedAt = 0;
  private lastWatchdogTickAt = 0;
  private keepaliveQueued = false;
  private keepaliveSentAt = 0;
  private keepaliveGraceSent = false;
  private capabilitiesSent = false;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private gracefulCloseTimer: ReturnType<typeof setTimeout> | null = null;
  private closeReported = false;
  private readonly options: SecureChannelOptions;

  constructor(options: SecureChannelOptions) {
    this.options = options;
    void this.connect();
  }

  /** The route this channel ended up on, once open. */
  get route(): SecureRoute | null {
    return this.link?.via ?? null;
  }

  get bufferedAmount(): number {
    return this.link?.socket.bufferedAmount ?? 0;
  }

  /**
   * Sends an encrypted keepalive to verify the computer itself is answering
   * (for example on browser resume), if the channel has been quiet at least
   * `minQuietMs` and no keepalive is already in flight.
   */
  probeLiveness(minQuietMs = 0): void {
    if (
      this.readyState !== SECURE_CHANNEL_OPEN ||
      !this.stream ||
      this.keepaliveQueued ||
      this.keepaliveSentAt > 0
    ) {
      return;
    }
    const now = Date.now();
    if (now - this.lastAuthenticatedAt < minQuietMs) return;
    this.sendKeepalive();
  }

  private async connect(): Promise<void> {
    let target: SecureRelayTarget;
    let keyPair: NoiseKeyPair;
    let hostPublicKey: Uint8Array | null;
    try {
      target = await this.options.resolveTarget();
      keyPair = await loadStoredKeyPair(target.deviceKey);
      hostPublicKey = await decodePublicKey(target.hostPublicKey);
    } catch {
      this.finish(
        SECURE_CLOSE_CODE_PROTOCOL,
        "This computer's keys are missing. Connect it again.",
      );
      return;
    }
    if (!hostPublicKey) {
      this.finish(
        SECURE_CLOSE_CODE_PROTOCOL,
        "This computer's keys are missing. Connect it again.",
      );
      return;
    }
    if (this.abort.signal.aborted) return;
    const prologue = securePrologue(target.hostId, target.deviceId);
    const common = { keyPair, hostPublicKey, prologue };

    let link: Link | null = null;
    const direct = usableDirectRoutes(
      target.directRoutes,
      this.options.pageProtocol,
      this.options.localNetworkAllowed?.(),
    );
    if (direct.length > 0 && target.relay) {
      try {
        link = await raceDirectAndRelay({
          direct,
          relay: target.relay,
          common,
          parentSignal: this.abort.signal,
          ...(this.options.directHeadStartMs !== undefined
            ? { directHeadStartMs: this.options.directHeadStartMs }
            : {}),
        });
      } catch (error) {
        if (this.abort.signal.aborted) return;
        this.finishFromRelayError(error);
        return;
      }
    } else if (direct.length > 0) {
      link = await firstLink(
        direct.map(
          (url) => (signal: AbortSignal) =>
            openLink({
              ...common,
              url,
              via: "direct",
              timeoutMs: DIRECT_ONLY_TIMEOUT_MS,
              signal,
            }),
        ),
        this.abort.signal,
      ).catch(() => null);
    } else if (target.relay && !this.abort.signal.aborted) {
      const relay = target.relay;
      try {
        link = await openLink({
          ...common,
          url: relay.url,
          protocols: relay.protocols,
          via: "relay",
          timeoutMs: RELAY_HANDSHAKE_TIMEOUT_MS,
          signal: this.abort.signal,
        });
      } catch (error) {
        if (this.abort.signal.aborted) return;
        this.finishFromRelayError(error);
        return;
      }
    }
    if (!link) {
      if (this.abort.signal.aborted) return;
      this.finish(SECURE_CLOSE_CODE_NO_ROUTE, "Can't reach this computer right now.");
      return;
    }
    if (this.abort.signal.aborted) {
      link.close();
      return;
    }
    this.attach(link);
  }

  private finishFromRelayError(error: unknown): void {
    // Pass the relay's close code on (daily limit, access removed, ...),
    // and classify unreachable/timeout or silent 1006 drops before open as
    // NO_ROUTE rather than protocol failure so offline backoff kicks in.
    if (error instanceof SecureLinkClosedError) {
      if (error.code === 1006 && error.reason === "") {
        this.finish(SECURE_CLOSE_CODE_NO_ROUTE, "Can't reach this computer right now.");
      } else {
        this.finish(error.code, error.reason);
      }
    } else if (error instanceof SecureLinkUnreachableError) {
      this.finish(SECURE_CLOSE_CODE_NO_ROUTE, "Can't reach this computer right now.");
    } else {
      this.finish(SECURE_CLOSE_CODE_PROTOCOL, "Couldn't set up a secure connection.");
    }
  }

  private waitForSocketDrain(socket: WebSocket): Promise<void> {
    const initialBuffered = socket.bufferedAmount ?? 0;
    if (initialBuffered < SEND_BUFFER_HIGH_WATER_BYTES) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let lastBuffered = initialBuffered;
      let lastProgressAt = Date.now();
      const check = () => {
        const currentBuffered = socket.bufferedAmount ?? 0;
        if (
          this.abort.signal.aborted ||
          socket.readyState !== WebSocket.OPEN ||
          currentBuffered < SEND_BUFFER_HIGH_WATER_BYTES
        ) {
          this.abort.signal.removeEventListener("abort", onAbort);
          resolve();
          return;
        }
        const now = Date.now();
        if (currentBuffered < lastBuffered) {
          lastBuffered = currentBuffered;
          lastProgressAt = now;
        } else if (now - lastProgressAt >= KEEPALIVE_RESPONSE_TIMEOUT_MS) {
          // A dead TCP socket never drains its send buffer; fail stale instead
          // of parking the encrypted send queue forever.
          this.abort.signal.removeEventListener("abort", onAbort);
          this.shutDown(SECURE_CLOSE_CODE_STALE, "No answer from the computer.");
          resolve();
          return;
        }
        timer = setTimeout(check, SEND_BUFFER_POLL_MS);
      };
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onAbort = () => {
        if (timer !== null) clearTimeout(timer);
        resolve();
      };
      this.abort.signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(check, SEND_BUFFER_POLL_MS);
    });
  }

  private attach(link: Link): void {
    this.link = link;
    const stream = new SecureStream({
      transport: link.transport,
      sendFrame: (frame) => {
        if (link.socket.readyState !== WebSocket.OPEN) return;
        try {
          link.socket.send(frame);
        } catch {
          this.shutDown(SECURE_CLOSE_CODE_NO_ROUTE, "Connection closed while sending.");
        }
      },
      waitForDrain: () => this.waitForSocketDrain(link.socket),
      onRecord: (type, body) => this.onRecord(type, body),
      onError: () => this.shutDown(SECURE_CLOSE_CODE_PROTOCOL, "The connection was tampered with."),
      ...(link.via === "relay"
        ? {
            appBatchWindowMs: SECURE_RELAY_APP_BATCH_WINDOW_MS,
            appBatchMaxBytes: SECURE_APP_BATCH_MAX_BYTES,
          }
        : {}),
    });
    this.stream = stream;
    const attached = link.attach({
      onFrame: (frame) => stream.receiveFrame(frame),
      onText: (text) => {
        if (link.via === "relay" && text === RELAY_HEARTBEAT_PONG_FRAME) {
          this.options.handlers.onMessage(text);
          return;
        }
        if (link.via === "relay" && text.startsWith(RELAY_RAW_CONTROL_PREFIX)) return;
        this.shutDown(SECURE_CLOSE_CODE_PROTOCOL, "Unexpected plaintext from the relay.");
      },
      onClose: (details) => this.finish(details.code, details.reason),
    });
    // A malformed early frame flushed inside `attach` can synchronously close
    // the channel before the socket's async `close` event arrives.
    if (!attached || this.closeReported || this.abort.signal.aborted) return;

    stream.sendRecord(SECURE_RECORD_CONFIRM, new Uint8Array([SECURE_CONFIRM_SESSION]));

    const now = Date.now();
    this.lastAuthenticatedAt = now;
    this.lastWatchdogTickAt = now;
    this.watchdog = setInterval(() => this.checkLiveness(), WATCHDOG_INTERVAL_MS);
    this.readyState = SECURE_CHANNEL_OPEN;
    this.options.handlers.onOpen(link.via);
  }

  private onRecord(type: number, body: Uint8Array): void {
    this.lastAuthenticatedAt = Date.now();
    this.keepaliveQueued = false;
    this.keepaliveSentAt = 0;
    this.keepaliveGraceSent = false;
    this.options.handlers.onHostActivity?.();
    if (type === SECURE_RECORD_APP) {
      let text: string;
      try {
        text = fromUtf8(body);
      } catch {
        this.shutDown(SECURE_CLOSE_CODE_PROTOCOL, "Bad message from the computer.");
        return;
      }
      this.options.handlers.onMessage(text);
      return;
    }
    if (type !== SECURE_RECORD_ACK) {
      this.shutDown(SECURE_CLOSE_CODE_PROTOCOL, "Unexpected message from the computer.");
      return;
    }
    if (this.link?.via === "relay") {
      const peerCaps = decodeSecureCapabilities(body);
      if (peerCaps !== null && (peerCaps & SECURE_CAP_APP_BATCH) !== 0) {
        this.stream?.setPeerSupportsAppBatch(true);
        if (!this.capabilitiesSent) {
          this.capabilitiesSent = true;
          this.stream?.sendRecord(
            SECURE_RECORD_KEEPALIVE,
            encodeSecureCapabilities(SECURE_CAP_APP_BATCH),
          );
        }
      }
    }
  }

  private sendKeepalive(): void {
    if (!this.stream) return;
    this.keepaliveQueued = true;
    this.keepaliveSentAt = 0;
    this.stream.sendRecord(SECURE_RECORD_KEEPALIVE, new Uint8Array(0), () => {
      if (this.closeReported || !this.keepaliveQueued) return;
      this.keepaliveQueued = false;
      this.keepaliveSentAt = Date.now();
    });
  }

  private checkLiveness(): void {
    const now = Date.now();
    const tickGap = now - this.lastWatchdogTickAt;
    this.lastWatchdogTickAt = now;

    // After a long background suspension (mobile Safari / laptop sleep), timers
    // wake all at once with a large elapsed wall-clock gap. Give one grace
    // keepalive probe before closing instead of tearing down a live socket,
    // while still closing on throttled background ticks if that grace probe
    // goes unanswered.
    if (tickGap > WATCHDOG_INTERVAL_MS * 2 && !this.keepaliveGraceSent) {
      if (
        this.keepaliveQueued ||
        this.keepaliveSentAt > 0 ||
        now - this.lastAuthenticatedAt > KEEPALIVE_AFTER_MS
      ) {
        this.keepaliveGraceSent = true;
        if (!this.keepaliveQueued) {
          this.sendKeepalive();
        }
      }
      return;
    }

    if (this.keepaliveQueued) {
      // A keepalive is already queued behind a draining upload; its 30s reply
      // timer begins once it actually leaves the send queue (stalled buffers
      // time out in waitForSocketDrain).
      return;
    }
    if (this.keepaliveSentAt > 0) {
      if (now - this.keepaliveSentAt >= KEEPALIVE_RESPONSE_TIMEOUT_MS) {
        this.shutDown(SECURE_CLOSE_CODE_STALE, "No answer from the computer.");
      }
      return;
    }
    if (now - this.lastAuthenticatedAt > KEEPALIVE_AFTER_MS) {
      this.sendKeepalive();
    }
  }

  /** Sends app text; false when the channel isn't open. */
  send(text: string): boolean {
    if (this.readyState !== SECURE_CHANNEL_OPEN || !this.link || !this.stream) return false;
    // The relay's edge answers the plaintext heartbeat; a direct computer gets it encrypted.
    if (this.link.via === "relay" && text === RELAY_HEARTBEAT_PING_FRAME) {
      if (this.link.socket.readyState !== WebSocket.OPEN) return false;
      try {
        this.link.socket.send(text);
      } catch {
        return false;
      }
      return true;
    }
    this.stream.sendText(text);
    return true;
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === SECURE_CHANNEL_CLOSED) return;
    const isGraceful = code === 1000 || code === 1001;
    if (this.readyState === SECURE_CHANNEL_CLOSING) {
      if (!isGraceful) this.shutDown(code, reason);
      return;
    }
    if (
      isGraceful &&
      this.readyState === SECURE_CHANNEL_OPEN &&
      this.stream &&
      this.link?.socket.readyState === WebSocket.OPEN &&
      this.stream.hasPendingOutbound()
    ) {
      this.readyState = SECURE_CHANNEL_CLOSING;
      if (this.watchdog) {
        clearInterval(this.watchdog);
        this.watchdog = null;
      }
      this.gracefulCloseTimer = setTimeout(() => {
        this.gracefulCloseTimer = null;
        this.shutDown(code, reason);
      }, GRACEFUL_CLOSE_FLUSH_TIMEOUT_MS);
      void this.stream.flush().then(() => {
        if (this.gracefulCloseTimer !== null) {
          clearTimeout(this.gracefulCloseTimer);
          this.gracefulCloseTimer = null;
        }
        this.shutDown(code, reason);
      });
      return;
    }
    this.shutDown(code, reason);
  }

  private shutDown(code: number, reason: string): void {
    if (this.readyState === SECURE_CHANNEL_CLOSED) return;
    this.readyState = SECURE_CHANNEL_CLOSING;
    if (this.gracefulCloseTimer !== null) {
      clearTimeout(this.gracefulCloseTimer);
      this.gracefulCloseTimer = null;
    }
    this.abort.abort();
    this.stream?.stop();
    const socket = this.link?.socket;
    if (socket && socket.readyState <= WebSocket.OPEN) {
      try {
        socket.close(code >= 3000 && code <= 4999 ? code : 1000, reason.slice(0, 120));
      } catch {
        // Already closing.
      }
    }
    this.finish(code, reason);
  }

  /**
   * Ends the channel, open or not. Only a close is reported: an "error" first
   * would make effect's socket close it itself, and the close code (the
   * relay's reason, like access removed) would be lost.
   */
  private finish(code: number, reason: string): void {
    if (this.closeReported) return;
    this.closeReported = true;
    this.readyState = SECURE_CHANNEL_CLOSED;
    if (this.gracefulCloseTimer !== null) {
      clearTimeout(this.gracefulCloseTimer);
      this.gracefulCloseTimer = null;
    }
    this.abort.abort();
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    this.stream?.stop();
    this.options.handlers.onClose(code, reason);
  }
}
