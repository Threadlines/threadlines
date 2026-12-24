import { create } from "zustand";

import { chromiumPlatform } from "./lib/chromiumPlatform";

/**
 * Whether this page may open `ws://` to a private address. Chromium browsers
 * block that on https pages until the user allows local network access.
 * `unsupported` covers browsers that block it either way, and pages with no
 * need to ask: http ones and the desktop app.
 *
 * Chrome marks a page as not secure once it dials such an address, so that
 * also takes the user's own tap. Until then a page that is allowed access
 * stays at `prompt`: someone on Tailscale HTTPS can have allowed it for
 * Tailscale's addresses, which Chrome counts as local network too.
 */
export type LocalNetworkAccess = "unsupported" | PermissionState;

interface LocalNetworkState {
  /** Null until the browser has answered the first check. */
  readonly access: LocalNetworkAccess | null;
  /** The browser's own answer, which is all that Tailscale HTTPS needs. */
  readonly browserAllows: boolean;
}

export const useLocalNetworkAccessStore = create<LocalNetworkState>(() => ({
  access: null,
  browserAllows: false,
}));

/** Set once the user tapped "Connect on this network" in this browser. */
const CHOSEN_KEY = "threadlines:connect-on-this-network:v1";

let known: Promise<void> | null = null;
/** Holds the tap for this visit when the browser's storage is full. */
let chosen = false;
let permission: PermissionStatus | null = null;

export function isHttpsPage(): boolean {
  return globalThis.location?.protocol === "https:";
}

function readState({ state }: PermissionStatus): LocalNetworkState {
  const browserAllows = state === "granted";
  const isChosen = chosen || localStorage.getItem(CHOSEN_KEY) !== null;
  return { access: browserAllows && !isChosen ? "prompt" : state, browserAllows };
}

/** Reads the browser's answer without asking the user anything, and follows later changes. */
async function checkAccess(): Promise<LocalNetworkState> {
  const unsupported: LocalNetworkState = { access: "unsupported", browserAllows: false };
  // Firefox has the permission too, and blocks these addresses whatever its answer.
  if (!isHttpsPage() || chromiumPlatform() === null) return unsupported;
  try {
    // TypeScript's list of permission names doesn't have this one yet.
    const status = await navigator.permissions.query({ name: "local-network" as PermissionName });
    status.addEventListener("change", () => useLocalNetworkAccessStore.setState(readState(status)));
    permission = status;
    return readState(status);
  } catch {
    return unsupported;
  }
}

/** Resolves once the store holds the browser's answer, checking it on the first call. */
export function localNetworkAccessKnown(): Promise<void> {
  known ??= checkAccess().then((state) => useLocalNetworkAccessStore.setState(state));
  return known;
}

/** Remembers the user's tap, which is enough by itself where access was allowed before it. */
export function chooseLocalNetwork(): void {
  chosen = true;
  try {
    localStorage.setItem(CHOSEN_KEY, "true");
  } catch {
    // Storage is full, so the next visit asks for the tap again.
  }
  if (permission) useLocalNetworkAccessStore.setState(readState(permission));
}

export function isLocalNetworkAllowed(): boolean {
  return useLocalNetworkAccessStore.getState().access === "granted";
}

/**
 * Calls back when more direct routes come into reach while the app is open: the
 * user allowed access, which Tailscale HTTPS needs too, or tapped where access
 * was allowed before.
 */
export function onLocalNetworkAllowed(listener: () => void): () => void {
  return useLocalNetworkAccessStore.subscribe((now, before) => {
    if (before.access === null) return;
    const isNewlyChosen = now.access === "granted" && before.access !== "granted";
    if (isNewlyChosen || (now.browserAllows && !before.browserAllows)) listener();
  });
}
