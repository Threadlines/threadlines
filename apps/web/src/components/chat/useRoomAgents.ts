/**
 * The agents in a thread as the model picker lists them, and the changes the
 * picker makes to them: who the next message goes to, adding, naming, moving
 * to another model, removing.
 *
 * A saved thread keeps its agents on the server; a new thread keeps them in
 * its draft until the first message creates the thread with them
 * (thread.create participants). Both look the same to the picker.
 */
import type {
  ClientOrchestrationCommand,
  ModelSelection,
  OrchestrationSideTurn,
  OrchestrationQueuedFollowUp,
  RoomQueueDecision,
  OrchestrationThreadParticipant,
  ProviderInstanceId,
  ProviderOptionSelection,
  ScopedThreadRef,
} from "@threadlines/contracts";
import { ROOM_AGENT_ROLE_MAX_LENGTH, ThreadParticipantId } from "@threadlines/contracts";
import { scopedThreadKey } from "@threadlines/client-runtime";
import { queuedUserMessagesFor } from "@threadlines/shared/queuedFollowUps";
import {
  activeParticipants,
  nextRoomAgentName,
  resolveMainParticipantId,
} from "@threadlines/shared/threadParticipants";
import { useMemo } from "react";

import { type DraftId, type DraftRoom, useComposerDraftStore } from "~/composerDraftStore";
import { readEnvironmentApi } from "~/environmentApi";
import { readConnectedComputerCapability } from "~/environments/computerCapabilities";
import { newCommandId, randomUUID } from "~/lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  buildRoomAgentLabels,
  chosenRoomRecipient,
  resolveRoomRecipient,
  roomAgentKey,
  roomModelName,
  useRoomRecipientStore,
} from "../../rooms";
import { isUnavailableOrRetiredInstanceId } from "../../retiredProviders";
import {
  changeRoomAgentModel,
  makeRoomAgentMain,
  pickRoomAgentOptions,
  renameRoomAgent,
} from "./roomAgentActions";
import { getPickerModelName } from "./providerIconUtils";

/** One agent as the picker lists it. */
export interface RoomAgentRow {
  /** Null: the thread's own agent. */
  readonly id: ThreadParticipantId | null;
  /** Whether this agent is currently the room's main agent. */
  readonly isMain: boolean;
  /** "GPT-6 Astra 2 (Reviewer)". */
  readonly name: string;
  /** "GPT-6 Astra 2": what stays when the user's name is cleared. */
  readonly modelName: string;
  readonly role: string | null;
  readonly modelSelection: ModelSelection;
  readonly entry: ProviderInstanceEntry | undefined;
  readonly status: "working" | "answering" | null;
}

export interface RoomAgents {
  /** The room's main agent first, then every other agent still in it. */
  readonly rows: ReadonlyArray<RoomAgentRow>;
  /** Another agent is in the thread besides its own. */
  readonly inRoom: boolean;
  /** Who the next message goes to. */
  readonly recipient: RoomAgentRow;
  /**
   * False while a new thread's first message is on its way: the server
   * thread takes its agents over, so the draft's can no longer change.
   */
  readonly editable: boolean;
  /** Scoped key of the thread, for "Add agent" asked for from the palette. */
  readonly threadRef: ScopedThreadRef;
  readonly choose: (id: ThreadParticipantId | null) => void;
  /** The new agent's id, or null when the thread can't take one now. */
  readonly add: (
    instanceId: ProviderInstanceId,
    model: string,
  ) => Promise<ThreadParticipantId | null>;
  readonly remove: (row: RoomAgentRow, queue?: RoomQueueDecision) => Promise<void>;
  /** An empty name clears it. */
  readonly rename: (row: RoomAgentRow, typed: string) => Promise<void>;
  /** Switch this agent with main, making it the room's new main agent. */
  readonly makeMain: (row: RoomAgentRow) => Promise<void>;
  readonly changeModel: (
    row: RoomAgentRow,
    instanceId: ProviderInstanceId,
    model: string,
  ) => Promise<void>;
  /** Reasoning and the like for an added agent. */
  readonly pickOptions: (
    id: ThreadParticipantId,
    options: ReadonlyArray<ProviderOptionSelection>,
  ) => void;
}

