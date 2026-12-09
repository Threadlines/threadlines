/**
 * Strict URL sanitization, origin checks, aria ref validation, and
 * Threadlines self-origin exclusion for zero-extension real Chrome control.
 *
 * Kept intentionally stricter than preview diagnostics (`networkDiagnostics.ts`):
 * - SSO popup reporting keeps ONLY the origin (stripping path, query, fragment, userinfo).
 * - Failed network request summaries keep ONLY origin + pathname (unconditionally stripping
 *   every query parameter, fragment, and userinfo).
 * - Threadlines app origins are excluded so an agent cannot attach to Threadlines inside
 *   Chrome and click Allow on its own approval cards.
 */

import { parse as parseDomain } from "tldts";

const SAFE_ARIA_REF_PATTERN = /^(?:f\d+)?e\d+$/u;
const MAX_CHROME_URL_LENGTH = 4096;
const HTTP_SCHEME_PREFIX_PATTERN = /^https?:\/\//iu;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export interface ValidatedChromeHttpUrl {
  readonly url: string;
  readonly origin: string;
  readonly displayUrl: string;
}

export function isValidAriaRef(value: unknown): value is string {
  return typeof value === "string" && SAFE_ARIA_REF_PATTERN.test(value);
}

/**
 * Formats a validated http/https URL for user-facing approval cards:
 * no credentials, fragment omitted, and long query strings shortened.
 */
export function formatChromeDisplayUrl(parsed: URL, origin: string): string {
  const pathname = parsed.pathname === "/" && !parsed.search ? "" : parsed.pathname;
  let query = "";
  if (parsed.search.length > 0) {
    query = parsed.search.length <= 40 ? parsed.search : `${parsed.search.slice(0, 37)}...`;
  }
  const combined = `${origin}${pathname}${query}`;
  return combined.length <= 120 ? combined : `${combined.slice(0, 117)}...`;
}

/**
 * Strictly validates an agent-supplied URL for `chrome_open_tab` or `chrome_navigate`.
 * Accepts ONLY `http://` and `https://` URLs with no embedded credentials, no control
 * characters, no backslashes in the authority, and no trailing DNS root dot.
 */
export function validateChromeHttpUrl(
  rawUrl: unknown,
):
  | { readonly ok: true; readonly value: ValidatedChromeHttpUrl }
  | { readonly ok: false; readonly error: string } {
  if (typeof rawUrl !== "string") {
    return { ok: false, error: "URL must be a string." };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "URL must not be empty." };
  }
  if (trimmed.length > MAX_CHROME_URL_LENGTH) {
    return { ok: false, error: "URL is too long (maximum 4096 characters)." };
  }
  if (hasControlChar(trimmed)) {
    return { ok: false, error: "URL must not contain control characters." };
  }
  if (!HTTP_SCHEME_PREFIX_PATTERN.test(trimmed)) {
    return { ok: false, error: "Only http:// and https:// URLs are allowed." };
  }
  const afterScheme = trimmed.slice(trimmed.indexOf("://") + 3);
  const authorityEnd = afterScheme.search(/[/?#]/u);
  const rawAuthority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (rawAuthority.includes("@")) {
    return { ok: false, error: "URLs with credentials are not allowed." };
  }
  if (rawAuthority.includes("\\")) {
    return { ok: false, error: "URL authority contains an invalid character." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "URL is not a valid http or https URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: `Only http and https URLs are allowed (got "${parsed.protocol}").`,
    };
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, error: "URLs with credentials are not allowed." };
  }
  if (parsed.hostname.endsWith(".")) {
    return { ok: false, error: "URL hostnames with a trailing dot are not allowed." };
  }
  const origin = originOfHttpUrl(parsed.href);
  if (origin === null) {
    return { ok: false, error: "URL must have a valid http or https origin." };
  }
  return {
    ok: true,
    value: {
      url: parsed.href,
      origin,
      displayUrl: formatChromeDisplayUrl(parsed, origin),
    },
  };
}

/**
 * Returns the normalized HTTPS destination origin ONLY when `fromOrigin` and `toUrl`
 * are exact `apex <-> www.apex` HTTPS aliases on the default port (443) for the same
 * registrable domain on a public suffix (ICANN or private PSL, for example
 * `https://google.com` <-> `https://www.google.com` or `https://bbc.co.uk` <->
 * `https://www.bbc.co.uk`). Never permits scheme downgrades, custom ports, localhost,
 * IP literals, public-suffix boundaries (such as `github.io` -> `www.github.io`),
 * chained prefixes (`www.example.com` -> `www.www.example.com`), arbitrary subdomains,
 * or excluded Threadlines origins.
 */
