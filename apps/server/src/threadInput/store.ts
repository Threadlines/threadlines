import {
  type AuthClientSession,
  type AuthSessionId,
  isThreadInputDevice,
  isThreadInputHost,
  mergeThreadInputChoices,
  RELAY_DEVICE_SESSION_SUBJECT,
  sameThreadInputValue,
  type ThreadInputDeviceChange,
  type ThreadInputEdit,
  type ThreadInputEditResult,
  ThreadInputError,
  ThreadInputField,
  type ThreadInputKey,
  type ThreadInputSnapshot,
  type ThreadInputValue,
  type UserInputQuestion,
  UserInputRequestedPayload,
} from "@threadlines/contracts";
import { randomUUID } from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

type Database = SqlClient.SqlClient;
type SignIn = Pick<AuthClientSession, "sessionId" | "role" | "subject" | "method"> & {
  readonly accessId: string | null;
  readonly deviceType: AuthClientSession["client"]["deviceType"];
  readonly expiresAt: string;
};

/** A CLI token can carry the relay subject. Only a paired client has an active relay row. */
function activeSessions(sql: Database, where: Statement.Fragment) {
  return Effect.gen(function* () {
    const rows = yield* sql<SignIn>`
      SELECT s.session_id AS "sessionId", s.subject, s.role, s.method, d.access_id AS "accessId",
             s.client_device_type AS "deviceType", s.expires_at AS "expiresAt"
      FROM auth_sessions s LEFT JOIN thread_input_devices d ON s.session_id = d.session_id
      WHERE ${where} AND s.revoked_at IS NULL
        AND (s.subject <> ${RELAY_DEVICE_SESSION_SUBJECT} OR EXISTS (
          SELECT 1 FROM relay_devices r
          WHERE r.session_id = s.session_id AND r.state = 'active' AND r.access_grant = 'client'
        ))
      ORDER BY s.session_id
    `;
    const now = yield* Clock.currentTimeMillis;
    return rows
      .map((row) => ({
        ...row,
        client: { deviceType: row.deviceType },
        expiresAt: Date.parse(row.expiresAt),
      }))
      .filter((row) => row.expiresAt > now);
  });
}

function session(sql: Database, id: AuthSessionId) {
  return activeSessions(sql, sql`s.session_id = ${id}`).pipe(Effect.map((rows) => rows[0]));
}

function requireHost(sql: Database, id: AuthSessionId) {
  return Effect.gen(function* () {
    const row = yield* session(sql, id);
    if (!row || !isThreadInputHost(row)) {
      return yield* new ThreadInputError({ detail: "Manage live answers on this computer." });
    }
    return row;
  });
}

export function selectedDevices(sql: Database, id: AuthSessionId) {
  return Effect.gen(function* () {
    const host = yield* requireHost(sql, id);
    const rows = yield* activeSessions(sql, sql`d.access_id IS NOT NULL`);
    const devices = rows.filter(isThreadInputDevice);
    return {
      value: devices.map((row) => row.sessionId),
      expiresAt: devices.reduce((next, row) => Math.min(next, row.expiresAt), host.expiresAt),
    };
  });
}

export function changeDevice(sql: Database, id: AuthSessionId, change: ThreadInputDeviceChange) {
  return Effect.gen(function* () {
    yield* requireHost(sql, id);
    if (!change.allowed) {
      yield* sql`DELETE FROM thread_input_devices WHERE session_id = ${change.sessionId}`;
      return;
    }
    const target = yield* session(sql, change.sessionId);
    if (!target || !isThreadInputDevice(target)) {
      return yield* new ThreadInputError({ detail: "Choose a device paired with this computer." });
    }
    yield* sql`
      INSERT INTO thread_input_devices (session_id, access_id)
      VALUES (${target.sessionId}, ${randomUUID()}) ON CONFLICT (session_id) DO NOTHING
    `;
  });
}

/** Remember just the previous checkboxes, never a history of typed answers. */
const StoredField = Schema.Struct({
  ...ThreadInputField.fields,
  previousChoices: Schema.optionalKey(Schema.Array(Schema.String)),
});
type StoredField = typeof StoredField.Type;
const readFields = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(StoredField)));
function publicField({ questionId, revision, value }: StoredField): ThreadInputField {
  return { questionId, revision, value };
}
const readQuestion = Schema.decodeUnknownOption(Schema.fromJsonString(UserInputRequestedPayload));

type Stored = {
  readonly revision: number;
  readonly claimId: string | null;
  readonly interrupted: number;
  readonly moveQueued: number;
  readonly fields: string;
  readonly payload: string;
  readonly participant: string | null;
};

const closed = { state: "closed" } as const;
const unavailable = { state: "unavailable" } as const;