interface RoomThreadInput {
  readonly queuedFollowUps?: ReadonlyArray<OrchestrationQueuedFollowUp> | undefined;
  readonly participants?: ReadonlyArray<OrchestrationThreadParticipant> | undefined;
  readonly agentRole?: string | undefined;
  readonly mainParticipantId?: ThreadParticipantId | undefined;
  readonly session?: { readonly participantId?: ThreadParticipantId | null | undefined } | null;
}

const pickerName = (model: ProviderInstanceEntry["models"][number], entry: ProviderInstanceEntry) =>
  getPickerModelName(model, entry.driverKind);

const dispatchToServer = async (
  threadRef: ScopedThreadRef,
  command: ClientOrchestrationCommand,
) => {
  const api = readEnvironmentApi(threadRef.environmentId);
  if (!api) {
    throw new Error("This computer is not connected.");
  }
  await api.orchestration.dispatchCommand(command);
};

export function useRoomAgents(input: {
  readonly onRemoveWithQueue: (
    row: RoomAgentRow,
    messages: ReadonlyArray<OrchestrationQueuedFollowUp>,
  ) => void;
  readonly threadRef: ScopedThreadRef;
  /** Set for a new thread: its agents live in this draft until it is sent. */
  readonly draftTarget: ScopedThreadRef | DraftId | null;
  readonly thread: RoomThreadInput;
  /** The thread's own agent's model: the one its next message will use. */
  readonly primaryModelSelection: ModelSelection;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  /** The agent with a turn in flight, if any. */
  readonly workingId: ThreadParticipantId | null | undefined;
  /** The side answers in progress (the thread's own list, so it keeps its identity). */
  readonly sideTurns: ReadonlyArray<OrchestrationSideTurn> | undefined;
  /**
   * A new thread's first message is on its way with the agents it had: a
   * change now would miss the thread, so none is taken until it exists.
   */
  readonly frozen: boolean;
}): RoomAgents {
  const { threadRef, draftTarget, thread, primaryModelSelection, instanceEntries } = input;
  const chosen = useRoomRecipientStore((state) => state.chosen[scopedThreadKey(threadRef)]);
  const draftRoom = useComposerDraftStore((store) =>
    draftTarget === null ? undefined : (store.getDraftThread(draftTarget)?.room ?? null),
  );
  const draftPromoting = useComposerDraftStore((store) =>
    draftTarget === null ? false : (store.getDraftThread(draftTarget)?.promotedTo ?? null) !== null,
  );

  const { rows, takenNames, mainId } = useMemo(() => {
    const participants = thread.participants ?? [];
    const currentMainId = resolveMainParticipantId({
      participants,
      mainParticipantId: thread.mainParticipantId,
    });
    const labels = buildRoomAgentLabels(
      { modelSelection: primaryModelSelection, participants, agentRole: thread.agentRole },
      instanceEntries,
      pickerName,
    );
    const statusOf = (id: ThreadParticipantId | null): RoomAgentRow["status"] =>
      input.workingId !== undefined && input.workingId === id
        ? "working"
        : input.sideTurns?.some((sideTurn) => sideTurn.participantId === id) === true
          ? "answering"
          : null;
    const rowFor = (id: ThreadParticipantId | null, selection: ModelSelection): RoomAgentRow => {
      const label = labels?.get(roomAgentKey(id));
      const modelName = label?.modelName ?? roomModelName(selection, instanceEntries, pickerName);
      const role = label?.role ?? (id === null ? (thread.agentRole ?? null) : null);
      return {
        id,
        isMain: id === currentMainId,
        name: label?.name ?? (role ? `${modelName} (${role})` : modelName),
        modelName,
        role,
        modelSelection: selection,
        entry: instanceEntries.find((entry) => entry.instanceId === selection.instanceId),
        status: statusOf(id),
      };
    };
    const listed = [
      rowFor(null, primaryModelSelection),
      ...activeParticipants({ participants }).map((participant) =>
        rowFor(participant.id, participant.modelSelection),
      ),
    ];
    if (currentMainId !== null) {
      const mainIndex = listed.findIndex((row) => row.id === currentMainId);
      if (mainIndex > 0) {
        const previousMain = listed[0]!;
        listed[0] = listed[mainIndex]!;
        listed[mainIndex] = previousMain;
      }
    }
    // Keep numbering copies even if the first switched away. Reserve the
    // server's handles too, including guests and older model display names.
    const taken = labels
      ? [...labels.entries()].map(([key, label]) => ({ key, modelName: label.modelName }))
      : listed.map((row) => ({ key: roomAgentKey(row.id), modelName: row.modelName }));
    for (const participant of participants) {
      const key = roomAgentKey(participant.id);
      taken.push({
        key,
        modelName: roomModelName(participant.modelSelection, instanceEntries, pickerName),
      });
      if (participant.leftAt === null || participant.guest === true) {
        taken.push({ key, modelName: participant.handle });
      }
    }
    return { rows: listed, takenNames: taken, mainId: currentMainId };
  }, [
    input.sideTurns,
    input.workingId,
    instanceEntries,
    primaryModelSelection,
    thread.agentRole,
    thread.mainParticipantId,
    thread.participants,
  ]);

  const recipientId = resolveRoomRecipient(thread, chosen, {
    isUnavailableInstanceId: (instanceId) =>
      isUnavailableOrRetiredInstanceId(instanceId, instanceEntries),
    ownModelSelection: primaryModelSelection,
  });
  const recipient = rows.find((row) => row.id === recipientId) ?? rows[0]!;
  const choose = (id: ThreadParticipantId | null) =>
    useRoomRecipientStore.getState().choose(threadRef, id);
  /** The name a new or moved agent gets: its model's, numbered past the others. */
  const nameOnModel = (selection: ModelSelection, except: ThreadParticipantId | null | undefined) =>
    nextRoomAgentName(
      roomModelName(selection, instanceEntries, pickerName),
      takenNames
        .filter((taken) => except === undefined || taken.key !== roomAgentKey(except))
        .map((taken) => taken.modelName),
    );
  const editable = !input.frozen && !draftPromoting;

  const writeDraftRoom = (next: (room: DraftRoom) => DraftRoom) => {
    if (draftTarget === null) return;
    useComposerDraftStore.getState().setDraftRoom(draftTarget, next(draftRoom ?? { agents: [] }));
  };

  const add = async (instanceId: ProviderInstanceId, model: string) => {
    if (!editable) return null;
    const modelSelection = { instanceId, model };
    const handle = nameOnModel(modelSelection, undefined);
    const id = ThreadParticipantId.make(randomUUID());
    if (draftTarget !== null) {
      writeDraftRoom((room) => ({
        ...room,
        agents: [...room.agents, { id, handle, modelSelection }],
      }));
      choose(id);
      return id;
    }
    await dispatchToServer(threadRef, {
      type: "thread.participant.add",
      commandId: newCommandId(),
      threadId: threadRef.threadId,
      participant: { id, handle, modelSelection },
      createdAt: new Date().toISOString(),
    });
    choose(id);
    return id;
  };

  const remove = async (row: RoomAgentRow, queue?: RoomQueueDecision) => {
    if (row.id === null || row.isMain || !editable) return;
    const id = row.id;
    if (draftTarget !== null) {
      writeDraftRoom((room) => ({
        ...room,
        agents: room.agents.filter((agent) => agent.id !== id),
      }));
    } else {
      const messages = queuedUserMessagesFor(thread.queuedFollowUps, id);
      if (queue || messages.length > 0) {
        // An older server may silently ignore the queue decision.
        if (!readConnectedComputerCapability(threadRef.environmentId, "roomQueueOnRemoval")) {
          throw new Error(
            "Remove this agent's queued messages first, or update Threadlines on this computer to redirect them.",
          );
        }
        if (!queue) {
          input.onRemoveWithQueue(row, messages);
          return;
        }
      }
      await dispatchToServer(threadRef, {
        type: "thread.participant.remove",
        ...(queue ? { queue } : {}),
        commandId: newCommandId(),
        threadId: threadRef.threadId,
        participantId: id,
        createdAt: new Date().toISOString(),
      });
    }
    if (recipient.id === id) {
      choose(mainId);
    }
  };

  const makeMain = async (row: RoomAgentRow) => {
    if (row.isMain || !editable) return;
    if (draftTarget !== null) {
      if (row.id === null) return;
      const room = draftRoom ?? { agents: [] };
      const targetAgent = room.agents.find((agent) => agent.id === row.id);
      if (!targetAgent) return;
      const nextMainSelection = targetAgent.modelSelection;
      const nextMainRole = targetAgent.role;
      const oldMainRole = room.agentRole;
      const taken: string[] = [roomModelName(nextMainSelection, instanceEntries, pickerName)];
      const nextAgents = room.agents.map((agent) => {
        const nextSelection =
          agent.id === targetAgent.id ? primaryModelSelection : agent.modelSelection;
        const handle = nextRoomAgentName(
          roomModelName(nextSelection, instanceEntries, pickerName),
          taken,
        );
        taken.push(handle);
        if (agent.id !== targetAgent.id) {
          return { ...agent, handle };
        }
        return {
          id: agent.id,
          handle,
          modelSelection: primaryModelSelection,
          ...(oldMainRole !== undefined ? { role: oldMainRole } : {}),
        };
      });
      const nextRoom: DraftRoom = {
        agents: nextAgents,
        ...(nextMainRole !== undefined ? { agentRole: nextMainRole } : {}),
      };
      useComposerDraftStore
        .getState()
        .setDraftMainModelAndRoom(draftTarget, nextMainSelection, nextRoom);
      if (recipient.id === row.id) {
        choose(null);
      }
      return;
    }
    const wasOnMain = recipient.id === mainId;
    const chosenBefore = chosenRoomRecipient(threadRef);
    await makeRoomAgentMain(threadRef, row.id);
    if (wasOnMain && chosenRoomRecipient(threadRef) === chosenBefore) {
      choose(row.id);
    }
  };

  const rename = async (row: RoomAgentRow, typed: string) => {
    const role = typed.trim().slice(0, ROOM_AGENT_ROLE_MAX_LENGTH) || null;
    if (role === row.role || !editable) return;
    if (draftTarget === null) {
      await renameRoomAgent(threadRef, row.id, role);
      return;
    }
    writeDraftRoom((room) => {
      if (row.id === null) {
        const { agentRole: _previous, ...rest } = room;
        return role === null ? rest : { ...rest, agentRole: role };
      }
      return {
        ...room,
        agents: room.agents.map((agent) => {
          if (agent.id !== row.id) return agent;
          const { role: _previous, ...rest } = agent;
          return role === null ? rest : { ...rest, role };
        }),
      };
    });
  };

  const changeModel = async (row: RoomAgentRow, instanceId: ProviderInstanceId, model: string) => {
    if (
      row.id === null ||
      !editable ||
      (instanceId === row.modelSelection.instanceId && model === row.modelSelection.model)
    ) {
      return;
    }
    const modelSelection = { instanceId, model };
    // Named like a newly added agent on that model, numbered past the others.
    const handle = nameOnModel(modelSelection, row.id);
    if (draftTarget === null) {
      await changeRoomAgentModel(threadRef, row.id, modelSelection, handle);
      return;
    }
    writeDraftRoom((room) => ({
      ...room,
      agents: room.agents.map((agent) =>
        agent.id === row.id ? { ...agent, handle, modelSelection } : agent,
      ),
    }));
  };

  const pickOptions = (
    id: ThreadParticipantId,
    options: ReadonlyArray<ProviderOptionSelection>,
  ) => {
    if (!editable) return;
    if (draftTarget === null) {
      pickRoomAgentOptions(threadRef, id, options);
      return;
    }
    // A new thread's agents carry their options into the thread with them.
    writeDraftRoom((room) => ({
      ...room,
      agents: room.agents.map((agent) =>
        agent.id === id
          ? { ...agent, modelSelection: { ...agent.modelSelection, options: [...options] } }
          : agent,
      ),
    }));
  };

  return {
    rows,
    inRoom: rows.length > 1,
    recipient,
    editable,
    threadRef,
    choose,
    add,
    remove,
    rename,
    makeMain,
    changeModel,
    pickOptions,
  };
}
