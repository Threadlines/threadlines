import * as Http from "node:http";
import type { AddressInfo } from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { WebSocketServer } from "@effect/platform-node/NodeWS";
import { assert, describe, it } from "@effect/vitest";
import {
  ComputerLinkId,
  EnvironmentId,
  type PeerDescriptor,
  RELAY_CLOSE_CODE_ACCESS_REMOVED,
  RELAY_CLOSE_CODE_HOST_OFFLINE,
  RELAY_WEBSOCKET_PROTOCOL,
} from "@threadlines/contracts";
import { generateStoredKeyPair } from "@threadlines/shared/relaySecure";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { vi } from "vitest";

import { ServerSecretStoreLive } from "../auth/Layers/ServerSecretStore.ts";
import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import type { RepositoryIdentityResolverShape } from "../project/Services/RepositoryIdentityResolver.ts";
import {
  ComputerLinkClient,
  ComputerLinkClientLive,
  computerLinkSecretName,
  ComputerLinkUnavailableError,
  encodeComputerLinkSecrets,
} from "./ComputerLinkClient.ts";
import {
  ComputerLinkRepository,
  ComputerLinkRepositoryLive,
  type ComputerLinkRow,
} from "./ComputerLinkRepository.ts";
import { makeThreadToolLinks } from "./threadToolLinks.ts";

const AT = "2026-12-12T10:00:00.000Z";
const MAC = EnvironmentId.make("env-mac");

type RelayBehavior =
  | {
      readonly kind: "close";
      readonly code: number;
      readonly reason: string;
      readonly delayMs?: number;
    }
  | { readonly kind: "hold" };

interface FakeRelay {
  readonly origin: string;
  readonly dialsByHost: Map<string, number>;
  readonly connected: (hostId: string) => Effect.Effect<void>;
  readonly setBehavior: (hostId: string, behavior: RelayBehavior) => void;
}

const startFakeRelay = (defaultBehavior: RelayBehavior) =>
  Effect.acquireRelease(
    Effect.callback<FakeRelay & { readonly close: () => void }>((resume) => {
      const behaviors = new Map<string, RelayBehavior>();
      const dialsByHost = new Map<string, number>();
      const connectedWaiters = new Map<string, Array<() => void>>();
      const server = Http.createServer((_req, res) => {
        res.writeHead(404).end();
      });
      const sockets = new WebSocketServer({
        noServer: true,
        handleProtocols: () => RELAY_WEBSOCKET_PROTOCOL,
      });
      server.on("upgrade", (request, socket, head) => {
        const match = /\/v2\/hosts\/([^/]+)\/devices\//.exec(request.url ?? "");
        const hostId = match ? decodeURIComponent(match[1]!) : "unknown";
        dialsByHost.set(hostId, (dialsByHost.get(hostId) ?? 0) + 1);
        sockets.handleUpgrade(request, socket, head, (ws) => {
          const waiters = connectedWaiters.get(hostId);
          if (waiters) {
            connectedWaiters.delete(hostId);
            for (const notify of waiters) notify();
          }
          const behavior = behaviors.get(hostId) ?? defaultBehavior;
          if (behavior.kind === "close") {
            const delayMs = behavior.delayMs ?? 25;
            setTimeout(() => {
              if (ws.readyState === ws.OPEN) {
                ws.close(behavior.code, behavior.reason);
              }
            }, delayMs);
          }
        });
      });
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as AddressInfo;
        resume(
          Effect.succeed({
            origin: `http://127.0.0.1:${port}`,
            dialsByHost,
            connected: (hostId: string) =>
              Effect.callback<void>((done) => {
                if ((dialsByHost.get(hostId) ?? 0) > 0) {
                  done(Effect.void);
                  return;
                }
                const list = connectedWaiters.get(hostId) ?? [];
                list.push(() => done(Effect.void));
                connectedWaiters.set(hostId, list);
              }),
            setBehavior: (hostId: string, behavior: RelayBehavior) => {
              behaviors.set(hostId, behavior);
            },
            close: () => {
              for (const client of sockets.clients) client.terminate();
              sockets.close();
              server.closeAllConnections();
              server.close();
            },
          }),
        );
      });
    }),
    (relay) => Effect.sync(() => relay.close()),
  );

