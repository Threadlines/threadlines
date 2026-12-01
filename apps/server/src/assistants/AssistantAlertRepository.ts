/**
 * Storage for alerts to a web address (migrations 096 and 101,
 * docs/design/assistants.md "Build plan: step 4" and "step 5"): the targets,
 * an address the user added or an assistant's MCP Events subscription, and
 * one delivery row per event that matched one. Times are ISO strings (UTC),
 * so they compare as text.
 *
 * Every write that moves a delivery on moves its target's watermark in the
 * same transaction: the highest `seq` at or below which every event is final
 * for the target, so an event still retrying is never skipped.
 */
import {
  AssistantAlertTargetId,
  IsoDateTime,
  OutsideAgentConnectionId,
  ProjectId,
  type ProjectId as ProjectIdType,
  type ThreadId,
} from "@threadlines/contracts";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { type AssistantEventName, AssistantEventNameSchema } from "./AssistantEvents.ts";

export class AssistantAlertRepositoryError extends Data.TaggedError(
  "AssistantAlertRepositoryError",
)<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export const AlertTargetState = Schema.Literals(["on", "off", "gone", "deleting"]);
export type AlertTargetState = typeof AlertTargetState.Type;

const AlertTargetKind = Schema.Literals(["webhook", "subscription"]);

const AlertTargetDbRow = Schema.Struct({
  targetId: AssistantAlertTargetId,
  kind: AlertTargetKind,
  connectionId: Schema.NullOr(OutsideAgentConnectionId),
  subscriptionId: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(IsoDateTime),
  signingSecret: Schema.NullOr(Schema.String),
  previousSigningSecret: Schema.NullOr(Schema.String),
  previousSigningUntil: Schema.NullOr(IsoDateTime),
  url: Schema.String,
  names: Schema.fromJsonString(Schema.Array(AssistantEventNameSchema)),
  projectIds: Schema.NullOr(Schema.fromJsonString(Schema.Array(ProjectId))),
  skipViewed: Schema.Number,
  finishedWhenAsked: Schema.Number,
  authorizationSecret: Schema.NullOr(Schema.String),
  state: AlertTargetState,
  scannedSeq: Schema.Number,
  watermark: Schema.Number,
  refusedStreak: Schema.Number,
  refusedSince: Schema.NullOr(IsoDateTime),
  lastSentAt: Schema.NullOr(IsoDateTime),
  lastError: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  retrying: Schema.Number,
});

export interface AlertTargetRow {
  readonly targetId: AssistantAlertTargetId;
  /** `webhook`: an address the user added. `subscription`: an assistant's, through MCP Events. */
  readonly kind: typeof AlertTargetKind.Type;
  /** The assistant a subscription belongs to; null for an address. */
  readonly connectionId: OutsideAgentConnectionId | null;
  /** The id its assistant knows it by; null for an address. */
  readonly subscriptionId: string | null;
  /** When a subscription stops being sent to, unless refreshed; null for an address. */
  readonly expiresAt: string | null;
  /** The secret store entry with a subscription's key; null: an address's fixed entry. */
  readonly signingSecret: string | null;
  /** The key a refresh replaced, which also signs until `previousSigningUntil`. */
  readonly previousSigningSecret: string | null;
  readonly previousSigningUntil: string | null;
  readonly url: string;
  readonly names: ReadonlyArray<AssistantEventName>;
  /** Null: every project. */
  readonly projectIds: ReadonlyArray<ProjectIdType> | null;
  readonly skipViewed: boolean;
  /** Finished only for turns the user asked an agent to alert about (always false for a subscription). */
  readonly finishedWhenAsked: boolean;
  /** The secret store entry holding its Authorization value; null: none. */
  readonly authorizationSecret: string | null;
  readonly state: AlertTargetState;
  /** How far through the record it looked for events. */
  readonly scannedSeq: number;
  /** Every event at or below this `seq` is final for it. */
  readonly watermark: number;
  readonly refusedStreak: number;
  readonly refusedSince: string | null;
  readonly lastSentAt: string | null;
  readonly lastError: string | null;
  readonly createdAt: string;
  /** Deliveries waiting for another try. */
  readonly retrying: number;
}

const DeliveryDbRow = Schema.Struct({
  targetId: AssistantAlertTargetId,
  seq: Schema.Number,
  eventId: Schema.String,
  attempts: Schema.Number,
  queuedAt: IsoDateTime,
  nextAttemptAt: IsoDateTime,
});
export type AlertDeliveryRow = typeof DeliveryDbRow.Type;

