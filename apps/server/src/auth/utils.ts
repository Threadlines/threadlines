import {
  type AuthClientMetadata,
  type AuthClientMetadataDeviceType,
  RELAY_DEVICE_SESSION_SUBJECT,
  type ServerAuthSessionMethod,
} from "@threadlines/contracts";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Crypto from "node:crypto";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";

const SESSION_COOKIE_NAME = "threadlines_session";

export const DESKTOP_BOOTSTRAP_SUBJECT = "desktop-bootstrap";

/**
 * The desktop shell signs into its own backend with the desktop bootstrap
 * token: a cookie session for the renderer window, and bearer sessions for
 * machine-to-machine bridges such as the phone-link relay. The bearer ones are
 * plumbing rather than devices the user paired, so device-list surfaces hide
 * them — except the caller's own session, which callers must keep visible so
 * every viewer can see how they themselves are connected.
 */
export function isInternalClientSession(session: {
  readonly subject: string;
  readonly method: ServerAuthSessionMethod;
  readonly client: Pick<AuthClientMetadata, "deviceType">;
}): boolean {
  return (
    session.subject === DESKTOP_BOOTSTRAP_SUBJECT &&
    session.method === "bearer-session-token" &&
    // Issued on the command line before that refused this subject.
    session.client.deviceType !== "bot"
  );
}

/** The subjects of sessions made from a pairing code, and only those. */
export const PAIRING_SESSION_SUBJECTS: ReadonlySet<string> = new Set([
  "one-time-token",
  "owner-bootstrap",
]);

/**
 * Subjects that say how a session signed in, and so what it is trusted with.
 * `issueSession` refuses them: a token made on the command line would pass as
 * the app's own window or a paired device.
 */
export const RESERVED_SESSION_SUBJECTS: ReadonlySet<string> = new Set([
  ...PAIRING_SESSION_SUBJECTS,
  DESKTOP_BOOTSTRAP_SUBJECT,
  RELAY_DEVICE_SESSION_SUBJECT,
]);

/**
 * A computer or device the user signed in here with a pairing code, which keeps
 * that bearer session for as long as they use it. Other bearer sessions are not
 * this: a CLI-issued one has the lifetime its issuer asked for, and the desktop
 * shell mints its own again whenever it needs one.
 */
export function isPairedDeviceSession(session: {
  readonly subject: string;
  readonly method: ServerAuthSessionMethod;
}): boolean {
  return session.method === "bearer-session-token" && PAIRING_SESSION_SUBJECTS.has(session.subject);
}

export function resolveSessionCookieName(input: {
  readonly mode: "web" | "desktop";
  readonly port: number;
}): string {
  if (input.mode !== "desktop") {
    return SESSION_COOKIE_NAME;
  }

  return `${SESSION_COOKIE_NAME}_${input.port}`;
}

export function base64UrlEncode(input: string | Uint8Array): string {
  const buffer = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  return buffer.toString("base64url");
}

export function base64UrlDecodeUtf8(input: string): string {
  return Buffer.from(input, "base64url").toString("utf8");
}

export function signPayload(payload: string, secret: Uint8Array): string {
  return Crypto.createHmac("sha256", Buffer.from(secret)).update(payload).digest("base64url");
}

