import { RELAY_DEVICE_SESSION_SUBJECT as RELAY_DEVICE_SUBJECT } from "@threadlines/contracts";
import { MonitorIcon, SmartphoneIcon } from "lucide-react";
import { memo } from "react";

import { deviceDisplayName, deviceOwnName } from "../../../deviceNames";
import type { ServerClientSessionRecord } from "../../../environments/primary";
import { useRelativeTimeTick } from "../../../hooks/useRelativeTimeTick";
import { cn } from "../../../lib/utils";
import { formatRelativeTimeLabel } from "../../../timestampFormat";
import { openDeviceRenameDialog } from "../../DeviceRenameDialog";
import { Button } from "../../ui/button";
import { SETTINGS_GROUP_ROW_CLASS } from "../settingsLayout";
import { ConnectionStatusDot, formatAccessTimestamp } from "./ConnectionStatusDot";

type DeviceAccessRowProps = {
  clientSession: ServerClientSessionRecord;
  /** Its name as the list shows it (deviceDisplayNames). */
  shownAs: string;
  /** This computer takes device names. */
  canRename: boolean;
  updateAccess?: React.ReactNode;
  revokingClientSessionId: string | null;
  onRevokeSession: (sessionId: ServerClientSessionRecord["sessionId"]) => void;
};

function deviceKindLabel(
  deviceType: ServerClientSessionRecord["client"]["deviceType"],
): string | null {
  switch (deviceType) {
    case "desktop":
      return "Computer";
    case "mobile":
      return "Phone";
    case "tablet":
      return "Tablet";
    default:
      return null;
  }
}

/**
 * One device that can use this computer. Devices that joined with a code show
 * as Computer / Phone with their platform; same-network links say so.
 */
export const DeviceAccessRow = memo(function DeviceAccessRow({
  clientSession,
  shownAs,
  canRename,
  updateAccess,
  revokingClientSessionId,
  onRevokeSession,
}: DeviceAccessRowProps) {
  const nowMs = useRelativeTimeTick(30_000);
  const isLive = clientSession.connected;
  const lastConnectedAt = clientSession.lastConnectedAt;
  const isRelayDevice = clientSession.subject === RELAY_DEVICE_SUBJECT;
  const statusText = isLive
    ? "Connected now"
    : lastConnectedAt
      ? `Last connected ${formatRelativeTimeLabel(lastConnectedAt, nowMs)}`
      : "Not connected yet";
  const KindIcon =
    clientSession.client.deviceType === "mobile" || clientSession.client.deviceType === "tablet"
      ? SmartphoneIcon
      : MonitorIcon;
  const metaBits = [
    deviceKindLabel(clientSession.client.deviceType),
    isRelayDevice ? null : "Same network",
    clientSession.client.os ?? null,
    isRelayDevice ? null : (clientSession.client.browser ?? null),
    statusText,
  ].filter((value): value is string => value !== null);

  return (
    <div className={cn(SETTINGS_GROUP_ROW_CLASS, "px-3.5 py-3")}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <ConnectionStatusDot
              tooltipText={
                lastConnectedAt ? `Last connected ${formatAccessTimestamp(lastConnectedAt)}` : null
              }
              dotClassName={isLive ? "bg-success" : "bg-muted-foreground/30"}
            />
            <KindIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <h3 className="truncate text-[13px] font-semibold text-foreground">{shownAs}</h3>
          </div>
          <p className="text-xs text-muted-foreground">{metaBits.join(" · ")}</p>
          {updateAccess}
        </div>
        <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
          {canRename ? (
            <Button
              size="xs"
              variant="outline"
              data-testid={`device-rename-${clientSession.sessionId}`}
              onClick={() =>
                openDeviceRenameDialog({
                  sessionId: clientSession.sessionId,
                  shownAs,
                  label: deviceDisplayName(clientSession.client),
                  deviceLabel: deviceOwnName(clientSession.client),
                })
              }
            >
              Rename
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={revokingClientSessionId === clientSession.sessionId}
            onClick={() => void onRevokeSession(clientSession.sessionId)}
          >
            {revokingClientSessionId === clientSession.sessionId ? "Removing..." : "Remove access"}
          </Button>
        </div>
      </div>
    </div>
  );
});
