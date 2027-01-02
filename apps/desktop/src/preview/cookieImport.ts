/**
 * Zero-Keychain cookie import parser for standard cookie export files.
 *
 * Accepts Playwright `storageState.json` (`{ cookies: [...] }`), Cookie-Editor /
 * EditThisCookie JSON arrays (`[...]`), and Netscape `cookies.txt` exports.
 * Never reads another browser's profile database or OS Keychain.
 */

import type * as Electron from "electron";

export const MAX_COOKIE_IMPORT_BYTES = 2 * 1024 * 1024;
export const MAX_COOKIE_IMPORT_COUNT = 2_000;

export interface ParsedCookieImport {
  readonly cookies: ReadonlyArray<Electron.CookiesSetDetails>;
  readonly hosts: ReadonlyArray<string>;
  readonly skipped: number;
}

const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isInvalidCookieName(name: string): boolean {
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || code === 0x3b || code === 0x3d || code === 0x22) {
      return true;
    }
  }
  return false;
}

interface RawCookieEntry {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly hostOnly: boolean;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly expirationDate?: number | undefined;
  readonly sameSite?: string | undefined;
}

function isIpOrLocalhost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === "localhost" || IPV4_LITERAL.test(lower) || lower.includes(":");
}

function normalizeSameSite(
  raw: string | undefined,
  secure: boolean,
): Electron.CookiesSetDetails["sameSite"] | undefined {
  if (raw === undefined || raw === "") return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "strict") return "strict";
  if (lower === "lax") return "lax";
  if (lower === "none" || lower === "no_restriction") {
    // Chromium rejects SameSite=None cookies without Secure.
    return secure ? "no_restriction" : "unspecified";
  }
  if (lower === "unspecified") return "unspecified";
  return undefined;
}

function normalizeExpiration(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  // Treat millisecond timestamps (> 1e12, i.e. year ~33658 in seconds) as ms.
  return value > 1e12 ? Math.floor(value / 1000) : value;
}

function toElectronCookie(
  raw: RawCookieEntry,
  nowSeconds: number,
): { readonly cookie: Electron.CookiesSetDetails; readonly host: string } | null {
  const name = raw.name.trim();
  if (name === "" || isInvalidCookieName(name)) return null;
  if (hasControlChar(raw.value)) return null;

  let rawDomain = raw.domain.trim();
  if (rawDomain === "" || hasControlChar(rawDomain)) return null;
  const leadingDot = rawDomain.startsWith(".");
  const cleanHost = (leadingDot ? rawDomain.slice(1) : rawDomain).toLowerCase();
  if (
    cleanHost === "" ||
    cleanHost.includes("/") ||
    cleanHost.includes(" ") ||
    cleanHost.includes("@") ||
    cleanHost.includes("?") ||
    cleanHost.includes("#") ||
    cleanHost.includes("..")
  ) {
    return null;
  }

  const path = raw.path.trim() === "" ? "/" : raw.path.trim();
  if (!path.startsWith("/") || hasControlChar(path)) return null;

  if (raw.expirationDate !== undefined && raw.expirationDate <= nowSeconds) {
    return null;
  }

  const hostForUrl =
    cleanHost.includes(":") && !cleanHost.startsWith("[") ? `[${cleanHost}]` : cleanHost;
  const scheme = raw.secure ? "https" : "http";
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(`${scheme}://${hostForUrl}${path}`);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return null;
  }
  const normalizedUrlHost = parsedUrl.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (normalizedUrlHost !== cleanHost) {
    return null;
  }

  const sameSite = normalizeSameSite(raw.sameSite, raw.secure);
  const includeDomain = !raw.hostOnly && !isIpOrLocalhost(cleanHost);
  const details: Electron.CookiesSetDetails = {
    url: `${parsedUrl.origin}${path}`,
    name,
    value: raw.value,
    path,
    secure: raw.secure,
    httpOnly: raw.httpOnly,
    ...(includeDomain ? { domain: cleanHost } : {}),
    ...(raw.expirationDate !== undefined ? { expirationDate: raw.expirationDate } : {}),
    ...(sameSite !== undefined ? { sameSite } : {}),
  };

  return { cookie: details, host: cleanHost };
}

function hasPartitionKey(record: Record<string, unknown>): boolean {
  // Chrome lists a partition it cannot name by this flag alone.
  if (record.partitionKeyOpaque === true) return true;
  const key = record.partitionKey;
  if (key === undefined || key === null) return false;
  if (typeof key === "string") return key.trim().length > 0;
  if (typeof key === "object") {
    return Object.keys(key as Record<string, unknown>).length > 0;
  }
  return true;
}

