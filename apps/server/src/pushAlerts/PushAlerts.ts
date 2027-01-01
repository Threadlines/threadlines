// @effect-diagnostics nodeBuiltinImport:off
/**
 * Phone alerts: which paired phones want alerts
 * from this computer, what is worth one, and getting it there.
 *
 * Alerts are found by reading the orchestration event log from a saved
 * position (pushAlertRules decides what each event means), so a restart
 * neither loses one nor sends one twice. An alert is checked again right
 * before it goes out, against the thread as it is then: an answered approval,
 * a turn that led to more work, or a thread someone is looking at sends
 * nothing. Each phone's alert is sealed for that phone (RFC 8291) and handed
 * to the relay, which holds the phone's address and decides whether that
 * phone still wants it.
 */
import { createHash } from "node:crypto";

import {
  type AuthSessionId,
  type ProjectId,
  PushAlertsError,
  type PushAlertKind,
  type PushRegisterInput,
  type PushSendTestResult,
  RELAY_PUSH_MAX_TTL_SECONDS,
  type RelayDeviceAlertResult,
  type ScheduledTasksSnapshot,
  type StorageLowSpace,
  type ThreadId,
} from "@threadlines/contracts";
import { describeLowSpace } from "@threadlines/shared/storageText";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { RelayHost } from "../relay/RelayHost.ts";
import { ScheduledTasks } from "../scheduled/ScheduledTasks.ts";
import { type AlertVerdict, makeAlertChecks, READ_RETRY_MS } from "./alertChecks.ts";
import {
  type PushAlertRow,
  PushAlertRepository,
  PushAlertRepositoryLive,
  type PushRegistrationRow,
} from "./PushAlertRepository.ts";
import {
  ALERT_EVENT_MAX_AGE_MS,
  ALERT_LIFETIME_MS,
  alertPayload,
  type PushAlertAction,
  pushAlertActionsForEvent,
  MAX_DELIVERY_ATTEMPTS,
  noticePayload,
  retryDelayMs,
  scheduleRequestAlertId,
  testAlertPayload,
} from "./pushAlertRules.ts";
import { makePushPresence } from "./pushPresence.ts";
import { encryptWebPushPayload } from "./webPushEncryption.ts";

/** Something that failed outside any thread. */
export interface PushNotice {
  /** The same on every computer that sends it, so a phone shows it once. */
  readonly alertId: string;
  /** Its phone alerts switch counts here too. */
  readonly projectId: ProjectId;
  readonly title: string;
  readonly body: string;
  /** Where a tap leads on a phone whose app has the CI page; others open the app. */
  readonly ciPath: string;
  /** When it is no longer worth a buzz. */
  readonly expiresAtMs: number;
}

/**
 * What became of a notice on one phone. `dropped`: on purpose, or trying again
 * won't help. `retry`: it may still go out.
 */
export interface PushNoticeResult {
  readonly registrationId: string;
  readonly outcome: "delivered" | "dropped" | "retry";
}

