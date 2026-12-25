/**
 * Settings › Alerts: how this device tells you about threads (On this
 * device: the sound, and phone alerts where they work), then the web
 * addresses this computer sends alerts to (Alerts to a web address), for its
 * owner where it takes outside agents.
 */
import { useMemo } from "react";

import {
  useOutsideAgentsSnapshot,
  useOutsideAgentsSync,
} from "../../environments/outsideAgents/outsideAgents";
import { NativeAlertsSettingsSlot } from "../../native/nativeComponents";
import { IS_NATIVE_SHELL } from "../../native/platform";
import { PushAlertsSettingsSection } from "../../pushAlerts/PushAlertsSettings";
import { AssistantAlertsSection } from "../outsideAgents/AssistantAlertsSection";
import { SettingsPageContainer, SettingsPageHeader } from "./settingsLayout";
import {
  type SettingsSurface,
  SettingsSurfaceContext,
  ShownPlace,
} from "./settingsPlaceAvailability";

/**
 * Holds this computer's outside agents stream open while it shows. Mounted
 * only under the owner, outside agents and not-a-phone gate: the stream needs
 * this app's own computer, which the phone app doesn't have.
 */
function WebAddressAlerts() {
  useOutsideAgentsSync(true);
  const snapshot = useOutsideAgentsSnapshot();
  const assistants = snapshot?.assistants ?? null;
  const connections = useMemo(
    () => snapshot?.connections.filter((connection) => connection.kind === "assistant") ?? [],
    [snapshot],
  );
  if (assistants === null) return null;
  return <AssistantAlertsSection targets={assistants.alertTargets} connections={connections} />;
}

export function AlertsSettingsPanel({ surface = "full" }: { surface?: SettingsSurface }) {
  return (
    <SettingsSurfaceContext.Provider value={surface}>
      <SettingsPageContainer>
        <SettingsPageHeader section="/settings/alerts" />
        {/* The Android app alerts through the system, not the browser's push. */}
        {IS_NATIVE_SHELL ? <NativeAlertsSettingsSlot /> : <PushAlertsSettingsSection />}
        <ShownPlace place="connections.assistantAlerts">
          <WebAddressAlerts />
        </ShownPlace>
      </SettingsPageContainer>
    </SettingsSurfaceContext.Provider>
  );
}
