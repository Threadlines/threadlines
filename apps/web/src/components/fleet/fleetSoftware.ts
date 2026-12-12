import type { EnvironmentId, ServerConfig } from "@threadlines/contracts";

import { readEnvironmentApi } from "../../environmentApi";
import {
  readPrimaryEnvironmentDescriptor,
  usePrimaryEnvironmentId,
} from "../../environments/primary";
import {
  type SavedEnvironmentRuntimeState,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime";
import { resolvePrimaryReadiness } from "../../hooks/useComputerServerSettings";
import {
  getPrimaryServerConfigConnectEpoch,
  getServerConfig,
  usePrimaryServerConfigConnectEpoch,
  useServerConfig,
} from "../../rpc/serverState";
import {
  getWsConnectionStatus,
  useWsConnectionStatus,
  type WsConnectionStatus,
} from "../../rpc/wsConnectionState";
import { type ProviderUpdateCandidate } from "../ProviderUpdateLaunchNotification.logic";
import { confirmedAgentUpdate } from "./fleetSoftware.logic";

function readyConfig(
  id: EnvironmentId,
  primaryId: EnvironmentId | null,
  appServerConfig: ServerConfig | null,
  ws: WsConnectionStatus,
  snapshotConnectEpoch: number,
  saved: SavedEnvironmentRuntimeState | undefined,
): ServerConfig | null {
  if (id !== primaryId) {
    return saved?.connectionState === "connected" &&
      !saved.serverConfigStale &&
      saved.serverConfig?.environment.environmentId === id
      ? saved.serverConfig
      : null;
  }
  if (appServerConfig?.environment.environmentId !== id) return null;
  const readiness = resolvePrimaryReadiness({
    appServerConfig,
    wsPhase: ws.phase,
    wsHasConnected: ws.hasConnected,
    wsConnectEpoch: ws.connectEpoch ?? 0,
    snapshotConnectEpoch,
  });
  return readiness.isConfigReady ? appServerConfig : null;
}

/** A phone's app-wide snapshot can follow a different computer as the user navigates. */
export function useReadyFleetConfigs() {
  const primaryId = usePrimaryEnvironmentId();
  const config = useServerConfig();
  const ws = useWsConnectionStatus();
  const epoch = usePrimaryServerConfigConnectEpoch();
  const saved = useSavedEnvironmentRuntimeStore((state) => state.byId);
  return (id: EnvironmentId) => readyConfig(id, primaryId, config, ws, epoch, saved[id]);
}

export function readReadyFleetConfig(id: EnvironmentId) {
  return readyConfig(
    id,
    readPrimaryEnvironmentDescriptor()?.environmentId ?? null,
    getServerConfig(),
    getWsConnectionStatus(),
    getPrimaryServerConfigConnectEpoch(),
    useSavedEnvironmentRuntimeStore.getState().byId[id],
  );
}

export async function updateFleetAgent(id: EnvironmentId, offered: ProviderUpdateCandidate) {
  const config = readReadyFleetConfig(id);
  const update = readEnvironmentApi(id)?.providers?.updateProvider;
  if (!config || !update)
    throw new Error("Reconnect to the computer and review its updates again.");
  const input = confirmedAgentUpdate(offered, config.providers);
  if (!input) throw new Error("The available update changed. Review it again.");
  const result = await update(input);
  return result.providers.find((provider) => provider.instanceId === input.instanceId);
}
