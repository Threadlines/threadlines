/**
 * The model stamps a message carries (OrchestrationMessage.agentModels), so
 * the chat keeps naming each agent the way it was when the message was
 * written, after its model or options change.
 *
 * Where each stamp's model comes from:
 * - an assistant message: the author's side answer's model, or the model
 *   recorded when the author's last turn was asked for (`sentModels`, which
 *   is what the reactor sends the turn with);
 * - a message to an agent: the model its turn is asked with, or the one it is
 *   working with when it is steered;
 * - an agent's request: the asker's last turn's model, and the model the
 *   agent asked runs with.
 *
 * Pure: the decider calls it, and the stamps ride on the events, so replays
 * project the same thing.
 */
import type {
  MessageAgentModel,
  ModelSelection,
  OrchestrationMessage,
  OrchestrationThread,
  ProviderInstanceId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import { getModelSelectionBooleanOptionValue } from "@threadlines/shared/model";
import { liveSideTurns } from "@threadlines/shared/sideTurns";
import { numberedRoomHandle, roomAgentKey } from "@threadlines/shared/threadParticipants";

type AgentModelThread = Pick<
  OrchestrationThread,
  "modelSelection" | "participants" | "sentModels" | "sideTurn" | "sideTurns"
>;

/**
 * An agent as the room introduces it to another agent. The user may call an
 * agent by the name they gave it ("Reviewer"), so every agent is introduced
 * with it.
 */
export function roomAgentName(
  thread: Pick<OrchestrationThread, "modelSelection" | "participants" | "agentRole">,
  id: ThreadParticipantId | null,
  message?: OrchestrationMessage,
): string {
  const stamp = message?.agentModels?.[roomAgentKey(id)];
  if (id === null) {
    const model = stamp?.modelSelection.model ?? thread.modelSelection.model;
    return thread.agentRole !== undefined
      ? `the thread's own agent, "${thread.agentRole}" (${model})`
      : `the thread's own agent (${model})`;
  }
  const participant = thread.participants.find((entry) => entry.id === id);
  if (participant === undefined) {
    return "an agent that has left";
  }
  const handle = stamp?.handle ?? participant.handle;
  const model = stamp?.modelSelection.model ?? participant.modelSelection.model;
  return participant.role !== undefined
    ? `${handle}, "${participant.role}" (${model})`
    : `${handle} (${model})`;
}

/** An agent's own model setting: what its next turn runs with. */
export function currentAgentModel(
  thread: AgentModelThread,
  participantId: ThreadParticipantId | null,
): ModelSelection {
  return (
    (participantId === null
      ? undefined
      : thread.participants.find((entry) => entry.id === participantId)?.modelSelection) ??
    thread.modelSelection
  );
}

/**
 * The model an agent's work is running with: the one its last turn was sent
 * with, or its setting when no turn of it was recorded.
 */
export function sentAgentModel(
  thread: AgentModelThread,
  participantId: ThreadParticipantId | null,
): ModelSelection {
  return (
    thread.sentModels?.[roomAgentKey(participantId)] ?? currentAgentModel(thread, participantId)
  );
}

/** Whether this pick runs with Fast Mode, which can spend usage credits. */
export const picksFastMode = (selection: ModelSelection): boolean =>
  getModelSelectionBooleanOptionValue(selection, "fastMode") === true;

/** The pick with only Fast Mode changed, or undefined when it is off already. */
export function turnFastModeOff(selection: ModelSelection | undefined): ModelSelection | undefined {
  if (selection === undefined || !picksFastMode(selection)) return undefined;
  return {
    ...selection,
    options: (selection.options ?? []).map((option) =>
      option.id === "fastMode" ? { ...option, value: false } : option,
    ),
  };
}

/**
 * The model an assistant message was written with: its side answer's, or its
 * author's last turn's.
 */
export function assistantMessageModel(
  thread: AgentModelThread,
  author: ThreadParticipantId | null,
  sideTurnId: string | undefined,
): ModelSelection {
  const sideTurn =
    sideTurnId === undefined
      ? undefined
      : liveSideTurns(thread).find((entry) => entry.sideTurnId === sideTurnId);
  return sideTurn?.modelSelection !== undefined
    ? sideTurn.modelSelection
    : sentAgentModel(thread, author);
}

/** What an automatic switch moved away from, or undefined when the message made none. */
export function automaticSwitchSource(
  stamp: MessageAgentModel | undefined,
): ModelSelection | undefined {
  if (!stamp?.automaticSwitchFrom) return undefined;
  return (
    stamp.automaticSwitchFromModel ?? {
      ...stamp.modelSelection,
      instanceId: stamp.automaticSwitchFrom,
    }
  );
}

/**
 * Keep the handle's number when an agent changes models. The fallback for
 * older handles counts agents on that model in join order, including guests
 * and agents who left.
 */
export function messageAgentModels(
  thread: AgentModelThread,
  agents: ReadonlyArray<{
    readonly participantId: ThreadParticipantId | null;
    readonly modelSelection: ModelSelection;
    readonly limitSwitchHandled?: boolean;
    readonly automaticSwitchFrom?: ProviderInstanceId;
    readonly automaticSwitchFromModel?: ModelSelection;
    readonly automaticSwitchAfterTurn?: TurnId;
    readonly resetAfterSwitch?: string;
  }>,
): Record<string, MessageAgentModel> {
  const order = [
    { id: null, modelSelection: thread.modelSelection, handle: undefined },
    ...thread.participants,
  ];
  const stamps: Record<string, MessageAgentModel> = {};
  for (const agent of agents) {
    const position = order.findIndex((entry) => entry.id === agent.participantId);
    const participant = order[position];
    const handle =
      participant?.modelSelection.model === agent.modelSelection.model
        ? participant.handle
        : undefined;
    const before = position < 0 ? order : order.slice(0, position);
    // An earlier agent can switch to Astra and become Astra 2. That
    // doesn't make the original Astra the second one.
    const sameModel = before.filter(
      (other) =>
        other.modelSelection.model === agent.modelSelection.model &&
        (handle === undefined || numberedRoomHandle(handle, other.handle) === undefined),
    ).length;
    stamps[roomAgentKey(agent.participantId)] = {
      modelSelection: agent.modelSelection,
      ...(agent.limitSwitchHandled ? { limitSwitchHandled: true as const } : {}),
      ...(agent.automaticSwitchFrom ? { automaticSwitchFrom: agent.automaticSwitchFrom } : {}),
      ...(agent.automaticSwitchFromModel
        ? { automaticSwitchFromModel: agent.automaticSwitchFromModel }
        : {}),
      ...(agent.automaticSwitchAfterTurn
        ? { automaticSwitchAfterTurn: agent.automaticSwitchAfterTurn }
        : {}),
      ...(agent.resetAfterSwitch ? { resetAfterSwitch: agent.resetAfterSwitch } : {}),
      ...(handle !== undefined ? { handle } : {}),
      nameIndex: sameModel + 1,
    };
  }
  return stamps;
}
