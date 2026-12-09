import { createFileRoute } from "@tanstack/react-router";

import { codeSettingsScopeSearch } from "../appPlaceScope";
import { WorktreesSettingsPanel } from "../components/settings/SourceControlSettings";

function RouteWorktreesSettingsPanel() {
  const { authGateState } = Route.useRouteContext();
  return (
    <WorktreesSettingsPanel surface={authGateState.status === "hosted-static" ? "phone" : "full"} />
  );
}

export const Route = createFileRoute("/settings/worktrees")({
  validateSearch: (search: Record<string, unknown>) => codeSettingsScopeSearch(search),
  component: RouteWorktreesSettingsPanel,
});
