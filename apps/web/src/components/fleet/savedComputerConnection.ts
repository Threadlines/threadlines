/**
 * Whether a saved computer is reachable right now, in a word. Apart from
 * fleet.logic.ts, the Fleet page's model, because the sidebar's rows need only
 * this at startup.
 */
import type {
  SavedEnvironmentRecord,
  SavedEnvironmentRuntimeState,
} from "../../environments/runtime";
import type { FleetConnection } from "./fleet.logic";

/**
 * Whether this app's sign-in to a saved computer has ended, so connecting it
 * again takes a new code from it. An SSH computer signs itself in again, and
 * one still being added is waiting to be allowed.
 */
export function savedComputerNeedsNewCode(
  record: SavedEnvironmentRecord,
  runtime: SavedEnvironmentRuntimeState | null | undefined,
): boolean {
  const relayLink = record.relay && "version" in record.relay ? record.relay : null;
  return (
    !record.desktopSsh &&
    !relayLink?.pendingRequest &&
    runtime?.connectionState !== "connected" &&
    runtime?.authState === "requires-auth"
  );
}

export const savedComputerStatusLabels: Record<FleetConnection, string | null> = {
  connected: null,
  offline: "Offline",
  reconnecting: "Reconnecting",
  "needs-code": "Needs code",
  disconnected: "Disconnected",
};

export function savedComputerConnection(
  record: SavedEnvironmentRecord,
  runtime: SavedEnvironmentRuntimeState | undefined,
): FleetConnection {
  const connectionState = runtime?.connectionState ?? "disconnected";
  if (record.disconnectedByUser && connectionState !== "connected") return "disconnected";
  // A relay computer parked in an offline hold still offers Stop trying via
  // waitingToReconnect, but reads offline on the graph until an active retry runs.
  const waitingDirect = !record.relay && runtime?.waitingToReconnect === true;
  return connectionState === "connected"
    ? "connected"
    : connectionState === "connecting" || waitingDirect
      ? "reconnecting"
      : savedComputerNeedsNewCode(record, runtime)
        ? "needs-code"
        : "offline";
}
