/**
 * `/peer`: where another computer's server, linked to this one, is served.
 * The relay host splices a
 * linked computer's verified end-to-end connection to this socket with a
 * short-lived WebSocket token for its `peer` session; every other role is
 * refused here, and `peer` is refused everywhere else. Only PeerRpcGroup is
 * served, so what a link can do is that group, by construction.
 */
import {
  type AuthSessionId,
  type ChatReadError,
  EnvironmentId,
  PeerRpcError,
  PeerRpcGroup,
  type PeerAgent,
  type PeerDescriptor,
  type PeerCaller,
  ProviderInstanceId,
} from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";

import { respondToAuthError } from "../auth/http.ts";
import { AuthError } from "../auth/Services/ServerAuth.ts";
import { ServerAuth } from "../auth/Services/ServerAuth.ts";
import { SessionCredentialService } from "../auth/Services/SessionCredentialService.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { listThreadAgents } from "../threads/threadOperations.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { RepositoryIdentityResolver } from "../project/Services/RepositoryIdentityResolver.ts";
import { resolveProjectPlace } from "../project/projectPlace.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { RelayDeviceRepository } from "../relay/RelayDeviceRepository.ts";
import { RelayHost } from "../relay/RelayHost.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { isLoopbackHost } from "../startupAccess.ts";
import {
  ChatReadGate,
  type ChatReadGateShape,
  type ChatReadLink,
} from "../chatReads/ChatReadGate.ts";
import { OutsideAgentLinks } from "../outsideAgents/OutsideAgentLinks.ts";
import { OutsideToolRunner } from "../outsideAgents/OutsideToolRunner.ts";
import { ComputerLinks } from "./ComputerLinks.ts";
import { LinkMoves } from "./LinkMoves.ts";
import {
  LinkRequests,
  linkIdentityRefusal,
  PEER_LINK_REMOVED,
  peerLinkOf,
} from "./LinkRequests.ts";

const PLATFORM_NAMES: Record<string, string> = {
  darwin: "macOS",
  windows: "Windows",
  linux: "Linux",
};

