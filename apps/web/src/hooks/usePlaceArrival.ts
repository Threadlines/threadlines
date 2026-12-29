import { EnvironmentId } from "@threadlines/contracts";
import { type PlaceId, placePage, placeRoute } from "@threadlines/shared/appPlaces";
import { useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

import { placeIdFromArrivalHash } from "../appPlaceLinks";
import { codeSettingsScopeSearch, placeScopeFromSearch } from "../appPlaceScope";

/** How long a page may take to draw the place before the arrival gives up. */
const PLACE_ARRIVAL_WAIT_MS = 3_000;
/** How long a page may take to list a link's computer and project before it gives up on them. */
const PLACE_SCOPE_WAIT_MS = 5_000;
/** The overlay's fade (`place-arrival-fade` in index.css), and a little to spare. */
const PLACE_ARRIVAL_HIGHLIGHT_MS = 1_600;
/** What can draw a place that is already in the page: a tab or section opening. */
const REVEAL_ATTRIBUTES = [
  "data-place",
  "data-place-scope-click",
  "hidden",
  "class",
  "style",
  "inert",
];

/**
 * Marks a list of copies of places (the settings search results): an arrival
 * goes to the place on its page, never to a copy.
 */
export const PLACE_COPIES_ATTRIBUTE = "data-place-copies";

/**
 * The place's element that is drawn now (a page may keep a hidden copy, e.g. a
 * phone layout, or sit inert under the settings search), and not a copy.
 */
function findDrawnPlace(placeId: PlaceId, scopeClick: string | null): HTMLElement | null {
  for (const element of document.querySelectorAll<HTMLElement>(
    `[data-place="${CSS.escape(placeId)}"]`,
  )) {
    if (element.closest(`[${PLACE_COPIES_ATTRIBUTE}], [inert]`) !== null) continue;
    // A link can arrive while the page still shows the previous computer.
    // Only scroll once the page has applied this click's scope.
    if (scopeClick !== null) {
      const page = element.closest("[data-place-scope-click]");
      if (page && page.getAttribute("data-place-scope-click") !== scopeClick) continue;
    }
    if (element.getClientRects().length > 0) return element;
  }
  return null;
}

/**
 * Lays a tint over the place that fades once (`.place-arrival-overlay`).
 * Returns what takes it away early.
 */
export function playArrivalHighlight(element: HTMLElement): () => void {
  const overlay = document.createElement("span");
  overlay.className = "place-arrival-overlay";
  overlay.setAttribute("aria-hidden", "true");
  // The overlay covers its nearest positioned box, so the place becomes one
  // for as long as the tint shows.
  const wasStatic = getComputedStyle(element).position === "static";
  const inlinePosition = element.style.position;
  if (wasStatic) element.style.position = "relative";
  element.append(overlay);
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    overlay.remove();
    if (wasStatic) element.style.position = inlinePosition;
  };
  const timer = setTimeout(finish, PLACE_ARRIVAL_HIGHLIGHT_MS);
  return finish;
}

/**
 * Waits (bounded) for `[data-place=<id>]` to be drawn, scrolls it into view and
 * highlights it. Pages that keep a place out of the DOM until revealed (a tab, a
 * provider card) reveal it from the search params the link opened them with;
 * this only waits. Returns the cleanup.
 */
export function arriveAtPlace(placeId: PlaceId, scopeClick: string | null = null): () => void {
  let observer: MutationObserver | null = null;
  let waitTimer: ReturnType<typeof setTimeout> | null = null;
  let stopHighlight: (() => void) | null = null;

  const stopWaiting = () => {
    observer?.disconnect();
    observer = null;
    if (waitTimer !== null) clearTimeout(waitTimer);
    waitTimer = null;
  };

  const arrive = (element: HTMLElement) => {
    stopWaiting();
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // A whole section taller than half the screen shows from its top, not its middle.
    const tall = element.getBoundingClientRect().height > window.innerHeight / 2;
    element.scrollIntoView({
      block: tall ? "start" : "center",
      behavior: reducedMotion ? "auto" : "smooth",
    });
    if (!reducedMotion) stopHighlight = playArrivalHighlight(element);
  };

  const drawn = findDrawnPlace(placeId, scopeClick);
  if (drawn !== null) {
    arrive(drawn);
  } else {
    observer = new MutationObserver(() => {
      const element = findDrawnPlace(placeId, scopeClick);
      if (element !== null) arrive(element);
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: REVEAL_ATTRIBUTES,
    });
    // A scoped link may first have to wait for the computer or project to be listed.
    waitTimer = setTimeout(
      stopWaiting,
      PLACE_ARRIVAL_WAIT_MS + (scopeClick ? PLACE_SCOPE_WAIT_MS : 0),
    );
  }

  return () => {
    stopWaiting();
    stopHighlight?.();
  };
}

