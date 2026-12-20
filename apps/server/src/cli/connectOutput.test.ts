import { assert, it } from "@effect/vitest";

import { formatAgents } from "./connectOutput.ts";

it("says why a ready agent can't take a thread without calling it not ready", () => {
  const reason = "it is ready, but Threadlines can't verify its sign-in";
  const listing = formatAgents({
    outcome: "ok",
    agents: [],
    default: null,
    unavailable: [{ name: "Cline", instanceId: "acp_cline", reason }],
  });

  assert.equal(listing, `Cline (acp_cline) can't take a thread: ${reason}`);
});
