import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadParticipantId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { providerAccountMark, type ProviderInstanceEntry } from "./providerInstances";
import {
  buildOwnAgentLabels,
  buildRoomAgentLabels,
  hasRoomHistory,
  isRoom,
  messageAgentLabels,
  resolveRoomRecipient,
  roomAgentKey,
  roomSlotModelSelection,
  roomSlotRole,
  type RoomAgentLabel,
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

  it("names no account here for what an agent did on another computer", () => {
    const codex = {
      instanceId: ProviderInstanceId.make("codex"),
      driverKind: ProviderDriverKind.make("codex"),
      displayName: "Codex · Work",
      accentColor: "#00347D",
      isDefault: false,
      models: [],
    } as unknown as ProviderInstanceEntry;
    const thread = { modelSelection: astra.modelSelection, participants: [astra] };
    const markOf = (label: RoomAgentLabel | undefined) => providerAccountMark(label!.entry!);
    const elsewhere = { name: "gpt-6-astra", entry: { displayName: "Codex" } };

    const room = buildRoomAgentLabels(thread, [codex], (model) => model.name);
    const labelOf = (message: { readonly imported?: true }) =>
      messageAgentLabels(room, message, null)?.get(roomAgentKey(null));
    expect(labelOf({ imported: true })).toMatchObject(elsewhere);
    expect(markOf(labelOf({ imported: true }))).toBeNull();
    expect(labelOf({})?.entry).toBe(codex);

    const own = buildOwnAgentLabels(
      { ...thread, movedHere: true },
      { byTurn: new Map(), latest: null },
      [codex],
      (model) => model.name,
    );
    expect(own.unrecorded).toMatchObject(elsewhere);
    expect(markOf(own.unrecorded)).toBeNull();
    expect(own.latest.entry).toBe(codex);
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
});