export function resolveSameSiteHttpsWwwAlias(
  fromOrigin: string,
  toUrl: string,
  excludedOrigins: ReadonlySet<string>,
): string | null {
  const normalizedFrom = originOfHttpUrl(fromOrigin);
  const normalizedTo = originOfHttpUrl(toUrl);
  if (normalizedFrom === null || normalizedTo === null || normalizedFrom === normalizedTo) {
    return null;
  }
  if (isExcludedThreadlinesOrigin(toUrl, excludedOrigins)) {
    return null;
  }
  let fromParsed: URL;
  let toParsed: URL;
  try {
    fromParsed = new URL(normalizedFrom);
    toParsed = new URL(normalizedTo);
  } catch {
    return null;
  }
  if (
    fromParsed.protocol !== "https:" ||
    toParsed.protocol !== "https:" ||
    fromParsed.port !== "" ||
    toParsed.port !== ""
  ) {
    return null;
  }
  const fromHost = fromParsed.hostname.toLowerCase();
  const toHost = toParsed.hostname.toLowerCase();
  if (fromHost.endsWith(".") || toHost.endsWith(".")) {
    return null;
  }
  if (toHost !== `www.${fromHost}` && fromHost !== `www.${toHost}`) {
    return null;
  }
  const fromTld = parseDomain(fromHost, { allowPrivateDomains: true });
  const toTld = parseDomain(toHost, { allowPrivateDomains: true });
  if (
    fromTld.isIp !== false ||
    toTld.isIp !== false ||
    (fromTld.isIcann !== true && fromTld.isPrivate !== true) ||
    (toTld.isIcann !== true && toTld.isPrivate !== true) ||
    fromTld.domain === null ||
    toTld.domain === null ||
    fromTld.domain !== toTld.domain
  ) {
    return null;
  }
  const isApexToWww = fromTld.subdomain === "" && toTld.subdomain === "www";
  const isWwwToApex = fromTld.subdomain === "www" && toTld.subdomain === "";
  if (!isApexToWww && !isWwwToApex) {
    return null;
  }
  return normalizedTo;
}

/**
 * Returns normalized `scheme://host[:port]` only for http/https URLs with non-opaque origin,
 * stripping trailing DNS root dots (e.g. `localhost.` -> `localhost`) so equivalent hostnames
 * cannot bypass origin comparisons or Threadlines self-origin exclusion.
 */
export function originOfHttpUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.origin === "null") {
      return null;
    }
    const cleanHost = parsed.hostname.replace(/\.+$/u, "").toLowerCase();
    if (cleanHost.length === 0) {
      return null;
    }
    const portSuffix = parsed.port ? `:${parsed.port}` : "";
    return `${parsed.protocol}//${cleanHost}${portSuffix}`;
  } catch {
    return null;
  }
}

/**
 * Reports ONLY the origin for `Page.windowOpen` SSO popups so OAuth codes,
 * state tokens, fragments, and sensitive paths never leak into transcripts.
 */
export function sanitizePopupOrigin(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed === "" || trimmed === "about:blank") {
    return "about:blank";
  }
  const origin = originOfHttpUrl(trimmed);
  return origin ?? "restricted";
}

/**
 * Reports ONLY origin + pathname for failed requests and tab metadata,
 * unconditionally stripping userinfo, all query parameters, and all fragments.
 */
export function sanitizeFailedRequestUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed === "" || trimmed === "about:blank") {
    return "about:blank";
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "restricted";
    }
    if (parsed.origin === "null") {
      return "restricted";
    }
    return `${parsed.origin.toLowerCase()}${parsed.pathname}`;
  } catch {
    return "restricted";
  }
}

const DEFAULT_EXCLUDED_HOSTNAMES: ReadonlySet<string> = new Set([
  "threadlines.dev",
  "www.threadlines.dev",
  "app.threadlines.dev",
]);

/**
 * Builds the normalized set of Threadlines origins that real Chrome control
 * must never list in the Tab Picker, attach to, or allow navigation onto.
 */
export function buildExcludedThreadlinesOrigins(input: {
  readonly localServerPorts?: ReadonlyArray<number> | undefined;
  readonly extraOrigins?: ReadonlyArray<string> | undefined;
}): ReadonlySet<string> {
  const out = new Set<string>();
  for (const port of input.localServerPorts ?? []) {
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      for (const raw of [
        `http://127.0.0.1:${port}`,
        `http://localhost:${port}`,
        `http://[::1]:${port}`,
        `http://0.0.0.0:${port}`,
        `https://127.0.0.1:${port}`,
        `https://localhost:${port}`,
        `https://[::1]:${port}`,
      ]) {
        const normalized = originOfHttpUrl(raw);
        if (normalized !== null) {
          out.add(normalized);
        }
      }
    }
  }
  for (const raw of input.extraOrigins ?? []) {
    const normalized = originOfHttpUrl(raw);
    if (normalized !== null) {
      out.add(normalized);
    }
  }
  return out;
}

/**
 * Returns true if `rawUrl` belongs to Threadlines itself (configured local
 * server ports, Tailscale/dev URLs, or hosted Threadlines domains).
 */
export function isExcludedThreadlinesOrigin(
  rawUrl: string,
  excludedOrigins: ReadonlySet<string>,
): boolean {
  const origin = originOfHttpUrl(rawUrl);
  if (origin === null) return false;
  if (excludedOrigins.has(origin)) return true;
  try {
    const hostname = new URL(origin).hostname.replace(/\.+$/u, "").toLowerCase();
    if (DEFAULT_EXCLUDED_HOSTNAMES.has(hostname) || hostname.endsWith(".threadlines.dev")) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}
