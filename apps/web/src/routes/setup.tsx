import { createFileRoute, redirect } from "@tanstack/react-router";

import { AgentSetupScreen } from "../components/setup/AgentSetupScreen";

export const Route = createFileRoute("/setup")({
  beforeLoad: async ({ context }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
  },
  component: AgentSetupScreen,
});
