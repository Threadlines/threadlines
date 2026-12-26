import {
  chooseLocalNetwork,
  isLocalNetworkAllowed,
  onLocalNetworkAllowed,
} from "../localNetworkAccess";
import {
  isLocalNetworkRoute,
  probeDirectRoutes as probeSharedDirectRoutes,
  SECURE_CHANNEL_OPEN,
  SecureChannel,
  type SecureRelayTarget,
  type SecureRoute,
  usableDirectRoutes as usableSharedDirectRoutes,
} from "@threadlines/shared/relaySecureSocket";

export {
  isLocalNetworkRoute,
  SECURE_CLOSE_CODE_NO_ROUTE,
  SECURE_CLOSE_CODE_PROTOCOL,
  SECURE_CLOSE_CODE_STALE,
  SECURE_OPEN_TIMEOUT_MS,
  type SecureRelayTarget,
  type SecureRoute,
} from "@threadlines/shared/relaySecureSocket";

const pageProtocol = () => globalThis.location?.protocol ?? "http:";

/** The direct routes this page can use right now. */
export function usableDirectRoutes(routes: ReadonlyArray<string>): ReadonlyArray<string> {
  return usableSharedDirectRoutes(routes, pageProtocol(), isLocalNetworkAllowed());
}

/**
 * Checks whether any direct route reaches the computer right now, without
 * opening a session there. Returns the route that answered, or null.
 */
export function probeDirectRoutes(
  target: SecureRelayTarget,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<string | null> {
  return probeSharedDirectRoutes(
    target,
    pageProtocol(),
    signal,
    timeoutMs,
    isLocalNetworkAllowed(),
  );
}

/** Long enough to read the browser's question and answer it. */
const LOCAL_NETWORK_ANSWER_MS = 60_000;

/**
 * Saves the user's tap, then dials the computer's private addresses before
 * access is allowed, which is what makes the browser ask. Only call it from a
 * tap. Resolves once the attempt is over, which allowing it brings about, or at
 * once where access was allowed before.
 */
export async function askForLocalNetwork(target: SecureRelayTarget): Promise<void> {
  chooseLocalNetwork();
  if (isLocalNetworkAllowed()) return;
  // Whoever connects from here on dials for itself, and a computer takes only
  // a few unfinished handshakes from one address.
  const allowed = new AbortController();
  const stopWatching = onLocalNetworkAllowed(() => allowed.abort());
  try {
    await probeSharedDirectRoutes(
      { ...target, directRoutes: target.directRoutes.filter(isLocalNetworkRoute) },
      pageProtocol(),
      allowed.signal,
      LOCAL_NETWORK_ANSWER_MS,
      true,
    );
  } finally {
    stopWatching();
  }
}

/**
 * A WebSocket look-alike for effect's socket layer over the shared
 * end-to-end encrypted channel (`@threadlines/shared/relaySecureSocket`):
 * route choice, the Noise KK handshake and keepalives live there; this only
 * turns its callbacks into DOM events.
 */
export class SecureRelaySocket extends EventTarget implements WebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readonly protocol = "";
  readonly extensions = "";
  binaryType: BinaryType = "arraybuffer";
  onopen = null;
  onmessage = null;
  onclose = null;
  onerror = null;

  private readonly channel: SecureChannel;

  constructor(
    url: string,
    options: {
      readonly resolveTarget: () => Promise<SecureRelayTarget>;
      readonly onRoute?: (route: SecureRoute) => void;
      readonly onHostActivity?: () => void;
    },
  ) {
    super();
    this.url = url;
    this.channel = new SecureChannel({
      resolveTarget: options.resolveTarget,
      pageProtocol: pageProtocol(),
      localNetworkAllowed: isLocalNetworkAllowed,
      handlers: {
        onOpen: (route) => {
          options.onRoute?.(route);
          this.dispatchEvent(new Event("open"));
        },
        onMessage: (text) => this.dispatchEvent(new MessageEvent("message", { data: text })),
        ...(options.onHostActivity ? { onHostActivity: options.onHostActivity } : {}),
        onClose: (code, reason) =>
          this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean: code === 1000 })),
      },
    });
  }

  get readyState(): WebSocket["readyState"] {
    return this.channel.readyState as WebSocket["readyState"];
  }

  get bufferedAmount(): number {
    return this.channel.bufferedAmount;
  }

  get route(): SecureRoute | null {
    return this.channel.route;
  }

  probeLiveness(minQuietMs = 0): void {
    this.channel.probeLiveness(minQuietMs);
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.channel.readyState !== SECURE_CHANNEL_OPEN) {
      throw new DOMException("The connection isn't open.", "InvalidStateError");
    }
    if (typeof data !== "string") return;
    this.channel.send(data);
  }

  close(code?: number, reason?: string): void {
    this.channel.close(code ?? 1000, reason ?? "");
  }
}
