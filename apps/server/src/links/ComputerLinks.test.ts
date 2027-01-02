import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  ComputerLinkError,
  ComputerLinkId,
  type ComputerLinkInvite,
  EnvironmentId,
  type PeerDescriptor,
  PeerRpcError,
  PeerRpcGroup,
  type PeerUnlinkInput,
  RelayHostId,
  RelayInviteId,
} from "@threadlines/contracts";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { RpcTest } from "effect/rpc";

import { ServerSecretStoreLive } from "../auth/Layers/ServerSecretStore.ts";
import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import { SessionCredentialService } from "../auth/Services/SessionCredentialService.ts";
import { ChatReadGate } from "../chatReads/ChatReadGate.ts";
import { ALLOW_FROM_ANOTHER_APP } from "../chatReads/trustedReadClient.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolver } from "../project/Services/RepositoryIdentityResolver.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import {
  linkReadAccess,
  RelayDeviceRepository,
  RelayDeviceRepositoryLive,
} from "../relay/RelayDeviceRepository.ts";
import { RelayHost } from "../relay/RelayHost.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { AnalyticsService } from "../telemetry/Services/AnalyticsService.ts";
import {
  ComputerLinkClient,
  ComputerLinkClientLive,
  computerLinkSecretName,
  ComputerLinkUnavailableError,
} from "./ComputerLinkClient.ts";
import {
  ComputerLinkRepository,
  ComputerLinkRepositoryLive,
  type ComputerLinkRow,
} from "./ComputerLinkRepository.ts";
import { ComputerLinks, ComputerLinksLive, UNLINK_RETRY_EVERY } from "./ComputerLinks.ts";
import { LinkMoves } from "./LinkMoves.ts";
import { LinkRequests, PEER_LINK_REMOVED, peerLinkOf } from "./LinkRequests.ts";
import { makePeerRpcLayer } from "./peerRoute.ts";

const AT = "2026-10-21T10:00:00.000Z";
const MAC = EnvironmentId.make("env-mac");

const outboundLink = (
  id: string,
  remoteEnvironmentId: EnvironmentId,
  remoteLabel: string,
): ComputerLinkRow => ({
  linkId: ComputerLinkId.make(id),
  remoteEnvironmentId,
  remoteLabel,
  remotePlatform: null,
  relayOrigin: "http://relay.test",
  hostId: `host-${id}`,
  deviceId: `device-${id}`,
  hostPublicKey: "key",
  directRoutes: [],
  state: "active",
  createdAt: AT,
  lastConnectedAt: null,
  lastError: null,
});

/** How another computer answers this one's unlink. */
type Answer = "unreachable" | "unlinks" | "already_removed";

/** Real time: the work under test is forked, and these suites run on the test clock. */
const wallClockSleep = (durationMs: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, durationMs)));

const eventually = <E, R>(check: Effect.Effect<boolean, E, R>, what: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (yield* check) return;
      yield* wallClockSleep(20);
    }
    return yield* Effect.die(new Error(`Timed out waiting until ${what}.`));
  });

/**
 * This computer ("Mac"): its real links, devices and keys on one database,
 * and the real link client, except that an unlink reaches the other computers
 * as `answers` says (each records what it was told).
 */
