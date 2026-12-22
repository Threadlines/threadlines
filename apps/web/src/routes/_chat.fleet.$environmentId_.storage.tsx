import { createFileRoute } from "@tanstack/react-router";

import { FleetStorageView } from "../components/fleet/storage/FleetStorageView";

/** Beside the computer's page, not under it: that page draws no outlet. */
function FleetStorageRoute() {
  const { environmentId } = Route.useParams();
  return <FleetStorageView entryKey={environmentId} />;
}

export const Route = createFileRoute("/_chat/fleet/$environmentId_/storage")({
  component: FleetStorageRoute,
});
