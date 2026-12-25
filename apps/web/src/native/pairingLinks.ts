/**
 * Pairing links in the app: a QR code from Settings › Connections › Connect a
 * device, a setup link pasted or opened from another app. They point at the
 * hosted app (app.threadlines.dev/join…, /pair…); the app takes their path,
 * query and fragment and opens them on itself, where the same routes read them.
 */
const PAIRING_PATHS = new Set(["/join", "/pair"]);

/** The in-app address a scanned or opened link stands for, or null when it isn't a pairing link. */
export function inAppPairingTarget(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const isPairingPath = PAIRING_PATHS.has(url.pathname);
  const hasToken =
    url.searchParams.has("token") || new URLSearchParams(url.hash.slice(1)).has("token");
  if (!isPairingPath && !hasToken) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * Opens a pairing link in the app. A full load, not a router push: the pairing
 * screens read the address once, when they mount. False when it isn't one.
 */
export function openPairingLink(raw: string): boolean {
  const target = inAppPairingTarget(raw);
  if (target === null) return false;
  window.location.assign(new URL(target, window.location.origin).toString());
  return true;
}
