import { useQuery } from "@tanstack/react-query";
import { RELAY_DEVICE_SESSION_SUBJECT, type EnvironmentId } from "@threadlines/contracts";
import { placeById } from "@threadlines/shared/appPlaces";
import { Switch } from "../ui/switch";
import { useReadyFleetConfigs } from "./fleetSoftware";
import { desktopQuery, useDesktopCommand } from "./fleetDesktopUpdates";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { deviceDisplayName, deviceDisplayNames } from "../../deviceNames";
import {
  revokeServerClientSession,
  usePrimaryEnvironmentDescriptor,
  type ServerClientSessionRecord,
} from "../../environments/primary";
import { DeviceAccessRow } from "../settings/connections/DeviceAccessRow";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { failureNotice, toastManager } from "../ui/toast";
import { useFleetData } from "./FleetLayout";

/** Only this computer's owner can manage its sign-ins. Peer links have their own Unlink flow. */
export function FleetDevicesGroup({ label }: { readonly label: string }) {
  const navigate = useNavigate();
  const { isOwner, clientSessions } = useFleetData();
  const primary = usePrimaryEnvironmentDescriptor();
  const canRename = primary?.capabilities.deviceNames === true;
  const configFor = useReadyFleetConfigs();
  const environmentId = primary?.environmentId;
  const [selected, setSelected] = useState<ServerClientSessionRecord["sessionId"] | null>(null);
  const [removing, setRemoving] = useState(false);
  const devices = isOwner
    ? clientSessions.filter((session) => !session.current && session.role !== "peer")
    : [];
  const names = deviceDisplayNames(devices);
  const nameOf = (device: ServerClientSessionRecord) =>
    names.get(device.sessionId) ?? deviceDisplayName(device.client);
  const device = devices.find((session) => session.sessionId === selected);
  const remove = async () => {
    if (!device || removing) return;
    setRemoving(true);
    try {
      await revokeServerClientSession(device.sessionId);
      setSelected(null);
    } catch (error) {
      toastManager.add(failureNotice({ title: "Couldn't remove access", error }));
    } finally {
      setRemoving(false);
    }
  };
  return (
    <SettingsSection place="fleet.devices">
      {devices.map((session) => (
        <DeviceAccessRow
          key={session.sessionId}
          updateAccess={
            environmentId &&
            session.role === "client" &&
            (session.subject === "one-time-token" ||
              session.subject === RELAY_DEVICE_SESSION_SUBJECT) &&
            configFor(environmentId)?.fleetUpdateProtocol === 1 ? (
              <AppUpdateAccess
                id={environmentId}
                label={label}
                name={nameOf(session)}
                session={session}
              />
            ) : null
          }
          clientSession={session}
          shownAs={nameOf(session)}
          canRename={canRename}
          revokingClientSessionId={removing ? selected : null}
          onRevokeSession={setSelected}
        />
      ))}
      <SettingsRow
        title={placeById("settings.connections").title}
        description={`Manage how devices connect to ${label}.`}
        control={
          <Button
            size="xs"
            variant="outline"
            onClick={() => void navigate({ to: "/settings/connections" })}
          >
            Open Connections settings
          </Button>
        }
      />
      {device ? (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open && !removing) setSelected(null);
          }}
        >
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                Remove {nameOf(device)}'s access to {label}?
              </AlertDialogTitle>
              <AlertDialogDescription>
                This signs the device out. Threads keep running on {label}.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose disabled={removing} render={<Button variant="outline" />}>
                Cancel
              </AlertDialogClose>
              <Button disabled={removing} variant="destructive" onClick={() => void remove()}>
                {removing ? "Removing..." : "Remove access"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      ) : null}
    </SettingsSection>
  );
}

function AppUpdateAccess({
  id,
  label,
  name,
  session,
}: {
  id: EnvironmentId;
  label: string;
  name: string;
  session: ServerClientSessionRecord;
}) {
  const query = useQuery(desktopQuery(id));
  const mutation = useDesktopCommand(id, label);
  const [asking, setAsking] = useState(false);
  const grants = query.data?.grants;
  const supportsForce = query.data?.forceGrants !== undefined;
  if (!grants || query.isError) return null;
  const allowed = grants.includes(session.sessionId);
  if (!allowed && !query.data?.desktop) return null;
  const change = (nextAllowed: boolean) => {
    setAsking(false);
    mutation.mutate({
      command: {
        action: "access",
        sessionId: session.sessionId,
        allowed: nextAllowed,
        ...(nextAllowed && supportsForce ? { forceAllowed: true } : {}),
      },
    });
  };
  return (
    <>
      <label className="flex w-fit items-center gap-2 pt-1 text-xs text-muted-foreground">
        <Switch
          size="sm"
          aria-label={`Allow ${name} to update Threadlines on ${label}`}
          checked={allowed}
          disabled={mutation.isPending}
          onCheckedChange={(next) => (next ? setAsking(true) : change(false))}
        />
        Allow app updates
      </label>
      {asking ? (
        <AlertDialog open onOpenChange={setAsking}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                Allow {name} to update Threadlines on {label}?
              </AlertDialogTitle>
              <AlertDialogDescription>
                {supportsForce
                  ? `This device can download updates and restart Threadlines on ${label}, including while threads or terminals are active. Active transfers and agent updates still block restarts. You can turn this off at any time.`
                  : `This device can download updates and restart Threadlines when ${label} is idle. You can turn this off at any time.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
              <Button onClick={() => change(true)}>Allow updates</Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      ) : null}
    </>
  );
}
