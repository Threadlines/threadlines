import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import type { AuthClientMetadata } from "@threadlines/contracts";

import type { ServerConfigShape } from "../../config.ts";
import { ServerConfig } from "../../config.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { BootstrapCredentialError } from "../Services/BootstrapCredentialService.ts";
import { ServerAuth, type ServerAuthShape } from "../Services/ServerAuth.ts";
import { SessionCredentialService } from "../Services/SessionCredentialService.ts";
import { ServerAuthLive, toBootstrapExchangeAuthError } from "./ServerAuth.ts";
import { ServerSecretStoreLive } from "./ServerSecretStore.ts";

const makeServerConfigLayer = (overrides?: Partial<ServerConfigShape>) =>
  Layer.effect(
    ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      return {
        ...config,
        ...overrides,
      } satisfies ServerConfigShape;
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-server-test-" })));

const makeServerAuthLayer = (overrides?: Partial<ServerConfigShape>) =>
  ServerAuthLive.pipe(
    Layer.provide(SqlitePersistenceMemory),
    Layer.provide(ServerSecretStoreLive),
    Layer.provide(makeServerConfigLayer(overrides)),
  );

type ServerAuthRequest = Parameters<ServerAuthShape["authenticateHttpRequest"]>[0];

const makeAuthRequest = (input?: {
  readonly sessionToken?: string;
  readonly cookieName?: string;
  readonly headers?: Record<string, string>;
  readonly remoteAddress?: string | null;
}): ServerAuthRequest =>
  ({
    cookies: input?.sessionToken
      ? {
          [input.cookieName ?? "threadlines_session"]: input.sessionToken,
        }
      : {},
    headers: input?.headers ?? {},
    ...(input?.remoteAddress !== undefined
      ? {
          source: {
            socket: {
              remoteAddress: input.remoteAddress,
            },
          },
        }
      : {}),
  }) as unknown as ServerAuthRequest;

const makeCookieRequest = (sessionToken: string): ServerAuthRequest =>
  makeAuthRequest({ sessionToken });

const requestMetadata = {
  deviceType: "desktop" as const,
  os: "macOS",
  browser: "Chrome",
  ipAddress: "192.168.1.23",
};

it.layer(NodeServices.layer)("ServerAuthLive", (it) => {
  it.effect("maps invalid bootstrap credential failures to 401", () =>
    Effect.sync(() => {
      const error = toBootstrapExchangeAuthError(
        new BootstrapCredentialError({
          message: "Unknown bootstrap credential.",
          status: 401,
        }),
      );

      expect(error.status).toBe(401);
      expect(error.message).toBe("Invalid bootstrap credential.");
    }),
  );

  it.effect("maps unexpected bootstrap failures to 500", () =>
    Effect.sync(() => {
      const error = toBootstrapExchangeAuthError(
        new BootstrapCredentialError({
          message: "Failed to consume bootstrap credential.",
          status: 500,
          cause: new Error("sqlite is unavailable"),
        }),
      );

      expect(error.status).toBe(500);
      expect(error.message).toBe("Failed to validate bootstrap credential.");
    }),
  );

  it.effect("issues client pairing credentials by default", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;

      const pairingCredential = yield* serverAuth.issuePairingCredential();
      const exchanged = yield* serverAuth.exchangeBootstrapCredential(
        pairingCredential.credential,
        requestMetadata,
      );
      const verified = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(exchanged.sessionToken),
      );

      expect(verified.sessionId.length).toBeGreaterThan(0);
      expect(verified.role).toBe("client");
      expect(verified.subject).toBe("one-time-token");
    }).pipe(Effect.provide(makeServerAuthLayer())),
  );

  it.effect("issues startup pairing URLs that bootstrap owner sessions", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;

      const pairingUrl = yield* serverAuth.issueStartupPairingUrl("http://127.0.0.1:3773");
      const token = new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token");
      const listedPairingLinks = yield* serverAuth.listPairingLinks();
      expect(token).toBeTruthy();
      expect(
        listedPairingLinks.some((pairingLink) => pairingLink.subject === "owner-bootstrap"),
      ).toBe(false);

      const exchanged = yield* serverAuth.exchangeBootstrapCredential(token ?? "", requestMetadata);
      const verified = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(exchanged.sessionToken),
      );

      expect(verified.role).toBe("owner");
      expect(verified.subject).toBe("owner-bootstrap");
    }).pipe(Effect.provide(makeServerAuthLayer())),
  );

  it.effect("keeps a paired computer signed in while it connects, and only then", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;
      const sessions = yield* SessionCredentialService;
      const pairBearerSession = Effect.gen(function* () {
        const pairing = yield* serverAuth.issuePairingCredential();
        const paired = yield* serverAuth.exchangeBootstrapCredentialForBearerSession(
          pairing.credential,
          requestMetadata,
        );
        return makeAuthRequest({ headers: { authorization: `Bearer ${paired.sessionToken}` } });
      });
      const connect = (request: ServerAuthRequest) =>
        serverAuth
          .authenticateHttpRequest(request)
          .pipe(Effect.flatMap((session) => serverAuth.issueWebSocketToken(session)));

      const inUse = yield* pairBearerSession;
      const idle = yield* pairBearerSession;
      // A session issued for a set time keeps that time, however often it connects.
      const cliIssued = yield* sessions.issue({
        method: "bearer-session-token",
        subject: "cli-issued-session",
        role: "client",
        ttl: Duration.days(30),
      });
      const cliRequest = makeAuthRequest({
        headers: { authorization: `Bearer ${cliIssued.token}` },
      });

      yield* connect(inUse);
      yield* connect(cliRequest);
      yield* TestClock.adjust(Duration.days(31));

      // Past the 30 days a token is issued with: what connected still works.
      const renewed = yield* connect(inUse);
      expect(renewed.token.length).toBeGreaterThan(0);
      expect((yield* Effect.flip(connect(idle))).status).toBe(401);
      expect((yield* Effect.flip(connect(cliRequest))).status).toBe(401);

      // Every connection restarts the clock, and a long silence still ends it.
      yield* TestClock.adjust(Duration.days(89));
      yield* connect(inUse);
      yield* TestClock.adjust(Duration.days(91));
      expect((yield* Effect.flip(connect(inUse))).status).toBe(401);
    }).pipe(Effect.provide(Layer.merge(makeServerAuthLayer(), TestClock.layer()))),
  );

  it.effect("learns what app a sign-in is that gave no name, and never changes a known one", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;
      const app = (name: string) =>
        ({ deviceType: "desktop", userAgent: `Threadlines ${name}/40`, browser: name }) as const;
      const pair = (metadata: AuthClientMetadata) =>
        Effect.gen(function* () {
          const { credential } = yield* serverAuth.issuePairingCredential();
          const { sessionToken } = yield* serverAuth.exchangeBootstrapCredentialForBearerSession(
            credential,
            metadata,
          );
          const request = makeAuthRequest({ headers: { authorization: `Bearer ${sessionToken}` } });
          const session = yield* serverAuth.authenticateHttpRequest(request);
          yield* serverAuth.issueWebSocketToken(session, app("Electron"));
          return (yield* serverAuth.authenticateHttpRequest(request)).client;
        });

      // The desktop app signed in over SSH like this once, and keeps the session.
      expect(yield* pair({ deviceType: "unknown", ipAddress: "127.0.0.1" })).toMatchObject({
        ...app("Electron"),
        ipAddress: "127.0.0.1",
      });
      expect(yield* pair(app("Chrome"))).toMatchObject(app("Chrome"));
      // A token made on the command line can't pass itself off as the app.
      expect(yield* pair({ deviceType: "bot" })).toEqual({ deviceType: "bot" });
    }).pipe(Effect.provide(makeServerAuthLayer())),
  );

  it.effect("trusts local dev loopback browser requests without pairing", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;
      const request = makeAuthRequest({
        headers: {
          host: "localhost:13773",
          origin: "http://127.0.0.1:5733",
        },
        remoteAddress: "::ffff:127.0.0.1",
      });

      const sessionState = yield* serverAuth.getSessionState(request);
      const session = yield* serverAuth.authenticateHttpRequest(request);
      const websocketSession = yield* serverAuth.authenticateWebSocketUpgrade(request);
      const websocketToken = yield* serverAuth.issueWebSocketToken(session);
      const clients = yield* serverAuth.listClientSessions(session.sessionId);

      expect(sessionState.authenticated).toBe(true);
      expect(sessionState.role).toBe("owner");
      expect(session.role).toBe("owner");
      expect(session.subject).toBe("loopback-browser-dev");
      expect(websocketSession.sessionId).toBe(session.sessionId);
      expect(websocketToken.token.length).toBeGreaterThan(0);
      expect(clients.find((client) => client.sessionId === session.sessionId)?.current).toBe(true);
    }).pipe(
      Effect.provide(
        makeServerAuthLayer({
          mode: "web",
          host: "127.0.0.1",
          devUrl: new URL("http://localhost:5733/"),
        }),
      ),
    ),
  );

  it.effect("trusts local dev browser requests for desktop-managed local servers", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;
      const request = makeAuthRequest({
        headers: {
          host: "localhost:13773",
          origin: "http://127.0.0.1:5733",
        },
        remoteAddress: "127.0.0.1",
      });

      const sessionState = yield* serverAuth.getSessionState(request);
      const session = yield* serverAuth.authenticateHttpRequest(request);

      expect(sessionState.authenticated).toBe(true);
      expect(sessionState.auth.policy).toBe("desktop-managed-local");
      expect(sessionState.subject).toBe("loopback-browser-dev");
      expect(session.role).toBe("owner");
      expect(session.subject).toBe("loopback-browser-dev");

      // Exchanging the desktop bootstrap token upgrades the session to desktop-bootstrap.
      const exchanged = yield* serverAuth.exchangeBootstrapCredential("desktop-bootstrap-token", {
        deviceType: "desktop",
        os: "macOS",
        browser: "Electron",
      });
      const authedRequest = makeAuthRequest({
        sessionToken: exchanged.sessionToken,
        cookieName: sessionState.auth.sessionCookieName,
        headers: {
          host: "127.0.0.1:13773",
          origin: "http://127.0.0.1:5733",
        },
        remoteAddress: "127.0.0.1",
      });
      const desktopState = yield* serverAuth.getSessionState(authedRequest);
      expect(desktopState.authenticated).toBe(true);
      expect(desktopState.subject).toBe("desktop-bootstrap");
    }).pipe(
      Effect.provide(
        makeServerAuthLayer({
          mode: "desktop",
          host: "127.0.0.1",
          devUrl: new URL("http://localhost:5733/"),
          desktopBootstrapToken: "desktop-bootstrap-token",
        }),
      ),
    ),
  );

  it.effect("keeps desktop-managed local servers paired outside dev mode", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;
      const request = makeAuthRequest({
        headers: {
          host: "localhost:13773",
          origin: "http://127.0.0.1:5733",
        },
        remoteAddress: "127.0.0.1",
      });

      const sessionState = yield* serverAuth.getSessionState(request);
      const error = yield* Effect.flip(serverAuth.authenticateHttpRequest(request));

      expect(sessionState.authenticated).toBe(false);
      expect(sessionState.auth.policy).toBe("desktop-managed-local");
      expect(error.status).toBe(401);
    }).pipe(
      Effect.provide(
        makeServerAuthLayer({
          mode: "desktop",
          host: "127.0.0.1",
          desktopBootstrapToken: "desktop-bootstrap-token",
        }),
      ),
    ),
  );

  it.effect("keeps pairing required for loopback browser servers outside web dev", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;
      const request = makeAuthRequest({
        headers: {
          host: "localhost:13773",
        },
        remoteAddress: "127.0.0.1",
      });

      const sessionState = yield* serverAuth.getSessionState(request);
      const error = yield* Effect.flip(serverAuth.authenticateHttpRequest(request));

      expect(sessionState.authenticated).toBe(false);
      expect(error.status).toBe(401);
    }).pipe(
      Effect.provide(
        makeServerAuthLayer({
          mode: "web",
          host: "127.0.0.1",
        }),
      ),
    ),
  );

  it.effect("rejects non-local browser origins from the local dev auth bypass", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;
      const request = makeAuthRequest({
        headers: {
          host: "localhost:13773",
          origin: "https://example.com",
        },
        remoteAddress: "127.0.0.1",
      });

      const sessionState = yield* serverAuth.getSessionState(request);
      const error = yield* Effect.flip(serverAuth.authenticateHttpRequest(request));

      expect(sessionState.authenticated).toBe(false);
      expect(error.status).toBe(401);
    }).pipe(
      Effect.provide(
        makeServerAuthLayer({
          mode: "web",
          host: "127.0.0.1",
          devUrl: new URL("http://localhost:5733/"),
        }),
      ),
    ),
  );

  it.effect("lists pairing links and revokes other client sessions while keeping the owner", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;

      const ownerExchange = yield* serverAuth.exchangeBootstrapCredential(
        "desktop-bootstrap-token",
        requestMetadata,
      );
      const ownerSession = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(ownerExchange.sessionToken),
      );
      const pairingCredential = yield* serverAuth.issuePairingCredential({
        label: "Julius iPhone",
      });
      const listedPairingLinks = yield* serverAuth.listPairingLinks();
      const clientExchange = yield* serverAuth.exchangeBootstrapCredential(
        pairingCredential.credential,
        {
          ...requestMetadata,
          deviceType: "mobile",
          os: "iOS",
          browser: "Safari",
          ipAddress: "192.168.1.88",
        },
      );
      const clientSession = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(clientExchange.sessionToken),
      );
      const clientsBeforeRevoke = yield* serverAuth.listClientSessions(ownerSession.sessionId);
      const revokedCount = yield* serverAuth.revokeOtherClientSessions(ownerSession.sessionId);
      const clientsAfterRevoke = yield* serverAuth.listClientSessions(ownerSession.sessionId);

      expect(listedPairingLinks.map((entry) => entry.id)).toContain(pairingCredential.id);
      expect(listedPairingLinks.find((entry) => entry.id === pairingCredential.id)?.label).toBe(
        "Julius iPhone",
      );
      expect(clientsBeforeRevoke).toHaveLength(2);
      expect(
        clientsBeforeRevoke.find((entry) => entry.sessionId === ownerSession.sessionId)?.current,
      ).toBe(true);
      expect(
        clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.current,
      ).toBe(false);
      expect(
        clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.client
          .label,
      ).toBe("Julius iPhone");
      expect(
        clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.client
          .deviceType,
      ).toBe("mobile");
      expect(revokedCount).toBe(1);
      expect(clientsAfterRevoke).toHaveLength(1);
      expect(clientsAfterRevoke[0]?.sessionId).toBe(ownerSession.sessionId);
    }).pipe(
      Effect.provide(
        makeServerAuthLayer({
          desktopBootstrapToken: "desktop-bootstrap-token",
        }),
      ),
    ),
  );

  it.effect("hides internal desktop bearer sessions from the device list", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;

      const rendererExchange = yield* serverAuth.exchangeBootstrapCredential(
        "desktop-bootstrap-token",
        requestMetadata,
      );
      const rendererSession = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(rendererExchange.sessionToken),
      );
      const bridgeExchange = yield* serverAuth.exchangeBootstrapCredentialForBearerSession(
        "desktop-bootstrap-token",
        { deviceType: "desktop", ipAddress: "127.0.0.1" },
      );
      const bridgeSession = yield* serverAuth.authenticateHttpRequest(
        makeAuthRequest({
          headers: { authorization: `Bearer ${bridgeExchange.sessionToken}` },
        }),
      );

      const rendererView = yield* serverAuth.listClientSessions(rendererSession.sessionId);
      const bridgeView = yield* serverAuth.listClientSessions(bridgeSession.sessionId);

      expect(rendererView.map((entry) => entry.sessionId)).toEqual([rendererSession.sessionId]);
      expect(bridgeView.find((entry) => entry.sessionId === bridgeSession.sessionId)?.current).toBe(
        true,
      );

      // Made on the command line before it refused this subject: no part of the app.
      const forged = yield* (yield* SessionCredentialService).issue({
        subject: "desktop-bootstrap",
        method: "bearer-session-token",
        role: "owner",
        client: { deviceType: "bot" },
      });
      expect(
        (yield* serverAuth.listClientSessions(rendererSession.sessionId)).map(
          (entry) => entry.sessionId,
        ),
      ).toContain(forged.sessionId);

      const pairedDevice = yield* serverAuth.issuePairingCredential({ label: "Julius iPhone" });
      yield* serverAuth.exchangeBootstrapCredential(pairedDevice.credential, requestMetadata);
      const revokedCount = yield* serverAuth.revokeOtherClientSessions(rendererSession.sessionId);
      const bridgeAfterRevoke = yield* serverAuth.authenticateHttpRequest(
        makeAuthRequest({
          headers: { authorization: `Bearer ${bridgeExchange.sessionToken}` },
        }),
      );

      expect(revokedCount).toBe(2);
      expect(bridgeAfterRevoke.sessionId).toBe(bridgeSession.sessionId);
    }).pipe(
      Effect.provide(
        makeServerAuthLayer({
          desktopBootstrapToken: "desktop-bootstrap-token",
        }),
      ),
    ),
  );
  it.effect("keeps a linked computer's session to /peer, and every other session off it", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;
      const sessions = yield* SessionCredentialService;
      const upgrade = (token: string) =>
        ({
          url: `/peer?wsToken=${encodeURIComponent(token)}`,
          cookies: {},
          headers: { host: "127.0.0.1:13773" },
        }) as unknown as ServerAuthRequest;
      const bearer = (token: string) =>
        makeAuthRequest({ headers: { authorization: `Bearer ${token}` } });

      const peer = yield* sessions.issue({ role: "peer", method: "bearer-session-token" });
      const peerSocketToken = yield* sessions.issueWebSocketToken(peer.sessionId);
      const owner = yield* sessions.issue({ role: "owner", method: "bearer-session-token" });
      const ownerSocketToken = yield* sessions.issueWebSocketToken(owner.sessionId);

      // A peer session never reaches the client endpoints: HTTP, /ws, session state.
      const http = yield* Effect.flip(serverAuth.authenticateHttpRequest(bearer(peer.token)));
      expect(http.status).toBe(403);
      const socket = yield* Effect.flip(
        serverAuth.authenticateWebSocketUpgrade(upgrade(peerSocketToken.token)),
      );
      expect(socket.status).toBe(403);
      const state = yield* serverAuth.getSessionState(bearer(peer.token));
      expect(state.authenticated).toBe(false);

      // /peer takes it, and only it.
      const peerSession = yield* serverAuth.authenticatePeerUpgrade(upgrade(peerSocketToken.token));
      expect(peerSession.sessionId).toBe(peer.sessionId);
      expect(peerSession.role).toBe("peer");
      const ownerOnPeer = yield* Effect.flip(
        serverAuth.authenticatePeerUpgrade(upgrade(ownerSocketToken.token)),
      );
      expect(ownerOnPeer.status).toBe(403);
      const ownerSocket = yield* serverAuth.authenticateWebSocketUpgrade(
        upgrade(ownerSocketToken.token),
      );
      expect(ownerSocket.role).toBe("owner");
    }).pipe(Effect.provide(makeServerAuthLayer())),
  );

  it.effect("enforces same-origin on cookie-authenticated WebSocket upgrades", () =>
    Effect.gen(function* () {
      const serverAuth = yield* ServerAuth;
      const pairing = yield* serverAuth.issuePairingCredential();
      const exchanged = yield* serverAuth.exchangeBootstrapCredential(
        pairing.credential,
        requestMetadata,
      );
      const cookieUpgrade = (headers: Record<string, string>, remoteAddress = "127.0.0.1") =>
        ({
          url: "/ws",
          cookies: { threadlines_session: exchanged.sessionToken },
          headers,
          source: { socket: { remoteAddress } },
        }) as unknown as ServerAuthRequest;

      // Same origin, proxied HTTPS origin, and absent Origin all succeed.
      const sameOrigin = yield* serverAuth.authenticateWebSocketUpgrade(
        cookieUpgrade({ host: "127.0.0.1:3773", origin: "http://127.0.0.1:3773" }),
      );
      expect(sameOrigin.role).toBe("client");
      const proxied = yield* serverAuth.authenticateWebSocketUpgrade(
        cookieUpgrade({
          host: "mac.tail123.ts.net",
          "x-forwarded-proto": "https",
          origin: "https://mac.tail123.ts.net",
        }),
      );
      expect(proxied.role).toBe("client");
      const noOrigin = yield* serverAuth.authenticateWebSocketUpgrade(
        cookieUpgrade({ host: "127.0.0.1:3773" }),
      );
      expect(noOrigin.role).toBe("client");

      // Cross-site and same-site cross-port cookie upgrades are rejected with 403.
      const crossSite = yield* Effect.flip(
        serverAuth.authenticateWebSocketUpgrade(
          cookieUpgrade({ host: "127.0.0.1:3773", origin: "https://evil.example" }),
        ),
      );
      expect(crossSite.status).toBe(403);
      const crossPort = yield* Effect.flip(
        serverAuth.authenticateWebSocketUpgrade(
          cookieUpgrade({ host: "127.0.0.1:3773", origin: "http://127.0.0.1:9999" }),
        ),
      );
      expect(crossPort.status).toBe(403);

      // Explicit wsToken auth stays origin-independent (used by hosted app and relay pipes).
      const wsToken = yield* serverAuth.issueWebSocketToken(sameOrigin);
      const tokenUpgrade = yield* serverAuth.authenticateWebSocketUpgrade({
        url: `/ws?wsToken=${encodeURIComponent(wsToken.token)}`,
        cookies: {},
        headers: { host: "127.0.0.1:3773", origin: "https://app.threadlines.dev" },
      } as unknown as ServerAuthRequest);
      expect(tokenUpgrade.sessionId).toBe(sameOrigin.sessionId);
    }).pipe(Effect.provide(makeServerAuthLayer())),
  );
});
