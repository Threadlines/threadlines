// @effect-diagnostics nodeBuiltinImport:off
import { createDecipheriv, createECDH, createHmac } from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationEvent,
  type OrchestrationThread,
  ProjectId,
  type RelayDeviceAlertInput,
  type RelayDeviceAlertOutcome,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { LinkRequestRepository, type LinkRequestRow } from "../links/LinkRequestRepository.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { RelayHost } from "../relay/RelayHost.ts";
import { PushAlerts, PushAlertsLive, type PushNoticeResult } from "./PushAlerts.ts";
import { FINISHED_HOLD_MS } from "./pushAlertRules.ts";
import { makePushPresence } from "./pushPresence.ts";

const THREAD = ThreadId.make("thread-1");
const PHONE_SESSION = AuthSessionId.make("session-phone");
const PHONE_SESSION_2 = AuthSessionId.make("session-phone-2");
const PHONE = "device-phone";
const PHONE_2 = "device-phone-2";

/** The phone's side of RFC 8291: what an alert says once it arrives. */
function openAlert(body: string, receiverPrivateKey: Buffer, auth: Buffer) {
  const hmac = (key: Uint8Array, data: Uint8Array) =>
    createHmac("sha256", key).update(data).digest();
  const bytes = Buffer.from(body, "base64url");
  const salt = bytes.subarray(0, 16);
  const senderKey = bytes.subarray(21, 21 + bytes.readUInt8(20));
  const sealed = bytes.subarray(21 + bytes.readUInt8(20));
  const receiver = createECDH("prime256v1");
  receiver.setPrivateKey(receiverPrivateKey);
  const info = Buffer.concat([
    Buffer.from("WebPush: info\0", "latin1"),
    receiver.getPublicKey(),
    senderKey,
    Buffer.of(1),
  ]);
  const prk = hmac(salt, hmac(hmac(auth, receiver.computeSecret(senderKey)), info));
  const key = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01", "latin1")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01", "latin1")).subarray(0, 12);
  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const padded = Buffer.concat([
    decipher.update(sealed.subarray(0, sealed.length - 16)),
    decipher.final(),
  ]);
  return JSON.parse(padded.subarray(0, padded.lastIndexOf(0x02)).toString("utf8")) as {
    readonly notification: {
      readonly title: string;
      readonly body: string;
      readonly navigate: string;
      readonly alertId?: string | undefined;
      readonly once?: boolean | undefined;
    };
  };
}

function makeThread(overrides: Partial<OrchestrationThread> = {}): OrchestrationThread {
  return {
    id: THREAD,
    title: "Fix the build",
    activities: [],
    proposedPlans: [],
    latestTurn: null,
    session: null,
    queuedFollowUps: [],
    sideTurn: null,
    childRequests: {
      open: [],
      deliveryEpoch: 0,
      startsSinceUser: 0,
      sendsSinceUser: 0,
      pendingNotes: [],
    },
    ...overrides,
  } as unknown as OrchestrationThread;
}

/**
 * A computer with one paired phone: the event log, the thread as the
 * projections read it, and the relay are fakes the test drives.
 */
const makeHarness = Effect.gen(function* () {
  const events: OrchestrationEvent[] = [];
  const published = yield* PubSub.unbounded<OrchestrationEvent>();
  const sent: RelayDeviceAlertInput[] = [];
  const sentDevices: string[] = [];
  const state = {
    thread: makeThread(),
    phoneActive: true,
    failReads: 0,
    projectMuted: false,
    outcome: "sent" as RelayDeviceAlertOutcome,
    linkRows: [] as Array<Partial<LinkRequestRow>>,
  };
  const receiver = createECDH("prime256v1");
  receiver.generateKeys();
  const auth = Buffer.alloc(16, 9);

  const layer = PushAlertsLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(OrchestrationEngineService)({
          readEvents: (after) => Stream.fromIterable(events.filter((e) => e.sequence > after)),
          streamDomainEvents: Stream.fromPubSub(published),
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadDetailById: () =>
            state.failReads > 0
              ? Effect.suspend(() => {
                  state.failReads -= 1;
                  return Effect.fail(new Error("database is locked") as never);
                })
              : Effect.succeed(Option.some(state.thread)),
          isProjectPhoneAlertsMuted: () => Effect.sync(() => state.projectMuted),
        }),
        Layer.mock(RelayHost)({
          admitDirect: () => null,
          activeClientDeviceForSession: (sessionId) => {
            if (!state.phoneActive) return Effect.succeed(null);
            if (sessionId === PHONE_SESSION) return Effect.succeed(PHONE);
            if (sessionId === PHONE_SESSION_2) return Effect.succeed(PHONE_2);
            return Effect.succeed(null);
          },
          isActiveClientDevice: () => Effect.succeed(state.phoneActive),
          sendDeviceAlert: (deviceId, input) =>
            Effect.sync(() => {
              sent.push(input);
              sentDevices.push(deviceId);
              return { outcome: state.outcome };
            }),
        }),
        Layer.mock(LinkRequestRepository)({
          listByThread: () => Effect.sync(() => state.linkRows as never),
        }),
        ServerEnvironment.layerTest({
          environmentId: EnvironmentId.make("env-mac"),
          label: "Studio Mac",
        }),
      ),
    ),
    Layer.provideMerge(SqlitePersistenceMemory),
  );
  const context = yield* Layer.build(layer);
  return { events, published, sent, sentDevices, state, receiver, auth, context };
});

let sequence = 0;
const appended = (
  harness: Effect.Success<typeof makeHarness>,
  type: OrchestrationEvent["type"],
  payload: object,
) =>
  Effect.gen(function* () {
    sequence += 1;
    const event = {
      sequence,
      eventId: EventId.make(`event-${sequence}`),
      type,
      aggregateKind: "thread",
      aggregateId: THREAD,
      occurredAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
      commandId: CommandId.make(`command-${sequence}`),
      causationEventId: null,
      correlationId: null,
      metadata: {},
      payload,
    } as OrchestrationEvent;
    harness.events.push(event);
    yield* PubSub.publish(harness.published, event);
  });