const makeComputer = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const base = Layer.mergeAll(
    ComputerLinkRepositoryLive,
    RelayDeviceRepositoryLive,
    ServerSecretStoreLive,
  ).pipe(
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "computer-links-test-" })),
    Layer.provideMerge(ServerEnvironment.layerTest({ environmentId: MAC, label: "Mac" })),
  );
  const context = yield* Layer.buildWithScope(base, scope);
  const realClient = Context.get(
    yield* Layer.buildWithScope(
      ComputerLinkClientLive.pipe(Layer.provide(Layer.succeedContext(context))),
      scope,
    ),
    ComputerLinkClient,
  );

  const answers = new Map<string, Answer>();
  /** Whether a computer, asked over this computer's own link, still takes it. */
  const takesLinkBack = new Map<string, boolean>([["takes", true]]);
  const told: Array<{
    readonly linkId: string;
    readonly input: PeerUnlinkInput;
    readonly bypassHold?: boolean;
  }> = [];
  const dropped: Array<{ readonly deviceId: string; readonly stopRunning: boolean }> = [];
  const revoked: Array<string> = [];
  /** Links whose agents lost what they were allowed to read here. */
  const readsDropped: Array<string> = [];
  /** The anonymous counts. */
  const counted: Array<readonly [string, Readonly<Record<string, unknown>> | undefined]> = [];
  /** Links whose unlink still owes stops. */
  const owed = new Set<string>();
  /** What the next drains do: wait for a signal first, or fall short. */
  const dropPlan: Array<{ readonly wait?: Deferred.Deferred<void>; readonly fail?: string }> = [];
  /** Per link, whether the other computer still takes it (else per computer, takesLinkBack). */
  const takesLink = new Map<string, boolean>();
  /** The next unlinks the other computer hears wait for these first. */
  const unlinkHolds: Array<Deferred.Deferred<void>> = [];

  /** Another computer, asked over this computer's link: it answers, or refuses the link. */
  const describeAs = (environmentId: string) =>
    takesLinkBack.get(environmentId) === true
      ? Effect.succeed({} as PeerDescriptor)
      : Effect.fail(
          new ComputerLinkUnavailableError({
            environmentId,
            detail: "It removed this computer's link.",
            revoked: true,
          }),
        );
  const client = {
    ...realClient,
    describe: (environmentId: EnvironmentId) => describeAs(environmentId),
    describeOver: (linkId: ComputerLinkId) =>
      Context.get(context, ComputerLinkRepository)
        .get(linkId)
        .pipe(
          Effect.orDie,
          Effect.flatMap((found) => {
            const answer = takesLink.get(linkId);
            return answer === undefined
              ? describeAs(Option.getOrThrow(found).remoteEnvironmentId)
              : describeAs(answer ? "takes" : "refuses");
          }),
        ),
    unlinkPeer: (
      linkId: ComputerLinkId,
      input: PeerUnlinkInput,
      options?: { readonly bypassHold?: boolean },
    ) =>
      Effect.suspend((): Effect.Effect<void, PeerRpcError | ComputerLinkUnavailableError> => {
        told.push({
          linkId,
          input,
          ...(options?.bypassHold === undefined ? {} : { bypassHold: options.bypassHold }),
        });
        const hold = unlinkHolds.shift();
        return hold === undefined
          ? answer(linkId)
          : Deferred.await(hold).pipe(Effect.andThen(answer(linkId)));
      }),
  };
  /** How another computer answers this one's unlink of a link. */
  function answer(
    linkId: ComputerLinkId,
  ): Effect.Effect<void, PeerRpcError | ComputerLinkUnavailableError> {
    switch (answers.get(linkId) ?? "unreachable") {
      case "unlinks":
        return Effect.void;
      case "already_removed":
        return Effect.fail(new PeerRpcError({ detail: PEER_LINK_REMOVED }));
      case "unreachable":
        return Effect.fail(
          new ComputerLinkUnavailableError({
            environmentId: "",
            detail: "The other computer didn't answer in time.",
            revoked: false,
          }),
        );
    }
  }
  const services = Layer.mergeAll(
    Layer.succeedContext(context),
    Layer.succeed(AnalyticsService, {
      record: (event, properties) => Effect.sync(() => void counted.push([event, properties])),
      flush: Effect.void,
    }),
    Layer.succeed(ComputerLinkClient, client),
    Layer.mock(RelayHost)({ admitDirect: () => null }),
    Layer.mock(SessionCredentialService)({
      cookieName: "threadlines_session",
      streamChanges: Stream.never,
      revoke: (sessionId) =>
        Effect.sync(() => {
          revoked.push(sessionId);
          return true;
        }),
    }),
    Layer.mock(LinkRequests)({
      pending: Effect.succeed([]),
      pendingChanges: Stream.empty,
      dropLink: (deviceId, options) =>
        Effect.gen(function* () {
          const step = dropPlan.shift();
          if (step?.wait !== undefined) yield* Deferred.await(step.wait);
          dropped.push({ deviceId, stopRunning: options?.stopRunning === true });
          if (step?.fail !== undefined) {
            return yield* new ComputerLinkError({ detail: step.fail });
          }
        }),
      oweDrain: (deviceId) =>
        Effect.sync(() => {
          owed.add(deviceId);
          return { generation: 0, since: AT };
        }),
      drainsOwed: Effect.sync(() =>
        [...owed].map((linkDeviceId) => ({ linkDeviceId, generation: 0, since: AT })),
      ),
      drainDone: (deviceId) => Effect.sync(() => void owed.delete(deviceId)),
    }),
    Layer.mock(ChatReadGate)({
      dropLink: (deviceId) => Effect.sync(() => void readsDropped.push(deviceId)),
    }),
    Layer.mock(LinkMoves)({
      pending: Effect.succeed([]),
      pendingChanges: Stream.empty,
      respond: () => Effect.succeed(false),
      dropLink: () => Effect.void,
    }),
  );
  /** Starts this computer's link service; booting again is a restart. */
  const boot = Effect.map(
    Layer.buildWithScope(ComputerLinksLive.pipe(Layer.provide(services)), scope),
    (built) => Context.get(built, ComputerLinks),
  );

  const repo = Context.get(context, ComputerLinkRepository);
  const secrets = Context.get(context, ServerSecretStore);
  const devices = Context.get(context, RelayDeviceRepository);

  /** A link to another computer, with its keys, as linking leaves it. */
  const addLink = (row: ComputerLinkRow) =>
    Effect.gen(function* () {
      yield* repo.insert(row);
      yield* secrets.set(computerLinkSecretName(row.linkId), new TextEncoder().encode("keys"));
    });
  const hasLink = (linkId: ComputerLinkId) => Effect.map(repo.get(linkId), Option.isSome);
  /** Another computer's link to this one (its device here), as linking leaves it. */
  const addInboundLink = (input: {
    readonly deviceId: string;
    readonly environmentId: EnvironmentId;
    readonly pinned?: boolean;
    readonly createdAt?: string;
  }) =>
    Effect.gen(function* () {
      const sessionId = AuthSessionId.make(`session-${input.deviceId}`);
      yield* devices.insertApproving({
        deviceId: input.deviceId,
        requestId: `pairing-${input.deviceId}`,
        relayOrigin: "http://relay.test",
        label: input.deviceId,
        kind: "computer",
        platform: null,
        devicePublicKey: "key",
        grant: "peer",
        linkEnvironmentId: input.pinned === false ? null : input.environmentId,
        now: input.createdAt ?? AT,
      });
      yield* devices.transition({
        deviceId: input.deviceId,
        from: ["approving"],
        to: "active",
        now: AT,
      });
      yield* devices.setSession({ deviceId: input.deviceId, sessionId, now: AT });
      if (input.pinned === false) {
        yield* devices.touchLink({
          deviceId: input.deviceId,
          environmentId: input.environmentId,
          now: AT,
        });
      }
      return sessionId;
    });
  const hasKeys = (linkId: ComputerLinkId) =>
    Effect.map(secrets.get(computerLinkSecretName(linkId)), (bytes) => bytes !== null);

  return {
    context,
    services,
    client,
    repo,
    devices,
    answers,
    takesLinkBack,
    told,
    dropped,
    revoked,
    readsDropped,
    counted,
    owed,
    dropPlan,
    takesLink,
    unlinkHolds,
    boot,
    addLink,
    addInboundLink,
    hasLink,
    hasKeys,
  };
});

