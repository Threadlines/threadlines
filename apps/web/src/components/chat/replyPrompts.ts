import type { EnvironmentId } from "@threadlines/contracts";
import { hasWaitingCommandCard } from "@threadlines/shared/goalWaitPause";
import { isPromptReply } from "@threadlines/shared/replyPrompts";
import { hasPendingSecretRequest } from "@threadlines/shared/secretRequestState";
import { hasPendingSettingsChange } from "@threadlines/shared/settingsChangeState";
import {
  getSavedEnvironmentRuntimeState,
  type SavedEnvironmentRuntimeState,
} from "../../environments/runtime";
import { resolvePrimaryReadiness } from "../../hooks/useComputerServerSettings";
import { getPrimaryServerConfigConnectEpoch, getServerConfig } from "../../rpc/serverState";
import { getWsConnectionStatus } from "../../rpc/wsConnectionState";
import type { ChatMessage, Thread } from "../../types";

/**
 * A server that predates the reply check would accept the click as ordinary
 * text. Use only the owning computer's current snapshot, including at click
 * time when the store may already be ahead of the rendered controls.
 */
export function replyPromptConfig(
  environmentId: EnvironmentId,
  primaryEnvironmentId: EnvironmentId | null,
  appServerConfig = getServerConfig(),
  saved: SavedEnvironmentRuntimeState | null = getSavedEnvironmentRuntimeState(environmentId),
  ws = getWsConnectionStatus(),
  snapshotConnectEpoch = getPrimaryServerConfigConnectEpoch(),
) {
  const primary = environmentId === primaryEnvironmentId;
  const config = primary ? appServerConfig : saved?.serverConfig;
  if (
    config?.environment.environmentId !== environmentId ||
    !config.environment.capabilities.replyPrompts
  )
    return null;
  const ready = primary
    ? resolvePrimaryReadiness({
        appServerConfig,
        wsPhase: ws.phase,
        wsHasConnected: ws.hasConnected,
        wsConnectEpoch: ws.connectEpoch ?? 0,
        snapshotConnectEpoch,
      }).isConfigReady
    : saved?.connectionState === "connected" && !saved.serverConfigStale;
  return ready ? config : null;
}

/** The shell and detail streams can arrive in either order. Respect a wait in either one. */
export function canOfferReplyPrompts(thread: Thread, reply: ChatMessage): boolean {
  return (
    !thread.session?.activeTurnId &&
    !thread.pendingChildApproval &&
    !thread.pendingSettingsChange &&
    !hasPendingSettingsChange(thread.settingsRequests) &&
    !thread.pendingSecretRequest &&
    !hasPendingSecretRequest(thread.secretRequests) &&
    !thread.pendingPeerMessage &&
    !thread.peerMessages?.pending.length &&
    !thread.awaitedChildThreadCount &&
    !hasWaitingCommandCard(thread) &&
    isPromptReply(thread, reply)
  );
}