/** Lets the alert loops run: time moves on in small steps. */
const settle = (ms = 500) =>
  Effect.gen(function* () {
    for (let elapsed = 0; elapsed < ms; elapsed += 50) {
      yield* TestClock.adjust("50 millis");
      yield* Effect.yieldNow;
    }
  });

/** Time passing in bigger steps, for what takes minutes. */
const settleMinutes = (minutes: number) =>
  Effect.gen(function* () {
    for (let elapsed = 0; elapsed < minutes * 12; elapsed += 1) {
      yield* TestClock.adjust("5 seconds");
      yield* Effect.yieldNow;
    }
  });

/** A running computer with the phone registered, and what the phone can be asked. */
const startedWithPhone = Effect.gen(function* () {
  const harness = yield* makeHarness;
  const pushAlerts = yield* PushAlerts.pipe(Effect.provide(harness.context));
  yield* TestClock.adjust("1 hour");
  yield* pushAlerts.start();
  yield* settle();
  const register = (quietAtComputer?: boolean) =>
    pushAlerts.register(PHONE_SESSION, {
      registrationId: "registration-1",
      p256dh: harness.receiver.getPublicKey().toString("base64url"),
      auth: harness.auth.toString("base64url"),
      keyId: "key-nightly",
      appOrigin: "https://nightly.app.threadlines.dev",
      ...(quietAtComputer !== undefined ? { quietAtComputer } : {}),
    });
  yield* register();
  const askForApproval = (requestId: string) =>
    Effect.gen(function* () {
      const requested = {
        threadId: THREAD,
        activity: {
          id: `activity-${requestId}`,
          tone: "approval",
          kind: "approval.requested",
          summary: "Run a command",
          payload: { requestId },
          turnId: "turn-1",
          createdAt: "2026-10-23T12:00:00.000Z",
        },
      };
      harness.state.thread = makeThread({
        activities: [...harness.state.thread.activities, requested.activity] as never,
      });
      yield* appended(harness, "thread.activity-appended", requested);
    });
  const fail = (turnId: string) =>
    appended(harness, "thread.turn-completed", {
      threadId: THREAD,
      turnId,
      state: "error",
      completedAt: "2026-10-23T12:00:00.000Z",
    });
  return { harness, pushAlerts, register, askForApproval, fail };
});

