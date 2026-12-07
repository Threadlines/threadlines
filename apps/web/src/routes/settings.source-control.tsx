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
  validateSearch: (search: Record<string, unknown>) => {
    const base = placeScopeSearch(search);
    const project = search["project"];
    return typeof project === "string" && project.length > 0 ? { ...base, project } : base;
  },
  component: SettingsSourceControlRoute,
});