export interface PushAlertsShape {
  /** Keeps the calling phone's sealing keys (`push.register`). */
  readonly register: (
    sessionId: AuthSessionId,
    input: PushRegisterInput,
  ) => Effect.Effect<void, PushAlertsError>;
  /** Forgets them (`push.unregister`). */
  readonly unregister: (sessionId: AuthSessionId) => Effect.Effect<void, PushAlertsError>;
  /** Sends the calling phone a test alert now (`push.sendTest`). */
  readonly sendTest: (
    sessionId: AuthSessionId,
  ) => Effect.Effect<PushSendTestResult, PushAlertsError>;
  /** Whether a paired phone wants alerts from this computer. */
  readonly hasPhone: Effect.Effect<boolean>;
  /**
   * Sends a "failed" alert that is about no thread, by the rules of thread
   * alerts, to every phone not in `settled`. The caller keeps what came back
   * and calls again for the phones to retry; an error means nothing was sent.
   */
  readonly sendNotice: (
    notice: PushNotice,
    settled: ReadonlySet<string>,
  ) => Effect.Effect<ReadonlyArray<PushNoticeResult>, PushAlertsError>;
  /**
   * Tells the phones not in `told` that drives ran low. Returns the ones that
   * need not be asked again. A phone that is quiet now, or that could not be
   * reached, is not among them.
   */
  readonly sendLowSpace: (
    warnings: ReadonlyArray<StorageLowSpace>,
    told: ReadonlySet<string>,
  ) => Effect.Effect<ReadonlyArray<string>>;
  /** This connection shows `threadId` now, or no thread (`presence.setViewing`). */
  readonly setViewing: (
    viewerId: string,
    threadId: ThreadId | null,
    isComputer: boolean,
  ) => Effect.Effect<void>;
  /** A computer's window was used `idleMs` ago (`presence.noteActive`). */
  readonly noteComputerActive: (idleMs: number) => Effect.Effect<void>;
  /** The connection closed. */
  readonly releaseViewer: (viewerId: string) => Effect.Effect<void>;
  /** Whether someone is looking at `threadId` now, by the same leases (alerts to a web address skip it). */
  readonly isViewed: (threadId: ThreadId) => Effect.Effect<boolean>;
  /** Looks for alerts and sends them until the scope closes. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class PushAlerts extends Context.Service<PushAlerts, PushAlertsShape>()(
  "threadlines/pushAlerts/PushAlerts",
) {}

/** Events read per pass through the log. */
const EVENT_BATCH = 500;
/** Alerts handled per pass. */
const ALERT_BATCH = 20;
/** Finished alerts are forgotten after this. */
const KEEP_FINISHED_ALERTS_MS = 2 * 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 6 * 60 * 60_000;
const IDLE_WAKE_MS = 30_000;
/**
 * How often an alert held back for someone at a computer is looked at again.
 * Each look reads everything afresh, so a phone's switch, a project's mute or
 * someone stepping away all count within this long, with no one having to wake it.
 */
const QUIET_RECHECK_MS = 30_000;
const DROP: AlertVerdict = { type: "drop" };

const iso = (ms: number) => new Date(ms).toISOString();
const fromBase64Url = (text: string) => Buffer.from(text, "base64url");

/** Names an alert to the relay without saying what it is about, so a retry is never sent twice. */
const alertKey = (alertId: string) =>
  createHash("sha256").update(alertId).digest("base64url").slice(0, 32);

/** Alerts for one thread replace each other while undelivered (RFC 8030 Topic). */
const alertTopic = (threadId: string) =>
  createHash("sha256").update(threadId).digest("base64url").slice(0, 22);

/** The phone's app origin, when it is one alerts may open: https, or http on this machine. */
function checkedAppOrigin(text: string): string | null {
  try {
    const url = new URL(text);
    if (url.protocol === "https:") return url.origin;
    if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      return url.origin;
    }
    return null;
  } catch {
    return null;
  }
}

