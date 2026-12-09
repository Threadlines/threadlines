import { createFileRoute } from "@tanstack/react-router";

import { codeSettingsScopeSearch } from "../appPlaceScope";
import { CommitsSettingsPanel } from "../components/settings/SourceControlSettings";

function RouteCommitsSettingsPanel() {
  const { authGateState } = Route.useRouteContext();
  return (
    <CommitsSettingsPanel surface={authGateState.status === "hosted-static" ? "phone" : "full"} />
  );
}

export const Route = createFileRoute("/settings/commits")({
  validateSearch: (search: Record<string, unknown>) => codeSettingsScopeSearch(search),
  component: RouteCommitsSettingsPanel,
});