it.layer(NodeServices.layer)("ComputerLinks unlink", (it) => {
  it.effect(
    "an unlink the other computer can't hear yet stays pending, and finishes once it answers or turns out to have removed the link",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        const links = yield* computer.boot;
        const windows = outboundLink(
          "link-windows",
          EnvironmentId.make("env-windows"),
          "Windows PC",
        );
        const linux = outboundLink("link-linux", EnvironmentId.make("env-linux"), "Linux box");
        yield* computer.addLink(windows);
        yield* computer.addLink(linux);

        for (const row of [windows, linux]) {
          const result = yield* links.remove({ direction: "outbound", linkId: row.linkId });
          assert.equal(result.otherComputer, "pending");
          // Kept, with its keys, to tell the other computer later.
          assert.equal(Option.getOrThrow(yield* computer.repo.get(row.linkId)).state, "unlinking");
          assert.isTrue(yield* computer.hasKeys(row.linkId));
        }
        const listed = (yield* links.snapshot).outbound.find(
          (link) => link.linkId === windows.linkId,
        );
        assert.equal(listed?.state, "unlinking");
        assert.equal(listed?.connection, "offline");
        // Nothing new goes over it: the outbox hears it was unlinked, and
        // settles what it still had open there.
        const refused = yield* Effect.flip(
          computer.client.withPeer(windows.remoteEnvironmentId, () => Effect.void),
        );
        assert.equal(refused._tag, "ComputerLinkUnavailableError");
        if (refused._tag === "ComputerLinkUnavailableError") {
          assert.isTrue(refused.revoked);
          assert.equal(refused.detail, "This computer unlinked Windows PC.");
        }

        // Windows PC answers next time; Linux box had already removed the link.
        computer.answers.set(windows.linkId, "unlinks");
        computer.answers.set(linux.linkId, "already_removed");
        yield* TestClock.adjust(UNLINK_RETRY_EVERY);
        // Each goes with its keys (the keys go a moment after the row).
        yield* eventually(
          Effect.map(
            Effect.all([
              computer.hasLink(windows.linkId),
              computer.hasLink(linux.linkId),
              computer.hasKeys(windows.linkId),
              computer.hasKeys(linux.linkId),
            ]),
            (left) => left.every((has) => !has),
          ),
          "both unlinks finish",
        );
        assert.deepEqual((yield* links.snapshot).outbound, []);
        // Every try asked for the whole unlink: stop its work there, and
        // forget that computer's own link back. Background retries respect holds
        // instead of bypassing backoff every minute.
        assert.isTrue(
          computer.told.every(
            (call) => call.input.stopRunning === true && call.input.reverse === true,
          ),
        );
        assert.isTrue(computer.told.slice(0, 2).every((call) => call.bypassHold === undefined));
        assert.isTrue(computer.told.slice(2).every((call) => call.bypassHold === false));
      }),
  );

  it.effect(
    "an unlink is confirmed at once when the other computer hears it, or when its halves are already gone",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        const links = yield* computer.boot;
        const heard = outboundLink("link-heard", EnvironmentId.make("env-a"), "A");
        const appRemoved = outboundLink("link-app-removed", EnvironmentId.make("env-b"), "B");
        const removedThere = {
          ...outboundLink("link-revoked", EnvironmentId.make("env-c"), "C"),
          state: "revoked" as const,
        };
        for (const row of [heard, appRemoved, removedThere]) yield* computer.addLink(row);
        computer.answers.set(heard.linkId, "unlinks");

        const results = [
          yield* links.remove({ direction: "outbound", linkId: heard.linkId }),
          yield* links.remove({
            direction: "outbound",
            linkId: appRemoved.linkId,
            otherHalfRemoved: true,
          }),
          yield* links.remove({ direction: "outbound", linkId: removedThere.linkId }),
        ];
        assert.deepEqual(
          results.map((result) => result.otherComputer),
          ["confirmed", "confirmed", "confirmed"],
        );
        for (const row of [heard, appRemoved, removedThere]) {
          assert.isFalse(yield* computer.hasLink(row.linkId));
          assert.isFalse(yield* computer.hasKeys(row.linkId));
        }
        // Only the one whose other half was still there was told.
        assert.deepEqual(
          computer.told.map((call) => call.linkId),
          [heard.linkId],
        );
      }),
  );

  it.effect("a link an earlier run left unlinking is finished when the server starts", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      const windows = {
        ...outboundLink("link-windows", EnvironmentId.make("env-windows"), "Windows PC"),
        state: "unlinking" as const,
      };
      yield* computer.addLink(windows);
      computer.answers.set(windows.linkId, "unlinks");
      yield* computer.boot;
      yield* eventually(
        Effect.map(computer.hasLink(windows.linkId), (has) => !has),
        "the unlink finishes",
      );
    }),
  );

  it.effect(
    "peer.unlink with reverse stops what the link started, and drops the link back only once that computer refuses it",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        const links = yield* computer.boot;
        // Windows PC links to this computer (its device here), and this
        // computer links back to it; a link to another computer stays.
        const windowsId = EnvironmentId.make("env-windows");
        const session = yield* computer.addInboundLink({
          deviceId: "device-windows",
          environmentId: windowsId,
        });
        const back = outboundLink("link-back", windowsId, "Windows PC");
        // A newer link back, made since: Windows PC takes that one.
        const replacement = {
          ...outboundLink("link-back-new", windowsId, "Windows PC"),
          createdAt: "2026-10-21T11:00:00.000Z",
        };
        computer.takesLink.set(replacement.linkId, true);
        const linuxId = EnvironmentId.make("env-linux");
        const other = outboundLink("link-linux", linuxId, "Linux box");
        yield* computer.addLink(back);
        yield* computer.addLink(replacement);
        yield* computer.addLink(other);
        // Linux box still takes this computer's link: a peer naming it can't end that.
        computer.takesLinkBack.set(linuxId, true);
        // Settings tells this link's row by its session, never by its name.
        assert.equal((yield* links.snapshot).inbound[0]?.sessionId, session);

        const peer = yield* RpcTest.makeClient(PeerRpcGroup).pipe(
          Effect.provide(
            makePeerRpcLayer({ sessionId: session, deviceId: "device-windows" }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  computer.services,
                  Layer.succeed(ComputerLinks, links),
                  Layer.mock(ProviderRegistry)({}),
                  Layer.mock(ServerSettingsService)({}),
                  Layer.mock(ProjectionSnapshotQuery)({}),
                  Layer.mock(RepositoryIdentityResolver)({}),
                ),
              ),
            ),
          ),
        );
        yield* peer["peer.unlink"]({ stopRunning: true, reverse: true });

        // Its access went off before the drain, and a second drain after its
        // session ended catches work that got past the first.
        assert.deepEqual(computer.dropped, [
          { deviceId: "device-windows", stopRunning: true },
          { deviceId: "device-windows", stopRunning: true },
        ]);
        const device = yield* computer.devices.getDevice("device-windows");
        assert.equal(Option.getOrThrow(device).linkAccess, "off");
        assert.deepEqual(computer.revoked, [session]);
        // The last pass found nothing at work: nothing more is owed.
        assert.equal(computer.owed.size, 0);
        // Windows PC refuses this computer's link back: it goes, keys and all.
        yield* eventually(
          Effect.map(computer.hasLink(back.linkId), (has) => !has),
          "the link back to Windows PC is dropped",
        );
        yield* eventually(
          Effect.map(computer.hasKeys(back.linkId), (has) => !has),
          "its keys are removed",
        );
        // Each link back is judged by its own answer: the one it takes stays.
        assert.isTrue(yield* computer.hasLink(replacement.linkId));
        assert.isTrue(yield* computer.hasLink(other.linkId));
        // Windows PC's side is gone already: nothing was sent back.
        assert.deepEqual(computer.told, []);

        // A peer claiming to be Linux box can't make this computer drop its
        // link there: Linux box still takes it.
        yield* computer.devices.touchLink({
          deviceId: "device-windows",
          environmentId: linuxId,
          now: AT,
        });
        yield* links
          .unlinkedByPeer({
            deviceId: "device-windows",
            sessionId: session,
            stopRunning: false,
            reverseTo: linuxId,
          })
          .pipe(Effect.ignore, Effect.forkChild);
        yield* wallClockSleep(100);
        yield* TestClock.adjust(Duration.seconds(5));
        yield* wallClockSleep(100);
        assert.isTrue(yield* computer.hasLink(other.linkId));
      }),
  );

  it.effect(
    "an unlink a peer asks for finishes though its call is cut off, and stops it couldn't finish stay owed",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        const links = yield* computer.boot;
        const session = yield* computer.addInboundLink({
          deviceId: "device-windows",
          environmentId: EnvironmentId.make("env-windows"),
        });
        const release = yield* Deferred.make<void>();
        computer.dropPlan.push(
          { wait: release },
          { fail: "Mac couldn't stop everything the link started. Try again." },
        );
        const call = yield* links
          .unlinkedByPeer({
            deviceId: "device-windows",
            sessionId: session,
            stopRunning: true,
            reverseTo: null,
          })
          .pipe(Effect.forkChild);
        yield* wallClockSleep(20);
        // Ending its session closes the connection the call came over.
        yield* Fiber.interrupt(call);
        yield* Deferred.succeed(release, undefined);
        yield* eventually(
          Effect.sync(() => computer.dropped.length === 2),
          "both passes run all the same",
        );
        assert.deepEqual(computer.revoked, [session]);
        // The last pass fell short: the stops stay owed, to be tried again.
        assert.isTrue(computer.owed.has("device-windows"));
      }),
  );

  it.effect(
    "a settings change waits for an unlink under way, and can't turn its link back on after",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        const links = yield* computer.boot;
        yield* computer.addInboundLink({
          deviceId: "device-windows",
          environmentId: EnvironmentId.make("env-windows"),
        });
        yield* links.setAccess(
          { deviceId: "device-windows", readAccess: "allowed" },
          { mayLoosenReading: true },
        );
        const release = yield* Deferred.make<void>();
        // The first pass is slow; the one after the session ends falls short.
        computer.dropPlan.push(
          { wait: release },
          { fail: "Mac couldn't stop everything the link started. Try again." },
        );
        const unlinking = yield* Effect.forkChild(
          links.remove({ direction: "inbound", deviceId: "device-windows", stopRunning: true }),
        );
        yield* wallClockSleep(20);
        const changing = yield* Effect.forkChild(
          Effect.flip(
            links.setAccess(
              { deviceId: "device-windows", access: "allowed" },
              { mayLoosenReading: true },
            ),
          ),
        );
        yield* wallClockSleep(50);
        // The unlink turned it off and is stopping what it started: it stays off.
        const during = Option.getOrThrow(yield* computer.devices.getDevice("device-windows"));
        assert.equal(during.linkAccess, "off");
        // Reading too, which the user had set to need no asking.
        assert.equal(linkReadAccess(during), "off");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(unlinking);
        // The unlink still owes a pass: the link isn't turned back on.
        const refused = yield* Fiber.join(changing);
        assert.equal(refused.detail, "That link is being unlinked.");
        const after = Option.getOrThrow(yield* computer.devices.getDevice("device-windows"));
        assert.equal(after.linkAccess, "off");
        assert.isTrue(computer.owed.has("device-windows"));
      }),
  );

  it.effect("only an app agents can't use opens a link's reading, and any app closes it", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      const links = yield* computer.boot;
      const deviceId = "device-windows";
      yield* computer.addInboundLink({
        deviceId,
        environmentId: EnvironmentId.make("env-windows"),
      });
      const browser = { mayLoosenReading: false };
      const readAccess = Effect.map(computer.devices.getDevice(deviceId), (row) =>
        linkReadAccess(Option.getOrThrow(row)),
      );

      // Until it is chosen, reading follows a link turned off for work, but a
      // browser that turns that back on doesn't open reading with it.
      yield* links.setAccess({ deviceId, access: "off" }, browser);
      assert.equal(yield* readAccess, "off");
      yield* links.setAccess({ deviceId, access: "ask" }, browser);
      assert.equal(yield* readAccess, "off");
      yield* links.setAccess({ deviceId, readAccess: "ask" }, { mayLoosenReading: true });
      computer.readsDropped.length = 0;

      const refused = yield* Effect.flip(
        links.setAccess({ deviceId, readAccess: "allowed", access: "allowed" }, browser),
      );
      assert.equal(refused.detail, ALLOW_FROM_ANOTHER_APP);
      assert.equal(yield* readAccess, "ask");
      yield* links.setAccess({ deviceId, readAccess: "allowed" }, { mayLoosenReading: true });
      assert.equal(yield* readAccess, "allowed");
      assert.deepEqual(computer.readsDropped, []);

      // Off ends what was allowed, and the browser that turned it off can't turn it back on.
      const off = yield* links.setAccess({ deviceId, readAccess: "off" }, browser);
      assert.equal(off.readAccess, "off");
      assert.deepEqual(computer.readsDropped, [deviceId]);
      yield* Effect.flip(links.setAccess({ deviceId, readAccess: "ask" }, browser));
      assert.equal(yield* readAccess, "off");
      // What agents may start there is a setting of its own.
      yield* links.setAccess({ deviceId, access: "allowed" }, browser);
      assert.equal(yield* readAccess, "off");
    }),
  );

  it.effect("an unlink cut off before it ended the link's session is finished on its own", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      const session = yield* computer.addInboundLink({
        deviceId: "device-windows",
        environmentId: EnvironmentId.make("env-windows"),
      });
      // The previous process turned the link off and owed its pass, then stopped.
      yield* computer.devices.setLinkSettings({
        deviceId: "device-windows",
        access: "off",
        now: AT,
      });
      computer.owed.add("device-windows");
      yield* computer.boot;
      yield* eventually(
        Effect.sync(() => computer.revoked.length === 1 && computer.owed.size === 0),
        "the unlink finishes",
      );
      assert.deepEqual(computer.revoked, [session]);
      assert.deepEqual(computer.dropped, [
        { deviceId: "device-windows", stopRunning: true },
        { deviceId: "device-windows", stopRunning: true },
      ]);
    }),
  );

  it.effect(
    "a computer's link, once used, ends its older links here, and a newer one only once abandoned",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        const links = yield* computer.boot;
        const windowsId = EnvironmentId.make("env-windows");
        yield* computer.addInboundLink({
          deviceId: "device-old",
          environmentId: windowsId,
          createdAt: "1969-12-31T22:00:00.000Z",
        });
        // An older link that only says it is Windows PC.
        yield* computer.addInboundLink({
          deviceId: "device-says-windows",
          environmentId: windowsId,
          pinned: false,
          createdAt: "1969-12-31T22:30:00.000Z",
        });
        yield* computer.addInboundLink({
          deviceId: "device-linux",
          environmentId: EnvironmentId.make("env-linux"),
          createdAt: "1969-12-31T21:00:00.000Z",
        });
        yield* computer.addInboundLink({
          deviceId: "device-current",
          environmentId: windowsId,
          createdAt: "1969-12-31T23:00:00.000Z",
        });
        // Made after it, never used, long ago: Windows PC stopped while making it.
        yield* computer.addInboundLink({
          deviceId: "device-abandoned",
          environmentId: windowsId,
          createdAt: "1969-12-31T23:30:00.000Z",
        });
        // Being made right now: newer than the one in use.
        yield* computer.addInboundLink({
          deviceId: "device-newest",
          environmentId: windowsId,
          createdAt: "1969-12-31T23:55:00.000Z",
        });
        // On the test clock it is now 1970-01-01T00:00:00Z.
        const linkOf = (deviceId: string) =>
          Effect.map(computer.devices.getDevice(deviceId), (row) =>
            peerLinkOf(Option.getOrThrow(row)),
          );

        // A link whose computer isn't confirmed proves nothing: it ends nothing.
        yield* links.linkInUse(yield* linkOf("device-says-windows"));
        assert.deepEqual(computer.revoked, []);

        yield* links.linkInUse(yield* linkOf("device-current"));
        assert.deepEqual(computer.revoked, [
          AuthSessionId.make("session-device-old"),
          AuthSessionId.make("session-device-says-windows"),
          AuthSessionId.make("session-device-abandoned"),
        ]);
        // Ended as a removal, not an unlink: what they started isn't stopped.
        assert.deepEqual(computer.dropped, [
          { deviceId: "device-old", stopRunning: false },
          { deviceId: "device-says-windows", stopRunning: false },
          { deviceId: "device-abandoned", stopRunning: false },
        ]);
      }),
  );

  it.effect("a new link waits for an earlier unlink of that computer to finish", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      const links = yield* computer.boot;
      const old = {
        ...outboundLink("link-old", EnvironmentId.make("env-windows"), "Windows PC"),
        state: "unlinking" as const,
      };
      yield* computer.addLink(old);
      const invite: ComputerLinkInvite = {
        hostId: RelayHostId.make("8911ad8a-f546-45e5-a2e8-7a6a8adfc65c"),
        relayOrigin: "http://127.0.0.1:1",
        inviteId: RelayInviteId.make("invite-1"),
        inviteSecret: "secret",
        hostPublicKey: "key",
        directOrigins: [],
        environmentId: old.remoteEnvironmentId,
        label: "Windows PC",
        expiresAt: AT,
      };
      const waiting = yield* Effect.flip(links.accept(invite));
      assert.equal(
        waiting.detail,
        "Couldn't reach Windows PC to finish unlinking it first. Try again.",
      );
      // Nothing was claimed, and the unlink is still pending.
      assert.equal(Option.getOrThrow(yield* computer.repo.get(old.linkId)).state, "unlinking");

      // It hears the unlink this time: the old link goes, then the invite is claimed.
      computer.answers.set(old.linkId, "unlinks");
      const claimed = yield* Effect.flip(links.accept(invite));
      assert.isFalse(yield* computer.hasLink(old.linkId));
      assert.notEqual(claimed.detail, waiting.detail);
    }),
  );

  it.effect(
    "changes to this computer's links to one computer wait for each other: linking, linking again, unlinking",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        const links = yield* computer.boot;
        const windowsId = EnvironmentId.make("env-windows");
        const old = {
          ...outboundLink("link-old", windowsId, "Windows PC"),
          state: "unlinking" as const,
        };
        const current = outboundLink("link-current", windowsId, "Windows PC");
        yield* computer.addLink(old);
        yield* computer.addLink(current);
        const invite: ComputerLinkInvite = {
          hostId: RelayHostId.make("8911ad8a-f546-45e5-a2e8-7a6a8adfc65c"),
          relayOrigin: "http://127.0.0.1:1",
          inviteId: RelayInviteId.make("invite-1"),
          inviteSecret: "secret",
          hostPublicKey: "key",
          directOrigins: [],
          environmentId: windowsId,
          label: "Windows PC",
          expiresAt: AT,
        };
        // The startup retry of the earlier unlink has had its turn.
        yield* wallClockSleep(50);
        const before = computer.told.length;
        // The first link being made waits on Windows PC hearing the earlier unlink.
        const heard = yield* Deferred.make<void>();
        computer.unlinkHolds.push(heard);
        const first = yield* Effect.forkChild(Effect.flip(links.accept(invite)));
        yield* wallClockSleep(50);
        const second = yield* Effect.forkChild(Effect.flip(links.accept(invite)));
        const unlink = yield* Effect.forkChild(
          links.remove({ direction: "outbound", linkId: current.linkId }),
        );
        yield* wallClockSleep(100);
        // Neither the second link nor the unlink has started meanwhile.
        assert.deepEqual(
          computer.told.slice(before).map((call) => call.linkId),
          [old.linkId],
        );
        assert.isTrue(yield* computer.hasLink(current.linkId));

        yield* Deferred.succeed(heard, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        const removed = yield* Fiber.join(unlink);
        // The unlink told Windows PC itself: it found the link where it was.
        assert.equal(removed.otherComputer, "pending");
        assert.isTrue(computer.told.some((call) => call.linkId === current.linkId));
      }),
  );

  it.effect("a late write never brings back a link that is unlinking or was removed there", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      const unlinking = {
        ...outboundLink("link-unlinking", EnvironmentId.make("env-a"), "A"),
        state: "unlinking" as const,
      };
      const removed = {
        ...outboundLink("link-removed", EnvironmentId.make("env-b"), "B"),
        state: "revoked" as const,
      };
      yield* computer.addLink(unlinking);
      yield* computer.addLink(removed);
      // A link's first connection failing late, or a reconnect landing late.
      yield* computer.repo.update({
        linkId: unlinking.linkId,
        state: "failed",
        lastError: "It didn't answer.",
      });
      yield* computer.repo.update({ linkId: removed.linkId, state: "active" });
      assert.equal(
        Option.getOrThrow(yield* computer.repo.get(unlinking.linkId)).state,
        "unlinking",
      );
      assert.equal(Option.getOrThrow(yield* computer.repo.get(removed.linkId)).state, "revoked");
    }),
  );
});

