import { create } from "zustand";

/**
 * Whether this page may open `ws://` to a private address, which browsers
 * block on https pages until the user allows local network access.
 * `unsupported` covers browsers that can't ask, and pages with no need to:
 * http ones and the desktop app.
 */
export type LocalNetworkAccess = "unsupported" | PermissionState;

/** Null until the browser has answered the first check. */
export const useLocalNetworkAccessStore = create<{ readonly access: LocalNetworkAccess | null }>(
  () => ({ access: null }),
);

let known: Promise<void> | null = null;

export function isHttpsPage(): boolean {
  return globalThis.location?.protocol === "https:";
}

/** Reads the browser's answer without asking the user anything, and follows later changes. */
async function checkAccess(): Promise<LocalNetworkAccess> {
  if (!isHttpsPage()) return "unsupported";
  try {
    // TypeScript's list of permission names doesn't have this one yet.
    const status = await navigator.permissions.query({ name: "local-network" as PermissionName });
    status.addEventListener("change", () =>
      useLocalNetworkAccessStore.setState({ access: status.state }),
    );
    return status.state;
  } catch {
    return "unsupported";
  }
}

/** Resolves once the store holds the browser's answer, checking it on the first call. */
export function localNetworkAccessKnown(): Promise<void> {
  known ??= checkAccess().then((access) => useLocalNetworkAccessStore.setState({ access }));
  return known;
}

export function isLocalNetworkAllowed(): boolean {
  return useLocalNetworkAccessStore.getState().access === "granted";
}

/** Calls back when the user allows access while the app is open, not for an answer from before. */
export function onLocalNetworkAllowed(listener: () => void): () => void {
  return useLocalNetworkAccessStore.subscribe(({ access }, { access: before }) => {
    if (access === "granted" && before !== null && before !== "granted") listener();
  });
}
