import { createFileRoute } from "@tanstack/react-router";

import { ComputerSettingsPanel } from "../components/settings/ComputerSettings";

export const Route = createFileRoute("/settings/computer")({
  component: ComputerSettingsPanel,
});
