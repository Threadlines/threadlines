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
  OrchestrationThread,
  ProviderInstanceId,
  ThreadParticipantId,
} from "@threadlines/contracts";
import { liveSideTurns } from "@threadlines/shared/sideTurns";
import { numberedRoomHandle, roomAgentKey } from "@threadlines/shared/threadParticipants";

type AgentModelThread = Pick<
  OrchestrationThread,
  "modelSelection" | "participants" | "sentModels" | "sideTurn" | "sideTurns"
>;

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
    readonly automaticSwitchFrom?: ProviderInstanceId;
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
      ...(agent.automaticSwitchFrom ? { automaticSwitchFrom: agent.automaticSwitchFrom } : {}),
      ...(agent.resetAfterSwitch ? { resetAfterSwitch: agent.resetAfterSwitch } : {}),
      ...(handle !== undefined ? { handle } : {}),
      nameIndex: sameModel + 1,
    };
  }
  return stamps;
}