it.layer(NodeServices.layer)("ComputerLinks names", (it) => {
  it.effect(
    "a linked computer's new name reaches both halves held for it, and an unconfirmed one names only its own link",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        const links = yield* computer.boot;
        const windows = EnvironmentId.make("env-windows");
        yield* computer.addLink(outboundLink("link-windows", windows, "Wilfredo"));
        yield* computer.addInboundLink({ deviceId: "device-windows", environmentId: windows });
        yield* computer.addInboundLink({
          deviceId: "device-unconfirmed",
          environmentId: windows,
          pinned: false,
        });

        // It called with its new name.
        yield* links.noteRemoteLabel({
          deviceId: "device-windows",
          environmentId: windows,
          label: "Windows PC",
        });
        // A link the invite never confirmed says it's that computer too.
        yield* links.noteRemoteLabel({
          deviceId: "device-unconfirmed",
          environmentId: null,
          label: "Not Windows",
        });

        const snapshot = yield* links.snapshot;
        assert.deepEqual(
          snapshot.outbound.map((link) => link.remoteLabel),
          ["Windows PC"],
        );
        assert.deepEqual(
          Object.fromEntries(snapshot.inbound.map((link) => [link.deviceId, link.label])),
          { "device-windows": "Windows PC", "device-unconfirmed": "Not Windows" },
        );
      }),
  );

  it.effect("counts each unlink once per direction, and only the permissions that changed", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(AT) + 2 * 3_600_000);
      const computer = yield* makeComputer;
      const links = yield* computer.boot;
      const windowsId = EnvironmentId.make("env-windows");
      const back = { ...outboundLink("link-back", windowsId, "Windows PC"), createdAt: AT };
      const linux = {
        ...outboundLink("link-linux", EnvironmentId.make("env-linux"), "Linux box"),
        createdAt: AT,
      };
      yield* computer.addLink(back);
      yield* computer.addLink(linux);
      const session = yield* computer.addInboundLink({
        deviceId: "device-windows",
        environmentId: windowsId,
      });

      const app = { mayLoosenReading: true };
      const deviceId = "device-windows";
      yield* links.setAccess({ deviceId, access: "ask" }, app);
      yield* links.setAccess({ deviceId, access: "allowed", readAccess: "ask" }, app);
      assert.deepEqual(computer.counted.splice(0), [
        ["fleet.link.access_changed", { access: "allowed" }],
      ]);

      // Linux box is off: counted as the unlink begins, and not again when it
      // is asked for twice at once, once more later, or heard.
      const unlinkLinux = links.remove({ direction: "outbound", linkId: linux.linkId });
      yield* Effect.all([unlinkLinux, unlinkLinux], { concurrency: "unbounded" });
      yield* unlinkLinux;
      computer.answers.set(linux.linkId, "unlinks");
      yield* TestClock.adjust(UNLINK_RETRY_EVERY);
      yield* eventually(
        Effect.map(computer.hasLink(linux.linkId), (has) => !has),
        "the unlink finishes",
      );
      // Windows PC unlinks both ways.
      yield* links.unlinkedByPeer({
        deviceId,
        sessionId: session,
        stopRunning: true,
        reverseTo: windowsId,
      });
      yield* eventually(
        Effect.sync(() => computer.counted.length >= 3),
        "the link back is counted",
      );
      assert.deepEqual(computer.counted, [
        [
          "fleet.link.removed",
          {
            direction: "outbound",
            removedFrom: "this_computer",
            linkAge: "under_1d",
            otherComputer: "pending",
          },
        ],
        [
          "fleet.link.removed",
          { direction: "inbound", removedFrom: "other_computer", linkAge: "under_1d" },
        ],
        [
          "fleet.link.removed",
          {
            direction: "outbound",
            removedFrom: "other_computer",
            linkAge: "under_1d",
            otherComputer: "confirmed",
          },
        ],
      ]);
    }),
  );

  it.effect("aggregates anonymous Fleet screen views per client kind and place", () =>
    Effect.gen(function* () {
      const recorded: Array<{
        readonly event: string;
        readonly properties: Readonly<Record<string, unknown>> | undefined;
      }> = [];
      const childScope = yield* Scope.make();
      const computer = yield* makeComputer;
      const analyticsLayer = Layer.succeed(AnalyticsService, {
        record: (event, properties) =>
          Effect.sync(() => {
            recorded.push({ event, properties });
          }),
        flush: Effect.void,
        consent: {
          isEnabledSync: () => true,
          onDisabled: () => () => {},
        },
      });
      const built = yield* Layer.buildWithScope(
        ComputerLinksLive.pipe(Layer.provide(Layer.mergeAll(computer.services, analyticsLayer))),
        childScope,
      );
      const links = Context.get(built, ComputerLinks);
      yield* links.noteFleetViewed({ clientKind: "computer", clientPlace: "here" });
      yield* links.noteFleetViewed({ clientKind: "computer", clientPlace: "here" });
      yield* links.noteFleetViewed({ clientKind: "phone", clientPlace: "elsewhere" });
      yield* Scope.close(childScope, Exit.void);

      assert.deepEqual(recorded, [
        {
          event: "fleet.screen.viewed",
          properties: { clientKind: "computer", clientPlace: "here", count: 2 },
        },
        {
          event: "fleet.screen.viewed",
          properties: { clientKind: "phone", clientPlace: "elsewhere", count: 1 },
        },
      ]);
    }),
  );
});
