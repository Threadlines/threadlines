/** Live answers are private to selected sign-ins until the user submits them. */
import * as Schema from "effect/Schema";
import type { AuthClientSession } from "./auth.ts";
import { RELAY_DEVICE_SESSION_SUBJECT } from "./relayAccess.ts";

import {
  AgentPageId,
  AgentPageVersionId,
  ApprovalRequestId,
  AuthSessionId,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** Only Threadlines' own nonblocking questions may opt in. No draft values here. */
export const LiveInput = Schema.Struct({
  page: Schema.optionalKey(Schema.Struct({ pageId: AgentPageId, versionId: AgentPageVersionId })),
});
export type LiveInput = typeof LiveInput.Type;

export const ThreadInputKey = Schema.Struct({ threadId: ThreadId, requestId: ApprovalRequestId });
export type ThreadInputKey = typeof ThreadInputKey.Type;

export const MAX_DRAFT_ANSWER_LENGTH = 4000;

/** Editing one field never answers the question, runs a tool or starts a turn. */
export const ThreadInputValue = Schema.Union([
  Schema.Struct({ text: Schema.String.check(Schema.isMaxLength(MAX_DRAFT_ANSWER_LENGTH)) }),
  Schema.Struct({
    choices: Schema.Array(Schema.String.check(Schema.isMaxLength(160))).check(
      Schema.isMaxLength(12),
    ),
  }),
]);
export type ThreadInputValue = typeof ThreadInputValue.Type;

export function sameThreadInputValue(left: ThreadInputValue, right: ThreadInputValue): boolean {
  if ("text" in left) return "text" in right && left.text === right.text;
  return (
    "choices" in right &&
    left.choices.length === right.choices.length &&
    left.choices.every((choice, index) => choice === right.choices[index])
  );
}

/** Apply only the boxes toggled since the shared selection. A union would undo removals. */
export function mergeThreadInputChoices(
  base: readonly string[],
  current: readonly string[],
  next: readonly string[],
): string[] {
  return [
    ...current.filter((label) => !base.includes(label) || next.includes(label)),
    ...next.filter((label) => !base.includes(label) && !current.includes(label)),
  ];
}

export const ThreadInputField = Schema.Struct({
  questionId: TrimmedNonEmptyString,
  revision: NonNegativeInt,
  value: ThreadInputValue,
});
export type ThreadInputField = typeof ThreadInputField.Type;

/** The access id changes when a device loses and regains draft access. */
export const ThreadInputVersion = Schema.Struct({
  accessId: TrimmedNonEmptyString,
  revision: NonNegativeInt,
});
export type ThreadInputVersion = typeof ThreadInputVersion.Type;

export const ThreadInputDraft = Schema.Struct({
  ...ThreadInputVersion.fields,
  fields: Schema.Array(ThreadInputField),
  sending: Schema.Boolean,
  /** The host could not establish whether the last answer was delivered. */
  interrupted: Schema.optionalKey(Schema.Boolean),
  /** A newer page version permits dismissal only. */
  superseded: Schema.optionalKey(Schema.Boolean),
  /** A queued move allows editing and dismissal, but sending would start work. */
  moveQueued: Schema.optionalKey(Schema.Boolean),
});
export type ThreadInputDraft = typeof ThreadInputDraft.Type;

export const ThreadInputSnapshot = Schema.Union([
  Schema.Struct({ state: Schema.Literal("open"), draft: ThreadInputDraft }),
  Schema.Struct({ state: Schema.Literals(["closed", "unavailable"]) }),
]);
export type ThreadInputSnapshot = typeof ThreadInputSnapshot.Type;

export const ThreadInputEdit = Schema.Struct({
  ...ThreadInputKey.fields,
  accessId: TrimmedNonEmptyString,
  /** The revision of this field, so editing another field cannot lose this change. */
  field: ThreadInputField,
});
export type ThreadInputEdit = typeof ThreadInputEdit.Type;

export const ThreadInputEditResult = Schema.Struct({
  saved: Schema.Boolean,
  current: ThreadInputSnapshot,
});
export type ThreadInputEditResult = typeof ThreadInputEditResult.Type;

export const ThreadInputDevices = Schema.Array(AuthSessionId);
export const ThreadInputDeviceChange = Schema.Struct({
  sessionId: AuthSessionId,
  allowed: Schema.Boolean,
});
export type ThreadInputDeviceChange = typeof ThreadInputDeviceChange.Type;

type SignIn = Pick<AuthClientSession, "subject" | "method" | "role" | "client">;

/** Grants belong to sign-ins, never a display label, device fingerprint or agent. */
export function isThreadInputHost(session: SignIn): boolean {
  return (
    session.client.deviceType !== "bot" &&
    session.role === "owner" &&
    session.method === "browser-session-cookie" &&
    session.subject === "desktop-bootstrap"
  );
}

/** The server also verifies that a relay pairing is still active for this exact sign-in. */
export function isThreadInputDevice(session: SignIn): boolean {
  if (session.client.deviceType === "bot") return false;
  if (session.subject === RELAY_DEVICE_SESSION_SUBJECT) {
    return session.role === "client" && session.method === "bearer-session-token";
  }
  return (
    (session.method === "browser-session-cookie" || session.method === "bearer-session-token") &&
    ((session.role === "client" && session.subject === "one-time-token") ||
      (session.role === "owner" && session.subject === "owner-bootstrap"))
  );
}

export class ThreadInputError extends Schema.TaggedError<ThreadInputError>()("ThreadInputError", {
  detail: TrimmedNonEmptyString,
}) {
  override get message(): string {
    return this.detail;
  }
}
