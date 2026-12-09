import { createFileRoute } from "@tanstack/react-router";

import { AgentAbilitiesPanel } from "../components/settings/ThreadsSettings";

function SettingsAbilitiesRoute() {
  const { authGateState } = Route.useRouteContext();
  return (
    <AgentAbilitiesPanel surface={authGateState.status === "hosted-static" ? "phone" : "full"} />
  );
}

export const Route = createFileRoute("/settings/abilities")({
  component: SettingsAbilitiesRoute,
});