/** How one delivery ended, or that it waits for another try. */
export type DeliveryOutcome =
  | { readonly state: "sent" | "dropped" | "failed" }
  | { readonly state: "pending"; readonly nextAttemptAt: string };

/** What a send says about the target itself. */
export type TargetNote =
  | { readonly type: "sent"; readonly at: string }
  | {
      readonly type: "error";
      readonly detail: string;
      /** A 401 or 403: one more in a row. */
      readonly refused: boolean;
      readonly at: string;
    }
  | { readonly type: "none" };

/** 401 or 403 this many times in a row shows as refused by the receiver. */
export const REFUSED_STREAK = 3;

export interface AssistantAlertRepositoryShape {
  /** Every target, oldest first. */
  readonly list: Effect.Effect<ReadonlyArray<AlertTargetRow>, AssistantAlertRepositoryError>;
  readonly get: (
    targetId: AssistantAlertTargetId,
  ) => Effect.Effect<Option.Option<AlertTargetRow>, AssistantAlertRepositoryError>;
  /** The subscription with this id. */
  readonly findSubscription: (
    subscriptionId: string,
  ) => Effect.Effect<Option.Option<AlertTargetRow>, AssistantAlertRepositoryError>;
  /** Targets that are on: while there is one, the record runs. */
  readonly countOn: Effect.Effect<number, AssistantAlertRepositoryError>;
  readonly insert: (input: {
    readonly targetId: AssistantAlertTargetId;
    readonly url: string;
    readonly names: ReadonlyArray<AssistantEventName>;
    readonly projectIds: ReadonlyArray<ProjectIdType> | null;
    readonly skipViewed: boolean;
    readonly finishedWhenAsked: boolean;
    readonly authorizationSecret: string | null;
    /** The record's last `seq` when it was made: nothing before it is sent. */
    readonly startSeq: number;
    readonly now: string;
  }) => Effect.Effect<void, AssistantAlertRepositoryError>;
  /** A new subscription, on, nothing at or below `startSeq` sent. */
  readonly insertSubscription: (input: {
    readonly targetId: AssistantAlertTargetId;
    readonly subscriptionId: string;
    readonly connectionId: OutsideAgentConnectionId;
    readonly url: string;
    readonly name: AssistantEventName;
    readonly argumentsJson: string;
    readonly projectIds: ReadonlyArray<ProjectIdType> | null;
    readonly signingSecret: string;
    readonly startSeq: number;
    readonly expiresAt: string;
    readonly now: string;
  }) => Effect.Effect<void, AssistantAlertRepositoryError>;
  /**
   * A subscribe again: a later expiry, the project it resolves to now. With
   * `signing`, one write moves it to a new key and keeps the old one signing
   * for a while. With `restartAt`, its waiting deliveries are forgotten and
   * it looks again from there, so they're queued fresh; one already final
   * stays, and is never sent again.
   */
  readonly refreshSubscription: (input: {
    readonly targetId: AssistantAlertTargetId;
    readonly projectIds: ReadonlyArray<ProjectIdType> | null;
    readonly expiresAt: string;
    readonly signing?: {
      readonly secret: string;
      readonly previousSecret: string;
      readonly previousUntil: string;
    };
    readonly restartAt: number | null;
    readonly now: string;
  }) => Effect.Effect<void, AssistantAlertRepositoryError>;
  /** The old key's hour is over: the row stops naming it, and its entry can go. */
  readonly clearPreviousSigning: (
    targetId: AssistantAlertTargetId,
  ) => Effect.Effect<void, AssistantAlertRepositoryError>;
  /** Edit. `newCredentials` (a new address or Authorization) forgets the receiver's refusals. */
  readonly update: (input: {
    readonly targetId: AssistantAlertTargetId;
    readonly url: string;
    readonly names: ReadonlyArray<AssistantEventName>;
    readonly projectIds: ReadonlyArray<ProjectIdType> | null;
    readonly skipViewed: boolean;
    readonly finishedWhenAsked: boolean;
    /** The entry its Authorization value is in now; left out: as it is. */
    readonly authorizationSecret?: string | null;
    readonly newCredentials: boolean;
    readonly now: string;
  }) => Effect.Effect<void, AssistantAlertRepositoryError>;
  /**
   * On from `startSeq` (nothing it missed is sent), or off. Either way its
   * open deliveries are dropped, so turning it on again never replays.
   */
  readonly setState: (input: {
    readonly targetId: AssistantAlertTargetId;
    readonly state: "on" | "off" | "gone" | "deleting";
    readonly startSeq?: number;
    readonly now: string;
  }) => Effect.Effect<void, AssistantAlertRepositoryError>;
  /** Forgets the target and its deliveries. */
  readonly delete: (
    targetId: AssistantAlertTargetId,
  ) => Effect.Effect<void, AssistantAlertRepositoryError>;
  /**
   * Adds a pending delivery per event (an event already queued keeps its
   * row) and records that the target looked through `scannedSeq`.
   */
  readonly queue: (input: {
    readonly targetId: AssistantAlertTargetId;
    readonly events: ReadonlyArray<{ readonly seq: number; readonly eventId: string }>;
    readonly scannedSeq: number;
    readonly now: string;
  }) => Effect.Effect<void, AssistantAlertRepositoryError>;
  /** One delivery, if it's still pending: Edit, Remove or a refresh may have ended it. */
  readonly pending: (input: {
    readonly targetId: AssistantAlertTargetId;
    readonly seq: number;
  }) => Effect.Effect<Option.Option<AlertDeliveryRow>, AssistantAlertRepositoryError>;
  /** A target's pending deliveries due by `now`, oldest event first. */
  readonly due: (input: {
    readonly targetId: AssistantAlertTargetId;
    readonly now: string;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<AlertDeliveryRow>, AssistantAlertRepositoryError>;
  /** The soonest retry of a target that's on and not past its expiry at `now`. */
  readonly nextDueAt: (
    now: string,
  ) => Effect.Effect<Option.Option<string>, AssistantAlertRepositoryError>;
  /**
   * Written before the call: one more attempt, `in_flight`. If this process
   * dies before the answer, the delivery ends `failed`, never sent twice.
   */
  readonly beginAttempt: (input: {
    readonly targetId: AssistantAlertTargetId;
    readonly seq: number;
    readonly now: string;
  }) => Effect.Effect<void, AssistantAlertRepositoryError>;
  /** A delivery moves on, the target's note and watermark with it. */
  readonly settle: (input: {
    readonly targetId: AssistantAlertTargetId;
    readonly seq: number;
    readonly outcome: DeliveryOutcome;
    readonly note: TargetNote;
  }) => Effect.Effect<void, AssistantAlertRepositoryError>;
  /** Notes a send outside the deliveries (a test). */
  readonly note: (
    targetId: AssistantAlertTargetId,
    note: TargetNote,
  ) => Effect.Effect<void, AssistantAlertRepositoryError>;
  /**
   * Deliveries left `in_flight` (by a crash, or a write that failed after the
   * call) may have arrived, so they end `failed`, and their targets say so.
   * Every target's at start; one target's under its lock.
   */
  readonly failInFlight: (input: {
    readonly targetId?: AssistantAlertTargetId;
    readonly detail: string;
    readonly now: string;
  }) => Effect.Effect<void, AssistantAlertRepositoryError>;
  /**
   * Remembers that an agent was asked to alert about this turn; true when it
   * wasn't already (a repeat of the same turn adds nothing).
   */
  readonly addAsk: (input: {
    readonly threadId: ThreadId;
    readonly turnId: string;
    readonly now: string;
  }) => Effect.Effect<boolean, AssistantAlertRepositoryError>;
  /** Whether an agent was asked to alert about this turn. */
  readonly isAsked: (input: {
    readonly threadId: ThreadId;
    readonly turnId: string;
  }) => Effect.Effect<boolean, AssistantAlertRepositoryError>;
  /** Forgets final deliveries queued, and asks made, before `before`. */
  readonly prune: (before: string) => Effect.Effect<void, AssistantAlertRepositoryError>;
}

export class AssistantAlertRepository extends Context.Service<
  AssistantAlertRepository,
  AssistantAlertRepositoryShape
>()("threadlines/assistants/AssistantAlertRepository") {}

/**
 * Counts enabled alert targets and active subscriptions that accept
 * `thread.finished` alerts for `projectId` at `nowIso`. Shared by
 * `AssistantAlerts` (gating `alert_assistants` and recording asks) and
 * `ProviderCommandReactor` (detecting when a receiver becomes available).
 */
export const countFinishedAlertReceivers = <E>(input: {
  readonly rows: ReadonlyArray<AlertTargetRow>;
  readonly projectId: ProjectIdType;
  readonly nowIso: string;
  readonly resolveConnection: (
    row: AlertTargetRow,
  ) => Effect.Effect<
    "removed" | "unknown" | { readonly projectIds: ReadonlyArray<ProjectIdType> | null },
    E
  >;
}): Effect.Effect<number, E> =>
  Effect.gen(function* () {
    let receivers = 0;
    for (const row of input.rows) {
      if (row.state !== "on" || !row.names.includes("thread.finished")) continue;
      if (row.projectIds !== null && !row.projectIds.includes(input.projectId)) continue;
      if (row.kind === "subscription") {
        if (row.expiresAt !== null && row.expiresAt <= input.nowIso) continue;
        const connection = yield* input.resolveConnection(row);
        if (connection === "removed") continue;
        if (
          connection !== "unknown" &&
          connection.projectIds !== null &&
          !connection.projectIds.includes(input.projectId)
        ) {
          continue;
        }
      }
      receivers += 1;
    }
    return receivers;
  });

const fromDb = (row: typeof AlertTargetDbRow.Type): AlertTargetRow => ({
  ...row,
  skipViewed: row.skipViewed !== 0,
  finishedWhenAsked: row.finishedWhenAsked !== 0,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const wrap =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.mapError((cause) => new AssistantAlertRepositoryError({ operation, cause })),
      );

  const selectTarget = `
    SELECT
      t.target_id AS "targetId",
      t.kind AS "kind",
      t.connection_id AS "connectionId",
      t.subscription_id AS "subscriptionId",
      t.expires_at AS "expiresAt",
      t.signing_secret AS "signingSecret",
      t.previous_signing_secret AS "previousSigningSecret",
      t.previous_signing_until AS "previousSigningUntil",
      t.url AS "url",
      t.names_json AS "names",
      t.project_ids_json AS "projectIds",
      t.skip_viewed AS "skipViewed",
      t.finished_when_asked AS "finishedWhenAsked",
      t.authorization_secret AS "authorizationSecret",
      t.state AS "state",
      t.scanned_seq AS "scannedSeq",
      t.watermark AS "watermark",
      t.refused_streak AS "refusedStreak",
      t.refused_since AS "refusedSince",
      t.last_sent_at AS "lastSentAt",
      t.last_error AS "lastError",
      t.created_at AS "createdAt",
      (SELECT COUNT(*) FROM assistant_deliveries d
        WHERE d.target_id = t.target_id AND d.state = 'pending' AND d.attempts > 0) AS "retrying"
    FROM assistant_targets t
  `;

  const listRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: AlertTargetDbRow,
    execute: () => sql.unsafe(`${selectTarget} ORDER BY t.created_at, t.target_id`),
  });
  const findRow = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: AlertTargetDbRow,
    execute: (targetId) => sql.unsafe(`${selectTarget} WHERE t.target_id = ?`, [targetId]),
  });
  const findSubscriptionRow = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: AlertTargetDbRow,
    execute: (subscriptionId) =>
      sql.unsafe(`${selectTarget} WHERE t.subscription_id = ?`, [subscriptionId]),
  });

  const list: AssistantAlertRepositoryShape["list"] = listRows(undefined).pipe(
    Effect.map((rows) => rows.map(fromDb)),
    wrap("list"),
  );

  const get: AssistantAlertRepositoryShape["get"] = (targetId) =>
    findRow(targetId).pipe(Effect.map(Option.map(fromDb)), wrap("get"));

  const findSubscription: AssistantAlertRepositoryShape["findSubscription"] = (subscriptionId) =>
    findSubscriptionRow(subscriptionId).pipe(
      Effect.map(Option.map(fromDb)),
      wrap("findSubscription"),
    );

  const countOn: AssistantAlertRepositoryShape["countOn"] = sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM assistant_targets WHERE state = 'on'
  `.pipe(
    Effect.map((rows) => rows[0]?.count ?? 0),
    wrap("countOn"),
  );

  const projectIdsJson = (projectIds: ReadonlyArray<ProjectIdType> | null) =>
    projectIds === null ? null : JSON.stringify(projectIds);

  const insert: AssistantAlertRepositoryShape["insert"] = (input) =>
    sql`
      INSERT INTO assistant_targets (
        target_id, kind, connection_id, url, names_json, project_ids_json, skip_viewed,
        finished_when_asked, authorization_secret, state, scanned_seq, watermark, created_at,
        updated_at
      ) VALUES (
        ${input.targetId}, 'webhook', NULL, ${input.url}, ${JSON.stringify(input.names)},
        ${projectIdsJson(input.projectIds)}, ${input.skipViewed ? 1 : 0},
        ${input.finishedWhenAsked ? 1 : 0}, ${input.authorizationSecret}, 'on', ${input.startSeq},
        ${input.startSeq},
        ${input.now}, ${input.now}
      )
    `.pipe(Effect.asVoid, wrap("insert"));

  const insertSubscription: AssistantAlertRepositoryShape["insertSubscription"] = (input) =>
    sql`
      INSERT INTO assistant_targets (
        target_id, kind, connection_id, subscription_id, arguments_json, url, names_json,
        project_ids_json, skip_viewed, signing_secret, state, scanned_seq, watermark, expires_at,
        created_at, updated_at
      ) VALUES (
        ${input.targetId}, 'subscription', ${input.connectionId}, ${input.subscriptionId},
        ${input.argumentsJson}, ${input.url}, ${JSON.stringify([input.name])},
        ${projectIdsJson(input.projectIds)}, 0, ${input.signingSecret}, 'on', ${input.startSeq},
        ${input.startSeq}, ${input.expiresAt}, ${input.now}, ${input.now}
      )
    `.pipe(Effect.asVoid, wrap("insertSubscription"));

  const refreshSubscription: AssistantAlertRepositoryShape["refreshSubscription"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          if (input.restartAt !== null) {
            // Gone, not marked: looking again must be able to queue them fresh. A row
            // still in flight lost its answer and may have arrived, so it stays, final.
            yield* sql`
              DELETE FROM assistant_deliveries
              WHERE target_id = ${input.targetId} AND state = 'pending'
            `;
            yield* sql`
              UPDATE assistant_deliveries SET state = 'failed'
              WHERE target_id = ${input.targetId} AND state = 'in_flight'
            `;
          }
          yield* sql`
            UPDATE assistant_targets
            SET expires_at = ${input.expiresAt},
              project_ids_json = ${projectIdsJson(input.projectIds)},
              updated_at = ${input.now}
              ${
                input.signing !== undefined
                  ? sql`, signing_secret = ${input.signing.secret},
                      previous_signing_secret = ${input.signing.previousSecret},
                      previous_signing_until = ${input.signing.previousUntil}`
                  : sql``
              }
              ${
                input.restartAt !== null
                  ? sql`, scanned_seq = ${input.restartAt}, watermark = ${input.restartAt}`
                  : sql``
              }
            WHERE target_id = ${input.targetId}
          `;
        }),
      )
      .pipe(Effect.asVoid, wrap("refreshSubscription"));

  const clearPreviousSigning: AssistantAlertRepositoryShape["clearPreviousSigning"] = (targetId) =>
    sql`
      UPDATE assistant_targets
      SET previous_signing_secret = NULL, previous_signing_until = NULL
      WHERE target_id = ${targetId}
    `.pipe(Effect.asVoid, wrap("clearPreviousSigning"));

  const update: AssistantAlertRepositoryShape["update"] = (input) =>
    sql`
      UPDATE assistant_targets
      SET url = ${input.url}, names_json = ${JSON.stringify(input.names)},
        project_ids_json = ${projectIdsJson(input.projectIds)},
        skip_viewed = ${input.skipViewed ? 1 : 0},
        finished_when_asked = ${input.finishedWhenAsked ? 1 : 0}, updated_at = ${input.now}
        ${
          input.authorizationSecret !== undefined
            ? sql`, authorization_secret = ${input.authorizationSecret}`
            : sql``
        }
        ${input.newCredentials ? sql`, refused_streak = 0, refused_since = NULL` : sql``}
      WHERE target_id = ${input.targetId}
    `.pipe(Effect.asVoid, wrap("update"));

  /** Moves the watermark to just below the oldest open delivery, or to how far it looked (in the caller's transaction). */
  const moveWatermark = (targetId: AssistantAlertTargetId) => sql`
    UPDATE assistant_targets
    SET watermark = MAX(watermark, COALESCE(
      (SELECT MIN(seq) - 1 FROM assistant_deliveries
        WHERE target_id = ${targetId} AND state IN ('pending', 'in_flight')),
      scanned_seq
    ))
    WHERE target_id = ${targetId}
  `;

  const setState: AssistantAlertRepositoryShape["setState"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE assistant_deliveries SET state = 'dropped'
            WHERE target_id = ${input.targetId} AND state IN ('pending', 'in_flight')
          `;
          yield* sql`
            UPDATE assistant_targets
            SET state = ${input.state}, updated_at = ${input.now}
              ${
                input.startSeq !== undefined
                  ? sql`, scanned_seq = ${input.startSeq}, watermark = ${input.startSeq}`
                  : sql``
              }
            WHERE target_id = ${input.targetId}
          `;
          yield* moveWatermark(input.targetId);
        }),
      )
      .pipe(Effect.asVoid, wrap("setState"));

  const deleteTarget: AssistantAlertRepositoryShape["delete"] = (targetId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM assistant_deliveries WHERE target_id = ${targetId}`;
          yield* sql`DELETE FROM assistant_targets WHERE target_id = ${targetId}`;
        }),
      )
      .pipe(Effect.asVoid, wrap("delete"));

  const queue: AssistantAlertRepositoryShape["queue"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          for (const event of input.events) {
            yield* sql`
              INSERT INTO assistant_deliveries (
                target_id, seq, event_id, state, attempts, queued_at, next_attempt_at
              ) VALUES (
                ${input.targetId}, ${event.seq}, ${event.eventId}, 'pending', 0,
                ${input.now}, ${input.now}
              )
              ON CONFLICT (target_id, seq) DO NOTHING
            `;
          }
          yield* sql`
            UPDATE assistant_targets SET scanned_seq = MAX(scanned_seq, ${input.scannedSeq})
            WHERE target_id = ${input.targetId}
          `;
          yield* moveWatermark(input.targetId);
        }),
      )
      .pipe(Effect.asVoid, wrap("queue"));

  const dueRows = SqlSchema.findAll({
    Request: Schema.Struct({ targetId: Schema.String, now: Schema.String, limit: Schema.Number }),
    Result: DeliveryDbRow,
    execute: (request) => sql`
      SELECT target_id AS "targetId", seq, event_id AS "eventId", attempts,
        queued_at AS "queuedAt", next_attempt_at AS "nextAttemptAt"
      FROM assistant_deliveries
      WHERE target_id = ${request.targetId} AND state = 'pending'
        AND next_attempt_at <= ${request.now}
      ORDER BY seq
      LIMIT ${request.limit}
    `,
  });

  const due: AssistantAlertRepositoryShape["due"] = (input) => dueRows(input).pipe(wrap("due"));

  const pendingRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ targetId: Schema.String, seq: Schema.Number }),
    Result: DeliveryDbRow,
    execute: (request) => sql`
      SELECT target_id AS "targetId", seq, event_id AS "eventId", attempts,
        queued_at AS "queuedAt", next_attempt_at AS "nextAttemptAt"
      FROM assistant_deliveries
      WHERE target_id = ${request.targetId} AND seq = ${request.seq} AND state = 'pending'
    `,
  });

  const pending: AssistantAlertRepositoryShape["pending"] = (input) =>
    pendingRow(input).pipe(wrap("pending"));

  const nextDueAt: AssistantAlertRepositoryShape["nextDueAt"] = (now) =>
    sql<{
      readonly at: string | null;
    }>`
      SELECT MIN(d.next_attempt_at) AS at
      FROM assistant_deliveries d JOIN assistant_targets t ON t.target_id = d.target_id
      WHERE d.state = 'pending' AND t.state = 'on'
        AND (t.expires_at IS NULL OR t.expires_at > ${now})
    `.pipe(
      Effect.map((rows) => Option.fromNullishOr(rows[0]?.at)),
      wrap("nextDueAt"),
    );

  const beginAttempt: AssistantAlertRepositoryShape["beginAttempt"] = (input) =>
    sql`
      UPDATE assistant_deliveries
      SET state = 'in_flight', attempts = attempts + 1,
        first_attempt_at = COALESCE(first_attempt_at, ${input.now})
      WHERE target_id = ${input.targetId} AND seq = ${input.seq} AND state = 'pending'
    `.pipe(Effect.asVoid, wrap("beginAttempt"));

  /** The target's note (in the caller's transaction). */
  const writeNote = (targetId: AssistantAlertTargetId, note: TargetNote) => {
    switch (note.type) {
      case "none":
        return Effect.void;
      case "sent":
        return sql`
          UPDATE assistant_targets
          SET last_sent_at = ${note.at}, last_error = NULL, refused_streak = 0, refused_since = NULL
          WHERE target_id = ${targetId}
        `.pipe(Effect.asVoid);
      case "error":
        return note.refused
          ? sql`
              UPDATE assistant_targets
              SET last_error = ${note.detail}, refused_streak = refused_streak + 1,
                refused_since = CASE
                  WHEN refused_streak + 1 >= ${REFUSED_STREAK} THEN COALESCE(refused_since, ${note.at})
                  ELSE refused_since
                END
              WHERE target_id = ${targetId}
            `.pipe(Effect.asVoid)
          : sql`
              UPDATE assistant_targets SET last_error = ${note.detail}
              WHERE target_id = ${targetId}
            `.pipe(Effect.asVoid);
    }
  };

  const settle: AssistantAlertRepositoryShape["settle"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* input.outcome.state === "pending"
            ? sql`
                UPDATE assistant_deliveries
                SET state = 'pending', next_attempt_at = ${input.outcome.nextAttemptAt}
                WHERE target_id = ${input.targetId} AND seq = ${input.seq}
                  AND state IN ('pending', 'in_flight')
              `
            : sql`
                UPDATE assistant_deliveries SET state = ${input.outcome.state}
                WHERE target_id = ${input.targetId} AND seq = ${input.seq}
                  AND state IN ('pending', 'in_flight')
              `;
          yield* writeNote(input.targetId, input.note);
          yield* moveWatermark(input.targetId);
        }),
      )
      .pipe(Effect.asVoid, wrap("settle"));

  const note: AssistantAlertRepositoryShape["note"] = (targetId, value) =>
    writeNote(targetId, value).pipe(wrap("note"));

  const failInFlight: AssistantAlertRepositoryShape["failInFlight"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const only =
            input.targetId !== undefined ? sql`AND target_id = ${input.targetId}` : sql``;
          const targets = yield* sql<{ readonly targetId: AssistantAlertTargetId }>`
            SELECT DISTINCT target_id AS "targetId" FROM assistant_deliveries
            WHERE state = 'in_flight' ${only}
          `;
          if (targets.length === 0) return;
          yield* sql`UPDATE assistant_deliveries SET state = 'failed' WHERE state = 'in_flight' ${only}`;
          for (const { targetId } of targets) {
            yield* sql`
              UPDATE assistant_targets SET last_error = ${input.detail}, updated_at = ${input.now}
              WHERE target_id = ${targetId}
            `;
            yield* moveWatermark(targetId);
          }
        }),
      )
      .pipe(Effect.asVoid, wrap("failInFlight"));

  const addAsk: AssistantAlertRepositoryShape["addAsk"] = (input) =>
    sql<{ readonly turnId: string }>`
      INSERT INTO assistant_alert_asks (thread_id, turn_id, asked_at)
      VALUES (${input.threadId}, ${input.turnId}, ${input.now})
      ON CONFLICT (thread_id, turn_id) DO NOTHING
      RETURNING turn_id AS "turnId"
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      wrap("addAsk"),
    );

  const isAsked: AssistantAlertRepositoryShape["isAsked"] = (input) =>
    sql<{ readonly found: number }>`
      SELECT 1 AS "found" FROM assistant_alert_asks
      WHERE thread_id = ${input.threadId} AND turn_id = ${input.turnId}
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      wrap("isAsked"),
    );

  const prune: AssistantAlertRepositoryShape["prune"] = (before) =>
    Effect.gen(function* () {
      yield* sql`
        DELETE FROM assistant_deliveries
        WHERE state IN ('sent', 'dropped', 'failed') AND queued_at < ${before}
      `;
      yield* sql`DELETE FROM assistant_alert_asks WHERE asked_at < ${before}`;
    }).pipe(wrap("prune"));

  return AssistantAlertRepository.of({
    list,
    get,
    findSubscription,
    countOn,
    insert,
    insertSubscription,
    refreshSubscription,
    clearPreviousSigning,
    update,
    setState,
    delete: deleteTarget,
    queue,
    pending,
    due,
    nextDueAt,
    beginAttempt,
    settle,
    note,
    failInFlight,
    addAsk,
    isAsked,
    prune,
  });
});

export const AssistantAlertRepositoryLive = Layer.effect(AssistantAlertRepository, make);