export function readDraft(sql: Database, id: AuthSessionId, key: ThreadInputKey) {
  return Effect.gen(function* () {
    const client = yield* session(sql, id);
    if (!client) return unavailable;
    const accessId = isThreadInputHost(client)
      ? client.sessionId
      : isThreadInputDevice(client)
        ? client.accessId
        : null;
    if (!accessId) return unavailable;
    const [row] = yield* sql<Stored>`
      SELECT d.revision, d.claim_id AS "claimId", d.interrupted, d.fields_json AS fields,
             a.payload_json AS payload, a.participant_id AS participant,
             t.pending_move_json IS NOT NULL AS "moveQueued"
      FROM thread_input_drafts d
      JOIN projection_thread_activities a ON a.activity_id = d.activity_id AND a.thread_id = d.thread_id
      JOIN projection_threads t ON t.thread_id = d.thread_id
      WHERE d.thread_id = ${key.threadId} AND d.request_id = ${key.requestId}
        AND d.fields_json IS NOT NULL AND t.deleted_at IS NULL AND t.archived_at IS NULL
        AND t.move_json IS NULL
    `;
    if (!row) return closed;
    const fields = readFields(row.fields);
    const requested = readQuestion(row.payload);
    if (Option.isNone(fields) || Option.isNone(requested) || !requested.value.liveInput)
      return closed;
    const page = requested.value.liveInput.page;
    let superseded = false;
    if (page) {
      const [latest] = yield* sql<{
        readonly version: string;
        readonly participant: string | null;
      }>`
        SELECT version_id AS version, participant_id AS participant FROM projection_thread_pages
        WHERE thread_id = ${key.threadId} AND page_id = ${page.pageId}
        ORDER BY projection_thread_pages.version DESC LIMIT 1
      `;
      superseded = latest?.version !== page.versionId || latest.participant !== row.participant;
    }
    const snapshot = {
      state: "open",
      draft: {
        accessId,
        fields: fields.value.map(publicField),
        revision: row.revision,
        sending: row.claimId !== null,
        ...(row.interrupted ? { interrupted: true } : {}),
        ...(superseded ? { superseded: true } : {}),
        ...(row.moveQueued ? { moveQueued: true } : {}),
      },
    } as const satisfies ThreadInputSnapshot;
    return {
      ...snapshot,
      storedFields: fields.value,
      questions: requested.value.questions,
      expiresAt: client.expiresAt,
    };
  });
}

/** Only the question owner can define the options. Free text is also a native Choice answer. */
function validEdit(question: UserInputQuestion, value: ThreadInputValue) {
  if ("text" in value) return true;
  return (
    question.options.length > 0 &&
    (question.multiSelect || value.choices.length <= 1) &&
    new Set(value.choices).size === value.choices.length &&
    value.choices.every((label) => question.options.some((option) => option.label === label))
  );
}

export function snapshotOf(result: ThreadInputSnapshot): ThreadInputSnapshot {
  return result.state === "open" ? { state: "open", draft: result.draft } : result;
}

/** Combine changes from the same selection only. Never splice text or guess across older edits. */
function resolveEdit(
  previous: StoredField,
  field: ThreadInputField,
  multiple: boolean,
): StoredField | null {
  const { questionId, revision } = previous;
  let value = field.value;
  if (field.revision !== revision) {
    if (field.revision + 1 !== revision) return null;
    if (sameThreadInputValue(previous.value, value)) return previous;
    if (
      !multiple ||
      !previous.previousChoices ||
      !("choices" in previous.value) ||
      !("choices" in value)
    ) {
      return null;
    }
    value = {
      choices: mergeThreadInputChoices(
        previous.previousChoices,
        previous.value.choices,
        value.choices,
      ),
    };
    if (sameThreadInputValue(previous.value, value)) return previous;
  }
  const previousChoices =
    "choices" in previous.value ? previous.value.choices : previous.value.text === "" ? [] : null;
  return {
    questionId,
    value,
    revision: revision + 1,
    ...(multiple && previousChoices && "choices" in value ? { previousChoices } : {}),
  };
}

/** Resolve each field in the host transaction. Submissions check the version of the whole form. */
export function editDraft(sql: Database, id: AuthSessionId, edit: ThreadInputEdit) {
  return Effect.gen(function* () {
    const current = yield* readDraft(sql, id, edit);
    if (current.state !== "open") return { saved: false, current };
    const { draft, questions } = current;
    if (draft.accessId !== edit.accessId) return { saved: false, current: unavailable };
    const previous = current.storedFields.find(
      (field) => field.questionId === edit.field.questionId,
    );
    const question = questions.find((item) => item.id === edit.field.questionId);
    if (!previous || !question || !validEdit(question, edit.field.value)) {
      return yield* new ThreadInputError({ detail: "Check the field and its choices." });
    }
    const next =
      draft.sending || draft.superseded
        ? null
        : resolveEdit(previous, edit.field, question.multiSelect === true);
    if (!next || next === previous) return { saved: !!next, current: snapshotOf(current) };
    const revision = draft.revision + 1;
    const fields = current.storedFields.map((field) => (field === previous ? next : field));
    const updated = yield* sql`
      UPDATE thread_input_drafts SET fields_json = ${JSON.stringify(fields)}, revision = ${revision}
      WHERE thread_id = ${edit.threadId} AND request_id = ${edit.requestId}
        AND revision = ${draft.revision} AND claim_id IS NULL RETURNING revision
    `;
    if (updated.length === 0) {
      return { saved: false, current: snapshotOf(yield* readDraft(sql, id, edit)) };
    }
    return {
      saved: true,
      current: { state: "open", draft: { ...draft, revision, fields: fields.map(publicField) } },
    } satisfies ThreadInputEditResult;
  });
}