const makeHarness = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const base = Layer.mergeAll(ComputerLinkRepositoryLive, ServerSecretStoreLive).pipe(
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "computer-link-client-" })),
    Layer.provideMerge(ServerEnvironment.layerTest({ environmentId: MAC, label: "Mac" })),
  );
  const context = yield* Layer.buildWithScope(base, scope);
  const clientScope = yield* Scope.make();
  yield* Scope.addFinalizer(scope, Scope.close(clientScope, Exit.void));
  const client = Context.get(
    yield* Layer.buildWithScope(
      ComputerLinkClientLive.pipe(Layer.provide(Layer.succeedContext(context))),
      clientScope,
    ),
    ComputerLinkClient,
  );
  const repo = Context.get(context, ComputerLinkRepository);
  const secrets = Context.get(context, ServerSecretStore);

  const addLink = (input: {
    readonly linkId: string;
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly relayOrigin: string;
    readonly hostId?: string;
  }) =>
    Effect.gen(function* () {
      const deviceKey = yield* Effect.promise(() => generateStoredKeyPair());
      const hostKey = yield* Effect.promise(() => generateStoredKeyPair());
      const row: ComputerLinkRow = {
        linkId: ComputerLinkId.make(input.linkId),
        remoteEnvironmentId: input.environmentId,
        remoteLabel: input.label,
        remotePlatform: null,
        relayOrigin: input.relayOrigin,
        hostId: input.hostId ?? `host-${input.linkId}`,
        deviceId: `device-${input.linkId}`,
        hostPublicKey: hostKey.publicKey,
        directRoutes: [],
        state: "active",
        createdAt: AT,
        lastConnectedAt: null,
        lastError: null,
      };
      yield* repo.insert(row);
      yield* secrets.set(
        computerLinkSecretName(row.linkId),
        new TextEncoder().encode(
          encodeComputerLinkSecrets({
            deviceSecret: "secret-token",
            deviceKey,
          }),
        ),
      );
      return row;
    });

  return { client, clientScope, repo, addLink };
});

const stubIdentities = {} as RepositoryIdentityResolverShape;

const runLive = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, Logger.layer([], { mergeWithExisting: false })),
    ),
  );

