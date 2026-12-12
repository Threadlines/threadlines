import type { EnvironmentId } from "@threadlines/contracts";
import { RELAY_ONLINE_WATCH } from "@threadlines/contracts/relay";
import { relayDeviceSocketUrl } from "@threadlines/shared/relayJoin";

import { relayWebSocketProtocols } from "../../relayTransport";
import { readRelayDeviceCredentials } from "./relayCredentials";

const watches = new Map<EnvironmentId, AbortController>();

export function stopRelayOnlineWatch(id: EnvironmentId): void {
  watches.get(id)?.abort();
  watches.delete(id);
}

export function stopRelayOnlineWatches(): void {
  for (const id of watches.keys()) stopRelayOnlineWatch(id);
}

/**
 * Listen until the computer answers a handshake. A host can have a live
 * control socket but still fail to answer, so keep listening for its return.
 * This socket sends no heartbeats or other traffic while waiting.
 */
export async function watchRelayOnline(
  id: EnvironmentId,
  relay: { relayOrigin: string; hostId: string; deviceId: string },
  onOnline: () => void,
  onRevoked: () => void,
  isPaused: () => boolean,
): Promise<void> {
  if (watches.has(id)) return;
  const controller = new AbortController();
  watches.set(id, controller);
  const { signal } = controller;
  const credentials = await readRelayDeviceCredentials(id);
  if (!credentials || signal.aborted) return;
  const url = new URL("watch-online", relayDeviceSocketUrl(relay));
  const protocols = [...relayWebSocketProtocols(credentials.deviceSecret)];

  const listen = (canRestore: boolean) => {
    if (signal.aborted) return;
    const socket = new WebSocket(url, protocols);
    const close = () => socket.close();
    signal.addEventListener("abort", close, { once: true });
    let listening = false;
    socket.addEventListener(
      "open",
      () => {
        listening = true;
      },
      { once: true },
    );
    socket.addEventListener("message", ({ data }) => {
      if (signal.aborted) return;
      if (data === RELAY_ONLINE_WATCH.online) onOnline();
      if (data === RELAY_ONLINE_WATCH.revoked) onRevoked();
      // Another tab listening does not mean it connected. Let this tab
      // keep its normal retries without taking the watch back.
      if (data === RELAY_ONLINE_WATCH.replaced) controller.abort();
    });
    socket.addEventListener(
      "close",
      () => {
        signal.removeEventListener("abort", close);
        // Older relays reject the endpoint. Do not try it again on every retry.
        if (!listening || signal.aborted) return;
        if (canRestore && isPaused()) {
          // No scheduled attempt remains to restore a dropped listener. Give
          // it one more try without starting a second, indefinite retry loop.
          const timer = setTimeout(() => listen(false), 5_000);
          signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
        } else {
          watches.delete(id);
        }
      },
      { once: true },
    );
  };
  listen(true);
}