function parseJsonCookies(parsed: unknown): {
  readonly entries: ReadonlyArray<RawCookieEntry>;
  readonly preSkipped: number;
} {
  const list = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" &&
        parsed !== null &&
        "cookies" in parsed &&
        Array.isArray((parsed as { cookies: unknown }).cookies)
      ? (parsed as { cookies: unknown[] }).cookies
      : null;
  if (list === null) {
    throw new Error(
      "Expected a Playwright storageState.json ({ cookies: [...] }) or JSON array of cookies.",
    );
  }
  if (list.length > MAX_COOKIE_IMPORT_COUNT) {
    throw new Error(
      `Cookie file contains ${list.length} entries, exceeding the ${MAX_COOKIE_IMPORT_COUNT} cookie limit.`,
    );
  }

  const entries: RawCookieEntry[] = [];
  let preSkipped = 0;
  for (const item of list) {
    if (typeof item !== "object" || item === null) {
      preSkipped += 1;
      continue;
    }
    const record = item as Record<string, unknown>;
    // Never silently coerce missing/non-string cookie values into "" (which
    // would overwrite a valid login cookie), and never downgrade CHIPS
    // partitioned cookies into unpartitioned cookies.
    if (
      typeof record.name !== "string" ||
      typeof record.value !== "string" ||
      hasPartitionKey(record)
    ) {
      preSkipped += 1;
      continue;
    }
    const name = record.name;
    const value = record.value;
    const domain =
      typeof record.domain === "string"
        ? record.domain
        : typeof record.url === "string"
          ? (() => {
              try {
                return new URL(record.url).hostname;
              } catch {
                return "";
              }
            })()
          : "";
    const path = typeof record.path === "string" ? record.path : "/";
    const secure = record.secure === true;
    const httpOnly = record.httpOnly === true;
    const isSession = record.session === true;
    const expirationDate = isSession
      ? undefined
      : normalizeExpiration(record.expirationDate ?? record.expires);
    const sameSite = typeof record.sameSite === "string" ? record.sameSite : undefined;
    const hostOnly =
      typeof record.hostOnly === "boolean" ? record.hostOnly : !domain.trim().startsWith(".");

    entries.push({
      name,
      value,
      domain,
      hostOnly,
      path,
      secure,
      httpOnly,
      expirationDate,
      sameSite,
    });
  }
  return { entries, preSkipped };
}

function parseNetscapeCookies(raw: string): ReadonlyArray<RawCookieEntry> {
  const lines = raw.split(/\r?\n/);
  const entries: RawCookieEntry[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === "") continue;

    let line = trimmed;
    let httpOnly = false;
    if (line.startsWith("#HttpOnly_")) {
      httpOnly = true;
      line = line.slice("#HttpOnly_".length);
    } else if (line.startsWith("#")) {
      continue;
    }

    const parts = line.split("\t");
    if (parts.length < 7) continue;
    const [domain, includeSubdomains, path, secureFlag, expiresStr, name, ...valueParts] = parts;
    if (domain === undefined || name === undefined || path === undefined) continue;

    const expiresNum = Number(expiresStr);
    entries.push({
      name,
      value: valueParts.join("\t"),
      domain,
      hostOnly: includeSubdomains?.toUpperCase() !== "TRUE",
      path,
      secure: secureFlag?.toUpperCase() === "TRUE",
      httpOnly,
      expirationDate: normalizeExpiration(expiresNum),
    });

    if (entries.length > MAX_COOKIE_IMPORT_COUNT) {
      throw new Error(`Cookie file exceeds the ${MAX_COOKIE_IMPORT_COUNT} cookie limit.`);
    }
  }
  return entries;
}

/**
 * Parses a cookie export string (Playwright `storageState.json`, Cookie-Editor
 * JSON, or Netscape `cookies.txt`) into validated Electron cookie details.
 */
export function parseCookieImportFile(
  raw: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): ParsedCookieImport {
  if (Buffer.byteLength(raw, "utf8") > MAX_COOKIE_IMPORT_BYTES) {
    throw new Error("Cookie export file exceeds the 2 MiB size limit.");
  }

  const trimmed = raw.trim();
  if (trimmed === "") {
    return { cookies: [], hosts: [], skipped: 0 };
  }

  let rawEntries: ReadonlyArray<RawCookieEntry>;
  let skipped = 0;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("Cookie file is not valid JSON.");
    }
    const jsonResult = parseJsonCookies(parsed);
    rawEntries = jsonResult.entries;
    skipped += jsonResult.preSkipped;
  } else {
    rawEntries = parseNetscapeCookies(raw);
    if (rawEntries.length === 0) {
      throw new Error(
        "No cookies found. Provide a Playwright storageState.json, Cookie-Editor JSON, or Netscape cookies.txt file.",
      );
    }
  }

  return toParsedImport(rawEntries, skipped, nowSeconds);
}

/**
 * Turns the cookies Chrome lists over its remote debugging connection
 * (`Storage.getCookies`) into Electron cookie details, by the same rules as an
 * imported file. The caller has already narrowed them to one site.
 */
export function convertChromeCookies(
  cookies: ReadonlyArray<unknown>,
  nowSeconds = Math.floor(Date.now() / 1000),
): ParsedCookieImport {
  const { entries, preSkipped } = parseJsonCookies(cookies);
  return toParsedImport(entries, preSkipped, nowSeconds);
}

function toParsedImport(
  entries: ReadonlyArray<RawCookieEntry>,
  preSkipped: number,
  nowSeconds: number,
): ParsedCookieImport {
  const cookies: Electron.CookiesSetDetails[] = [];
  const hosts = new Set<string>();
  let skipped = preSkipped;
  for (const entry of entries) {
    const converted = toElectronCookie(entry, nowSeconds);
    if (converted === null) {
      skipped += 1;
      continue;
    }
    cookies.push(converted.cookie);
    hosts.add(converted.host);
  }
  return { cookies, hosts: [...hosts].sort(), skipped };
}