/** PeerRpcGroup's handlers for one linked computer's session. */
export const makePeerRpcLayer = (input: {
  readonly sessionId: AuthSessionId;
  readonly deviceId: string;
}) =>
  PeerRpcGroup.toLayer(
    Effect.gen(function* () {
      const linkRequests = yield* LinkRequests;
      const linkMoves = yield* LinkMoves;
      const computerLinks = yield* ComputerLinks;
      const devices = yield* RelayDeviceRepository;
      const relayHost = yield* RelayHost;
      const environment = yield* ServerEnvironment;
      const providers = yield* ProviderRegistry;
      // What its agents keep of a moved thread; absent in a server built without it.
      const providerService = yield* Effect.serviceOption(ProviderService);
      const settings = yield* ServerSettingsService;
      const snapshots = yield* ProjectionSnapshotQuery;
      const identities = yield* RepositoryIdentityResolver;
      // Outside agents from the asking computer, when this server runs them.
      const outsideLinks = yield* Effect.serviceOption(OutsideAgentLinks);
      const outsideTools = yield* Effect.serviceOption(OutsideToolRunner);

      // Its agents finding and reading chats here, when this server lets them.
      const chatReads = yield* Effect.serviceOption(ChatReadGate);

      const failed = (detail: string) => new PeerRpcError({ detail });

      /**
       * The link as outside agents use it (docs/design/assistants.md, "Other
       * computers"): on, and naming the computer at its other end.
       */
      const outsideLink = Effect.gen(function* () {
        if (Option.isNone(outsideLinks) || Option.isNone(outsideTools)) {
          return yield* failed("This computer doesn't take outside agents from linked computers.");
        }
        const link = yield* currentLink;
        if (link.access === "off") {
          return yield* failed("This computer turned its link with yours off.");
        }
        if (link.environmentId === null) {
          return yield* failed(
            "This link doesn't know which computer it is for yet. Link them again.",
          );
        }
        return {
          link: {
            deviceId: link.deviceId,
            environmentId: link.environmentId,
            computer: link.label,
          },
          links: outsideLinks.value,
          tools: outsideTools.value,
        };
      });

      /** The link as it is now: its access can change while it is connected. */
      const currentLink = devices.getDevice(input.deviceId).pipe(
        Effect.mapError(() => failed("This computer's links couldn't be read.")),
        Effect.flatMap((row) =>
          Option.isSome(row) && row.value.state === "active" && row.value.grant === "peer"
            ? Effect.succeed(peerLinkOf(row.value))
            : Effect.fail(failed(PEER_LINK_REMOVED)),
        ),
      );

      /** One call about reading chats here, by the link as it is now. */
      const readingChats = <A>(
        use: (gate: ChatReadGateShape, link: ChatReadLink) => Effect.Effect<A, ChatReadError>,
      ) =>
        Effect.gen(function* () {
          if (Option.isNone(chatReads)) {
            return yield* failed("This computer can't share its chats with linked computers.");
          }
          const link = yield* currentLink;
          return yield* use(chatReads.value, link).pipe(
            Effect.mapError((error) => failed(error.detail)),
          );
        });

      /** Unexpected trouble becomes a plain refusal for the asking computer. */
      const guarded = <A>(effect: Effect.Effect<A, PeerRpcError>) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.gen(function* () {
                  const failure = Cause.findErrorOption(cause);
                  if (Option.isSome(failure)) return yield* failure.value;
                  yield* Effect.logWarning("peer.request.failed", { cause: Cause.pretty(cause) });
                  return yield* failed("Something went wrong on this computer.");
                }),
          ),
        );

      const describe = (caller: PeerCaller) =>
        Effect.gen(function* () {
          const link = yield* currentLink;
          // A link made for one computer never records another's name.
          const impostor = linkIdentityRefusal(link, caller.environmentId);
          if (impostor !== null) {
            yield* Effect.logWarning("links.identity-mismatch", {
              deviceId: link.deviceId,
              claimed: caller.environmentId,
            });
            return yield* failed(impostor);
          }
          yield* computerLinks.linkInUse(link);
          yield* devices
            .touchLink({
              deviceId: link.deviceId,
              environmentId: caller.environmentId,
              now: DateTime.formatIso(yield* DateTime.now),
            })
            .pipe(Effect.ignore);
          // Its name now: it may have been renamed since it last called. Its
          // link back is only named for a computer the invite confirmed: an
          // unconfirmed one could claim another computer's id.
          yield* computerLinks.noteRemoteLabel({
            deviceId: link.deviceId,
            environmentId: link.environmentPinned ? link.environmentId : null,
            label: caller.label,
          });
          const descriptor = yield* environment.getDescriptor;
          const all = yield* providers.getProviders;
          const defaults = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
          const catalog = yield* snapshots
            .getProjectCatalog()
            .pipe(Effect.orElseSucceed(() => ({ projects: [] as const })));
          const projects: Array<PeerDescriptor["projects"][number]> = [];
          for (const project of catalog.projects) {
            if (project.deletedAt !== null || project.kind === "general-chat") continue;
            const place = yield* resolveProjectPlace(identities, project.workspaceRoot);
            if (place !== null) {
              projects.push({
                name: project.title,
                canonicalKey: place.canonicalKey,
                subdirectory: place.subdirectory,
              });
            }
          }
          const defaultAgent = defaults?.newThreadModelSelection ?? null;
          // What each agent keeps of a moved thread.
          const agents = yield* Effect.forEach(
            listThreadAgents(all, { interactionMode: "default" }).agents,
            (agent): Effect.Effect<PeerAgent> =>
              Option.isNone(providerService)
                ? Effect.succeed(agent)
                : providerService.value
                    .getCapabilities(ProviderInstanceId.make(agent.instanceId))
                    .pipe(
                      Effect.map((capabilities) => ({
                        ...agent,
                        threadGoals: capabilities.threadGoals === "supported",
                        goalBudget:
                          capabilities.threadGoals === "supported" &&
                          capabilities.threadGoalBudget !== "unsupported",
                        checkBacks: capabilities.checkBacks === "supported",
                      })),
                      Effect.orElseSucceed(() => agent),
                    ),
          );
          return {
            environmentId: descriptor.environmentId,
            label: descriptor.label,
            platform: PLATFORM_NAMES[descriptor.platform.os] ?? descriptor.platform.os,
            serverVersion: descriptor.serverVersion,
            directRoutes: yield* relayHost.directRoutes(input.sessionId),
            access: link.access,
            maxRuntimeMode: link.maxRuntimeMode,
            agents,
            defaultAgent:
              defaultAgent === null
                ? null
                : { instanceId: defaultAgent.instanceId, model: defaultAgent.model },
            projects,
            moves: true,
            moveStagedApproval: true,
            moveNativeSession: true,
            moveThreadState: true,
            moveGeneralChats: true,
            moveRooms: true,
            moveOutsideWork: true,
            moveFamilies: true,
            moveLinkLineage: true,
            movePeerMessageHistory: true,
            enforcesRequestCeiling: true,
            moveAdoptsChildren: true,
            threadFiling: true,
            outsideAgents: true,
            ...(Option.isSome(chatReads) ? { chatReads: true } : {}),
          } satisfies PeerDescriptor;
        });

      return PeerRpcGroup.of({
        "peer.describe": (payload) => guarded(describe(payload.caller)),
        "peer.request.start": (payload) =>
          guarded(
            Effect.gen(function* () {
              const link = yield* currentLink;
              // A start names the computer that asks: one this link is for
              // proves that computer uses it now.
              if (linkIdentityRefusal(link, payload.parent.environmentId) === null) {
                yield* computerLinks.linkInUse(link);
              }
              return yield* linkRequests.start(link, payload);
            }),
          ),
        "peer.request.send": (payload) =>
          guarded(Effect.flatMap(currentLink, (link) => linkRequests.send(link, payload))),
        "peer.request.cancel": (payload) =>
          guarded(
            Effect.flatMap(currentLink, (link) =>
              linkRequests.cancel(link, payload.requestId, {
                stopThread: payload.stopThread === true,
              }),
            ),
          ),
        "peer.thread.stop": (payload) =>
          guarded(
            Effect.flatMap(currentLink, (link) => linkRequests.stopThread(link, payload.threadId)),
          ),
        "peer.thread.wrap": (payload) =>
          guarded(Effect.flatMap(currentLink, (link) => linkRequests.wrapThread(link, payload))),
        "peer.thread.read": (payload) =>
          guarded(Effect.flatMap(currentLink, (link) => linkRequests.readThread(link, payload))),
        "peer.thread.list": () =>
          guarded(Effect.flatMap(currentLink, (link) => linkRequests.listThreads(link))),
        "peer.watch": (payload) =>
          Stream.unwrap(Effect.map(currentLink, (link) => linkRequests.watch(link, payload))),
        "peer.report.ack": (payload) =>
          guarded(Effect.flatMap(currentLink, (link) => linkRequests.ack(link, payload))),
        // Moving a thread here (LinkMoves). An offer names the computer it
        // comes from, like a start does.
        "peer.move.prepare": (payload) =>
          guarded(
            Effect.gen(function* () {
              const link = yield* currentLink;
              if (linkIdentityRefusal(link, payload.manifest.source.environmentId) === null) {
                yield* computerLinks.linkInUse(link);
              }
              return yield* linkMoves.prepare(link, payload);
            }),
          ),
        "peer.move.chunk": (payload) =>
          guarded(Effect.flatMap(currentLink, (link) => linkMoves.chunk(link, payload))),
        "peer.move.finish": (payload) =>
          guarded(Effect.flatMap(currentLink, (link) => linkMoves.finish(link, payload))),
        "peer.move.status": (payload) =>
          guarded(Effect.flatMap(currentLink, (link) => linkMoves.status(link, payload))),
        "peer.move.abort": (payload) =>
          guarded(Effect.flatMap(currentLink, (link) => linkMoves.abort(link, payload))),
        "peer.move.readiness": (payload) =>
          guarded(Effect.flatMap(currentLink, (link) => linkMoves.readiness(link, payload))),
        // Agents there finding and reading chats here (docs/design/reading-chats.md).
        "peer.chats.search": ({ asker, ...request }) =>
          guarded(readingChats((gate, link) => gate.search({ asker, link }, request))),
        "peer.chats.read": ({ asker, ...request }) =>
          guarded(readingChats((gate, link) => gate.read({ asker, link }, request))),
        "peer.chats.readable": ({ asker, threadIds }) =>
          guarded(
            readingChats((gate, link) =>
              Effect.map(gate.readable({ asker, link }, threadIds), (readable) => ({
                threadIds: readable,
              })),
            ),
          ),
        "peer.chats.requests": ({ requestIds }) =>
          guarded(
            readingChats((gate, link) =>
              Effect.map(gate.requestStates(link.deviceId, requestIds), (requests) => ({
                requests,
              })),
            ),
          ),
        // Outside agents connected on the asking computer (OutsideAgentLinks).
        "peer.outside.ask": (payload) =>
          guarded(Effect.flatMap(outsideLink, ({ link, links }) => links.ask(link, payload))),
        "peer.outside.status": (payload) =>
          guarded(
            Effect.flatMap(outsideLink, ({ link, links }) =>
              links.status(link, payload.connectionIds),
            ),
          ),
        "peer.outside.forget": (payload) =>
          guarded(
            Effect.flatMap(outsideLink, ({ link, links }) =>
              links.forget(link, payload.connectionId),
            ),
          ),
        "peer.outside.call": (payload) =>
          guarded(
            Effect.gen(function* () {
              const { link, links, tools } = yield* outsideLink;
              const linked = yield* links.callerFor(link, payload.agent);
              if ("refused" in linked) {
                return { outcome: "refused" as const, detail: linked.refused };
              }
              const ran = yield* tools.run({
                kind: linked.kind,
                caller: linked.caller,
                cap: linked.cap,
                tool: payload.tool,
                input: payload.input,
              });
              return "refused" in ran
                ? { outcome: "refused" as const, detail: ran.refused }
                : { outcome: "ok" as const, result: ran.result };
            }),
          ),
        // The other computer removed its link: what it still had open here is
        // cancelled (with `stopRunning`, its running threads stop too); with
        // `reverse` this computer's own link back to it goes as well. Then its
        // session here ends, which also takes it off the relay and closes this
        // connection. A failure leaves the session, so it asks again.
        "peer.unlink": (payload) =>
          guarded(
            Effect.gen(function* () {
              const link = yield* currentLink;
              yield* computerLinks
                .unlinkedByPeer({
                  deviceId: link.deviceId,
                  sessionId: input.sessionId,
                  stopRunning: payload.stopRunning === true,
                  reverseTo:
                    payload.reverse === true && link.environmentId !== null
                      ? EnvironmentId.make(link.environmentId)
                      : null,
                })
                .pipe(Effect.mapError((error) => failed(error.detail)));
            }),
          ),
      });
    }),
  );

