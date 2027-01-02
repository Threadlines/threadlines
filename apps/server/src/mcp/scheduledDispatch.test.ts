/** A follow-up receipt belongs to the one eligible runtime that received the send. */
import {
  MessageId,
  SideTurnId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import { participantSessionKey, sideSessionKey } from "@threadlines/shared/threadParticipants";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";
import { makeMcpSessionRegistry, type McpCredentialRequest } from "./McpSessionRegistry.ts";
import { makeScheduledDispatches } from "./scheduledDispatch.ts";

const thread = ThreadId.make("0f8f5a52-4d0e-4c1b-9d56-1e7c1f9b7a01");
const participant = ThreadParticipantId.make("6f1c9a3e-2b7d-4a55-8e0f-9c3d2b1a0e44");
const sideTurn = SideTurnId.make("b2c4d6e8-1a3b-4c5d-8e9f-0a1b2c3d4e5f");
const message = MessageId.make("scheduled-message");
const turn = TurnId.make("scheduled-turn");
const main = { sessionKey: thread, browser: false, room: true };

/** Each case uses its own in-memory registry and real credential lifecycle. */
function setup() {
  const registry = makeMcpSessionRegistry();
  const dispatches = makeScheduledDispatches(registry);
  const start = (request: McpCredentialRequest = main) => {
    const credential = Effect.runSync(registry.credentialFor(request));
    return Effect.runSync(registry.resolve(credential.token))!;
  };
  const prepare = (key = thread) => Effect.runSync(dispatches.prepare(key, message));
  return { registry, dispatches, start, prepare };
}

describe("scheduled follow-up dispatch", () => {
  it.each([
    { name: "ordinary main runtime", request: main },
    {
      name: "participant using compact tool dispatch",
      request: {
        ...main,
        sessionKey: participantSessionKey(thread, participant),
        compactDeferredTools: true,
      },
    },
  ])("matches the bound send for a sole $name", ({ request }) => {
    const { start, prepare, dispatches } = setup();
    const caller = start(request);
    const sent = prepare(request.sessionKey)!;
    sent.bind(turn);

    const matched = Effect.runSync(dispatches.match(caller, turn, sent.receipt));

    expect(matched).toBe(message);
    expect(sent.note).toContain(sent.receipt);
  });

  it.each([
    { name: "shared folder", request: { ...main, toolDirectory: "/shared" } },
    {
      name: "side session",
      request: { ...main, sessionKey: sideSessionKey(thread, sideTurn, participant) },
    },
    { name: "locked-down main key", request: { ...main, sideKind: "ask" as const } },
    { name: "no room tools", request: { ...main, room: false } },
  ])("withholds the note for $name", ({ request }) => {
    const { start, prepare } = setup();
    start(request);

    expect(prepare(request.sessionKey)).toBeUndefined();
  });

  it("withholds the note during a restart even if only one runtime has room tools", () => {
    const { start, prepare } = setup();
    start();
    start({ ...main, room: false });

    expect(prepare()).toBeUndefined();
  });

  it("rejects a bound receipt while two generations overlap", () => {
    const { start, prepare, dispatches } = setup();
    const caller = start();
    const sent = prepare()!;
    sent.bind(turn);
    start();

    expect(Effect.runSync(dispatches.match(caller, turn, sent.receipt))).toBeUndefined();
  });

  it("rejects a revoked runtime even when its turn binds late", () => {
    const { start, prepare, dispatches, registry } = setup();
    const caller = start();
    const sent = prepare()!;
    Effect.runSync(registry.revoke(thread, caller.generation));
    sent.bind(turn);

    expect(Effect.runSync(dispatches.match(caller, turn, sent.receipt))).toBeUndefined();
  });

  it("never transfers a bound receipt to the replacement runtime", () => {
    const { start, prepare, dispatches, registry } = setup();
    const old = start();
    const sent = prepare()!;
    sent.bind(turn);
    Effect.runSync(registry.revoke(thread, old.generation));
    const replacement = start();

    expect(Effect.runSync(dispatches.match(replacement, turn, sent.receipt))).toBeUndefined();
  });

  it("keeps the replacement receipt after a late revoke of the old generation", () => {
    const { start, prepare, dispatches, registry } = setup();
    const old = start();
    Effect.runSync(registry.revoke(thread, old.generation));
    const replacement = start();
    const sent = prepare()!;
    sent.bind(turn);
    Effect.runSync(registry.revoke(thread, old.generation));

    expect(Effect.runSync(dispatches.match(replacement, turn, sent.receipt))).toBe(message);
  });

  it("rejects a mismatched generation even with the current agent ID", () => {
    const { start, prepare, dispatches } = setup();
    const caller = start();
    const sent = prepare()!;
    sent.bind(turn);
    const stale = { ...caller, generation: caller.generation - 1 };

    expect(Effect.runSync(dispatches.match(stale, turn, sent.receipt))).toBeUndefined();
  });
});
