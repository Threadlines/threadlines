import { useEffect, useState } from "react";

import { connectOnThisNetwork, type SavedEnvironmentRecord } from "../environments/runtime";
import {
  isHttpsPage,
  localNetworkAccessKnown,
  type LocalNetworkAccess,
  useLocalNetworkAccessStore,
} from "../localNetworkAccess";
import { isLocalNetworkRoute } from "../rpc/secureRelaySocket";

/** How this device can reach a computer without the relay, or what stands in the way. */
export function directConnectionAdvice(input: {
  readonly label: string;
  readonly httpsPage: boolean;
  readonly access: LocalNetworkAccess;
  /** The computer has reported a private address, which it does while connected. */
  readonly hasLocalRoute: boolean;
  /** The relay is out for today, so say what works away from the computer too. */
  readonly atDailyLimit: boolean;
}): string {
  const { label } = input;
  if (input.access === "unsupported") {
    return input.httpsPage
      ? `Set up Tailscale HTTPS on ${label} for unlimited direct use.`
      : `On the same network? Turn on Same network on ${label} for unlimited use.`;
  }
  // Browsers count Tailscale's addresses as local network too, so this stops both ways in.
  if (input.access === "denied") {
    return `Local network access is blocked, which stops direct connections to ${label}, both on the same network and over Tailscale HTTPS. You can allow it for this app in your browser's site settings.`;
  }
  // Chrome's mark is on purpose, comes back on every visit, and rules out installing the page.
  const onThisNetwork = !input.hasLocalRoute
    ? `To skip the relay on the same network, turn on Same network on ${label}. This app picks it up the next time it connects.`
    : input.access === "prompt"
      ? `On the same network as ${label}? Connect to it directly, without the relay's daily limit. Chrome will mark Threadlines as not secure while you use this, but messages stay end-to-end encrypted. Install the app first if you want it on your home screen.`
      : `Local network access is allowed, so Threadlines connects to ${label} directly whenever it's awake and on this network. Chrome marks Threadlines as not secure while it does, but messages stay end-to-end encrypted.`;
  return input.atDailyLimit
    ? `${onThisNetwork} Anywhere else, set up Tailscale HTTPS on ${label}.`
    : onThisNetwork;
}

/** A saved computer's direct connection: what to say about it, and the tap that asks for access. */
export function useDirectConnection(
  record: SavedEnvironmentRecord | null,
  options: { readonly atDailyLimit: boolean },
) {
  const access = useLocalNetworkAccessStore((state) => state.access) ?? "unsupported";
  const [asking, setAsking] = useState(false);
  useEffect(() => void localNetworkAccessKnown(), []);

  const relay = record?.relay && "version" in record.relay ? record.relay : null;
  const directRoutes = relay?.directRoutes ?? [];
  const hasLocalRoute = directRoutes.some(isLocalNetworkRoute);
  const connect = () => {
    if (!record) return;
    setAsking(true);
    void connectOnThisNetwork(record.environmentId)
      .catch(() => undefined)
      .finally(() => setAsking(false));
  };
  return {
    advice: directConnectionAdvice({
      label: record?.label ?? "this computer",
      httpsPage: isHttpsPage(),
      access,
      hasLocalRoute,
      atDailyLimit: options.atDailyLimit,
    }),
    /** The browser can open a direct way in, can ask to, or blocks the one there is. */
    available:
      access === "denied" ? directRoutes.length > 0 : access !== "unsupported" && hasLocalRoute,
    connect: hasLocalRoute && access === "prompt" ? connect : null,
    asking,
  };
}