const make = Effect.gen(function* () {
  const repo = yield* PushAlertRepository;
  const relayHost = yield* RelayHost;
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const environment = yield* ServerEnvironment;
  const scheduledTasks = yield* Effect.serviceOption(ScheduledTasks);
  const checks = yield* makeAlertChecks;
  const presence = makePushPresence();
  const senderBell = yield* Queue.sliding<void>(1);
  const discoveryBell = yield* Queue.sliding<void>(1);
  /** Agents' scheduled-task changes waiting for the user, from the latest snapshot. */
  let waitingScheduleRequests = new Set<string>();
  /** Until the scheduler's first snapshot, a schedule alert can't be judged: it waits. */
  let scheduleSnapshotSeen = false;

  const failWith = (code: PushAlertsError["code"], detail: string) =>
    Effect.fail(new PushAlertsError({ code, detail }));

  const callingDevice = (sessionId: AuthSessionId) =>
    relayHost
      .activeClientDeviceForSession(sessionId)
      .pipe(
        Effect.flatMap((deviceId) =>
          deviceId === null
            ? failWith(
                "not-a-paired-phone",
                "Only a device paired with Connect a device gets alerts.",
              )
            : Effect.succeed(deviceId),
        ),
      );

  const storageFailed = () =>
    new PushAlertsError({ code: "invalid", detail: "This computer couldn't save that." });

  // ----- registrations ---------------------------------------------------------

  const register: PushAlertsShape["register"] = (sessionId, input) =>
    Effect.gen(function* () {
      const deviceId = yield* callingDevice(sessionId);
      const p256dh = fromBase64Url(input.p256dh);
      const auth = fromBase64Url(input.auth);
      const appOrigin = checkedAppOrigin(input.appOrigin);
      if (p256dh.length !== 65 || p256dh[0] !== 0x04 || auth.length !== 16 || !appOrigin) {
        return yield* failWith("invalid", "That push subscription isn't one alerts can use.");
      }
      yield* repo
        .saveRegistration({
          deviceId,
          registrationId: input.registrationId,
          p256dh: input.p256dh,
          auth: input.auth,
          keyId: input.keyId,
          appOrigin,
          quietAtComputer: input.quietAtComputer,
          opensCi: input.opensCi === true,
          now: iso(yield* Clock.currentTimeMillis),
        })
        .pipe(Effect.mapError(storageFailed));
    });

  const unregister: PushAlertsShape["unregister"] = (sessionId) =>
    Effect.gen(function* () {
      const deviceId = yield* callingDevice(sessionId);
      yield* repo.deleteRegistration(deviceId).pipe(Effect.mapError(storageFailed));
    });

  /**
   * Registrations of phones that still have access; the others are forgotten on
   * the way. Rows are ordered newest-first, so if an older database still holds
   * two paired devices for the same push subscription, only the newest stays.
   */
  const activeRegistrations = Effect.gen(function* () {
    const rows = yield* repo.listRegistrations;
    const active: PushRegistrationRow[] = [];
    const seenRegistrationIds = new Set<string>();
    const seenKeyPairs = new Set<string>();
    for (const row of rows) {
      const keyPair = `${row.p256dh}\n${row.auth}`;
      const isActive = yield* relayHost.isActiveClientDevice(row.deviceId);
      if (!isActive || seenRegistrationIds.has(row.registrationId) || seenKeyPairs.has(keyPair)) {
        yield* repo.deleteRegistration(row.deviceId, row.registrationId);
        continue;
      }
      seenRegistrationIds.add(row.registrationId);
      seenKeyPairs.add(keyPair);
      active.push(row);
    }
    return active;
  });

  const computerLabel = environment.getDescriptor.pipe(
    Effect.map((descriptor) => descriptor.label),
  );

  /** Seals `text` for one phone and asks the relay to send it. */
  const sealAndSend = (
    registration: PushRegistrationRow,
    text: string,
    message: {
      readonly kind: PushAlertKind | "test";
      readonly ttlSeconds: number;
      readonly urgency: "normal" | "high";
      readonly topic?: string;
      readonly alertKey?: string;
    },
  ) =>
    Effect.gen(function* () {
      const sealed = encryptWebPushPayload(
        { p256dh: fromBase64Url(registration.p256dh), auth: fromBase64Url(registration.auth) },
        new TextEncoder().encode(text),
      );
      const result = yield* relayHost.sendDeviceAlert(registration.deviceId, {
        registrationId: registration.registrationId,
        kind: message.kind,
        payload: Buffer.from(sealed).toString("base64url"),
        ttlSeconds: message.ttlSeconds,
        urgency: message.urgency,
        ...(message.topic !== undefined ? { topic: message.topic } : {}),
        ...(message.alertKey !== undefined ? { alertKey: message.alertKey } : {}),
      });
      if (result.outcome === "gone" || result.outcome === "stale") {
        yield* repo
          .deleteRegistration(registration.deviceId, registration.registrationId)
          .pipe(Effect.ignore);
      }
      return result;
    });

  const sendTest: PushAlertsShape["sendTest"] = (sessionId) =>
    Effect.gen(function* () {
      const deviceId = yield* callingDevice(sessionId);
      const registration = yield* repo
        .getRegistration(deviceId)
        .pipe(Effect.mapError(storageFailed));
      if (Option.isNone(registration)) {
        return yield* failWith("not-registered", "Turn alerts on first.");
      }
      // General, where an older phone app keeps alerts; a newer one follows
      // the place to Alerts. The number makes each tap a new arrival
      // (apps/web/src/placeArrival.ts).
      const sentAt = yield* Clock.currentTimeMillis;
      const text = testAlertPayload({
        computerLabel: yield* computerLabel,
        navigate: `${registration.value.appOrigin}/settings/general#place=general.alerts&n=${sentAt}`,
      });
      const result = yield* sealAndSend(registration.value, text, {
        kind: "test",
        ttlSeconds: 60,
        urgency: "normal",
      }).pipe(
        Effect.mapError(
          (error) =>
            new PushAlertsError({
              code: "relay-unavailable",
              detail: error.detail || "Couldn't reach the relay.",
            }),
        ),
      );
      return { outcome: result.outcome };
    });

  const hasPhone: PushAlertsShape["hasPhone"] = activeRegistrations.pipe(
    Effect.map((registrations) => registrations.length > 0),
    Effect.orElseSucceed(() => false),
  );

  const sendNotice: PushAlertsShape["sendNotice"] = (notice, settled) =>
    Effect.gen(function* () {
      const registrations = (yield* activeRegistrations).filter(
        (registration) => !settled.has(registration.registrationId),
      );
      const muted =
        registrations.length > 0 && (yield* snapshots.isProjectPhoneAlertsMuted(notice.projectId));
      const key = alertKey(notice.alertId);
      const results: PushNoticeResult[] = [];
      for (const registration of registrations) {
        const now = yield* Clock.currentTimeMillis;
        const quiet = registration.quietAtComputer && presence.computerInUse(now);
        const ttlSeconds = Math.min(3600, Math.floor((notice.expiresAtMs - now) / 1000));
        if (muted || quiet || ttlSeconds <= 0) {
          results.push({ registrationId: registration.registrationId, outcome: "dropped" });
          continue;
        }
        const text = noticePayload({
          title: notice.title,
          body: notice.body,
          navigate: `${registration.appOrigin}${registration.opensCi ? notice.ciPath : "/"}`,
          alertId: key,
        });
        const { outcome } = yield* sealAndSend(registration, text, {
          kind: "failed",
          ttlSeconds,
          urgency: "normal",
          topic: alertTopic(notice.alertId),
          alertKey: key,
        }).pipe(Effect.orElseSucceed(() => ({ outcome: "retry" as const })));
        results.push({
          registrationId: registration.registrationId,
          outcome: outcome === "sent" ? "delivered" : outcome === "retry" ? "retry" : "dropped",
        });
      }
      return results;
    }).pipe(
      Effect.mapError(
        () => new PushAlertsError({ code: "invalid", detail: "Couldn't read who to alert." }),
      ),
    );

  const sendLowSpace: PushAlertsShape["sendLowSpace"] = (warnings, told) =>
    Effect.gen(function* () {
      const environmentId = yield* environment.getEnvironmentId;
      const label = yield* computerLabel;
      const key = alertKey(`low-space:${warnings.map(({ id }) => id).join()}`);
      const done: string[] = [];
      for (const registration of yield* activeRegistrations) {
        // A new subscription of a phone that was told, or the same one paired again.
        if (told.has(registration.deviceId) || told.has(registration.registrationId)) continue;
        const now = yield* Clock.currentTimeMillis;
        if (registration.quietAtComputer && presence.computerInUse(now)) continue;
        const text = noticePayload({
          ...describeLowSpace(label, warnings),
          navigate: `${registration.appOrigin}/fleet/${environmentId}/storage`,
          alertId: key,
        });
        const { outcome } = yield* sealAndSend(registration, text, {
          kind: "needs_you",
          ttlSeconds: RELAY_PUSH_MAX_TTL_SECONDS,
          urgency: "normal",
          topic: alertTopic(`low-space:${environmentId}`),
          alertKey: key,
        }).pipe(Effect.orElseSucceed(() => ({ outcome: "retry" as const })));
        // A phone with a newer subscription registers again, and is told then.
        if (outcome === "sent" || outcome === "muted" || outcome === "rejected") {
          done.push(registration.deviceId, registration.registrationId);
        }
      }
      return done;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("push alerts: telling phones about low space failed", { cause }).pipe(
          Effect.as<ReadonlyArray<string>>([]),
        ),
      ),
    );

  // ----- finding alerts ----------------------------------------------------------

  const releasedFinishedThreadIdForEvent = (event: {
    readonly type: string;
    readonly payload: unknown;
  }): ThreadId | null => {
    if (
      event.type === "thread.verification-skipped" ||
      event.type === "thread.verification-cancelled"
    ) {
      return (event.payload as { readonly threadId: ThreadId }).threadId;
    }
    if (event.type === "thread.verification-finished") {
      const payload = event.payload as {
        readonly threadId: ThreadId;
        readonly status: string;
      };
      return payload.status === "passed" ? payload.threadId : null;
    }
    return null;
  };

  /** One pass through the event log; true when more is waiting. */
  const discoverOnce = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const cursor = yield* repo.getCursor;
    if (Option.isNone(cursor)) {
      // First run: history never alerts.
      yield* repo.applyActions({ actions: [], cursor: yield* repo.latestEventSequence, now });
      return false;
    }
    const events = yield* engine
      .readEvents(cursor.value)
      .pipe(Stream.take(EVENT_BATCH), Stream.runCollect);
    const last = events.at(-1);
    if (!last) return false;
    const anyPhone = (yield* repo.listRegistrations).length > 0;
    const actions: PushAlertAction[] = [];
    const releasedFinishedThreads = new Set<ThreadId>();
    for (const event of events) {
      const releasedThreadId = releasedFinishedThreadIdForEvent(event);
      if (releasedThreadId !== null) {
        releasedFinishedThreads.add(releasedThreadId);
      }
      const fresh = now - Date.parse(event.occurredAt) <= ALERT_EVENT_MAX_AGE_MS;
      // A turn's alert says "finished" until it goes out, when a plan it left
      // makes it "needs you". A plan on screen is still waiting, so seeing the
      // turn doesn't end that alert.
      const planWaiting =
        event.type === "thread.seen-set" &&
        anyPhone &&
        (yield* checks.hasPlanToReview(event.payload.threadId));
      for (const action of pushAlertActionsForEvent(event)) {
        if (planWaiting && action.type === "cancel-thread") {
          actions.push({
            ...action,
            kinds: action.kinds.filter((kind) => kind !== "finished"),
          });
          continue;
        }
        // Cancels always apply; a new alert only for a recent event, with a phone to tell.
        if (action.type !== "add" || (fresh && anyPhone)) actions.push(action);
      }
    }
    yield* repo.applyActions({ actions, cursor: last.sequence, now });
    for (const threadId of releasedFinishedThreads) {
      yield* repo.releaseFinishedAlerts(threadId, iso(now));
    }
    if (actions.some((action) => action.type === "add") || releasedFinishedThreads.size > 0) {
      yield* Queue.offer(senderBell, undefined);
    }
    return events.length === EVENT_BATCH;
  });

  const onScheduleSnapshot = (snapshot: ScheduledTasksSnapshot) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const current = new Set(snapshot.requests.map((request) => request.requestId));
      const anyPhone = (yield* repo.listRegistrations).length > 0;
      const actions: PushAlertAction[] = [];
      for (const request of snapshot.requests) {
        if (waitingScheduleRequests.has(request.requestId) || !anyPhone) continue;
        if (now - Date.parse(request.createdAt) > ALERT_EVENT_MAX_AGE_MS) continue;
        actions.push({
          type: "add",
          intent: {
            alertId: scheduleRequestAlertId(request.requestId),
            threadId: request.threadId,
            kind: "needs_you",
            reason: "schedule",
            subjectId: request.requestId,
            detail: null,
            holdMs: 0,
            occurredAt: request.createdAt,
          },
        });
      }
      for (const requestId of waitingScheduleRequests) {
        if (!current.has(requestId)) {
          actions.push({ type: "cancel", alertId: scheduleRequestAlertId(requestId) });
        }
      }
      // Remembered only once saved: a failed save is tried again with the next snapshot.
      if (actions.length > 0) yield* repo.applyActions({ actions, now });
      waitingScheduleRequests = current;
      scheduleSnapshotSeen = true;
      if (actions.length > 0) yield* Queue.offer(senderBell, undefined);
    });

  // ----- sending them ----------------------------------------------------------

  /**
   * Whether the alert still holds, as the thread is now (alertChecks), in a
   * project that sends phone alerts. Someone looking at the thread ends it,
   * except one asking for the user with only a computer looking: that may
   * still need saying once they step away, which handleAlert decides per phone.
   */
  const evaluate = (alert: PushAlertRow, now: number): Effect.Effect<AlertVerdict> =>
    Effect.gen(function* () {
      const viewer = presence.viewerOf(alert.threadId, now);
      if (viewer === "other") return DROP;
      const verdict = yield* checks.judge(alert, now, {
        available: Option.isSome(scheduledTasks),
        seen: scheduleSnapshotSeen,
        waiting: waitingScheduleRequests,
      });
      if (verdict.type !== "send") return verdict;
      if (viewer === "computer" && verdict.kind !== "needs_you") return DROP;
      // A read can reach the projection before its cancellation reaches the alert queue.
      const prior = verdict.thread.scheduledAttention;
      const priorAt =
        verdict.kind === "finished" ? prior?.previousCompletedAt : prior?.previousFailedAt;
      if (
        verdict.kind !== "needs_you" &&
        prior?.previousTurnId === alert.subjectId &&
        verdict.thread.lastSeenAt != null &&
        Date.parse(verdict.thread.lastSeenAt) >= Date.parse(priorAt ?? alert.occurredAt)
      ) {
        return DROP;
      }
      return (yield* snapshots.isProjectPhoneAlertsMuted(verdict.thread.projectId))
        ? DROP
        : verdict;
    }).pipe(
      // A project that can't be read says nothing about a mute: look again soon.
      Effect.catch(() =>
        Effect.succeed<AlertVerdict>({ type: "defer", untilMs: now + READ_RETRY_MS }),
      ),
    );

  const handleAlert = (
    alert: PushAlertRow,
    registrations: ReadonlyArray<PushRegistrationRow>,
    label: string,
    now: number,
  ) =>
    Effect.gen(function* () {
      if (registrations.length === 0) return yield* repo.finishAlert(alert.alertId, "dropped");
      // Read in a batch: the alert may have been cancelled since (an answer, a visit).
      if (!(yield* repo.isPending(alert.alertId))) return;
      const verdict = yield* evaluate(alert, now);
      if (verdict.type === "drop") return yield* repo.finishAlert(alert.alertId, "dropped");
      if (verdict.type === "defer")
        return yield* repo.deferAlert(
          alert.alertId,
          iso(verdict.untilMs),
          verdict.extendExpiryMs !== undefined ? iso(verdict.extendExpiryMs) : undefined,
        );
      if (verdict.kind !== alert.kind || verdict.reason !== alert.reason) {
        yield* repo.retypeAlert(alert.alertId, verdict.kind, verdict.reason);
      }
      const environmentId = yield* environment.getEnvironmentId;
      const expiresAt = Date.parse(alert.expiresAt);
      const deliveries = yield* repo.ensureDeliveries({
        alertId: alert.alertId,
        registrations,
        now: iso(now),
      });
      let nextTry: number | null = null;
      let held = false;
      const computerInUse = presence.computerInUse(now);
      const sentRegistrations = new Set(
        deliveries.filter((row) => row.state === "sent").map((row) => row.registrationId),
      );
      for (const delivery of deliveries) {
        if (delivery.state !== "pending") continue;
        const settle = (state: "sent" | "dropped", attempts = delivery.attempts + 1) =>
          repo.updateDelivery({
            alertId: alert.alertId,
            deviceId: delivery.deviceId,
            state,
            attempts,
            nextAttemptAt: iso(now),
          });
        if (sentRegistrations.has(delivery.registrationId)) {
          yield* settle("dropped", delivery.attempts);
          continue;
        }
        const dueAt = Date.parse(delivery.nextAttemptAt);
        if (dueAt > now) {
          nextTry = Math.min(nextTry ?? dueAt, dueAt);
          continue;
        }
        const registration = registrations.find((row) => row.deviceId === delivery.deviceId);
        if (!registration || registration.registrationId !== delivery.registrationId) {
          yield* settle("dropped", delivery.attempts);
          continue;
        }
        // Checked again right before each send: cancelled, or opened, meanwhile.
        if (!(yield* repo.isPending(alert.alertId))) return;
        const viewer = presence.viewerOf(alert.threadId, now);
        if (viewer === "other") return yield* repo.finishAlert(alert.alertId, "dropped");
        if (registration.quietAtComputer && computerInUse) {
          // What still needs the user waits for them to step away. What only
          // says something happened was there on the screen in front of them.
          if (verdict.kind === "needs_you") {
            held = true;
            nextTry = Math.min(nextTry ?? now + QUIET_RECHECK_MS, now + QUIET_RECHECK_MS);
          } else {
            yield* settle("dropped", delivery.attempts);
          }
          continue;
        }
        if (viewer === "computer") {
          yield* settle("dropped", delivery.attempts);
          continue;
        }
        const key = alertKey(alert.alertId);
        const text = alertPayload({
          threadTitle: verdict.thread.title,
          reason: verdict.reason,
          detail: alert.detail,
          computerLabel: label,
          navigate: `${registration.appOrigin}/${environmentId}/${alert.threadId}`,
          alertId: key,
        });
        const outcome: RelayDeviceAlertResult = yield* sealAndSend(registration, text, {
          kind: verdict.kind,
          ttlSeconds: Math.max(0, Math.min(3600, Math.floor((expiresAt - now) / 1000))),
          urgency: verdict.kind === "needs_you" ? "high" : "normal",
          topic: alertTopic(alert.threadId),
          alertKey: key,
        }).pipe(Effect.orElseSucceed(() => ({ outcome: "retry" as const })));
        if (outcome.outcome === "retry") {
          const attempts = delivery.attempts + 1;
          const retryAt = now + retryDelayMs(attempts, outcome.retryAfterSeconds);
          if (attempts >= MAX_DELIVERY_ATTEMPTS || retryAt >= expiresAt) {
            yield* settle("dropped", attempts);
          } else {
            yield* repo.updateDelivery({
              alertId: alert.alertId,
              deviceId: delivery.deviceId,
              state: "pending",
              attempts,
              nextAttemptAt: iso(retryAt),
            });
            nextTry = Math.min(nextTry ?? retryAt, retryAt);
          }
          continue;
        }
        if (outcome.outcome === "sent") {
          sentRegistrations.add(delivery.registrationId);
        }
        yield* settle(outcome.outcome === "sent" ? "sent" : "dropped");
      }
      if (nextTry !== null) {
        // However long they stay, it still has its full life once they leave.
        const stillWaiting = held ? iso(now + ALERT_LIFETIME_MS.needs_you) : undefined;
        yield* repo.deferAlert(alert.alertId, iso(nextTry), stillWaiting);
      } else {
        yield* repo.finishAlert(alert.alertId, "delivered");
        // It told the phone the thread is done: another "finished" still
        // waiting (a turn's, held while a side answer ran) has nothing to add.
        if (verdict.kind === "finished" && sentRegistrations.size > 0) {
          yield* repo.applyActions({
            actions: [{ type: "cancel-thread", threadId: alert.threadId, kinds: ["finished"] }],
            now,
          });
        }
      }
    });

  /** One pass over the alerts that are due; true when more are waiting. */
  const sendDue = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const alerts = yield* repo.dueAlerts(now, ALERT_BATCH);
    if (alerts.length === 0) return false;
    const registrations = yield* activeRegistrations;
    const label = yield* computerLabel;
    for (const alert of alerts) {
      yield* handleAlert(alert, registrations, label, now);
    }
    return alerts.length === ALERT_BATCH;
  });

  const logged =
    (what: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning(`push alerts: ${what} failed`, { cause: Cause.pretty(cause) }).pipe(
                Effect.as(false),
              ),
        ),
      );

  const waitFor = (bell: Queue.Queue<void>, ms: number) =>
    Queue.take(bell).pipe(Effect.timeoutOption(Duration.millis(ms)), Effect.asVoid);

  const discoveryLoop = Effect.gen(function* () {
    let lastPrune = 0;
    for (;;) {
      const more = yield* discoverOnce.pipe(logged("reading the event log"));
      if (more) continue;
      const now = yield* Clock.currentTimeMillis;
      if (now - lastPrune >= PRUNE_EVERY_MS) {
        lastPrune = now;
        yield* repo.prune(iso(now - KEEP_FINISHED_ALERTS_MS)).pipe(logged("pruning"));
      }
      yield* waitFor(discoveryBell, IDLE_WAKE_MS);
    }
  });

  const senderLoop = Effect.gen(function* () {
    for (;;) {
      const more = yield* sendDue.pipe(logged("sending"));
      if (more) continue;
      const now = yield* Clock.currentTimeMillis;
      const next = yield* repo.nextWakeAt.pipe(Effect.orElseSucceed(() => Option.none<string>()));
      const waitMs = Option.match(next, {
        onNone: () => IDLE_WAKE_MS,
        onSome: (at) => Math.max(250, Math.min(IDLE_WAKE_MS, Date.parse(at) - now)),
      });
      yield* waitFor(senderBell, waitMs);
    }
  });

  const start: PushAlertsShape["start"] = () =>
    Effect.gen(function* () {
      // Woken only by events that can start or end an alert: a streaming
      // reply sends many a second, and each wake reads the log and saves the
      // cursor. The idle wake moves the cursor past the rest.
      yield* Effect.forkScoped(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          pushAlertActionsForEvent(event).length > 0 ||
          releasedFinishedThreadIdForEvent(event) !== null
            ? Queue.offer(discoveryBell, undefined)
            : Effect.void,
        ),
      );
      if (Option.isSome(scheduledTasks)) {
        yield* Effect.forkScoped(
          Stream.runForEach(scheduledTasks.value.changes, onScheduleSnapshot).pipe(
            logged("watching scheduled tasks"),
            Effect.repeat(Schedule.spaced(Duration.seconds(30))),
          ),
        );
      }
      yield* Effect.forkScoped(discoveryLoop);
      yield* Effect.forkScoped(senderLoop);
    });

  return PushAlerts.of({
    register,
    unregister,
    sendTest,
    hasPhone,
    sendNotice,
    sendLowSpace,
    setViewing: (viewerId, threadId, isComputer) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => presence.set(viewerId, threadId, now, isComputer)),
      ),
    noteComputerActive: (idleMs) =>
      Clock.currentTimeMillis.pipe(Effect.map((now) => presence.noteComputerActive(idleMs, now))),
    releaseViewer: (viewerId) => Effect.sync(() => presence.release(viewerId)),
    isViewed: (threadId) =>
      Clock.currentTimeMillis.pipe(Effect.map((now) => presence.isViewed(threadId, now))),
    start,
  });
});

export const PushAlertsLive = Layer.effect(PushAlerts, make).pipe(
  Layer.provide(PushAlertRepositoryLive),
);