export function timingSafeEqualBase64Url(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, "base64url");
  const rightBuffer = Buffer.from(right, "base64url");
  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }
  return Crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function normalizeNonEmptyString(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** This computer's own network addresses, as a socket from it would show them. */
export function thisComputerAddresses(): ReadonlySet<string> {
  return new Set(
    Object.values(networkInterfaces()).flatMap((entries) =>
      (entries ?? []).map((entry) => entry.address),
    ),
  );
}

/**
 * Whether a socket's address (as `requestRemoteAddress` reads it, IPv4-mapped
 * IPv6 unwrapped) is this computer's own loopback.
 */
export const isLoopbackAddress = (address: string): boolean =>
  address === "::1" || /^127(?:\.\d{1,3}){3}$/u.test(address);

function normalizeIpAddress(value: string | null | undefined): string | undefined {
  const normalized = normalizeNonEmptyString(value);
  if (!normalized) {
    return undefined;
  }
  return normalized.startsWith("::ffff:") ? normalized.slice("::ffff:".length) : normalized;
}

function inferDeviceType(userAgent: string | undefined): AuthClientMetadataDeviceType {
  if (!userAgent) {
    return "unknown";
  }

  const normalized = userAgent.toLowerCase();
  if (/bot|crawler|spider|slurp|curl|wget/.test(normalized)) {
    return "bot";
  }
  if (/ipad|tablet/.test(normalized)) {
    return "tablet";
  }
  if (/iphone|android.+mobile|mobile/.test(normalized)) {
    return "mobile";
  }
  return "desktop";
}

function inferBrowser(userAgent: string | undefined): string | undefined {
  if (!userAgent) {
    return undefined;
  }
  const normalized = userAgent.toLowerCase();
  if (/edg\//.test(normalized)) return "Edge";
  if (/opr\//.test(normalized)) return "Opera";
  if (/firefox\//.test(normalized)) return "Firefox";
  if (/electron\//.test(normalized)) return "Electron";
  if (/chrome\//.test(normalized) || /crios\//.test(normalized)) return "Chrome";
  if (/safari\//.test(normalized) && !/chrome\//.test(normalized)) return "Safari";
  return undefined;
}

function inferOs(userAgent: string | undefined): string | undefined {
  if (!userAgent) {
    return undefined;
  }
  const normalized = userAgent.toLowerCase();
  if (/iphone|ipad|ipod/.test(normalized)) return "iOS";
  if (/android/.test(normalized)) return "Android";
  if (/mac os x|macintosh/.test(normalized)) return "macOS";
  if (/windows nt/.test(normalized)) return "Windows";
  if (/linux/.test(normalized)) return "Linux";
  return undefined;
}

/** The address the request's socket came from (IPv4-mapped IPv6 unwrapped), when known. */
export function requestRemoteAddress(
  request: Pick<HttpServerRequest.HttpServerRequest, "source">,
): string | undefined {
  return readRemoteAddressFromSource(request.source);
}

/**
 * The address of the device a WebSocket is from. Tailscale Serve connects from
 * this computer for another device, which it names in a header. Only while
 * Serve is on, since browser automation can send the header too, and only for
 * WebSockets: a page's own scripts can set it on any other request.
 */
export function webSocketRemoteAddress(
  request: Pick<HttpServerRequest.HttpServerRequest, "source" | "headers">,
  config: { readonly tailscaleServeEnabled: boolean },
): string | undefined {
  const address = requestRemoteAddress(request);
  if (!config.tailscaleServeEnabled || address === undefined || !isLoopbackAddress(address)) {
    return address;
  }
  // The proxy that reached this server wrote the last one.
  const named = normalizeIpAddress(request.headers["x-forwarded-for"]?.split(",").at(-1));
  return named !== undefined && isIP(named) !== 0 ? named : address;
}

function readRemoteAddressFromSource(source: unknown): string | undefined {
  if (!source || typeof source !== "object") {
    return undefined;
  }

  const candidate = source as {
    readonly remoteAddress?: string | null;
    readonly socket?: {
      readonly remoteAddress?: string | null;
    };
  };

  return normalizeIpAddress(candidate.socket?.remoteAddress ?? candidate.remoteAddress);
}

export function deriveAuthClientMetadata(input: {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly label?: string;
}): AuthClientMetadata {
  const userAgent = normalizeNonEmptyString(input.request.headers["user-agent"]);
  const ipAddress = readRemoteAddressFromSource(input.request.source);
  const os = inferOs(userAgent);
  const browser = inferBrowser(userAgent);
  return {
    ...(input.label ? { label: input.label } : {}),
    ...(ipAddress ? { ipAddress } : {}),
    ...(userAgent ? { userAgent } : {}),
    deviceType: inferDeviceType(userAgent),
    ...(os ? { os } : {}),
    ...(browser ? { browser } : {}),
  };
}
