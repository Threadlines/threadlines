import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

export const TrimmedString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transformEffect({
      decode: (value) => Effect.succeed(value.trim()),
      encode: (value) => Effect.succeed(value.trim()),
    }),
  ),
);
export const TrimmedNonEmptyString = TrimmedString.check(Schema.isNonEmpty());

/** The longest name a user may give a computer or a device. */
export const DEVICE_NAME_MAX_LENGTH = 64;

/** A name the user gave a computer or a phone, tablet or browser using one. */
export const DeviceName = TrimmedNonEmptyString.check(Schema.isMaxLength(DEVICE_NAME_MAX_LENGTH));
export type DeviceName = typeof DeviceName.Type;

export const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export const PortSchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));

export const IsoDateTime = Schema.String;
export type IsoDateTime = typeof IsoDateTime.Type;

/**
 * Construct a branded identifier. Enforces non-empty trimmed strings
 */
const makeEntityId = <const Brand extends string>(
  brand: Parameters<typeof Schema.brand<Brand>>[0],
) => {
  return TrimmedNonEmptyString.pipe(Schema.brand<Brand>(brand));
};

export const ThreadId = makeEntityId("ThreadId");
export type ThreadId = typeof ThreadId.Type;
export const ProjectId = makeEntityId("ProjectId");
export type ProjectId = typeof ProjectId.Type;
export const EnvironmentId = makeEntityId("EnvironmentId");
export type EnvironmentId = typeof EnvironmentId.Type;
export const CommandId = makeEntityId("CommandId");
export type CommandId = typeof CommandId.Type;
export const EventId = makeEntityId("EventId");
export type EventId = typeof EventId.Type;
export const MessageId = makeEntityId("MessageId");
export type MessageId = typeof MessageId.Type;
export const TurnId = makeEntityId("TurnId");
export type TurnId = typeof TurnId.Type;
/** An agent added to a thread alongside the thread's own agent (a room). */
export const ThreadParticipantId = makeEntityId("ThreadParticipantId");
export type ThreadParticipantId = typeof ThreadParticipantId.Type;
/**
 * One side answer in a room: an agent answering read-only, in its own
 * locked-down runtime, while another agent holds the thread.
 */
export const SideTurnId = makeEntityId("SideTurnId");
export type SideTurnId = typeof SideTurnId.Type;
/** One request a room agent made of another through a room tool. */
export const RoomAgentRequestId = makeEntityId("RoomAgentRequestId");
export type RoomAgentRequestId = typeof RoomAgentRequestId.Type;
/** One `room_review` call for several agents: its requests share it (and count once). */
export const RoomAgentBatchId = makeEntityId("RoomAgentBatchId");
export type RoomAgentBatchId = typeof RoomAgentBatchId.Type;
/** A page an agent showed in a thread (docs/agent-pages.md). */
export const AgentPageId = makeEntityId("AgentPageId");
export type AgentPageId = typeof AgentPageId.Type;
/** One stored version of an agent page. */
export const AgentPageVersionId = makeEntityId("AgentPageVersionId");
export type AgentPageVersionId = typeof AgentPageVersionId.Type;
/** A shell command an agent asked the user to run (`ask_user_to_run`). */
export const CommandRequestId = makeEntityId("CommandRequestId");
export type CommandRequestId = typeof CommandRequestId.Type;
/** One time the user ran a suggested command, or put it in the terminal. */
export const CommandRunId = makeEntityId("CommandRunId");
export type CommandRunId = typeof CommandRunId.Type;
/** One run of a project's verification script against a thread's checkout. */
export const VerificationRunId = makeEntityId("VerificationRunId");
export type VerificationRunId = typeof VerificationRunId.Type;
/** A settings change an agent asked for (`settings_change`), answered on a card. */
export const SettingsChangeRequestId = makeEntityId("SettingsChangeRequestId");
export type SettingsChangeRequestId = typeof SettingsChangeRequestId.Type;
/** A key an agent asked the user for (`secret_request`), answered on a card. */
export const SecretRequestId = makeEntityId("SecretRequestId");
export type SecretRequestId = typeof SecretRequestId.Type;
/** One piece of work a thread's agent asked of a thread it started. */
export const ChildRequestId = makeEntityId("ChildRequestId");
export type ChildRequestId = typeof ChildRequestId.Type;
/** One move of a thread to a linked computer (docs/design/fleet.md, Part 3). */
export const ThreadMoveId = makeEntityId("ThreadMoveId");
export type ThreadMoveId = typeof ThreadMoveId.Type;
/** One queued move of a thread, waiting for it to be free (docs/design/fleet.md, Part 3b). */
export const ThreadMoveRequestId = makeEntityId("ThreadMoveRequestId");
export type ThreadMoveRequestId = typeof ThreadMoveRequestId.Type;
/** Threads queued to move together (`moves.queueMany`, docs/design/fleet.md, Part 3c). */
export const ThreadMoveBatchId = makeEntityId("ThreadMoveBatchId");
export type ThreadMoveBatchId = typeof ThreadMoveBatchId.Type;
/**
 * A parent and the children that move with it (docs/design/fleet.md, Part
 * 3f, (g)): one id on each member's move, so the other computer can tell the
 * family apart and land the parent first.
 */
