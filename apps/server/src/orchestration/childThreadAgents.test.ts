/** Which provider snapshots a child thread may start on. */
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import { assert, describe, it } from "@effect/vitest";

import { patchClaudeChatAuthState } from "../provider/Drivers/ClaudeDriver.ts";
import { childAgentRefusal } from "./childThreadAgents.ts";

/** A Claude snapshot as a status check that timed out builds it: installed, sign-in unknown. */
const timedOutClaude = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  status: "warning",
  statusReason: "provider_probe_timeout",
  message: "Claude status check timed out after 30 seconds.",
  enabled: true,
  installed: true,
  auth: { status: "unknown" },
  version: null,
  models: [],
  slashCommands: [],
  skills: [],
  checkedAt: "2026-07-15T22:15:00.000Z",
} as const satisfies ServerProvider;

/** That snapshot after a live chat replied, which verifies the sign-in but not the billing. */
function verifiedByLiveChat(): ServerProvider {
  const patched = patchClaudeChatAuthState(timedOutClaude, "verified");
  assert.isNotNull(patched);
  return patched!;
}

describe("childAgentRefusal", () => {
  it("refuses a Claude login whose billing is unknown after a timed-out check and a live chat", () => {
    const provider = verifiedByLiveChat();

    assert.strictEqual(provider.auth.status, "authenticated");
    assert.strictEqual(provider.auth.type, undefined);
    assert.strictEqual(
      childAgentRefusal(provider, "default"),
      "Threadlines doesn't know yet how it is billed, so try again in a few minutes",
    );
  });

  // Each case is a billing type on that verified Claude snapshot and the refusal it gets.
  it.each([
    { type: "max", refusal: null },
    {
      type: "apiKey",
      refusal: "it is billed per use (an API key), and agents only start threads on plans",
    },
  ])("gives a Claude login of type $type the refusal $refusal", ({ type, refusal }) => {
    const verified = verifiedByLiveChat();
    const provider = { ...verified, auth: { ...verified.auth, type } };

    assert.strictEqual(childAgentRefusal(provider, "default"), refusal);
  });

  it("still allows a Claude login whose finished check reports no billing type", () => {
    const provider = { ...verifiedByLiveChat(), version: "2.1.0" };

    assert.strictEqual(childAgentRefusal(provider, "default"), null);
  });

  it("still allows another signed-in agent that reports no billing type", () => {
    const provider = {
      ...verifiedByLiveChat(),
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
    };

    assert.strictEqual(childAgentRefusal(provider, "default"), null);
  });
});
