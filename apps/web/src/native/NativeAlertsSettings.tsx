/**
 * Settings › General in the Android app: its own alerts (NativeAlertsRuntime)
 * in place of the browser's push alerts, the background connection that
 * carries them, and the battery setting Android needs for it.
 */
import { LocalNotifications } from "@capacitor/local-notifications";
import { useCallback, useEffect, useState } from "react";

import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { Switch } from "../components/ui/switch";
import { AlertSoundRow } from "../pushAlerts/PushAlertsSettings";
import { type NativeAlertKinds, useNativeSettings } from "./nativeSettings";
import { ThreadlinesShell } from "./shellPlugin";

const KIND_ROWS: ReadonlyArray<{
  readonly kind: keyof NativeAlertKinds;
  readonly title: string;
  readonly description: string;
}> = [
  {
    kind: "needsYou",
    title: "Needs you",
    description: "An approval, a question or a plan waits for you.",
  },
  { kind: "finished", title: "Finished", description: "A thread finished its turn." },
  { kind: "failed", title: "Failed", description: "A thread's turn failed." },
];

/** Re-reads a native state whenever the app comes back to the front (the user may have changed it in Android's settings). */
function useOnResume(read: () => void) {
  useEffect(() => {
    read();
    const onVisible = () => {
      if (document.visibilityState === "visible") read();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [read]);
}

export function NativeAlertsSettingsSection() {
  const settings = useNativeSettings();
  const [permission, setPermission] = useState<string | null>(null);
  const [batteryFree, setBatteryFree] = useState<boolean | null>(null);

  const read = useCallback(() => {
    void LocalNotifications.checkPermissions()
      .then((status) => setPermission(status.display))
      .catch(() => setPermission(null));
    void ThreadlinesShell.isIgnoringBatteryOptimizations()
      .then((result) => setBatteryFree(result.value))
      .catch(() => setBatteryFree(null));
  }, []);
  useOnResume(read);

  const blocked = permission === "denied";

  return (
    <SettingsSection
      title="Alerts"
      description="This phone notifies you when a thread on any connected computer needs you, finishes or fails."
    >
      <AlertSoundRow />
      <SettingsRow
        title="Notifications on this phone"
        description={
          blocked
            ? "Android blocks Threadlines' notifications. Allow them in the app's settings."
            : "Shown while the app is closed or another thread is open."
        }
        control={
          blocked ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => void ThreadlinesShell.openNotificationSettings()}
            >
              Allow
            </Button>
          ) : (
            <Switch
              checked={settings.alertsEnabled}
              onCheckedChange={(checked) => {
                settings.update({ alertsEnabled: Boolean(checked) });
                if (checked) {
                  void LocalNotifications.requestPermissions()
                    .then((status) => setPermission(status.display))
                    .catch(() => {});
                }
              }}
              aria-label="Notifications on this phone"
            />
          )
        }
      />
      {settings.alertsEnabled && !blocked
        ? KIND_ROWS.map((row) => (
            <SettingsRow
              key={row.kind}
              title={row.title}
              description={row.description}
              control={
                <Switch
                  checked={settings.kinds[row.kind]}
                  onCheckedChange={(checked) =>
                    settings.update({ kinds: { [row.kind]: Boolean(checked) } })
                  }
                  aria-label={row.title}
                />
              }
            />
          ))
        : null}
      {settings.alertsEnabled && !blocked ? (
        <SettingsRow
          title="Stay connected in the background"
          description="Keeps the connections open with a quiet ongoing notification, so alerts arrive with the screen off. Uses a little battery."
          control={
            <Switch
              checked={settings.stayConnected}
              onCheckedChange={(checked) => settings.update({ stayConnected: Boolean(checked) })}
              aria-label="Stay connected in the background"
            />
          }
        />
      ) : null}
      {settings.alertsEnabled && !blocked && settings.stayConnected && batteryFree === false ? (
        <SettingsRow
          title="Battery optimization"
          description="Android may cut the connection while the screen is off. Let Threadlines run unrestricted so alerts stay on time."
          control={
            <Button
              size="xs"
              variant="outline"
              onClick={() => void ThreadlinesShell.requestIgnoreBatteryOptimizations()}
            >
              Allow
            </Button>
          }
        />
      ) : null}
      <SettingsRow
        title="Vibrate in the app"
        description="A short vibration when a thread needs you, finishes or fails while the app is open."
        control={
          <Switch
            checked={settings.haptics}
            onCheckedChange={(checked) => settings.update({ haptics: Boolean(checked) })}
            aria-label="Vibrate in the app"
          />
        }
      />
    </SettingsSection>
  );
}