export const ThreadMoveFamilyId = makeEntityId("ThreadMoveFamilyId");
export type ThreadMoveFamilyId = typeof ThreadMoveFamilyId.Type;
/** The requests one `thread_start` call made, approved or declined together. */
export const ChildRequestBatchId = makeEntityId("ChildRequestBatchId");
export type ChildRequestBatchId = typeof ChildRequestBatchId.Type;
export const AuthSessionId = makeEntityId("AuthSessionId");
export type AuthSessionId = typeof AuthSessionId.Type;
/** A scheduled task on one computer (docs/design/fleet.md, Part 6). */
export const ScheduledTaskId = makeEntityId("ScheduledTaskId");
export type ScheduledTaskId = typeof ScheduledTaskId.Type;
/** One project setup on a computer (docs/design/fleet.md, Part 8); made by the app that starts it. */
export const ProjectSetupId = makeEntityId("ProjectSetupId");
export type ProjectSetupId = typeof ProjectSetupId.Type;
/** An outside agent's connection to this computer (docs/design/outside-agents.md). */
export const OutsideAgentConnectionId = makeEntityId("OutsideAgentConnectionId");
export type OutsideAgentConnectionId = typeof OutsideAgentConnectionId.Type;
export const AssistantAlertTargetId = makeEntityId("AssistantAlertTargetId");
export type AssistantAlertTargetId = typeof AssistantAlertTargetId.Type;
/** An outside agent's sign-in waiting for the user's approval. */
export const OutsideAgentRequestId = makeEntityId("OutsideAgentRequestId");
export type OutsideAgentRequestId = typeof OutsideAgentRequestId.Type;

export const ProviderItemId = makeEntityId("ProviderItemId");
export type ProviderItemId = typeof ProviderItemId.Type;
export const RuntimeSessionId = makeEntityId("RuntimeSessionId");
export type RuntimeSessionId = typeof RuntimeSessionId.Type;
export const RuntimeItemId = makeEntityId("RuntimeItemId");
export type RuntimeItemId = typeof RuntimeItemId.Type;
export const RuntimeRequestId = makeEntityId("RuntimeRequestId");
export type RuntimeRequestId = typeof RuntimeRequestId.Type;
export const RuntimeTaskId = makeEntityId("RuntimeTaskId");
export type RuntimeTaskId = typeof RuntimeTaskId.Type;
export const ApprovalRequestId = makeEntityId("ApprovalRequestId");
export type ApprovalRequestId = typeof ApprovalRequestId.Type;
export const CheckpointRef = makeEntityId("CheckpointRef");
export type CheckpointRef = typeof CheckpointRef.Type;

/** A kept project note (projectContext.ts). */
export const ProjectNoteId = makeEntityId("ProjectNoteId");
export type ProjectNoteId = typeof ProjectNoteId.Type;
/** An agent's project note waiting for the user (projectContext.ts). */
export const ProjectNoteSuggestionId = makeEntityId("ProjectNoteSuggestionId");
export type ProjectNoteSuggestionId = typeof ProjectNoteSuggestionId.Type;