// The click counter starts over on reload. The same number can name another
// computer or project, so the page must acknowledge the whole destination.
function scopeArrivalKey(hash: string, scope: ReturnType<typeof placeScopeFromSearch>) {
  if (!scope || !new URLSearchParams(hash).has("n")) return null;
  return JSON.stringify([hash, scope.environmentId, scope.project]);
}

/**
 * Plays the arrival a place link asked for: the route hash `place=<id>&n=<click>`
 * (appPlaceLinks.ts). Each click carries a new `n`, so the same link clicked
 * again plays it again. Mounted by the layouts place links open: Settings and Fleet.
 *
 * An address saved before a setting moved to another settings page (General's
 * themes went to Appearance) opens the page it was on; it moves on to the
 * setting's page now, and arrives there. A page that shows a thread's
 * computer and project keeps the ones the address named, each on its own.
 */
export function usePlaceArrival(): void {
  const hash = useLocation({ select: (location) => location.hash });
  const pathname = useLocation({ select: (location) => location.pathname });
  const scopeSearch = useLocation({
    select: (location) =>
      JSON.stringify(codeSettingsScopeSearch(location.search as Record<string, unknown>)),
  });
  const navigate = useNavigate();
  useEffect(() => {
    const placeId = placeIdFromArrivalHash(hash);
    if (placeId === null) return undefined;
    const route = placeRoute(placeId);
    if (
      route.to !== pathname &&
      route.to.startsWith("/settings/") &&
      pathname.startsWith("/settings/")
    ) {
      const keptScope =
        placePage(placeId).target === "thread"
          ? (JSON.parse(scopeSearch) as Record<string, string>)
          : {};
      const search = { ...keptScope, ...route.search };
      void navigate({
        to: route.to,
        ...(Object.keys(search).length > 0 ? { search } : {}),
        hash,
        replace: true,
      });
      return undefined;
    }
    if (placePage(placeId).id !== "settings.plugins") return arriveAtPlace(placeId);
    const scope = placeScopeFromSearch(JSON.parse(scopeSearch) as Record<string, unknown>);
    return arriveAtPlace(placeId, scopeArrivalKey(hash, scope));
  }, [hash, navigate, pathname, scopeSearch]);
}

/**
 * Applies the computer and project a place link named (`?environment=&project=`,
 * placeScopeFromSearch) once per arrival, for pages that pick their own
 * (Plugins & Skills, Agent Instructions). Each click carries a new `#place=`
 * counter, so following a link again applies it again, while a pick made on
 * the page in between stands. `apply` returns false when the page can't take
 * it yet (its projects still loading) and is asked again on later renders, for
 * at most PLACE_SCOPE_WAIT_MS: data that arrives later never overrides what
 * the user has done since. Call the returned function on a manual pick to
 * stop waiting immediately.
 */
export function usePlaceScopeArrival(
  apply: (scope: {
    readonly environmentId: EnvironmentId;
    readonly project: string | null;
    readonly click: string;
  }) => boolean,
  page?: PlaceId,
): () => void {
  const search = placeScopeFromSearch(useSearch({ strict: false }) as Record<string, unknown>);
  const hash = useLocation({ select: (location) => location.hash });
  const place = placeIdFromArrivalHash(hash);
  // While the next page loads, this one can still be mounted.
  const arrival =
    place && (!page || placePage(place).id === page) ? scopeArrivalKey(hash, search) : null;
  const applied = useRef<string | null>(null);
  const waiting = useRef<{ readonly arrival: string; readonly since: number } | null>(null);
  useEffect(() => {
    if (!search || !arrival || applied.current === arrival) return;
    if (waiting.current?.arrival !== arrival) waiting.current = { arrival, since: Date.now() };
    if (Date.now() - waiting.current.since > PLACE_SCOPE_WAIT_MS) {
      applied.current = arrival;
      return;
    }
    if (
      apply({
        environmentId: EnvironmentId.make(search.environmentId),
        project: search.project,
        click: arrival,
      })
    ) {
      applied.current = arrival;
    }
  });
  return () => {
    if (arrival) applied.current = arrival;
  };
}