export const peerRpcRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return HttpRouter.add(
      "GET",
      "/peer",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        // The relay host opens this socket from this server itself, on the
        // address it listens on. Proxy headers mean the request crossed a
        // reverse proxy (such as Tailscale Serve) instead of loopback splice.
        const hasProxyHeaders =
          request.headers["x-forwarded-for"] !== undefined ||
          request.headers["x-forwarded-host"] !== undefined ||
          request.headers["x-forwarded-proto"] !== undefined ||
          request.headers.forwarded !== undefined ||
          request.headers["tailscale-user-login"] !== undefined;
        const remote = Option.getOrNull(request.remoteAddress)?.replace(/^::ffff:/u, "") ?? null;
        const normalizedBindHost = config.host?.replace(/^\[(.*)\]$/u, "$1");
        if (
          hasProxyHeaders ||
          (remote !== null &&
            !isLoopbackHost(remote) &&
            (normalizedBindHost === undefined || remote !== normalizedBindHost))
        ) {
          return yield* new AuthError({
            message: "Linked computers connect through this server's own relay link.",
            status: 403,
          });
        }
        const serverAuth = yield* ServerAuth;
        const sessions = yield* SessionCredentialService;
        const devices = yield* RelayDeviceRepository;
        const session = yield* serverAuth.authenticatePeerUpgrade(request);
        const device = yield* devices
          .getDeviceBySession(session.sessionId)
          .pipe(
            Effect.mapError(
              (cause) => new AuthError({ message: "Unauthorized request.", status: 401, cause }),
            ),
          );
        if (
          Option.isNone(device) ||
          device.value.state !== "active" ||
          device.value.grant !== "peer"
        ) {
          return yield* new AuthError({ message: PEER_LINK_REMOVED, status: 401 });
        }
        const rpcEffect = yield* RpcServer.toHttpEffectWebsocket(PeerRpcGroup, {
          disableTracing: true,
        }).pipe(
          Effect.provide(
            makePeerRpcLayer({
              sessionId: session.sessionId,
              deviceId: device.value.deviceId,
            }).pipe(Layer.provideMerge(RpcSerialization.layerJson)),
          ),
        );
        // A link removed while connected is cut off at once, like a device's /ws.
        const closeWhenRevoked = sessions.awaitRevoked(session.sessionId).pipe(
          Effect.as(HttpServerResponse.empty({ status: 401 })),
          Effect.catchCause((cause) =>
            Effect.logWarning("peer.session.revocation-watch-failed", { cause }).pipe(
              Effect.andThen(Effect.never),
            ),
          ),
        );
        return yield* Effect.acquireUseRelease(
          sessions.markConnected(session.sessionId),
          () => Effect.raceFirst(rpcEffect, closeWhenRevoked),
          () => sessions.markDisconnected(session.sessionId),
        );
      }).pipe(Effect.scoped, Effect.catchTag("AuthError", respondToAuthError)),
    );
  }),
);
