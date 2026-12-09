/**
 * Settings › Alerts › On this device: how this device tells the user about threads.
 * Play a sound works on every device (components/AlertSoundRuntime.tsx). The
 * rest are this device's phone alerts (pushAlerts.ts), shown where it can get
 * them: one switch turns them on, three choose which ones, one keeps them
 * quiet while a computer is in use, and each paired computer says whether it
 * sends them, with a test alert to prove it.
 */
import type { EnvironmentId, PushAlertKinds } from "@threadlines/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@threadlines/contracts/settings";
import { placeById, type SettingsPlaceId } from "@threadlines/shared/appPlaces";
import { useMemo, useState } from "react";

import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { Switch } from "../components/ui/switch";
import { useSettings, useUpdateSettings } from "../hooks/useSettings";
import { previewAlertSound } from "../lib/alertSoundPlayer";
import {
  readEnvironmentDescriptor,
  useSavedEnvironmentRegistryStore,
} from "../environments/runtime";
import {
  type ComputerAlertStatus,
  disablePushAlerts,
  enablePushAlerts,
  pushAlertsSupport,
  relayLinkOf,
  sendTestPushAlert,
  setPushAlertKind,
  setPushAlertsQuietAtComputer,
  usePushAlertsStore,
} from "./pushAlerts";

/** The kinds of alert, in the order the section lists them, each one a place. */
const KIND_ROWS = [
  { kind: "needs_you", place: "general.alertNeedsYou" },
  { kind: "finished", place: "general.alertFinished" },
  { kind: "failed", place: "general.alertFailed" },
] as const satisfies ReadonlyArray<{
  readonly kind: keyof PushAlertKinds;
  readonly place: SettingsPlaceId;
}>;

function describeStatus(
  status: ComputerAlertStatus | undefined,
  { staysQuiet }: { readonly staysQuiet: boolean },
): string {
  switch (status?.state) {
    case "on":
      return staysQuiet
        ? "Sends alerts to this device."
        : "Sends alerts to this device. Update Threadlines there to keep it quiet while you're at a computer.";
    case "older":
      return "Needs a newer Threadlines to send alerts.";
    case "not-paired":
      return "Added by address, so it can't send alerts. Connect it with a code to get them.";
    case "failed":
      return status.detail;
    case "connecting":
    case undefined:
      return "Turns on when it's connected.";
  }
}

function ComputerRow({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const status = usePushAlertsStore((state) => state.statusByEnvironmentId[environmentId]);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const quietAtComputer = usePushAlertsStore((state) => state.quietAtComputer);
  const descriptor = readEnvironmentDescriptor(environmentId);
  const staysQuiet =
    !quietAtComputer || descriptor === null || descriptor.capabilities.phoneAlertControls === true;
  return (
    <SettingsRow
      title={label}
      description={describeStatus(status, { staysQuiet })}
      status={testResult}
      control={
        status?.state === "on" ? (
          <Button
            size="sm"
            variant="outline"
            disabled={testing}
            onClick={async () => {
              setTesting(true);
              setTestResult(await sendTestPushAlert(environmentId));
              setTesting(false);
            }}
          >
            {testing ? "Sending…" : "Send a test"}
          </Button>
        ) : null
      }
    />
  );
}

/** Whether alerts can show on this device at all: support, and a computer to hear from. */
function useAlertComputers() {
  const savedById = useSavedEnvironmentRegistryStore((state) => state.byId);
  return useMemo(
    () => Object.values(savedById).filter((record) => relayLinkOf(record) !== null),
    [savedById],
  );
}

export function PushAlertsSettingsSection() {
  const support = pushAlertsSupport();
  const enabled = usePushAlertsStore((state) => state.enabled);
  const permission = usePushAlertsStore((state) => state.permission);
  const computers = useAlertComputers();

  // Phone alerts need support here and a computer to hear from; the sound doesn't.
  const pushShown = support !== "unsupported" && computers.length > 0;
  const on = pushShown && support === "supported" && enabled && permission === "granted";
  return (
    <SettingsSection place="general.alerts">
      <AlertSoundRow />
      {pushShown ? <AlertsOnThisDeviceRow /> : null}
      {on ? KIND_ROWS.map((row) => <AlertKindRow key={row.kind} kind={row.kind} nested />) : null}
      {on ? <AlertsQuietAtComputerRow nested /> : null}
      {on
        ? computers.map((record) => (
            <ComputerRow
              key={record.environmentId}
              environmentId={record.environmentId}
              label={record.label}
            />
          ))
        : null}
    </SettingsSection>
  );
}

/** A sound in the open app when an agent finishes or needs the user, on any device. */
export function AlertSoundRow() {
  const on = useSettings((settings) => settings.alertSound);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="general.alertSound"
      resetAction={
        on !== DEFAULT_UNIFIED_SETTINGS.alertSound ? (
          <SettingResetButton
            label="play a sound"
            onClick={() => updateSettings({ alertSound: DEFAULT_UNIFIED_SETTINGS.alertSound })}
          />
        ) : null
      }
      control={
        <Switch
          checked={on}
          onCheckedChange={(checked) => {
            updateSettings({ alertSound: Boolean(checked) });
            // Turning it on is a click, so the browser lets it play: hear what it sounds like.
            if (checked) previewAlertSound("done");
          }}
          aria-label={placeById("general.alertSound").title}
        />
      }
    />
  );
}

