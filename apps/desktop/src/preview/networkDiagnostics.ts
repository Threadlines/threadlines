/**
 * Pure sanitization, eligibility, and budgeting helpers for internal browser
 * console and network diagnostics.
 *
 * Security boundaries enforced here:
 * - Stored URLs strip embedded credentials and redact sensitive query parameter
 *   values so login tokens or API keys never enter ring buffers, drawers, or
 *   prompt attachments.
 * - Response body capture is opt-in and restricted to loopback/private-network
 *   hosts or the current page's own origin (never third-party public APIs),
 *   text-like MIME types only, and capped at 32 KiB UTF-8.
 */
import { isPrivateNetworkHost } from "@threadlines/shared/preview";

export const MAX_CONSOLE_ENTRIES = 250;
export const MAX_CONSOLE_TEXT_CHARS = 2_000;
export const MAX_NETWORK_REQUESTS = 200;
export const MAX_NETWORK_BODY_BYTES = 32 * 1024;
export const NETWORK_CAPTURE_TOTAL_BUFFER_BYTES = 8 * 1024 * 1024;
export const NETWORK_CAPTURE_RESOURCE_BUFFER_BYTES = 256 * 1024;

const SENSITIVE_QUERY_KEY =
  /(?:^|[_-])(?:token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|key|secret|password|passwd|pwd|auth|authorization|session|sid|jwt|code|sig|signature|credential|cookie)$/i;

const MAX_DIAGNOSTIC_URL_CHARS = 2_048;

/**
 * Strips URL userinfo, redacts inline `data:` payloads, redacts sensitive query
 * parameter values, and bounds length so tokens or inline payloads never leak
 * into passive diagnostics.
 */
export function sanitizeDiagnosticUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed === "") return "";
  if (/^data:/i.test(trimmed)) {
    const comma = trimmed.indexOf(",");
    const header = (comma >= 0 ? trimmed.slice(0, comma) : trimmed).slice(0, 120);
    return `${header},[omitted]`;
  }
  let sanitized: string;
  try {
    const parsed = new URL(trimmed);
    parsed.username = "";
    parsed.password = "";
    let changed = false;
    const nextParams = new URLSearchParams();
    for (const [key, value] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_KEY.test(key)) {
        nextParams.append(key, "[redacted]");
        changed = true;
      } else {
        nextParams.append(key, value);
      }
    }
    if (changed) {
      parsed.search = nextParams.toString();
    }
    sanitized = parsed.toString();
  } catch {
    sanitized = trimmed.replace(/\/\/[^/@\s]+@/, "//");
  }
  if (sanitized.length > MAX_DIAGNOSTIC_URL_CHARS) {
    return `${sanitized.slice(0, MAX_DIAGNOSTIC_URL_CHARS)}…[truncated]`;
  }
  return sanitized;
}

/**
 * Extracts only the scheme + host + port origin for HTTP(S) URLs so origin
 * checks never need to retain raw URLs containing credentials or secret queries.
 */
export function extractDiagnosticOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/** Truncates console text at ingestion so one giant log cannot bloat memory or snapshot payloads. */
export function boundConsoleText(text: string, maxChars = MAX_CONSOLE_TEXT_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}… [truncated]`;
}

/**
 * Whether reading the response body of `requestUrl` is permitted while viewing
 * `pageUrl`. Restricts body previews to private/loopback dev targets or the
 * page's own origin so third-party public APIs a dev page calls are never
 * exposed to agents or attachments.
 */
export function isBodyCaptureOriginAllowed(
  requestUrl: string,
  pageUrl: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  let req: URL;
  try {
    req = new URL(requestUrl);
  } catch {
    return { ok: false, reason: "Response body preview is only available for HTTP(S) requests." };
  }
  if (req.protocol !== "http:" && req.protocol !== "https:") {
    return { ok: false, reason: "Response body preview is only available for HTTP(S) requests." };
  }
  if (isPrivateNetworkHost(req.hostname)) {
    return { ok: true };
  }
  try {
    const page = new URL(pageUrl);
    if ((page.protocol === "http:" || page.protocol === "https:") && page.origin === req.origin) {
      return { ok: true };
    }
  } catch {
    // Non-HTTP page URL cannot grant same-origin public access.
  }
  return {
    ok: false,
    reason: "Response body preview is restricted to local/private hosts or the page's own origin.",
  };
}

/** Textual response MIME types safe to preview without dumping binary media or WASM. */
export function isTextLikeMimeType(mimeType: string | null): boolean {
  if (mimeType === null || mimeType.trim() === "") return false;
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base.startsWith("text/")) return true;
  if (base.endsWith("+json") || base.endsWith("+xml")) return true;
  return (
    base === "application/json" ||
    base === "application/xml" ||
    base === "application/javascript" ||
    base === "application/x-javascript" ||
    base === "application/x-www-form-urlencoded" ||
    base === "application/graphql" ||
    base === "image/svg+xml"
  );
}

/**
 * Truncates UTF-8 text to at most `maxBytes` without splitting surrogate pairs
 * or multi-byte characters.
 */
export function truncateUtf8Text(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean; readonly bytes: number } {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) {
    return { text, truncated: false, bytes: totalBytes };
  }
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let end = low;
  // Avoid cutting between a high surrogate and its low surrogate.
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  const sliced = text.slice(0, end);
  return {
    text: sliced,
    truncated: true,
    bytes: Buffer.byteLength(sliced, "utf8"),
  };
}