describe("ComputerLinkClient offline and closed connections", () => {
  it.live(
    "turns an offline peer close into ComputerLinkUnavailableError so threadToolLinks.computers still lists healthy peers",
    () =>
      runLive(
        Effect.gen(function* () {
          const relay = yield* startFakeRelay({
            kind: "close",
            code: RELAY_CLOSE_CODE_HOST_OFFLINE,
            reason: "Offline PC is offline.",
            delayMs: 25,
          });
          const harness = yield* makeHarness;
          const offlineEnv = EnvironmentId.make("env-offline");
          const onlineEnv = EnvironmentId.make("env-online");
          yield* harness.addLink({
            linkId: "link-offline",
            environmentId: offlineEnv,
            label: "Offline PC",
            relayOrigin: relay.origin,
            hostId: "host-offline",
          });
          const link = yield* harness.addLink({
            linkId: "link-online",
            environmentId: onlineEnv,
            label: "Online PC",
            relayOrigin: relay.origin,
            hostId: "host-online",
          });

          // First call exercises the real relay close while peer.describe is in flight.
          const exit = yield* Effect.exit(harness.client.describe(offlineEnv));
          assert.isTrue(Exit.isFailure(exit));
          if (Exit.isFailure(exit)) {
            assert.isFalse(Cause.hasInterruptsOnly(exit.cause), "should not leak an interrupt");
            const error = Cause.findErrorOption(exit.cause);
            assert.isTrue(Option.isSome(error));
            if (Option.isSome(error)) {
              assert.instanceOf(error.value, ComputerLinkUnavailableError);
              assert.equal(error.value.environmentId, offlineEnv);
              assert.isFalse(error.value.revoked);
            }
          }

          // Now force a fresh dial alongside a healthy peer through makeThreadToolLinks().computers.
          const onlineDescriptor: PeerDescriptor = {
            environmentId: onlineEnv,
            label: "Online PC",
            platform: "win32",
            serverVersion: "0.14.2",
            access: "allowed",
            maxRuntimeMode: "full-access",
            directRoutes: [],
            agents: [],
            defaultAgent: null,
            projects: [],
          };
          const hybridClient = {
            ...harness.client,
            describe: (environmentId: EnvironmentId) =>
              environmentId === onlineEnv
                ? Effect.succeed(onlineDescriptor)
                : harness.client.describe(environmentId, { fresh: true }),
          };
          const links = makeThreadToolLinks({
            client: hybridClient,
            repo: harness.repo,
            identities: stubIdentities,
          });
          const before = relay.dialsByHost.get("host-offline");
          const online = yield* links.computer(onlineEnv);
          assert.equal(online?.deviceId, "device-link-online");
          assert.equal(relay.dialsByHost.get("host-offline"), before);

          const computers = yield* links.computers;
          const byId = new Map(computers.map((entry) => [entry.environmentId, entry]));
          assert.equal(byId.get(onlineEnv)?.reachable, true);
          assert.equal(byId.get(offlineEnv)?.reachable, false);
          assert.deepEqual(online, byId.get(onlineEnv));
          // A second link can survive a failed cleanup during relinking.
          const newer = ComputerLinkId.make("newer");
          yield* harness.repo.insert({
            ...link,
            linkId: newer,
            deviceId: "new-device",
            createdAt: "2026-12-13T10:00:00.000Z",
          });
          assert.deepEqual(yield* links.computer(onlineEnv), online);
          yield* harness.repo.update({ linkId: link.linkId, state: "revoked" });
          assert.equal((yield* links.computer(onlineEnv))?.deviceId, "new-device");
          yield* harness.repo.update({ linkId: newer, state: "unlinking" });
          assert.isUndefined(yield* links.computer(onlineEnv));
        }),
      ),
  );

  it.live("turns an offline peer close during peerStream into ComputerLinkUnavailableError", () =>
    runLive(
      Effect.gen(function* () {
        const relay = yield* startFakeRelay({
          kind: "close",
          code: RELAY_CLOSE_CODE_HOST_OFFLINE,
          reason: "Offline PC is offline.",
          delayMs: 25,
        });
        const harness = yield* makeHarness;
        const offlineEnv = EnvironmentId.make("env-stream-offline");
        yield* harness.addLink({
          linkId: "link-stream-offline",
          environmentId: offlineEnv,
          label: "Offline PC",
          relayOrigin: relay.origin,
        });

        const exit = yield* harness.client
          .peerStream(offlineEnv, (peer) => peer["peer.watch"]({ threads: [] }))
          .pipe(Stream.runDrain, Effect.exit);

        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          assert.isFalse(
            Cause.hasInterruptsOnly(exit.cause),
            "peerStream should not leak interrupt",
          );
          const error = Cause.findErrorOption(exit.cause);
          assert.isTrue(Option.isSome(error));
          if (Option.isSome(error)) {
            assert.instanceOf(error.value, ComputerLinkUnavailableError);
            assert.equal(error.value.environmentId, offlineEnv);
          }
        }
      }),
    ),
  );

  it.live("turns disconnect and access-removed closes into ComputerLinkUnavailableError", () =>
    runLive(
      Effect.gen(function* () {
        const relay = yield* startFakeRelay({ kind: "hold" });
        const harness = yield* makeHarness;
        const disconnectedEnv = EnvironmentId.make("env-disconnect");
        const revokedEnv = EnvironmentId.make("env-revoked");
        const disconnectRow = yield* harness.addLink({
          linkId: "link-disconnect",
          environmentId: disconnectedEnv,
          label: "Disconnected PC",
          relayOrigin: relay.origin,
          hostId: "host-disconnect",
        });
        const revokedRow = yield* harness.addLink({
          linkId: "link-revoked",
          environmentId: revokedEnv,
          label: "Revoked PC",
          relayOrigin: relay.origin,
          hostId: "host-revoked",
        });
        relay.setBehavior("host-revoked", {
          kind: "close",
          code: RELAY_CLOSE_CODE_ACCESS_REMOVED,
          reason: "Link removed.",
          delayMs: 25,
        });

        const fiber = yield* Effect.forkChild(harness.client.describe(disconnectedEnv));
        yield* relay.connected("host-disconnect");
        yield* harness.client.disconnect(disconnectRow.linkId);
        const disconnectExit = yield* Fiber.await(fiber);
        assert.isTrue(Exit.isFailure(disconnectExit));
        if (Exit.isFailure(disconnectExit)) {
          assert.isFalse(Cause.hasInterruptsOnly(disconnectExit.cause));
          const error = Cause.findErrorOption(disconnectExit.cause);
          assert.isTrue(Option.isSome(error));
          if (Option.isSome(error)) {
            assert.instanceOf(error.value, ComputerLinkUnavailableError);
          }
        }

        const revokedExit = yield* Effect.exit(harness.client.describe(revokedEnv));
        assert.isTrue(Exit.isFailure(revokedExit));
        if (Exit.isFailure(revokedExit)) {
          assert.isFalse(Cause.hasInterruptsOnly(revokedExit.cause));
          const error = Cause.findErrorOption(revokedExit.cause);
          assert.isTrue(Option.isSome(error));
          if (Option.isSome(error)) {
            assert.instanceOf(error.value, ComputerLinkUnavailableError);
          }
        }
        // `markRevoked` runs in a forked fiber on socket close; wait briefly for DB update.
        let revokedState: string | undefined;
        for (let i = 0; i < 40; i += 1) {
          const stored = yield* harness.repo.get(revokedRow.linkId);
          if (Option.isSome(stored) && stored.value.state === "revoked") {
            revokedState = stored.value.state;
            break;
          }
          yield* Effect.sleep(Duration.millis(15));
        }
        assert.equal(revokedState, "revoked");
      }),
    ),
  );

  it.live("preserves interruption when the client itself is disposed on shutdown", () =>
    runLive(
      Effect.gen(function* () {
        const relay = yield* startFakeRelay({ kind: "hold" });
        const harness = yield* makeHarness;
        const heldEnv = EnvironmentId.make("env-shutdown");
        const unlinkEnv = EnvironmentId.make("env-shutdown-unlink");
        yield* harness.addLink({
          linkId: "link-shutdown",
          environmentId: heldEnv,
          label: "Shutdown PC",
          relayOrigin: relay.origin,
          hostId: "host-shutdown",
        });
        const unlinkRow = yield* harness.addLink({
          linkId: "link-shutdown-unlink",
          environmentId: unlinkEnv,
          label: "Shutdown Unlink PC",
          relayOrigin: relay.origin,
          hostId: "host-shutdown-unlink",
        });

        const describeFiber = yield* Effect.forkChild(harness.client.describe(heldEnv));
        const unlinkFiber = yield* Effect.forkChild(
          harness.client.unlinkPeer(unlinkRow.linkId, {}),
        );
        yield* relay.connected("host-shutdown");
        yield* relay.connected("host-shutdown-unlink");
        yield* Scope.close(harness.clientScope, Exit.void);

        const describeExit = yield* Fiber.await(describeFiber);
        assert.isTrue(Exit.isFailure(describeExit));
        if (Exit.isFailure(describeExit)) {
          assert.isTrue(
            Cause.hasInterruptsOnly(describeExit.cause),
            "disposing the client scope should interrupt in-flight describe calls",
          );
        }

        const unlinkExit = yield* Fiber.await(unlinkFiber);
        assert.isTrue(Exit.isFailure(unlinkExit));
        if (Exit.isFailure(unlinkExit)) {
          assert.isTrue(
            Cause.hasInterruptsOnly(unlinkExit.cause),
            "disposing the client scope should interrupt in-flight unlinkPeer calls",
          );
        }
      }),
    ),
  );

  it.live("preserves caller timeout and Stream.interruptWhen interruptions", () =>
    runLive(
      Effect.gen(function* () {
        const relay = yield* startFakeRelay({ kind: "hold" });
        const harness = yield* makeHarness;
        const heldEnv = EnvironmentId.make("env-held");
        yield* harness.addLink({
          linkId: "link-held",
          environmentId: heldEnv,
          label: "Held PC",
          relayOrigin: relay.origin,
        });

        const timedOut = yield* harness.client
          .describe(heldEnv)
          .pipe(Effect.timeoutOption(Duration.millis(80)));
        assert.isTrue(Option.isNone(timedOut));

        const interruptedFiber = yield* Effect.forkChild(harness.client.describe(heldEnv));
        yield* Effect.sleep(Duration.millis(30));
        yield* Fiber.interrupt(interruptedFiber);
        const interruptedExit = yield* Fiber.await(interruptedFiber);
        assert.isTrue(Exit.isFailure(interruptedExit));
        if (Exit.isFailure(interruptedExit)) {
          assert.isTrue(Cause.hasInterruptsOnly(interruptedExit.cause));
        }

        const stop = yield* Deferred.make<void>();
        const streamFiber = yield* harness.client
          .peerStream(heldEnv, (peer) => peer["peer.watch"]({ threads: [] }))
          .pipe(Stream.interruptWhen(Deferred.await(stop)), Stream.runDrain, Effect.forkChild);
        yield* Effect.sleep(Duration.millis(40));
        yield* Deferred.succeed(stop, undefined);
        const streamExit = yield* Fiber.await(streamFiber);
        assert.isTrue(Exit.isSuccess(streamExit));
      }),
    ),
  );

  it.live("escalates offline hold backoff across retries instead of resetting to 30 seconds", () =>
    runLive(
      Effect.gen(function* () {
        let fakeNow = 1_000_000;
        const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
        try {
          const relay = yield* startFakeRelay({
            kind: "close",
            code: RELAY_CLOSE_CODE_HOST_OFFLINE,
            reason: "Offline PC is offline.",
            delayMs: 25,
          });
          const harness = yield* makeHarness;
          const offlineEnv = EnvironmentId.make("env-backoff");
          yield* harness.addLink({
            linkId: "link-backoff",
            environmentId: offlineEnv,
            label: "Backoff PC",
            relayOrigin: relay.origin,
            hostId: "host-backoff",
          });

          // Attempt 1 -> 30 s hold.
          yield* Effect.exit(harness.client.describe(offlineEnv));
          assert.equal(relay.dialsByHost.get("host-backoff"), 1);

          // Within 30 s -> held without dialing.
          fakeNow += 20_000;
          yield* Effect.exit(harness.client.describe(offlineEnv));
          assert.equal(relay.dialsByHost.get("host-backoff"), 1);

          // Past 30 s -> attempt 2 dials and escalates to 60 s hold.
          fakeNow += 15_000;
          yield* Effect.exit(harness.client.describe(offlineEnv));
          assert.equal(relay.dialsByHost.get("host-backoff"), 2);

          // 45 s later (past 30 s, still inside 60 s) -> must stay held without dialing.
          fakeNow += 45_000;
          yield* Effect.exit(harness.client.describe(offlineEnv));
          assert.equal(relay.dialsByHost.get("host-backoff"), 2);

          // Past 60 s -> attempt 3 dials and escalates to 120 s hold.
          fakeNow += 20_000;
          yield* Effect.exit(harness.client.describe(offlineEnv));
          assert.equal(relay.dialsByHost.get("host-backoff"), 3);

          // 90 s later (inside 120 s) -> stays held without dialing.
          fakeNow += 90_000;
          yield* Effect.exit(harness.client.describe(offlineEnv));
          assert.equal(relay.dialsByHost.get("host-backoff"), 3);

          // Past 120 s -> attempt 4 dials and escalates to 300 s hold.
          fakeNow += 35_000;
          yield* Effect.exit(harness.client.describe(offlineEnv));
          assert.equal(relay.dialsByHost.get("host-backoff"), 4);

          // 240 s later (inside 300 s) -> stays held without dialing.
          fakeNow += 240_000;
          yield* Effect.exit(harness.client.describe(offlineEnv));
          assert.equal(relay.dialsByHost.get("host-backoff"), 4);

          // Inbound peer contact clears the hold and resets backoff to attempt 1 (30 s).
          harness.client.noteRemoteLabel(offlineEnv, "Backoff PC");
          yield* Effect.exit(harness.client.describe(offlineEnv));
          assert.equal(relay.dialsByHost.get("host-backoff"), 5);
          fakeNow += 35_000;
          yield* Effect.exit(harness.client.describe(offlineEnv));
          assert.equal(relay.dialsByHost.get("host-backoff"), 6);
        } finally {
          nowSpy.mockRestore();
        }
      }),
    ),
  );
});
