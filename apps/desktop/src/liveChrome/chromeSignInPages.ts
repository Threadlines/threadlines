/**
 * Which page "Sign in with Chrome" opens, and which cookies belong to a site.
 *
 * Pure, so the rules that keep other sites' cookies out can be tested alone.
 */
import { isLoopbackHost } from "@threadlines/shared/preview";
import type * as Electron from "electron";
import { parse as parseDomain } from "tldts";

import { isExcludedThreadlinesOrigin, validateChromeHttpUrl } from "./urlSanitizer.ts";

/**
 * Parameters only a hand-off between an app and a separate sign-in page
 * carries. That page is tied to the browser that started it, so opening it in
 * another one ends in an error after the user has signed in.
 */
const HAND_OFF_PARAMS = ["client_id", "redirect_uri", "SAMLRequest", "oauth_token"];
/** Parameters that carry a one-time answer, spent by the page that received it. */
const ONE_TIME_PARAMS = ["code", "token", "ticket", "id_token", "access_token", "SAMLResponse"];
const GOOGLE_SIGN_IN_HOST = "accounts.google.com";
/** Google's own steps when it is signing the user in to someone else's app. */
const GOOGLE_OAUTH_PATH = /^\/(?:signin\/oauth|o\/oauth2)\b/u;

function hostOf(host: string): string {
  return host
    .replace(/^\[|\]$/gu, "")
    .replace(/\.+$/u, "")
    .toLowerCase();
}

/**
 * The site a host belongs to: `github.com` for `gist.github.com`. Hosts that
 * strangers share a suffix with (`name.github.io`) are sites of their own, and
 * so is an address or a name with no public suffix.
 */
export function siteOfHost(host: string): string {
  const clean = hostOf(host);
  return parseDomain(clean, { allowPrivateDomains: true }).domain ?? clean;
}

/** The site of a page a sign-in can be copied from, or null when it cannot. */
export function signInSiteOf(url: string, threadlinesOrigins: ReadonlySet<string>): string | null {
  const validated = validateChromeHttpUrl(url);
  if (!validated.ok) return null;
  const host = hostOf(new URL(validated.value.url).hostname);
  // A local server's sign-in belongs to the project, and Threadlines' own
  // would let an agent in the panel answer its own approvals.
  if (host === "" || isLoopbackHost(host)) return null;
  if (isExcludedThreadlinesOrigin(validated.value.url, threadlinesOrigins)) return null;
  return siteOfHost(host);
}

function parsed(url: string): URL | null {
  const validated = validateChromeHttpUrl(url);
  return validated.ok ? new URL(validated.value.url) : null;
}

function hasParam(url: URL, names: ReadonlyArray<string>): boolean {
  return names.some((name) => url.searchParams.has(name));
}

/**
 * The page to open in Chrome for a tab showing `history[activeIndex]`.
 *
 * Usually that page. On a hand-off's sign-in page it is the app that started
 * it: the last page on another site, or the one the hand-off returns to.
 */
export function pageToSignInOn(history: ReadonlyArray<string>, activeIndex: number): string | null {
  const current = parsed(history[activeIndex] ?? "");
  if (current === null) return null;
  const onGoogleSignIn = hostOf(current.hostname) === GOOGLE_SIGN_IN_HOST;
  // Google's page says where it goes next, which for one of Google's own apps
  // is that app. The app itself is often missing from the history.
  const next = onGoogleSignIn ? parsed(current.searchParams.get("continue") ?? "") : null;
  const staysOnSignIn = next !== null && hostOf(next.hostname) === GOOGLE_SIGN_IN_HOST;
  const handsOff =
    hasParam(current, HAND_OFF_PARAMS) || (staysOnSignIn && GOOGLE_OAUTH_PATH.test(next.pathname));
  if (!handsOff) {
    if (!onGoogleSignIn) return current.href;
    if (next !== null && !staysOnSignIn) return next.href;
  }

  const currentSite = siteOfHost(current.hostname);
  for (let index = activeIndex - 1; index >= 0; index -= 1) {
    const earlier = parsed(history[index] ?? "");
    if (earlier === null) continue;
    // What the tab showed before a local server has nothing to do with this.
    // If the local server is what handed off, `redirect_uri` says so.
    if (isLoopbackHost(hostOf(earlier.hostname))) break;
    const sameSite = siteOfHost(earlier.hostname) === currentSite;
    const startedIt = onGoogleSignIn
      ? hostOf(earlier.hostname) !== GOOGLE_SIGN_IN_HOST && (handsOff || sameSite)
      : !sameSite;
    if (startedIt && !hasParam(earlier, HAND_OFF_PARAMS)) return earlier.href;
  }
  const returnsTo = parsed(current.searchParams.get("redirect_uri") ?? "");
  if (returnsTo !== null) return `${returnsTo.origin}/`;
  return onGoogleSignIn ? `${current.origin}/` : current.href;
}

/** The site "Sign in with Chrome" would open for a tab, or null when there is none. */
export function signInSiteOfTab(
  history: Pick<Electron.NavigationHistory, "getAllEntries" | "getActiveIndex">,
): string | null {
  const urls = history.getAllEntries().map((entry) => entry.url);
  const page = pageToSignInOn(urls, history.getActiveIndex());
  return page === null ? null : signInSiteOf(page, new Set());
}

/**
 * Where the panel goes once it has the cookies: the page Chrome ended on, or
 * that site's front page when the address was good for one visit only.
 */
export function pageAfterSignIn(url: string): string {
  const page = new URL(url);
  if (hasParam(page, ONE_TIME_PARAMS) || hasParam(page, HAND_OFF_PARAMS)) {
    return `${page.origin}/`;
  }
  page.hash = "";
  return page.href;
}

/**
 * Only the cookies set by `site` or a host under it.
 *
 * Cookies ignore ports, so a host Threadlines is also served from is left out
 * even when the page itself was something else on that host. Threadlines' own
 * cookie names no domain, so one for the whole parent domain is the site's.
 */
export function cookiesOfSite(
  cookies: ReadonlyArray<unknown>,
  site: string,
  threadlinesOrigins: ReadonlySet<string>,
): ReadonlyArray<unknown> {
  const threadlinesHosts = new Set(
    [...threadlinesOrigins].map((origin) => hostOf(new URL(origin).hostname)),
  );
  return cookies.filter((cookie) => {
    if (typeof cookie !== "object" || cookie === null) return false;
    const domain = (cookie as { domain?: unknown }).domain;
    if (typeof domain !== "string") return false;
    const host = hostOf(domain.trim().replace(/^\./u, ""));
    return siteOfHost(host) === site && !threadlinesHosts.has(host);
  });
}
