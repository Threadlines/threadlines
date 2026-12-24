import { useQuery } from "@tanstack/react-query";
import {
  type EnvironmentId,
  type FleetIdleUpdate,
  type FleetUpdateStatus,
  hasPendingIdleUpdate,
} from "@threadlines/contracts";

import { usePrimaryEnvironmentId } from "../../environments/primary";

/** Where a computer's updater status is cached (`desktopQuery` fetches it). */
export const fleetDesktopQueryKey = (id: EnvironmentId | null) => ["fleet-desktop", id] as const;

/** The request to restart a computer's app, while it waits or restarts. */
export function waitingRestart(update: FleetIdleUpdate | undefined): FleetIdleUpdate | null {
  return update?.target.kind === "app" && hasPendingIdleUpdate(update) ? update : null;
}

/** Fleet's "Update when idle" waits for terminals too, this app's own request doesn't. */
export const restartsWhen = (waiting: FleetIdleUpdate) =>
  waiting.stopTerminals ? "when agents finish" : "when idle";

/**
 * "Restart when agents finish" as it stands on this computer. It only reads
 * what `useWatchRestartWhenAgentsFinish` fetched, and lives apart from it: the
 * update button is startup code, and the rest brings Fleet along.
 */
export function useWaitingRestart(): FleetIdleUpdate | null {
  const { data } = useQuery<FleetUpdateStatus | null>({
    queryKey: fleetDesktopQueryKey(usePrimaryEnvironmentId()),
    enabled: false,
    gcTime: 0,
  });
  return waitingRestart(data?.idleUpdate);
}
