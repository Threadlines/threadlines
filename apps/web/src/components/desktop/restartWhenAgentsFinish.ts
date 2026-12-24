import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type DesktopUpdateState,
  type EnvironmentId,
  type FleetIdleUpdate,
} from "@threadlines/contracts";
import { useEffect, useRef } from "react";

import { usePrimaryEnvironmentId } from "../../environments/primary";
import { desktopQuery, useDesktopCommand } from "../fleet/fleetDesktopUpdates";
import { useReadyFleetConfigs } from "../fleet/fleetSoftware";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { waitingRestart } from "./waitingRestart";

/** How long the app waits for its agents before it gives up. */
const WAIT_HOURS = 8;
const WAITING_POLL_MS = 10_000;

/** Never fetched: stands in until the app knows this computer's id. */
const NO_ENVIRONMENT = "" as EnvironmentId;

/**
 * The update prompt's "Restart when agents finish": an idle update of this
 * computer's app by its own server (idleUpdates.ts), the same request Fleet
 * shows. It says what waits, and how to ask for it or call it off.
 */
export function useRestartWhenAgentsFinish(version: string | null): {
  readonly waiting: FleetIdleUpdate | null;
  /** Null while this computer can't take the request. */
  readonly schedule: (() => void) | null;
  readonly cancel: () => void;
  readonly isPending: boolean;
} {
  const id = usePrimaryEnvironmentId() ?? NO_ENVIRONMENT;
  const ready = !!useReadyFleetConfigs()(id)?.fleetIdleUpdates;
  const status = useQuery(desktopQuery(id, false)).data;
  const { mutate, isPending } = useDesktopCommand(id, "this computer");
  const waiting = waitingRestart(status?.idleUpdate);
  const desktop = status?.desktop;
  const offerId = desktop?.offerId ?? null;
  const target =
    desktop?.stage === "downloaded" && offerId !== null && version === desktop.version && version
      ? { kind: "app" as const, offerId, version, currentVersion: desktop.currentVersion }
      : null;
  return {
    waiting,
    isPending,
    schedule:
      ready && status?.allowed && target && !waiting
        ? () =>
            mutate(
              {
                command: { action: "schedule", target, hours: WAIT_HOURS, stopTerminals: true },
              },
              {
                onSuccess: () => {
                  toastManager.add({
                    type: "success",
                    title: "Threadlines will restart when agents finish",
                    description: "Click the update button to restart now or cancel.",
                  });
                },
              },
            )
        : null,
    cancel: () => {
      if (waiting) {
        mutate({ command: { action: "cancelIdle", requestId: waiting.requestId } });
      }
    },
  };
}

const ENDED_WITHOUT_RESTART: Partial<Record<FleetIdleUpdate["phase"], string>> = {
  expired: "Work didn't finish in time. The update is still ready to install.",
  changed: "A different update replaced the downloaded one. Click the update button to get it.",
  failed: "The install didn't start. Click the update button to try again.",
};

/**
 * Keeps the request current and says when it ended without a restart. Mounted
 * once, at the root. It asks once per downloaded update, then only while a
 * request waits: every answer has the server look over its threads and
 * terminals.
 */
export function useWatchRestartWhenAgentsFinish(state: DesktopUpdateState | null): void {
  const id = usePrimaryEnvironmentId() ?? NO_ENVIRONMENT;
  const client = useQueryClient();
  const version = state?.downloadedVersion ?? null;
  const config = useReadyFleetConfigs()(id);
  const supported = !!config?.fleetIdleUpdates && config.fleetUpdateProtocol === 1;
  const update = useQuery({
    ...desktopQuery(id),
    // A newer release replaces the download and ends the request, so keep
    // watching one that waits.
    enabled: ({ state: { data } }) =>
      supported && (version !== null || waitingRestart(data?.idleUpdate) !== null),
    refetchInterval: ({ state: { data } }) =>
      waitingRestart(data?.idleUpdate) ? WAITING_POLL_MS : false,
  }).data?.idleUpdate;

  const askedFor = useRef(version);
  useEffect(() => {
    if (askedFor.current === version) return;
    askedFor.current = version;
    void client.invalidateQueries({ queryKey: desktopQuery(id).queryKey });
  }, [client, id, version]);

  const last = useRef<FleetIdleUpdate | null>(null);
  useEffect(() => {
    const waited = last.current;
    last.current = waitingRestart(update);
    if (!waited || !update || update.requestId !== waited.requestId) return;
    const why = ENDED_WITHOUT_RESTART[update.phase];
    if (!why) return;
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: "Threadlines didn't restart",
        description: why,
        timeout: 0,
      }),
    );
  }, [update]);
}