it.layer(NodeServices.layer)("PushAlerts", (it) => {
  it.effect(
    "holds what needs the user while a computer is in use, however long, then says it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, pushAlerts, askForApproval, fail } = yield* startedWithPhone;
          yield* pushAlerts.noteComputerActive(0);
          yield* askForApproval("request-1");
          yield* fail("turn-2");
          yield* settle(5_000);
          assert.strictEqual(harness.sent.length, 0);

          // Past the alert's own 30 minutes, with the user still there.
          for (let minute = 0; minute < 40; minute += 1) {
            yield* pushAlerts.noteComputerActive(0);
            yield* settleMinutes(1);
          }
          assert.strictEqual(harness.sent.length, 0);

          // They step away: the request comes through, the failure they were
          // there for doesn't.
          yield* settleMinutes(6);
          assert.deepStrictEqual(
            harness.sent.map((alert) => alert.kind),
            ["needs_you"],
          );
        }),
      ),
  );

  it.effect("tells a phone about a full drive once it can, unless it was told", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { harness, pushAlerts } = yield* startedWithPhone;
        const drive = (name: string, gigabytes: number) => ({
          id: name,
          name,
          totalBytes: 1e12,
          freeBytes: gigabytes * 1e9,
          main: false,
        });
        const send = (told: ReadonlyArray<string> = []) =>
          pushAlerts.sendLowSpace(
            [
              { id: "warning-1", level: "low", drive: drive("C:", 18) },
              { id: "warning-2", level: "full", drive: drive("D:", 1.8) },
            ],
            new Set(told),
          );
        yield* pushAlerts.noteComputerActive(0);
        assert.deepStrictEqual(yield* send(), []);
        yield* settleMinutes(6);
        assert.lengthOf(harness.sent, 0);
        harness.state.outcome = "retry";
        assert.deepStrictEqual(yield* send(), []);
        assert.lengthOf(harness.sent, 1);

        harness.state.outcome = "sent";
        const told = yield* send();
        assert.include(told, PHONE);
        assert.deepStrictEqual(yield* send(told), []);
        assert.lengthOf(harness.sent, 2);
        const { notification } = openAlert(
          harness.sent[0]!.payload,
          harness.receiver.getPrivateKey(),
          harness.auth,
        );
        assert.strictEqual(notification.title, "Studio Mac is almost out of space");
        assert.include(notification.body, "1.8 GB free on D:, 18 GB free on C:.");
        assert.strictEqual(
          notification.navigate,
          "https://nightly.app.threadlines.dev/fleet/env-mac/storage",
        );
      }),
    ),
  );

  it.effect("goes by the phone's own switch, and an older phone's silence changes nothing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { harness, pushAlerts, register, askForApproval } = yield* startedWithPhone;
        yield* register(false);
        yield* register();
        yield* pushAlerts.noteComputerActive(0);
        yield* askForApproval("request-1");
        yield* settle();
        assert.strictEqual(harness.sent.length, 1);

        // Turning it back on holds the next one.
        yield* register(true);
        yield* askForApproval("request-2");
        yield* settle(5_000);
        assert.strictEqual(harness.sent.length, 1);

        // And a held one goes as soon as the switch is off, without anyone leaving.
        yield* register(false);
        yield* settleMinutes(1);
        assert.strictEqual(harness.sent.length, 2);
      }),
    ),
  );

  it.effect("a window that was used a while ago says when, by its own clock", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { harness, pushAlerts, fail } = yield* startedWithPhone;
        yield* pushAlerts.noteComputerActive(0);
        yield* pushAlerts.releaseViewer("desktop-window");
        yield* fail("turn-1");
        yield* settle(5_000);
        assert.strictEqual(harness.sent.length, 0);

        yield* settleMinutes(6);
        // Told late that it was used long ago: that isn't in use now.
        yield* pushAlerts.noteComputerActive(6 * 60_000);
        yield* fail("turn-2");
        yield* settle(5_000);
        assert.strictEqual(harness.sent.length, 1);
      }),
    ),
  );

  it.effect("a request on a thread open on a computer waits; one open on a phone doesn't", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { harness, pushAlerts, askForApproval } = yield* startedWithPhone;
        yield* pushAlerts.noteComputerActive(0);
        yield* pushAlerts.setViewing("desktop-window", THREAD, true);
        yield* askForApproval("request-1");
        yield* settle(5_000);
        assert.strictEqual(harness.sent.length, 0);
        // The window stops saying so once nobody touches it.
        yield* pushAlerts.setViewing("desktop-window", null, true);
        yield* settleMinutes(6);
        assert.strictEqual(harness.sent.length, 1);

        yield* pushAlerts.setViewing("phone-app", THREAD, false);
        yield* askForApproval("request-2");
        yield* settleMinutes(2);
        yield* pushAlerts.setViewing("phone-app", null, false);
        yield* settleMinutes(1);
        assert.strictEqual(harness.sent.length, 1);
      }),
    ),
  );

  it.effect("a held alert follows the phone to a new subscription", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { harness, pushAlerts, askForApproval } = yield* startedWithPhone;
        yield* pushAlerts.noteComputerActive(0);
        yield* askForApproval("request-1");
        yield* settle(5_000);
        yield* pushAlerts.register(PHONE_SESSION, {
          registrationId: "registration-2",
          p256dh: harness.receiver.getPublicKey().toString("base64url"),
          auth: harness.auth.toString("base64url"),
          keyId: "key-nightly",
          appOrigin: "https://nightly.app.threadlines.dev",
        });
        yield* settleMinutes(6);
        assert.deepStrictEqual(
          harness.sent.map((alert) => alert.registrationId),
          ["registration-2"],
        );
      }),
    ),
  );

  it.effect("a plan seen on a computer still comes through once the user steps away", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { harness, pushAlerts } = yield* startedWithPhone;
        yield* pushAlerts.noteComputerActive(0);
        harness.state.thread = makeThread({
          latestTurn: { turnId: "turn-1", state: "completed" } as never,
          proposedPlans: [
            { id: "plan-1", turnId: "turn-1", implementedAt: null, dismissedAt: null },
          ] as never,
        });
        yield* appended(harness, "thread.turn-completed", {
          threadId: THREAD,
          turnId: "turn-1",
          state: "completed",
          completedAt: "2026-10-23T12:00:00.000Z",
        });
        yield* settle();
        yield* appended(harness, "thread.seen-set", {
          threadId: THREAD,
          at: "2026-10-23T12:00:00.000Z",
        });
        yield* settle(FINISHED_HOLD_MS + 2_000);
        assert.strictEqual(harness.sent.length, 0);
        yield* settleMinutes(6);
        assert.deepStrictEqual(
          harness.sent.map((alert) => alert.kind),
          ["needs_you"],
        );
      }),
    ),
  );

  it.effect("a clock that steps back doesn't leave a computer in use", () =>
    Effect.sync(() => {
      const presence = makePushPresence();
      const now = 1_000_000_000;
      presence.noteComputerActive(0, now);
      assert.isTrue(presence.computerInUse(now + 1_000));
      assert.isFalse(presence.computerInUse(now - 3_600_000));
      presence.noteComputerActive(0, now - 3_600_000);
      assert.isTrue(presence.computerInUse(now - 3_599_000));
    }),
  );

  it.effect("a muted project sends nothing, and a mute reaches what was already held", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { harness, pushAlerts, askForApproval, fail } = yield* startedWithPhone;
        harness.state.projectMuted = true;
        yield* askForApproval("request-1");
        yield* fail("turn-1");
        yield* settle(5_000);
        assert.strictEqual(harness.sent.length, 0);

        harness.state.projectMuted = false;
        yield* pushAlerts.noteComputerActive(0);
        yield* askForApproval("request-2");
        yield* settle();
        harness.state.projectMuted = true;
        yield* settleMinutes(1);
        harness.state.projectMuted = false;
        yield* settleMinutes(6);
        assert.strictEqual(harness.sent.length, 0);

        yield* askForApproval("request-3");
        yield* settle();
        assert.strictEqual(harness.sent.length, 1);
      }),
    ),
  );

  it.effect("sends a notice about no thread by the same rules, and opens CI only where it is", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { harness, pushAlerts, register } = yield* startedWithPhone;
        const send = (settled: ReadonlyArray<string> = []) =>
          Effect.gen(function* () {
            harness.sent.length = 0;
            const now = yield* Clock.currentTimeMillis;
            return yield* pushAlerts.sendNotice(
              {
                alertId: "github.com/owner/repo/123/1",
                projectId: ProjectId.make("project-1"),
                title: "Desktop Release nightly failed",
                body: "owner/repo: Build\u202e\nWindows x64 installer",
                ciPath: "/ci/github.com/owner/repo/123",
                expiresAtMs: now + 2 * 60 * 60_000,
              },
              new Set(settled),
            );
          });
        const outcome = (value: PushNoticeResult["outcome"]) => [
          { registrationId: "registration-1", outcome: value },
        ];
        const opened = () =>
          openAlert(harness.sent[0]!.payload, harness.receiver.getPrivateKey(), harness.auth)
            .notification;

        // An older phone doesn't say it has a CI page: the alert opens the app.
        assert.deepStrictEqual(yield* send(), outcome("delivered"));
        const [alert] = harness.sent;
        assert.strictEqual(alert!.kind, "failed");
        assert.strictEqual(alert!.ttlSeconds, 3600);
        const { alertId, ...shown } = opened();
        assert.strictEqual(alertId, alert!.alertKey);
        assert.deepStrictEqual(shown, {
          title: "Desktop Release nightly failed",
          body: "owner/repo: Build Windows x64 installer",
          navigate: "https://nightly.app.threadlines.dev/",
          once: true,
        });

        yield* pushAlerts.register(PHONE_SESSION, {
          registrationId: "registration-1",
          p256dh: harness.receiver.getPublicKey().toString("base64url"),
          auth: harness.auth.toString("base64url"),
          keyId: "key-nightly",
          appOrigin: "https://nightly.app.threadlines.dev",
          opensCi: true,
        });
        yield* send();
        assert.strictEqual(
          opened().navigate,
          "https://nightly.app.threadlines.dev/ci/github.com/owner/repo/123",
        );

        // One that got it is left alone, and a busy relay is worth another try.
        assert.deepStrictEqual(yield* send(["registration-1"]), []);
        harness.state.outcome = "retry";
        assert.deepStrictEqual(yield* send(), outcome("retry"));
        // Switched off on the phone.
        harness.state.outcome = "muted";
        assert.deepStrictEqual(yield* send(), outcome("dropped"));

        harness.state.outcome = "sent";
        harness.state.projectMuted = true;
        assert.deepStrictEqual(yield* send(), outcome("dropped"));
        assert.strictEqual(harness.sent.length, 0);
        harness.state.projectMuted = false;
        yield* pushAlerts.noteComputerActive(0);
        assert.deepStrictEqual(yield* send(), outcome("dropped"));
        assert.strictEqual(harness.sent.length, 0);
        yield* register(false);
        assert.deepStrictEqual(yield* send(), outcome("delivered"));
      }),
    ),
  );

  it.effect("alerts a phone once for each approval, sealed for that phone", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const pushAlerts = yield* PushAlerts.pipe(Effect.provide(harness.context));
        yield* TestClock.adjust("1 hour");
        yield* pushAlerts.start();
        yield* settle();
        yield* pushAlerts.register(PHONE_SESSION, {
          registrationId: "registration-1",
          p256dh: harness.receiver.getPublicKey().toString("base64url"),
          auth: harness.auth.toString("base64url"),
          keyId: "key-nightly",
          appOrigin: "https://nightly.app.threadlines.dev",
        });

        const requested = {
          threadId: THREAD,
          activity: {
            id: "activity-1",
            tone: "approval",
            kind: "approval.requested",
            summary: "Run a command",
            payload: { requestId: "request-1" },
            turnId: "turn-1",
            createdAt: "2026-10-23T12:00:00.000Z",
          },
        };
        harness.state.thread = makeThread({ activities: [requested.activity] as never });
        yield* appended(harness, "thread.activity-appended", requested);
        yield* settle();

        assert.strictEqual(harness.sent.length, 1);
        const [alert] = harness.sent;
        assert.strictEqual(alert!.kind, "needs_you");
        assert.strictEqual(alert!.registrationId, "registration-1");
        assert.strictEqual(alert!.urgency, "high");
        assert.isString(alert!.alertKey);
        assert.deepStrictEqual(
          openAlert(alert!.payload, harness.receiver.getPrivateKey(), harness.auth).notification,
          {
            title: "Fix the build",
            body: "Needs your approval · Studio Mac",
            alertId: alert!.alertKey,
            navigate: "https://nightly.app.threadlines.dev/env-mac/thread-1",
          },
        );

        // The same request read again (a replayed event) alerts no one twice.
        yield* PubSub.publish(harness.published, harness.events[0]!);
        yield* settle();
        assert.strictEqual(harness.sent.length, 1);
      }),
    ),
  );

  it.effect(
    "a pending peer message alerts once and opens the sender without sharing its content",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness } = yield* startedWithPhone;
          const proposal = { requestId: "pending", message: "Private note" };
          yield* appended(harness, "thread.peer-message-proposed", {
            threadId: THREAD,
            proposal: { ...proposal, requestId: "settled" },
          });
          yield* settle();
          assert.strictEqual(harness.sent.length, 0);
          harness.state.thread = makeThread({
            peerMessages: { pending: [proposal] as never, receipts: [], inbox: [] },
          });
          const event = { threadId: THREAD, proposal };
          yield* appended(harness, "thread.peer-message-proposed", event);
          yield* settle();
          yield* appended(harness, "thread.peer-message-proposed", event);
          yield* settle();
          assert.strictEqual(harness.sent.length, 1);
          const alert = harness.sent[0]!;
          assert.strictEqual(alert.kind, "needs_you");
          assert.deepStrictEqual(
            openAlert(alert.payload, harness.receiver.getPrivateKey(), harness.auth).notification,
            {
              title: "Fix the build",
              body: "Wants to send a message to another thread · Studio Mac",
              alertId: alert.alertKey,
              navigate: "https://nightly.app.threadlines.dev/env-mac/thread-1",
            },
          );
        }),
      ),
  );

  it.effect("alerts for a settings card still waiting, and not for one already answered", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const pushAlerts = yield* PushAlerts.pipe(Effect.provide(harness.context));
        yield* TestClock.adjust("1 hour");
        yield* pushAlerts.start();
        yield* settle();
        yield* pushAlerts.register(PHONE_SESSION, {
          registrationId: "registration-1",
          p256dh: harness.receiver.getPublicKey().toString("base64url"),
          auth: harness.auth.toString("base64url"),
          keyId: "key-nightly",
          appOrigin: "https://nightly.app.threadlines.dev",
        });
        const card = (requestId: string, status: string) => ({
          requestId,
          participantId: null,
          turnId: "turn-1",
          changes: [{ place: "appearance.theme", value: "light" }],
          status,
          createdAt: "2026-10-23T12:00:00.000Z",
          noted: false,
        });

        // Answered by the time the sender looks at it: nothing to say.
        harness.state.thread = makeThread({
          settingsRequests: [card("answered", "declined")] as never,
        });
        yield* appended(harness, "thread.settings-change-requested", {
          threadId: THREAD,
          request: card("answered", "waiting"),
        });
        yield* settle();
        assert.strictEqual(harness.sent.length, 0);

        harness.state.thread = makeThread({
          settingsRequests: [card("waiting", "waiting")] as never,
        });
        yield* appended(harness, "thread.settings-change-requested", {
          threadId: THREAD,
          request: card("waiting", "waiting"),
        });
        yield* settle();
        assert.strictEqual(harness.sent.length, 1);
        const [alert] = harness.sent;
        assert.strictEqual(alert!.kind, "needs_you");
        assert.strictEqual(
          openAlert(alert!.payload, harness.receiver.getPrivateKey(), harness.auth).notification
            .body,
          "Wants to change your settings · Studio Mac",
        );
      }),
    ),
  );

  it.effect("waits on a finished turn and sends nothing when more work followed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const pushAlerts = yield* PushAlerts.pipe(Effect.provide(harness.context));
        yield* TestClock.adjust("1 hour");
        yield* pushAlerts.start();
        yield* settle();
        yield* pushAlerts.register(PHONE_SESSION, {
          registrationId: "registration-1",
          p256dh: harness.receiver.getPublicKey().toString("base64url"),
          auth: harness.auth.toString("base64url"),
          keyId: "key-nightly",
          appOrigin: "https://nightly.app.threadlines.dev",
        });

        const completed = (turnId: string) =>
          appended(harness, "thread.turn-completed", {
            threadId: THREAD,
            turnId,
            state: "completed",
            completedAt: "2026-10-23T12:00:00.000Z",
          });

        // turn-1 finished, but a queued message started turn-2 meanwhile.
        harness.state.thread = makeThread({
          latestTurn: { turnId: "turn-2", state: "running" } as never,
        });
        yield* completed("turn-1");
        yield* settle(FINISHED_HOLD_MS + 1_000);
        assert.strictEqual(harness.sent.length, 0);

        // turn-2 finished with nothing left to do: one "finished" alert, after the hold.
        harness.state.thread = makeThread({
          latestTurn: { turnId: "turn-2", state: "completed" } as never,
        });
        yield* completed("turn-2");
        yield* settle(FINISHED_HOLD_MS - 2_000);
        assert.strictEqual(harness.sent.length, 0);
        yield* settle(3_000);
        assert.strictEqual(harness.sent.length, 1);
        assert.strictEqual(harness.sent[0]!.kind, "finished");
      }),
    ),
  );

  // A later check cannot move an earlier result's delivery time, even if it stalls.
  const earlier = TurnId.make("turn-earlier");
  const check = TurnId.make("turn-check");
  const checkQueue = [{ scheduledTaskId: "task-check" }];
  const earlierAt = "2026-07-27T10:00:00.400Z";
  const retained = {
    messageId: MessageId.make("message-check"),
    turnId: check,
    previousTurnId: earlier,
    previousStartedAt: earlierAt,
    previousUserMessageAt: earlierAt,
    previousCompletedAt: earlierAt,
    previousActivityAt: earlierAt,
    previousFailedAt: null,
    quiet: false,
  };
  const checking = {
    latestTurn: { turnId: check, state: "running" } as never,
    session: { status: "running", activeTurnId: check } as never,
    scheduledAttention: retained,
    queuedFollowUps: checkQueue as never,
  };
  for (const [label, state, expected] of [
    [
      "queued",
      {
        latestTurn: { turnId: earlier, state: "completed" } as never,
        queuedFollowUps: checkQueue as never,
      },
      1,
    ],
    ["still running", checking, 1],
    [
      "finished quietly",
      {
        latestTurn: { turnId: check, state: "completed" } as never,
        scheduledAttention: { ...retained, quiet: true },
      },
      1,
    ],
    ["read on another device", { ...checking, lastSeenAt: "2026-07-27T10:00:05.000Z" }, 0],
    ["read before a late capture", { ...checking, lastSeenAt: "2026-07-27T10:00:00.450Z" }, 0],
    [
      "also holding a user message",
      { ...checking, queuedFollowUps: [...checkQueue, {}] as never },
      0,
    ],
    [
      "also waiting on a child",
      {
        ...checking,
        childRequests: { open: [{ id: "child" }] } as never,
      },
      0,
    ],
    [
      "holding a different result",
      {
        ...checking,
        scheduledAttention: { ...retained, previousTurnId: TurnId.make("different") },
      },
      0,
    ],
  ] as const) {
    it.effect(`original phone alert at its deadline with a scheduled check ${label}`, () =>
      Effect.scoped(
        Effect.gen(function* () {
          // startedWithPhone advances an hour and 500 ms before publishing the capture.
          yield* TestClock.setTime(Date.parse("2026-07-27T09:00:00.000Z"));
          const { harness } = yield* startedWithPhone;
          yield* appended(harness, "thread.turn-completed", {
            threadId: THREAD,
            turnId: earlier,
            state: "completed",
            completedAt: earlierAt,
          });
          yield* settle(FINISHED_HOLD_MS - 2_000);
          assert.strictEqual(harness.sent.length, 0);
          harness.state.thread = makeThread(state);

          yield* settle(3_000);

          assert.strictEqual(harness.sent.length, expected);
        }),
      ),
    );
  }

  it.effect("says a goal stopped at its limit, not that the thread finished", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { harness } = yield* startedWithPhone;
        const finishTurn = (turnId: string, startedAt: string) =>
          Effect.gen(function* () {
            harness.state.thread = makeThread({
              goal: {
                status: "complete",
                endedByLimit: true,
                updatedAt: "2026-10-23T12:00:00.000Z",
              } as never,
              latestTurn: { turnId, state: "completed", startedAt } as never,
            });
            yield* appended(harness, "thread.turn-completed", {
              threadId: THREAD,
              turnId,
              state: "completed",
              completedAt: "2026-10-23T12:30:00.000Z",
            });
            yield* settle(FINISHED_HOLD_MS + 1_000);
            return openAlert(
              harness.sent.at(-1)!.payload,
              harness.receiver.getPrivateKey(),
              harness.auth,
            ).notification.body;
          });
        assert.strictEqual(
          yield* finishTurn("turn-goal", "2026-10-23T11:00:00.000Z"),
          "Goal stopped at its limit · Studio Mac",
        );
        // A turn after that is its own news.
        assert.strictEqual(
          yield* finishTurn("turn-later", "2026-10-23T12:20:00.000Z"),
          "Finished · Studio Mac",
        );
      }),
    ),
  );

  it.effect("says a thread finished once when a side answer and its turn end together", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { harness } = yield* startedWithPhone;
        const now = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());
        const answered = (sideTurnId: string) =>
          Effect.gen(function* () {
            yield* appended(harness, "thread.side-turn-settled", {
              threadId: THREAD,
              sideTurnId,
              participantId: "participant-1",
              messageId: `question-${sideTurnId}`,
              outcome: "completed",
              settledAt: yield* now,
            });
          });
        const turnEnded = (turnId: string) =>
          Effect.gen(function* () {
            const completedAt = yield* now;
            harness.state.thread = makeThread({
              latestTurn: { turnId, state: "completed", completedAt } as never,
              sideTurn: harness.state.thread.sideTurn ?? null,
            });
            yield* appended(harness, "thread.turn-completed", {
              threadId: THREAD,
              turnId,
              state: "completed",
              completedAt,
            });
          });

        // Answered while the turn ran: the turn, ending later, alerts for both.
        harness.state.thread = makeThread({
          latestTurn: { turnId: "turn-1", state: "running", completedAt: null } as never,
        });
        yield* answered("side-1");
        yield* settle(5_000);
        yield* turnEnded("turn-1");
        yield* settle(30_000);
        assert.strictEqual(harness.sent.length, 1);

        // Answered after the turn ended, whose alert waited for it: still one.
        harness.state.thread = makeThread({
          sideTurn: { sideTurnId: "side-2", participantId: "participant-1" } as never,
        });
        yield* turnEnded("turn-2");
        yield* settle(12_000);
        assert.strictEqual(harness.sent.length, 1);
        harness.state.thread = makeThread({ latestTurn: harness.state.thread.latestTurn });
        yield* answered("side-2");
        yield* settle(30_000);
        assert.strictEqual(harness.sent.length, 2);

        // A question asked with no turn around it alerts on its own.
        yield* answered("side-3");
        yield* settle(30_000);
        assert.strictEqual(harness.sent.length, 3);
      }),
    ),
  );

  it.effect("tries again when the thread can't be read, instead of losing the alert", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const pushAlerts = yield* PushAlerts.pipe(Effect.provide(harness.context));
        yield* TestClock.adjust("1 hour");
        yield* pushAlerts.start();
        yield* settle();
        yield* pushAlerts.register(PHONE_SESSION, {
          registrationId: "registration-1",
          p256dh: harness.receiver.getPublicKey().toString("base64url"),
          auth: harness.auth.toString("base64url"),
          keyId: "key-nightly",
          appOrigin: "https://nightly.app.threadlines.dev",
        });

        harness.state.failReads = 1;
        yield* appended(harness, "thread.turn-completed", {
          threadId: THREAD,
          turnId: "turn-1",
          state: "error",
          completedAt: "2026-10-23T12:00:00.000Z",
        });
        yield* settle(4_000);
        assert.strictEqual(harness.sent.length, 0);
        yield* settle(6_000);
        assert.strictEqual(harness.sent.length, 1);
        assert.strictEqual(harness.sent[0]!.kind, "failed");
      }),
    ),
  );

  it.effect("stays quiet for a thread someone is looking at, and for a removed phone", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const pushAlerts = yield* PushAlerts.pipe(Effect.provide(harness.context));
        yield* TestClock.adjust("1 hour");
        yield* pushAlerts.start();
        yield* settle();
        yield* pushAlerts.register(PHONE_SESSION, {
          registrationId: "registration-1",
          p256dh: harness.receiver.getPublicKey().toString("base64url"),
          auth: harness.auth.toString("base64url"),
          keyId: "key-nightly",
          appOrigin: "https://nightly.app.threadlines.dev",
        });
        const failed = (turnId: string) =>
          appended(harness, "thread.turn-completed", {
            threadId: THREAD,
            turnId,
            state: "error",
            completedAt: "2026-10-23T12:00:00.000Z",
          });

        yield* pushAlerts.setViewing("desktop-window", THREAD, true);
        yield* failed("turn-1");
        yield* settle(5_000);
        assert.strictEqual(harness.sent.length, 0);

        yield* pushAlerts.releaseViewer("desktop-window");
        harness.state.phoneActive = false;
        yield* failed("turn-2");
        yield* settle(5_000);
        assert.strictEqual(harness.sent.length, 0);
        // The removed phone's keys are gone, so registering is refused too.
        const refused = yield* pushAlerts.sendTest(PHONE_SESSION).pipe(Effect.flip);
        assert.strictEqual(refused.code, "not-a-paired-phone");
      }),
    ),
  );
  it.effect("leaves a child's alert to the thread that asked, once it has the result", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        const pushAlerts = yield* PushAlerts.pipe(Effect.provide(harness.context));
        yield* TestClock.adjust("1 hour");
        yield* pushAlerts.start();
        yield* settle();
        yield* pushAlerts.register(PHONE_SESSION, {
          registrationId: "registration-1",
          p256dh: harness.receiver.getPublicKey().toString("base64url"),
          auth: harness.auth.toString("base64url"),
          keyId: "key-nightly",
          appOrigin: "https://nightly.app.threadlines.dev",
        });
        harness.state.thread = makeThread({
          remoteOrigin: { linkDeviceId: "device-asker" } as never,
        });
        const nowIso = () =>
          Clock.currentTimeMillis.pipe(Effect.map((ms) => new Date(ms).toISOString()));
        const activity = (id: string, kind: string, turnId: string | null) =>
          appended(harness, "thread.activity-appended", {
            threadId: THREAD,
            activity: { id, tone: "error", kind, summary: "It stopped", payload: {}, turnId },
          });

        // A restart cut the child's first turn off before it had an id; the
        // report stays unclaimed until the asking computer takes it.
        const report = {
          reportId: "report-1",
          turnId: null,
          reportTurnId: null,
          settledAt: yield* nowIso(),
          deliveredAt: null as string | null,
        };
        harness.state.linkRows = [report];
        yield* activity("activity-restart", "provider.session.restart-interrupted", "turn-1");
        yield* settle(6_000);
        assert.strictEqual(harness.sent.length, 0);
        report.deliveredAt = yield* nowIso();
        yield* settle(70_000);
        assert.strictEqual(harness.sent.length, 0);

        // That old report says nothing about a later start that failed.
        yield* TestClock.adjust("5 minutes");
        yield* activity("activity-start", "provider.turn.start.failed", null);
        yield* settle(5_000);
        assert.strictEqual(harness.sent.length, 1);
        assert.strictEqual(harness.sent[0]!.kind, "failed");

        // A report the asking computer never takes (it's offline): the alert goes out.
        harness.state.linkRows = [
          report,
          {
            reportId: "report-3",
            turnId: "turn-3" as never,
            reportTurnId: "turn-3",
            settledAt: yield* nowIso(),
            deliveredAt: null,
          },
        ];
        yield* appended(harness, "thread.turn-completed", {
          threadId: THREAD,
          turnId: "turn-3",
          state: "error",
          completedAt: "2026-10-23T12:00:00.000Z",
        });
        yield* settle(30_000);
        assert.strictEqual(harness.sent.length, 1);
        yield* settle(40_000);
        assert.strictEqual(harness.sent.length, 2);

        // A child here: its parent took turn 4's result before the turn's
        // final capture started the alert.
        harness.state.thread = makeThread({
          latestTurn: { turnId: "turn-4", state: "completed" } as never,
          handedBackTurnId: "turn-4" as never,
        });
        yield* appended(harness, "thread.turn-diff-completed", {
          threadId: THREAD,
          turnId: "turn-4",
          checkpointTurnCount: 4,
          checkpointRef: "refs/threadlines/checkpoints/4",
          status: "ready",
          files: [],
          assistantMessageId: null,
          completedAt: yield* nowIso(),
          completesTurn: true,
        });
        yield* settle(FINISHED_HOLD_MS + 2_000);
        assert.strictEqual(harness.sent.length, 2);
      }),
    ),
  );

  it.effect(
    "holds finished alert across long verification (extending expiry) and releases on pass",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness } = yield* startedWithPhone;
          const nowIso = () =>
            Clock.currentTimeMillis.pipe(Effect.map((ms) => new Date(ms).toISOString()));

          harness.state.thread = makeThread({
            latestTurn: { turnId: "turn-v1", state: "completed" } as never,
            verification: {
              paused: false,
              runs: [
                {
                  runId: "vrun-1" as never,
                  turnId: "turn-v1" as never,
                  rootTurnId: "turn-v1" as never,
                  scriptId: "verify",
                  scriptName: "Test",
                  command: "pnpm test",
                  trigger: "auto",
                  status: "running",
                  attempt: 0,
                  maxRetries: 2,
                  startedAt: yield* nowIso(),
                },
              ],
            },
          });

          yield* appended(harness, "thread.turn-diff-completed", {
            threadId: THREAD,
            turnId: "turn-v1",
            checkpointTurnCount: 1,
            checkpointRef: "refs/threadlines/checkpoints/1",
            status: "ready",
            files: [{ path: "src/a.ts", kind: "modified", additions: 1, deletions: 0 }],
            assistantMessageId: null,
            completedAt: yield* nowIso(),
            completesTurn: true,
          });

          // Advance well past the default 10-minute alert expiry while verification runs:
          // must stay deferred and NOT expire or send prematurely.
          yield* settleMinutes(12);
          assert.strictEqual(harness.sent.length, 0);

          // Verification finishes passed: finished alert releases promptly.
          harness.state.thread = makeThread({
            latestTurn: { turnId: "turn-v1", state: "completed" } as never,
            verification: {
              paused: false,
              runs: [
                {
                  runId: "vrun-1" as never,
                  turnId: "turn-v1" as never,
                  rootTurnId: "turn-v1" as never,
                  scriptId: "verify",
                  scriptName: "Test",
                  command: "pnpm test",
                  trigger: "auto",
                  status: "passed",
                  attempt: 0,
                  maxRetries: 2,
                  startedAt: yield* nowIso(),
                  finishedAt: yield* nowIso(),
                  durationMs: 720_000,
                  exitCode: 0,
                  timedOut: false,
                  outputTail: "ok",
                },
              ],
            },
          });
          yield* appended(harness, "thread.verification-finished", {
            threadId: THREAD,
            runId: "vrun-1",
            status: "passed",
            finishedAt: yield* nowIso(),
            durationMs: 720_000,
            exitCode: 0,
            timedOut: false,
            outputTail: "ok",
            willRetry: false,
            exhaustedReason: null,
            createdAt: yield* nowIso(),
          });
          yield* settle(2_000);
          assert.strictEqual(harness.sent.length, 1);
          assert.strictEqual(harness.sent[0]!.kind, "finished");
        }),
      ),
  );

  it.effect(
    "suppresses finished alert and sends a failure alert when verification exhausts retries",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness } = yield* startedWithPhone;
          const nowIso = () =>
            Clock.currentTimeMillis.pipe(Effect.map((ms) => new Date(ms).toISOString()));

          harness.state.thread = makeThread({
            latestTurn: { turnId: "turn-v2", state: "completed" } as never,
            verification: {
              paused: false,
              runs: [
                {
                  runId: "vrun-2" as never,
                  turnId: "turn-v2" as never,
                  rootTurnId: "turn-v2" as never,
                  scriptId: "verify",
                  scriptName: "Test",
                  command: "pnpm test",
                  trigger: "auto",
                  status: "running",
                  attempt: 2,
                  maxRetries: 2,
                  startedAt: yield* nowIso(),
                },
              ],
            },
          });

          yield* appended(harness, "thread.turn-diff-completed", {
            threadId: THREAD,
            turnId: "turn-v2",
            checkpointTurnCount: 1,
            checkpointRef: "refs/threadlines/checkpoints/1",
            status: "ready",
            files: [{ path: "src/a.ts", kind: "modified", additions: 1, deletions: 0 }],
            assistantMessageId: null,
            completedAt: yield* nowIso(),
            completesTurn: true,
          });
          yield* settle(FINISHED_HOLD_MS + 5_000);
          assert.strictEqual(harness.sent.length, 0);

          harness.state.thread = makeThread({
            latestTurn: { turnId: "turn-v2", state: "completed" } as never,
            verification: {
              paused: false,
              runs: [
                {
                  runId: "vrun-2" as never,
                  turnId: "turn-v2" as never,
                  rootTurnId: "turn-v2" as never,
                  scriptId: "verify",
                  scriptName: "Test",
                  command: "pnpm test",
                  trigger: "auto",
                  status: "failed",
                  attempt: 2,
                  maxRetries: 2,
                  startedAt: yield* nowIso(),
                  finishedAt: yield* nowIso(),
                  durationMs: 3_000,
                  exitCode: 1,
                  timedOut: false,
                  outputTail: "FAIL",
                  willRetry: false,
                  exhaustedReason: "max_retries",
                },
              ],
            },
          });
          yield* appended(harness, "thread.verification-finished", {
            threadId: THREAD,
            runId: "vrun-2",
            status: "failed",
            finishedAt: yield* nowIso(),
            durationMs: 3_000,
            exitCode: 1,
            timedOut: false,
            outputTail: "FAIL",
            willRetry: false,
            exhaustedReason: "max_retries",
            createdAt: yield* nowIso(),
          });
          yield* settle(FINISHED_HOLD_MS + 5_000);
          assert.strictEqual(harness.sent.length, 1);
          assert.strictEqual(harness.sent[0]!.kind, "failed");
          const opened = openAlert(
            harness.sent[0]!.payload,
            harness.receiver.getPrivateKey(),
            harness.auth,
          );
          assert.include(opened.notification.body, "Checks failed");
        }),
      ),
  );

  it.effect("drops a pending retry for a subscription already sent under another pairing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { harness, askForApproval } = yield* startedWithPhone;
        const sql = yield* SqlClient.SqlClient.pipe(Effect.provide(harness.context));
        yield* askForApproval("retry-after-repair");
        yield* settle();
        assert.deepStrictEqual(harness.sentDevices, [PHONE]);
        // Simulate a legacy delivery already pending on the current pairing while
        // the previous pairing's delivery succeeded and the alert stayed queued.
        yield* sql`UPDATE push_alert_deliveries SET device_id = ${PHONE_2}`;
        yield* sql`
          INSERT INTO push_alert_deliveries (
            alert_id, device_id, registration_id, state, attempts, next_attempt_at
          )
          SELECT alert_id, ${PHONE}, registration_id, 'pending', 1, next_attempt_at
          FROM push_alert_deliveries
        `;
        yield* sql`UPDATE push_alerts SET state = 'pending'`;
        yield* settleMinutes(1);
        assert.deepStrictEqual(harness.sentDevices, [PHONE]);
        assert.strictEqual(
          (yield* sql`SELECT state FROM push_alert_deliveries WHERE device_id = ${PHONE}`)[0]
            ?.state,
          "dropped",
        );
      }),
    ),
  );

  it.effect(
    "orders competing devices by relay_devices.rowid across clock rollback so a delayed older registration never evicts a newer pairing",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, pushAlerts, askForApproval } = yield* startedWithPhone;
          const sql = yield* SqlClient.SqlClient.pipe(Effect.provide(harness.context));
          // Insert real relay_devices rows where PHONE_2 was paired after PHONE
          // (higher rowid) despite having an earlier clock timestamp.
          yield* sql`
            INSERT INTO relay_devices (
              device_id, request_id, relay_origin, session_id, state, label, kind,
              device_public_key, created_at, updated_at
            ) VALUES (
              ${PHONE}, 'req-1', 'https://relay.example.test', ${PHONE_SESSION}, 'active',
              'iPhone', 'phone', 'pub-1', '2026-10-23T12:10:00.000Z', '2026-10-23T12:10:00.000Z'
            )
          `;
          yield* sql`
            INSERT INTO relay_devices (
              device_id, request_id, relay_origin, session_id, state, label, kind,
              device_public_key, created_at, updated_at
            ) VALUES (
              ${PHONE_2}, 'req-2', 'https://relay.example.test', ${PHONE_SESSION_2}, 'active',
              'iPhone', 'phone', 'pub-2', '2026-10-23T12:00:00.000Z', '2026-10-23T12:00:00.000Z'
            )
          `;
          const sub = {
            registrationId: "registration-1",
            p256dh: harness.receiver.getPublicKey().toString("base64url"),
            auth: harness.auth.toString("base64url"),
            keyId: "key-nightly",
            appOrigin: "https://nightly.app.threadlines.dev",
          };
          // Newer pairing takes ownership.
          yield* pushAlerts.register(PHONE_SESSION_2, sub);
          // Delayed registration from older pairing must not evict PHONE_2.
          yield* pushAlerts.register(PHONE_SESSION, sub);

          yield* askForApproval("request-repaired");
          yield* settle();
          assert.strictEqual(harness.sent.length, 1);
          assert.deepStrictEqual(harness.sentDevices, [PHONE_2]);
        }),
      ),
  );
});
