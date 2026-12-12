import { scopeThreadRef } from "@threadlines/client-runtime";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import { createModelCapabilities } from "@threadlines/shared/model";
import { describe, expect, it } from "vite-plus/test";

import type { ProviderInstanceEntry } from "./providerInstances";
import {
  buildOwnAgentLabels,
  buildRoomAgentLabels,
  createAgentModelLabeler,
  describeRoomAgentMessage,
  describeRoomReviewBasis,
  hasRoomHistory,
  isRoom,
  isRoomWaitChosen,
  matchRoomAgents,
  resolveRoomDelivery,
  resolveRoomRecipient,
  roomActivityAgent,
  roomAgentKey,
  roomAgentNames,
  roomSlotModelSelection,
  roomSlotRole,
  roomTurnOwners,
  useRoomRecipientStore,
} from "./rooms";

const astraId = ThreadParticipantId.make("agent-astra");
const astra = {
  id: astraId,
  handle: "astra",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
  joinedAt: "2026-01-01T00:00:00.000Z",
  leftAt: null,
};

describe("rooms", () => {
  it("names the thread's own agent by each turn's model, oldest record for older turns", () => {
    const opus = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-5" };
    const name = (model: { readonly name: string }) => model.name;
    const labels = buildOwnAgentLabels(
      { modelSelection: astra.modelSelection },
      {
        byTurn: new Map([
          [TurnId.make("turn-2"), opus],
          [TurnId.make("turn-3"), astra.modelSelection],
        ]),
        latest: astra.modelSelection,
      },
      [],
      name,
    );
    expect(labels.byTurn.get(TurnId.make("turn-2"))?.name).toBe("claude-opus-5-5");
    // Records fall out of the window from the oldest end, so a turn with none
    // is older than the oldest record.
    expect(labels.unrecorded.name).toBe("claude-opus-5-5");
    expect(labels.latest.name).toBe("gpt-6-astra");
    // Nothing sent yet: the thread's own model.
    const fresh = buildOwnAgentLabels(
      { modelSelection: opus },
      { byTurn: new Map(), latest: null },
      [],
      name,
    );
    expect([fresh.unrecorded.name, fresh.latest.name]).toEqual([
      "claude-opus-5-5",
      "claude-opus-5-5",
    ]);
  });

  it("addresses the agent that worked last unless the user chose another", () => {
    const thread = { participants: [astra], session: { participantId: astraId } };
    expect(resolveRoomRecipient(thread, undefined)).toBe(astraId);
    expect(resolveRoomRecipient(thread, null)).toBeNull();
    // With a promoted main agent, defaults and left-agent fallbacks go to it.
    const astraMain = { participants: [astra], mainParticipantId: astraId, session: null };
    expect(resolveRoomRecipient(astraMain, undefined)).toBe(astraId);
    expect(resolveRoomRecipient(astraMain, ThreadParticipantId.make("agent-gone"))).toBe(astraId);
    // A choice of an agent that has since left falls back to the thread's own agent.
    const left = {
      participants: [{ ...astra, leftAt: "2026-01-02T00:00:00.000Z" }],
      mainParticipantId: astraId,
      session: null,
    };
    expect(resolveRoomRecipient(left, astraId)).toBeNull();

    // When the agent that last held the session left, sidebar slot helpers fall back to main.
    const leftHolderId = ThreadParticipantId.make("agent-left-holder");
    const removedHolder = {
      modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus-9" },
      agentRole: "Builder",
      mainParticipantId: astraId,
      participants: [
        { ...astra, role: "Reviewer" },
        {
          id: leftHolderId,
          handle: "sol",
          role: "Former",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-sol" },
          joinedAt: "2026-01-01T00:00:00.000Z",
          leftAt: "2026-01-02T00:00:00.000Z",
        },
      ],
      session: { participantId: leftHolderId },
    };
    expect(roomSlotModelSelection(removedHolder)).toEqual(astra.modelSelection);
    expect(roomSlotRole(removedHolder)).toBe("Reviewer");
  });

  it("skips retired or unavailable room participants when a live agent is present", () => {
    const grokParticipantId = ThreadParticipantId.make("agent-grok");
    const grokParticipant = {
      id: grokParticipantId,
      handle: "grok",
      modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-4" },
      joinedAt: "2026-01-01T00:00:00.000Z",
      leftAt: null,
    };
    const isUnavailableInstanceId = (instanceId: ProviderInstanceId) =>
      String(instanceId) === "grok";

    // Retired participant held the last session -> falls back to live own agent.
    const retiredParticipantRoom = {
      modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus-9" },
      participants: [grokParticipant],
      session: { participantId: grokParticipantId },
    };
    expect(
      resolveRoomRecipient(retiredParticipantRoom, undefined, { isUnavailableInstanceId }),
    ).toBeNull();
    expect(
      resolveRoomRecipient(retiredParticipantRoom, grokParticipantId, { isUnavailableInstanceId }),
    ).toBeNull();

    // Retired own agent with live added participant -> addresses the live participant.
    const retiredOwnAgentRoom = {
      modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-4" },
      participants: [astra],
      session: { participantId: null },
    };
    expect(resolveRoomRecipient(retiredOwnAgentRoom, undefined, { isUnavailableInstanceId })).toBe(
      astraId,
    );
    expect(resolveRoomRecipient(retiredOwnAgentRoom, null, { isUnavailableInstanceId })).toBe(
      astraId,
    );

    // Once the composer moves the thread's own agent onto Grok Build ("cursor"),
    // the own agent becomes addressable again even before the saved thread updates.
    expect(
      resolveRoomRecipient(retiredOwnAgentRoom, null, {
        isUnavailableInstanceId,
        ownModelSelection: { instanceId: ProviderInstanceId.make("cursor") },
      }),
    ).toBeNull();

    // Even when mainParticipantId was a dead retired Grok guest, moving the own
    // agent onto Grok Build falls back to the own agent (null) instead of the dead guest.
    const allRetiredRoom = {
      modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok-4" },
      participants: [grokParticipant],
      mainParticipantId: grokParticipantId,
      session: null,
    };
    expect(
      resolveRoomRecipient(allRetiredRoom, undefined, {
        isUnavailableInstanceId,
        ownModelSelection: { instanceId: ProviderInstanceId.make("cursor") },
      }),
    ).toBeNull();
  });

  it("keeps a thread plain when an agent was only brought in for one review", () => {
    const guestOnly = {
      modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus-9" },
      participants: [{ ...astra, leftAt: "2026-01-02T00:00:00.000Z", guest: true }],
    };
    expect(isRoom(guestOnly)).toBe(false);
    // Revert stays on...
    expect(hasRoomHistory(guestOnly)).toBe(false);
    // ...and its review still says who wrote it.
    expect(
      buildRoomAgentLabels(guestOnly, [], (model) => model.name)?.get(roomAgentKey(astraId)),
    ).toMatchObject({ name: "gpt-6-astra", guest: true });
  });

  it("reads as a plain thread once its added agents all left, keeping their names", () => {
    const left = {
      modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus-9" },
      participants: [{ ...astra, leftAt: "2026-01-02T00:00:00.000Z" }],
    };
    expect(isRoom({ participants: [astra] })).toBe(true);
    // No room icon, filter, picker or "@" agents any more...
    expect(isRoom(left)).toBe(false);
    // ...but what the agent wrote still says who wrote it, and revert stays off.
    expect(hasRoomHistory(left)).toBe(true);
    expect(
      buildRoomAgentLabels(left, [], (model) => model.name)?.get(roomAgentKey(astraId)),
    ).toMatchObject({
      name: "gpt-6-astra",
      left: true,
    });
  });

  it("tells which agent a reading came from, older unnamed ones by their turn", () => {
    const owners = roomTurnOwners([
      { role: "assistant", turnId: TurnId.make("turn-own"), participantId: undefined },
      { role: "assistant", turnId: TurnId.make("turn-astra"), participantId: astraId },
    ]);
    // Named: an added agent's reading says whose it is.
    expect(roomActivityAgent({ participantId: astraId, turnId: null }, owners)).toBe(astraId);
    // Unnamed: the thread's own agent's, unless its turn was another agent's.
    expect(roomActivityAgent({ turnId: TurnId.make("turn-own") }, owners)).toBeNull();
    expect(roomActivityAgent({ turnId: TurnId.make("turn-astra") }, owners)).toBe(astraId);
    expect(roomActivityAgent({ turnId: null }, owners)).toBeNull();
  });

  it("names every agent by its model and numbers agents on the same model", () => {
    const entries = [
      {
        instanceId: ProviderInstanceId.make("codex"),
        models: [{ slug: "gpt-6-astra", name: "GPT-6 Astra" }],
      },
    ] as unknown as ReadonlyArray<ProviderInstanceEntry>;
    const secondAstraId = ThreadParticipantId.make("agent-astra-2");
    const labels = buildRoomAgentLabels(
      {
        modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus-9" },
        participants: [astra, { ...astra, id: secondAstraId }],
      },
      entries,
      (model) => model.name,
    );
    // A model this client does not know keeps its id.
    expect(labels?.get(roomAgentKey(null))?.name).toBe("opus-9");
    expect(labels?.get(roomAgentKey(astraId))?.name).toBe("GPT-6 Astra");
    expect(labels?.get(roomAgentKey(secondAstraId))?.name).toBe("GPT-6 Astra 2");
  });

  it("keeps numbered agents aligned with room tools after the first one switches models", () => {
    const second = { ...astra, handle: "gpt-6-astra 2" };
    const third = { ...astra, id: ThreadParticipantId.make("third"), handle: "gpt-6-astra 3" };
    const thread = {
      modelSelection: { ...astra.modelSelection, model: "gpt-5.6-sol" },
      participants: [second, third],
    };
    const labels = buildRoomAgentLabels(thread, [], (model) => model.name);
    const asWritten = createAgentModelLabeler(thread, [], (model) => model.name);
    for (const [index, agent] of thread.participants.entries()) {
      expect(labels?.get(roomAgentKey(agent.id))?.name).toBe(agent.handle);
      expect(
        asWritten(agent.id, {
          modelSelection: agent.modelSelection,
          nameIndex: index + 1,
          handle: agent.handle,
        }).name,
      ).toBe(agent.handle);
    }
  });

  it("keeps the same names until an agent's name changes", () => {
    // Every thread and provider update rebuilds the labels from fresh copies.
    const build = (change: { readonly role?: string; readonly leftAt?: string } = {}) =>
      buildRoomAgentLabels(
        {
          modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus-9" },
          participants: [{ ...astra, ...change }],
        },
        [
          {
            instanceId: ProviderInstanceId.make("codex"),
            models: [{ slug: "gpt-6-astra", name: "GPT-6 Astra" }],
          },
        ] as unknown as ReadonlyArray<ProviderInstanceEntry>,
        (model) => model.name,
      );
    const names = roomAgentNames(build());

    expect(names?.get(roomAgentKey(astraId))).toBe("GPT-6 Astra");
    expect(roomAgentNames(build(), names)).toBe(names);
    // Leaving changes no name.
    expect(roomAgentNames(build({ leftAt: "2026-10-05T00:00:00.000Z" }), names)).toBe(names);
    const renamed = roomAgentNames(build({ role: "Reviewer" }), names);
    expect(renamed).not.toBe(names);
    expect(renamed?.get(roomAgentKey(astraId))).toBe("GPT-6 Astra (Reviewer)");
    expect(roomAgentNames(null, names)).toBeNull();
  });

  it("names how hard each agent's model reasons, as the model picker does", () => {
    const entries = [
      {
        instanceId: ProviderInstanceId.make("codex"),
        driverKind: "codex",
        models: [
          {
            slug: "gpt-6-astra",
            name: "GPT-6 Astra",
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  options: [
                    { id: "high", label: "High", isDefault: true },
                    { id: "xhigh", label: "Extra high" },
                  ],
                },
              ],
            }),
          },
          {
            slug: "gpt-plain",
            name: "GPT Plain",
            capabilities: createModelCapabilities({ optionDescriptors: [] }),
          },
        ],
      },
    ] as unknown as ReadonlyArray<ProviderInstanceEntry>;
    const chosenId = ThreadParticipantId.make("agent-chosen");
    const plainId = ThreadParticipantId.make("agent-plain");
    const labels = buildRoomAgentLabels(
      {
        // No choice made: the model's default.
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
        participants: [
          {
            ...astra,
            id: chosenId,
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-6-astra",
              options: [{ id: "reasoningEffort", value: "xhigh" }],
            },
          },
          {
            ...astra,
            id: plainId,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-plain" },
          },
        ],
      },
      entries,
      (model) => model.name,
    );
    expect(labels?.get(roomAgentKey(null))?.reasoning).toBe("High");
    expect(labels?.get(roomAgentKey(chosenId))?.reasoning).toBe("Extra high");
    expect(labels?.get(roomAgentKey(plainId))?.reasoning).toBeNull();
  });

  it("keeps the model's name first when the user names an agent", () => {
    const entries = [
      {
        instanceId: ProviderInstanceId.make("codex"),
        models: [{ slug: "gpt-6-astra", name: "GPT-6 Astra" }],
      },
    ] as unknown as ReadonlyArray<ProviderInstanceEntry>;
    const secondAstraId = ThreadParticipantId.make("agent-astra-2");
    const labels = buildRoomAgentLabels(
      {
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
        agentRole: "Researcher",
        participants: [{ ...astra, id: secondAstraId, role: "Reviewer" }],
      },
      entries,
      (model) => model.name,
    );
    // Names never change the numbering, so clearing one brings back the same label.
    expect(labels?.get(roomAgentKey(null))?.name).toBe("GPT-6 Astra (Researcher)");
    expect(labels?.get(roomAgentKey(secondAstraId))).toMatchObject({
      name: "GPT-6 Astra 2 (Reviewer)",
      modelName: "GPT-6 Astra 2",
      role: "Reviewer",
    });
  });

  it("names an agent on a message the way the message recorded it, under its name today", () => {
    const reasoning = createModelCapabilities({
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "high", label: "High", isDefault: true },
            { id: "low", label: "Low" },
          ],
        },
      ],
    });
    const entries = [
      {
        instanceId: ProviderInstanceId.make("codex"),
        driverKind: "codex",
        models: [
          { slug: "gpt-6-astra", name: "GPT-6 Astra", capabilities: reasoning },
          { slug: "gpt-6.1-sol", name: "GPT-6.1-Sol", capabilities: reasoning },
        ],
      },
    ] as unknown as ReadonlyArray<ProviderInstanceEntry>;
    // Astra was the second Sol, on low, when it wrote; it has since moved to
    // Astra, and the user named it.
    const thread = { participants: [{ ...astra, role: "Reviewer" }] };
    const labeler = createAgentModelLabeler(thread, entries, (model) => model.name);
    const asWritten = {
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.1-sol",
        options: [{ id: "reasoningEffort", value: "low" }],
      },
      nameIndex: 2,
    };
    expect(labeler(astraId, asWritten)).toMatchObject({
      name: "GPT-6.1-Sol 2 (Reviewer)",
      modelName: "GPT-6.1-Sol 2",
      reasoning: "Low",
    });
    // One label per stamp, so a row's label keeps its identity.
    expect(labeler(astraId, asWritten)).toBe(labeler(astraId, asWritten));
  });

  it("asks another agent now while one works, and queues when asked to or when it cannot", () => {
    const delivery = (overrides: Partial<Parameters<typeof resolveRoomDelivery>[0]>) =>
      resolveRoomDelivery({
        recipientId: astraId,
        holderId: null,
        holderBusy: true,
        recipientDriverKind: "codex",
        grokAnswersOnTheSide: false,
        waitChosen: false,
        ...overrides,
      });
    expect(delivery({})).toBe("ask");
    expect(delivery({ waitChosen: true })).toBe("queue");
    // A provider that cannot answer read-only on the side always waits.
    expect(delivery({ recipientDriverKind: "cursor" })).toBe("queue");
    // Retired Grok CLI never answers on the side.
    expect(delivery({ recipientDriverKind: "grok" })).toBe("queue");
    expect(delivery({ recipientDriverKind: "grok", grokAnswersOnTheSide: true })).toBe("queue");
    // The agent at work gets a steer, and an idle room just sends.
    expect(delivery({ holderId: astraId })).toBe("direct");
    expect(delivery({ holderBusy: false })).toBe("direct");
  });

  it("keeps a Send when done pick for one message while one turn works", () => {
    const threadRef = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("thread-room"));
    const [firstTurn, nextTurn] = [TurnId.make("turn-1"), TurnId.make("turn-2")];
    const store = useRoomRecipientStore.getState();
    const waitChosen = (turnId: TurnId) =>
      isRoomWaitChosen(useRoomRecipientStore.getState().waitChosen, threadRef, turnId);
    store.chooseWait(threadRef, firstTurn, true);
    expect(waitChosen(firstTurn)).toBe(true);
    // Once that turn is over, the next message is asked now again.
    expect(waitChosen(nextTurn)).toBe(false);
    // So is the one after a send.
    store.chooseWait(threadRef, null, false);
    expect(waitChosen(firstTurn)).toBe(false);
  });

  it("matches agents typed after @ however their names are spaced", () => {
    const agents = [{ name: "Opus 5.5" }, { name: "GPT-6 Astra" }, { name: "GPT-6 Astra 2" }];
    const names = (query: string) => matchRoomAgents(agents, query).map((agent) => agent.name);
    expect(names("astra")).toEqual(["GPT-6 Astra", "GPT-6 Astra 2"]);
    expect(names("gpt6astra2")).toEqual(["GPT-6 Astra 2"]);
    expect(names("opus5")).toEqual(["Opus 5.5"]);
    expect(names("")).toHaveLength(3);
    expect(names("retry.ts")).toEqual([]);
  });

  it("names who wrote an agent's message, who it is for, and how its request ended", () => {
    const entries = [
      {
        instanceId: ProviderInstanceId.make("codex"),
        models: [{ slug: "gpt-6-astra", name: "GPT-6 Astra" }],
      },
      {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        models: [{ slug: "opus-5-5", name: "Opus 5.5" }],
      },
    ] as unknown as ReadonlyArray<ProviderInstanceEntry>;
    const room = (leftAt: string | null) =>
      buildRoomAgentLabels(
        {
          modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus-5-5" },
          participants: [{ ...astra, leftAt }],
        },
        entries,
        (model) => model.name,
      );
    const describeMessage = (
      message: Parameters<typeof describeRoomAgentMessage>[0]["message"],
      openStatus: "pending" | "queued" | "running" | null = null,
      leftAt: string | null = null,
    ) => describeRoomAgentMessage({ message, labels: room(leftAt), openStatus });
    const handOff = {
      fromAgent: { participantId: null },
      participantId: astraId,
      requestKind: "hand_off" as const,
    };

    // The user's own messages are not agents' messages.
    expect(describeMessage({ participantId: astraId })).toBeNull();
    expect(describeMessage(handOff, "pending")).toMatchObject({
      from: "Opus 5.5",
      to: "GPT-6 Astra",
      kind: "handed off, starts when Opus 5.5 finishes",
      outcomeNote: null,
    });
    // The reply comes back the other way, and never carries a failure note.
    expect(
      describeMessage({
        fromAgent: { participantId: astraId },
        requestKind: "reply",
        requestOutcome: "failed",
      }),
    ).toMatchObject({ from: "GPT-6 Astra", to: "Opus 5.5", kind: "reply", outcomeNote: null });
    expect(
      describeMessage({ ...handOff, requestKind: "review", requestOutcome: "stopped" }),
    ).toMatchObject({
      kind: null,
      review: true,
      outcomeNote: "Stopped before GPT-6 Astra answered.",
    });
    expect(
      describeMessage({ ...handOff, requestOutcome: "cancelled" }, null, "2026-01-02T00:00:00.000Z")
        ?.outcomeNote,
    ).toBe("Cancelled: GPT-6 Astra left the room.");
    expect(describeMessage({ ...handOff, requestOutcome: "answered" })?.outcomeNote).toBeNull();
  });

  it("says what an independent review was shown", () => {
    const time = () => "10:32";
    expect(
      describeRoomReviewBasis(
        { kind: "uncommitted", files: 4, truncated: false, capturedAt: "2026-01-01T10:32:00Z" },
        time,
      ),
    ).toBe("Uncommitted changes, 4 files, captured 10:32");
    expect(
      describeRoomReviewBasis(
        {
          kind: "range",
          base: "0123456789abcdef0123456789abcdef01234567",
          head: "main",
          files: 1,
          truncated: true,
          capturedAt: "2026-01-01T10:32:00Z",
        },
        time,
      ),
    ).toBe("Changes from 0123456 to main, 1 file, captured 10:32, cut to fit");
  });
});
