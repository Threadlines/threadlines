/**
 * Which permissions a page in the in-app browser gets.
 *
 * Deliberately short: a page under development has no reason to reach the
 * microphone or camera, and the default-deny keeps a mistyped URL from
 * prompting for hardware.
 *
 * - `clipboard-sanitized-write` (not `clipboard-write`, which Electron does not
 *   recognise) is what `navigator.clipboard.writeText()` checks. Allowed for
 *   every origin, so framework error overlays with a "copy" button keep working.
 * - Reading the clipboard is allowed only for loopback origins on this machine
 *   (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`, `0.0.0.0`), not LAN,
 *   CGNAT, or tailnet peers. Notifications remain allowed on private-network
 *   dev servers, and denied on public sites.
 * - Motion sensors, background sync, payment handlers and the screen wake lock
 *   are allowed for every origin, because Chrome allows them for every site
 *   without asking. A page can ask how each permission stands, and sign-in
 *   bot checks do: a browser that answers "denied" to all of them, these
 *   included, is one no person could have set up, and GoDaddy's check turned
 *   a hand-typed sign-in away. Electron can only answer granted or denied, so
 *   what Chrome would ask about still reads as denied, as it does for someone
 *   who has turned those off.
 */

import type { DesktopPreviewPromptablePermission } from "@threadlines/contracts";
import { isLoopbackHost, isPrivateNetworkHost } from "@threadlines/shared/preview";

/**
 * Whether the page at `requestingUrl` may use `permission`.
 *
 * `requestingUrl` is whatever Electron reports for the requester: a full URL
 * from the request handler, an origin from the check handler. Anything that
 * does not parse to an origin with a host (`about:blank`, opaque origins,
 * missing values) counts as public.
 */
export function isPreviewPermissionAllowed(
  permission: string,
  requestingUrl: string | null | undefined,
): boolean {
  switch (permission) {
    case "clipboard-sanitized-write":
    case "sensors":
    case "background-sync":
    case "payment-handler":
    case "screen-wake-lock":
      return true;
    case "clipboard-read":
      return isOriginMatching(requestingUrl, isLoopbackHost);
    case "notifications":
      return isOriginMatching(requestingUrl, isPrivateNetworkHost);
    default:
      return false;
  }
}

/**
 * Whether `permission` on `requestingUrl` may trigger an explicit user approval
 * prompt in the browser panel. Restricted strictly to loopback origins on this
 * machine and the hardware/fullscreen capabilities needed when developing local
 * web apps.
 */
export function isLoopbackPromptablePermission(
  permission: string,
  requestingUrl: string | null | undefined,
): permission is DesktopPreviewPromptablePermission {
  if (permission !== "media" && permission !== "geolocation" && permission !== "fullscreen") {
    return false;
  }
  return isOriginMatching(requestingUrl, isLoopbackHost);
}

/** Returns the normalized origin (`scheme://host[:port]`) for a URL, or null. */
export function normalizedOriginOf(requestingUrl: string | null | undefined): string | null {
  if (requestingUrl === null || requestingUrl === undefined || requestingUrl === "") {
    return null;
  }
  try {
    const origin = new URL(requestingUrl).origin;
    return origin === "null" ? null : origin.toLowerCase();
  } catch {
    return null;
  }
}

function isOriginMatching(
  requestingUrl: string | null | undefined,
  predicate: (hostname: string) => boolean,
): boolean {
  const origin = normalizedOriginOf(requestingUrl);
  if (origin === null) {
    return false;
  }
  try {
    return predicate(new URL(origin).hostname);
  } catch {
    return false;
  }
}
