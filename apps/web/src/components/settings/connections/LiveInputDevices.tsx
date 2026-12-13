/** Desktop controls for the paired sign-ins allowed to share unfinished answers. */
import {
  isThreadInputDevice,
  isThreadInputHost,
  type AuthSessionId,
  type ExecutionEnvironmentDescriptor,
} from "@threadlines/contracts";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import {
  isPrimaryEnvironmentOnThisComputer,
  readPrimaryEnvironmentDescriptor,
  usePrimaryEnvironmentDescriptor,
} from "~/environments/primary";
import { readEnvironmentConnection, subscribeEnvironmentConnections } from "~/environments/runtime";
import type { AuthAccessState } from "~/hooks/useAuthAccess";
import {
  getPrimaryServerConfigConnectEpoch,
  getServerConfig,
  usePrimaryServerConfigConnectEpoch,
  useServerConfig,
} from "~/rpc/serverState";
import { getWsConnectionStatus, useWsConnectionStatus } from "~/rpc/wsConnectionState";
import { Switch } from "../../ui/switch";

/** Both the desktop bootstrap and the connected backend must identify the same capable host. */
function liveInputHostId(
  primary: ExecutionEnvironmentDescriptor | null,
  server: ExecutionEnvironmentDescriptor | undefined,
) {
  return primary?.capabilities.threadInput === true &&
    server?.environmentId === primary.environmentId &&
    server.capabilities.threadInput === true &&
    isPrimaryEnvironmentOnThisComputer()
    ? primary.environmentId
    : null;
}

/** A snapshot only belongs to the desktop session and socket that asked for it. */
interface DeviceSelection {
  readonly source: {
    readonly connection: NonNullable<ReturnType<typeof readEnvironmentConnection>>;
    readonly epoch: number;
    readonly host: AuthSessionId;
  };
  readonly ids: readonly AuthSessionId[];
}

/** Share one selection stream across the device rows, including paired devices currently offline. */
export function useLiveInputDevices(auth: AuthAccessState, authEpoch: number | undefined) {
  const environmentId = liveInputHostId(
    usePrimaryEnvironmentDescriptor(),
    useServerConfig()?.environment,
  );
  const configEpoch = usePrimaryServerConfigConnectEpoch();
  const { phase, connectEpoch } = useWsConnectionStatus();
  const host = auth.clientSessions.find((session) => session.current);
  const supported =
    environmentId !== null &&
    host &&
    isThreadInputHost(host) &&
    auth.clientSessions.some(isThreadInputDevice);
  const connection = useSyncExternalStore(subscribeEnvironmentConnections, () =>
    supported ? readEnvironmentConnection(environmentId) : null,
  );
  const matching = connection?.kind === "primary" && connection.environmentId === environmentId;
  const ready =
    supported &&
    matching &&
    phase === "connected" &&
    connectEpoch === configEpoch &&
    connectEpoch === authEpoch &&
    host.connected &&
    !auth.isLoading;
  const hostId = host?.sessionId;
  const source = useMemo(
    () => (ready && hostId ? { connection, epoch: configEpoch, host: hostId } : null),
    [ready, connection, configEpoch, hostId],
  );
  const [snapshot, setSnapshot] = useState<DeviceSelection | null>();
  useEffect(() => {
    if (!source) return;
    let active = true;
    const retrying = () => {
      if (active) setSnapshot(null);
    };
    const unsubscribe = source.connection.client.threadInput.devices(
      (ids) => {
        if (active) setSnapshot({ source, ids });
      },
      { onRetry: retrying, onResubscribe: retrying },
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [source]);

  if (!supported || (connection && !matching)) return null;
  const selection = source && snapshot?.source === source ? snapshot : null;
  return {
    selection,
    description: selection ? (
      "This computer and the devices you select can see, edit and send draft answers to live questions."
    ) : (
      <span role="status">
        {!source || snapshot === null
          ? "Reconnecting to check which devices can sync draft answers…"
          : "Checking which devices can sync draft answers…"}
      </span>
    ),
  };
}

/** Only the server's stream can mark a device selected, even when a save finishes late. */
export function LiveInputDeviceSwitch({
  selection,
  sessionId,
  shownAs,
  removing,
}: {
  readonly selection: DeviceSelection;
  readonly sessionId: AuthSessionId;
  readonly shownAs: string;
  readonly removing: boolean;
}) {
  // The RPC acknowledgement and the selection snapshot can arrive in either order.
  const [status, setStatus] = useState<"idle" | "saving" | "failed" | { before: DeviceSelection }>(
    "idle",
  );
  const saving = status === "saving" || (typeof status === "object" && status.before === selection);
  const disabled = removing || saving;
  async function change(allowed: boolean) {
    if (disabled) return;
    const { connection, epoch } = selection.source;
    const { environmentId } = connection;
    const ws = getWsConnectionStatus();
    // The socket can change between drawing the switch and handling its click.
    if (
      ws.phase !== "connected" ||
      ws.connectEpoch !== epoch ||
      getPrimaryServerConfigConnectEpoch() !== epoch ||
      liveInputHostId(readPrimaryEnvironmentDescriptor(), getServerConfig()?.environment) !==
        environmentId ||
      readEnvironmentConnection(environmentId) !== connection
    ) {
      setStatus("failed");
      return;
    }
    setStatus("saving");
    try {
      await connection.client.threadInput.setDevice({ sessionId, allowed });
      setStatus({ before: selection });
    } catch {
      setStatus("failed");
    }
  }
  return (
    <>
      <label className="flex w-fit items-center gap-2 pt-1 text-xs text-muted-foreground select-none">
        <Switch
          size="sm"
          aria-label={`Sync draft answers with ${shownAs}`}
          checked={selection.ids.includes(sessionId)}
          disabled={disabled}
          onCheckedChange={(allowed) => void change(allowed)}
        />
        Sync draft answers
        {saving && <span role="status">Saving…</span>}
      </label>
      {status === "failed" && (
        <p role="alert" className="text-xs text-warning-foreground">
          Couldn’t confirm the change. Try again.
        </p>
      )}
    </>
  );
}
