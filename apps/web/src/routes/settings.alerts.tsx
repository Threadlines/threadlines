import { createFileRoute } from "@tanstack/react-router";

import { AlertsSettingsPanel } from "../components/settings/AlertsSettings";

function RouteAlertsSettingsPanel() {
  const { authGateState } = Route.useRouteContext();
  return (
    <AlertsSettingsPanel surface={authGateState.status === "hosted-static" ? "phone" : "full"} />
  );
}

export const Route = createFileRoute("/settings/alerts")({
  component: RouteAlertsSettingsPanel,
});
