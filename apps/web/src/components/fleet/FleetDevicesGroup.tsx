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
  const [asking, setAsking] = useState<"idle" | "force" | null>(null);
  const grants = query.data?.grants;
  const forceGrants = query.data?.forceGrants;
  if (!grants || query.isError) return null;
  const allowed = grants.includes(session.sessionId);
  const forceAllowed = allowed && (forceGrants?.includes(session.sessionId) ?? false);
  if (!allowed && !query.data?.desktop) return null;
  const change = (update: { allowed?: boolean; forceAllowed?: boolean }) => {
    setAsking(null);
    mutation.mutate({
      command: {
        action: "access",
        sessionId: session.sessionId,
        ...(update.allowed !== undefined ? { allowed: update.allowed } : {}),
        ...(update.forceAllowed !== undefined ? { forceAllowed: update.forceAllowed } : {}),
      },
    });
  };
  return (
    <>
      <div className="flex flex-col gap-1.5 pt-1">
        <label className="flex w-fit items-center gap-2 text-xs text-muted-foreground">
          <Switch
            size="sm"
            aria-label={`Allow ${name} to update Threadlines on ${label}`}
            checked={allowed}
            disabled={mutation.isPending}
            onCheckedChange={(next) => (next ? setAsking("idle") : change({ allowed: false }))}
          />
          Allow app updates
        </label>
        {allowed && forceGrants !== undefined ? (
          <label className="flex w-fit items-center gap-2 text-xs text-muted-foreground">
            <Switch
              size="sm"
              aria-label={`Allow ${name} to force restart Threadlines on ${label}`}
              checked={forceAllowed}
              disabled={mutation.isPending}
              onCheckedChange={(next) =>
                next ? setAsking("force") : change({ forceAllowed: false })
              }
            />
            Allow restarting with active work
          </label>
        ) : null}
      </div>
      {asking ? (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open) setAsking(null);
          }}
        >
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {asking === "force"
                  ? `Allow ${name} to restart ${label} while busy?`
                  : `Allow ${name} to update Threadlines on ${label}?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {asking === "force"
                  ? `This device can force a Threadlines restart even when threads or terminals are active on ${label}. Active transfers and agent updates still block restarts. You can turn this off at any time.`
                  : `This device can download updates and restart Threadlines when ${label} is idle. You can turn this off at any time.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
              <Button
                onClick={() =>
                  asking === "force" ? change({ forceAllowed: true }) : change({ allowed: true })
                }
              >
                {asking === "force" ? "Allow force restarts" : "Allow updates"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      ) : null}
    </>
  );
}
