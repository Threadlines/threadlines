/**
 * Where a link to the site was shared, read from the link itself.
 *
 * Links we share carry `?ref=<place>` (`x`, `readme`, ...). Vercel only shows `utm_*`
 * tags with its paid Web Analytics Plus add-on, so the layout reports the tag as the
 * "Arrived from link" custom event instead, which the Pro plan includes. `utm_source`
 * counts too, for links other people tag.
 *
 * The tag is kept in sessionStorage for the current tab so an installer click after
 * navigating to `/download` still knows which link brought the visitor.
 */
const SOURCE_PARAMS = ["ref", "utm_source"] as const;
const MAX_SOURCE_LENGTH = 64;

export const LINK_SOURCE_STORAGE_KEY = "tl-link-source";

export type LinkSourceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Same-page fallback when sessionStorage is unavailable or throws. */
let fallbackSource: string | null = null;

function normalizeLinkSource(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase();
  return normalized ? normalized.slice(0, MAX_SOURCE_LENGTH) : null;
}

function defaultStorage(): LinkSourceStorage | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

function isSameOriginReferrer(referrer: string | undefined, currentUrl: URL): boolean {
  if (!referrer) return false;
  try {
    return new URL(referrer).origin === currentUrl.origin;
  } catch {
    return false;
  }
}

function defaultNavigationType(): string {
  try {
    if (typeof performance === "undefined" || typeof performance.getEntriesByType !== "function") {
      return "navigate";
    }
    const entry = performance.getEntriesByType("navigation")[0] as
      | PerformanceNavigationTiming
      | undefined;
    return entry?.type ?? "navigate";
  } catch {
    return "navigate";
  }
}

function currentBrowserUrl(): URL | null {
  try {
    return typeof location !== "undefined" ? new URL(location.href) : null;
  } catch {
    return null;
  }
}

/** The link's source tag, lowercased, or null when the link carried none. */
export function linkSource(url: URL): string | null {
  for (const param of SOURCE_PARAMS) {
    const value = normalizeLinkSource(url.searchParams.get(param));
    if (value) return value;
  }
  return null;
}

/**
 * Remembers a newly arrived link source for the current tab session.
 * Returns the newly arrived source (or null when the URL carried none).
 * Clears any older stored source on a fresh untagged visit (external, noreferrer, or direct).
 */
export function captureLinkSource(
  url: URL,
  options?: {
    referrer?: string;
    navigationType?: string;
    storage?: LinkSourceStorage | null;
  },
): string | null {
  const arrived = linkSource(url);
  const target = options?.storage === undefined ? defaultStorage() : options.storage;

  if (arrived) {
    try {
      if (target) {
        target.setItem(LINK_SOURCE_STORAGE_KEY, arrived);
        fallbackSource = null;
      } else {
        fallbackSource = arrived;
      }
    } catch {
      fallbackSource = arrived;
      try {
        target?.removeItem(LINK_SOURCE_STORAGE_KEY);
      } catch {}
    }
    return arrived;
  }

  const navigationType = options?.navigationType ?? defaultNavigationType();
  if (navigationType === "navigate" && !isSameOriginReferrer(options?.referrer, url)) {
    fallbackSource = null;
    try {
      target?.removeItem(LINK_SOURCE_STORAGE_KEY);
    } catch {}
  }

  return null;
}

/** Reads the active link source from the URL first, then same-page fallback memory, then sessionStorage. */
export function readLinkSource(options?: {
  url?: URL | null;
  storage?: LinkSourceStorage | null;
}): string | null {
  const url = options?.url === undefined ? currentBrowserUrl() : options.url;
  if (url) {
    const fromUrl = linkSource(url);
    if (fromUrl) return fromUrl;
  }

  if (fallbackSource) return fallbackSource;

  const target = options?.storage === undefined ? defaultStorage() : options.storage;
  try {
    const stored = normalizeLinkSource(target?.getItem(LINK_SOURCE_STORAGE_KEY));
    if (stored) return stored;
  } catch {}

  return null;
}

/** The same address without source tags, so a copied link doesn't pass ours along. */
export function withoutLinkSource(url: URL): URL {
  const clean = new URL(url);
  const kept = Array.from(url.searchParams).filter(
    ([key]) => key !== "ref" && !key.startsWith("utm_"),
  );
  clean.search = new URLSearchParams(kept).toString();
  return clean;
}