/** The switch for alerts on this device (or how to get them, on an iPhone's Safari). */
export function AlertsOnThisDeviceRow() {
  const support = pushAlertsSupport();
  const enabled = usePushAlertsStore((state) => state.enabled);
  const permission = usePushAlertsStore((state) => state.permission);
  const busy = usePushAlertsStore((state) => state.busy);
  const error = usePushAlertsStore((state) => state.error);

  if (support === "needs-home-screen") {
    return (
      <SettingsRow
        place="general.alertsOnThisDevice"
        description="Add Threadlines to your Home Screen from the Share menu, then turn alerts on in the app there."
      />
    );
  }
  const on = enabled && permission === "granted";
  return (
    <SettingsRow
      place="general.alertsOnThisDevice"
      description={
        permission === "denied"
          ? "Alerts are blocked for this app. Allow them in this device's settings."
          : "An alert when an agent needs you or finishes, even with Threadlines closed. A thread you have open stays quiet."
      }
      status={error}
      control={
        <Switch
          checked={on}
          disabled={busy || permission === "denied"}
          onCheckedChange={(checked) => {
            void (checked ? enablePushAlerts() : disablePushAlerts());
          }}
          aria-label="Alerts on this device"
        />
      }
    />
  );
}

/** Keeps this device quiet while someone uses Threadlines on a computer, shown while alerts are on. */
export function AlertsQuietAtComputerRow({ nested = false }: { readonly nested?: boolean }) {
  const on = usePushAlertsStore((state) => state.quietAtComputer);
  const busy = usePushAlertsStore((state) => state.busy);
  return (
    <SettingsRow
      place="general.alertsQuietAtComputer"
      nested={nested}
      control={
        <Switch
          checked={on}
          disabled={busy}
          onCheckedChange={(checked) => {
            void setPushAlertsQuietAtComputer(Boolean(checked));
          }}
          aria-label={placeById("general.alertsQuietAtComputer").title}
        />
      }
    />
  );
}

/** One kind of alert (needs you, finished, failed), shown while alerts are on. */
export function AlertKindRow({
  kind,
  nested = false,
}: {
  readonly kind: keyof PushAlertKinds;
  /** Drawn under the switch for alerts on this device, which it depends on. */
  readonly nested?: boolean;
}) {
  const enabled = usePushAlertsStore((state) => state.kinds[kind]);
  const busy = usePushAlertsStore((state) => state.busy);
  const place = KIND_ROWS.find((row) => row.kind === kind)!.place;
  return (
    <SettingsRow
      place={place}
      nested={nested}
      control={
        <Switch
          checked={enabled}
          disabled={busy}
          onCheckedChange={(checked) => {
            void setPushAlertKind(kind, Boolean(checked));
          }}
          aria-label={`${placeById(place).title} alerts`}
        />
      }
    />
  );
}
