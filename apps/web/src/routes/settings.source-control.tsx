import { createFileRoute } from "@tanstack/react-router";

import { placeScopeSearch } from "../appPlaceScope";
import { SourceControlSettingsPanel } from "../components/settings/SourceControlSettings";

function SettingsSourceControlRoute() {
  const { authGateState } = Route.useRouteContext();
  return (
    <SourceControlSettingsPanel
      surface={authGateState.status === "hosted-static" ? "phone" : "full"}
    />
  );
}

export const Route = createFileRoute("/settings/source-control")({
  validateSearch: (search: Record<string, unknown>) => placeScopeSearch(search),
  component: SettingsSourceControlRoute,
});
